// PR open/push use case (#266, ADR 0020).
//
// Idempotent, write-ahead and reconciled:
//   1. prerequisites + remote identity are probed before any intent or push;
//   2. the repository git mutex serialises forge mutations in this checkout;
//   3. a `forgeIntent {op:"open"}` is committed under the state lock before any
//      push or provider call;
//   4. the branch is pushed to the configured remote only when the remote ref
//      is absent, and the PR is found by head+base before create is attempted;
//   5. the validated identity is committed once, the intent cleared and the
//      explicit automatic `tower.mission.pr-opened` event emitted in that same
//      state write. A retry finds either the recorded identity or the remote PR
//      and never creates a second one.
//
// For an already-open PR the same `landing.open` call safely refreshes the
// branch head: it keeps the PR identity/number, observes the provider, refuses
// terminal PRs, fast-forwards the remote only when the local mission tip
// descends from the remote head (never force), then reconciles the provider
// observation into state. Review/acceptance binding is untouched: a new
// unreviewed tip stays stale/tip-moved until a fresh clean review covers it.
// Remote-ahead/diverged or rejected non-fast-forward pushes refuse with
// `stale-head` naming local and remote SHAs and leave state and remote untouched.
// @ts-check
import {
  FORGE_FAILURE_REMEDIES,
  ForgeError,
  isFullSha,
  isValidBranchRef,
  isValidForgeRepo,
  isPrLanding,
  missionLandingMode,
  normalizeForgeObservation,
  publicPrView,
  toForgeError,
} from '../domain/forge/model.js'
import { acceptedHeadOf, applyPrOpen, buildPrRecord } from '../domain/forge/state.js'
import { prOpenedEvent, prStaleEvent } from '../domain/forge/events.js'
import { validateState } from '../domain/state.js'
import {
  appendForgeActivity,
  appendForgeAutomaticEvent,
  forgeFailureResult,
  forgeReadRetry,
  identityConfigProblem,
  malformed,
  prPreflight,
  prerequisiteBlocker,
  recordForgeIntent,
  resolveRemoteRepository,
} from './forge-support.js'
import { commitClosedObservation, commitObservedMerged, readProviderObservation } from './forge-sync.js'

const OPEN_LOCK_TIMEOUT_MS = 120000

/** @param {any} state @param {string} missionId */
function findMission(state, missionId) {
  return (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry?.id === missionId) ?? null
}

/** @param {string} missionId */
function missingMission(missionId) {
  return { ok: false, missionId, blockers: [{ code: 'mission-missing', detail: `unknown mission "${missionId}"` }] }
}

/** @param {any} mission */
function alreadyOpenedResult(mission) {
  const pr = /** @type {Record<string, any>} */ (publicPrView(mission.pr))
  return {
    ok: true,
    missionId: mission.id,
    opened: false,
    alreadyOpened: true,
    message: `mission ${mission.id} already has PR #${pr.number} (${pr.url}) at ${String(pr.headSha).slice(0, 12)}`,
    pr,
    landingOrigin: mission.landingOrigin ?? null,
  }
}

/** @param {any} tower @param {{headRef: string, localBranch: string, remote: string, worktreePath: string}} input */
async function pushBranch(tower, { headRef, localBranch, remote, worktreePath }) {
  try {
    await tower.git(worktreePath, ['push', remote, `${localBranch}:refs/heads/${headRef}`], { timeoutMs: Math.max(Number(tower.config.git?.timeoutMs) || 15000, 60000) })
  } catch (error) {
    throw toForgeError(error)
  }
}

/** @param {any} tower @param {string} remote @param {string} headRef @returns {Promise<{sha: string|null}>} */
async function readRemoteHead(tower, remote, headRef) {
  let out
  try {
    out = await tower.git(tower.root, ['ls-remote', remote, `refs/heads/${headRef}`], { timeoutMs: Math.max(Number(tower.config.git?.timeoutMs) || 15000, 60000) })
  } catch (error) {
    throw toForgeError(error)
  }
  const line = String(out ?? '').split(/\r?\n/).map((entry) => entry.trim()).find(Boolean)
  if (!line) return { sha: null }
  const sha = line.split(/\s+/)[0]
  return { sha: isFullSha(sha) ? sha : null }
}

