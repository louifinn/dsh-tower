// Authoritative scheduler-owned plan attempt ledger (#445, ADR 0031/0033).
//
// One optional additive `plan.attemptLog[]` array (with monotonic
// `plan.attemptSeq`) on existing schema v5 is the authority for durable
// plan-node execution attempts. Every scheduler claim commits the attempt with
// scheduler ownership, its frozen plan revision, canonical per-node input
// snapshot and SHA-256 digest in the same state transaction as the claim and
// strictly before any Host/runtime side effect. Operational projections
// (`state.attempts`, `state.turns`, `scheduler.attempts/running`) link to the
// authoritative attempt id but never replace it.
//
// This module is pure domain: no clock, lock, I/O or Host dependency. Later
// ownership tickets extend the record (owner/history/fence/terminal) without
// rewriting existing frozen fields.
// @ts-check
import {
  PLAN_SNAPSHOT_NODE_KEYS,
  canonicalPlanDigest,
  canonicalPlanInputNode,
  canonicalPlanJson,
  canonicalizePlanValue,
  planSnapshotNodeError,
} from './revisions.js'
import { isWorkerRole, isReviewerRole, isTowerRole } from '../roles.js'

export const PLAN_ATTEMPT_LEDGER_FIELD = 'attemptLog'
export const PLAN_ATTEMPT_SEQ_FIELD = 'attemptSeq'
export const PLAN_ATTEMPT_VALUE_MAX = 400
export const PLAN_ATTEMPT_CODE_MAX = 120
export const PLAN_ATTEMPT_ID_MAX = 260
export const PLAN_ATTEMPT_TOKEN_MAX = 200
export const PLAN_ATTEMPT_METADATA_DEFAULT_LIMIT = 20
export const PLAN_ATTEMPT_METADATA_MAX_LIMIT = 100
export const PLAN_ATTEMPT_ROLES = Object.freeze(['worker', 'reviewer'])
export const PLAN_ATTEMPT_OWNERS = Object.freeze(['scheduler', 'manual'])
export const PLAN_ATTEMPT_STATES = Object.freeze(['active', 'terminal'])
export const PLAN_ATTEMPT_OUTCOMES = Object.freeze(['unknown', 'completed', 'failed', 'interrupted', 'cancelled'])
export const PLAN_ATTEMPT_TERMINAL_OUTCOMES = Object.freeze(['completed', 'failed', 'interrupted', 'cancelled'])
export const PLAN_ATTEMPT_DISPATCH_OUTCOMES = Object.freeze(['unknown', 'accepted', 'failed'])
export const PLAN_ATTEMPT_RUNTIME_REF_KEYS = Object.freeze([
  'operationalAttemptId', 'rosterName', 'agentId', 'sessionId', 'turnId', 'requestToken',
])
export const PLAN_ATTEMPT_OWNERSHIP_ACTIONS = Object.freeze(['acquire', 'transfer'])
export const PLAN_ATTEMPT_SNAPSHOT_KEYS = Object.freeze(['planRevision', 'role', 'review', ...PLAN_SNAPSHOT_NODE_KEYS].sort())
const SHA256_HEX = /^[0-9a-f]{64}$/
const RUNTIME_REF_UNKNOWN = 'unknown'
const ATTEMPT_KEYS = new Set([
  'attemptId', 'seq', 'actionId', 'missionId', 'role', 'missionKind', 'owner', 'source',
  'ownershipHistory', 'state', 'planRevision', 'inputDigest', 'inputSnapshot', 'requestedAt',
  'startedAt', 'terminalOutcome', 'terminalAt', 'terminalDetail', 'terminalCode',
  'runtimeRefs', 'dispatchOutcome',
])
const OWNERSHIP_ACTION_KEYS = new Set(['action', 'owner', 'previousOwner', 'actor', 'role', 'at', 'ref', 'reason'])
const RUNTIME_REF_KEY_SET = new Set(PLAN_ATTEMPT_RUNTIME_REF_KEYS)
const REVIEW_KEYS = new Set(['policy', 'exemptionReason', 'subject'])
const REVIEW_SUBJECT_KEYS = new Set(['attemptId', 'planRevision', 'inputDigest'])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/** @param {unknown} value @param {number} max @returns {string | null} */
function boundedString(value, max) {
  return isNonEmptyString(value) && value.length <= max ? value : null
}

/** @param {unknown} value @param {number} max @returns {string} */
function clipText(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/** @param {Record<string, any>} value @param {Set<string>} allowed @returns {string | null} */
function unexpectedKey(value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.has(key)) return key
  return null
}

/**
 * Read-only authoritative attempt ledger array from a plan record (absent means
 * a legacy state with no durable attempt history yet).
 * @param {any} plan
 * @returns {Array<Record<string, any>>}
 */
export function planAttemptLog(plan) {
  return isPlainObject(plan) && Array.isArray(plan.attemptLog) ? plan.attemptLog : []
}

/** @param {any} plan @param {unknown} attemptId @returns {Record<string, any> | null} */
export function planAttemptById(plan, attemptId) {
  if (!isNonEmptyString(attemptId)) return null
  return planAttemptLog(plan).find((attempt) => attempt && attempt.attemptId === attemptId) ?? null
}

