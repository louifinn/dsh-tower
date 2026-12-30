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
import {
  PLAN_ATTEMPT_CODE_MAX,
  PLAN_ATTEMPT_DISPATCH_OUTCOMES,
  PLAN_ATTEMPT_ID_MAX,
  PLAN_ATTEMPT_OWNERS,
  PLAN_ATTEMPT_OWNERSHIP_ACTION_KINDS,
  PLAN_ATTEMPT_OWNERSHIP_CHOICES,
  PLAN_ATTEMPT_OUTCOMES,
  PLAN_ATTEMPT_ROLES,
  PLAN_ATTEMPT_RUNTIME_REF_KEYS,
  PLAN_ATTEMPT_SNAPSHOT_KEYS,
  PLAN_ATTEMPT_STATES,
  PLAN_ATTEMPT_TERMINAL_OUTCOMES,
  PLAN_ATTEMPT_TOKEN_MAX,
  PLAN_ATTEMPT_UNLAUNCHED_ACTION,
  PLAN_ATTEMPT_UNLAUNCHED_PROOFS,
  PLAN_ATTEMPT_VALUE_MAX,
} from './attempt-constants.js'
import { arbitratePlanAttemptTerminalInState, planAttemptAuthorityError } from './terminals.js'
import { planAttemptHasConfirmedStop } from './confirmed-stop.js'
import { recoveryRecordError } from './recovery.js'
import { isPlanOwnershipChoiceAction } from './attempt-choices.js'
import {
  planAttemptPage,
  planAttemptVisibleToActor,
  planStopGates,
  projectConfirmedStop,
  projectPlanAttemptMetadata,
  replayPlanAttempt,
} from './attempt-views.js'

export * from './attempt-constants.js'
export { planAttemptPage, planAttemptVisibleToActor, planStopGates, projectConfirmedStop, projectPlanAttemptMetadata, replayPlanAttempt }

const SHA256_HEX = /^[0-9a-f]{64}$/
const RUNTIME_REF_UNKNOWN = 'unknown'
const ATTEMPT_KEYS = new Set([
  'attemptId', 'seq', 'actionId', 'missionId', 'role', 'missionKind', 'owner', 'source',
  'ownershipHistory', 'state', 'planRevision', 'inputDigest', 'inputSnapshot', 'requestedAt',
  'startedAt', 'terminalOutcome', 'terminalAt', 'terminalDetail', 'terminalCode',
  'runtimeRefs', 'dispatchOutcome', 'fence', 'cancellation', 'confirmedStop', 'terminalReceipt', 'quarantine', 'recovery',
])
const OWNERSHIP_ACTION_KEYS = new Set([
  'action', 'owner', 'previousOwner', 'actor', 'role', 'at', 'ref', 'reason',
  'previousState', 'state', 'previousMissionStatus', 'missionStatus', 'proof',
  'operationalSettlement',
])
const OPERATIONAL_SETTLEMENT_KEYS = new Set(['attemptId', 'state', 'cause', 'code', 'endedAt'])
const MISSION_STATUS_VALUES = new Set(['planned', 'active', 'completed', 'blocked', 'paused', 'merged', 'abandoned'])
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
 * identity. `includeFenced` also recognizes a fenced runtime-identified
 * attempt for privacy callers after a stop has fenced that attempt. Returns
 * null when no safe binding exists.
 * @param {any} plan
 * @param {any} row
 * @param {{ includeFenced?: boolean }} [options]
 * @returns {Record<string, any> | null}
 */
