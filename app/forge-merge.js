// PR landing merge use case (#266, ADR 0020): one gate, two landing paths.
//
// Reached by `mission.merge` (including its durable merge job and the scheduler
// autoMerge path), which routes here when the mission's landing mode is `pr`,
// and by the explicit `landing.land` resource method. It shares the Tower gate
// (completion, review bound to the accepted SHA, acceptance, scope, tests,
// dependencies) and never bypasses it. A head-SHA-guarded provider merge is
// preceded by a write-ahead `forgeIntent {op:"merge"}`; unknown outcomes retain
// the intent for reconciliation and are never blindly resubmitted.
// @ts-check
import {
  FORGE_FAILURE_REMEDIES,
  ForgeError,
  isFullSha,
  isPrLanding,
  missionLandingMode,
  publicPrView,
  toForgeError,
} from '../domain/forge/model.js'
import { acceptedHeadOf, applyPrOpen, buildForgeIntent, markPrStale } from '../domain/forge/state.js'
import { prStaleEvent } from '../domain/forge/events.js'
import { validateState } from '../domain/state.js'
import {
  appendForgeActivity,
  appendForgeAutomaticEvent,
  forgeFailureResult,
  identityConfigProblem,
  malformed,
  prPreflight,
  resolveRemoteRepository,
} from './forge-support.js'
import { ensurePrOpenLocked } from './forge-open.js'
import { commitClosedObservation, commitObservedMerged, readProviderObservation } from './forge-sync.js'

const MERGE_LOCK_TIMEOUT_MS = 120000

/** @param {any} state @param {string} missionId */
function findMission(state, missionId) {
  return (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry?.id === missionId) ?? null
}

/** @param {string} missionId */
function missingMission(missionId) {
  return { ok: false, missionId, blockers: [{ code: 'mission-missing', detail: `unknown mission "${missionId}"` }] }
}

/** @param {any} mission */
function alreadyMergedResult(mission) {
  const origin = mission.landingOrigin ?? 'pr-external'
  return {
    ok: true,
    missionId: mission.id,
    merged: true,
    alreadyMerged: true,
    reconciled: false,
    mergedCommit: mission.mergedCommit ?? mission.pr?.mergedCommit ?? null,
    landingOrigin: origin,
    pr: publicPrView(mission.pr),
    message: `mission ${mission.id} is already merged at ${String(mission.mergedCommit ?? '').slice(0, 12)} (landing origin ${origin}); no second merge was attempted`,
  }
}

/**
 * Explicit stale-head blocker naming both full SHAs.
 * @param {{ acceptedSha: string, landedSha: string, prNumber: number }} input
 */
export function staleHeadBlocker({ acceptedSha, landedSha, prNumber }) {
  const remedy = FORGE_FAILURE_REMEDIES['stale-head']
  return {
    code: 'stale-head',
    class: 'stale-head',
    detail: `PR #${prNumber} head moved: accepted ${acceptedSha} but landed/provider head is ${landedSha}; remedy: ${remedy}`,
    remedy,
    details: { acceptedSha, landedSha, prNumber, class: 'stale-head' },
  }
}

/** @param {any} observed @param {any} pr */
function protectedBlocker(observed, pr) {
  const remedy = FORGE_FAILURE_REMEDIES.protected
  const parts = []
  if (observed.protectedReason) parts.push(observed.protectedReason)
  if (observed.draft === true) parts.push('the pull request is a draft')
  if (observed.mergeable === false) parts.push('the pull request is not mergeable (conflict or unresolved state)')
  const checks = observed.checks
  if (checks && (checks.failing > 0 || checks.pending > 0 || checks.state === 'failing' || checks.state === 'pending')) {
    parts.push(`checks: ${checks.failing} failing, ${checks.pending} pending, ${checks.passing} passing of ${checks.total} (state ${checks.state})`)
  }
  if (parts.length === 0) parts.push(`provider reports mergeReady=${String(observed.mergeReady)} mergeable=${String(observed.mergeable)} mergeable_state=${String(observed.mergeableState)}`)
  return {
    code: 'protected',
    class: 'protected',
    detail: `PR #${pr.number} cannot be merged now: ${parts.join('; ')}; remedy: ${remedy}`,
    remedy,
    details: { prNumber: pr.number, mergeable: observed.mergeable ?? null, mergeableState: observed.mergeableState ?? null, checks: checks ?? null, protectedReason: observed.protectedReason ?? null, class: 'protected' },
  }
}

