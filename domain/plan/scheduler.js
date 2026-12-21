// Pure autonomous mission-DAG scheduler engine (#263, ADR 0018).
//
// One durable state machine over `state.plan` + `state.scheduler`. The app
// layer (`app/scheduler.js`) holds the state lock, calls
// `reconcileSchedulerDraft` (domain/plan/reconcile.js) and `evaluateScheduler`,
// persists the projection ahead of acting, then runs the returned actions
// through internal Tower services. This module never imports I/O, never
// spawns and never polls.
//
// Deterministic admission policy (documented in docs/reference/scheduler.md):
//  - ready = planned, deps satisfied (merged/abandoned/completed survey), not
//    deferred/paused/blocked, no scope conflict, plan auto-review passed when
//    enabled, workflow active;
//  - budget = spawn.maxLiveWorkers minus live scheduler agents (workers +
//    reviewers, running or spawning) and live roster agents;
//  - order = starvation-protected first (ready for >= STARVATION_TICKS ticks
//    without admission), then priority desc (hot-edit additions default 1,
//    plan nodes 0), then enqueuedAt asc, then topological rank, then id;
//  - queue depth cap SCHEDULER_QUEUE_LIMIT; overflow is surfaced as blocked
//    `queue-full`, never dropped silently;
//  - completed missions get one reviewer spawn when a clean review is required
//    and missing; only a clean merge-recommended review advances to the merge
//    gate;
//  - merge runs only through the existing gate and only when the explicit
//    `scheduler.autoMerge` opt-in is true (default false: awaiting-human);
//  - a dead/crashed worker yields a durable death attempt record and pauses
//    the node (never a silent retry); resume is a human hot-edit decision.
// @ts-check
import { shapeFor } from '../shapes/index.js'
import { hasDependencyPath } from '../planning.js'
import { isWorkerRole, isReviewerRole } from '../roles.js'
import { scopesOverlap } from '../scope.js'
import { isReviewExempt, reviewsForBranch, latestReview } from '../integration/review.js'
import {
  ensurePlanState,
  ensureSchedulerState,
  syncPlanState,
  isPlainObject,
  boundPlanText,
  SCHEDULER_NEEDS_HUMAN_LIMIT,
  SCHEDULER_QUEUE_LIMIT,
  SCHEDULER_ACTIONS_PER_TICK,
  SCHEDULER_STARVATION_TICKS,
  SCHEDULER_HISTORY_LIMIT,
} from './state.js'
import { planReviewGate } from './review.js'
import { LIVE_ROSTER, latestRosterRow, raiseAttention, boundList, dependencySatisfied } from './reconcile.js'
export { dependencySatisfied } from './reconcile.js'

