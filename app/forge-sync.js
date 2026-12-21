// PR status read and refresh/reconcile use case (#266, ADR 0020).
//
// `landing.status` is a pure state read (no network, no secret). `landing.sync`
// refreshes one recorded PR from the provider, records checks/head/stale facts,
// reconciles external/human merges into `merged` with landing origin and
// never double-merges or marks a closed-unmerged PR as landed.
// @ts-check
import {
  forgeConfigOf,
  publicPrView,
  normalizeForgeObservation,
  missionLandingMode,
} from '../domain/forge/model.js'
import {
  acceptedHeadOf,
  applyPrClosed,
  applyPrMerged,
  applyPrOpen,
} from '../domain/forge/state.js'
import { prClosedEvent, prMergedEvent, prStaleEvent } from '../domain/forge/events.js'
import { validateState } from '../domain/state.js'
import {
  appendForgeActivity,
  appendForgeAutomaticEvent,
  forgeFailureResult,
  forgeReadRetry,
  identityConfigProblem,
  malformed,
  prPreflight,
  resolveRemoteRepository,
} from './forge-support.js'

/** @param {any} state @param {string} missionId */
function findMission(state, missionId) {
  return (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry?.id === missionId) ?? null
}

/** @param {string} missionId */
function missingMission(missionId) {
  return { ok: false, missionId, blockers: [{ code: 'mission-missing', detail: `unknown mission "${missionId}"` }] }
}

/**
 * Read one normalized provider observation through the bounded read retry.
 * @param {any} provider
 * @param {any} pr
 */
export async function readProviderObservation(provider, pr) {
  const raw = await forgeReadRetry(() => provider.readiness({ repo: pr.repo, number: pr.number }))
  const observed = normalizeForgeObservation(raw, { provider: pr.provider, repo: pr.repo, number: pr.number })
  if (!observed) throw malformed('provider readiness returned a malformed change-request observation')
  return observed
}

/**
 * Finalize a merged observation exactly once. A human/external merge observed
 * while no Tower merge intent exists records `pr-external`; a pending/recorded
 * Tower merge intent (or a Tower merge success) records `pr-tower`. The
 * provider commit is recorded as mergedCommit, stale markers are removed, the
 * forge/merge intents are cleared and `tower.mission.pr-merged` is appended in
 * the same state write. An already merged mission is returned as-is with no
 * provider call and no second merge.
 * @param {any} tower
 * @param {{ missionId: string, observed: Record<string, any>, origin?: 'pr-tower'|'pr-external'|null, method?: string|null }} input
 */
