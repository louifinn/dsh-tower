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
// @ts-check
import {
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
import { buildPrRecord } from '../domain/forge/state.js'
import { prOpenedEvent } from '../domain/forge/events.js'
import { validateState } from '../domain/state.js'
import {
  appendForgeActivity,
  appendForgeAutomaticEvent,
  forgeFailureResult,
  forgeReadRetry,
  malformed,
  prPreflight,
  prerequisiteBlocker,
  recordForgeIntent,
  resolveRemoteRepository,
} from './forge-support.js'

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

/**
 * Validate a persisted PR identity against the current landing configuration.
 * Never silently retargets a different repository/base/branch.
 * @param {any} state @param {any} mission @param {any} cfg @param {{repo: string}} remote
 */
export function identityConfigProblem(state, mission, cfg, remote) {
  const pr = mission.pr
  if (!pr) return null
  if (pr.provider !== cfg.provider) return `recorded PR #${pr.number} belongs to provider ${pr.provider}, but forge.provider is ${cfg.provider}`
  if (pr.repo !== remote.repo) return `recorded PR #${pr.number} belongs to ${pr.repo}, but remote ${cfg.remote} resolves to ${remote.repo}`
  if (pr.baseRef !== state.base) return `recorded PR #${pr.number} targets base ${pr.baseRef}, but the recorded base is ${state.base}`
  const branch = mission.worktree?.branch
  if (pr.headRef && pr.headRef !== branch) return `recorded PR #${pr.number} tracks head ${pr.headRef}, but mission ${mission.id} uses branch ${branch}`
  return null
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
        return alreadyOpenedResult(mission)
      }
      return ensurePrOpenLocked(tower, { missionId, preflight, remote, title: input?.title, body: input?.body })
    },
    tower.gitMutexOptions({ phase: 'forge-open', timeoutMs: OPEN_LOCK_TIMEOUT_MS, tool: 'landing.open', signal: input?.signal }),
  )
}