/**
 * Actionable refusal for an already-open PR whose branch cannot be
 * fast-forwarded. Names the local mission tip and the remote head (both full
 * SHAs); no state, activity or remote ref is changed.
 * @param {{ prNumber: number, branch: string, localTip: string, remoteSha: string | null }} input
 */
function refreshStaleBlocker({ prNumber, branch, localTip, remoteSha }) {
  const remedy = FORGE_FAILURE_REMEDIES['stale-head']
  const remoteText = remoteSha ? `remote head ${remoteSha}` : 'the remote branch is missing'
  return {
    code: 'stale-head',
    class: 'stale-head',
    detail: `PR #${prNumber} head refresh refused: local mission tip is ${localTip} but ${remoteText}; local tip does not fast-forward remote branch ${branch} (remote ahead, diverged or missing) — Tower never force-pushes; ${remoteSha === null ? `restore the missing remote branch (or push it through an explicit recovery outside this refresh)` : 'reconcile the remote commits (for example rebase or merge them into the mission branch and re-review)'}, then retry landing.open; remedy: ${remedy}`,
    remedy,
    retryable: true,
    details: { class: 'stale-head', prNumber, branch, localTip, remoteSha: remoteSha ?? null, acceptedSha: localTip, landedSha: remoteSha ?? null, retryable: true },
  }
}

/**
 * Reconcile a refreshed provider observation for an already-open PR into
 * state under a short lock. The PR identity/number is preserved; accepted-head
 * semantics are preserved through `acceptedHeadOf` so a new unreviewed tip
 * records stale until a fresh clean review accepts it. Emits only
 * `tower.mission.pr-stale` when the accepted/landed pair changes; never emits
 * pr-opened or creates an identity.
 * @param {any} tower
 * @param {{ missionId: string, observed: Record<string, any>, previousHeadSha: string, pushed: boolean }} input
 */
async function commitRefreshedOpenPr(tower, { missionId, observed, previousHeadSha, pushed }) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    if (!mission.pr || mission.pr.provider !== observed.provider || mission.pr.repo !== observed.repo || mission.pr.number !== observed.number) {
      return { ok: false, missionId, blockers: [prerequisiteBlocker('recorded PR identity no longer matches the provider observation', 'inspect landing.status and restore the recorded identity; Tower never retargets a recorded PR')] }
    }
    // Compare persisted provider facts, not observation timestamps: a repeat
    // open at the same head/checks/stale pair must be a true no-op.
    const comparable = (pr) => {
      const view = publicPrView(pr)
      if (view && view.stale) view.stale = { acceptedSha: view.stale.acceptedSha, landedSha: view.stale.landedSha }
      return JSON.stringify(view)
    }
    const before = comparable(mission.pr)
    const accepted = acceptedHeadOf(state, mission) ?? mission.pr.stale?.acceptedSha ?? mission.pr.headSha
    const applied = applyPrOpen({ mission, observed, now, acceptedSha: accepted })
    let emitted = null
    if (applied.staleChanged && applied.stale) {
      emitted = appendForgeAutomaticEvent(state, prStaleEvent(state, mission.pr, {
        missionId,
        acceptedSha: applied.stale.acceptedSha,
        landedSha: applied.stale.landedSha,
      }), now)
    }
    const after = comparable(mission.pr)
    if (before === after) {
      return {
        ...alreadyOpenedResult(mission),
        ...(pushed ? { pushed: true, refreshed: false, warning: 'the fast-forward push completed but the provider observation has not advanced yet; retry landing.open or landing.sync to reconcile' } : {}),
      }
    }
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await appendForgeActivity(tower, {
      at: now,
      type: 'forge',
      missionId,
      text: `PR #${mission.pr.number} refreshed via landing.open${pushed ? ' after fast-forward push' : ''}: head ${previousHeadSha.slice(0, 12)} -> ${mission.pr.headSha.slice(0, 12)}${applied.stale ? `; stale accepted ${applied.stale.acceptedSha.slice(0, 12)} landed ${applied.stale.landedSha.slice(0, 12)}` : ''}${emitted ? `; event ${emitted.id}` : ''}`,
    })
    return {
      ok: true,
      missionId,
      opened: false,
      alreadyOpened: true,
      refreshed: true,
      pushed: pushed === true,
      previousHeadSha,
      headSha: mission.pr.headSha,
      pr: publicPrView(mission.pr),
      stale: mission.pr.stale ?? null,
      landingOrigin: mission.landingOrigin ?? null,
      ...(emitted ? { staleEventId: emitted.id } : {}),
      message: `PR #${mission.pr.number} for ${missionId} ${pushed ? 'fast-forwarded remote and ' : ''}refreshed to ${mission.pr.headSha.slice(0, 12)} (identity #${mission.pr.number} unchanged${applied.stale ? `; stale accepted ${applied.stale.acceptedSha.slice(0, 12)} landed ${applied.stale.landedSha.slice(0, 12)}` : ''})`,
    }
  })
}