export async function commitObservedMerged(tower, { missionId, observed, origin: originOverride = null, method = null }) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    if (mission.status === 'merged') {
      let cleaned = false
      if (state.forgeIntent?.missionId === mission.id) {
        delete state.forgeIntent
        state.revision += 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        cleaned = true
      }
      return {
        ok: true,
        missionId: mission.id,
        merged: true,
        alreadyMerged: true,
        reconciled: cleaned,
        mergedCommit: mission.mergedCommit ?? mission.pr?.mergedCommit ?? null,
        landingOrigin: mission.landingOrigin ?? 'pr-external',
        pr: publicPrView(mission.pr),
        message: `mission ${mission.id} is already merged at ${String(mission.mergedCommit ?? '').slice(0, 12)} (${mission.landingOrigin ?? 'external'}); no second merge was attempted`,
      }
    }
    const intent = state.forgeIntent?.missionId === mission.id && state.forgeIntent.op === 'merge' ? state.forgeIntent : null
    const origin = originOverride ?? (intent ? 'pr-tower' : 'pr-external')
    const commit = observed.mergedCommit
    if (!commit) return { ok: false, missionId: mission.id, blockers: [{ code: 'unreachable', class: 'unreachable', detail: 'provider reported a merged PR without a landed commit; remedy: retry landing.sync after the provider settles', remedy: 'retry landing.sync after the provider settles' }] }
    const mergedBy = observed.mergedBy ? ` by ${observed.mergedBy}` : ''
    const note = origin === 'pr-tower'
      ? `PR #${mission.pr.number} merged through Tower via ${method ?? intent?.method ?? 'merge'} at ${commit} (landing origin pr-tower)`
      : `PR #${mission.pr.number} merged outside Tower at ${commit}${mergedBy} (landing origin pr-external)`
    const applied = applyPrMerged({ mission, observed: { ...observed, state: 'merged', mergedCommit: commit }, origin, now, note })
    if (state.forgeIntent?.missionId === mission.id) delete state.forgeIntent
    if (state.mergeIntent?.missionId === mission.id) delete state.mergeIntent
    state.revision += 1
    state.updatedAt = now
    appendForgeAutomaticEvent(state, prMergedEvent(state, mission.pr, {
      missionId: mission.id,
      landingOrigin: origin,
      mergeMethod: method ?? intent?.method ?? null,
      mergedCommit: commit,
    }), now)
    validateState(state, tower.paths.state)
    const reports = await tower.writeState(state, held)
    await appendForgeActivity(tower, {
      at: now,
      type: 'merge',
      missionId: mission.id,
      text: `PR #${mission.pr.number} merged at ${commit.slice(0, 12)} (landing origin ${origin})${observed.mergedBy ? `; provider merged_by ${observed.mergedBy}` : ''}`,
    })
    tower.emitEvents(applied.events, { revision: state.revision, at: now })
    return {
      ok: true,
      missionId: mission.id,
      merged: true,
      reconciled: true,
      mergedCommit: commit,
      landingOrigin: origin,
      ...(method ?? intent?.method ? { mergeMethod: method ?? intent?.method } : {}),
      pr: publicPrView(mission.pr),
      ...(Array.isArray(reports) && reports.length > 0 ? { resolvedFindings: reports[0] } : {}),
      message: `PR #${mission.pr.number} for ${mission.id} is merged at ${commit.slice(0, 12)} (landing origin ${origin}); merge intent cleared and no second merge was attempted`,
    }
  })
}

/**
 * Record a closed-unmerged observation: never marks the mission merged. The
 * intent is cleared, state records the closed PR and one pr-closed notice is
 * emitted; the caller receives the explicit pr-closed blocker.
 * @param {any} tower
 * @param {{ missionId: string, observed: Record<string, any>, source: string }} input
 */
export async function commitClosedObservation(tower, { missionId, observed, source }) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    if (mission.status === 'merged') {
      return { ok: true, missionId, merged: true, alreadyMerged: true, mergedCommit: mission.mergedCommit ?? null, landingOrigin: mission.landingOrigin ?? 'pr-external', pr: publicPrView(mission.pr), message: `mission ${mission.id} is already merged; ignoring late closed observation` }
    }
    const alreadyClosed = mission.pr?.state === 'closed' && mission.pr?.headSha === observed.headSha && !state.forgeIntent
    if (alreadyClosed) {
      return {
        ok: false,
        missionId,
        closed: true,
        pr: publicPrView(mission.pr),
        blockers: [{ code: 'pr-closed', detail: `PR #${mission.pr.number} for mission ${mission.id} is closed without merging; the mission is not merged and Tower did not fall back to branch mode`, remedy: `Tower has no method to reopen PR #${mission.pr.number} or create a replacement PR while it is recorded as closed: reopen it on GitHub (for example \`gh pr reopen ${mission.pr.number}\`) and run landing.sync before retrying, or abandon this mission and plan a new one; closed PRs are never auto-merged, double-merged or reopened by Tower` }],
      }
    }
    applyPrClosed({ mission, observed, now })
    if (state.forgeIntent?.missionId === mission.id) delete state.forgeIntent
    if (state.mergeIntent?.missionId === mission.id) delete state.mergeIntent
    state.revision += 1
    state.updatedAt = now
    appendForgeAutomaticEvent(state, prClosedEvent(state, mission.pr, { missionId }), now)
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await appendForgeActivity(tower, {
      at: now,
      type: 'forge',
      missionId,
      text: `PR #${mission.pr.number} closed without merging (observed via ${source}); mission stays ${mission.status}, forge intent cleared`,
    })
    return {
      ok: false,
      missionId,
      closed: true,
      pr: publicPrView(mission.pr),
      blockers: [{ code: 'pr-closed', detail: `PR #${mission.pr.number} for mission ${mission.id} was closed without merging; the mission is not marked merged and Tower did not fall back to branch mode`, remedy: `Tower has no method to reopen PR #${mission.pr.number} or create a replacement PR while it is recorded as closed: reopen it on GitHub (for example \`gh pr reopen ${mission.pr.number}\`) and run landing.sync before retrying, or abandon this mission and plan a new one; Tower never auto-merges, double-merges or reopens a closed PR` }],
    }
  })
}

