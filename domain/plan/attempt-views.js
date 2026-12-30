// Role-projected read views over the authoritative plan attempt ledger (#445,
// #448). List metadata stays bounded and never includes snapshot bodies or
// operator narratives; own-attempt replay redacts other actors' identities,
// call references and bounded reasons per ADR 0033 §7.
// @ts-check
import {
  PLAN_ATTEMPT_METADATA_DEFAULT_LIMIT,
  PLAN_ATTEMPT_METADATA_MAX_LIMIT,
  PLAN_ATTEMPT_STATES,
} from './attempt-constants.js'
import { isTowerRole } from '../roles.js'
import { planAttemptById, planAttemptLog } from './attempts.js'
import { planAttemptHasConfirmedStop, planAttemptStopFacts } from './confirmed-stop.js'
import { planAttemptOwnershipChoice, planAttemptReleasedByChoice } from './attempt-choices.js'
import {
  planAttemptAuditActionPage,
  planAttemptObservationAudit,
  planAttemptPreviousOwner,
  planObservationFreshness,
} from './audit.js'
import { sanitizePlanAuditText } from './audit-text.js'

const RUNTIME_REF_UNKNOWN = 'unknown'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Operator/own-attempt visibility check for role-projected reads.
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
 * Bounded metadata projection of one attempt record (never the snapshot body,
 * operator fence reasons or quarantine payloads).
 * @param {Record<string, any>} attempt
 * @returns {Record<string, any>}
 */
export function projectPlanAttemptMetadata(attempt) {
  const choice = planAttemptOwnershipChoice(attempt)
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
    ...(attempt.terminalDetail !== undefined ? { terminalDetail: sanitizePlanAuditText(attempt.terminalDetail, 400) } : {}),
    ...(attempt.fence ? { fencedAt: attempt.fence.at } : {}),
    ...(attempt.state === 'fenced' ? { stopState: planAttemptHasConfirmedStop(attempt) ? 'confirmed-stopped' : 'terminating-unconfirmed' } : {}),
    ...(planAttemptHasConfirmedStop(attempt) ? {
      confirmedStopped: true,
      confirmedStoppedAt: attempt.confirmedStop.observedAt,
      confirmedStopSource: attempt.confirmedStop.source,
      confirmedStopOutcome: attempt.confirmedStop.outcome,
    } : {}),
    ...(attempt.terminalReceipt ? { terminalReceiptId: attempt.terminalReceipt.receiptId } : {}),
    ...(Array.isArray(attempt.quarantine) && attempt.quarantine.length > 0 ? { quarantineCount: attempt.quarantine.length } : {}),
    ...(choice ? { ownershipChoice: choice.action, ownershipChoiceAt: choice.at } : {}),
    ...(isPlainObject(attempt.recovery) ? {
      recoveryOutcome: attempt.recovery.outcome,
      recoveryReason: attempt.recovery.reason,
      recoveryObservedAt: attempt.recovery.observedAt,
    } : {}),
  }
}

/**
 * Role-projected confirmed-stop evidence for attempt replay / stop gates.
 * Operators see the complete record; other roles see only the necessary stop
 * facts for their own attempt without operator actor/role attribution.
 * @param {Record<string, any>} record
 * @param {boolean} operator
 */
export function projectConfirmedStop(record, operator) {
  if (operator) return structuredClone(record)
  return {
    action: record.action,
    attemptId: record.attemptId,
    missionId: record.missionId,
    source: record.source,
    observedAt: record.observedAt,
    recordedAt: record.recordedAt,
    outcome: record.outcome,
    evidence: record.evidence,
    identity: structuredClone(record.identity),
    actor: 'redacted',
    role: 'redacted',
  }
}

/**
 * Derived legal-action projection for every node whose current non-terminal
 * attempt is fenced. A fenced attempt without confirmedStop is visibly
 * terminating/unconfirmed with the awaited fact and `agent.confirmStop`; a
 * confirmed one stays fenced/stopped and exposes replacement guidance. Pure:
 * never mutates the durable ledger and never marks a node completed.
 * @param {any} state
 * @param {{ operator?: boolean, actor?: any }} [options]
 * @returns {Record<string, any>}
 */
