// Pure autonomous mission-DAG scheduler engine (#263, ADR 0018); policy: docs/reference/scheduler.md. @ts-check
import { shapeFor } from '../shapes/index.js'; import { hasDependencyPath } from '../planning.js'
import { isWorkerRole, isReviewerRole } from '../roles.js'
import { scopesOverlap } from '../scope.js'
import { isReviewExempt, reviewsForBranch, latestReview } from '../integration/review.js'
import {
  ensurePlanState,
  ensureSchedulerState,
  syncPlanState,
  isPlainObject,
  boundPlanText,
  planDigest,
  SCHEDULER_NEEDS_HUMAN_LIMIT,
  SCHEDULER_QUEUE_LIMIT,
  SCHEDULER_ACTIONS_PER_TICK,
  SCHEDULER_STARVATION_TICKS,
  SCHEDULER_HISTORY_LIMIT,
} from './state.js'
import { planReviewGate } from './review.js'
import { boundSchedulerActionBlocker, evaluateReviewEvidence } from './evidence.js'
import { activePlanAttemptForNode, countUnrosteredManualLiveAttempts, planAttemptHasConfirmedStop, schedulerClaimOwnershipBlocker, unresolvedManualPlanHold } from './ownership.js'
import { LIVE_ROSTER, latestRosterRow, raiseAttention, boundList, dependencySatisfied, activeSchedulerHold, livenessEntry, normalizeLivenessObservation, mergeJobBlockReason, nodeMeta } from './reconcile.js'
export { dependencySatisfied } from './reconcile.js'
const GATE_BLOCKED_FAILURE = 'gate-blocked'
/** @param {string} id @returns {number} */
function numericId(id) {
  const match = /^M(\d+)$/.exec(String(id))
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}
/**
 * Deterministic topological rank (Kahn) over mission ids; ties broken by id.
 * @param {any[]} missions
 * @returns {Map<string, number>}
 */
export function topologicalRanks(missions) {
  const byId = new Map(missions.map((mission) => [mission.id, mission]))
  const indegree = new Map(missions.map((mission) => [mission.id, (mission.deps ?? []).filter((dep) => byId.has(dep)).length]))
  /** @type {Map<string, string[]>} */
  const dependants = new Map(missions.map((mission) => [mission.id, []]))
  for (const mission of missions) for (const dep of mission.deps ?? []) dependants.get(dep)?.push(mission.id)
  const ready = missions.filter((mission) => indegree.get(mission.id) === 0).map((mission) => mission.id).sort((a, b) => numericId(a) - numericId(b) || a.localeCompare(b))
  /** @type {Map<string, number>} */
  const rank = new Map()
  let next = 0
  while (ready.length > 0) {
    const id = /** @type {string} */ (ready.shift())
    if (rank.has(id)) continue
    rank.set(id, next)
    next += 1
    for (const child of dependants.get(id) ?? []) {
      indegree.set(child, indegree.get(child) - 1)
      if (indegree.get(child) === 0) ready.push(child)
    }
    ready.sort((a, b) => numericId(a) - numericId(b) || a.localeCompare(b))
  }
  for (const mission of missions) if (!rank.has(mission.id)) rank.set(mission.id, next++)
  return rank
}
/**
 * Under-lock precondition check for an already admitted action, run by
 * `claimScheduledAction` immediately before any side effect. It never mutates
 * state. A non-null reason means the action is stale/superseded and must be
 * cancelled without spawning, reviewing or merging.
 * @param {Record<string, any>} state loaded state
 * @param {Record<string, any>} action pending intent / action returned by a tick
 * @param {any} config effective Tower config
 * @returns {string|null} refusal reason, or null when every precondition still holds
 */