/**
 * Latest durable attempt for one node (optionally by role). Append order equals
 * monotonic sequence order, so the last matching row is the latest.
 * @param {any} plan @param {string} missionId @param {{ role?: string }} [options]
 * @returns {Record<string, any> | null}
 */
export function latestPlanAttempt(plan, missionId, options = {}) {
  if (!isNonEmptyString(missionId)) return null
  const log = planAttemptLog(plan)
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const attempt = log[index]
    if (!attempt || attempt.missionId !== missionId) continue
    if (options.role !== undefined && attempt.role !== options.role) continue
    return attempt
  }
  return null
}

/**
 * Latest worker-role attempt for a node. Survey nodes are executed by the
 * worker role with `missionKind: "survey"`, so they are included here.
 * @param {any} plan @param {string} missionId
 * @returns {Record<string, any> | null}
 */
export function latestWorkerPlanAttempt(plan, missionId) {
  return latestPlanAttempt(plan, missionId, { role: 'worker' })
}

/**
 * Find the durable attempt minted for one scheduler launch (pending action id).
 * Claim retries/replays reuse this identity instead of minting another id.
 * @param {any} plan
 * @param {{ actionId?: string, missionId?: string, role?: string }} input
 * @returns {Record<string, any> | null}
 */
export function planAttemptForAction(plan, input = {}) {
  const actionId = boundedString(input.actionId, PLAN_ATTEMPT_TOKEN_MAX)
  if (!actionId) return null
  const log = planAttemptLog(plan)
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const attempt = log[index]
    if (!attempt || attempt.actionId !== actionId) continue
    if (input.missionId !== undefined && attempt.missionId !== input.missionId) continue
    if (input.role !== undefined && attempt.role !== input.role) continue
    return attempt
  }
  return null
}

/**
 * Find the durable attempt an acting caller is bound to on one node (by Host
 * agent id first, then roster name). Active attempts win over terminal history.
 * @param {any} plan @param {string} missionId @param {any} actor @param {{ role?: string }} [options]
 * @returns {Record<string, any> | null}
 */
export function findPlanAttemptForActor(plan, missionId, actor, options = {}) {
  if (!isNonEmptyString(missionId) || !isPlainObject(actor)) return null
  const agentId = typeof actor.agentId === 'string' && actor.agentId.length > 0 ? actor.agentId : ''
  const name = typeof actor.name === 'string' && actor.name.length > 0 && actor.name !== RUNTIME_REF_UNKNOWN ? actor.name : ''
  if (!agentId && !name) return null
  const log = planAttemptLog(plan)
  /** @type {Record<string, any> | null} */
  let matched = null
  for (const attempt of log) {
    if (!attempt || attempt.missionId !== missionId) continue
    if (options.role !== undefined && attempt.role !== options.role) continue
    const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
    const byAgent = Boolean(agentId && refs.agentId === agentId)
    const byName = Boolean(name && refs.rosterName === name)
    if (!byAgent && !byName) continue
    if (!matched || attempt.state === 'active' || (matched.state !== 'active' && attempt.seq > matched.seq)) matched = attempt
  }
  return matched
}

/**
 * Resolve the durable plan attempt explicitly bound to one roster row for an
 * interrupt/terminal write. Never falls back to mission/role: a row's stamped
 * `planAttemptId` is authoritative when present (even if stale/terminal), and
 * only an un-stamped row may match an active attempt by its runtimeRefs agent
 * identity. Returns null when no safe binding exists.
 * @param {any} plan
 * @param {any} row
 * @returns {Record<string, any> | null}
 */
export function planAttemptBoundToRosterRow(plan, row) {
  if (!isPlainObject(row) || !isNonEmptyString(row.missionId)) return null
  if (isNonEmptyString(row.planAttemptId)) {
    const bound = planAttemptById(plan, row.planAttemptId)
    if (!bound || bound.missionId !== row.missionId) return null
    if (isNonEmptyString(row.role) && bound.role !== row.role) return null
    return bound
  }
  const agentId = isNonEmptyString(row.agentId) ? row.agentId : ''
  if (!agentId) return null
  const log = planAttemptLog(plan)
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const attempt = log[index]
    if (!attempt || attempt.missionId !== row.missionId || attempt.state !== 'active') continue
    if (isNonEmptyString(row.role) && attempt.role !== row.role) continue
    const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
    if (refs.agentId === agentId) return attempt
  }
  return null
}

/**
 * Canonical plan-bearing execution input for one node at one revision. It
 * extends #444's canonical plan node with the frozen planRevision, execution
 * role and the review policy/object governing the execution. Mutable task
 * progress (`tasks[].status`) is not plan-bearing input: tasks freeze as text
 * only, matching planDigest, so ordinary task_start/done/drop never mutates a
 * digest or invalidates the attempt's own evidence. Reviewer attempts also
 * freeze the subject worker-attempt tuple they examine: a reviewer snapshot
 * cannot be built without a durable scheduler worker attempt, so no reviewer
 * attempt is ever minted with an "unknown" subject. Nodes with no worker
 * attempt (legacy/manual-completed) keep the legacy unbound review path and
 * mint no reviewer attempt. The snapshot is plan content/metadata only: never
 * raw prompts, transcripts, tool output, credentials or runtime observations.
 * @param {Record<string, any>} state
 * @param {string} missionId
 * @param {{ role: 'worker'|'reviewer', planRevision?: number }} options
 * @returns {Record<string, any>}
 */