export function planAttemptBoundToRosterRow(plan, row, options = {}) {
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
    const matchable = attempt && (attempt.state === 'active' || (options.includeFenced === true && attempt.state === 'fenced'))
    if (!matchable || attempt.missionId !== row.missionId) continue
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
 * @param {{ attemptId?: string, actionId?: string, missionId?: string, role?: string, outcome: string, at: number, detail?: string, code?: string, dispatchOutcome?: string, latest?: boolean, terminalActor?: string, terminalRole?: string, requestDigest?: string, rawRequestDigest?: string, evidenceRefs?: string[], ref?: string, quarantineKind?: string, quarantineDetail?: string, quarantinedAt?: number }} input
 * @returns {{ attempt: Record<string, any> | null, changed: boolean, mutated?: boolean, status: string, receipt?: Record<string, any> | null, record?: Record<string, any> | null }}
 */
export function settlePlanAttemptInState(state, input) {
  // #448: one authority for terminal writes, duplicates, conflicts, fence
  // quarantine and manual ownership return. Kept as the stable entry point for
  // scheduler/review/operational settlement paths.
  return arbitratePlanAttemptTerminalInState(state, input)
}

/**
 * Settle the current active worker attempt of a plan node on accepted mission
 * completion. Returns the settled attempt or null when the worker was a legacy
 * manual/unregistered execution with no durable scheduler attempt.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} mission
 * @param {{ attemptId?: string, agentId?: string, at: number, outcome?: string, detail?: string, terminalActor?: string, terminalRole?: string, requestDigest?: string, evidenceRefs?: string[], ref?: string }} input
 * @returns {{ attempt: Record<string, any> | null, changed: boolean, mutated?: boolean, status?: string, receipt?: Record<string, any> | null, record?: Record<string, any> | null }}
 */
export function settlePlanAttemptForCompletionInState(state, mission, input) {
  const plan = state?.plan
  if (!isPlainObject(plan) || planAttemptLog(plan).length === 0) return { attempt: null, changed: false, status: 'missing' }
  const log = planAttemptLog(plan)
  const agentId = isNonEmptyString(input.agentId) ? input.agentId : ''
  /** @type {Record<string, any> | null} */
  let chosen = isNonEmptyString(input.attemptId) ? planAttemptById(plan, input.attemptId) : null
  if (!chosen) {
    for (let index = log.length - 1; index >= 0; index -= 1) {
      const candidate = log[index]
      if (!candidate || candidate.missionId !== mission.id || !isWorkerRole(candidate.role) || candidate.state !== 'active') continue
      const refs = isPlainObject(candidate.runtimeRefs) ? candidate.runtimeRefs : {}
      if (agentId && isNonEmptyString(refs.agentId) && refs.agentId !== RUNTIME_REF_UNKNOWN && refs.agentId !== agentId) continue
      chosen = candidate
      break
    }
  }
  if (!chosen) return { attempt: null, changed: false, status: 'missing' }
  return settlePlanAttemptInState(state, {
    attemptId: chosen.attemptId,
    outcome: input.outcome ?? 'completed',
    at: input.at,
    detail: input.detail ?? `mission ${mission.id} completion accepted (${String(mission.kind ?? 'build')})`,
    terminalActor: input.terminalActor ?? (isNonEmptyString(input.agentId) ? 'worker' : 'system'),
    terminalRole: input.terminalRole ?? 'worker',
    ...(input.requestDigest !== undefined ? { requestDigest: input.requestDigest } : {}),
    ...(input.evidenceRefs !== undefined ? { evidenceRefs: input.evidenceRefs } : {}),
    ...(input.ref !== undefined ? { ref: input.ref } : {}),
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
 * @returns {{ attempt: Record<string, any> | null, changed: boolean, mutated?: boolean, status: string, receipt?: Record<string, any> | null, record?: Record<string, any> | null }}
 */
export function settlePlanAttemptFromOperationalInState(state, operationalAttempt, input, now) {
  const plan = state?.plan
  if (!isPlainObject(plan) || planAttemptLog(plan).length === 0) return { attempt: null, changed: false, status: 'missing' }
  const log = planAttemptLog(plan)
  /** @type {Record<string, any> | null} */
  let attempt = isNonEmptyString(operationalAttempt?.planAttemptId) ? planAttemptById(plan, operationalAttempt.planAttemptId) : null
  if (!attempt && isNonEmptyString(operationalAttempt?.attemptId)) {
    attempt = log.find((entry) => entry && entry.runtimeRefs?.operationalAttemptId === operationalAttempt.attemptId) ?? null
  }
  if (!attempt && isNonEmptyString(operationalAttempt?.requestId)) {
    attempt = planAttemptForAction(plan, { actionId: operationalAttempt.requestId, missionId: operationalAttempt.missionId })
  }
  if (!attempt) return { attempt: null, changed: false, status: 'missing' }
  // #448/#265 F73: a watchdog sweep merely marking a row `stale` is a weak
  // liveness observation, not an authoritative terminal outcome. The durable
  // plan attempt stays active (unknown liveness preserves its owner) so the
  // worker's own first-wins completion can still settle it.
  if (String(input?.cause ?? '') === 'crash' && String(input?.detail ?? '').includes('authoritative observation found roster row stale')) {
    return { attempt, changed: false, mutated: false, status: 'deferred-stale-observation' }
  }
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
    terminalActor: isNonEmptyString(operationalAttempt?.rosterName) ? operationalAttempt.rosterName : 'system',
    terminalRole: isReviewerRole(role) ? 'reviewer' : 'worker',
    ...(isNonEmptyString(operationalAttempt?.attemptId) ? { evidenceRefs: [`operational:${operationalAttempt.attemptId}`] } : {}),
    ...(isNonEmptyString(operationalAttempt?.attemptId) ? { ref: `operational:${operationalAttempt.attemptId}` } : {}),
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
  let released = false
  let choiceAction = null
  let unlaunchedCancelled = false
  /** @type {Record<string, any> | null} */
  let unlaunchedSettlement = null
  for (let index = 0; index < attempt.ownershipHistory.length; index += 1) {
    const action = attempt.ownershipHistory[index]
    const where = `${label}.ownershipHistory[${index}]`
    if (!isPlainObject(action)) return `${where} is not an object`
    const extraAction = unexpectedKey(action, OWNERSHIP_ACTION_KEYS)
    if (extraAction !== null) return `${where} has unexpected field ${extraAction}`
    const choice = isPlanOwnershipChoiceAction(action.action)
    const unlaunched = action.action === PLAN_ATTEMPT_UNLAUNCHED_ACTION
    if (!PLAN_ATTEMPT_OWNERSHIP_ACTION_KINDS.includes(action.action)) return `${where}.action is invalid`
    if (!unlaunched && action.proof !== undefined) return `${where}.proof is only valid on a cancel-unlaunched action`
    if (!unlaunched && action.operationalSettlement !== undefined) return `${where}.operationalSettlement is only valid on a cancel-unlaunched action`
    if (!PLAN_ATTEMPT_OWNERS.includes(action.owner)) return `${where}.owner is invalid`
    if (!choice && (action.previousState !== undefined || action.state !== undefined || action.previousMissionStatus !== undefined || action.missionStatus !== undefined)) return `${where} has choice-only fields`
    if (index === 0) {
      if (action.action !== 'acquire') return `${where}.action is invalid`
      if (action.owner !== attempt.source) return `${where}.owner does not match the attempt source`
      if (action.previousOwner !== undefined) return `${where}.previousOwner is only valid on a transfer or release`
    } else if (action.action === 'transfer') {
      if (released) return `${where} cannot transfer after ownership was released`
      if (action.previousOwner !== previousOwner) return `${where}.previousOwner does not match the previous owner`
      if (action.owner === previousOwner) return `${where}.owner must change on transfer`
      if (boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is required for a transfer`
    } else if (action.action === 'release') {
      if (released) return `${where} repeats the ownership release`
      if (previousOwner !== 'manual' || action.owner !== 'scheduler') return `${where}.release must return manual ownership to the scheduler`
      if (action.previousOwner !== previousOwner) return `${where}.previousOwner does not match the previous owner`
      if (boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is required for a release`
      released = true
    } else if (choice) {
      if (released) return `${where} cannot choose after ownership was released`
      if (previousOwner !== 'manual' || action.owner !== 'scheduler') return `${where}.${action.action} must release manual ownership to the scheduler`
      if (action.previousOwner !== previousOwner) return `${where}.previousOwner does not match the previous owner`
      if (boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is required for a ${action.action} choice`
      if (typeof action.reason !== 'string' || action.reason.length === 0 || action.reason.length > PLAN_ATTEMPT_VALUE_MAX) return `${where}.reason is required for a ${action.action} choice`
      if (action.previousState !== attempt.state || action.state !== attempt.state) return `${where}.state must record the unchanged attempt state`
      if (attempt.state === 'fenced' && !planAttemptHasConfirmedStop(attempt)) return `${where}.${action.action} requires confirmed stop on a fenced attempt`
      if (attempt.state === 'terminal' && !['failed', 'interrupted', 'cancelled'].includes(attempt.terminalOutcome)) return `${where}.${action.action} is only valid on failed/interrupted/cancelled terminal history`
      if (attempt.state !== 'fenced' && attempt.state !== 'terminal') return `${where}.${action.action} is only valid on held history`
      if (!MISSION_STATUS_VALUES.has(action.previousMissionStatus) || !MISSION_STATUS_VALUES.has(action.missionStatus)) return `${where} has an invalid mission lifecycle status`
      choiceAction = action.action
      released = true
    } else if (unlaunched) {
      // #451 F370-1: explicit operator cancellation of a proven never-launched
      // scheduler claim. Ownership stays scheduler; the attempt is terminal
      // cancelled and this action is recorded once as the last history entry.
      if (unlaunchedCancelled) return `${where} repeats the unlaunched cancellation`
      if (released) return `${where} cannot cancel after ownership was released`
      if (action.owner !== 'scheduler' || action.previousOwner !== 'scheduler') return `${where}.cancel-unlaunched must keep scheduler ownership`
      if (index !== attempt.ownershipHistory.length - 1) return `${where}.cancel-unlaunched must be the last ownership action`
      if (boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is required for a cancel-unlaunched action`
      if (typeof action.reason !== 'string' || action.reason.length === 0 || action.reason.length > PLAN_ATTEMPT_VALUE_MAX) return `${where}.reason is required for a cancel-unlaunched action`
      if (!PLAN_ATTEMPT_UNLAUNCHED_PROOFS.includes(action.proof)) return `${where}.proof is required for a cancel-unlaunched action`
      // F370-6 R495: the normalized operational settlement is persisted on the
      // ownership action itself so an idempotent duplicate replay is identical
      // even after the ended operational row is pruned from the bounded ledger.
      const settlement = action.operationalSettlement
      if (action.proof === 'operational-attempt-without-reservation') {
        if (!isPlainObject(settlement)) return `${where}.operationalSettlement is required for an operational-attempt-without-reservation cancel-unlaunched action`
        const extraSettlement = unexpectedKey(settlement, OPERATIONAL_SETTLEMENT_KEYS)
        if (extraSettlement !== null) return `${where}.operationalSettlement has unexpected field ${extraSettlement}`
        if (boundedString(settlement.attemptId, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.operationalSettlement.attemptId is invalid`
        if (settlement.state !== 'ended' || settlement.cause !== 'cancelled' || settlement.code !== 'never-launched') return `${where}.operationalSettlement must record ended/cancelled/never-launched`
        if (typeof settlement.endedAt !== 'number' || !Number.isFinite(settlement.endedAt) || settlement.endedAt < 0) return `${where}.operationalSettlement.endedAt is invalid`
        unlaunchedSettlement = settlement
      } else if (settlement !== undefined && settlement !== null) {
        return `${where}.operationalSettlement is only valid when the proof settled a linked operational row`
      }
      unlaunchedCancelled = true
    } else return `${where}.action is invalid after acquire`
    if (choice) {
      if (boundedString(action.actor, PLAN_ATTEMPT_ID_MAX) === null || action.actor === 'scheduler') return `${where}.actor is invalid`
      if (typeof action.role !== 'string' || !isTowerRole(action.role)) return `${where}.role must be an authorised tower operator role`
    } else if (unlaunched) {
      if (boundedString(action.actor, PLAN_ATTEMPT_ID_MAX) === null || action.actor === 'scheduler') return `${where}.actor is invalid`
      if (typeof action.role !== 'string' || !isTowerRole(action.role)) return `${where}.role must be an authorised tower operator role`
    } else if (action.owner === 'scheduler') {
      if (action.actor !== 'scheduler' || action.role !== 'scheduler') return `${where} must record the system scheduler actor`
    } else {
      if (boundedString(action.actor, PLAN_ATTEMPT_ID_MAX) === null || action.actor === 'scheduler') return `${where}.actor is invalid`
      if (typeof action.role !== 'string' || !isTowerRole(action.role)) return `${where}.role must be an authorised tower operator role`
    }
    if (typeof action.at !== 'number' || !Number.isFinite(action.at) || action.at < 0) return `${where}.at is invalid`
    if (action.ref !== undefined && boundedString(action.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is invalid`
    if (action.reason !== undefined && (typeof action.reason !== 'string' || action.reason.length === 0 || action.reason.length > PLAN_ATTEMPT_VALUE_MAX)) return `${where}.reason is invalid`
    previousOwner = action.owner
  }
  if (unlaunchedCancelled && (attempt.state !== 'terminal' || attempt.terminalOutcome !== 'cancelled')) return `${label}.cancel-unlaunched requires terminal cancelled history`
  if (previousOwner !== attempt.owner) return `${label}.owner does not match the last ownership action`
  if (!PLAN_ATTEMPT_STATES.includes(attempt.state)) return `${label}.state is invalid`
  if (released && attempt.state !== 'terminal' && !(attempt.state === 'fenced' && choiceAction !== null && planAttemptHasConfirmedStop(attempt))) return `${label}.ownership cannot be released before an accepted terminal record or confirmed stop`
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
  if (attempt.state === 'active' || attempt.state === 'fenced') {
    if (attempt.terminalOutcome !== 'unknown' || attempt.terminalAt !== RUNTIME_REF_UNKNOWN) return `${label} ${attempt.state} attempt must keep unknown terminal facts`
    if (attempt.terminalDetail !== undefined || attempt.terminalCode !== undefined) return `${label} ${attempt.state} attempt carries terminal detail`
  } else {
    if (!PLAN_ATTEMPT_TERMINAL_OUTCOMES.includes(attempt.terminalOutcome)) return `${label} terminal attempt has unknown outcome`
    if (typeof attempt.terminalAt !== 'number' || !Number.isFinite(attempt.terminalAt) || attempt.terminalAt < 0) return `${label}.terminalAt is invalid`
  }
  const authorityProblem = planAttemptAuthorityError(attempt, label)
  if (authorityProblem) return authorityProblem
  if (attempt.terminalDetail !== undefined && (typeof attempt.terminalDetail !== 'string' || attempt.terminalDetail.length === 0 || attempt.terminalDetail.length > PLAN_ATTEMPT_VALUE_MAX)) return `${label}.terminalDetail is not bounded`
  if (attempt.terminalCode !== undefined && (typeof attempt.terminalCode !== 'string' || attempt.terminalCode.length === 0 || attempt.terminalCode.length > PLAN_ATTEMPT_CODE_MAX)) return `${label}.terminalCode is not bounded`
  if (!isPlainObject(attempt.runtimeRefs)) return `${label}.runtimeRefs is not an object`
  const extraRef = unexpectedKey(attempt.runtimeRefs, RUNTIME_REF_KEY_SET)
  if (extraRef !== null) return `${label}.runtimeRefs has unexpected field ${extraRef}`
  for (const key of PLAN_ATTEMPT_RUNTIME_REF_KEYS) {
    if (boundedString(attempt.runtimeRefs[key], PLAN_ATTEMPT_TOKEN_MAX) === null) return `${label}.runtimeRefs.${key} is missing or invalid (use explicit "unknown")`
  }
  if (unlaunchedSettlement !== null && unlaunchedSettlement.attemptId !== attempt.runtimeRefs.operationalAttemptId) {
    return `${label}.operationalSettlement.attemptId does not match runtimeRefs.operationalAttemptId`
  }
  if (!PLAN_ATTEMPT_DISPATCH_OUTCOMES.includes(attempt.dispatchOutcome)) return `${label}.dispatchOutcome is invalid`
  if (attempt.recovery !== undefined) {
    const recoveryProblem = recoveryRecordError(attempt.recovery, `${label}.recovery`)
    if (recoveryProblem) return recoveryProblem
  }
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