export function scheduledActionBlocker(state, action, config) {
  if (!isPlainObject(state?.plan)) return 'no-plan'
  const plan = state.plan
  if (!isPlainObject(action) || typeof action.actionId !== 'string' || typeof action.missionId !== 'string') return 'invalid-action'
  const scheduler = isPlainObject(state.scheduler) ? state.scheduler : null
  if (!scheduler) return 'scheduler-missing'
  const pending = Array.isArray(scheduler.pending) ? scheduler.pending.find((entry) => entry && entry.actionId === action.actionId) : null
  if (!pending) return 'pending-intent-missing'
  if (pending.kind !== action.kind || pending.missionId !== action.missionId) return 'intent-mismatch'
  if (pending.claimedAt !== undefined) return 'already-claimed'
  if (pending.planRevision !== plan.revision || action.planRevision !== plan.revision) return 'plan-revision-changed'
  const digest = planDigest(state.missions ?? [])
  if (typeof pending.digest !== 'string' || pending.digest.length === 0) return 'action-digest-missing'
  if (pending.digest !== digest) return 'plan-content-changed'
  if (typeof plan.digest === 'string' && plan.digest.length > 0 && plan.digest !== digest) return 'plan-content-changed'
  const gate = planReviewGate(state, config)
  if (!gate.ok) return `plan-review-${gate.status}`
  const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === action.missionId)
  if (!mission) return 'mission-missing'
  const hold = activeSchedulerHold(scheduler, mission)
  if (hold) return `hold:${hold.kind}`
  const ownershipBlocker = schedulerClaimOwnershipBlocker(state, plan, pending, mission, config)
  if (ownershipBlocker) return ownershipBlocker
  const enabled = config?.scheduler?.enabled !== false
  if (!enabled) return 'scheduler-disabled'
  const wf = scheduler.workflow
  if (!isPlainObject(wf) || wf.status === 'paused') return 'scheduler-paused'
  if (wf.status !== 'active') return `workflow-${String(wf?.status ?? 'missing')}`
  const running = Array.isArray(scheduler.running) ? scheduler.running : []
  const pendingRows = Array.isArray(scheduler.pending) ? scheduler.pending : []
  const otherRun = (role) => running.some((run) => run && run.missionId === mission.id && run.role === role && run.phase !== 'settled' && run.actionId !== pending.actionId && run.attemptId !== pending.actionId)
  const otherPending = (kind) => pendingRows.some((entry) => entry && entry.missionId === mission.id && entry.kind === kind && entry.actionId !== pending.actionId)
  const liveAgentFor = (role) => (Array.isArray(state.roster) ? state.roster : []).some((row) => row && row.missionId === mission.id && row.role === role && LIVE_ROSTER(state, row) && row.state !== 'reserved')
  const shape = shapeFor(mission.kind)
  const node = (plan.graph?.nodes ?? []).find((entry) => entry && entry.id === mission.id)
  if (pending.kind === 'spawn-worker') {
    if (mission.status !== 'planned') return `mission-${mission.status}`
    if (node?.paused === true) return 'node-paused'
    if (mission.deferred === true || node?.deferred === true) return 'deferred'
    if (Array.isArray(mission.blockers) && mission.blockers.length > 0) return 'blockers'
    const waiting = (Array.isArray(mission.deps) ? mission.deps : []).filter((dep) => !dependencySatisfied(dep, state.missions ?? []))
    if (waiting.length > 0) return `waiting-deps:${waiting.join(',')}`
    if (otherRun('worker')) return 'worker-running'
    if (otherPending('spawn-worker')) return 'duplicate-pending'
    if (liveAgentFor('worker')) return 'live-worker-exists'
    const byId = new Map((state.missions ?? []).map((entry) => [entry.id, entry]))
    const conflicts = (state.missions ?? []).filter((other) => {
      if (!other || other.id === mission.id) return false
      let otherShape
      try { otherShape = shapeFor(other.kind) } catch { return false }
      if (!otherShape.reach.ownsPaths) return false
      if (!['active', 'completed'].includes(other.status) && !running.some((run) => run && run.missionId === other.id) && !pendingRows.some((entry) => entry && entry.missionId === other.id && entry.role)) return false
      if (!scopesOverlap(mission.scope ?? [], other.scope ?? [], { caseInsensitive: state.caseInsensitive === true })) return false
      return !(hasDependencyPath(byId, mission.id, other.id) || hasDependencyPath(byId, other.id, mission.id))
    }).map((other) => other.id)
    if (conflicts.length > 0) return `scope-conflict:${conflicts.join(',')}`
    return null
  }
  if (pending.kind === 'spawn-reviewer') {
    if (mission.status !== 'completed') return `mission-${mission.status}`
    if (shape.canMerge === false) return 'review-not-applicable'
    if (shape.fields.acceptance && !mission.acceptance) return 'awaiting-acceptance'
    if (isReviewExempt(mission, config)) return 'review-not-required'
    const evidenceBlocker = boundSchedulerActionBlocker(state, mission, 'spawn-reviewer', config)
    if (evidenceBlocker) return evidenceBlocker
    if (otherRun('reviewer')) return 'reviewer-running'
    if (otherPending('spawn-reviewer')) return 'duplicate-pending'
    if (liveAgentFor('reviewer')) return 'live-reviewer-exists'
    return null
  }
  if (pending.kind === 'merge') {
    if (mission.status !== 'completed') return `mission-${mission.status}`
    const mergeJob = mergeJobBlockReason(state, mission)
    if (mergeJob) return mergeJob.status
    if (shape.canMerge === false) return 'merge-not-applicable'
    if (shape.fields.acceptance && !mission.acceptance) return 'awaiting-acceptance'
    const evidenceBlocker = boundSchedulerActionBlocker(state, mission, 'merge', config)
    if (evidenceBlocker) return evidenceBlocker
    if (config?.scheduler?.autoMerge !== true) return 'auto-merge-off'
    if (otherPending('merge')) return 'duplicate-pending'
    return null
  }
  return 'unknown-action-kind'
}
/**
 * Evaluate the scheduler projection and the next actions from a reconciled
 * state draft. Mutates only `draft.scheduler` projection fields and appends
 * new pending intents/attempts; the caller persists before executing actions.
 * @param {Record<string, any>} draft
 * @param {{ config: any, now: number, gates?: Record<string, { ok: boolean, blockers: Array<{ code: string, detail?: string }> }>, attention?: any[], liveness?: any }} options
 * @returns {{ actions: Array<Record<string, any>>, attention: Array<Record<string, any>>, activity: string[], changed: boolean, decision: Record<string, any> }}
 */