export function canonicalPlanAttemptSnapshot(state, missionId, options) {
  const role = options?.role
  if (!PLAN_ATTEMPT_ROLES.includes(String(role))) throw new TypeError(`plan attempt role must be one of ${PLAN_ATTEMPT_ROLES.join('|')}`)
  const plan = isPlainObject(state?.plan) ? state.plan : {}
  const planRevision = Number.isInteger(options?.planRevision) ? options.planRevision : Number.isInteger(plan.revision) ? plan.revision : 0
  if (planRevision < 1) throw new TypeError('plan attempt snapshot requires a positive plan revision')
  const mission = (Array.isArray(state?.missions) ? state.missions : []).find((entry) => entry && entry.id === missionId)
  if (!mission) throw new TypeError(`plan attempt snapshot references unknown mission ${String(missionId)}`)
  const prior = (Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []).find((node) => node && node.id === missionId)
  const node = canonicalPlanInputNode(mission, { priority: prior?.priority })
  /** @type {Record<string, any>} */
  const review = { policy: node.reviewPolicy, exemptionReason: node.reviewExemptionReason }
  if (isReviewerRole(role)) {
    const subject = latestWorkerPlanAttempt(plan, missionId)
    if (!subject) {
      throw new TypeError(`plan attempt snapshot for reviewer on mission ${String(missionId)} requires a durable scheduler worker attempt to examine`)
    }
    review.subject = { attemptId: subject.attemptId, planRevision: subject.planRevision, inputDigest: subject.inputDigest }
  }
  return /** @type {Record<string, any>} */ (canonicalizePlanValue({ ...node, planRevision, role, review }))
}

/** @param {Record<string, any>} snapshot @returns {string} */
export function planAttemptSnapshotDigest(snapshot) {
  return canonicalPlanDigest(snapshot)
}

/**
 * Ensure the optional attempt ledger fields exist on a new plan draft. Legacy
 * documents omit these fields and remain valid without migration.
 * @param {Record<string, any>} plan
 */
export function ensurePlanAttemptLedger(plan) {
  if (!isPlainObject(plan)) return
  if (!Array.isArray(plan.attemptLog)) plan.attemptLog = []
  if (!Number.isInteger(plan.attemptSeq) || plan.attemptSeq < 0) plan.attemptSeq = plan.attemptLog.length
}

/**
 * Link an active scheduler attempt with the operational attempt, roster/agent,
 * session or turn projection that actually runs it. Frozen input fields,
 * ownership and state are never changed here.
 * @param {Record<string, any>} state
 * @param {{ planAttemptId?: string, actionId?: string, missionId?: string, role?: string, operationalAttemptId?: string, rosterName?: string, agentId?: string, sessionId?: string, turnId?: string, dispatchOutcome?: string }} input
 * @returns {Record<string, any> | null}
 */
export function linkPlanAttemptRuntimeInState(state, input = {}) {
  const plan = state?.plan
  if (!isPlainObject(plan)) return null
  const attempt = isNonEmptyString(input.planAttemptId)
    ? planAttemptById(plan, input.planAttemptId)
    : planAttemptForAction(plan, { actionId: input.actionId, missionId: input.missionId, role: input.role })
  if (!attempt) return null
  // Accepted terminal/fenced records are immutable (later tickets may append
  // quarantine only); late runtime observations never rewrite them.
  if (attempt.state !== 'active') return attempt
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : (attempt.runtimeRefs = {})
  for (const key of ['operationalAttemptId', 'rosterName', 'agentId', 'sessionId', 'turnId']) {
    const value = boundedString(input[key], PLAN_ATTEMPT_TOKEN_MAX)
    if (value) refs[key] = value
  }
  if (!isNonEmptyString(refs.requestToken)) refs.requestToken = RUNTIME_REF_UNKNOWN
  if (attempt.state === 'active' && ['accepted', 'failed'].includes(String(input.dispatchOutcome))) {
    attempt.dispatchOutcome = input.dispatchOutcome
  } else if (attempt.state === 'active' && attempt.dispatchOutcome === 'unknown' && (
    isNonEmptyString(input.operationalAttemptId) || isNonEmptyString(input.rosterName) || isNonEmptyString(input.agentId)
  )) {
    attempt.dispatchOutcome = 'accepted'
  }
  return attempt
}

/**
 * Transition one active attempt to its single terminal record. The first
 * accepted settlement wins; repeats and later reports return the existing
 * record unchanged. Frozen revision/digest/snapshot, owner and runtime refs are
 * retained verbatim.
 * @param {Record<string, any>} state
 * @param {{ attemptId?: string, actionId?: string, missionId?: string, role?: string, outcome: string, at: number, detail?: string, code?: string, dispatchOutcome?: string, latest?: boolean }} input
 * @returns {{ attempt: Record<string, any> | null, changed: boolean }}
 */
