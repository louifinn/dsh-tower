// Shared, durable plan-revision state (#263 x #267 x #358, ADR 0018 / 0021).
//
// The plan is the versioned graph of missions plus its scheduler projection.
// `state.json` stays the single source of truth: every plan creation, hot edit
// and scheduler tick validates and persists through the additive optional root
// keys `plan` and `scheduler` on schema v5. Legacy documents omit both keys and
// remain valid: they read as revision 0 with an idle scheduler, and the next
// plan creation or edit initializes the record without a schema migration.
//
// Pure domain: no clock, lock, filesystem or Host dependency. Mutation helpers
// receive `now` from the caller; callers own persistence and activity.
// @ts-check
import { isWorkerRole, isReviewerRole } from '../roles.js'
import {
  planRevisionLogError,
  planRevisionPage,
  replayPlanRevision,
} from './revisions.js'
import {
  latestWorkerPlanAttempt,
  planAttemptLog,
  planAttemptLogError,
  planAttemptPage,
  planAttemptVisibleToActor,
  planStopGates,
  replayPlanAttempt,
} from './attempts.js'
import {
  boundGateState,
  planEvidenceLogError,
  planEvidencePage,
} from './evidence.js'
import { derivePlanRecovery } from './recovery.js'
import { derivePlanLegacyProvenance, planLegacyResolutionsError } from './legacy.js'
import { planCycleStateError } from './cycle.js'
import { planOwnershipAudit, requiredOperatorActionForNode } from './audit.js'

export const PLAN_SCHEMA_VERSION = 1
export const PLAN_MAX_NODES = 200
export const PLAN_MAX_EDGES = 1000
export const PLAN_REVIEW_HISTORY_LIMIT = 50
export const PLAN_MAX_ROUNDS_HARD = 10
export const PLAN_STRING_MAX = 4000
export const PLAN_SUGGESTIONS_MAX = 20
export const PLAN_FINDINGS_MAX = 20

export const SCHEDULER_ATTEMPTS_LIMIT = 200
export const SCHEDULER_NEEDS_HUMAN_LIMIT = 50
export const SCHEDULER_QUEUE_LIMIT = 64
export const SCHEDULER_ACTIONS_PER_TICK = 8
export const SCHEDULER_STARVATION_TICKS = 3
export const SCHEDULER_HISTORY_LIMIT = 20
export const SCHEDULER_PRIORITY_MAX = 9
export const SCHEDULER_ATTENTION_HISTORY_LIMIT = 100
/** At most one durable scheduling hold per plan node (reviewer holds plus merge holds). */
export const SCHEDULER_HOLDS_LIMIT = PLAN_MAX_NODES
/** Running projections never exceed one row per plan node. */
export const SCHEDULER_RUNNING_LIMIT = PLAN_MAX_NODES
/** Pending intents are bounded by plan nodes (merge intents) plus the hard worker budget. */
export const SCHEDULER_PENDING_LIMIT = PLAN_MAX_NODES + 64
export const MAX_LIVE_WORKERS_HARD = 64
export const PLAN_REVIEW_HUMAN_REQUEST_STATUSES = Object.freeze(['open', 'opening', 'answered', 'parked', 'abandoned'])
export const PLAN_REVIEW_DIALOG_STATES = Object.freeze(['opening', 'opened', 'answered', 'unavailable', 'abandoned'])

export const PLAN_REVIEW_STATUSES = Object.freeze([
  'off', 'pending', 'running', 'passed', 'needs-human', 'rejected', 'exhausted', 'stale',
])
export const PLAN_REVIEW_VERDICTS = Object.freeze(['pass', 'needs-human'])
export const PLAN_HUMAN_DECISIONS = Object.freeze(['pass', 'revise', 'reject'])
export const SCHEDULER_WORKFLOW_STATUSES = Object.freeze(['idle', 'active', 'paused', 'completed'])
export const SCHEDULER_PENDING_KINDS = Object.freeze(['spawn-worker', 'spawn-reviewer', 'merge'])
export const SCHEDULER_ATTEMPT_STATES = Object.freeze(['pending', 'started', 'settled', 'failed', 'cancelled', 'died'])

/** @param {unknown} value @returns {value is Record<string, any>} */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @param {number} max @returns {string} */
export function boundPlanText(value, max = PLAN_STRING_MAX) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Deterministic, dependency-free digest (FNV-1a 32-bit x2) of the plan-bearing
 * mission fields. Used to bind a plan-review pass to plan content, so a legacy
 * mission.update that changes tasks/scope also invalidates the pass.
 * @param {any[]} missions
 * @returns {string}
 */