/**
 * Safely refresh an already-open PR from the local mission branch.
 * - terminal PR (merged/closed): never push; reconcile provider truth;
 * - remote == local tip: no push; reconcile changed observation or no-op;
 * - local descends from remote: non-force push, then reconcile provider observation;
 * - remote ahead/diverged/missing or rejected non-fast-forward: stale-head naming
 *   both full SHAs with state and remote untouched.
 * @param {any} tower
 * @param {{ missionId: string, mission: any, preflight: any, remote: any }} input
 */
async function refreshExistingOpenPr(tower, { missionId, mission, preflight, remote }) {
  const { cfg, provider } = preflight
  const pr = mission.pr
  if (mission.status === 'merged' && pr.state === 'merged') return alreadyOpenedResult(mission)
  let observed
  try {
    observed = await readProviderObservation(provider, pr)
  } catch (error) {
    return forgeFailureResult(missionId, error)
  }
  if (observed.state === 'merged') {
    const merged = await commitObservedMerged(tower, { missionId, observed })
    return { ...merged, alreadyOpened: true }
  }
  if (observed.state === 'closed') return commitClosedObservation(tower, { missionId, observed, source: 'landing.open' })
  const headRef = pr.headRef ?? mission.worktree?.branch
  if (typeof headRef !== 'string' || !isValidBranchRef(headRef) || typeof mission.worktree?.branch !== 'string' || typeof mission.worktree?.path !== 'string') {
    return { ok: false, missionId, blockers: [prerequisiteBlocker(`mission ${missionId} has no valid worktree branch to refresh for PR #${pr.number}`, 'restore the mission worktree/branch before refreshing its PR')] }
  }
  let localTip
  try {
    localTip = await tower.branchTip(mission)
  } catch (error) {
    return forgeFailureResult(missionId, toForgeError(error))
  }
  if (!isFullSha(localTip)) return { ok: false, missionId, blockers: [prerequisiteBlocker('the local mission branch tip is not a 40-hex commit', 'inspect the mission worktree branch and retry landing.open')] }
  let remoteHead
  try {
    remoteHead = await readRemoteHead(tower, cfg.remote, headRef)
  } catch (error) {
    return forgeFailureResult(missionId, toForgeError(error))
  }
  const remoteSha = remoteHead.sha
  // F327-1: an absent remote ref is missing provider state, never permission
  // to recreate/force the branch. Refuse before probing ancestry or pushing;
  // state, activity and the absent ref stay untouched.
  if (remoteSha === null) {
    return { ok: false, missionId, blockers: [refreshStaleBlocker({ prNumber: pr.number, branch: headRef, localTip, remoteSha: null })] }
  }
  if (remoteSha === localTip) {
    return commitRefreshedOpenPr(tower, { missionId, observed, previousHeadSha: pr.headSha, pushed: false })
  }
  let canFastForward = false
  try {
    canFastForward = await tower.isAncestor(tower.root, remoteSha, localTip)
  } catch {
    // A remote commit absent from the local object store cannot be proven an ancestor: treat as not fast-forwardable.
    canFastForward = false
  }
  if (!canFastForward) {
    return { ok: false, missionId, blockers: [refreshStaleBlocker({ prNumber: pr.number, branch: headRef, localTip, remoteSha })] }
  }
  try {
    // Non-force push: the refspec has no leading '+'. A rejected stale race fails here with no state written.
    await pushBranch(tower, { headRef, localBranch: mission.worktree.branch, remote: cfg.remote, worktreePath: mission.worktree.path })
  } catch (error) {
    const failure = toForgeError(error)
    if (failure.failureClass === 'stale-head') {
      let actual = remoteSha
      try {
        actual = (await readRemoteHead(tower, cfg.remote, headRef)).sha ?? remoteSha
      } catch {
        // keep the pre-push remote SHA when the re-read is unavailable
      }
      return { ok: false, missionId, blockers: [refreshStaleBlocker({ prNumber: pr.number, branch: headRef, localTip, remoteSha: actual })] }
    }
    return forgeFailureResult(missionId, failure)
  }
  let refreshed
  try {
    refreshed = await readProviderObservation(provider, pr)
  } catch (error) {
    return forgeFailureResult(missionId, error, { details: { pushedHeadSha: localTip, reconcile: 'the fast-forward push succeeded; retry landing.open or landing.sync to refresh the provider observation' } })
  }
  if (refreshed.state === 'merged') {
    const merged = await commitObservedMerged(tower, { missionId, observed: refreshed })
    return { ...merged, alreadyOpened: true, pushed: true }
  }
  if (refreshed.state === 'closed') return commitClosedObservation(tower, { missionId, observed: refreshed, source: 'landing.open' })
  return commitRefreshedOpenPr(tower, { missionId, observed: refreshed, previousHeadSha: pr.headSha, pushed: true })
}