export function evaluateScheduler(draft, options) {
  const now = Number.isFinite(options?.now) ? Number(options.now) : Date.now()
  const config = options?.config ?? {}
  const gates = options?.gates ?? {}
  const plan = ensurePlanState(draft, now)
  const scheduler = ensureSchedulerState(draft, now)
  if (!Array.isArray(scheduler.holds)) scheduler.holds = []
  if (!Array.isArray(scheduler.attentionKeys)) scheduler.attentionKeys = []
  syncPlanState(draft, now)
  const planRevision = plan.revision
  const missions = Array.isArray(draft.missions) ? draft.missions : []
  const byId = new Map(missions.map((mission) => [mission.id, mission]))
  const nodes = new Map(plan.graph.nodes.map((node) => [node.id, node]))
  const ctx = { at: now, planRevision }
  /** @type {Array<Record<string, any>>} */
  const attention = Array.isArray(options?.attention) ? options.attention : []
  /** @type {string[]} */
  const activity = []
  /** @type {Array<Record<string, any>>} */
  const actions = []
  const enabled = config.scheduler?.enabled !== false
  const autoMerge = config.scheduler?.autoMerge === true
  const maxLiveWorkers = Number.isInteger(config.spawn?.maxLiveWorkers) && config.spawn.maxLiveWorkers > 0 ? config.spawn.maxLiveWorkers : 4
  const workflow = scheduler.workflow
  if (!isPlainObject(workflow) || !['idle', 'active', 'paused', 'completed'].includes(workflow.status)) {
    scheduler.workflow = { status: 'idle', startedAt: null, pausedAt: null, pauseReason: null, campaignRevision: null }
  }
  const wf = scheduler.workflow
  const pausedWorkflow = wf.status === 'paused'
  const planGate = planReviewGate(draft, config)
  const ranks = topologicalRanks(missions)
  // Workflow lifecycle: a plan exists => active unless explicitly paused or
  // already completed. A completed graph reopens on a new ready node (edit).
  const anyOpen = missions.some((mission) => {
    if (mission.status === 'merged' || mission.status === 'abandoned') return false
    try {
      return !(mission.status === 'completed' && shapeFor(mission.kind).canMerge === false)
    } catch {
      return true
    }
  })
  if (enabled && !pausedWorkflow) {
    if (wf.status === 'idle' && anyOpen) {
      wf.status = 'active'
      wf.startedAt = wf.startedAt ?? now
      wf.campaignRevision = wf.campaignRevision ?? planRevision
      activity.push(`scheduler: workflow active on plan revision ${planRevision}`)
    } else if (wf.status === 'completed' && anyOpen) {
      wf.status = 'active'
      wf.startedAt = wf.startedAt ?? now
      wf.campaignRevision = planRevision
      activity.push(`scheduler: workflow reopened on plan revision ${planRevision}`)
    } else if (wf.status === 'active' && !anyOpen && missions.length > 0) {
      wf.status = 'completed'
      wf.completedAt = now
      activity.push(`scheduler: workflow completed on plan revision ${planRevision}`)
    }
  }
  // Track manual/untracked live workers as explicit manual/override runs only
  // when the Host liveness observation proves them live. A roster row alone is
  // never liveness proof; absent/unknown rows are left to the active-unowned
  // fail-closed path below (never silently adopted or duplicated).
  const liveness = normalizeLivenessObservation(options?.liveness)
  for (const mission of missions) {
    if (mission.status !== 'active') continue
    if (activePlanAttemptForNode(plan, mission.id)) continue
    if (scheduler.running.some((run) => run.missionId === mission.id && isWorkerRole(run.role))) continue
    const row = latestRosterRow(draft, mission.id, 'worker')
    if (row && LIVE_ROSTER(draft, row)) {
      const observed = livenessEntry(liveness, row.agentId ?? null)
      if (observed.state !== 'live') {
        if (observed.state === 'unknown') {
          raiseAttention(scheduler, {
            key: `manual-worker-liveness-unknown:${mission.id}:${row.name}`,
            kind: 'agent-liveness-unknown',
            missionId: mission.id,
            reason: `active mission ${mission.id} has roster worker ${row.name} whose Host liveness cannot be verified (${observed.reason ?? 'unknown'}); it is not adopted as live and the scheduler never duplicates it`,
            planRevision,
            at: now,
          }, ctx, attention)
        }
        continue
      }
      scheduler.running.push({
        missionId: mission.id,
        role: 'worker',
        attemptId: null,
        rosterName: row.name,
        agentId: row.agentId ?? null,
        startedAt: Number(row.reservedAt ?? row.startedAt ?? now),
        planRevision,
        phase: row.state === 'reserved' ? 'pending' : 'running',
        source: 'manual',
      })
      activity.push(`scheduler: adopted verified live manual worker ${row.name} on ${mission.id} as an explicit override run`)
    }
  }
  /** @type {Map<string, any>} */
  const runningByMission = new Map()
  for (const run of scheduler.running) {
    if (!runningByMission.has(run.missionId)) runningByMission.set(run.missionId, run)
  }
  const pendingSpawns = scheduler.pending.filter((pending) => (pending.kind === 'spawn-worker' || pending.kind === 'spawn-reviewer') && !scheduler.running.some((run) => run.actionId === pending.actionId))
  const pendingByMission = new Map(pendingSpawns.map((pending) => [pending.missionId, pending]))
  const pendingMergeByMission = new Map(scheduler.pending.filter((pending) => pending.kind === 'merge').map((pending) => [pending.missionId, pending]))
  // Live agent count against spawn.maxLiveWorkers.
  const rosterLive = (Array.isArray(draft.roster) ? draft.roster : []).filter((row) =>
    row && (isWorkerRole(row.role) || isReviewerRole(row.role)) && LIVE_ROSTER(draft, row) && row.state !== 'reserved' &&
    (() => {
      const m = byId.get(row.missionId)
      return !m || !['merged', 'abandoned'].includes(m.status)
    })()).length
  const trackedLive = scheduler.running.filter((run) => run.phase !== 'settled').length + pendingSpawns.length
  const liveAgents = Math.max(rosterLive, trackedLive) + countUnrosteredManualLiveAttempts(draft)
  let freeSlots = Math.max(0, maxLiveWorkers - liveAgents)
  /** @type {Array<Record<string, any>>} */
  const blocked = []
  /** @type {Array<Record<string, any>>} */
  const readyCandidates = []
  /** @type {Array<Record<string, any>>} */
  const reviewerCandidates = []
  /** @type {Array<Record<string, any>>} */
  const mergeCandidates = []
  /** @param {string} missionId @param {string} reason @param {string} [detail] */
  const block = (missionId, reason, detail) => {
    if (blocked.some((entry) => entry.missionId === missionId)) return
    blocked.push({ missionId, reason, ...(detail ? { detail: boundPlanText(detail, 300) } : {}), planRevision })
  }
  // Attention for the current plan review state is emitted once per round/revision.
  if (config.plan?.autoReview?.enabled === true && !planGate.ok) {
    const status = scheduler.planReviewStatus ?? planGate.status
    if (['needs-human', 'exhausted', 'rejected'].includes(planGate.status) || ['needs-human', 'exhausted', 'rejected'].includes(plan?.review?.status ?? '')) {
      const review = isPlainObject(plan.review) ? plan.review : {}
      raiseAttention(scheduler, {
        key: `plan-review:${planRevision}:${planGate.status}:${review.questionId ?? review.round ?? 1}`,
        kind: `plan-review-${planGate.status}`,
        reason: `plan revision ${planRevision} auto-review is ${planGate.status}; no mission of this revision spawns until a fresh review passes (human revise applies edits through hotEdit and re-runs review, or human pass overrides)`,
        planRevision,
        at: now,
      }, ctx, attention)
    }
  }
  for (const mission of missions) {
    const node = nodes.get(mission.id)
    const priority = Number.isInteger(node?.priority) ? node.priority : 0
    const role = mission.kind
    const shape = shapeFor(role)
    // Terminal success states need no scheduler step.
    if (mission.status === 'merged' || mission.status === 'abandoned') continue
    if (mission.status === 'completed' && shape.canMerge === false) continue
    // F368-2: a fenced current attempt preempts the run skip (a surviving live run blocks dupes until liveness settles).
    const fencedCurrentAttempt = activePlanAttemptForNode(plan, mission.id)?.state === 'fenced'
    const run = runningByMission.get(mission.id)
    if (run && !fencedCurrentAttempt) {
      const deferred = (scheduler.pending ?? []).find((entry) => entry && entry.actionId === (run.actionId ?? run.attemptId))
      if (deferred && deferred.deferredAt !== undefined && deferred.claimedAt === undefined) actions.push({ actionId: deferred.actionId, kind: deferred.kind, missionId: deferred.missionId, role: deferred.role, planRevision: deferred.planRevision })
      continue
    }
    const liveAttempt = activePlanAttemptForNode(plan, mission.id); if (liveAttempt) { if (liveAttempt.state === 'fenced') { const confirmedStop = planAttemptHasConfirmedStop(liveAttempt); if (confirmedStop) { block(mission.id, 'awaiting-replacement', `plan attempt ${liveAttempt.attemptId} is confirmed stopped at ${liveAttempt.confirmedStop.observedAt}; the node stays stopped/fenced awaiting an explicit operator replacement and is never retried automatically`); raiseAttention(scheduler, { key: `confirmed-stopped:${mission.id}:${liveAttempt.attemptId}`, kind: 'plan-attempt-stopped', missionId: mission.id, reason: `attempt ${liveAttempt.attemptId} is confirmed stopped (not completed); start a fresh replacement explicitly with agent.spawn or agent.takeover after reviewing the node`, planRevision, at: now }, ctx, attention) } else { block(mission.id, 'terminating', `plan attempt ${liveAttempt.attemptId} is fenced since ${liveAttempt.fence?.at ?? 'unknown'}; mutation rights are revoked and the node stays terminating/draining with NO confirmed stop; awaited: fresh authoritative Host subagent-catalog evidence bound to this attempt reporting the child inactive; run tower.agent.confirmStop({ attemptId: "${liveAttempt.attemptId}" }) — timeout, callback return/error, roster/catalog absence, unreadable catalog and restart are not proof`); raiseAttention(scheduler, { key: `terminating:${mission.id}:${liveAttempt.attemptId}`, kind: 'plan-attempt-terminating', missionId: mission.id, reason: `attempt ${liveAttempt.attemptId} was fenced at ${liveAttempt.fence?.at ?? 'unknown'} and no confirmed stop is recorded yet; awaited fresh authoritative Host evidence; run agent.confirmStop({ attemptId: "${liveAttempt.attemptId}" }); replacement is blocked`, planRevision, at: now }, ctx, attention) } } continue } const manualHold = unresolvedManualPlanHold(plan, mission.id); if (manualHold) { block(mission.id, 'manual-attempt-held', `manual ${manualHold.role} attempt ${manualHold.attemptId} ended ${String(manualHold.terminalOutcome)} and remains owned by its operator until an explicit return-for-retry or release-without-retry choice`); raiseAttention(scheduler, { key: `manual-attempt-held:${mission.id}:${manualHold.attemptId}`, kind: 'manual-attempt-held', missionId: mission.id, reason: `manual attempt ${manualHold.attemptId} ended ${String(manualHold.terminalOutcome)}; node is parked for explicit operator choice and is never retried automatically`, planRevision, at: now }, ctx, attention); continue } // #448: explicit #450 choice required
    if (mission.status === 'active') {
      // In progress (immutable) without a live tracked run: surface, never duplicate.
      block(mission.id, 'in-progress-unowned', 'mission is active but has no live roster worker; reconcile or resume it, the scheduler never spawns a second worker for an active mission')
      raiseAttention(scheduler, {
        key: `active-unowned:${mission.id}:${mission.updatedAt ?? 0}`,
        kind: 'active-unowned',
        missionId: mission.id,
        reason: `mission ${mission.id} is active without a live roster worker; no duplicate spawn was attempted`,
        planRevision,
        at: now,
      }, ctx, attention)
      continue
    }
    if (mission.status === 'paused') {
      block(mission.id, 'paused', `mission is paused${mission.pauseCause ? ` (${mission.pauseCause})` : ''}; resume it with hotEdit`)
      continue
    }
    if (node?.paused === true) {
      block(mission.id, 'paused', 'node is paused with a scheduling pause; resume it with hotEdit')
      continue
    }
    if (mission.deferred === true) {
      block(mission.id, 'deferred', 'mission is deferred out of the overlap and readiness checks')
      continue
    }
    if (mission.status === 'blocked' || (Array.isArray(mission.blockers) && mission.blockers.length > 0)) {
      const reasons = Array.isArray(mission.blockers) ? mission.blockers : []
      block(mission.id, 'blockers', reasons.join('; ') || 'mission is blocked')
      raiseAttention(scheduler, {
        key: `blocked:${mission.id}:${planRevision}:${boundPlanText(reasons[0] ?? 'blocked', 120)}`,
        kind: 'mission-blocked',
        missionId: mission.id,
        reason: `mission ${mission.id} is blocked: ${boundPlanText(reasons.join('; ') || 'blocker recorded', 200)}`,
        planRevision,
        at: now,
      }, ctx, attention)
      continue
    }
    const pending = pendingByMission.get(mission.id)
    if (pending) {
      if (pending.deferredAt !== undefined && pending.claimedAt === undefined) actions.push({ actionId: pending.actionId, kind: pending.kind, missionId: pending.missionId, role: pending.role, planRevision: pending.planRevision })
      continue
    }
    if (mission.status === 'planned') {
      if (!enabled) {
        block(mission.id, 'scheduler-disabled', 'scheduler.enabled is false: automatic advancement is off; direct manual calls remain available')
        continue
      }
      const deps = Array.isArray(mission.deps) ? mission.deps : []
      const waiting = deps.filter((dep) => !dependencySatisfied(dep, missions))
      if (waiting.length > 0) {
        block(mission.id, `waiting-deps:${waiting.join(',')}`, `waiting for dependencies ${waiting.join(', ')} to be merged, abandoned or completed as surveys`)
        continue
      }
      // Scope conflict with a currently active/in-flight owning-path mission.
      const conflicts = missions.filter((other) => {
        if (other.id === mission.id) return false
        if (!shapeFor(other.kind).reach.ownsPaths) return false
        if (!['active', 'completed'].includes(other.status) && !runningByMission.has(other.id) && !pendingByMission.has(other.id)) return false
        if (!scopesOverlap(mission.scope ?? [], other.scope ?? [], { caseInsensitive: draft.caseInsensitive === true })) return false
        return !(hasDependencyPath(byId, mission.id, other.id) || hasDependencyPath(byId, other.id, mission.id))
      }).map((other) => other.id)
      if (conflicts.length > 0) {
        block(mission.id, `scope-conflict:${conflicts.join(',')}`, `overlapping scope with in-flight mission(s) ${conflicts.join(', ')}`)
        continue
      }
      if (!planGate.ok) {
        block(mission.id, planGate.reason ?? 'plan-auto-review-pending', `plan revision ${planRevision} is ${planGate.status} under plan.autoReview; it must pass before the first spawn of this revision`)
        continue
      }
      if (pausedWorkflow) {
        block(mission.id, 'scheduler-paused', `scheduler workflow is paused${wf.pauseReason ? `: ${wf.pauseReason}` : ''}`)
        continue
      }
      if (wf.status !== 'active') {
        block(mission.id, 'workflow-not-active', `scheduler workflow is ${wf.status}`)
        continue
      }
      readyCandidates.push({ mission, node, priority })
      continue
    }
    if (mission.status === 'completed') {
      // A durable scheduling hold (reviewer failure/death/crash or refused
      // merge) blocks both reviewer spawn and merge until an explicit
      // human/tower resume or edit releases it. Checked before every completed
      // step, so a held reviewer is never re-admitted with a fresh actionId.
      const hold = activeSchedulerHold(scheduler, mission)
      if (hold) {
        block(mission.id, `hold:${hold.kind}`, hold.reason)
        raiseAttention(scheduler, {
          key: `hold:${mission.id}:${hold.kind}:${hold.at}`,
          kind: hold.kind,
          missionId: mission.id,
          reason: hold.reason,
          planRevision,
          at: now,
        }, ctx, attention)
        continue
      }
      const mergeJobBlock = mergeJobBlockReason(draft, mission)
      if (mergeJobBlock) { block(mission.id, mergeJobBlock.status, mergeJobBlock.detail); continue }
      // #445: a durable worker attempt whose frozen node content no longer
      // matches the current plan input cannot advance by inheriting its old
      // review/acceptance/merge evidence; the changed node needs its own new
      // attempt/revision and evidence (never a silent worker or reviewer start).
      const completedReview = evaluateReviewEvidence(draft, mission, mission.worktree?.branch ?? null)
      if (completedReview.mode === 'bound' && !completedReview.coversCurrentInput) {
        const frozen = completedReview.worker
        block(mission.id, 'plan-input-changed', `plan input for ${mission.id} changed since worker attempt ${frozen?.attemptId ?? 'unknown'} (plan revision ${frozen?.planRevision ?? 'unknown'}, digest ${String(frozen?.inputDigest ?? '').slice(0, 12)}); old evidence covers only the frozen attempt and the changed node needs an explicit new attempt`)
        raiseAttention(scheduler, {
          key: `plan-input-changed:${mission.id}:${frozen?.attemptId ?? 'unknown'}:${planRevision}`,
          kind: 'plan-input-changed',
          missionId: mission.id,
          reason: `mission ${mission.id} plan input changed after worker attempt ${frozen?.attemptId ?? 'unknown'}; no automatic step inherits the older attempt's evidence`,
          planRevision,
          at: now,
        }, ctx, attention)
        continue
      }
      // Artifact acceptance is always a human gate.
      if (shape.fields.acceptance && !mission.acceptance) {
        block(mission.id, 'awaiting-acceptance', `artifact mission ${mission.id} awaits explicit human acceptance (mission.accept); the scheduler never records acceptance`)
        raiseAttention(scheduler, {
          key: `acceptance:${mission.id}:${planRevision}`,
          kind: 'awaiting-acceptance',
          missionId: mission.id,
          reason: `artifact mission ${mission.id} awaits explicit human acceptance before merge`,
          planRevision,
          at: now,
        }, ctx, attention)
        continue
      }
      const exempt = isReviewExempt(mission, config)
      if (!exempt) {
        const latest = completedReview.mode === 'legacy'
          ? completedReview.review
          : completedReview.applicable ? completedReview.review : null
        const reviewPending = scheduler.pending.some((entry) => entry.kind === 'spawn-reviewer' && entry.missionId === mission.id)
        if (!latest) {
          if (!planGate.ok) {
            block(mission.id, planGate.reason ?? 'plan-auto-review-pending', `plan revision ${planRevision} is ${planGate.status} under plan.autoReview; its review step must pass before spawning a reviewer`)
            continue
          }
          if (pausedWorkflow) {
            block(mission.id, 'scheduler-paused', `scheduler workflow is paused; reviewer for ${mission.id} not started`)
            continue
          }
          if (wf.status !== 'active') {
            block(mission.id, 'workflow-not-active', `scheduler workflow is ${wf.status}`)
            continue
          }
          if (reviewPending) {
            block(mission.id, 'review-pending', 'a reviewer spawn intent for this mission is already recorded')
            raiseAttention(scheduler, { key: `review-pending:${mission.id}:${planRevision}`, kind: 'review-pending', missionId: mission.id, reason: `reviewer spawn intent for ${mission.id} recorded`, planRevision, at: now }, ctx, attention)
            continue
          }
          reviewerCandidates.push({ mission, node, priority })
          continue
        }
        const clean = latest.status === 'clean' && latest.mergeVerdict !== 'hold'
        if (!clean) {
          block(mission.id, 'review-findings', `latest review ${latest.id} status ${latest.status}/${latest.mergeVerdict} requires fixes; the scheduler does not auto-loop after review findings`)
          raiseAttention(scheduler, {
            key: `review-findings:${mission.id}:${latest.id}:${latest.status}:${latest.mergeVerdict}`,
            kind: 'review-findings',
            missionId: mission.id,
            reason: `mission ${mission.id} review ${latest.id} recorded ${latest.status}/${latest.mergeVerdict}; a human/tower must retask or spawn a fix round`,
            planRevision,
            at: now,
          }, ctx, attention)
          continue
        }
      }
      // Merge stage: evaluate the existing gate (supplied by the app layer).
      const gate = gates[mission.id]
      if (!gate) {
        block(mission.id, 'merge-gate-pending', 'merge gate has not been evaluated yet')
        continue
      }
      if (!gate.ok) {
        const first = Array.isArray(gate.blockers) && gate.blockers.length > 0 ? gate.blockers[0] : { code: GATE_BLOCKED_FAILURE, detail: 'merge gate refused' }
        block(mission.id, `gate:${gate.blockers.map((entry) => entry.code).slice(0, 4).join(',') || 'blocked'}`, first.detail ?? first.code)
        raiseAttention(scheduler, {
          key: `gate:${mission.id}:${planRevision}:${gate.blockers.map((entry) => entry.code).slice(0, 4).join(',')}`,
          kind: first.code === 'acceptance-missing' || first.code === 'acceptance-stale' ? 'awaiting-acceptance' : 'merge-gate-blocked',
          missionId: mission.id,
          reason: `merge gate for ${mission.id} blocks: ${gate.blockers.slice(0, 3).map((entry) => entry.code).join(', ')} — ${boundPlanText(first.detail ?? '', 160)}`,
          planRevision,
          at: now,
        }, ctx, attention)
        continue
      }
      if (!planGate.ok) {
        block(mission.id, planGate.reason ?? 'plan-auto-review-pending', `plan revision ${planRevision} is ${planGate.status} under plan.autoReview`)
        continue
      }
      if (pausedWorkflow) {
        block(mission.id, 'scheduler-paused', `scheduler workflow is paused; merge for ${mission.id} not started`)
        continue
      }
      if (!autoMerge) {
        block(mission.id, 'merge-awaiting-human', `gate for ${mission.id} is clear; scheduler.autoMerge is off (default), so the merge is an explicit manual/human step — call mission.merge or enable scheduler.autoMerge to reuse this gate`)
        raiseAttention(scheduler, {
          key: `merge-awaiting-human:${mission.id}:${planRevision}`,
          kind: 'merge-awaiting-human',
          missionId: mission.id,
          reason: `mission ${mission.id} passed its gates and awaits an explicit merge (scheduler.autoMerge is off by default)`,
          planRevision,
          at: now,
        }, ctx, attention)
        continue
      }
      if (pendingMergeByMission.has(mission.id)) {
        block(mission.id, 'merge-pending', 'a merge intent for this mission is already recorded; waiting for its outcome')
        continue
      }
      mergeCandidates.push({ mission, node, priority })
    }
  }
  // ----- queue and admission ----------------------------------------------
  const previousQueue = new Map((Array.isArray(scheduler.queue) ? scheduler.queue : []).map((entry) => [entry.missionId, entry]))
  const queueSort = (a, b) => {
    const starvedA = a.starved === true ? 0 : 1
    const starvedB = b.starved === true ? 0 : 1
    if (starvedA !== starvedB) return starvedA - starvedB
    if (starvedA === 0) {
      if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt
      if (a.priority !== b.priority) return b.priority - a.priority
    } else if (a.priority !== b.priority) return b.priority - a.priority
    if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt
    if (a.rank !== b.rank) return a.rank - b.rank
    return numericId(a.missionId) - numericId(b.missionId) || a.missionId.localeCompare(b.missionId)
  }
  /** @type {Array<Record<string, any>>} */
  const queueEntries = readyCandidates.map(({ mission, priority }) => {
    const prior = previousQueue.get(mission.id)
    const waitedTicks = Number.isInteger(prior?.waitedTicks) ? prior.waitedTicks : 0
    return {
      missionId: mission.id,
      priority,
      basePriority: priority,
      enqueuedAt: Number.isFinite(prior?.enqueuedAt) ? prior.enqueuedAt : now,
      waitedTicks,
      starved: waitedTicks >= SCHEDULER_STARVATION_TICKS,
      rank: ranks.get(mission.id) ?? Number.MAX_SAFE_INTEGER,
      source: nodeMeta(draft, mission.id)?.addedBy === 'edit' ? 'human-added' : 'plan',
    }
  }).sort(queueSort)
  // Queue depth cap: excess ready nodes are surfaced as queue-full.
  for (const entry of queueEntries.slice(SCHEDULER_QUEUE_LIMIT)) {
    block(entry.missionId, 'queue-full', `ready queue depth cap ${SCHEDULER_QUEUE_LIMIT} reached; node will be admitted when a slot in the queue frees`)
  }
  const queue = queueEntries.slice(0, SCHEDULER_QUEUE_LIMIT)
  const reviewEntries = reviewerCandidates.map(({ mission, priority }) => ({
    missionId: mission.id,
    priority,
    basePriority: priority,
    enqueuedAt: Number.isFinite(previousQueue.get(mission.id)?.enqueuedAt) ? previousQueue.get(mission.id).enqueuedAt : now,
    waitedTicks: 0,
    starved: false,
    rank: ranks.get(mission.id) ?? Number.MAX_SAFE_INTEGER,
    kind: 'spawn-reviewer',
  })).sort((a, b) => b.priority - a.priority || a.rank - b.rank || numericId(a.missionId) - numericId(b.missionId))
  const merged = /** @type {Array<Record<string, any>>} */ ([...queue.map((entry) => ({ ...entry, kind: 'spawn-worker' })), ...reviewEntries]).sort((a, b) => {
    if (a.kind !== b.kind && a.starved !== b.starved) return a.starved ? -1 : 1
    if (a.starved !== b.starved) return a.starved ? -1 : 1
    if (a.starved) {
      if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt
      if (a.priority !== b.priority) return b.priority - a.priority
    } else {
      if (a.priority !== b.priority) return b.priority - a.priority
      if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt
    }
    if (a.rank !== b.rank) return a.rank - b.rank
    return numericId(a.missionId) - numericId(b.missionId)
  })
  let actionBudget = SCHEDULER_ACTIONS_PER_TICK
  const admittedQueue = new Set()
  const admittedMissions = new Set()
  for (const candidate of merged) {
    if (freeSlots <= 0 || actionBudget <= 0) {
      if (candidate.kind === 'spawn-reviewer') block(candidate.missionId, 'review-queued', `no free worker budget slot (${maxLiveWorkers} live worker/reviewer limit) for a reviewer on ${candidate.missionId}; it remains queued until a slot frees`)
      continue
    }
    if (admittedMissions.has(candidate.missionId)) continue
    admittedMissions.add(candidate.missionId)
    if (candidate.kind === 'spawn-worker') admittedQueue.add(candidate.missionId)
    const actionId = `act-p${planRevision}-t${scheduler.tickSeq + 1}-${candidate.missionId}-${candidate.kind === 'spawn-reviewer' ? 'rev' : 'w'}`
    const role = candidate.kind === 'spawn-reviewer' ? 'reviewer' : 'worker'
    scheduler.pending.push({ actionId, kind: candidate.kind, missionId: candidate.missionId, role, planRevision, createdAt: now, digest: plan.digest })
    scheduler.attempts.push({ attemptId: actionId, missionId: candidate.missionId, role, state: 'pending', createdAt: now, planRevision })
    // Track the spawning run from the intent itself so reconciliation and the
    // read projection see the same durable row (actionId survives every tick).
    scheduler.running.push({ missionId: candidate.missionId, role, actionId, attemptId: actionId, rosterName: null, agentId: null, startedAt: now, planRevision, phase: 'pending' })
    actions.push({ actionId, kind: candidate.kind, missionId: candidate.missionId, role, planRevision })
    freeSlots -= 1
    actionBudget -= 1
  }
  for (const candidate of mergeCandidates) {
    if (actionBudget <= 0) break
    if (admittedMissions.has(candidate.mission.id)) continue
    if (pendingMergeByMission.has(candidate.mission.id)) continue
    admittedMissions.add(candidate.mission.id)
    const actionId = `act-p${planRevision}-t${scheduler.tickSeq + 1}-${candidate.mission.id}-merge`
    scheduler.pending.push({ actionId, kind: 'merge', missionId: candidate.mission.id, planRevision, createdAt: now, digest: plan.digest })
    actions.push({ actionId, kind: 'merge', missionId: candidate.mission.id, planRevision })
    actionBudget -= 1
  }
  // Queue projection: admitted nodes leave the queue; waiting nodes age one
  // tick (capped at the starvation threshold + 1 so idle fallback ticks stop
  // mutating state once protection is active).
  const remainingQueue = queue.filter((entry) => !admittedQueue.has(entry.missionId)).map((entry) => {
    if (actionBudget <= 0 || freeSlots <= 0) {
      const waited = Math.min(SCHEDULER_STARVATION_TICKS + 1, entry.waitedTicks + 1)
      return { ...entry, waitedTicks: waited, starved: waited >= SCHEDULER_STARVATION_TICKS }
    }
    return entry
  })
  for (const entry of remainingQueue) {
    if (entry.starved) block(entry.missionId, 'worker-budget', `ready and starvation-protected (waited ${entry.waitedTicks} ticks); waiting for a free worker slot under spawn.maxLiveWorkers=${maxLiveWorkers}`)
    else block(entry.missionId, 'worker-budget', `ready and queued behind higher-priority or earlier-ready nodes; no free worker slot under spawn.maxLiveWorkers=${maxLiveWorkers}`)
  }
  for (const candidate of reviewerCandidates) {
    if (!admittedMissions.has(candidate.mission.id) && !blocked.some((entry) => entry.missionId === candidate.mission.id)) {
      block(candidate.mission.id, 'review-queued', 'reviewer queued for a free worker slot')
    }
  }
  for (const candidate of mergeCandidates) {
    if (!admittedMissions.has(candidate.mission.id) && !blocked.some((entry) => entry.missionId === candidate.mission.id)) {
      block(candidate.mission.id, 'merge-queued', 'merge action queued for the next scheduler step')
    }
  }
  // Running projection: live tracked runs + fresh pending spawn intents.
  const runningProjection = scheduler.running.map((run) => ({
    missionId: run.missionId,
    role: run.role,
    actionId: run.actionId ?? run.attemptId ?? null,
    attemptId: run.attemptId ?? null,
    ...(run.stateAttemptId ? { stateAttemptId: run.stateAttemptId } : {}),
    rosterName: run.rosterName ?? null,
    agentId: run.agentId ?? null,
    startedAt: run.startedAt ?? now,
    phase: run.phase === 'pending' ? 'pending' : run.phase === 'unverified' ? 'unverified' : 'running',
    ...(run.source === 'manual' ? { source: 'manual' } : {}),
    planRevision: run.planRevision ?? planRevision,
  }))
  for (const pending of pendingSpawns) {
    if (runningProjection.some((run) => run.missionId === pending.missionId && run.actionId === pending.actionId)) continue
    runningProjection.push({
      missionId: pending.missionId,
      role: pending.role,
      actionId: pending.actionId,
      attemptId: pending.actionId,
      rosterName: null,
      agentId: null,
      startedAt: pending.createdAt ?? now,
      phase: 'pending',
      planRevision: pending.planRevision ?? planRevision,
    })
  }
  const ready = remainingQueue.slice().sort(queueSort).map((entry) => entry.missionId)
  for (const entry of queue) {
    if (admittedQueue.has(entry.missionId)) {
      // admitted this tick: listed in running (pending), not in ready
    }
  }
  // Persist projection fields.
  const previousProjection = JSON.stringify({
    workflow: scheduler.workflow,
    ready: scheduler.ready ?? [],
    blocked: scheduler.blocked ?? [],
    running: scheduler.running ?? [],
    queue: scheduler.queue ?? [],
    needsHuman: scheduler.needsHuman ?? [],
  })
  const nextQueue = remainingQueue.map((entry) => ({
    missionId: entry.missionId,
    priority: entry.basePriority,
    enqueuedAt: entry.enqueuedAt,
    waitedTicks: entry.waitedTicks,
    starved: entry.starved,
    kind: 'spawn-worker',
  }))
  // Active needs-human conditions: `raiseAttention` has already appended new
  // rows; drop rows whose condition is no longer present this tick (resolved),
  // preserving first-seen timestamps for conditions that persist.
  const mergedNeedsHuman = []
  for (const row of scheduler.needsHuman) {
    if (!row || typeof row.key !== 'string') continue
    // Determine whether this condition is still active.
    if (rowStillActive(row, blocked, planGate, scheduler, draft, pausedWorkflow)) {
      if (!mergedNeedsHuman.some((entry) => entry.key === row.key)) mergedNeedsHuman.push(row)
    }
  }
  // Keep attentionKeys as emission history; needsHuman only active rows.
  scheduler.ready = ready
  scheduler.blocked = blocked
  scheduler.running = runningProjection
  scheduler.queue = nextQueue
  scheduler.needsHuman = mergedNeedsHuman.slice(Math.max(0, mergedNeedsHuman.length - SCHEDULER_NEEDS_HUMAN_LIMIT))
  const projectionChanged = previousProjection !== JSON.stringify({
    workflow: scheduler.workflow,
    ready: scheduler.ready,
    blocked: scheduler.blocked,
    running: scheduler.running,
    queue: scheduler.queue,
    needsHuman: scheduler.needsHuman,
  })
  const changed = projectionChanged || actions.length > 0 || attention.length > 0
  if (changed) {
    scheduler.tickSeq += 1
    scheduler.updatedAt = now
    const decision = {
      at: now,
      planRevision,
      tickSeq: scheduler.tickSeq,
      actions: actions.map((action) => ({ actionId: action.actionId, kind: action.kind, missionId: action.missionId })),
      ready: [...ready],
      blocked: blocked.map((entry) => ({ missionId: entry.missionId, reason: entry.reason })),
      running: runningProjection.map((run) => `${run.missionId}:${run.role}:${run.phase}`),
      queueDepth: nextQueue.length,
      summary: actions.length > 0
        ? `admitted ${actions.map((action) => `${action.kind}:${action.missionId}`).join(', ')}; ${blocked.length} blocked, ${nextQueue.length} queued`
        : `no new actions; ${blocked.length} blocked, ${nextQueue.length} queued, ${runningProjection.length} running`,
    }
    scheduler.lastDecision = decision
    scheduler.decisions = boundList([...(Array.isArray(scheduler.decisions) ? scheduler.decisions : []), decision], SCHEDULER_HISTORY_LIMIT)
  }
  if (actions.length > 0) activity.push(`scheduler: ${scheduler.lastDecision?.summary ?? `admitted ${actions.length} action(s)`}`)
  return { actions, attention, activity, changed, decision: scheduler.lastDecision }
}
/**
 * Whether a needs-human row is still an active condition for this tick.
 * @param {any} row @param {any[]} blocked @param {any} planGate @param {any} scheduler @param {any} draft @param {boolean} pausedWorkflow
 */
