// Scheduler reconciliation of durable execution rows with roster, attempt and
// Host liveness facts (#263, ADR 0018; R424 fixes). Pure domain: mutates only
// the caller's state draft. The app layer supplies one explicit liveness
// observation obtained from the Host agent registry; absent/unreadable/unknown
// observations are never treated as proof that a worker is alive.
// @ts-check
import { shapeFor } from '../shapes/index.js'
import { ROSTER_INACTIVE_STATES } from '../roster.js'
import { latestReview, reviewsForBranch } from '../integration/review.js'
import { isWorkerRole, isReviewerRole } from '../roles.js'
import {
  ensurePlanState,
  ensureSchedulerState,
  boundPlanText,
  planDigest,
  SCHEDULER_ATTEMPTS_LIMIT,
  SCHEDULER_ATTENTION_HISTORY_LIMIT,
  SCHEDULER_HOLDS_LIMIT,
} from './state.js'
import {
  linkPlanAttemptRuntimeInState,
  planAttemptById,
  planAttemptForAction,
  settlePlanAttemptInState,
} from './attempts.js'
import { reconcilePlanAttemptRecoveryInState } from './recovery.js'
import { evaluateReviewEvidence } from './evidence.js'

/** A pending spawn intent older than this without any attempt or roster row is a crash between intent and record. */
export const SCHEDULER_PENDING_GRACE_MS = 60000
/** A running entry with no verified live Host agent past this age is presumed dead when no settlement exists. */
export const SCHEDULER_RUNNING_GRACE_MS = 60000
/** One most-recent durable hold per plan node; the plan node cap bounds the list. */
export const SCHEDULER_MERGE_HOLD_LIMIT = SCHEDULER_HOLDS_LIMIT

export const LIVE_ROSTER = (state, row) => Boolean(row) && !ROSTER_INACTIVE_STATES.includes(row.state)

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

/** @param {any[]} list @param {number} limit @returns {any[]} */
export function boundList(list, limit) {
  if (!Array.isArray(list) || list.length <= limit) return Array.isArray(list) ? list : []
  return list.slice(list.length - limit)
}

/**
 * Canonical liveness observation shape passed from the Host runtime:
 * `{ status: 'available'|'unavailable'|'unreadable', reason?, checkedAt?, agents: { [agentId]: { state: 'live'|'absent'|'unknown', status?, reason? } } }`.
 * @param {any} observation
 * @returns {{ status: string, reason?: string, checkedAt?: number, agents: Record<string, { state: string, status?: string, reason?: string }> }}
 */
export function normalizeLivenessObservation(observation) {
  if (!observation || typeof observation !== 'object' || !['available', 'unavailable', 'unreadable'].includes(observation.status)) {
    return { status: 'unavailable', reason: 'liveness-observation-invalid', agents: {} }
  }
  return {
    status: observation.status,
    ...(typeof observation.reason === 'string' && observation.reason ? { reason: boundPlanText(observation.reason, 200) } : {}),
    ...(typeof observation.checkedAt === 'number' && Number.isFinite(observation.checkedAt) ? { checkedAt: observation.checkedAt } : {}),
    agents: observation.agents && typeof observation.agents === 'object' && !Array.isArray(observation.agents) ? observation.agents : {},
  }
}

/**
 * Resolve one agent's liveness. Missing probes and unavailable registries are
 * `unknown`, never `live`: only an explicit `live` entry from an available
 * observation proves liveness.
 * @param {any} observation
 * @param {string|null|undefined} agentId
 * @returns {{ state: 'live'|'absent'|'unknown', status?: string, reason?: string }}
 */
export function livenessEntry(observation, agentId) {
  const obs = normalizeLivenessObservation(observation)
  if (obs.status !== 'available') return { state: 'unknown', reason: obs.reason ?? `liveness-${obs.status}` }
  if (typeof agentId !== 'string' || agentId.length === 0) return { state: 'unknown', reason: 'agent-id-missing' }
  const entry = obs.agents[agentId]
  if (!entry || typeof entry !== 'object') return { state: 'unknown', reason: 'agent-not-probed' }
  if (entry.state === 'live') return { state: 'live', ...(typeof entry.status === 'string' ? { status: entry.status } : {}) }
  if (entry.state === 'absent') return { state: 'absent' }
  return { state: 'unknown', reason: typeof entry.reason === 'string' && entry.reason ? entry.reason : 'agent-liveness-unknown' }
}

/**
 * Record a durable scheduling hold. One hold per mission is retained (the most
 * recent condition); a repeated active condition keeps its original timestamp
 * so attention keys stay stable. Bounded by SCHEDULER_HOLDS_LIMIT = PLAN_MAX_NODES.
 * @param {Record<string, any>} scheduler
 * @param {{ missionId: string, kind: string, reason: string, at: number, planRevision: number, digest?: string, missionUpdatedAt?: number, updatedAt?: number }} input
 */
