// Scheduler reconciliation of durable execution rows with roster/attempt facts
// (#263, ADR 0018). Pure domain: mutates only the caller's state draft.
// @ts-check
import { shapeFor } from '../shapes/index.js'
import { ROSTER_INACTIVE_STATES } from '../roster.js'
import { latestReview, reviewsForBranch } from '../integration/review.js'
import { isWorkerRole, isReviewerRole } from '../roles.js'
import {
  ensurePlanState,
  ensureSchedulerState,
  boundPlanText,
  SCHEDULER_ATTEMPTS_LIMIT,
  SCHEDULER_ATTENTION_HISTORY_LIMIT,
} from './state.js'

/** A pending spawn intent older than this without any attempt or roster row is a crash between intent and record. */
export const SCHEDULER_PENDING_GRACE_MS = 60000
/** A running entry with no roster row/attempt observation is presumed dead after this age. */
export const SCHEDULER_RUNNING_GRACE_MS = 60000
export const SCHEDULER_MERGE_HOLD_LIMIT = 32

export const LIVE_ROSTER = (state, row) => row && !ROSTER_INACTIVE_STATES.includes(row.state)

/** @param {string} missionId @param {any[]} missions @returns {boolean} */
export function dependencySatisfied(missionId, missions) {
  const dep = missions.find((entry) => entry.id === missionId)
  if (!dep) return true // archived/unknown terminal dependency, validated at edit time
  if (dep.status === 'merged' || dep.status === 'abandoned') return true
  try {
    return dep.status === 'completed' && shapeFor(dep.kind).canMerge === false
  } catch {
    return false
  }
}

/** @param {Record<string, any>} state @param {string} missionId @returns {any[]} */
export function rosterRowsFor(state, missionId) {
  return (Array.isArray(state.roster) ? state.roster : []).filter((row) => row && row.missionId === missionId && (isWorkerRole(row.role) || isReviewerRole(row.role)))
}

/** @param {Record<string, any>} state @param {string} missionId @param {string} role */
export function latestRosterRow(state, missionId, role) {
  const rows = rosterRowsFor(state, missionId).filter((row) => row.role === role)
  return rows.length > 0 ? rows[rows.length - 1] : null
}

/** @param {Record<string, any>} state @param {string} missionId @param {string} [rosterName] */
export function latestAttempt(state, missionId, rosterName) {
  const attempts = Array.isArray(state.attempts) ? state.attempts : []
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const attempt = attempts[i]
    if (!attempt || attempt.missionId !== missionId) continue
    if (rosterName && attempt.rosterName !== rosterName) continue
    return attempt
  }
  return null
}

/** @param {any[]} list @param {number} limit @returns {any[]} */
export function boundList(list, limit) {
  if (!Array.isArray(list) || list.length <= limit) return Array.isArray(list) ? list : []
  return list.slice(list.length - limit)
}

/**
 * Add one attention condition to the scheduler's bounded needs-human queue and
 * return the automatic-event descriptors for conditions newly observed.
 * @param {Record<string, any>} scheduler
 * @param {{ key: string, kind: string, missionId?: string, reason: string, planRevision: number, at: number }} condition
 * @param {{ at: number, planRevision: number }} context
 * @param {Array<Record<string, any>>} attention
 */
export function raiseAttention(scheduler, condition, context, attention) {
  const key = condition.key
  if (!Array.isArray(scheduler.needsHuman)) scheduler.needsHuman = []
  if (!Array.isArray(scheduler.attentionKeys)) scheduler.attentionKeys = []
  if (!scheduler.needsHuman.some((entry) => entry && entry.key === key)) {
    scheduler.needsHuman.push({
      id: `nh-${String(scheduler.needsHuman.length + 1)}-${condition.kind}`,
      key,
      kind: condition.kind,
      ...(condition.missionId ? { missionId: condition.missionId } : {}),
      reason: boundPlanText(condition.reason, 300),
      at: context.at,
      planRevision: context.planRevision,
      resolved: false,
    })
  }
  // Plan-review needs-human conditions are already delivered by their
  // `plan.review.verdict` automatic event; the durable needs-human queue row
  // is recorded without a second wake.
  if (!scheduler.attentionKeys.includes(key) && !String(condition.kind).startsWith('plan-review')) {
    scheduler.attentionKeys.push(key)
    scheduler.attentionKeys = boundList(scheduler.attentionKeys, SCHEDULER_ATTENTION_HISTORY_LIMIT)
    attention.push({
      key,
      kind: condition.kind,
      ...(condition.missionId ? { missionId: condition.missionId } : {}),
      summary: boundPlanText(`${condition.kind}: ${condition.reason}`, 300),
      planRevision: context.planRevision,
    })
  }
}