export function settlePlanAttemptInState(state, input) {
  const plan = state?.plan
  if (!isPlainObject(plan)) return { attempt: null, changed: false }
  /** @type {Record<string, any> | null} */
  let attempt = null
  if (isNonEmptyString(input.attemptId)) attempt = planAttemptById(plan, input.attemptId)
  else if (isNonEmptyString(input.actionId)) attempt = planAttemptForAction(plan, { actionId: input.actionId, missionId: input.missionId, role: input.role })
  else if (input.latest === true) attempt = latestPlanAttempt(plan, input.missionId ?? '', input.role !== undefined ? { role: input.role } : {})
  if (!attempt) {
    // A plan-node operation may settle the only active attempt for the node by
    // mission/role when the operational link has not been stamped yet.
    if (isNonEmptyString(input.missionId)) {
      const log = planAttemptLog(plan)
      for (let index = log.length - 1; index >= 0; index -= 1) {
        const candidate = log[index]
        if (!candidate || candidate.missionId !== input.missionId || candidate.state !== 'active') continue
        if (input.role !== undefined && candidate.role !== input.role) continue
        attempt = candidate
        break
      }
    }
  }
  if (!attempt) return { attempt: null, changed: false }
  if (attempt.state === 'terminal') return { attempt, changed: false }
  if (!PLAN_ATTEMPT_TERMINAL_OUTCOMES.includes(String(input.outcome))) {
    throw new TypeError(`plan attempt terminal outcome must be one of ${PLAN_ATTEMPT_TERMINAL_OUTCOMES.join('|')}`)
  }
  if (!Number.isFinite(input.at) || input.at < 0) throw new TypeError('plan attempt terminal time must be a finite non-negative number')
  attempt.state = 'terminal'
  attempt.terminalOutcome = input.outcome
  attempt.terminalAt = input.at
  if (isNonEmptyString(input.detail)) attempt.terminalDetail = clipText(input.detail, PLAN_ATTEMPT_VALUE_MAX)
  if (isNonEmptyString(input.code)) attempt.terminalCode = clipText(input.code, PLAN_ATTEMPT_CODE_MAX)
  if (input.dispatchOutcome === 'failed') attempt.dispatchOutcome = 'failed'
  return { attempt, changed: true }
}

/**
 * Settle the current active worker attempt of a plan node on accepted mission
 * completion. Returns the settled attempt or null when the worker was a legacy
 * manual/unregistered execution with no durable scheduler attempt.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} mission
 * @param {{ agentId?: string, at: number, outcome?: string, detail?: string }} input
 * @returns {{ attempt: Record<string, any> | null, changed: boolean }}
 */
export function settlePlanAttemptForCompletionInState(state, mission, input) {
  const plan = state?.plan
  if (!isPlainObject(plan) || planAttemptLog(plan).length === 0) return { attempt: null, changed: false }
  const log = planAttemptLog(plan)
  const agentId = isNonEmptyString(input.agentId) ? input.agentId : ''
  /** @type {Record<string, any> | null} */
  let chosen = null
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const candidate = log[index]
    if (!candidate || candidate.missionId !== mission.id || !isWorkerRole(candidate.role) || candidate.state !== 'active') continue
    const refs = isPlainObject(candidate.runtimeRefs) ? candidate.runtimeRefs : {}
    if (agentId && isNonEmptyString(refs.agentId) && refs.agentId !== RUNTIME_REF_UNKNOWN && refs.agentId !== agentId) continue
    chosen = candidate
    break
  }
  if (!chosen) return { attempt: null, changed: false }
  return settlePlanAttemptInState(state, {
    attemptId: chosen.attemptId,
    outcome: input.outcome ?? 'completed',
    at: input.at,
    detail: input.detail ?? `mission ${mission.id} completion accepted (${String(mission.kind ?? 'build')})`,
  })
}

/**
 * Whether a recorded review verdict exists for one reviewer attempt. Used to
 * classify an operational `report` settlement as a completed review attempt.
 * @param {Record<string, any>} state @param {string} planAttemptId
 */
function reviewerVerdictForAttempt(state, planAttemptId) {
  const ledger = Array.isArray(state?.plan?.evidenceLog) ? state.plan.evidenceLog : []
  if (ledger.some((entry) => entry && entry.kind === 'review-verdict' && entry.reviewerAttemptId === planAttemptId)) return true
  return (Array.isArray(state?.reviews) ? state.reviews : []).some((row) => row && row.reviewerAttemptId === planAttemptId && row.attemptId !== undefined)
}

/**
 * Settle the durable scheduler attempt linked to one operational attempt when
 * the operational ledger ends it (report, death, interruption, cancellation).
 * Called inside the existing operational transaction; idempotent.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} operationalAttempt
 * @param {{ cause?: string, detail?: string, code?: string }} input
 * @param {number} now
 * @returns {{ attempt: Record<string, any> | null, changed: boolean }}
 */