export function addSchedulerHold(scheduler, input) {
  if (!Array.isArray(scheduler.holds)) scheduler.holds = []
  const missionUpdatedAt = Number(input.missionUpdatedAt ?? input.updatedAt ?? 0)
  const existing = scheduler.holds.find((hold) => hold && hold.missionId === input.missionId && hold.kind === input.kind)
  // Reuse an active hold to keep its timestamp/attention key stable. A stale
  // hold (the mission was edited/updated after it was written, e.g. legacy
  // mission.update advances updatedAt without deleting holds) must be replaced:
  // returning it would make the new failure immediately inactive and loop.
  if (existing && Number(existing.at ?? 0) >= missionUpdatedAt) return existing
  const hold = {
    missionId: input.missionId,
    kind: input.kind,
    reason: boundPlanText(input.reason, 700),
    at: Number.isFinite(input.at) ? input.at : 0,
    planRevision: Number.isInteger(input.planRevision) ? input.planRevision : 0,
    ...(typeof input.digest === 'string' && input.digest.length > 0 ? { digest: input.digest } : {}),
  }
  scheduler.holds = [...scheduler.holds.filter((entry) => !entry || entry.missionId !== input.missionId), hold].slice(-SCHEDULER_HOLDS_LIMIT)
  return hold
}

/**
 * The active hold for a mission, if any. A hold stays active until an explicit
 * human/tower resume or edit clears it (hot edits remove holds and advance
 * `updatedAt`; legacy mission.update advances `updatedAt`).
 * @param {Record<string, any>|null|undefined} scheduler
 * @param {any} mission
 */