export function planStopGates(state, options = {}) {
  const operator = options.operator !== false
  const actor = options.actor ?? null
  /** @type {Map<string, Record<string, any>>} */
  const latestByMission = new Map()
  for (const attempt of planAttemptLog(state?.plan)) {
    if (!attempt || typeof attempt.missionId !== 'string') continue
    latestByMission.set(attempt.missionId, attempt)
  }
  /** @type {Record<string, any>} */
  const gates = {}
  for (const [missionId, attempt] of latestByMission) {
    if (attempt.state !== 'fenced' || planAttemptReleasedByChoice(attempt)) continue
    if (!operator && !planAttemptVisibleToActor(attempt, actor)) continue
    const facts = planAttemptStopFacts(attempt)
    if (!facts) continue
    gates[missionId] = {
      ...facts,
      missionId,
      role: attempt.role,
      owner: attempt.owner,
      fence: projectFence(attempt.fence, operator),
      ...(attempt.confirmedStop ? { confirmedStop: projectConfirmedStop(attempt.confirmedStop, operator) } : {}),
    }
  }
  return gates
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

/** @param {Record<string, any>} entry @param {boolean} operator */
function projectOwnershipAction(entry, operator) {
  if (operator) {
    const clone = structuredClone(entry)
    if (typeof clone.reason === 'string') clone.reason = sanitizePlanAuditText(clone.reason, 400)
    return clone
  }
  return entry.actor === 'scheduler' && entry.role === 'scheduler'
    ? { action: entry.action, owner: entry.owner, actor: 'scheduler', role: 'scheduler', at: entry.at }
    : { action: entry.action, owner: entry.owner, actor: 'redacted', role: 'redacted', at: entry.at }
}

/** @param {Record<string, any>} fence @param {boolean} operator */
function projectFence(fence, operator) {
  if (operator) return structuredClone(fence)
  return {
    action: fence.action,
    actor: 'redacted',
    role: 'redacted',
    at: fence.at,
    previousState: fence.previousState,
    previousOwner: fence.previousOwner,
    state: fence.state,
    owner: fence.owner,
    cancellation: { requested: fence.cancellation.requested, at: fence.cancellation.at },
  }
}

/** @param {Record<string, any>} quarantine @param {boolean} operator */
function projectQuarantine(quarantine, operator) {
  return quarantine.map((entry) => operator
    ? structuredClone(entry)
    : { seq: entry.seq, at: entry.at, kind: entry.kind, reportedOutcome: entry.reportedOutcome, disposition: entry.disposition })
}

/** @param {Record<string, any>} receipt @param {boolean} operator */
function projectTerminalReceipt(receipt, operator) {
  if (operator) return structuredClone(receipt)
  return {
    ...structuredClone(receipt),
    ...(receipt.role === 'scheduler' ? {} : { actor: 'redacted', role: 'redacted' }),
  }
}

/**
 * Retrieve one retained attempt with its frozen input snapshot for replay or
 * comparison. Non-operators see only their own attempt; anything else reports
 * unavailable without leaking identity.
 * @param {any} plan
 * @param {unknown} attemptId
 * @param {{ operator?: boolean, actor?: any, now?: number, actionOffset?: number, actionLimit?: number, includeAudit?: boolean, requiredOperatorAction?: any }} [options]
 */
export function replayPlanAttempt(plan, attemptId, options = {}) {
  const attempt = planAttemptById(plan, attemptId)
  const operator = options.operator !== false
  if (!attempt || (!operator && !planAttemptVisibleToActor(attempt, options.actor))) {
    return { available: false, attemptId: typeof attemptId === 'string' ? attemptId : 'unknown', reason: 'not-retained-or-not-visible' }
  }
  // ADR 0033 §7: workers/reviewers see only their own attempt identity, frozen
  // input/digest and necessary state. Operator fence narratives (actor, role,
  // call ref, bounded reason) and other actors' submission details stay hidden.
  const ownershipHistory = attempt.ownershipHistory.map((entry) => projectOwnershipAction(entry, operator))
  const runtimeRefs = operator
    ? structuredClone(attempt.runtimeRefs)
    : projectOwnRuntimeRefs(attempt.runtimeRefs)
  const terminalDetail = attempt.terminalDetail !== undefined
    ? sanitizePlanAuditText(attempt.terminalDetail, 400)
    : undefined
  return {
    available: true,
    attemptId: attempt.attemptId,
    seq: attempt.seq,
    actionId: operator ? attempt.actionId : 'redacted',
    missionId: attempt.missionId,
    role: attempt.role,
    missionKind: attempt.missionKind,
    owner: attempt.owner,
    source: attempt.source,
    state: PLAN_ATTEMPT_STATES.includes(attempt.state) ? attempt.state : 'active',
    ...(attempt.state === 'fenced' ? { stopState: planAttemptHasConfirmedStop(attempt) ? 'confirmed-stopped' : 'terminating-unconfirmed' } : {}),
    planRevision: attempt.planRevision,
    inputDigest: attempt.inputDigest,
    inputSnapshot: structuredClone(attempt.inputSnapshot),
    requestedAt: attempt.requestedAt,
    startedAt: attempt.startedAt,
    terminalOutcome: attempt.terminalOutcome,
    terminalAt: attempt.terminalAt,
    ...(terminalDetail !== undefined ? { terminalDetail } : {}),
    ...(attempt.terminalCode !== undefined ? { terminalCode: sanitizePlanAuditText(attempt.terminalCode, 120) } : {}),
    dispatchOutcome: attempt.dispatchOutcome,
    runtimeRefs,
    ownershipHistory,
    ...(attempt.fence ? { fence: projectFence(attempt.fence, operator) } : {}),
    ...(attempt.confirmedStop ? { confirmedStop: projectConfirmedStop(attempt.confirmedStop, operator) } : {}),
    ...(attempt.cancellation ? { cancellation: operator ? structuredClone(attempt.cancellation) : projectCancellation(attempt.cancellation) } : {}),
    ...(attempt.terminalReceipt ? { terminalReceipt: projectTerminalReceipt(attempt.terminalReceipt, operator) } : {}),
    ...(Array.isArray(attempt.quarantine) ? { quarantine: projectQuarantine(attempt.quarantine, operator) } : {}),
    ...(isPlainObject(attempt.recovery) ? { recovery: projectRecovery(attempt.recovery, operator) } : {}),
    ...(operator && options.includeAudit === true ? {
      audit: {
        scope: 'operator',
        currentOwner: attempt.owner ?? 'unknown',
        previousOwner: planAttemptPreviousOwner(attempt),
        actions: planAttemptAuditActionPage(attempt, {
          now: Number.isFinite(options.now) ? Number(options.now) : undefined,
          offset: options.actionOffset,
          limit: options.actionLimit,
        }),
        confirmedStopFreshness: isPlainObject(attempt.confirmedStop)
          ? planObservationFreshness(attempt.confirmedStop.observedAt, Number.isFinite(options.now) ? Number(options.now) : undefined)
          : 'unknown',
        observation: planAttemptObservationAudit(attempt, Number.isFinite(options.now) ? Number(options.now) : undefined),
        ...(options.requiredOperatorAction ? { requiredOperatorAction: options.requiredOperatorAction } : {}),
      },
    } : {}),
  }
}

/**
 * Non-operator runtime identity projection for the caller's own attempt.
 * Request/action tokens are call references and stay operator-only.
 * @param {Record<string, any>} refs
 */
function projectOwnRuntimeRefs(refs) {
  const source = isPlainObject(refs) ? refs : {}
  const keys = ['operationalAttemptId', 'rosterName', 'agentId', 'sessionId', 'turnId']
  /** @type {Record<string, any>} */
  const out = {}
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key]
  out.requestToken = 'redacted'
  return out
}

/**
 * Non-operator cancellation overlay: necessary state only (requested/time/host
 * outcome), never the operator call/session reference or Host callback ref.
 * @param {Record<string, any>} cancellation
 */
function projectCancellation(cancellation) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const key of ['intent', 'requested', 'at', 'hostOutcome', 'hostRecordedAt', 'hostCode']) {
    if (cancellation[key] !== undefined) out[key] = cancellation[key]
  }
  if (typeof out.hostCode === 'string') out.hostCode = sanitizePlanAuditText(out.hostCode, 120)
  return out
}

/**
 * Non-operator recovery overlay: last observation outcome/reason/time only.
 * @param {Record<string, any>} recovery
 * @param {boolean} operator
 */
function projectRecovery(recovery, operator) {
  if (operator) return structuredClone(recovery)
  return {
    outcome: recovery.outcome,
    reason: recovery.reason,
    ...(recovery.source !== undefined ? { source: recovery.source } : {}),
    ...(recovery.observedAt !== undefined ? { observedAt: recovery.observedAt } : {}),
    ...(recovery.recordedAt !== undefined ? { recordedAt: recovery.recordedAt } : {}),
  }
}