export function settlePlanAttemptFromOperationalInState(state, operationalAttempt, input, now) {
  const plan = state?.plan
  if (!isPlainObject(plan) || planAttemptLog(plan).length === 0) return { attempt: null, changed: false }
  const log = planAttemptLog(plan)
  /** @type {Record<string, any> | null} */
  let attempt = isNonEmptyString(operationalAttempt?.planAttemptId) ? planAttemptById(plan, operationalAttempt.planAttemptId) : null
  if (!attempt && isNonEmptyString(operationalAttempt?.attemptId)) {
    attempt = log.find((entry) => entry && entry.runtimeRefs?.operationalAttemptId === operationalAttempt.attemptId) ?? null
  }
  if (!attempt && isNonEmptyString(operationalAttempt?.requestId)) {
    attempt = planAttemptForAction(plan, { actionId: operationalAttempt.requestId, missionId: operationalAttempt.missionId })
  }
  if (!attempt || attempt.state !== 'active') return { attempt: attempt ?? null, changed: false }
  const cause = String(input?.cause ?? '')
  const role = attempt.role
  const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === operationalAttempt.missionId)
  /** @type {string} */
  let outcome
  let detail = isNonEmptyString(input?.detail) ? input.detail : ''
  if (cause === 'report') {
    if (isWorkerRole(role) && mission && ['completed', 'merged', 'abandoned'].includes(String(mission.status))) {
      outcome = 'completed'
      if (!detail) detail = `worker attempt ${attempt.attemptId} reported after mission ${mission.id} completed`
    } else if (isReviewerRole(role) && reviewerVerdictForAttempt(state, attempt.attemptId)) {
      outcome = 'completed'
      if (!detail) detail = `reviewer attempt ${attempt.attemptId} reported after recording a verdict`
    } else {
      outcome = 'failed'
      if (!detail) detail = `operational attempt reported without ${isReviewerRole(role) ? 'a review verdict' : 'mission completion'}`
    }
  } else if (cause === 'interrupted') {
    outcome = 'interrupted'
    if (!detail) detail = 'operational attempt was interrupted'
  } else if (cause === 'cancelled') {
    outcome = 'cancelled'
    if (!detail) detail = 'operational attempt was cancelled'
  } else {
    outcome = 'failed'
    if (!detail) detail = `operational attempt ended (${cause || 'unknown'})`
  }
  return settlePlanAttemptInState(state, {
    attemptId: attempt.attemptId,
    outcome,
    at: now,
    detail,
    ...(isNonEmptyString(input?.code) ? { code: input.code } : {}),
    ...(outcome === 'failed' && attempt.dispatchOutcome === 'unknown' && !isNonEmptyString(operationalAttempt?.agentId) ? { dispatchOutcome: 'failed' } : {}),
  })
}

/**
 * Compare the plan-bearing node content frozen on an attempt with the node's
 * current canonical plan content. Mutable task progress is excluded from both
 * sides (tasks compare by text/content only, matching the frozen snapshot and
 * planDigest). An edit to an unrelated node leaves this true; changing this
 * node's plan-bearing input makes old attempt evidence non-applicable to the
 * expanded/changed node. Priority comes from scheduler plan metadata.
 * @param {Record<string, any>} state
 * @param {Record<string, any> | null | undefined} attempt
 * @returns {boolean}
 */
export function attemptMatchesCurrentPlanNode(state, attempt) {
  if (!isPlainObject(attempt) || !isPlainObject(attempt.inputSnapshot)) return false
  const mission = (Array.isArray(state?.missions) ? state.missions : []).find((entry) => entry && entry.id === attempt.missionId)
  if (!mission) return false
  const plan = isPlainObject(state?.plan) ? state.plan : {}
  const prior = (Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []).find((node) => node && node.id === attempt.missionId)
  const current = canonicalPlanInputNode(mission, { priority: prior?.priority })
  /** @type {Record<string, any>} */
  const frozen = {}
  for (const key of PLAN_SNAPSHOT_NODE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(attempt.inputSnapshot, key)) frozen[key] = attempt.inputSnapshot[key]
  }
  return canonicalPlanJson(frozen) === canonicalPlanJson(current)
}

/** @param {Record<string, any>} attempt @returns {string | null} */
function frozenSnapshotError(attempt) {
  const snapshot = attempt.inputSnapshot
  if (!isPlainObject(snapshot)) return 'is not an object'
  const extra = unexpectedKey(snapshot, new Set(PLAN_ATTEMPT_SNAPSHOT_KEYS))
  if (extra !== null) return `has unexpected field ${extra}`
  if (!Number.isInteger(snapshot.planRevision) || snapshot.planRevision < 1) return 'planRevision is not a positive integer'
  if (!PLAN_ATTEMPT_ROLES.includes(snapshot.role)) return 'role is invalid'
  for (const key of ['reviewPolicy', 'reviewExemptionReason']) {
    if (typeof snapshot[key] !== 'string') return `${key} is not a string`
  }
  if (snapshot.reviewPolicy.length === 0) return 'reviewPolicy is empty'
  /** @type {Record<string, any>} */
  const nodeCandidate = { ...snapshot }
  delete nodeCandidate.planRevision
  delete nodeCandidate.role
  delete nodeCandidate.review
  const nodeProblem = planSnapshotNodeError(nodeCandidate, 'inputSnapshot', { taskStatus: false })
  if (nodeProblem) return nodeProblem
  if (!isPlainObject(snapshot.review)) return 'review is not an object'
  const extraReview = unexpectedKey(snapshot.review, REVIEW_KEYS)
  if (extraReview !== null) return `review has unexpected field ${extraReview}`
  if (snapshot.review.policy !== snapshot.reviewPolicy) return 'review.policy does not match reviewPolicy'
  if (snapshot.review.exemptionReason !== snapshot.reviewExemptionReason) return 'review.exemptionReason does not match reviewExemptionReason'
  if (isReviewerRole(snapshot.role)) {
    const subject = snapshot.review.subject
    if (!isPlainObject(subject)) return 'review.subject is missing for a reviewer attempt'
    const extraSubject = unexpectedKey(subject, REVIEW_SUBJECT_KEYS)
    if (extraSubject !== null) return `review.subject has unexpected field ${extraSubject}`
    if (!isNonEmptyString(subject.attemptId)) return 'review.subject.attemptId is invalid'
    if (!(subject.planRevision === RUNTIME_REF_UNKNOWN || (Number.isInteger(subject.planRevision) && subject.planRevision >= 1))) return 'review.subject.planRevision is invalid'
    if (!(subject.inputDigest === RUNTIME_REF_UNKNOWN || (typeof subject.inputDigest === 'string' && SHA256_HEX.test(subject.inputDigest)))) return 'review.subject.inputDigest is invalid'
  } else if (snapshot.review.subject !== undefined) {
    return 'review.subject is only valid on reviewer attempts'
  }
  return null
}