export function activeSchedulerHold(scheduler, mission) {
  if (!mission || !Array.isArray(scheduler?.holds)) return null
  const active = scheduler.holds.filter((hold) => hold && hold.missionId === mission.id && Number(hold.at ?? 0) >= Number(mission.updatedAt ?? 0))
  return active.length > 0 ? active[active.length - 1] : null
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
 * Classify an ended attempt from its durable state-attempt settlement and/or
 * roster row. Never infers a cause from a scheduler action id.
 * @param {any} stateAttempt
 * @param {any} row
 * @returns {'interrupted'|'unfinished'|'died'}
 */
function endingKind(stateAttempt, row) {
  const cause = String(stateAttempt?.cause ?? '')
  const rowState = String(row?.state ?? '')
  if (['interrupted', 'cancelled'].includes(cause) || ['interrupted', 'retired'].includes(rowState)) return 'interrupted'
  if (cause === 'report') return 'unfinished'
  return 'died'
}

/**
 * Reconcile the persisted scheduler execution rows with the durable roster,
 * state attempt ledger and actual Host liveness before evaluating. Mutates the
 * draft only (caller owns lock).
 *
 * Policy:
 *  - a pending spawn intent with no attempt/roster is awaited until grace;
 *    after grace it is a crash between intent and record → synthetic death
 *    attempt record, worker node paused (reviewer: durable hold), one
 *    attention condition, never auto-retried;
 *  - a tracked run is verified against Host liveness. Live → running/pending;
 *    absent/dead → durable death attempt record; worker node paused, reviewer
 *    acquires a durable hold blocking both reviewer spawn and merge; unknown or
 *    unreadable liveness → explicitly `unverified` (never live proof), one
 *    attention condition, no duplicate spawn and no death fabrication;
 *  - the actual state attempt is resolved by stored stateAttemptId, requestId
 *    (= action id) or matched roster/agent identity, honoring endedAt/cause:
 *    interrupted/cancelled → deliberate interruption; a `report` settlement
 *    without mission completion → report-without-completion;
 *  - reviewer death, reviewer spawn failure and reviewer crash/no-record all
 *    write one durable mission hold, cleared only by an explicit human/tower
 *    resume or edit changing the condition;
 *  - running rows for a mission that is now merged/abandoned/completed settle.
 * @param {Record<string, any>} draft
 * @param {{ now: number, config?: any, liveness?: any, recoveryObservation?: any }} options
 * @returns {{ attention: Array<Record<string, any>>, activity: string[], changed: boolean }}
 */
export function reconcileSchedulerDraft(draft, options) {
  const now = Number.isFinite(options?.now) ? Number(options.now) : Date.now()
  const liveness = normalizeLivenessObservation(options?.liveness)
  const plan = ensurePlanState(draft, now)
  const scheduler = ensureSchedulerState(draft, now)
  const planRevision = plan.revision
  /** @type {Array<Record<string, any>>} */
  const attention = []
  /** @type {string[]} */
  const activity = []
  let changed = false
  const missions = Array.isArray(draft.missions) ? draft.missions : []
  const currentDigest = planDigest(missions)
  const ctx = { at: now, planRevision }

  /** @param {any} entry @param {string} state @param {string} [cause] @param {string} [detail] */
  const closeAttempt = (entry, state, cause, detail) => {
    if (!entry || (entry.state !== 'pending' && entry.state !== 'started')) return
    entry.state = state
    entry.endedAt = now
    if (cause) entry.cause = cause
    if (detail) entry.detail = boundPlanText(detail, 300)
    // #445: settle the durable plan attempt (when this launch minted one) with
    // the same terminal outcome and retained frozen revision/digest. Already
    // terminal records are immutable no-ops; pending intents with no durable
    // attempt never fabricate one.
    const mission = missions.find((candidate) => candidate && candidate.id === entry.missionId)
    let outcome = 'failed'
    if (state === 'settled') {
      if (isWorkerRole(entry.role) && mission && ['completed', 'merged', 'abandoned'].includes(String(mission.status))) outcome = 'completed'
      else if (isReviewerRole(entry.role)) outcome = 'completed'
      else outcome = 'failed'
    } else if (state === 'cancelled') {
      outcome = cause === 'interrupted' ? 'interrupted' : 'cancelled'
    } else if (cause === 'interrupted') {
      outcome = 'interrupted'
    }
    settlePlanAttemptInState(draft, {
      actionId: entry.attemptId,
      missionId: entry.missionId,
      ...(entry.role ? { role: entry.role } : {}),
      outcome,
      at: now,
      ...(detail ? { detail } : {}),
      ...(cause ? { code: String(cause).slice(0, 120) } : {}),
    })
    changed = true
  }
  const attemptFor = (actionId, missionId) =>
    scheduler.attempts.find((entry) => entry && entry.attemptId === actionId) ??
    scheduler.attempts.find((entry) => entry && entry.missionId === missionId && (entry.state === 'pending' || entry.state === 'started')) ??
    null
  const stateAttempts = () => (Array.isArray(draft.attempts) ? draft.attempts : [])
  const stateAttemptForAction = (actionId) =>
    stateAttempts().find((entry) => entry && entry.requestId === actionId) ?? null
  /** Resolve the real state attempt generated by a scheduled spawn. */
  const resolveStateAttempt = (run, tracked) => {
    const attempts = stateAttempts()
    let found = run.stateAttemptId ? attempts.find((entry) => entry && entry.attemptId === run.stateAttemptId) ?? null : null
    if (!found && typeof run.actionId === 'string') found = attempts.find((entry) => entry && entry.requestId === run.actionId) ?? null
    if (!found && typeof tracked?.stateAttemptId === 'string') found = attempts.find((entry) => entry && entry.attemptId === tracked.stateAttemptId) ?? null
    if (!found && typeof run.agentId === 'string') {
      for (let i = attempts.length - 1; i >= 0; i -= 1) {
        const candidate = attempts[i]
        if (!candidate || candidate.missionId !== run.missionId) continue
        if (run.rosterName && candidate.rosterName !== run.rosterName) continue
        if (candidate.agentId !== run.agentId) continue
        found = candidate
        break
      }
    }
    if (found) {
      if (run.stateAttemptId !== found.attemptId) {
        run.stateAttemptId = found.attemptId
        changed = true
      }
      if (tracked && tracked.stateAttemptId !== found.attemptId) {
        tracked.stateAttemptId = found.attemptId
        changed = true
      }
    }
    return found
  }
  const reviewerVerdictRecorded = (mission) => {
    // #445: only a verdict applicable to the node's current worker attempt
    // closes a reviewer run; an older attempt's historical verdict does not.
    const evidence = evaluateReviewEvidence(draft, mission, mission?.worktree?.branch ?? null)
    if (evidence.mode === 'legacy') return evidence.review !== null
    return evidence.applicable && evidence.review !== null
  }
  /** @param {any} mission @param {string} kind @param {string} reason */
  const reviewerHold = (mission, kind, reason) => {
    return addSchedulerHold(scheduler, { missionId: mission.id, kind, reason, at: now, planRevision, missionUpdatedAt: mission.updatedAt })
  }

  // ----- pending actions ---------------------------------------------------
  const keepPending = []
  for (const pending of scheduler.pending) {
    if (!pending || typeof pending.actionId !== 'string') continue
    const mission = missions.find((entry) => entry.id === pending.missionId)
    const tracked = attemptFor(pending.actionId, pending.missionId)
    const stateAttempt = pending.kind === 'merge' ? null : stateAttemptForAction(pending.actionId)
    const baseTime = Number(pending.claimedAt ?? pending.deferredAt ?? pending.createdAt ?? now)
    const age = now - baseTime
    if (pending.kind === 'spawn-worker' || pending.kind === 'spawn-reviewer') {
      const isWorkerSpawn = pending.kind === 'spawn-worker'
      const role = isWorkerSpawn ? 'worker' : 'reviewer'
      const row = latestRosterRow(draft, pending.missionId, role)
      const attemptAgent = stateAttempt?.agentId
      const rowMatches = Boolean(row) && (
        !stateAttempt ||
        (typeof attemptAgent === 'string' && row.agentId === attemptAgent) ||
        (stateAttempt.rosterName && row.name === stateAttempt.rosterName) ||
        (!attemptAgent && (row.state === 'reserved' || !row.agentId))
      )
      const rowForAction = rowMatches ? row : null
      const stateEnded = Boolean(stateAttempt && stateAttempt.endedAt !== undefined && stateAttempt.endedAt !== null)
      const rowLive = Boolean(rowForAction && LIVE_ROSTER(draft, rowForAction))
      const missionDone = Boolean(mission && (['merged', 'abandoned'].includes(mission.status) || (isWorkerSpawn && mission.status === 'completed')))
      // #451: only a durable attempt minted for this exact scheduler action is
      // ownership. A pending marker alone is a scheduling reservation.
      const linkedAttempt = planAttemptForAction(draft.plan, { actionId: pending.actionId, missionId: pending.missionId, role })
      const pendingDeferred = pending.deferredAt !== undefined && pending.claimedAt === undefined
      if (!linkedAttempt && !stateAttempt && !rowLive && (pending.planRevision !== planRevision || (typeof pending.digest === 'string' && pending.digest !== currentDigest))) {
        // A never-started (e.g. cold-owner deferred) intent whose plan revision
        // or digest changed is superseded: no side effect may occur and no
        // death is fabricated. A fresh tick re-evaluates the new plan.
        closeAttempt(tracked, 'cancelled', 'superseded', `plan content/revision changed before action ${pending.actionId} executed`)
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        activity.push(`scheduler: pending ${pending.kind} ${pending.actionId} for ${pending.missionId} superseded by plan revision ${planRevision} before execution`)
        changed = true
        continue
      }
      if (linkedAttempt && linkedAttempt.state !== 'active') {
        // A pending marker whose durable attempt is already fenced/terminal is
        // stale projection only: retire it without settling/quarantining the
        // immutable record and without fabricating a death.
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        if (tracked && (tracked.state === 'pending' || tracked.state === 'started')) {
          tracked.state = 'cancelled'
          tracked.endedAt = now
          tracked.cause = 'superseded'
          tracked.detail = boundPlanText(`pending marker retired: durable attempt ${linkedAttempt.attemptId} is already ${linkedAttempt.state}`, 300)
          tracked.planAttemptId = linkedAttempt.attemptId
        }
        activity.push(`scheduler: pending ${pending.kind} ${pending.actionId} for ${pending.missionId} retired; durable attempt ${linkedAttempt.attemptId} is already ${linkedAttempt.state}`)
        changed = true
        continue
      }
      if (linkedAttempt && linkedAttempt.state === 'active' && !stateEnded && !pendingDeferred && !rowLive &&
        !missionDone && !(!isWorkerSpawn && mission && reviewerVerdictRecorded(mission))) {
        // #451: a recorded durable attempt with no runtime identity/live row
        // is explicit pending/unknown; never fabricate death/crash or retry.
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        if (tracked && (tracked.state === 'pending' || tracked.state === 'started')) {
          tracked.state = 'started'
          tracked.startedAt = tracked.startedAt ?? now
          tracked.planAttemptId = linkedAttempt.attemptId
          tracked.detail = boundPlanText(`durable attempt ${linkedAttempt.attemptId} remains active without a verified live runtime identity; recovery observation records unknown, no death or duplicate`, 300)
        }
        activity.push(`scheduler: ${pending.actionId} for ${pending.missionId} in-flight marker retired; durable attempt ${linkedAttempt.attemptId} stays active under recovery observation, no death or duplicate`)
        changed = true
        continue
      }
      if (rowLive && !stateEnded) {
        // #445: link the verified operational row/turn/agent refs to the
        // durable attempt without altering its frozen input or creating a new id.
        const priorAttempt = planAttemptForAction(draft.plan, { actionId: pending.actionId, missionId: pending.missionId, role })
        const beforeRefs = JSON.stringify(priorAttempt?.runtimeRefs ?? null)
        const linked = linkPlanAttemptRuntimeInState(draft, {
          actionId: pending.actionId,
          missionId: pending.missionId,
          role,
          rosterName: rowForAction.name,
          ...(typeof rowForAction.agentId === 'string' && rowForAction.agentId.length > 0 ? { agentId: rowForAction.agentId } : {}),
          ...(stateAttempt ? { operationalAttemptId: stateAttempt.attemptId } : {}),
          dispatchOutcome: 'accepted',
        })
        if (linked && ((tracked && JSON.stringify(linked.runtimeRefs) !== beforeRefs) || tracked?.planAttemptId !== linked.attemptId)) {
          if (tracked) tracked.planAttemptId = linked.attemptId
          changed = true
        }
        // The spawn was recorded: promote the pending intent to a tracked run
        // and retire the intent (it never blocks completion/review progress).
        const existingRun = scheduler.running.find((run) => run.actionId === pending.actionId || run.attemptId === pending.actionId)
        const nextPhase = rowForAction.state === 'reserved' ? 'pending' : 'running'
        if (existingRun) {
          if (existingRun.rosterName !== rowForAction.name || existingRun.agentId !== (rowForAction.agentId ?? null) || existingRun.phase !== nextPhase || (stateAttempt && existingRun.stateAttemptId !== stateAttempt.attemptId) || (linked && existingRun.planAttemptId !== linked.attemptId)) {
            existingRun.rosterName = rowForAction.name
            existingRun.agentId = rowForAction.agentId ?? null
            existingRun.phase = nextPhase
            existingRun.actionId = pending.actionId
            if (stateAttempt) existingRun.stateAttemptId = stateAttempt.attemptId
            if (linked) existingRun.planAttemptId = linked.attemptId
            changed = true
          }
        } else {
          scheduler.running.push({
            missionId: pending.missionId,
            role,
            actionId: pending.actionId,
            attemptId: pending.actionId,
            ...(linked ? { planAttemptId: linked.attemptId } : {}),
            ...(stateAttempt ? { stateAttemptId: stateAttempt.attemptId } : {}),
            rosterName: rowForAction.name,
            agentId: rowForAction.agentId ?? null,
            startedAt: Number(rowForAction.reservedAt ?? rowForAction.startedAt ?? pending.createdAt ?? now),
            planRevision: pending.planRevision ?? planRevision,
            phase: nextPhase,
          })
          changed = true
        }
        if (tracked && tracked.state === 'pending') {
          tracked.state = 'started'
          tracked.startedAt = now
          if (stateAttempt) tracked.stateAttemptId = stateAttempt.attemptId
          if (linked) tracked.planAttemptId = linked.attemptId
          changed = true
        }
        continue
      }
      if (missionDone || (!isWorkerSpawn && mission && reviewerVerdictRecorded(mission))) {
        closeAttempt(tracked, 'settled', 'report')
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        changed = true
        continue
      }
      const rowEnded = Boolean(rowForAction) && !LIVE_ROSTER(draft, rowForAction)
      // Only an already-recorded operational ending is a confirmed end; absent
      // liveness/roster alone never settles a durable active attempt (#451).
      if (stateEnded) {
        const label = endingKind(stateAttempt, rowForAction)
        const deliberate = label === 'interrupted'
        closeAttempt(tracked, deliberate ? 'cancelled' : 'died', deliberate ? 'interrupted' : label === 'unfinished' ? 'report-without-completion' : 'crash', `scheduled ${role} for ${pending.missionId} ended before it was observed running (${label}${stateAttempt?.attemptId ? `, attempt ${stateAttempt.attemptId}` : ''}${rowForAction?.state ? `, roster ${rowForAction.state}` : ''})`)
        scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
        if (isWorkerSpawn && mission && ['planned', 'active'].includes(mission.status)) {
          mission.status = 'paused'
          mission.pauseCause = deliberate ? 'user' : 'failure'
          mission.updatedAt = now
          changed = true
        }
        if (!isWorkerSpawn && mission) {
          const hold = reviewerHold(mission, 'reviewer-died', `scheduled reviewer for ${mission.id} ${label === 'interrupted' ? 'was interrupted' : label === 'unfinished' ? 'settled without a verdict' : 'died'} before its verdict was observed; held until an explicit human/tower resume or edit`)
          raiseAttention(scheduler, {
            key: `hold:${mission.id}:${hold.kind}:${hold.at}`,
            kind: hold.kind,
            missionId: mission.id,
            reason: hold.reason,
            planRevision,
            at: now,
          }, ctx, attention)
        } else {
          raiseAttention(scheduler, {
            key: `${role}-${label}:${pending.missionId}:${pending.actionId}`,
            kind: label === 'interrupted' ? 'worker-interrupted' : label === 'unfinished' ? 'worker-settled-unfinished' : 'worker-died',
            missionId: pending.missionId,
            reason: `scheduled worker for ${pending.missionId} ${label === 'interrupted' ? 'was interrupted' : label === 'unfinished' ? 'settled without completing the mission' : 'died'}; the node is paused and is never silently respawned — resume it with a hot edit for a new recorded attempt`,
            planRevision,
            at: now,
          }, ctx, attention)
        }
        activity.push(`scheduler: ${pending.actionId} for ${pending.missionId} ended before observation (${label}); recorded durable death record, no retry`)
        changed = true
        continue
      }
      if (pendingDeferred) {
        // A cold-owner deferral is an explicit pending wait, never a crash.
        keepPending.push(pending)
        continue
      }
      // #451: a pending scheduler intent with no durable attempt is not
      // ownership and confers no death. A freshly written unclaimed intent
      // keeps its bounded in-flight grace; an orphaned claim or an intent past
      // grace is discarded without fabricating an attempt, death record,
      // hold or pause. The scheduler then makes a fresh decision.
      const orphanClaimed = pending.claimedAt !== undefined
      let nodeOwnedElsewhere = false
      for (let index = (Array.isArray(draft.plan?.attemptLog) ? draft.plan.attemptLog.length : 0) - 1; index >= 0; index -= 1) {
        const attempt = draft.plan.attemptLog[index]
        if (!attempt || attempt.missionId !== pending.missionId) continue
        nodeOwnedElsewhere = (attempt.state === 'active' || attempt.state === 'fenced') && attempt.attemptId !== linkedAttempt?.attemptId
        break
      }
      const workflowPaused = scheduler.workflow?.status === 'paused'
      if (!orphanClaimed && !nodeOwnedElsewhere && !workflowPaused && age < SCHEDULER_PENDING_GRACE_MS) {
        keepPending.push(pending)
        continue
      }
      scheduler.running = scheduler.running.filter((run) => run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
      if (tracked && (tracked.state === 'pending' || tracked.state === 'started')) {
        tracked.state = 'cancelled'
        tracked.endedAt = now
        tracked.cause = 'superseded'
        tracked.detail = boundPlanText('never-started pending intent had no durable attempt; discarded on recovery (no ownership, no death record)', 300)
      }
      activity.push(`scheduler: pending ${pending.kind} ${pending.actionId} for ${pending.missionId} had no durable attempt; never-started intent discarded (${orphanClaimed ? 'orphan claim' : 'grace expired'}), no ownership/death/retry`)
      changed = true
      continue
    }
    if (pending.kind === 'merge') {
      if (mission && mission.status === 'merged') {
        changed = true
        continue // drop satisfied merge intent
      }
      if (age >= SCHEDULER_PENDING_GRACE_MS) {
        const hold = addSchedulerHold(scheduler, { missionId: pending.missionId, kind: 'merge-outcome-unknown', reason: `merge intent ${pending.actionId} recorded no outcome after the grace window`, at: now, planRevision, missionUpdatedAt: mission?.updatedAt })
        raiseAttention(scheduler, {
          key: `hold:${pending.missionId}:${hold.kind}:${hold.at}`,
          kind: 'merge-outcome-unknown',
          missionId: pending.missionId,
          reason: `merge intent ${pending.actionId} for ${pending.missionId} has no recorded outcome; inspect Git and retry or resume the held mission explicitly`,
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
    const age = now - Number(run.startedAt ?? now)
    const pendingMarker = scheduler.pending.some((pending) => pending.actionId === run.actionId)
    if (!mission) {
      closeAttempt(tracked, 'cancelled', 'cancelled', 'mission no longer exists')
      changed = true
      continue
    }
    const row = latestRosterRow(draft, run.missionId, run.role)
    const rowMatchesRun = Boolean(row) && (row.name === run.rosterName || !run.rosterName) && (run.agentId ? row.agentId === run.agentId || (row.state === 'reserved' && !row.agentId) : true)
    const rowForRun = rowMatchesRun ? row : null
    const rowLive = Boolean(rowForRun && LIVE_ROSTER(draft, rowForRun))
    const deferredPending = pendingMarker && scheduler.pending.some((pending) => pending && pending.actionId === (run.actionId ?? run.attemptId) && pending.deferredAt !== undefined && pending.claimedAt === undefined)
    if (deferredPending) {
      keepRunning.push(run)
      continue
    }
    // #451: durable plan-attempt authority preempts derived run death. A
    // fenced attempt stays non-owning history; a manual-owned attempt is never
    // scheduler-tracked; a terminal attempt settles only its projection; an
    // active scheduler attempt is never settled as dead from liveness/roster
    // absence (only an already-recorded operational ending may do that).
    const linkedAttempt = (typeof run.planAttemptId === 'string' ? planAttemptById(draft.plan, run.planAttemptId) : null) ??
      planAttemptForAction(draft.plan, { actionId: run.actionId ?? run.attemptId, missionId: run.missionId, role: run.role })
    if (linkedAttempt && linkedAttempt.state === 'fenced') {
      keepRunning.push(run)
      continue
    }
    if (linkedAttempt && linkedAttempt.state === 'terminal') {
      if (tracked && (tracked.state === 'pending' || tracked.state === 'started')) {
        tracked.state = 'settled'
        tracked.endedAt = now
        tracked.cause = 'report'
        tracked.planAttemptId = linkedAttempt.attemptId
      }
      changed = true
      continue
    }
    if (linkedAttempt && linkedAttempt.owner === 'manual') {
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
      const stateAttempt = resolveStateAttempt(run, tracked)
      const stateEnded = Boolean(stateAttempt && stateAttempt.endedAt !== undefined && stateAttempt.endedAt !== null)
      if (linkedAttempt && linkedAttempt.state === 'active' && !stateEnded) {
        // Keep the run truthfully tracked; recovery reconciliation below owns
        // the live/qunknown projection and never fabricates death or retry.
        keepRunning.push(run)
        continue
      }
      const observed = livenessEntry(liveness, run.agentId ?? rowForRun?.agentId)
      if (!stateEnded && rowLive) {
        if (observed.state === 'live') {
          if (run.phase !== 'running' && run.phase !== 'pending') {
            run.phase = rowForRun.state === 'active' ? 'running' : 'pending'
            changed = true
          } else if (run.phase === 'pending' && rowForRun.state === 'active') {
            run.phase = 'running'
            changed = true
          } else if (run.phase === 'unverified') {
            run.phase = rowForRun.state === 'active' ? 'running' : 'pending'
            changed = true
          }
          if (tracked && tracked.state === 'pending' && rowForRun.state === 'active') {
            tracked.state = 'started'
            tracked.startedAt = tracked.startedAt ?? now
            changed = true
          }
          keepRunning.push(run)
          continue
        }
        if (observed.state === 'unknown') {
          if (rowForRun.state === 'reserved' && !run.agentId && age < SCHEDULER_PENDING_GRACE_MS) {
            keepRunning.push(run)
            continue
          }
          if (run.phase !== 'unverified') {
            run.phase = 'unverified'
            changed = true
          }
          raiseAttention(scheduler, {
            key: `worker-liveness-unknown:${mission.id}:${run.actionId ?? run.attemptId ?? run.rosterName ?? 'worker'}`,
            kind: 'worker-liveness-unknown',
            missionId: mission.id,
            reason: `scheduler cannot verify that worker ${run.agentId ?? rowForRun.agentId ?? run.rosterName ?? '(unknown)'} on ${mission.id} is live (${observed.reason ?? 'liveness unknown'}); the run stays unverified and is never treated as live proof or respawned`,
            planRevision,
            at: now,
          }, ctx, attention)
          keepRunning.push(run)
          continue
        }
        // An available observation reports the roster's agent absent: the
        // active/reserved roster row is stale and is not liveness proof.
      }
      const noVerifiedSettlement = !stateEnded && !(rowForRun && !LIVE_ROSTER(draft, rowForRun)) && observed.state !== 'absent'
      if (noVerifiedSettlement && pendingMarker && age < SCHEDULER_PENDING_GRACE_MS) {
        keepRunning.push(run)
        continue
      }
      const label = rowForRun && rowForRun.state === 'reserved' && observed.state !== 'absent' && !stateEnded ? 'died' : endingKind(stateAttempt, rowForRun)
      const deliberate = label === 'interrupted'
      closeAttempt(tracked, deliberate ? 'cancelled' : 'died', deliberate ? 'interrupted' : label === 'unfinished' ? 'report-without-completion' : 'crash', `worker ${run.rosterName ?? run.attemptId ?? ''} on ${mission.id} is no longer live (${label}${stateAttempt?.attemptId ? `, attempt ${stateAttempt.attemptId}` : ''}${stateAttempt?.cause ? `, cause ${stateAttempt.cause}` : ''}${rowForRun?.state ? `, roster ${rowForRun.state}` : ''})`)
      if (['active', 'planned'].includes(mission.status)) {
        // active -> paused is the declared safe state; the node is not retried.
        mission.status = 'paused'
        mission.pauseCause = deliberate ? 'user' : 'failure'
        mission.updatedAt = now
      }
      raiseAttention(scheduler, {
        key: `worker-${label}:${mission.id}:${run.attemptId ?? run.actionId ?? run.startedAt}`,
        kind: deliberate ? 'worker-interrupted' : label === 'unfinished' ? 'worker-settled-unfinished' : 'worker-died',
        missionId: mission.id,
        reason: `scheduled worker for ${mission.id} ${label === 'unfinished' ? 'settled without completing the mission' : label === 'interrupted' ? 'was interrupted' : 'died'}; the node is paused and is never silently respawned — resume it with a hot edit (mission.hotEdit resume) for a new recorded attempt`,
        planRevision,
        at: now,
      }, ctx, attention)
      activity.push(`scheduler: ${mission.id} ${label === 'unfinished' ? 'worker settled without completion' : `worker ${label}`}; node paused, attempt ${run.stateAttemptId ?? run.attemptId ?? run.actionId ?? 'unknown'} recorded, no retry`)
      changed = true
      continue
    }
    if (isReviewerRole(run.role)) {
      if (['merged', 'abandoned'].includes(mission.status)) {
        closeAttempt(tracked, 'settled', 'report')
        changed = true
        continue
      }
      if (reviewerVerdictRecorded(mission)) {
        closeAttempt(tracked, 'settled', 'report')
        changed = true
        continue
      }
      const stateAttempt = resolveStateAttempt(run, tracked)
      const stateEnded = Boolean(stateAttempt && stateAttempt.endedAt !== undefined && stateAttempt.endedAt !== null)
      if (linkedAttempt && linkedAttempt.state === 'active' && !stateEnded) {
        keepRunning.push(run)
        continue
      }
      const observed = livenessEntry(liveness, run.agentId ?? rowForRun?.agentId)
      if (!stateEnded && rowLive && observed.state === 'live') {
        if (run.phase !== 'running' && run.phase !== 'pending') {
          run.phase = rowForRun.state === 'active' ? 'running' : 'pending'
          changed = true
        } else if (run.phase === 'pending' && rowForRun.state === 'active') {
          run.phase = 'running'
          changed = true
        }
        keepRunning.push(run)
        continue
      }
      if (!stateEnded && rowLive && observed.state === 'unknown') {
        if (rowForRun.state === 'reserved' && !run.agentId && age < SCHEDULER_PENDING_GRACE_MS) {
          keepRunning.push(run)
          continue
        }
        if (run.phase !== 'unverified') {
          run.phase = 'unverified'
          changed = true
        }
        raiseAttention(scheduler, {
          key: `reviewer-liveness-unknown:${mission.id}:${run.actionId ?? run.attemptId ?? run.rosterName ?? 'reviewer'}`,
          kind: 'reviewer-liveness-unknown',
          missionId: mission.id,
          reason: `scheduler cannot verify that reviewer ${run.agentId ?? rowForRun.agentId ?? run.rosterName ?? '(unknown)'} on ${mission.id} is live (${observed.reason ?? 'liveness unknown'}); the reviewer stays unverified, blocks merge and is never respawned or treated as live proof`,
          planRevision,
          at: now,
        }, ctx, attention)
        keepRunning.push(run)
        continue
      }
      const noVerifiedSettlement = !stateEnded && !(rowForRun && !LIVE_ROSTER(draft, rowForRun)) && observed.state !== 'absent'
      if (noVerifiedSettlement && pendingMarker && age < SCHEDULER_PENDING_GRACE_MS) {
        keepRunning.push(run)
        continue
      }
      const label = endingKind(stateAttempt, rowForRun)
      const deliberate = label === 'interrupted'
      closeAttempt(tracked, deliberate ? 'cancelled' : 'died', deliberate ? 'interrupted' : label === 'unfinished' ? 'report-without-completion' : 'crash', `reviewer ${run.rosterName ?? ''} on ${mission.id} ended without recording a verdict (${label}${stateAttempt?.attemptId ? `, attempt ${stateAttempt.attemptId}` : ''}${stateAttempt?.cause ? `, cause ${stateAttempt.cause}` : ''})`)
      const hold = reviewerHold(mission, 'reviewer-died', `scheduled reviewer for ${mission.id} ended without a verdict (${label}${stateAttempt?.cause ? `: ${stateAttempt.cause}` : ''}); held against reviewer respawn and merge until an explicit human/tower resume or edit`)
      raiseAttention(scheduler, {
        key: `hold:${mission.id}:${hold.kind}:${hold.at}`,
        kind: hold.kind,
        missionId: mission.id,
        reason: hold.reason,
        planRevision,
        at: now,
      }, ctx, attention)
      activity.push(`scheduler: reviewer ${run.rosterName ?? ''} for ${mission.id} ended without a verdict (${label}); held for human, no auto-respawn`)
      changed = true
    }
  }
  scheduler.running = keepRunning
  // Prune dispatched markers whose run is settled or absent.
  scheduler.pending = scheduler.pending.filter((pending) => pending.dispatched !== true || scheduler.running.some((run) => run.actionId === pending.actionId))
  // #451: persist fresh observation outcomes onto durable active attempts and
  // reconcile scheduler projections without minting/transferring/spawning.
  const recoveryReconciled = reconcilePlanAttemptRecoveryInState(draft, { now, ...(options && Object.prototype.hasOwnProperty.call(options, 'recoveryObservation') ? { observation: options.recoveryObservation } : {}) })
  if (recoveryReconciled.changed) { changed = true; activity.push(...recoveryReconciled.activity) }
  // Prune the bounded attempt ledger: keep the newest SCHEDULER_ATTEMPTS_LIMIT.
  if (scheduler.attempts.length > SCHEDULER_ATTEMPTS_LIMIT) {
    scheduler.attempts = scheduler.attempts.slice(scheduler.attempts.length - SCHEDULER_ATTEMPTS_LIMIT)
    changed = true
  }
  return { attention, activity, changed }
}

/** @param {any} draft @param {string} missionId */
export function nodeMeta(draft, missionId) {
  return (draft.plan?.graph?.nodes ?? []).find((node) => node.id === missionId)
}

/**
 * Do not duplicate a manual/async merge job that already surfaced its own
 * outcome. A running explicit merge blocks scheduler merge/spawn attention for
 * the mission; a failed/cancelled/unknown job that settled at/after the
 * mission's last update already woke the caller through the job notice.
 * @param {Record<string, any>} state
 * @param {any} mission
 * @returns {{ status: string, detail: string } | null}
 */
export function mergeJobBlockReason(state, mission) {
  const jobs = Array.isArray(state?.jobs) ? state.jobs : []
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    const job = jobs[i]
    if (!job || job.kind !== 'merge' || job.missionId !== mission.id) continue
    if (job.status === 'running') return { status: 'merge-job-running', detail: `explicit merge job ${String(job.id ?? '')} is in flight; the scheduler does not duplicate it` }
    if (['failed', 'cancelled', 'unknown'].includes(job.status) && Number(job.settledAt ?? 0) >= Number(mission.updatedAt ?? 0)) return { status: 'merge-job-settled', detail: `explicit merge job ${String(job.id ?? '')} settled ${job.status}; its job notice already surfaced this attempt` }
    return null
  }
  return null
}