/** @param {any} observed */
function readinessBlocks(observed) {
  if (observed.draft === true) return true
  if (['blocked', 'dirty', 'draft', 'behind'].includes(observed.mergeableState ?? '')) return true
  if (observed.mergeable === false) return true
  if (observed.mergeReady !== true) return true
  return false
}

/**
 * Persist the stale observed head and emit `tower.mission.pr-stale` once for
 * this accepted/landed SHA pair. Returns the blocker.
 * @param {any} tower @param {{ missionId: string, observed: Record<string, any>, acceptedSha: string, now: number }} input
 */
async function recordStaleHead(tower, { missionId, observed, acceptedSha, now }) {
  const landedSha = observed.headSha
  const blocker = staleHeadBlocker({ acceptedSha, landedSha, prNumber: observed.number })
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, missionId)
    if (!mission || mission.status === 'merged' || !mission.pr) return
    const outcome = markPrStale({ mission, observed, acceptedSha, landedSha, now })
    state.revision += 1
    state.updatedAt = now
    let emitted = null
    if (outcome.changed) emitted = appendForgeAutomaticEvent(state, prStaleEvent(state, mission.pr, { missionId, acceptedSha, landedSha }), now)
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await appendForgeActivity(tower, {
      at: now,
      type: 'forge',
      missionId,
      text: `PR #${mission.pr.number} stale head: accepted ${acceptedSha.slice(0, 12)} landed ${landedSha.slice(0, 12)}${emitted ? `; event ${emitted.id}` : ''}`,
    })
  })
  return blocker
}

/**
 * Clear a merge intent after a definitive provider refusal, optionally
 * recording the stale provider head observed from a follow-up read.
 * @param {any} tower
 * @param {{ intentId: string, missionId: string, observed: Record<string, any> | null, acceptedSha: string, landedSha: string, markStale: boolean }} input
 */
async function clearMergeIntentAfterDefinitiveFailure(tower, { intentId, missionId, observed, acceptedSha, landedSha, markStale }) {
  const now = Date.now()
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, missionId)
    if (!mission) return
    let changed = false
    if (state.forgeIntent?.id === intentId) {
      delete state.forgeIntent
      changed = true
    }
    if (markStale && mission.status !== 'merged' && mission.pr) {
      const source = observed && observed.state === 'open' ? observed : { ...(observed ?? mission.pr), state: 'open', headSha: landedSha }
      const outcome = markPrStale({ mission, observed: source, acceptedSha, landedSha, now })
      if (outcome.changed) appendForgeAutomaticEvent(state, prStaleEvent(state, mission.pr, { missionId, acceptedSha, landedSha }), now)
      changed = true
    }
    if (!changed) return
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await appendForgeActivity(tower, { at: now, type: 'forge', missionId, text: `cleared merge intent ${intentId} after definitive provider refusal${markStale ? `; stale accepted ${acceptedSha.slice(0, 12)} landed ${landedSha.slice(0, 12)}` : ''}` })
  })
}

/**
 * Merge one PR-mode mission through the forge under the shared Tower gate and
 * a head-SHA guard. Used by app/merge.js and `landing.land`.
 * @param {any} tower
 * @param {{ missionId: string, signal?: AbortSignal }} input
 */
export async function mergePullRequest(tower, input) {
  const missionId = typeof input?.missionId === 'string' ? input.missionId.trim() : ''
  if (missionId.length === 0) return missingMission(String(input?.missionId ?? ''))
  const state0 = await tower.load()
  const mission0 = findMission(state0, missionId)
  if (!mission0) return missingMission(missionId)
  if (!isPrLanding(mission0)) {
    return { ok: false, missionId, blockers: [{ code: 'forge-unavailable', detail: `mission ${missionId} uses landing "${missionLandingMode(mission0)}"; landing.land requires landing "pr" (use mission.merge for the local branch path)`, remedy: 'call mission.merge for branch landing, or choose landing:"pr" while the mission is not in progress' }] }
  }
  if (mission0.status === 'merged' && mission0.pr?.state === 'merged') return alreadyMergedResult(mission0)
  const preflight = await prPreflight(tower, mission0)
  if (!preflight.ok) return { ok: false, missionId, blockers: [preflight.blocker] }
  const remote = await resolveRemoteRepository(tower, preflight.cfg)
  if (!remote.ok) return { ok: false, missionId, blockers: [remote.blocker] }
  return tower.deps.store.withGitLock(
    tower.paths,
    async () => mergePrLocked(tower, { missionId, preflight, remote }),
    tower.gitMutexOptions({ phase: 'forge-merge', timeoutMs: MERGE_LOCK_TIMEOUT_MS, tool: 'mission.merge', signal: input?.signal }),
  )
}