/** @param {any} attempt @param {string} label @returns {string | null} */
function attemptRecordError(attempt, label) {
  if (!isPlainObject(attempt)) return `${label} is not an object`
  const extra = unexpectedKey(attempt, ATTEMPT_KEYS)
  if (extra !== null) return `${label} has unexpected field ${extra}`
  if (boundedString(attempt.attemptId, PLAN_ATTEMPT_ID_MAX) === null) return `${label}.attemptId is invalid`
  if (!Number.isInteger(attempt.seq) || attempt.seq < 1) return `${label}.seq is not a positive integer`
  if (boundedString(attempt.actionId, PLAN_ATTEMPT_TOKEN_MAX) === null) return `${label}.actionId is invalid`
  if (boundedString(attempt.missionId, 128) === null) return `${label}.missionId is invalid`
  if (!PLAN_ATTEMPT_ROLES.includes(attempt.role)) return `${label}.role is invalid`
  if (boundedString(attempt.missionKind, 80) === null) return `${label}.missionKind is invalid`
  if (!PLAN_ATTEMPT_OWNERS.includes(attempt.owner)) return `${label}.owner must be scheduler or manual`
  if (!PLAN_ATTEMPT_OWNERS.includes(attempt.source)) return `${label}.source must be scheduler or manual`
  if (!Array.isArray(attempt.ownershipHistory) || attempt.ownershipHistory.length === 0) return `${label}.ownershipHistory is not a non-empty array`
  /** @type {string | null} */
  let previousOwner = null
  for (let index = 0; index < attempt.ownershipHistory.length; index += 1) {
    const action = attempt.ownershipHistory[index]
    const where = `${label}.ownershipHistory[${index}]`
    if (!isPlainObject(action)) return `${where} is not an object`
    const extraAction = unexpectedKey(action, OWNERSHIP_ACTION_KEYS)
    if (extraAction !== null) return `${where} has unexpected field ${extraAction}`
    if (!PLAN_ATTEMPT_OWNERSHIP_ACTIONS.includes(action.action)) return `${where}.action is invalid`
    if (!PLAN_ATTEMPT_OWNERS.includes(action.owner)) return `${where}.owner is invalid`
    if (index === 0) {
      if (action.action !== 'acquire') return `${where}.action is invalid`
      if (action.owner !== attempt.source) return `${where}.owner does not match the attempt source`
      if (action.previousOwner !== undefined) return `${where}.previousOwner is only valid on a transfer`
    } else {
      if (action.action !== 'transfer') return `${where}.action is invalid`
      if (action.previousOwner !== previousOwner) return `${where}.previousOwner does not match the previous owner`
      if (action.owner === previousOwner) return `${where}.owner must change on transfer`
      if (boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is required for a transfer`
    }
    if (action.owner === 'scheduler') {
      if (action.actor !== 'scheduler' || action.role !== 'scheduler') return `${where} must record scheduler acquire`
    } else {
      if (boundedString(action.actor, PLAN_ATTEMPT_ID_MAX) === null || action.actor === 'scheduler') return `${where}.actor is invalid`
      if (typeof action.role !== 'string' || !isTowerRole(action.role)) return `${where}.role must be an authorised tower operator role`
    }
    if (typeof action.at !== 'number' || !Number.isFinite(action.at) || action.at < 0) return `${where}.at is invalid`
    if (action.ref !== undefined && boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is invalid`
    if (action.reason !== undefined && (typeof action.reason !== 'string' || action.reason.length === 0 || action.reason.length > PLAN_ATTEMPT_VALUE_MAX)) return `${where}.reason is invalid`
    previousOwner = action.owner
  }
  if (previousOwner !== attempt.owner) return `${label}.owner does not match the last ownership action`
  if (!PLAN_ATTEMPT_STATES.includes(attempt.state)) return `${label}.state is invalid`
  if (!Number.isInteger(attempt.planRevision) || attempt.planRevision < 1) return `${label}.planRevision is invalid`
  if (typeof attempt.inputDigest !== 'string' || !SHA256_HEX.test(attempt.inputDigest)) return `${label}.inputDigest is not a SHA-256 hex digest`
  const snapshotProblem = frozenSnapshotError(attempt)
  if (snapshotProblem) return `${label}.inputSnapshot ${snapshotProblem}`
  if (attempt.inputSnapshot.planRevision !== attempt.planRevision) return `${label}.inputSnapshot.planRevision does not match the attempt`
  if (attempt.inputSnapshot.role !== attempt.role) return `${label}.inputSnapshot.role does not match the attempt`
  if (attempt.inputSnapshot.id !== attempt.missionId) return `${label}.inputSnapshot.id does not match missionId`
  if (attempt.inputSnapshot.kind !== attempt.missionKind) return `${label}.inputSnapshot.kind does not match missionKind`
  if (planAttemptSnapshotDigest(attempt.inputSnapshot) !== attempt.inputDigest) return `${label}.inputDigest does not match its frozen inputSnapshot`
  for (const key of ['requestedAt', 'startedAt']) {
    if (typeof attempt[key] !== 'number' || !Number.isFinite(attempt[key]) || attempt[key] < 0) return `${label}.${key} is invalid`
  }
  if (!PLAN_ATTEMPT_OUTCOMES.includes(attempt.terminalOutcome)) return `${label}.terminalOutcome is invalid`
  if (attempt.state === 'active') {
    if (attempt.terminalOutcome !== 'unknown' || attempt.terminalAt !== RUNTIME_REF_UNKNOWN) return `${label} active attempt must keep unknown terminal facts`
    if (attempt.terminalDetail !== undefined || attempt.terminalCode !== undefined) return `${label} active attempt carries terminal detail`
  } else {
    if (!PLAN_ATTEMPT_TERMINAL_OUTCOMES.includes(attempt.terminalOutcome)) return `${label} terminal attempt has unknown outcome`
    if (typeof attempt.terminalAt !== 'number' || !Number.isFinite(attempt.terminalAt) || attempt.terminalAt < 0) return `${label}.terminalAt is invalid`
  }
  if (attempt.terminalDetail !== undefined && (typeof attempt.terminalDetail !== 'string' || attempt.terminalDetail.length === 0 || attempt.terminalDetail.length > PLAN_ATTEMPT_VALUE_MAX)) return `${label}.terminalDetail is not bounded`
  if (attempt.terminalCode !== undefined && (typeof attempt.terminalCode !== 'string' || attempt.terminalCode.length === 0 || attempt.terminalCode.length > PLAN_ATTEMPT_CODE_MAX)) return `${label}.terminalCode is not bounded`
  if (!isPlainObject(attempt.runtimeRefs)) return `${label}.runtimeRefs is not an object`
  const extraRef = unexpectedKey(attempt.runtimeRefs, RUNTIME_REF_KEY_SET)
  if (extraRef !== null) return `${label}.runtimeRefs has unexpected field ${extraRef}`
  for (const key of PLAN_ATTEMPT_RUNTIME_REF_KEYS) {
    if (boundedString(attempt.runtimeRefs[key], PLAN_ATTEMPT_TOKEN_MAX) === null) return `${label}.runtimeRefs.${key} is missing or invalid (use explicit "unknown")`
  }
  if (!PLAN_ATTEMPT_DISPATCH_OUTCOMES.includes(attempt.dispatchOutcome)) return `${label}.dispatchOutcome is invalid`
  return null
}

/**
 * Deep structural/digest validation for the optional attempt ledger. Attempts
 * are append-only and never trimmed; the monotonic `attemptSeq` must equal the
 * retained sequence tail so a decrement/reuse is rejected on every load/write.
 * @param {Record<string, any>} plan
 * @param {string} [where]
 * @returns {string | null}
 */
export function planAttemptLogError(plan, where = '') {
  if (!isPlainObject(plan)) return null
  const log = plan.attemptLog
  const seq = plan.attemptSeq
  if (log === undefined) {
    if (seq !== undefined) return `tower state plan.attemptSeq requires a plan.attemptLog array${where}`
    return null
  }
  if (!Array.isArray(log)) return `tower state plan.attemptLog is not an array${where}`
  if (!Number.isInteger(seq) || seq < 0) return `tower state plan.attemptSeq is not a non-negative integer${where}`
  if (seq !== log.length) return `tower state plan.attemptSeq is ${seq} but ${log.length} immutable attempt(s) are retained; ids/counters never decrement or get reused${where}`
  const ids = new Set()
  for (let index = 0; index < log.length; index += 1) {
    const attempt = log[index]
    const label = `tower state plan.attemptLog[${index}]`
    const problem = attemptRecordError(attempt, label)
    if (problem) return `${problem}${where}`
    if (attempt.seq !== index + 1) return `${label}.seq must be the monotonic append sequence ${index + 1}${where}`
    if (ids.has(attempt.attemptId)) return `${label} repeats attemptId ${attempt.attemptId}${where}`
    ids.add(attempt.attemptId)
  }
  return null
}

/**
 * Operator/own-attempt visibility check for role-projected reads. Full
 * role-separated audit views land in #454; this keeps the worker/reviewer rule
 * (own attempt only) without exposing other actors' attempts.
 * @param {Record<string, any>} attempt
 * @param {{ role?: string, name?: string, agentId?: string | null, missionId?: string | null } | null | undefined} actor
 * @returns {boolean}
 */
export function planAttemptVisibleToActor(attempt, actor) {
  if (!isPlainObject(attempt) || !isPlainObject(actor)) return false
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  const agentId = typeof actor.agentId === 'string' && actor.agentId.length > 0 ? actor.agentId : ''
  if (agentId && refs.agentId === agentId) return true
  if (typeof actor.name === 'string' && actor.name.length > 0 && actor.name !== RUNTIME_REF_UNKNOWN && refs.rosterName === actor.name) {
    if (actor.missionId && actor.missionId !== attempt.missionId) return false
    if (actor.role && actor.role !== attempt.role && !isTowerRole(actor.role)) return false
    return true
  }
  return false
}

/**
 * Bounded metadata projection of one attempt record (never the snapshot body).
 * @param {Record<string, any>} attempt
 * @returns {Record<string, any>}
 */
export function projectPlanAttemptMetadata(attempt) {
  // Compact list metadata keeps `planDag` bounded; full runtime refs and
  // ownership history stay available through `mission.planDag({attemptId})`.
  return {
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    role: attempt.role,
    missionKind: attempt.missionKind,
    owner: attempt.owner,
    state: attempt.state,
    planRevision: attempt.planRevision,
    inputDigest: attempt.inputDigest,
    terminalOutcome: attempt.terminalOutcome,
    terminalAt: attempt.terminalAt,
    ...(attempt.terminalDetail !== undefined ? { terminalDetail: attempt.terminalDetail } : {}),
  }
}

/**
 * Bounded authoritative attempt metadata page, role-filtered for non-operators.
 * Total/truncated/nextOffset describe the visible retained set; paging never
 * trims the ledger.
 * @param {any} plan
 * @param {{ offset?: number, limit?: number, operator?: boolean, actor?: any }} [options]
 */
export function planAttemptPage(plan, options = {}) {
  const operator = options.operator !== false
  const log = planAttemptLog(plan)
  const visible = operator ? log : log.filter((attempt) => planAttemptVisibleToActor(attempt, options.actor))
  const total = visible.length
  const rawOffset = Number(options.offset)
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  const rawLimit = Number(options.limit)
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(PLAN_ATTEMPT_METADATA_MAX_LIMIT, rawLimit) : PLAN_ATTEMPT_METADATA_DEFAULT_LIMIT
  const entries = visible.slice(offset, offset + limit).map((attempt) => projectPlanAttemptMetadata(attempt))
  const nextOffset = offset + entries.length < total ? offset + entries.length : null
  return {
    total,
    offset,
    limit,
    entries,
    truncated: offset + entries.length < total,
    nextOffset,
    attemptSeq: Number.isInteger(plan?.attemptSeq) ? plan.attemptSeq : 0,
    scope: operator ? 'operator' : 'own-attempts',
  }
}

/**
 * Retrieve one retained attempt with its frozen input snapshot for replay or
 * comparison. Non-operators see only their own attempt; anything else reports
 * unavailable without leaking identity.
 * @param {any} plan
 * @param {unknown} attemptId
 * @param {{ operator?: boolean, actor?: any }} [options]
 */
export function replayPlanAttempt(plan, attemptId, options = {}) {
  const attempt = planAttemptById(plan, attemptId)
  const operator = options.operator !== false
  if (!attempt || (!operator && !planAttemptVisibleToActor(attempt, options.actor))) {
    return { available: false, attemptId: typeof attemptId === 'string' ? attemptId : 'unknown', reason: 'not-retained-or-not-visible' }
  }
  // ADR 0033 §7: workers/reviewers see only their own attempt identity, frozen
  // input/digest and necessary state. Operator/manual ownership narratives
  // (actor, role, call ref, bounded reason) stay operator-only; scheduler
  // system identity may remain, but its call ref is redacted too.
  const ownershipHistory = operator
    ? structuredClone(attempt.ownershipHistory)
    : attempt.ownershipHistory.map((entry) => entry.owner === 'scheduler'
      ? { action: entry.action, owner: entry.owner, actor: 'scheduler', role: 'scheduler', at: entry.at }
      : { action: entry.action, owner: entry.owner, actor: 'redacted', role: 'redacted', at: entry.at })
  return {
    available: true,
    attemptId: attempt.attemptId,
    seq: attempt.seq,
    actionId: attempt.actionId,
    missionId: attempt.missionId,
    role: attempt.role,
    missionKind: attempt.missionKind,
    owner: attempt.owner,
    source: attempt.source,
    state: attempt.state,
    planRevision: attempt.planRevision,
    inputDigest: attempt.inputDigest,
    inputSnapshot: structuredClone(attempt.inputSnapshot),
    requestedAt: attempt.requestedAt,
    startedAt: attempt.startedAt,
    terminalOutcome: attempt.terminalOutcome,
    terminalAt: attempt.terminalAt,
    ...(attempt.terminalDetail !== undefined ? { terminalDetail: attempt.terminalDetail } : {}),
    ...(attempt.terminalCode !== undefined ? { terminalCode: attempt.terminalCode } : {}),
    dispatchOutcome: attempt.dispatchOutcome,
    runtimeRefs: structuredClone(attempt.runtimeRefs),
    ownershipHistory,
  }
}