/**
 * Clear one recorded intent after a definitive (non-retryable) refusal so the
 * next explicit call starts clean. Unknown/transient failures keep the intent.
 * @param {any} tower @param {string} intentId @param {string} missionId @param {string} text
 */
async function clearDefinitiveOpenIntent(tower, intentId, missionId, text) {
  const now = Date.now()
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!state.forgeIntent || state.forgeIntent.id !== intentId) return
    delete state.forgeIntent
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await appendForgeActivity(tower, { at: now, type: 'forge', missionId, text })
  })
}

/**
 * Commit one validated provider PR observation as the mission's identity and
 * clear the matching open intent in the same state write. Emits
 * `tower.mission.pr-opened` exactly once for an open PR newly bound here.
 * @param {any} tower
 * @param {{ intent: any, observed: Record<string, any>, opened: 'created'|'found'|'reconciled' }} input
 */
async function commitOpenedIdentity(tower, { intent, observed, opened }) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, intent.missionId)
    if (!mission) return missingMission(intent.missionId)
    const previous = mission.pr
    const record = buildPrRecord(previous, observed, now)
    if (previous && previous.provider === record.provider && previous.repo === record.repo && previous.number === record.number
      && previous.headSha === record.headSha && previous.state === record.state && state.forgeIntent?.id !== intent.id) {
      return alreadyOpenedResult(mission)
    }
    mission.pr = record
    const hadIdentity = Boolean(previous && previous.provider === record.provider && previous.repo === record.repo && previous.number === record.number)
    if (state.forgeIntent?.id === intent.id) delete state.forgeIntent
    state.revision += 1
    state.updatedAt = now
    let emitted = null
    if (!hadIdentity && record.state === 'open') {
      emitted = appendForgeAutomaticEvent(state, prOpenedEvent(state, record, { missionId: mission.id }), now)
    }
    validateState(state, tower.paths.state)
    const reports = await tower.writeState(state, held)
    await appendForgeActivity(tower, {
      at: now,
      type: 'forge',
      missionId: mission.id,
      text: `PR #${record.number} ${opened === 'created' ? 'opened' : opened === 'found' ? 'found existing' : 'reconciled'} for ${mission.id} at ${record.headSha.slice(0, 12)} (${record.repo}, base ${record.baseRef})${emitted ? `; event ${emitted.id}` : ''}`,
    })
    return {
      ok: true,
      missionId: mission.id,
      opened: opened === 'created',
      alreadyOpened: opened !== 'created',
      ...(opened === 'reconciled' ? { reconciled: true } : {}),
      message: `PR #${record.number} ${opened === 'created' ? 'created' : opened === 'found' ? 'already existed and was bound' : 'reconciled'} for ${mission.id}: ${record.url} (${record.headSha.slice(0, 12)} -> ${record.baseRef})`,
      pr: publicPrView(record),
      landingOrigin: mission.landingOrigin ?? null,
      ...(Array.isArray(reports) && reports.length > 0 ? { resolvedFindings: reports[0] } : {}),
    }
  })
}