/**
 * Reconcile the persisted scheduler execution rows with the durable roster and
 * attempt ledger before evaluating. Mutates the draft only (caller owns lock).
 * Policy:
 *  - a pending spawn intent with no attempt/roster is awaited until grace;
 *    after grace it is a crash between intent and record → synthetic death
 *    attempt record, node paused, attention raised, never re-spawned;
 *  - a tracked running worker whose roster row is gone/inactive or whose
 *    attempt ended abnormally → death attempt record, mission paused
 *    (pauseCause failure), attention raised, no silent retry;
 *  - interrupted/cancelled worker → mission paused (user), attention raised;
 *  - ordinary turn end without completion → paused (failure) + attention;
 *  - a reviewer that dies before submitting a verdict → attention; mission
 *    stays completed and is not auto-respawned;
 *  - an active mission with no live roster row is surfaced, never duplicated;
 *  - running rows for a mission that is now merged/abandoned/completed are
 *    settled and dropped.
 * @param {Record<string, any>} draft
 * @param {{ now: number, config?: any }} options
 * @returns {{ attention: Array<Record<string, any>>, activity: string[], changed: boolean }}
 */
export function reconcileSchedulerDraft(draft, options) {
  const now = Number.isFinite(options?.now) ? Number(options.now) : Date.now()
  const config = options?.config ?? {}
  const plan = ensurePlanState(draft, now)
  const scheduler = ensureSchedulerState(draft, now)
  const planRevision = plan.revision
  /** @type {Array<Record<string, any>>} */
  const attention = []
  /** @type {string[]} */
  const activity = []
  let changed = false
  const missions = Array.isArray(draft.missions) ? draft.missions : []
  const ctx = { at: now, planRevision }
  /** @param {any} entry @param {string} state @param {string} [cause] @param {string} [detail] */
  const closeAttempt = (entry, state, cause, detail) => {
    if (!entry || entry.state !== 'pending' && entry.state !== 'started') return
    entry.state = state
    entry.endedAt = now
    if (cause) entry.cause = cause
    if (detail) entry.detail = boundPlanText(detail, 300)
    changed = true
  }
  const attemptFor = (actionId, missionId) =>
    scheduler.attempts.find((entry) => entry && entry.attemptId === actionId) ??
    scheduler.attempts.find((entry) => entry && entry.missionId === missionId && (entry.state === 'pending' || entry.state === 'started')) ??
    null
  const stateAttemptFor = (actionId) =>
    (Array.isArray(draft.attempts) ? draft.attempts : []).find((entry) => entry && entry.requestId === actionId) ?? null

  // ----- pending actions ---------------------------------------------------
  const keepPending = []
  for (const pending of scheduler.pending) {
    if (!pending || typeof pending.actionId !== 'string') continue
    const mission = missions.find((entry) => entry.id === pending.missionId)
    const tracked = attemptFor(pending.actionId, pending.missionId)
    const stateAttempt = pending.kind === 'merge' ? null : stateAttemptFor(pending.actionId)
    const age = now - Number(pending.createdAt ?? now)
    if (pending.kind === 'spawn-worker' || pending.kind === 'spawn-reviewer') {
      const isWorkerSpawn = pending.kind === 'spawn-worker'
      const role = isWorkerSpawn ? 'worker' : 'reviewer'
      const row = latestRosterRow(draft, pending.missionId, role)
      const rowForAction = row && (row.attemptId === pending.actionId || stateAttempt && row.agentId === stateAttempt.agentId || !stateAttempt) ? row : row
      const stateEnded = stateAttempt && stateAttempt.endedAt !== undefined && stateAttempt.endedAt !== null
      const rowLive = LIVE_ROSTER(draft, rowForAction) && (stateAttempt ? rowForAction?.agentId === stateAttempt.agentId || rowForAction?.name === stateAttempt.rosterName : true)
      const missionDone = mission && (['merged', 'abandoned'].includes(mission.status) || (isWorkerSpawn && mission.status === 'completed'))
      const reviewerRecorded = !isWorkerSpawn && (Array.isArray(draft.reviews) ? draft.reviews : []).some((review) => review && review.missionId === pending.missionId && Number(review.revision ?? 0) >= 0)
      if (rowLive && !stateEnded) {
        // The spawn was recorded: promote the pending intent to a tracked run
        // and retire the intent (it never blocks completion/review progress).
        const existingRun = scheduler.running.find((run) => run.actionId === pending.actionId || run.attemptId === pending.actionId)
        if (existingRun) {
          const nextPhase = rowForAction.state === 'reserved' ? 'pending' : 'running'
          if (existingRun.rosterName !== rowForAction.name || existingRun.agentId !== (rowForAction.agentId ?? null) || existingRun.phase !== nextPhase) {
            existingRun.rosterName = rowForAction.name
            existingRun.agentId = rowForAction.agentId ?? null
            existingRun.phase = nextPhase
            existingRun.actionId = pending.actionId
            changed = true
          }
        } else {
          scheduler.running.push({
            missionId: pending.missionId,
            role,
            actionId: pending.actionId,
            attemptId: pending.actionId,
            rosterName: rowForAction.name,
            agentId: rowForAction.agentId ?? null,
            startedAt: Number(rowForAction.reservedAt ?? rowForAction.startedAt ?? pending.createdAt ?? now),
            planRevision: pending.planRevision ?? planRevision,
            phase: rowForAction.state === 'reserved' ? 'pending' : 'running',
          })
          changed = true
        }
        if (tracked && tracked.state === 'pending') {
          tracked.state = 'started'
          tracked.startedAt = now
          changed = true
        }
        continue
      }
      if (missionDone || (!isWorkerSpawn && reviewerRecorded)) {
        // The worker completed the mission (or the reviewer recorded a verdict)
        // before this tick observed the promotion: settle the intent.
        closeAttempt(tracked, 'settled', 'report')
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        changed = true
        continue
      }
      const rowEnded = Boolean(rowForAction) && !LIVE_ROSTER(draft, rowForAction)
      if (stateEnded || rowEnded) {
        // The activation ended without a tick ever promoting it to a run.
        const rowState = String(rowForAction?.state ?? '')
        const deliberate = ['interrupted', 'retired'].includes(rowState) || ['interrupted', 'cancelled'].includes(String(stateAttempt?.cause ?? ''))
        const unfinished = stateAttempt && String(stateAttempt.cause ?? '') === 'report' && !deliberate
        const label = deliberate ? 'interrupted' : unfinished ? 'unfinished' : 'died'
        closeAttempt(tracked, deliberate ? 'cancelled' : 'died', deliberate ? 'interrupted' : unfinished ? 'report-without-completion' : 'crash', `scheduled ${role} for ${pending.missionId} ended before it was observed running (${label}${rowState ? `, roster ${rowState}` : ''})`)
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        if (isWorkerSpawn && mission && mission.status === 'active') {
          mission.status = 'paused'
          mission.pauseCause = 'failure'
          mission.updatedAt = now
          changed = true
        }
        raiseAttention(scheduler, {
          key: `${role}-${label}:${pending.missionId}:${pending.actionId}`,
          kind: isWorkerSpawn ? (label === 'interrupted' ? 'worker-interrupted' : label === 'unfinished' ? 'worker-settled-unfinished' : 'worker-died') : 'reviewer-died',
          missionId: pending.missionId,
          reason: isWorkerSpawn
            ? `scheduled worker for ${pending.missionId} ${label === 'interrupted' ? 'was interrupted' : label === 'unfinished' ? 'settled without completing the mission' : 'died'}; the node is paused and is never silently respawned — resume it with a hot edit for a new recorded attempt`
            : `scheduled reviewer for ${pending.missionId} ended without a verdict; the mission stays completed and is not auto-respawned`,
          planRevision,
          at: now,
        }, ctx, attention)
        activity.push(`scheduler: ${pending.actionId} for ${pending.missionId} ended before observation (${label}); recorded attempt outcome, no retry`)
        changed = true
        continue
      }
      if (stateAttempt || tracked && tracked.state !== 'pending') {
        // An activation is recorded but its roster row has not appeared yet:
        // hold the intent briefly (the spawn is still recording), then fall
        // through to the crash grace below.
        if (age < SCHEDULER_PENDING_GRACE_MS) {
          keepPending.push(pending)
          continue
        }
      }
      if (age >= SCHEDULER_PENDING_GRACE_MS) {
        // Crash window: the intent was written before acting, but neither an
        // attempt nor a roster row exists past the grace window.
        const entry = tracked ?? {
          attemptId: pending.actionId,
          missionId: pending.missionId,
          role,
          state: 'pending',
          createdAt: pending.createdAt ?? now,
          planRevision: pending.planRevision ?? planRevision,
        }
        if (!tracked) {
          scheduler.attempts.push(entry)
          changed = true
        }
        closeAttempt(entry, 'died', 'crash', `no activation or roster record within ${SCHEDULER_PENDING_GRACE_MS}ms of recording the spawn intent`)
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        if (isWorkerSpawn && mission && mission.status === 'planned') {
          mission.status = 'paused'
          mission.pauseCause = 'failure'
          mission.updatedAt = now
          changed = true
        }
        raiseAttention(scheduler, {
          key: `spawn-crash:${pending.missionId}:${pending.actionId}`,
          kind: isWorkerSpawn ? 'worker-crash-no-record' : 'reviewer-crash-no-record',
          missionId: pending.missionId,
          reason: `spawn intent ${pending.actionId} for ${pending.missionId} has no activation record after the grace window; the node was paused, never re-spawned`,
          planRevision,
          at: now,
        }, ctx, attention)
        activity.push(`scheduler: spawn intent ${pending.actionId} for ${pending.missionId} reconciled as a crash (no record); node paused, needs human resume`)
        continue
      }
      keepPending.push(pending)
      continue
    }
    if (pending.kind === 'merge') {
      if (mission && mission.status === 'merged') {
        changed = true
        continue // drop satisfied merge intent
      }
      if (age >= SCHEDULER_PENDING_GRACE_MS) {
        if (!Array.isArray(scheduler.holds)) scheduler.holds = []
        scheduler.holds.push({ missionId: pending.missionId, kind: 'merge-outcome-unknown', reason: `merge intent ${pending.actionId} recorded no outcome after the grace window`, at: now, planRevision })
        scheduler.holds = boundList(scheduler.holds, SCHEDULER_MERGE_HOLD_LIMIT)
        raiseAttention(scheduler, {
          key: `merge-unknown:${pending.missionId}:${pending.actionId}`,
          kind: 'merge-outcome-unknown',
          missionId: pending.missionId,
          reason: `merge intent ${pending.actionId} for ${pending.missionId} has no recorded outcome; inspect Git and retry or adopt manually`,
          planRevision,
          at: now,
        }, ctx, attention)
        activity.push(`scheduler: merge intent ${pending.actionId} for ${pending.missionId} timed out without outcome; held for human`)
        changed = true
        continue
      }
      keepPending.push(pending)
    }
  }
  scheduler.pending = keepPending
  // Remove dispatched markers whose mission no longer has a running entry.
  scheduler.pending = scheduler.pending.filter((pending) => !(pending.dispatched === true && !scheduler.running.some((run) => run.actionId === pending.actionId)))

  // Ensure the pure defaults exist (defensive for old documents).
  if (!Array.isArray(scheduler.running)) scheduler.running = []
  if (!Array.isArray(scheduler.attempts)) scheduler.attempts = []
  if (!Array.isArray(scheduler.holds)) scheduler.holds = []
  if (!Array.isArray(scheduler.attentionKeys)) scheduler.attentionKeys = []

  // ----- running actions ---------------------------------------------------
  const keepRunning = []
  for (const run of scheduler.running) {
    if (!run || typeof run.missionId !== 'string') continue
    const mission = missions.find((entry) => entry.id === run.missionId)
    const tracked = attemptFor(run.attemptId ?? run.actionId, run.missionId)
    const row = latestRosterRow(draft, run.missionId, run.role)
    const rowMatchesRun = row && (row.name === run.rosterName || !run.rosterName) && (run.agentId ? row.agentId === run.agentId || row.state === 'reserved' || !row.agentId : true)
    const live = Boolean(rowMatchesRun) && LIVE_ROSTER(draft, row)
    const age = now - Number(run.startedAt ?? now)
    const pendingMarker = scheduler.pending.some((pending) => pending.actionId === run.actionId)
    if (!mission) {
      closeAttempt(tracked, 'cancelled', 'cancelled', 'mission no longer exists')
      changed = true
      continue
    }
    if (isWorkerRole(run.role)) {
      if (['merged', 'abandoned'].includes(mission.status)) {
        closeAttempt(tracked, 'settled', 'report')
        changed = true
        continue
      }
      if (mission.status === 'completed') {
        // Worker finished and the mission recorded completion; settle the run.
        closeAttempt(tracked, 'settled', 'report')
        changed = true
        continue
      }
      if (live) {
        if (run.phase !== 'running' && row.state === 'active') {
          run.phase = 'running'
          changed = true
        }
        if (tracked && tracked.state === 'pending' && row.state === 'active') {
          tracked.state = 'started'
          tracked.startedAt = tracked.startedAt ?? now
          changed = true
        }
        keepRunning.push(run)
        continue
      }
      // Not live anymore (or row reserved past grace). Pending markers wait
      // for their attempt/roster observation unless the grace window elapsed.
      if (pendingMarker && age < SCHEDULER_PENDING_GRACE_MS) {
        keepRunning.push(run)
        continue
      }
      const stateAttempt = tracked?.attemptId ? (Array.isArray(draft.attempts) ? draft.attempts : []).find((entry) => entry && entry.attemptId === tracked.attemptId) : null
      const ended = stateAttempt && stateAttempt.endedAt !== undefined && stateAttempt.endedAt !== null
      const cause = ended ? String(stateAttempt.cause ?? 'unknown') : live ? 'unknown' : (row ? String(row.state) : 'missing')
      const deliberate = ['interrupted', 'cancelled'].includes(cause) || ['interrupted', 'retired'].includes(String(row?.state))
      const label = deliberate ? 'interrupted' : ended && cause === 'report' ? 'unfinished' : 'died'
      closeAttempt(tracked, deliberate ? 'cancelled' : 'died', deliberate ? 'interrupted' : label === 'unfinished' ? 'report-without-completion' : 'crash', `worker ${run.rosterName ?? run.attemptId ?? ''} on ${mission.id} is no longer live (${label}${row?.state ? `, roster ${row.state}` : ''})`)
      if (mission.status === 'active') {
        // active -> paused is the declared safe state; the node is not retried.
        mission.status = 'paused'
        mission.pauseCause = 'failure'
        mission.updatedAt = now
      }
      raiseAttention(scheduler, {
        key: `worker-${label}:${mission.id}:${run.attemptId ?? run.actionId ?? run.startedAt}`,
        kind: label === 'died' ? 'worker-died' : label === 'interrupted' ? 'worker-interrupted' : 'worker-settled-unfinished',
        missionId: mission.id,
        reason: `scheduled worker for ${mission.id} ${label === 'unfinished' ? 'settled without completing the mission' : label === 'interrupted' ? 'was interrupted' : 'died'}; the node is paused and is never silently respawned — resume it with a hot edit (mission.hotEdit resume) for a new recorded attempt`,
        planRevision,
        at: now,
      }, ctx, attention)
      activity.push(`scheduler: ${mission.id} ${label === 'unfinished' ? 'worker settled without completion' : `worker ${label}`}; node paused, attempt ${run.attemptId ?? run.actionId ?? 'unknown'} recorded, no retry`)
      changed = true
      continue
    }
    if (isReviewerRole(run.role)) {
      if (['merged', 'abandoned'].includes(mission.status)) {
        closeAttempt(tracked, 'settled', 'report')
        changed = true
        continue
      }
      const verdict = (Array.isArray(draft.reviews) ? draft.reviews : []).some((review) =>
        review && review.missionId === mission.id && (run.agentId ? review.reviewerAgentId === run.agentId : review.reviewer === run.rosterName) && Number(review.at ?? 0) >= Number(run.startedAt ?? 0))
      const anyVerdict = verdict || latestReview(reviewsForBranch(draft.reviews ?? [], mission.worktree?.branch ?? null) ?? []) !== null
      if (anyVerdict) {
        closeAttempt(tracked, 'settled', 'report')
        changed = true
        continue
      }
      if (live || (pendingMarker && age < SCHEDULER_PENDING_GRACE_MS)) {
        keepRunning.push(run)
        continue
      }
      closeAttempt(tracked, 'died', 'crash', `reviewer ${run.rosterName ?? ''} on ${mission.id} ended without recording a verdict`)
      raiseAttention(scheduler, {
        key: `reviewer-died:${mission.id}:${run.attemptId ?? run.actionId ?? run.startedAt}`,
        kind: 'reviewer-died',
        missionId: mission.id,
        reason: `scheduled reviewer for ${mission.id} died or ended without a verdict; the mission stays completed and is not auto-respawned — spawn a reviewer manually or edit the plan`,
        planRevision,
        at: now,
      }, ctx, attention)
      activity.push(`scheduler: reviewer ${run.rosterName ?? ''} for ${mission.id} ended without a verdict; surfaced for human`)
      changed = true
    }
  }
  scheduler.running = keepRunning
  // Prune dispatched markers whose run is settled or absent.
  scheduler.pending = scheduler.pending.filter((pending) => pending.dispatched !== true || scheduler.running.some((run) => run.actionId === pending.actionId))
  // Prune the bounded attempt ledger: keep the newest SCHEDULER_ATTEMPTS_LIMIT.
  if (scheduler.attempts.length > SCHEDULER_ATTEMPTS_LIMIT) {
    scheduler.attempts = scheduler.attempts.slice(scheduler.attempts.length - SCHEDULER_ATTEMPTS_LIMIT)
    changed = true
  }
  return { attention, activity, changed }
}