/**
 * `landing.sync`: refresh one recorded PR and reconcile terminal provider state.
 * @param {any} tower
 * @param {{ missionId: string }} input
 */
export async function refreshPullRequest(tower, input) {
  const missionId = typeof input?.missionId === 'string' ? input.missionId.trim() : ''
  const state0 = await tower.load()
  const mission0 = findMission(state0, missionId)
  if (!mission0) return missingMission(missionId)
  if (!mission0.pr) {
    if (missionLandingMode(mission0) !== 'pr') {
      return { ok: true, missionId, landing: 'branch', pr: null, changed: false, message: `mission ${missionId} uses branch landing; no forge PR to sync` }
    }
    return { ok: false, missionId, blockers: [{ code: 'forge-unavailable', detail: `mission ${missionId} is in PR landing mode but has no recorded PR identity; run landing.open first`, remedy: 'call landing.open to push the branch and find or create the PR, then retry landing.sync' }] }
  }
  const preflight = await prPreflight(tower, mission0)
  if (!preflight.ok) return { ok: false, missionId, blockers: [preflight.blocker] }
  const remote = await resolveRemoteRepository(tower, preflight.cfg)
  if (!remote.ok) return { ok: false, missionId, blockers: [remote.blocker] }
  const problem = identityConfigProblem(state0, mission0, preflight.cfg, remote)
  if (problem) return { ok: false, missionId, blockers: [{ code: 'forge-unavailable', detail: `recorded PR identity is inconsistent: ${problem}; remedy: restore the original configuration or open a new mission — Tower never retargets a recorded PR`, remedy: 'restore the original configuration or open a new mission' }] }
  let observed
  try {
    observed = await readProviderObservation(preflight.provider, mission0.pr)
  } catch (error) {
    return forgeFailureResult(missionId, error)
  }
  if (observed.state === 'merged') return commitObservedMerged(tower, { missionId, observed })
  if (observed.state === 'closed') return commitClosedObservation(tower, { missionId, observed, source: 'landing.sync' })
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = findMission(state, missionId)
    if (!mission) return missingMission(missionId)
    if (mission.status === 'merged') {
      return { ok: true, missionId, merged: true, alreadyMerged: true, reconciled: false, changed: false, mergedCommit: mission.mergedCommit ?? null, landingOrigin: mission.landingOrigin ?? 'pr-external', pr: publicPrView(mission.pr), message: `mission ${missionId} is already merged at ${String(mission.mergedCommit ?? '').slice(0, 12)}; no second merge or duplicate notice` }
    }
    const before = JSON.stringify(publicPrView(mission.pr))
    const pendingIntent = state.forgeIntent?.missionId === mission.id && state.forgeIntent.op === 'merge' ? state.forgeIntent : null
    // A merge intent whose provider observation is still open was not applied
    // by the provider; clearing it here is the reconciliation that must happen
    // before any explicit resubmission.
    if (pendingIntent) delete state.forgeIntent
    const accepted = acceptedHeadOf(state, mission) ?? mission.pr.stale?.acceptedSha ?? mission.pr.headSha
    const applied = applyPrOpen({ mission, observed, now, acceptedSha: accepted })
    let emittedStale = null
    if (applied.staleChanged && applied.stale) {
      emittedStale = appendForgeAutomaticEvent(state, prStaleEvent(state, mission.pr, {
        missionId,
        acceptedSha: applied.stale.acceptedSha,
        landedSha: applied.stale.landedSha,
      }), now)
    }
    const after = JSON.stringify(publicPrView(mission.pr))
    const changed = before !== after || Boolean(pendingIntent)
    if (changed) {
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await appendForgeActivity(tower, {
        at: now,
        type: 'forge',
        missionId,
        text: `refreshed PR #${mission.pr.number} head=${mission.pr.headSha.slice(0, 12)} checks=${mission.pr.checks?.state ?? 'unknown'}${mission.pr.checks ? ` (${mission.pr.checks.passing}/${mission.pr.checks.total} passing, ${mission.pr.checks.failing} failing, ${mission.pr.checks.pending} pending)` : ''}${applied.stale ? `; stale accepted=${applied.stale.acceptedSha.slice(0, 12)} landed=${applied.stale.landedSha.slice(0, 12)}` : ''}${pendingIntent ? `; reconciled open merge intent ${pendingIntent.id}` : ''}${emittedStale ? `; event ${emittedStale.id}` : ''}`,
      })
    }
    return {
      ok: true,
      missionId,
      landing: 'pr',
      changed,
      pr: publicPrView(mission.pr),
      stale: mission.pr.stale ?? null,
      checks: mission.pr.checks ?? null,
      ...(pendingIntent ? { reconciledIntent: pendingIntent.id } : {}),
      ...(applied.staleChanged && applied.stale ? { staleTransition: { acceptedSha: applied.stale.acceptedSha, landedSha: applied.stale.landedSha } } : {}),
      message: `PR #${mission.pr.number} for ${missionId} is ${mission.pr.state} at ${mission.pr.headSha.slice(0, 12)}; checks ${mission.pr.checks?.state ?? 'unknown'}${applied.stale ? `; head moved since accepted ${applied.stale.acceptedSha.slice(0, 12)}` : ''}`,
    }
  })
}