/**
 * @param {any} tower
 * @param {{ missionId: string, preflight: any, remote: any }} ctx
 */
async function mergePrLocked(tower, { missionId, preflight, remote }) {
  const { cfg, provider, capabilities } = preflight
  let state = await tower.load()
  let mission = findMission(state, missionId)
  if (!mission) return missingMission(missionId)
  if (!isPrLanding(mission)) return { ok: false, missionId, blockers: [{ code: 'forge-unavailable', detail: `mission ${missionId} is no longer in PR landing mode`, remedy: 'retry from a fresh plan state' }] }
  if (mission.status === 'merged' && mission.pr?.state === 'merged') return alreadyMergedResult(mission)
  if (mission.pr) {
    const problem = identityConfigProblem(state, mission, cfg, remote)
    if (problem) return { ok: false, missionId, blockers: [{ code: 'forge-unavailable', detail: `recorded PR identity is inconsistent: ${problem}; remedy: restore the original configuration or open a new mission — Tower never retargets a recorded PR`, remedy: 'restore the original configuration or open a new mission' }] }
  }

  // Reconcile a previously recorded intent for this mission before anything new.
  if (state.forgeIntent) {
    const pending = state.forgeIntent
    if (pending.missionId !== mission.id) {
      return { ok: false, missionId, blockers: [{ code: 'forge-intent-pending', detail: `forge intent ${pending.id} (${pending.op} for ${pending.missionId}) is pending; reconcile it before another forge mutation`, remedy: 'run landing.sync or the pending operation for that mission first' }] }
    }
    if (pending.op === 'open') {
      const opened = await ensurePrOpenLocked(tower, { missionId, preflight, remote })
      if (!opened.ok) return opened
      state = await tower.load()
      mission = findMission(state, missionId)
      if (!mission) return missingMission(missionId)
      if (mission.status === 'merged' && mission.pr?.state === 'merged') return alreadyMergedResult(mission)
    } else if (pending.op === 'merge') {
      if (!mission.pr || mission.pr.number !== pending.prNumber || mission.pr.repo !== pending.repo) {
        return { ok: false, missionId, blockers: [{ code: 'forge-intent-pending', detail: `merge intent ${pending.id} does not match the recorded PR identity for ${missionId}`, remedy: 'inspect state.forgeIntent/state.pr and restore the recorded identity or repair state manually' }] }
      }
      let freshObs
      try {
        freshObs = await readProviderObservation(provider, mission.pr)
      } catch (error) {
        return forgeFailureResult(missionId, error, { details: { intentId: pending.id, reconcile: 'provider could not be read to reconcile the recorded merge intent; retry landing.sync or this call, nothing was resubmitted' } })
      }
      if (freshObs.state === 'merged') return commitObservedMerged(tower, { missionId, observed: freshObs, origin: 'pr-tower', method: pending.method })
      if (freshObs.state === 'closed') return commitClosedObservation(tower, { missionId, observed: freshObs, source: 'forge merge reconcile' })
      // Provider authoritatively reports the PR still open: the previous merge
      // did not land. Clear the reconciled intent and proceed with a fresh,
      // newly guarded attempt.
      const now = Date.now()
      await tower.withStateLock(async (_paths, held) => {
        const latest = await tower.load()
        if (latest.forgeIntent?.id !== pending.id) return
        delete latest.forgeIntent
        latest.revision += 1
        latest.updatedAt = now
        validateState(latest, tower.paths.state)
        await tower.writeState(latest, held)
        await appendForgeActivity(tower, { at: now, type: 'forge', missionId, text: `reconciled merge intent ${pending.id}: provider reports PR #${mission.pr.number} still open, previous attempt did not land; retry allowed` })
      })
      state = await tower.load()
      mission = findMission(state, missionId)
      if (!mission) return missingMission(missionId)
    }
  }

  // Ensure the PR exists/binds through the same idempotent open use case.
  if (!mission.pr) {
    const opened = await ensurePrOpenLocked(tower, { missionId, preflight, remote })
    if (!opened.ok) return opened
    state = await tower.load()
    mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    if (!mission.pr) return { ok: false, missionId, blockers: [{ code: 'forge-unavailable', detail: 'PR open returned without a recorded PR identity', remedy: 'retry landing.open and inspect landing.status' }] }
  }
  const pr = mission.pr
  let observed
  try {
    observed = await readProviderObservation(provider, pr)
  } catch (error) {
    return forgeFailureResult(missionId, error)
  }
  if (observed.state === 'merged') return commitObservedMerged(tower, { missionId, observed })
  if (observed.state === 'closed') return commitClosedObservation(tower, { missionId, observed, source: 'landing merge' })

  const now = Date.now()
  const acceptedSha = acceptedHeadOf(state, mission) ?? pr.headSha
  const staleByProvider = observed.headSha !== acceptedSha
  const gate = await tower.evaluateGate({ missionId, action: 'merge', remote: true })
  const blockers = [...(gate?.blockers ?? [])]
  if (staleByProvider) {
    const staleBlocker = await recordStaleHead(tower, { missionId, observed, acceptedSha, now })
    blockers.push(staleBlocker)
    return { ok: false, missionId, blockers, ...(gate?.branchTip ? { branchTip: gate.branchTip } : {}), ...(observed.headSha ? { providerHeadSha: observed.headSha } : {}) }
  }
  if (blockers.length > 0) return { ok: false, missionId, blockers }

  // Method capability check before the provider mutation.
  const method = cfg.mergeMethod
  const available = Array.isArray(observed.mergeMethods) && observed.mergeMethods.length > 0
    ? observed.mergeMethods
    : Array.isArray(capabilities?.mergeMethods) && capabilities.mergeMethods.length > 0
      ? capabilities.mergeMethods
      : null
  if (available && !available.includes(method)) {
    const remedy = `${FORGE_FAILURE_REMEDIES['method-not-allowed']} (${pr.repo} supports: ${available.join(', ')})`
    return {
      ok: false,
      missionId,
      blockers: [{
        code: 'method-not-allowed',
        class: 'method-not-allowed',
        detail: `merge method "${method}" is not allowed by ${pr.repo}; provider supports: ${available.join(', ')}; remedy: ${remedy}`,
        remedy,
        details: { configuredMethod: method, availableMethods: available, class: 'method-not-allowed' },
      }],
    }
  }
  if (readinessBlocks(observed)) {
    const blocker = protectedBlocker(observed, pr)
    // Record the refreshed checks/readiness observation for observability;
    // this writes no intent and calls no merge.
    await tower.withStateLock(async (_paths, held) => {
      const latest = await tower.load()
      const target = findMission(latest, missionId)
      if (!target || target.status === 'merged' || !target.pr || latest.forgeIntent) return
      applyPrOpen({ mission: target, observed, now, acceptedSha: observed.headSha })
      latest.revision += 1
      latest.updatedAt = now
      validateState(latest, tower.paths.state)
      await tower.writeState(latest, held)
      await appendForgeActivity(tower, { at: now, type: 'forge', missionId, text: `PR #${pr.number} readiness blocked merge: ${blocker.detail.slice(0, 260)}` })
    })
    return { ok: false, missionId, blockers: [blocker] }
  }

  // Write-ahead merge intent + refreshed open observation in one state write.
  let recorded = null
  for (let attempt = 0; attempt < 3 && !recorded; attempt += 1) {
    const outcome = await tower.withStateLock(async (_paths, held) => {
      const latest = await tower.load()
      const target = findMission(latest, missionId)
      if (!target) return { blocker: { code: 'mission-missing', detail: `unknown mission "${missionId}"` } }
      if (target.status === 'merged' && target.pr?.state === 'merged') return { already: alreadyMergedResult(target) }
      if (latest.forgeIntent) return { blocker: { code: 'forge-intent-pending', detail: `forge intent ${latest.forgeIntent.id} (${latest.forgeIntent.op} for ${latest.forgeIntent.missionId}) is pending; reconcile it before merging`, remedy: 'retry landing.sync or the same call to reconcile' } }
      // The gate and provider observation above were evaluated against `state`.
      // A newer revision means a review/hold/blocker may have landed since:
      // never spend the stale gate on a merge intent. Refuse retryably and let
      // the caller re-enter through the full gate + observation path.
      if (latest.revision !== state.revision) return { staleGate: { gateRevision: state.revision, currentRevision: latest.revision } }
      const startedAt = Date.now()
      const seq = (Number.isInteger(latest.forgeSeq) ? latest.forgeSeq : 0) + 1
      const intent = buildForgeIntent({
        seq,
        op: 'merge',
        missionId,
        provider: pr.provider,
        repo: pr.repo,
        remote: cfg.remote,
        headRef: pr.headRef ?? target.worktree.branch,
        baseRef: pr.baseRef,
        localTip: observed.headSha,
        expectedHeadSha: observed.headSha,
        method,
        prNumber: pr.number,
        now: startedAt,
      })
      applyPrOpen({ mission: target, observed, now: startedAt, acceptedSha: observed.headSha })
      latest.forgeSeq = seq
      latest.forgeIntent = intent
      latest.revision += 1
      latest.updatedAt = startedAt
      validateState(latest, tower.paths.state)
      await tower.writeState(latest, held)
      await appendForgeActivity(tower, { at: startedAt, type: 'forge', missionId, text: `forge intent ${intent.id}: merge PR #${pr.number} method=${method} expected head ${observed.headSha} (head-SHA guarded)` })
      return { intent }
    })
    if (outcome.already) return outcome.already
    if (outcome.blocker) return { ok: false, missionId, blockers: [outcome.blocker] }
    if (outcome.staleGate) {
      const { gateRevision, currentRevision } = outcome.staleGate
      return {
        ok: false,
        missionId,
        blockers: [{
          code: 'stale-base',
          detail: `tower state changed after the PR merge gate was evaluated (gate revision ${gateRevision}, current revision ${currentRevision}); no merge intent was recorded and the provider was not called — retry so the gate and provider observation are evaluated against the current state`,
          remedy: 'retry landing.land or mission.merge; the fresh call re-evaluates the full Tower gate against the current state',
          retryable: true,
          details: { expectedRevision: gateRevision, actualRevision: currentRevision, retryable: true },
        }],
      }
    }
    if (outcome.intent) recorded = outcome.intent
  }
  if (!recorded) return { ok: false, missionId, blockers: [{ code: 'stale-base', detail: 'tower state changed while recording the forge merge intent; retry', retryable: true }] }

  let merged
  try {
    merged = await provider.merge({ repo: pr.repo, number: pr.number, method, headSha: observed.headSha })
  } catch (error) {
    const failure = toForgeError(error)
    if (failure.failureClass === 'unreachable') {
      // Unknown outcome: retain the intent. Reconciliation on the next call or
      // landing.sync decides whether the provider merged; never resubmit blindly here.
      return forgeFailureResult(missionId, failure, { details: { intentId: recorded.id, expectedHeadSha: observed.headSha, method, prNumber: pr.number, reconcile: 'outcome unknown: retry landing.sync or mission.merge/landing.land; the recorded merge intent is reconciled with the provider before any resubmission' } })
    }
    if (failure.failureClass === 'stale-head') {
      let latestObs = null
      let landedSha = failure.details?.landedSha && isFullSha(failure.details.landedSha) ? failure.details.landedSha : observed.headSha
      try {
        latestObs = await readProviderObservation(provider, pr)
        if (latestObs.state === 'merged') return commitObservedMerged(tower, { missionId, observed: latestObs, origin: 'pr-tower', method })
        if (latestObs.state === 'open') landedSha = latestObs.headSha
      } catch {
        // keep the provider-reported/observed landed SHA
      }
      const acceptedSha = failure.details?.acceptedSha && isFullSha(failure.details.acceptedSha) ? failure.details.acceptedSha : observed.headSha
      await clearMergeIntentAfterDefinitiveFailure(tower, { intentId: recorded.id, missionId, observed: latestObs, acceptedSha, landedSha, markStale: true })
      return { ok: false, missionId, blockers: [{ ...staleHeadBlocker({ acceptedSha, landedSha, prNumber: pr.number }), ...(latestObs?.state === 'closed' ? { providerState: 'closed' } : {}) }] }
    }
    await clearMergeIntentAfterDefinitiveFailure(tower, { intentId: recorded.id, missionId, observed: null, acceptedSha: observed.headSha, landedSha: observed.headSha, markStale: false })
    return forgeFailureResult(missionId, failure, { details: { intentId: recorded.id, expectedHeadSha: observed.headSha, method, prNumber: pr.number } })
  }
  if (!merged || merged.merged !== true || !isFullSha(merged.commit)) {
    // Malformed success response: the provider may have merged; keep intent
    // for reconciliation instead of clearing it and risking a double merge.
    return forgeFailureResult(missionId, new ForgeError('unreachable', 'provider merge returned without a landed commit; outcome unknown', { retryable: false, details: { intentId: recorded.id, expectedHeadSha: observed.headSha } }), { details: { intentId: recorded.id, reconcile: 'retry landing.sync to observe whether the provider merged' } })
  }
  return commitObservedMerged(tower, {
    missionId,
    observed: { ...observed, state: 'merged', merged: true, mergedCommit: merged.commit, mergedAt: null, mergedBy: merged.mergedBy ?? null },
    origin: 'pr-tower',
    method,
  })
}

/**
 * `landing.land`: explicit sync PR merge through the shared gate. Refuses
 * branch-mode missions; `mission.merge` is the branch/local entry.
 * @param {any} tower
 * @param {{ missionId: string }} input
 */
export async function landPullRequest(tower, input) {
  return mergePullRequest(tower, input)
}