export function planDigest(missions) {
  const rows = (Array.isArray(missions) ? missions : [])
    .map((mission) => ({
      id: mission?.id,
      title: mission?.title,
      kind: mission?.kind,
      scope: mission?.scope ?? [],
      tasks: Array.isArray(mission?.tasks) ? mission.tasks.map((task) => (typeof task === 'string' ? task : task?.text)) : [],
      deps: mission?.deps ?? [],
      context: mission?.context ?? '',
      references: mission?.references ?? [],
      reviewPolicy: mission?.reviewPolicy ?? '',
      reviewExemptionReason: mission?.reviewExemptionReason ?? '',
      artifacts: mission?.artifacts ?? [],
      deferred: mission?.deferred === true,
    }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const text = JSON.stringify(rows)
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0
    h2 = Math.imul(h2 + code, 0x85ebca6b) >>> 0
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

/** @returns {{ revision: number, graph: { nodes: any[], edges: any[] }, editSeq: number, reviewSeq: number, reviews: any[], review: any, digest: string }} */
export function emptyPlanState() {
  return { revision: 0, graph: { nodes: [], edges: [] }, editSeq: 0, reviewSeq: 0, reviews: [], review: null, digest: '' }
}

/**
 * Derive the persisted `{nodes, edges}` graph from the mission list, keeping
 * scheduler-owned node annotations (priority, paused, addedBy) for existing ids.
 * @param {any[]} missions
 * @param {{ nodes?: any[] }} [previousGraph]
 * @returns {{ nodes: any[], edges: any[] }}
 */
export function deriveGraph(missions, previousGraph = { nodes: [] }) {
  const previous = new Map()
  for (const node of Array.isArray(previousGraph?.nodes) ? previousGraph.nodes : []) {
    if (node && typeof node.id === 'string') previous.set(node.id, node)
  }
  /** @type {any[]} */
  const nodes = []
  /** @type {any[]} */
  const edges = []
  for (const mission of Array.isArray(missions) ? missions : []) {
    if (!mission || typeof mission.id !== 'string') continue
    const prior = previous.get(mission.id)
    const deps = Array.isArray(mission.deps) ? [...new Set(mission.deps.filter((dep) => typeof dep === 'string'))] : []
    nodes.push({
      id: mission.id,
      title: typeof mission.title === 'string' ? mission.title : '',
      kind: typeof mission.kind === 'string' ? mission.kind : 'build',
      status: typeof mission.status === 'string' ? mission.status : 'planned',
      deps,
      priority: Number.isInteger(prior?.priority) ? Math.max(0, Math.min(SCHEDULER_PRIORITY_MAX, prior.priority)) : 0,
      deferred: mission.deferred === true,
      paused: prior?.paused === true || mission.status === 'paused',
      addedBy: prior?.addedBy === 'edit' ? 'edit' : 'plan',
    })
    for (const dep of deps) edges.push({ from: dep, to: mission.id })
  }
  return { nodes, edges }
}

/**
 * Ensure the plan record exists on a state draft (mutates the draft; callers
 * hold the state lock and own the persist). Existing legacy missions become
 * revision 0 so an upgrade never fabricates a reviewed/advanced revision.
 * @param {Record<string, any>} state
 * @param {number} [now]
 */
export function ensurePlanState(state, now = 0) {
  if (!isPlainObject(state.plan)) {
    state.plan = { ...emptyPlanState(), ...(Number.isFinite(now) ? { updatedAt: now } : {}) }
  }
  const plan = /** @type {Record<string, any>} */ (state.plan)
  if (!Number.isInteger(plan.revision) || plan.revision < 0) plan.revision = 0
  if (!Number.isInteger(plan.editSeq) || plan.editSeq < 0) plan.editSeq = 0
  if (!Number.isInteger(plan.reviewSeq) || plan.reviewSeq < 0) plan.reviewSeq = 0
  if (!Array.isArray(plan.reviews)) plan.reviews = []
  if (!isPlainObject(plan.graph)) plan.graph = { nodes: [], edges: [] }
  if (!Array.isArray(plan.graph.nodes)) plan.graph.nodes = []
  if (!Array.isArray(plan.graph.edges)) plan.graph.edges = []
  if (plan.review === undefined) plan.review = null
  if (typeof plan.digest !== 'string') plan.digest = ''
  return plan
}

/**
 * Default scheduler projection for a state draft.
 * @param {number} [now]
 */
export function defaultSchedulerState(now = 0) {
  return {
    workflow: { status: 'idle', startedAt: null, pausedAt: null, pauseReason: null, campaignRevision: null },
    ready: [],
    blocked: [],
    running: [],
    queue: [],
    attempts: [],
    pending: [],
    needsHuman: [],
    attentionKeys: [],
    lastDecision: null,
    tickSeq: 0,
    ...(Number.isFinite(now) ? { updatedAt: now } : {}),
  }
}

/**
 * Ensure the scheduler projection exists on a state draft. A legacy state
 * (no plan record before this call) starts `idle` so an upgrade never spawns
 * pre-existing manual missions until a new plan revision is written.
 * @param {Record<string, any>} state
 * @param {number} [now]
 */
export function ensureSchedulerState(state, now = 0) {
  if (!isPlainObject(state.scheduler)) state.scheduler = defaultSchedulerState(now)
  const scheduler = /** @type {Record<string, any>} */ (state.scheduler)
  const defaults = defaultSchedulerState(now)
  for (const key of ['ready', 'blocked', 'running', 'queue', 'attempts', 'pending', 'needsHuman', 'attentionKeys']) {
    if (!Array.isArray(scheduler[key])) scheduler[key] = /** @type {any} */ (defaults)[key]
  }
  if (!isPlainObject(scheduler.workflow) || !SCHEDULER_WORKFLOW_STATUSES.includes(scheduler.workflow.status)) {
    scheduler.workflow = defaults.workflow
  }
  if (scheduler.lastDecision === undefined) scheduler.lastDecision = null
  if (!Number.isInteger(scheduler.tickSeq) || scheduler.tickSeq < 0) scheduler.tickSeq = 0
  return scheduler
}

/**
 * Recompute the persisted graph and plan digest from the live missions, keeping
 * node annotations. Mutates the draft; returns the plan record.
 * @param {Record<string, any>} state
 * @param {number} [now]
 */
export function syncPlanState(state, now = 0) {
  const plan = ensurePlanState(state, now)
  plan.graph = deriveGraph(state.missions ?? [], plan.graph)
  plan.digest = planDigest(state.missions ?? [])
  if (Number.isFinite(now)) plan.updatedAt = now
  return plan
}

/**
 * Read-only projection of the plan record without mutating the state.
 * @param {Record<string, any>} state
 */
export function viewPlanState(state) {
  if (isPlainObject(state?.plan)) {
    const plan = /** @type {Record<string, any>} */ (state.plan)
    return {
      exists: true,
      revision: Number.isInteger(plan.revision) ? plan.revision : 0,
      graph: deriveGraph(state.missions ?? [], plan.graph),
      reviews: Array.isArray(plan.reviews) ? plan.reviews : [],
      review: plan.review ?? null,
      digest: planDigest(state.missions ?? []),
    }
  }
  return {
    exists: false,
    revision: 0,
    graph: deriveGraph(state.missions ?? []),
    reviews: [],
    review: null,
    digest: planDigest(state.missions ?? []),
  }
}

/**
 * Structural validation for the optional additive `plan` / `scheduler` state
 * slices. Called by state/schema.js before the permissive TypeBox check.
 * @param {Record<string, any>} state
 * @param {string} where
 * @returns {string | null}
 */
export function planStateError(state, where = '') {
  const plan = state?.plan
  if (plan !== undefined) {
    if (!isPlainObject(plan)) return `tower state plan is not an object${where}`
    if (!Number.isInteger(plan.revision) || plan.revision < 0) return `tower state plan.revision is not a non-negative integer${where}`
    for (const key of ['editSeq', 'reviewSeq']) {
      if (plan[key] !== undefined && (!Number.isInteger(plan[key]) || plan[key] < 0)) {
        return `tower state plan.${key} is not a non-negative integer${where}`
      }
    }
    if (!isPlainObject(plan.graph) || !Array.isArray(plan.graph.nodes) || !Array.isArray(plan.graph.edges)) {
      return `tower state plan.graph must carry nodes and edges arrays${where}`
    }
    if (plan.graph.nodes.length > PLAN_MAX_NODES) return `tower state plan.graph exceeds ${PLAN_MAX_NODES} nodes${where}`
    if (plan.graph.edges.length > PLAN_MAX_EDGES) return `tower state plan.graph exceeds ${PLAN_MAX_EDGES} edges${where}`
    for (const node of plan.graph.nodes) {
      if (!isPlainObject(node) || typeof node.id !== 'string' || typeof node.title !== 'string' || typeof node.kind !== 'string') {
        return `tower state plan.graph has an invalid node${where}`
      }
      if (!Array.isArray(node.deps)) return `tower state plan node ${node.id} has no deps array${where}`
    }
    for (const edge of plan.graph.edges) {
      if (!isPlainObject(edge) || typeof edge.from !== 'string' || typeof edge.to !== 'string') {
        return `tower state plan.graph has an invalid edge${where}`
      }
    }
    if (plan.reviews !== undefined) {
      if (!Array.isArray(plan.reviews)) return `tower state plan.reviews is not an array${where}`
      if (plan.reviews.length > PLAN_REVIEW_HISTORY_LIMIT + 1) return `tower state plan.reviews exceeds ${PLAN_REVIEW_HISTORY_LIMIT} records${where}`
      for (const review of plan.reviews) {
        if (!isPlainObject(review) || typeof review.id !== 'string' || typeof review.reviewer !== 'string') {
          return `tower state plan.reviews has an invalid record${where}`
        }
        if (!Number.isInteger(review.revision) || !Number.isInteger(review.round) || review.round < 1) {
          return `tower state plan review ${review.id} has an invalid revision/round${where}`
        }
        if (!PLAN_REVIEW_VERDICTS.includes(review.verdict)) {
          return `tower state plan review ${review.id} has an unknown verdict${where}`
        }
        for (const key of ['findings', 'suggestions', 'risks', 'questions']) {
          if (review[key] !== undefined && !Array.isArray(review[key])) return `tower state plan review ${review.id} has an invalid ${key} list${where}`
        }
        if (review.human !== undefined) {
          if (!isPlainObject(review.human) || !PLAN_HUMAN_DECISIONS.includes(review.human.decision)) {
            return `tower state plan review ${review.id} has an invalid human decision${where}`
          }
        }
      }
    }
    if (plan.review !== undefined && plan.review !== null) {
      if (!isPlainObject(plan.review) || !PLAN_REVIEW_STATUSES.includes(plan.review.status)) {
        return `tower state plan.review has an unknown status${where}`
      }
      if (!Number.isInteger(plan.review.revision) || plan.review.revision < 0) {
        return `tower state plan.review.revision is not a non-negative integer${where}`
      }
      if (plan.review.round !== undefined && plan.review.round !== null && (!Number.isInteger(plan.review.round) || plan.review.round < 1)) {
        return `tower state plan.review.round is not a positive integer${where}`
      }
      for (const key of ['revision', 'round', 'startedAt', 'runnerStartedAt', 'pendingSince', 'decidedAt', 'updatedAt']) {
        if (plan.review[key] !== undefined && plan.review[key] !== null && (typeof plan.review[key] !== 'number' || !Number.isFinite(plan.review[key]) || plan.review[key] < 0)) {
          return `tower state plan.review.${key} is not a bounded non-negative number${where}`
        }
      }
      for (const key of ['reviewerPreset', 'reviewerModel', 'reviewId', 'passedBy', 'errorReason']) {
        if (plan.review[key] !== undefined && plan.review[key] !== null && (typeof plan.review[key] !== 'string' || plan.review[key].length > 300)) {
          return `tower state plan.review.${key} is not a bounded string${where}`
        }
      }
      if (plan.review.digest !== undefined && (typeof plan.review.digest !== 'string' || plan.review.digest.length > 64)) {
        return `tower state plan.review.digest is not a bounded string${where}`
      }
      if (plan.review.humanRequest !== undefined) {
        const request = plan.review.humanRequest
        if (!isPlainObject(request)) return `tower state plan.review.humanRequest is not an object${where}`
        if (typeof request.id !== 'string' || request.id.length === 0 || request.id.length > 160) return `tower state plan.review.humanRequest.id is not bounded${where}`
        if (typeof request.questionId !== 'string' || request.questionId.length === 0 || request.questionId.length > 160) return `tower state plan.review.humanRequest.questionId is not bounded${where}`
        if (request.status !== undefined && !PLAN_REVIEW_HUMAN_REQUEST_STATUSES.includes(request.status)) return `tower state plan.review.humanRequest has an unknown status${where}`
        if (request.options !== undefined) {
          if (!Array.isArray(request.options) || request.options.length > 10 || request.options.some((option) => typeof option !== 'string' || option.length === 0 || option.length > 120)) {
            return `tower state plan.review.humanRequest.options is not a bounded string list${where}`
          }
        }
        if (request.revision !== undefined && (!Number.isInteger(request.revision) || request.revision < 0)) return `tower state plan.review.humanRequest.revision is invalid${where}`
        if (request.round !== undefined && (!Number.isInteger(request.round) || request.round < 1)) return `tower state plan.review.humanRequest.round is invalid${where}`
        for (const key of ['openedAt', 'answeredAt', 'parkedAt']) {
          if (request[key] !== undefined && request[key] !== null && (typeof request[key] !== 'number' || !Number.isFinite(request[key]) || request[key] < 0)) return `tower state plan.review.humanRequest.${key} is not bounded${where}`
        }
        for (const key of ['decision', 'authorizationRef', 'reason', 'error']) {
          if (request[key] !== undefined && request[key] !== null && (typeof request[key] !== 'string' || request[key].length > 500)) return `tower state plan.review.humanRequest.${key} is not bounded${where}`
        }
        if (request.lastAnswer !== undefined) {
          const answer = request.lastAnswer
          if (!isPlainObject(answer) || answer.decision !== 'revise' || (typeof answer.opinion !== 'string' || answer.opinion.length > 2000) || typeof answer.at !== 'number' || !Number.isFinite(answer.at) || answer.at < 0 || (answer.nextAction !== undefined && (typeof answer.nextAction !== 'string' || answer.nextAction.length > 400))) {
            return `tower state plan.review.humanRequest.lastAnswer is invalid${where}`
          }
        }
        if (request.autoOpen !== undefined) {
          const dialog = request.autoOpen
          if (!isPlainObject(dialog) || !PLAN_REVIEW_DIALOG_STATES.includes(dialog.state)) return `tower state plan.review.humanRequest.autoOpen has an invalid state${where}`
          for (const key of ['at', 'updatedAt', 'answeredAt']) {
            if (dialog[key] !== undefined && (typeof dialog[key] !== 'number' || !Number.isFinite(dialog[key]) || dialog[key] < 0)) return `tower state plan.review.humanRequest.autoOpen.${key} is not bounded${where}`
          }
          for (const key of ['ownerAgentId', 'reason', 'decision', 'failed', 'selectedLabel']) {
            if (dialog[key] !== undefined && dialog[key] !== null && (typeof dialog[key] !== 'string' || dialog[key].length > 500)) return `tower state plan.review.humanRequest.autoOpen.${key} is not bounded${where}`
          }
          for (const key of ['invalid', 'replacedStaleOwner']) {
            if (dialog[key] !== undefined && typeof dialog[key] !== 'boolean') return `tower state plan.review.humanRequest.autoOpen.${key} is not a boolean${where}`
          }
        }
      }
      if (plan.review.humanOpinion !== undefined && (typeof plan.review.humanOpinion !== 'string' || plan.review.humanOpinion.length > 2000)) return `tower state plan.review.humanOpinion is not bounded${where}`
    }
    if (plan.digest !== undefined && typeof plan.digest !== 'string') return `tower state plan.digest is not a string${where}`
    // #444: optional authoritative revision ledger. Absence is valid legacy
    // state; when present its immutable chain and snapshots must verify.
    const revisionError = planRevisionLogError(plan, where, { maxNodes: PLAN_MAX_NODES, maxEdges: PLAN_MAX_EDGES })
    if (revisionError) return revisionError
    // #445: optional authoritative scheduler attempt/evidence ledgers. Absence
    // is valid legacy state; retained records must verify their frozen input
    // digest, monotonic counters and attempt references on every load/write.
    const attemptError = planAttemptLogError(plan, where)
    if (attemptError) return attemptError
    const evidenceError = planEvidenceLogError(plan, where)
    if (evidenceError) return evidenceError
    // #452: optional additive explicit operator legacy-resolution attestations.
    const legacyResolutionError = planLegacyResolutionsError(plan, where)
    if (legacyResolutionError) return legacyResolutionError
    // #453: optional compact campaign-cycle archive pointer. A closed cycle
    // carries no hot authoritative payload; fail closed on malformed records.
    const cycleError = planCycleStateError(plan, where)
    if (cycleError) return cycleError
  }
  const scheduler = state?.scheduler
  if (scheduler !== undefined) {
    if (!isPlainObject(scheduler)) return `tower state scheduler is not an object${where}`
    if (!isPlainObject(scheduler.workflow) || !SCHEDULER_WORKFLOW_STATUSES.includes(scheduler.workflow.status)) {
      return `tower state scheduler.workflow has an unknown status${where}`
    }
    for (const key of ['ready', 'attentionKeys']) {
      if (scheduler[key] !== undefined && (!Array.isArray(scheduler[key]) || scheduler[key].some((item) => typeof item !== 'string'))) {
        return `tower state scheduler.${key} is not an array of strings${where}`
      }
    }
    for (const key of ['blocked', 'running', 'queue', 'attempts', 'pending', 'needsHuman', 'holds', 'decisions']) {
      if (scheduler[key] !== undefined && !Array.isArray(scheduler[key])) return `tower state scheduler.${key} is not an array${where}`
    }
    if (Array.isArray(scheduler.attentionKeys)) {
      if (scheduler.attentionKeys.length > SCHEDULER_ATTENTION_HISTORY_LIMIT) return `tower state scheduler.attentionKeys exceeds ${SCHEDULER_ATTENTION_HISTORY_LIMIT} entries${where}`
      if (scheduler.attentionKeys.some((key) => typeof key !== 'string' || key.length === 0 || key.length > 500)) return `tower state scheduler.attentionKeys contains an invalid key${where}`
    }
    if (Array.isArray(scheduler.decisions)) {
      if (scheduler.decisions.length > SCHEDULER_HISTORY_LIMIT) return `tower state scheduler.decisions exceeds ${SCHEDULER_HISTORY_LIMIT} entries${where}`
      for (const decision of scheduler.decisions) {
        if (!isPlainObject(decision)) return `tower state scheduler.decisions has an invalid entry${where}`
        if (!Number.isFinite(decision.at) || !Number.isInteger(decision.planRevision) || decision.planRevision < 0 || !Number.isInteger(decision.tickSeq) || decision.tickSeq < 0) {
          return `tower state scheduler.decisions has an invalid timestamp/revision/tickSeq${where}`
        }
        for (const key of ['actions', 'ready', 'blocked', 'running']) {
          if (!Array.isArray(decision[key])) return `tower state scheduler.decisions entry has no ${key} list${where}`
        }
        if (typeof decision.summary !== 'string' || decision.summary.length > 600) return `tower state scheduler.decisions entry has an invalid summary${where}`
        if (!Number.isInteger(decision.queueDepth) || decision.queueDepth < 0 || decision.queueDepth > SCHEDULER_QUEUE_LIMIT) return `tower state scheduler.decisions entry has an invalid queueDepth${where}`
      }
    }
    if (Array.isArray(scheduler.holds)) {
      if (scheduler.holds.length > SCHEDULER_HOLDS_LIMIT) return `tower state scheduler.holds exceeds ${SCHEDULER_HOLDS_LIMIT} entries${where}`
      for (const hold of scheduler.holds) {
        if (!isPlainObject(hold) || typeof hold.missionId !== 'string' || hold.missionId.length === 0 || hold.missionId.length > 128) {
          return `tower state scheduler.holds has an invalid missionId${where}`
        }
        if (typeof hold.kind !== 'string' || hold.kind.length === 0 || hold.kind.length > 80) return `tower state scheduler.holds has an invalid kind${where}`
        if (typeof hold.reason !== 'string' || hold.reason.length === 0 || hold.reason.length > 800) return `tower state scheduler.holds has an invalid reason${where}`
        if (typeof hold.at !== 'number' || !Number.isFinite(hold.at) || hold.at < 0) return `tower state scheduler.holds has an invalid timestamp${where}`
        if (hold.planRevision !== undefined && (!Number.isInteger(hold.planRevision) || hold.planRevision < 0)) return `tower state scheduler.holds has an invalid planRevision${where}`
        if (hold.digest !== undefined && (typeof hold.digest !== 'string' || hold.digest.length > 64)) return `tower state scheduler.holds has an invalid digest${where}`
      }
    }
    if (Array.isArray(scheduler.running)) {
      if (scheduler.running.length > SCHEDULER_RUNNING_LIMIT) return `tower state scheduler.running exceeds ${SCHEDULER_RUNNING_LIMIT} entries${where}`
      for (const run of scheduler.running) {
        if (!isPlainObject(run) || typeof run.missionId !== 'string' || run.missionId.length === 0 || run.missionId.length > 128 || (!isWorkerRole(run.role) && !isReviewerRole(run.role))) {
          return `tower state scheduler.running has an invalid entry${where}`
        }
        for (const key of ['actionId', 'attemptId', 'rosterName', 'agentId', 'stateAttemptId']) {
          if (run[key] !== undefined && run[key] !== null && (typeof run[key] !== 'string' || run[key].length > 256)) return `tower state scheduler.running has an invalid ${key}${where}`
        }
        if (run.phase !== undefined && !['pending', 'running', 'unverified'].includes(run.phase)) return `tower state scheduler.running has an invalid phase${where}`
        if (run.startedAt !== undefined && (typeof run.startedAt !== 'number' || !Number.isFinite(run.startedAt) || run.startedAt < 0)) return `tower state scheduler.running has an invalid startedAt${where}`
        if (run.planRevision !== undefined && (!Number.isInteger(run.planRevision) || run.planRevision < 0)) return `tower state scheduler.running has an invalid planRevision${where}`
        if (run.source !== undefined && run.source !== 'manual' && run.source !== 'scheduler') return `tower state scheduler.running has an invalid source${where}`
      }
    }
    if (Array.isArray(scheduler.pending)) {
      if (scheduler.pending.length > SCHEDULER_PENDING_LIMIT) return `tower state scheduler.pending exceeds ${SCHEDULER_PENDING_LIMIT} entries${where}`
      const actionIds = new Set()
      for (const pending of scheduler.pending) {
        if (!isPlainObject(pending)) return `tower state scheduler.pending has an invalid entry${where}`
        if (typeof pending.actionId !== 'string' || pending.actionId.length === 0 || pending.actionId.length > 200) return `tower state scheduler.pending has an invalid actionId${where}`
        if (actionIds.has(pending.actionId)) return `tower state scheduler.pending repeats actionId ${pending.actionId}${where}`
        actionIds.add(pending.actionId)
        if (!SCHEDULER_PENDING_KINDS.includes(pending.kind)) return `tower state scheduler.pending has an invalid kind${where}`
        if (typeof pending.missionId !== 'string' || pending.missionId.length === 0 || pending.missionId.length > 128) return `tower state scheduler.pending has an invalid missionId${where}`
        if (!Number.isInteger(pending.planRevision) || pending.planRevision < 0) return `tower state scheduler.pending has an invalid planRevision${where}`
        if (typeof pending.createdAt !== 'number' || !Number.isFinite(pending.createdAt) || pending.createdAt < 0) return `tower state scheduler.pending has an invalid createdAt${where}`
        if (pending.kind === 'spawn-worker' && pending.role !== undefined && !isWorkerRole(pending.role)) return `tower state scheduler.pending spawn-worker has an invalid role${where}`
        if (pending.kind === 'spawn-reviewer' && pending.role !== undefined && !isReviewerRole(pending.role)) return `tower state scheduler.pending spawn-reviewer has an invalid role${where}`
        if (pending.digest !== undefined && (typeof pending.digest !== 'string' || !/^[0-9a-f]{8,64}$/.test(pending.digest))) return `tower state scheduler.pending has an invalid digest${where}`
        if (pending.claimedAt !== undefined && (typeof pending.claimedAt !== 'number' || !Number.isFinite(pending.claimedAt) || pending.claimedAt < 0)) return `tower state scheduler.pending has an invalid claimedAt${where}`
        if (pending.deferredAt !== undefined && (typeof pending.deferredAt !== 'number' || !Number.isFinite(pending.deferredAt) || pending.deferredAt < 0)) return `tower state scheduler.pending has an invalid deferredAt${where}`
        if (pending.dispatched !== undefined && typeof pending.dispatched !== 'boolean') return `tower state scheduler.pending has an invalid dispatched flag${where}`
        for (const key of ['attemptStatus', 'state', 'reason']) {
          if (pending[key] !== undefined && (typeof pending[key] !== 'string' || pending[key].length > 200)) return `tower state scheduler.pending has an invalid ${key}${where}`
        }
      }
    }
    if (Array.isArray(scheduler.queue)) {
      if (scheduler.queue.length > SCHEDULER_QUEUE_LIMIT) return `tower state scheduler.queue exceeds ${SCHEDULER_QUEUE_LIMIT} entries${where}`
      for (const entry of scheduler.queue) {
        if (!isPlainObject(entry) || typeof entry.missionId !== 'string' || entry.missionId.length === 0 || entry.missionId.length > 128) return `tower state scheduler.queue has an invalid entry${where}`
        if (entry.priority !== undefined && (!Number.isInteger(entry.priority) || entry.priority < 0 || entry.priority > SCHEDULER_PRIORITY_MAX)) return `tower state scheduler.queue has an invalid priority${where}`
        if (entry.enqueuedAt !== undefined && (typeof entry.enqueuedAt !== 'number' || !Number.isFinite(entry.enqueuedAt) || entry.enqueuedAt < 0)) return `tower state scheduler.queue has an invalid enqueuedAt${where}`
        if (entry.waitedTicks !== undefined && (!Number.isInteger(entry.waitedTicks) || entry.waitedTicks < 0 || entry.waitedTicks > 1000)) return `tower state scheduler.queue has invalid waitedTicks${where}`
        if (entry.starved !== undefined && typeof entry.starved !== 'boolean') return `tower state scheduler.queue has an invalid starved flag${where}`
      }
    }
    if (Array.isArray(scheduler.attempts)) {
      if (scheduler.attempts.length > SCHEDULER_ATTEMPTS_LIMIT) return `tower state scheduler.attempts exceeds ${SCHEDULER_ATTEMPTS_LIMIT} entries${where}`
      for (const attempt of scheduler.attempts) {
        if (!isPlainObject(attempt) || typeof attempt.attemptId !== 'string' || attempt.attemptId.length === 0 || attempt.attemptId.length > 200 || !SCHEDULER_ATTEMPT_STATES.includes(attempt.state)) {
          return `tower state scheduler.attempts has an invalid entry${where}`
        }
        if (attempt.missionId !== undefined && (typeof attempt.missionId !== 'string' || attempt.missionId.length > 128)) return `tower state scheduler.attempts has an invalid missionId${where}`
        if (attempt.role !== undefined && !isWorkerRole(attempt.role) && !isReviewerRole(attempt.role)) return `tower state scheduler.attempts has an invalid role${where}`
      }
    }
    if (Array.isArray(scheduler.needsHuman)) {
      if (scheduler.needsHuman.length > SCHEDULER_NEEDS_HUMAN_LIMIT) return `tower state scheduler.needsHuman exceeds ${SCHEDULER_NEEDS_HUMAN_LIMIT} entries${where}`
      for (const row of scheduler.needsHuman) {
        if (!isPlainObject(row) || typeof row.key !== 'string' || row.key.length === 0 || row.key.length > 600 || typeof row.kind !== 'string' || row.kind.length === 0 || row.kind.length > 100) {
          return `tower state scheduler.needsHuman has an invalid entry${where}`
        }
        if (row.reason !== undefined && (typeof row.reason !== 'string' || row.reason.length > 1000)) return `tower state scheduler.needsHuman has an invalid reason${where}`
        if (row.at !== undefined && (typeof row.at !== 'number' || !Number.isFinite(row.at) || row.at < 0)) return `tower state scheduler.needsHuman has an invalid at${where}`
        if (row.resolved !== undefined && typeof row.resolved !== 'boolean') return `tower state scheduler.needsHuman has an invalid resolved flag${where}`
      }
    }
    if (scheduler.tickSeq !== undefined && (!Number.isInteger(scheduler.tickSeq) || scheduler.tickSeq < 0)) {
      return `tower state scheduler.tickSeq is not a non-negative integer${where}`
    }
    if (scheduler.lastDecision !== undefined && scheduler.lastDecision !== null && !isPlainObject(scheduler.lastDecision)) {
      return `tower state scheduler.lastDecision is not an object${where}`
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Bounded read projections (mission.planDag / mission.schedulerStatus).
// ---------------------------------------------------------------------------

const NON_OPERATOR_RELEASE_BLOCK_DETAIL = 'a Tower operator recorded an explicit no-retry release for this manual plan attempt; this durable choice bars automatic retry, replacement, claim, review, merge or completion, and the node stays parked for later planning or abandon'
const NON_OPERATOR_RELEASE_ATTENTION_REASON = 'a Tower operator recorded an explicit no-retry release for this manual plan attempt; no automatic retry or scheduling is admitted'

/**
 * Defense in depth for role-projected scheduler rows (#450 R489/F369-1): the
 * release gate/attention narrative is operator-actor-, callRef- and
 * reason-neutral for every non-operator reader, including rows persisted by an
 * older build or restored from before the neutral wording existed.
 * @param {Record<string, any>} entry
 */
function operatorSafeBlocked(entry) {
  if (!isPlainObject(entry) || (entry.reason !== 'released-without-retry' && entry.reason !== 'ownership-released')) return entry
  return { ...entry, detail: NON_OPERATOR_RELEASE_BLOCK_DETAIL }
}

/** @param {Record<string, any>} entry */
function operatorSafeAttention(entry) {
  if (!isPlainObject(entry) || entry.kind !== 'manual-claim-released') return entry
  return { ...entry, reason: NON_OPERATOR_RELEASE_ATTENTION_REASON }
}

/**
 * #454 role projection for plan auto-review state. Operators retain the full
 * persisted review record/projection; workers and reviewers see only minimal
 * execution state (revision/status/round/digest/timing flags), never human
 * opinions, previous findings/suggestions or reviewer identity/route data.
 * @param {any} review
 * @param {boolean} operator
 */
export function projectPlanReviewForReader(review, operator) {
  if (!isPlainObject(review)) return operator ? review ?? null : null
  if (operator) return review
  const keys = ['enabled', 'status', 'revision', 'round', 'pendingSince', 'startedAt', 'digest', 'stale', 'waitingForHuman']
  /** @type {Record<string, any>} */
  const out = {}
  for (const key of keys) if (review[key] !== undefined) out[key] = review[key]
  return out
}

/**
 * #454 non-operator hold projection: scheduling/ownership facts only, never a
 * free-form reason/detail that may carry another actor's narrative or raw
 * error text.
 * @param {Record<string, any>} row
 * @param {boolean} operator
 */
export function projectPlanSchedulerRow(row, operator) {
  if (operator || !isPlainObject(row)) return row
  const clone = { ...row }
  delete clone.reason
  delete clone.detail
  return clone
}

/**
 * Plan/scheduler read view from persisted state. Bounded: at most `limit`
 * graph nodes and their incident edges, with totals and `truncated` reported.
 * #444 adds bounded authoritative `planRevisions` metadata (never the whole
 * ledger) and, when `revision` is supplied, `planReplay` with the retained
 * canonical snapshot. `operator: false` projects revision metadata without
 * operator reasons, annotations or actor identities.
 * #445 adds bounded `planAttempts`/`planEvidence` metadata pages, optional
 * `planAttempt` replay by attemptId, and `gateBindings` per node showing which
 * frozen attempt tuple and bound gate evidence apply. Non-operators see only
 * their own attempt identity/frozen input/digest and evidence, never another
 * actor's attempts or narratives.
 * @param {Record<string, any>} state
 * @param {{ config?: any, offset?: number, limit?: number, includeGraph?: boolean, revision?: number, revisionOffset?: number, revisionLimit?: number, attemptOffset?: number, attemptLimit?: number, attemptId?: string, evidenceOffset?: number, evidenceLimit?: number, auditOffset?: number, auditLimit?: number, actionOffset?: number, actionLimit?: number, now?: number, operator?: boolean, actor?: any }} [options]
 */
export function planReadView(state, options = {}) {
  const plan = viewPlanState(state)
  const scheduler = isPlainObject(state?.scheduler) ? state.scheduler : defaultSchedulerState()
  const rawOffset = Number(options.offset)
  const rawLimit = Number(options.limit)
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 50
  const allNodes = plan.graph.nodes
  const page = options.includeGraph === false ? [] : allNodes.slice(offset, offset + limit)
  const ids = new Set(page.map((node) => node.id))
  const edges = options.includeGraph === false ? [] : plan.graph.edges.filter((edge) => ids.has(edge.to) || ids.has(edge.from)).slice(0, limit * 4)
  const attempts = Array.isArray(scheduler.attempts) ? scheduler.attempts : []
  /** @type {Record<string, { total: number, pending: number, started: number, settled: number, failed: number, cancelled: number, died: number, lastAttemptId: string | null }>} */
  const byMission = {}
  for (const attempt of attempts) {
    if (!attempt || typeof attempt.missionId !== 'string') continue
    if (!byMission[attempt.missionId]) {
      byMission[attempt.missionId] = { total: 0, pending: 0, started: 0, settled: 0, failed: 0, cancelled: 0, died: 0, lastAttemptId: null }
    }
    const entry = byMission[attempt.missionId]
    entry.total += 1
    if (Object.hasOwn(entry, attempt.state)) entry[attempt.state] += 1
    entry.lastAttemptId = typeof attempt.attemptId === 'string' ? attempt.attemptId : entry.lastAttemptId
  }
  const config = options.config ?? {}
  const requestedRevision = options.revision
  const requestedAttemptId = options.attemptId
  const operator = options.operator !== false
  const actor = options.actor ?? null
  const missions = Array.isArray(state?.missions) ? state.missions : []
  /** @type {Record<string, any>} */
  const gateBindings = {}
  for (const mission of missions) {
    if (!mission || typeof mission.id !== 'string') continue
    if (!operator) {
      // #445 privacy: non-operators see a node's bound gate tuple only while
      // their OWN worker attempt is the current one. Historical attempts stay
      // privately replayable to their owner, but must never leak a successor
      // attempt's identity/digest/binding through another node's projection.
      const current = latestWorkerPlanAttempt(state?.plan, mission.id)
      if (!current || !planAttemptVisibleToActor(current, actor)) continue
    }
    gateBindings[mission.id] = boundGateState(state, mission, mission.worktree?.branch ?? null, null, {
      reviewRequired: config.review?.mode === 'required',
      testsRequired: config.gates?.requireTests === true,
    })
  }
  const now = Number.isFinite(options.now) ? Number(options.now) : undefined
  const stopGates = planStopGates(state, { operator, actor })
  const recovery = derivePlanRecovery(state, { operator, actor })
  const legacyProvenance = derivePlanLegacyProvenance(state, { operator, actor })
  const auditRequested = options.auditOffset !== undefined || options.auditLimit !== undefined
  const ownershipAudit = auditRequested
    ? planOwnershipAudit(state, {
        operator,
        offset: options.auditOffset,
        limit: options.auditLimit,
        includeEntries: true,
        now,
        recoveryMap: recovery,
        stopGates,
        legacyView: legacyProvenance,
      })
    : undefined
  let planAttempt = null
  if (typeof requestedAttemptId === 'string' && requestedAttemptId.length > 0) {
    planAttempt = replayPlanAttempt(state?.plan, requestedAttemptId, {
      operator,
      actor,
      now,
      actionOffset: options.actionOffset,
      actionLimit: options.actionLimit,
      includeAudit: Number.isInteger(options.actionOffset) || Number.isInteger(options.actionLimit),
    })
    if (operator && planAttempt.available === true) {
      const replay = /** @type {Record<string, any>} */ (planAttempt)
      if (replay.audit) {
        replay.audit.requiredOperatorAction = requiredOperatorActionForNode(state, replay.missionId, {
          now,
          recoveryMap: recovery,
          stopGates,
          legacyView: legacyProvenance,
        })
      }
    }
  }
  const planReviewView = operator ? (plan.review ?? null) : projectPlanReviewForReader(plan.review, false)
  return {
    plan: {
      revision: plan.revision,
      digest: plan.digest,
      initialized: plan.exists === true,
      // Non-operators receive only minimal scheduling state; operator pause
      // narratives stay on the Tower role's durable/read audit surface.
      workflow: isPlainObject(scheduler.workflow)
        ? (operator ? scheduler.workflow : (() => {
            const wf = { ...scheduler.workflow }
            delete wf.pauseReason
            return wf
          })())
        : defaultSchedulerState().workflow,
      // #453: compact cycle pointer (closed archive reference or reopened
      // open cycle) is shown only once a cycle lifecycle record exists. Legacy
      // and first-open plans keep the exact pre-existing view/output budget.
      ...(isPlainObject(state?.plan?.cycle) ? { cycle: structuredClone(state.plan.cycle) } : {}),
    },
    scheduler: {
      enabled: config.scheduler?.enabled !== false,
      autoMerge: config.scheduler?.autoMerge === true,
      planAutoReview: config.plan?.autoReview?.enabled === true,
      tickSeq: Number.isInteger(scheduler.tickSeq) ? scheduler.tickSeq : 0,
      lastDecision: scheduler.lastDecision ?? null,
    },
    graph: {
      nodes: page,
      edges,
      totalNodes: allNodes.length,
      totalEdges: plan.graph.edges.length,
      offset,
      limit,
      truncated: allNodes.length > 0 && (options.includeGraph === false || offset + page.length < allNodes.length),
    },
    ready: (scheduler.ready ?? []).slice(0, limit * 2),
    blocked: (scheduler.blocked ?? []).slice(0, limit * 2).map((entry) => operator ? entry : operatorSafeBlocked(entry)),
    running: (scheduler.running ?? []).slice(0, limit * 2),
    queue: (scheduler.queue ?? []).slice(0, SCHEDULER_QUEUE_LIMIT),
    needsHuman: (scheduler.needsHuman ?? []).slice(0, SCHEDULER_NEEDS_HUMAN_LIMIT).map((entry) => operator ? entry : operatorSafeAttention(entry)),
    attempts: byMission,
    planReview: planReviewView,
    reviews: operator ? plan.reviews.slice(-10) : [],
    planRevisions: planRevisionPage(state?.plan, {
      offset: options.revisionOffset,
      limit: options.revisionLimit,
      operator,
    }),
    ...(typeof requestedRevision === 'number' && Number.isInteger(requestedRevision) && requestedRevision >= 1
      ? { planReplay: replayPlanRevision(state?.plan, requestedRevision, { operator }) }
      : {}),
    planAttempts: planAttemptPage(state?.plan, {
      offset: options.attemptOffset,
      limit: options.attemptLimit,
      operator,
      actor,
    }),
    ...(planAttempt ? { planAttempt } : {}),
    planEvidence: planEvidencePage(state?.plan, {
      offset: options.evidenceOffset,
      limit: options.evidenceLimit,
      operator,
      actor,
      // Evidence entries are opt-in to keep planDag's combined default output
      // inside the Host budget; total/evidenceSeq still expose retained history.
      includeEntries: options.evidenceOffset !== undefined || options.evidenceLimit !== undefined,
    }),
    gateBindings,
    stopGates,
    // #451: wall-clock-independent recovery derivation from durable attempt
    // ownership/fence/confirmation/terminal/choice records plus the last fresh
    // observation overlay. Never mutates state or depends on Date.now.
    recovery,
    // #452: read-time legacy/unknown-provenance labels plus durable explicit
    // legacy-resolution attestations. Pure: persisted rc.4 records are never
    // rewritten and no owner/attempt/timestamp/confirmed stop is fabricated.
    legacyProvenance,
    // #454: opt-in operator ownership chain (auditOffset/auditLimit) keeps the
    // default combined planDag output inside its existing Host budget; a
    // non-operator explicit audit request gets only the restricted marker.
    ...(ownershipAudit !== undefined ? { ownershipAudit } : {}),
  }
}