/**
 * Continue an already-recorded open intent: reconcile provider/remote first,
 * then push when needed and find-or-create the single PR.
 * @param {any} tower
 * @param {{ intent: any, mission: any, cfg: any, provider: any, remote: any, title?: string, body?: string }} ctx
 */
async function continueOpenIntent(tower, ctx) {
  const { intent, mission, cfg, provider, remote } = ctx
  if (!isValidForgeRepo(intent.repo) || !isValidBranchRef(intent.headRef) || !isValidBranchRef(intent.baseRef)) {
    await clearDefinitiveOpenIntent(tower, intent.id, intent.missionId, `refused invalid recorded forge intent ${intent.id}`)
    return { ok: false, missionId: intent.missionId, blockers: [prerequisiteBlocker('recorded forge intent has an invalid repository or branch identity', 'inspect state.forgeIntent and clear it through landing.sync or restore the original configuration')] }
  }
  try {
    // 1. Reconcile: an earlier attempt may have created the PR already.
    const existing = await forgeReadRetry(() => provider.findByHead({ repo: intent.repo, headRef: intent.headRef, baseRef: intent.baseRef }))
    if (existing) {
      const normalized = normalizeForgeObservation(existing, { provider: cfg.provider, repo: intent.repo })
      if (!normalized) throw malformed('provider findByHead returned a malformed change request')
      return await commitOpenedIdentity(tower, { intent, observed: normalized, opened: 'reconciled' })
    }
    // 2. Remote branch state: never force-push or duplicate.
    const remoteHead = await readRemoteHead(tower, intent.remote, intent.headRef)
    if (remoteHead.sha !== null && remoteHead.sha !== intent.localTip) {
      throw new ForgeError('stale-head', `remote branch ${intent.headRef} is at ${remoteHead.sha} but the recorded local tip is ${intent.localTip}; refusing to force-push or open a PR for a moved head`, { details: { acceptedSha: intent.localTip, landedSha: remoteHead.sha } })
    }
    if (remoteHead.sha === null) {
      if (!mission.worktree?.path || !mission.worktree?.branch) {
        return { ok: false, missionId: intent.missionId, blockers: [prerequisiteBlocker(`mission ${intent.missionId} has no provisioned worktree branch to push`, 'provision the mission worktree before opening a PR')] }
      }
      await pushBranch(tower, { headRef: intent.headRef, localBranch: mission.worktree.branch, remote: intent.remote, worktreePath: mission.worktree.path })
    }
    // 3. Create once; a cross-process race that already created the PR is
    //    reconciled by findByHead rather than surfacing as an error.
    let created
    try {
      const title = typeof ctx.title === 'string' && ctx.title.trim().length > 0 ? ctx.title.trim().slice(0, 256) : `tower: ${mission.id} — ${String(mission.title ?? 'mission')}`.slice(0, 256)
      const body = typeof ctx.body === 'string' && ctx.body.length > 0 ? ctx.body.slice(0, 60000) : `Tower mission ${mission.id}: ${String(mission.title ?? '')}\n\nPR landing from ${intent.headRef} into ${intent.baseRef} at ${intent.localTip}.`
      created = await provider.createChangeRequest({ repo: intent.repo, headRef: intent.headRef, baseRef: intent.baseRef, title, body, draft: false })
    } catch (error) {
      const failure = toForgeError(error)
      if (failure.marker === 'already-exists' || /already exists|already open a pull request/i.test(failure.message)) {
        const found = await forgeReadRetry(() => provider.findByHead({ repo: intent.repo, headRef: intent.headRef, baseRef: intent.baseRef }))
        if (found) {
          const normalized = normalizeForgeObservation(found, { provider: cfg.provider, repo: intent.repo })
          if (!normalized) throw malformed('provider returned a malformed change request after create collision')
          return await commitOpenedIdentity(tower, { intent, observed: normalized, opened: 'found' })
        }
      }
      throw failure
    }
    const normalized = normalizeForgeObservation(created, { provider: cfg.provider, repo: intent.repo })
    if (!normalized) throw malformed('provider createChangeRequest returned a malformed change request')
    return await commitOpenedIdentity(tower, { intent, observed: normalized, opened: 'created' })
  } catch (error) {
    const failure = toForgeError(error)
    // Transient/unknown outcome: keep the write-ahead intent so the next call
    // reconciles with findByHead/ls-remote before resubmitting.
    if (failure.retryable === true && failure.failureClass === 'unreachable') return forgeFailureResult(intent.missionId, failure, { details: { intentId: intent.id, reconcile: 'landing.open or landing.sync re-probes the provider and remote branch before resubmitting' } })
    await clearDefinitiveOpenIntent(tower, intent.id, intent.missionId, `cleared open intent ${intent.id} after definitive ${failure.failureClass}: ${failure.message.slice(0, 200)}`)
    return forgeFailureResult(intent.missionId, failure)
  }
}