/**
 * `landing.status`: pure bounded read of the persisted landing/PR facts for a
 * mission. Never calls the provider or touches credentials.
 * @param {any} tower
 * @param {{ missionId: string }} input
 */
export async function prStatus(tower, input) {
  const missionId = typeof input?.missionId === 'string' ? input.missionId.trim() : ''
  const state = await tower.load({ persist: false })
  const mission = findMission(state, missionId)
  let cfg
  try {
    cfg = forgeConfigOf(tower.config)
  } catch {
    cfg = { provider: 'none', remote: 'origin', defaultLanding: 'branch', mergeMethod: 'merge' }
  }
  const configure = { provider: cfg.provider, remote: cfg.remote, defaultLanding: cfg.defaultLanding, mergeMethod: cfg.mergeMethod }
  if (!mission) return { found: false, missionId, landing: null, pr: null, landingOrigin: null, configure }
  const landing = missionLandingMode(mission)
  const intent = state.forgeIntent?.missionId === mission.id ? state.forgeIntent : null
  return {
    found: true,
    missionId: mission.id,
    landing,
    landingOrigin: mission.landingOrigin ?? (landing === 'branch' ? 'branch' : null),
    baseRef: mission.pr?.baseRef ?? state.base ?? null,
    pr: publicPrView(mission.pr),
    headSha: mission.pr?.headSha ?? null,
    checks: mission.pr?.checks ?? null,
    stale: mission.pr?.stale ?? null,
    mergedCommit: mission.mergedCommit ?? null,
    mergedAt: mission.mergedAt ?? null,
    status: mission.status,
    intent: intent ? {
      id: intent.id,
      op: intent.op,
      missionId: intent.missionId,
      provider: intent.provider,
      repo: intent.repo,
      remote: intent.remote,
      headRef: intent.headRef,
      baseRef: intent.baseRef,
      localTip: intent.localTip,
      startedAt: intent.startedAt,
      ...(intent.expectedHeadSha ? { expectedHeadSha: intent.expectedHeadSha } : {}),
      ...(intent.method ? { method: intent.method } : {}),
      ...(intent.prNumber ? { prNumber: intent.prNumber } : {}),
    } : null,
    configure,
  }
}