function rowStillActive(row, blocked, planGate, scheduler, draft, pausedWorkflow) {
  const kind = String(row.kind ?? '')
  const mission = (draft.missions ?? []).find((entry) => entry.id === row.missionId)
  if (kind.startsWith('plan-review-')) {
    return planGate.ok !== true && kind === `plan-review-${planGate.status}`
  }
  if (kind === 'merge-awaiting-human') return blocked.some((entry) => entry.missionId === row.missionId && entry.reason === 'merge-awaiting-human')
  // Any needs-human row backed by a durable scheduler hold stays active until
  // an explicit resume/edit removes that hold (or advances mission.updatedAt).
  if (mission && (scheduler.holds ?? []).some((hold) => hold && hold.missionId === mission.id && hold.kind === kind && activeSchedulerHold({ holds: [hold] }, mission))) return true
  if (kind === 'worker-liveness-unknown') {
    return (scheduler.running ?? []).some((run) => run && run.missionId === row.missionId && isWorkerRole(run.role) && run.phase === 'unverified')
  }
  if (kind === 'reviewer-liveness-unknown') {
    return (scheduler.running ?? []).some((run) => run && run.missionId === row.missionId && isReviewerRole(run.role) && run.phase === 'unverified')
  }
  if (kind === 'agent-liveness-unknown') return Boolean(mission && mission.status === 'active' && !(scheduler.running ?? []).some((run) => run && run.missionId === row.missionId && isWorkerRole(run.role)) && latestRosterRow(draft, mission.id, 'worker'))
  if (kind === 'plan-attempt-terminating') { const fenced = activePlanAttemptForNode(draft.plan, row.missionId); return Boolean(fenced && fenced.state === 'fenced' && !planAttemptHasConfirmedStop(fenced)) } if (kind === 'plan-attempt-stopped') { const fenced = activePlanAttemptForNode(draft.plan, row.missionId); return Boolean(fenced && fenced.state === 'fenced' && planAttemptHasConfirmedStop(fenced)) }
  if (kind === 'reviewer-died' || kind === 'reviewer-crash-no-record' || kind === 'reviewer-spawn-failed') {
    if (!mission || mission.status !== 'completed') return false
    const evidence = evaluateReviewEvidence(draft, mission, mission.worktree?.branch ?? null)
    const latest = evidence.mode === 'legacy' ? evidence.review : evidence.applicable ? evidence.review : null
    return !latest
  }
  if (kind === 'awaiting-acceptance') {
    return Boolean(mission && mission.status === 'completed' && !mission.acceptance)
  }
  if (kind === 'merge-outcome-unknown') return (scheduler.holds ?? []).some((hold) => hold && hold.missionId === row.missionId && hold.kind === kind && `hold:${row.missionId}:${hold.kind}:${hold.at}` === row.key)
  if (['worker-died', 'worker-interrupted', 'worker-settled-unfinished', 'worker-crash-no-record', 'spawn-failed', 'merge-failed'].includes(kind) || kind === 'active-unowned') {
    // Stays until the mission is resumed/spawned/edited to a different state.
    if (!mission) return false
    if (kind === 'active-unowned') return mission.status === 'active' && !(scheduler.running ?? []).some((run) => run && run.missionId === row.missionId && isWorkerRole(run.role))
    return ['paused', 'blocked'].includes(mission.status)
  }
  if (kind === 'mission-blocked') return blocked.some((entry) => entry.missionId === row.missionId && entry.reason === 'blockers')
  if (kind === 'review-findings') {
    if (!mission || mission.status !== 'completed') return false
    const evidence = evaluateReviewEvidence(draft, mission, mission.worktree?.branch ?? null)
    const latest = evidence.mode === 'legacy' ? evidence.review : evidence.applicable ? evidence.review : null
    return Boolean(latest && !(latest.status === 'clean' && latest.mergeVerdict !== 'hold'))
  }
  if (kind === 'merge-gate-blocked') return blocked.some((entry) => entry.missionId === row.missionId && String(entry.reason).startsWith('gate:'))
  if (kind === 'review-pending') return scheduler.pending.some((entry) => entry.kind === 'spawn-reviewer' && entry.missionId === row.missionId)
  return false
}