/**
 * Ensure the mission's branch is pushed and exactly one PR is bound. Must be
 * called while holding the repository git mutex (public openPullRequest and
 * forge-merge both do). Returns the public result shape.
 * @param {any} tower
 * @param {{ missionId: string, preflight: any, remote: any, title?: string, body?: string }} input
 */
export async function ensurePrOpenLocked(tower, { missionId, preflight, remote, title, body }) {
  const { cfg, provider } = preflight
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let state = await tower.load()
    let mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    if (!isPrLanding(mission)) {
      return { ok: false, missionId, blockers: [prerequisiteBlocker(`mission ${missionId} uses landing "${missionLandingMode(mission)}"; PR open requires landing "pr"`, 'choose landing:"pr" while the mission is not in progress; Tower never switches modes automatically')] }
    }
    if (mission.pr) {
      const problem = identityConfigProblem(state, mission, cfg, remote)
      if (problem) return { ok: false, missionId, blockers: [prerequisiteBlocker(`recorded PR identity is inconsistent: ${problem}`, 'restore the original forge.provider/remote/base or open a new mission; Tower never retargets a recorded PR')] }
      return alreadyOpenedResult(mission)
    }
    const headRef = mission.worktree?.branch
    if (typeof headRef !== 'string' || !isValidBranchRef(headRef)) {
      return { ok: false, missionId, blockers: [prerequisiteBlocker(`mission ${missionId} has no valid worktree branch to push`, 'provision the mission worktree before opening a PR')] }
    }
    if (!isValidBranchRef(state.base)) {
      return { ok: false, missionId, blockers: [prerequisiteBlocker('the recorded base is not a valid branch ref', 're-record the base through repo.init reanchor')] }
    }
    if (state.forgeIntent) {
      const pending = state.forgeIntent
      if (pending.missionId !== mission.id || pending.op !== 'open') {
        return { ok: false, missionId, blockers: [{ code: 'forge-intent-pending', detail: `forge intent ${pending.id} (${pending.op} for ${pending.missionId}) is pending; reconcile it before opening another PR`, remedy: pending.op === 'merge' ? 'run landing.sync or landing.land to reconcile the pending merge intent' : 'retry the pending operation for that mission' }] }
      }
      if (pending.provider !== cfg.provider || pending.repo !== remote.repo || pending.remote !== cfg.remote || pending.headRef !== headRef || pending.baseRef !== state.base) {
        return { ok: false, missionId, blockers: [prerequisiteBlocker(`pending open intent ${pending.id} was recorded for ${pending.repo} ${pending.headRef}->${pending.baseRef}, which no longer matches the current landing configuration`, 'restore the original configuration or wait for/clear the intent through landing.sync')] }
      }
      return continueOpenIntent(tower, { intent: pending, mission, cfg, provider, remote, title, body })
    }
    let localTip
    try {
      localTip = await tower.branchTip(mission)
    } catch (error) {
      return { ok: false, missionId, blockers: [prerequisiteBlocker(`mission branch ${headRef} cannot be resolved: ${String(error?.message ?? error).slice(0, 200)}`, 'check the mission worktree and branch before opening a PR')] }
    }
    if (!isFullSha(localTip)) {
      return { ok: false, missionId, blockers: [prerequisiteBlocker('the local mission branch tip is not a 40-hex commit', 'inspect the mission worktree branch and retry')] }
    }
    const recorded = await recordForgeIntent(tower, {
      expectedRevision: state.revision,
      op: 'open',
      missionId: mission.id,
      provider: cfg.provider,
      repo: remote.repo,
      remote: cfg.remote,
      headRef,
      baseRef: state.base,
      localTip,
    })
    if (recorded.retry) continue
    if (recorded.blocker) return { ok: false, missionId, blockers: [recorded.blocker] }
    state = await tower.load()
    mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    return continueOpenIntent(tower, { intent: recorded.intent, mission, cfg, provider, remote, title, body })
  }
  return { ok: false, missionId, blockers: [{ code: 'stale-base', detail: 'tower state changed while the forge open intent was being recorded; retry landing.open', retryable: true }] }
}