/** Internal placeholder blocker code for an unexpected gate evaluation error. */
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
 * Evaluate the scheduler projection and the next actions from a reconciled
 * state draft. Mutates only `draft.scheduler` projection fields and appends
 * new pending intents/attempts; the caller persists before executing actions.
 * @param {Record<string, any>} draft
 * @param {{ config: any, now: number, gates?: Record<string, { ok: boolean, blockers: Array<{ code: string, detail?: string }> }>, attention?: any[] }} options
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

  // Track manual/untracked live workers as explicit manual/override runs so
  // the scheduler neither duplicates them nor ignores them.
  for (const mission of missions) {
    if (mission.status !== 'active') continue
    if (scheduler.running.some((run) => run.missionId === mission.id && isWorkerRole(run.role))) continue
    const row = latestRosterRow(draft, mission.id, 'worker')
    if (row && LIVE_ROSTER(draft, row)) {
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
      activity.push(`scheduler: adopted live manual worker ${row.name} on ${mission.id} as an explicit override run`)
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
  const liveAgents = Math.max(rosterLive, trackedLive)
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
  const coveredMissionIds = new Set()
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
  // Active holds from failed/unknown merge outcomes.
  const holdByMission = new Map(scheduler.holds.map((hold) => [hold.missionId, hold]))

  for (const mission of missions) {
    const node = nodes.get(mission.id)
    const priority = Number.isInteger(node?.priority) ? node.priority : 0
    const role = mission.kind
    const shape = shapeFor(role)
    // Terminal success states need no scheduler step.
    if (mission.status === 'merged' || mission.status === 'abandoned') {
      coveredMissionIds.add(mission.id)
      continue
    }
    if (mission.status === 'completed' && shape.canMerge === false) {
      coveredMissionIds.add(mission.id)
      continue
    }
    // A scheduler run is in flight or starting.
    const run = runningByMission.get(mission.id)
    if (run) {
      coveredMissionIds.add(mission.id)
      continue
    }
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
      coveredMissionIds.add(mission.id)
      // Listed in `running` with phase pending by the projection below.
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
      const hold = holdByMission.get(mission.id)
      if (hold && Number(hold.at ?? 0) >= Number(mission.updatedAt ?? 0)) {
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
        const branch = mission.worktree?.branch ?? null
        const latest = latestReview(reviewsForBranch(draft.reviews ?? [], branch) ?? [])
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
      source: node_meta(scheduler, draft, mission.id)?.addedBy === 'edit' ? 'human-added' : 'plan',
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
    scheduler.pending.push({ actionId, kind: candidate.kind, missionId: candidate.missionId, role, planRevision, createdAt: now })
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
    scheduler.pending.push({ actionId, kind: 'merge', missionId: candidate.mission.id, planRevision, createdAt: now })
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
    rosterName: run.rosterName ?? null,
    agentId: run.agentId ?? null,
    startedAt: run.startedAt ?? now,
    phase: run.phase === 'pending' ? 'pending' : 'running',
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
    if (rowStillActive(row, blocked, planGate, scheduler, draft, mission_hold_message(holdByMission, row), pausedWorkflow)) {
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

/** @param {any} scheduler @param {any} draft @param {string} missionId */
function node_meta(scheduler, draft, missionId) {
  return (draft.plan?.graph?.nodes ?? []).find((node) => node.id === missionId)
}

/** @param {Map<string, any>} holds @param {any} row */
function mission_hold_message(holds, row) {
  if (!row.missionId) return null
  const hold = holds.get(row.missionId)
  return hold && row.kind === hold.kind ? hold.reason : null
}

/**
 * Whether a needs-human row is still an active condition for this tick.
 * @param {any} row @param {any[]} blocked @param {any} planGate @param {any} scheduler @param {any} draft @param {string|null} _hold @param {boolean} pausedWorkflow
 */
function rowStillActive(row, blocked, planGate, scheduler, draft, _hold, pausedWorkflow) {
  const kind = String(row.kind ?? '')
  if (kind.startsWith('plan-review-')) {
    return planGate.ok !== true && kind === `plan-review-${planGate.status}`
  }
  if (kind === 'merge-awaiting-human') return blocked.some((entry) => entry.missionId === row.missionId && entry.reason === 'merge-awaiting-human')
  if (kind === 'reviewer-died' || kind === 'reviewer-crash-no-record') {
    const mission = (draft.missions ?? []).find((entry) => entry.id === row.missionId)
    return Boolean(mission && mission.status === 'completed' && !latestReview(reviewsForBranch(draft.reviews ?? [], mission.worktree?.branch ?? null) ?? []))
  }
  if (kind === 'awaiting-acceptance') {
    const mission = (draft.missions ?? []).find((entry) => entry.id === row.missionId)
    return Boolean(mission && mission.status === 'completed' && !mission.acceptance)
  }
  if (kind === 'merge-outcome-unknown') return (scheduler.holds ?? []).some((hold) => hold.missionId === row.missionId && hold.kind === kind && `hold:${row.missionId}:${hold.kind}:${hold.at}` === row.key)
  if (['worker-died', 'worker-interrupted', 'worker-settled-unfinished', 'worker-crash-no-record', 'spawn-failed'].includes(kind) || kind === 'active-unowned') {
    // Stays until the mission is resumed/spawned/edited to a different state.
    const mission = (draft.missions ?? []).find((entry) => entry.id === row.missionId)
    if (!mission) return false
    if (kind === 'active-unowned') return mission.status === 'active'
    return ['paused', 'blocked'].includes(mission.status)
  }
  if (kind === 'mission-blocked') return blocked.some((entry) => entry.missionId === row.missionId && entry.reason === 'blockers')
  if (kind === 'review-findings') {
    const mission = (draft.missions ?? []).find((entry) => entry.id === row.missionId)
    if (!mission || mission.status !== 'completed') return false
    const latest = latestReview(reviewsForBranch(draft.reviews ?? [], mission.worktree?.branch ?? null) ?? [])
    return Boolean(latest && !(latest.status === 'clean' && latest.mergeVerdict !== 'hold'))
  }
  if (kind === 'merge-gate-blocked') return blocked.some((entry) => entry.missionId === row.missionId && String(entry.reason).startsWith('gate:'))
  if (kind === 'review-pending') return scheduler.pending.some((entry) => entry.kind === 'spawn-reviewer' && entry.missionId === row.missionId)
  return false
}

