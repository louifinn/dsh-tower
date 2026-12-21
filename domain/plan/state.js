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
    }
    if (plan.digest !== undefined && typeof plan.digest !== 'string') return `tower state plan.digest is not a string${where}`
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
    for (const key of ['blocked', 'running', 'queue', 'attempts', 'pending', 'needsHuman']) {
      if (scheduler[key] !== undefined && !Array.isArray(scheduler[key])) return `tower state scheduler.${key} is not an array${where}`
    }
    if (Array.isArray(scheduler.running)) {
      for (const run of scheduler.running) {
        if (!isPlainObject(run) || typeof run.missionId !== 'string' || typeof run.role !== 'string') {
          return `tower state scheduler.running has an invalid entry${where}`
        }
      }
    }
    if (Array.isArray(scheduler.queue)) {
      if (scheduler.queue.length > SCHEDULER_QUEUE_LIMIT) return `tower state scheduler.queue exceeds ${SCHEDULER_QUEUE_LIMIT} entries${where}`
      for (const entry of scheduler.queue) {
        if (!isPlainObject(entry) || typeof entry.missionId !== 'string') return `tower state scheduler.queue has an invalid entry${where}`
      }
    }
    if (Array.isArray(scheduler.attempts) && scheduler.attempts.length > SCHEDULER_ATTEMPTS_LIMIT) {
      return `tower state scheduler.attempts exceeds ${SCHEDULER_ATTEMPTS_LIMIT} entries${where}`
    }
    if (Array.isArray(scheduler.needsHuman) && scheduler.needsHuman.length > SCHEDULER_NEEDS_HUMAN_LIMIT) {
      return `tower state scheduler.needsHuman exceeds ${SCHEDULER_NEEDS_HUMAN_LIMIT} entries${where}`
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

/**
 * Plan/scheduler read view from persisted state. Bounded: at most `limit`
 * graph nodes and their incident edges, with totals and `truncated` reported.
 * @param {Record<string, any>} state
 * @param {{ config?: any, offset?: number, limit?: number, includeGraph?: boolean }} [options]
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
  return {
    plan: {
      revision: plan.revision,
      digest: plan.digest,
      initialized: plan.exists === true,
      workflow: isPlainObject(scheduler.workflow) ? scheduler.workflow : defaultSchedulerState().workflow,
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
    blocked: (scheduler.blocked ?? []).slice(0, limit * 2),
    running: (scheduler.running ?? []).slice(0, limit * 2),
    queue: (scheduler.queue ?? []).slice(0, SCHEDULER_QUEUE_LIMIT),
    needsHuman: (scheduler.needsHuman ?? []).slice(0, SCHEDULER_NEEDS_HUMAN_LIMIT),
    attempts: byMission,
    planReview: plan.review ?? null,
    reviews: plan.reviews.slice(-10),
  }
}