/**
 * `landing.open`: push the mission branch to the configured remote and find or
 * create exactly one PR, persisting the validated identity.
 * @param {any} tower
 * @param {{ missionId: string, title?: string, body?: string, signal?: AbortSignal }} input
 */
export async function openPullRequest(tower, input) {
  const missionId = typeof input?.missionId === 'string' ? input.missionId.trim() : ''
  if (missionId.length === 0) return missingMission(String(input?.missionId ?? ''))
  const state0 = await tower.load()
  const mission0 = findMission(state0, missionId)
  if (!mission0) return missingMission(missionId)
  if (!isPrLanding(mission0)) {
    return { ok: false, missionId, blockers: [prerequisiteBlocker(`mission ${missionId} uses landing "${missionLandingMode(mission0)}"; PR open requires landing "pr"`, 'choose landing:"pr" while the mission is not in progress; Tower never switches modes automatically')] }
  }
  const preflight = await prPreflight(tower, mission0)
  if (!preflight.ok) return { ok: false, missionId, blockers: [preflight.blocker] }
  const remote = await resolveRemoteRepository(tower, preflight.cfg)
  if (!remote.ok) return { ok: false, missionId, blockers: [remote.blocker] }
  return tower.deps.store.withGitLock(
    tower.paths,
    async () => {
      const state = await tower.load()
      const mission = findMission(state, missionId)
      if (!mission) return missingMission(missionId)
      if (mission.pr) {
        const problem = identityConfigProblem(state, mission, preflight.cfg, remote)
        if (problem) return { ok: false, missionId, blockers: [prerequisiteBlocker(`recorded PR identity is inconsistent: ${problem}`, 'restore the original forge.provider/remote/base or open a new mission; Tower never retargets a recorded PR')] }
        if (state.forgeIntent?.missionId === mission.id && state.forgeIntent.op === 'merge') {
          return { ok: false, missionId, blockers: [{ code: 'forge-intent-pending', detail: `merge intent ${state.forgeIntent.id} is pending for mission ${mission.id}; reconcile it before pushing new commits to its PR`, remedy: 'retry landing.sync or mission.merge/landing.land to reconcile the recorded merge intent first; no push was made' }] }
        }
        if (state.forgeIntent?.missionId === mission.id && state.forgeIntent.op === 'open') {
          const now = Date.now()
          await tower.withStateLock(async (_paths, held) => {
            const fresh = await tower.load()
            if (fresh.forgeIntent?.id === state.forgeIntent.id) {
              delete fresh.forgeIntent
              fresh.revision += 1
              fresh.updatedAt = now
              await tower.writeState(fresh, held)
            }
          })
        }
        return refreshExistingOpenPr(tower, { missionId, mission, preflight, remote })
      }
      return ensurePrOpenLocked(tower, { missionId, preflight, remote, title: input?.title, body: input?.body })
    },
    tower.gitMutexOptions({ phase: 'forge-open', timeoutMs: OPEN_LOCK_TIMEOUT_MS, tool: 'landing.open', signal: input?.signal }),
  )
}
