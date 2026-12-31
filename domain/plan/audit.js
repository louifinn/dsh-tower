// Role-separated ownership audit projections and observation freshness (#454,
// ADR 0033 §§7–8). Pure: these readers never mutate state, never infer a missing
// owner/actor/reason/time from derived roster/activity/mission rows and never
// repair the ledger. Operator/Tower reads receive the complete ordered chain;
// workers/reviewers receive only their own already-redacted attempt replay.
// @ts-check
import {
  PLAN_ATTEMPT_DISPATCH_OUTCOMES,
  PLAN_ATTEMPT_OUTCOMES,
  PLAN_ATTEMPT_OWNERSHIP_ACTIONS,
  PLAN_ATTEMPT_OWNERSHIP_CHOICES,
  PLAN_ATTEMPT_STATES,
  PLAN_ATTEMPT_VALUE_MAX,
} from './attempt-constants.js'
import { CONFIRMED_STOP_MAX_AGE_MS, planAttemptHasConfirmedStop } from './confirmed-stop.js'
import { planAttemptOwnershipChoice } from './attempt-choices.js'
import { sanitizePlanAuditText } from './audit-text.js'

/** Freshness window used to classify a recorded Host observation at read time. */
export const PLAN_OBSERVATION_MAX_AGE_MS = CONFIRMED_STOP_MAX_AGE_MS
/** Default/max page sizes for the operator ownership-audit stream. */
export const PLAN_AUDIT_DEFAULT_LIMIT = 10
export const PLAN_AUDIT_MAX_LIMIT = 50
/** Default/max page sizes for ordered per-attempt audit actions. */
export const PLAN_ACTION_DEFAULT_LIMIT = 50
export const PLAN_ACTION_MAX_LIMIT = 200
/** Per-entry action preview kept small on the combined planDag response. */
export const PLAN_AUDIT_ACTION_PREVIEW = 20

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}
/** @param {unknown} value @returns {value is number} */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}
/** @param {unknown} value @returns {string} */
function knownString(value) {
  return nonEmpty(value) ? value : 'unknown'
}

/**
 * Classify a recorded Host observation time against the read clock. Never
 * guesses: missing/non-finite/future timestamps are explicit `unknown`.
 * @param {unknown} observedAt
 * @param {unknown} now
 * @param {number} [maxAgeMs]
 * @returns {'fresh'|'stale'|'unknown'}
 */
export function planObservationFreshness(observedAt, now, maxAgeMs = PLAN_OBSERVATION_MAX_AGE_MS) {
  if (!finite(observedAt) || !finite(now) || !finite(maxAgeMs) || maxAgeMs < 0) return 'unknown'
  if (observedAt > now) return 'unknown'
  return now - observedAt <= maxAgeMs ? 'fresh' : 'stale'
}

/**
 * Age of a recorded observation in ms, or null when it cannot be computed.
 * @param {unknown} observedAt
 * @param {unknown} now
 * @returns {number | null}
 */
export function planObservationAgeMs(observedAt, now) {
  if (!finite(observedAt) || !finite(now) || observedAt > now) return null
  return now - observedAt
}

const ACTION_PRIORITY = Object.freeze({
  acquire: 0,
  transfer: 1,
  'cancel-unlaunched': 1,
  fence: 2,
  'confirmed-stop': 3,
  terminal: 4,
  release: 5,
  'return-for-retry': 5,
  'release-without-retry': 5,
  'release-ownership': 5,
})
const OWNERSHIP_ACTION_KINDS = new Set([...PLAN_ATTEMPT_OWNERSHIP_ACTIONS, ...PLAN_ATTEMPT_OWNERSHIP_CHOICES, 'cancel-unlaunched'])

/**
 * Ordered action stream for one durable attempt. Every source is the
 * authoritative record only: `ownershipHistory[]` entries in order, the
 * immutable `fence`, `confirmedStop`, and the accepted terminal receipt. Missing
 * fields remain explicit `unknown`; nothing is synthesized, repaired or copied
 * from roster/activity/mission projections. Operator callers receive sanitized
 * bounded narrative; raw content is never present in the record itself.
 * @param {Record<string, any>} attempt
 * @param {{ now?: number }} [options]
 * @returns {Array<Record<string, any>>}
 */
export function planAttemptAuditActions(attempt, options = {}) {
  if (!isPlainObject(attempt)) return []
  const now = finite(options.now) ? Number(options.now) : undefined
  /** @type {Array<{ row: Record<string, any>, at: number, priority: number, seq: number }>} */
  const collected = []
  const history = Array.isArray(attempt.ownershipHistory) ? attempt.ownershipHistory : []
  history.forEach((entry, index) => {
    if (!isPlainObject(entry)) return
    const action = nonEmpty(entry.action) && OWNERSHIP_ACTION_KINDS.has(entry.action) ? entry.action : knownString(entry.action)
    /** @type {Record<string, any>} */
    const row = {
      action,
      actor: knownString(entry.actor),
      role: knownString(entry.role),
      at: finite(entry.at) ? entry.at : 'unknown',
      ref: knownString(entry.ref),
      owner: knownString(entry.owner),
    }
    if (typeof entry.reason === 'string' && entry.reason.length > 0) row.reason = sanitizePlanAuditText(entry.reason, PLAN_ATTEMPT_VALUE_MAX)
    if (nonEmpty(entry.previousOwner)) row.previousOwner = entry.previousOwner
    if (nonEmpty(entry.previousState)) row.previousState = entry.previousState
    if (nonEmpty(entry.state)) row.state = entry.state
    if (nonEmpty(entry.previousMissionStatus)) row.previousMissionStatus = entry.previousMissionStatus
    if (nonEmpty(entry.missionStatus)) row.missionStatus = entry.missionStatus
    if (isPlainObject(entry.operationalSettlement)) row.operationalSettlement = structuredClone(entry.operationalSettlement)
    if (nonEmpty(entry.proof)) row.proof = entry.proof
    collected.push({
      row,
      at: finite(entry.at) ? entry.at : Number.POSITIVE_INFINITY,
      priority: ACTION_PRIORITY[action] ?? 5,
      seq: index,
    })
  })
  if (isPlainObject(attempt.fence)) {
    const fence = attempt.fence
    /** @type {Record<string, any>} */
    const row = {
      action: 'fence',
      actor: knownString(fence.actor),
      role: knownString(fence.role),
      at: finite(fence.at) ? fence.at : 'unknown',
      ref: knownString(fence.ref),
      owner: knownString(fence.owner),
      previousOwner: knownString(fence.previousOwner),
      previousState: knownString(fence.previousState),
      state: knownString(fence.state),
    }
    if (typeof fence.reason === 'string' && fence.reason.length > 0) row.reason = sanitizePlanAuditText(fence.reason, PLAN_ATTEMPT_VALUE_MAX)
    if (isPlainObject(fence.cancellation)) {
      row.cancellation = {
        ...(fence.cancellation.requested !== undefined ? { requested: fence.cancellation.requested } : {}),
        ...(finite(fence.cancellation.at) ? { at: fence.cancellation.at } : {}),
        ...(nonEmpty(fence.cancellation.ref) ? { ref: fence.cancellation.ref } : {}),
      }
    }
    collected.push({
      row,
      at: finite(fence.at) ? fence.at : Number.POSITIVE_INFINITY,
      priority: ACTION_PRIORITY.fence,
      seq: history.length + 1,
    })
  }
  if (isPlainObject(attempt.confirmedStop)) {
    const record = attempt.confirmedStop
    /** @type {Record<string, any>} */
    const row = structuredClone(record)
    row.action = 'confirmed-stop'
    row.actor = knownString(record.actor)
    row.role = knownString(record.role)
    row.ref = knownString(record.ref)
    row.source = knownString(record.source)
    row.evidence = knownString(record.evidence)
    row.outcome = knownString(record.outcome)
    row.observedAt = finite(record.observedAt) ? record.observedAt : 'unknown'
    row.recordedAt = finite(record.recordedAt) ? record.recordedAt : 'unknown'
    row.at = finite(record.recordedAt) ? record.recordedAt : finite(record.observedAt) ? record.observedAt : 'unknown'
    row.freshness = planObservationFreshness(record.observedAt, now)
    collected.push({
      row,
      at: finite(record.recordedAt) ? record.recordedAt : finite(record.observedAt) ? record.observedAt : Number.POSITIVE_INFINITY,
      priority: ACTION_PRIORITY['confirmed-stop'],
      seq: history.length + 2,
    })
  }
  const outcome = knownString(attempt.terminalOutcome)
  const receipt = isPlainObject(attempt.terminalReceipt) ? attempt.terminalReceipt : null
  const terminalOutcome = PLAN_ATTEMPT_OUTCOMES.includes(outcome) && outcome !== 'unknown'
  if (receipt || attempt.state === 'terminal' || terminalOutcome) {
    const at = finite(receipt?.at) ? receipt.at : finite(attempt.terminalAt) ? attempt.terminalAt : Number.POSITIVE_INFINITY
    /** @type {Record<string, any>} */
    const row = {
      action: 'terminal',
      actor: knownString(receipt?.actor),
      role: knownString(receipt?.role),
      at: finite(at) ? at : 'unknown',
      outcome: knownString(receipt?.outcome ?? (terminalOutcome ? outcome : undefined)),
      owner: knownString(receipt?.ownerAtTerminal ?? attempt.owner),
      receiptId: knownString(receipt?.receiptId),
    }
    if (Array.isArray(receipt?.evidenceRefs)) row.evidenceRefs = receipt.evidenceRefs.filter((entry) => typeof entry === 'string')
    collected.push({
      row,
      at,
      priority: ACTION_PRIORITY.terminal,
      seq: history.length + 3,
    })
  }
  collected.sort((left, right) => {
    if (left.at !== right.at) return left.at < right.at ? -1 : 1
    if (left.priority !== right.priority) return left.priority - right.priority
    return left.seq - right.seq
  })
  return collected.map((entry) => entry.row)
}

/**
 * Exact count of authoritative actions without materializing rows for every
 * non-visible attempt (used for bounded pagination totals).
 * @param {Record<string, any>} attempt
 * @returns {number}
 */
export function planAttemptAuditActionCount(attempt) {
  if (!isPlainObject(attempt)) return 0
  const history = Array.isArray(attempt.ownershipHistory) ? attempt.ownershipHistory.length : 0
  const fence = isPlainObject(attempt.fence) ? 1 : 0
  const confirmed = isPlainObject(attempt.confirmedStop) ? 1 : 0
  const outcome = knownString(attempt.terminalOutcome)
  const terminal = isPlainObject(attempt.terminalReceipt) || attempt.state === 'terminal' || (PLAN_ATTEMPT_OUTCOMES.includes(outcome) && outcome !== 'unknown') ? 1 : 0
  return history + fence + confirmed + terminal
}

/** @param {Record<string, any>} attempt @returns {string | null} */
export function planAttemptPreviousOwner(attempt) {
  if (!isPlainObject(attempt)) return null
  const history = Array.isArray(attempt.ownershipHistory) ? attempt.ownershipHistory : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]
    if (!isPlainObject(entry)) continue
    if (nonEmpty(entry.previousOwner)) return entry.previousOwner
    if (nonEmpty(entry.action) && entry.action === 'acquire') return null
    if (index > 0 && isPlainObject(history[index - 1]) && nonEmpty(history[index - 1].owner)) return history[index - 1].owner
  }
  return null
}

/**
 * Normalize one observation overlay for operator audit without inventing a
 * source, outcome or time. Missing observations stay explicit unknown.
 * @param {Record<string, any>} attempt
 * @param {number | undefined} now
 */
export function planAttemptObservationAudit(attempt, now) {
  const stored = isPlainObject(attempt?.recovery) ? attempt.recovery : null
  if (!stored) {
    return {
      recorded: false,
      outcome: 'unknown',
      reason: 'no-observation-recorded',
      source: 'unknown',
      observedAt: 'unknown',
      recordedAt: 'unknown',
      freshness: 'unknown',
    }
  }
  return {
    recorded: true,
    outcome: nonEmpty(stored.outcome) ? stored.outcome : 'unknown',
    reason: nonEmpty(stored.reason) ? stored.reason : 'unknown',
    source: nonEmpty(stored.source) ? stored.source : 'unknown',
    observedAt: finite(stored.observedAt) ? stored.observedAt : 'unknown',
    recordedAt: finite(stored.recordedAt) ? stored.recordedAt : 'unknown',
    freshness: planObservationFreshness(stored.observedAt, now),
  }
}

/**
 * Paged ordered actions for one attempt. Non-operator callers never receive
 * this operator projection.
 * @param {Record<string, any>} attempt
 * @param {{ now?: number, offset?: number, limit?: number, maxLimit?: number, defaultLimit?: number }} [options]
 */
export function planAttemptAuditActionPage(attempt, options = {}) {
  const all = planAttemptAuditActions(attempt, { now: options.now })
  const total = all.length
  const rawOffset = Number(options.offset)
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  const maxLimit = Number.isInteger(options.maxLimit) && Number(options.maxLimit) > 0 ? Number(options.maxLimit) : PLAN_ACTION_MAX_LIMIT
  const defaultLimit = Number.isInteger(options.defaultLimit) && Number(options.defaultLimit) > 0 ? Math.min(maxLimit, Number(options.defaultLimit)) : Math.min(maxLimit, PLAN_ACTION_DEFAULT_LIMIT)
  const rawLimit = Number(options.limit)
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(maxLimit, rawLimit) : defaultLimit
  const entries = all.slice(offset, offset + limit)
  const nextOffset = offset + entries.length < total ? offset + entries.length : null
  return {
    total,
    offset,
    limit,
    entries,
    truncated: offset + entries.length < total,
    nextOffset,
  }
}

/**
 * Full operator audit projection for one durable attempt (no snapshot body to
 * keep list/page responses bounded; frozen snapshot stays on planAttempt
 * replay). Missing facts are explicit, never guessed.
 * @param {Record<string, any>} attempt
 * @param {{ now?: number, actionOffset?: number, actionLimit?: number, actionMaxLimit?: number }} [options]
 */
export function planAttemptAuditEntry(attempt, options = {}) {
  const now = finite(options.now) ? Number(options.now) : undefined
  const actions = planAttemptAuditActionPage(attempt, {
    now,
    offset: options.actionOffset,
    limit: options.actionLimit,
    maxLimit: options.actionMaxLimit ?? PLAN_ACTION_MAX_LIMIT,
    defaultLimit: options.actionMaxLimit === PLAN_AUDIT_ACTION_PREVIEW ? PLAN_AUDIT_ACTION_PREVIEW : PLAN_ACTION_DEFAULT_LIMIT,
  })
  const confirmed = planAttemptHasConfirmedStop(attempt)
  const state = nonEmpty(attempt.state) && PLAN_ATTEMPT_STATES.includes(attempt.state) ? attempt.state : knownString(attempt.state)
  const outcome = nonEmpty(attempt.terminalOutcome) && PLAN_ATTEMPT_OUTCOMES.includes(attempt.terminalOutcome) ? attempt.terminalOutcome : knownString(attempt.terminalOutcome)
  const dispatch = nonEmpty(attempt.dispatchOutcome) && PLAN_ATTEMPT_DISPATCH_OUTCOMES.includes(attempt.dispatchOutcome) ? attempt.dispatchOutcome : knownString(attempt.dispatchOutcome)
  /** @type {Record<string, any>} */
  const entry = {
    kind: 'attempt',
    nodeId: knownString(attempt.missionId),
    attemptId: knownString(attempt.attemptId),
    seq: Number.isInteger(attempt.seq) ? attempt.seq : null,
    actionId: nonEmpty(attempt.actionId) ? attempt.actionId : 'unknown',
    missionId: knownString(attempt.missionId),
    role: knownString(attempt.role),
    missionKind: knownString(attempt.missionKind),
    owner: knownString(attempt.owner),
    currentOwner: knownString(attempt.owner),
    previousOwner: planAttemptPreviousOwner(attempt),
    source: knownString(attempt.source),
    state,
    planRevision: Number.isInteger(attempt.planRevision) ? attempt.planRevision : 'unknown',
    inputDigest: nonEmpty(attempt.inputDigest) ? attempt.inputDigest : 'unknown',
    requestedAt: finite(attempt.requestedAt) ? attempt.requestedAt : 'unknown',
    startedAt: finite(attempt.startedAt) ? attempt.startedAt : 'unknown',
    terminalOutcome: outcome,
    terminalAt: finite(attempt.terminalAt) ? attempt.terminalAt : 'unknown',
    ...(typeof attempt.terminalDetail === 'string' ? { terminalDetail: sanitizePlanAuditText(attempt.terminalDetail, PLAN_ATTEMPT_VALUE_MAX) } : {}),
    ...(typeof attempt.terminalCode === 'string' ? { terminalCode: sanitizePlanAuditText(attempt.terminalCode, 120) } : {}),
    dispatchOutcome: dispatch,
    runtimeRefs: isPlainObject(attempt.runtimeRefs) ? structuredClone(attempt.runtimeRefs) : {},
    actions,
    stopState: state === 'fenced' ? (confirmed ? 'confirmed-stopped' : 'terminating-unconfirmed') : undefined,
    confirmedStopped: confirmed,
    confirmedStop: confirmed
      ? {
          ...structuredClone(attempt.confirmedStop),
          freshness: planObservationFreshness(attempt.confirmedStop.observedAt, now),
        }
      : null,
    observation: planAttemptObservationAudit(attempt, now),
    cancellation: isPlainObject(attempt.cancellation) ? structuredClone(attempt.cancellation) : null,
    fence: isPlainObject(attempt.fence) ? structuredClone(attempt.fence) : null,
    quarantine: Array.isArray(attempt.quarantine)
      ? attempt.quarantine.map((record) => {
          if (!isPlainObject(record)) return structuredClone(record)
          const clone = structuredClone(record)
          if (typeof clone.detail === 'string') clone.detail = sanitizePlanAuditText(clone.detail, PLAN_ATTEMPT_VALUE_MAX)
          return clone
        })
      : [],
    terminalReceipt: isPlainObject(attempt.terminalReceipt) ? structuredClone(attempt.terminalReceipt) : null,
  }
  if (entry.stopState === undefined) delete entry.stopState
  return entry
}

/**
 * Explicit current operator action for a node derived only from authoritative
 * attempt/recovery/stop-gate/legacy-resolution records. Never uses roster or
 * activity to decide ownership, death or a retry.
 * @param {Record<string, any>} state
 * @param {string} missionId
 * @param {{ recoveryMap?: Record<string, any>, stopGates?: Record<string, any>, legacyView?: Record<string, any>, now?: number }} [context]
 * @returns {Record<string, any>}
 */
export function requiredOperatorActionForNode(state, missionId, context = {}) {
  const plan = state?.plan
  const log = Array.isArray(plan?.attemptLog) ? plan.attemptLog : []
  let latest = null
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const attempt = log[index]
    if (attempt && attempt.missionId === missionId) { latest = attempt; break }
  }
  const recovery = context.recoveryMap?.[missionId] ?? null
  const stopGate = context.stopGates?.[missionId] ?? null
  const legacy = context.legacyView?.nodes?.[missionId] ?? null
  if (!latest) {
    if (legacy && legacy.unresolved && legacy.operatorAction) {
      return { required: true, kind: 'legacy-resolution', action: structuredClone(legacy.operatorAction), nextAction: legacy.nextAction }
    }
    return {
      required: false,
      kind: 'none',
      nextAction: legacy?.nextAction ?? 'no durable attempt: no ownership action required; ordinary plan/scheduler policy applies under existing gates',
    }
  }
  if (latest.state === 'active') {
    if (recovery) {
      if (recovery.status === 'pending-start') {
        return { required: false, kind: 'none', nextAction: recovery.nextAction ?? 'same deferred attempt launch pending; no duplicate or death' }
      }
      const observation = planAttemptObservationAudit(latest, finite(context.now) ? context.now : undefined)
      if (recovery.status === 'live-confirmed') {
        if (observation.freshness === 'fresh') {
          return { required: false, kind: 'none', nextAction: recovery.nextAction ?? 'confirmed live; same recorded attempt under its durable owner' }
        }
        return {
          required: true,
          kind: 'operator-decision',
          reason: 'stale-live-observation',
          nextAction: 'recorded live observation is stale or its age is unknown at this read: durable owner/attempt is preserved; liveness is unknown/unconfirmed, not healthy or dead; re-observe or let an authorised operator decide explicitly',
        }
      }
      if (recovery.operatorAction) {
        return {
          required: true,
          kind: recovery.operatorAction.method === 'agent.cancelUnlaunchedAttempt' ? 'cancel-unlaunched' : 'operator-decision',
          action: structuredClone(recovery.operatorAction),
          nextAction: recovery.nextAction,
        }
      }
      return {
        required: true,
        kind: 'operator-decision',
        status: recovery.status,
        observation,
        nextAction: recovery.nextAction ?? 'observed liveness is unknown/unconfirmed: durable owner/attempt is preserved; explicit operator decision required',
      }
    }
    return {
      required: true,
      kind: 'operator-decision',
      nextAction: 'active attempt has no fresh Host observation recorded: liveness is unknown/unconfirmed, durable owner/attempt is preserved; explicit operator decision required',
    }
  }
  if (latest.state === 'fenced') {
    const confirmed = planAttemptHasConfirmedStop(latest)
    const choice = planAttemptOwnershipChoice(latest)
    if (!confirmed) {
      return {
        required: true,
        kind: 'confirm-stop',
        action: stopGate?.action ? structuredClone(stopGate.action) : { method: 'agent.confirmStop', args: { attemptId: latest.attemptId } },
        awaited: stopGate?.awaited ?? 'fresh authoritative Host evidence explicitly reporting the bound execution stopped/inactive',
        nextAction: `run agent.confirmStop({ attemptId: "${latest.attemptId}" }) only after a fresh authoritative bound Host catalog read reports the execution inactive; no replacement or retry until then`,
      }
    }
    if (choice) {
      return {
        required: false,
        kind: 'none',
        nextAction: choice.action === 'return-for-retry'
          ? 'normal scheduler policy decides a fresh attempt under existing gates; no bypass launch'
          : 'no retry: explicit release is final for this attempt; later planning/abandon only',
      }
    }
    const spawnAction = stopGate?.action ? structuredClone(stopGate.action) : { method: 'agent.spawn', args: { missionId, role: latest.role } }
    const takeoverAction = stopGate?.action?.alternative ? structuredClone(stopGate.action.alternative) : { method: 'agent.takeover', args: { missionId, role: latest.role } }
    return {
      required: true,
      kind: 'replacement',
      actions: [spawnAction, takeoverAction],
      nextAction: 'confirmed stopped (stop is not completion): only an explicit operator replacement starts a fresh attempt/new runtime identity; the fenced attempt stays history',
    }
  }
  if (latest.state === 'terminal') {
    const choice = planAttemptOwnershipChoice(latest)
    if (choice) {
      return {
        required: false,
        kind: 'none',
        nextAction: choice.action === 'return-for-retry'
          ? 'normal scheduler policy decides a fresh attempt under existing gates; no bypass launch'
          : 'no retry: explicit release is final for this attempt; later planning/abandon only',
      }
    }
    const history = Array.isArray(latest.ownershipHistory) ? latest.ownershipHistory : []
    if (history.some((entry) => entry && entry.action === 'cancel-unlaunched')) {
      return { required: false, kind: 'none', nextAction: recovery?.nextAction ?? 'terminal operator-cancelled unlaunched claim; normal scheduler policy may decide a fresh attempt' }
    }
    if (latest.owner === 'manual' && ['failed', 'interrupted', 'cancelled'].includes(String(latest.terminalOutcome)) && manualAttemptStarted(latest)) {
      return {
        required: true,
        kind: 'manual-ownership-choice',
        actions: [
          { method: 'agent.returnForRetry', args: { attemptId: latest.attemptId } },
          { method: 'agent.releaseWithoutRetry', args: { attemptId: latest.attemptId } },
          { method: 'agent.releaseOwnership', args: { attemptId: latest.attemptId } },
        ],
        nextAction: `manual attempt ${latest.attemptId} ended ${String(latest.terminalOutcome)} and remains held: explicit returnForRetry, releaseWithoutRetry or releaseOwnership (bounded reason required) is needed; never auto-retried`,
      }
    }
    return { required: false, kind: 'none', nextAction: recovery?.nextAction ?? 'none: terminal history/receipt immutable; later liveness or duplicate reports are ignored' }
  }
  return { required: false, kind: 'none', nextAction: 'no operator action derived from the retained attempt record' }
}

/** @param {Record<string, any>} attempt @returns {boolean} */
function manualAttemptStarted(attempt) {
  if (!isPlainObject(attempt)) return false
  if (attempt.owner !== 'manual') return true
  if (attempt.dispatchOutcome === 'accepted') return true
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  return nonEmpty(refs.turnId) && refs.turnId !== 'unknown'
}

/**
 * Operator-only ownership-audit stream for `mission.planDag`. One entry per
 * durable attempt in node order plus an explicit no-durable-attempt entry for
 * every plan node with no attempt. Pages are bounded (offset/limit) and always
 * report complete totals, truncation, nextOffset and the fact that more
 * authoritative records exist; omitted bodies are explicit. Workers/reviewers
 * never receive this operator projection.
 * @param {Record<string, any>} state
 * @param {{ operator?: boolean, offset?: number, limit?: number, includeEntries?: boolean, now?: number, recoveryMap?: Record<string, any>, stopGates?: Record<string, any>, legacyView?: Record<string, any> }} [options]
 */
export function planOwnershipAudit(state, options = {}) {
  const operator = options.operator !== false
  if (!operator) return { scope: 'own-attempts', available: false, reason: 'operator-only' }
  const plan = isPlainObject(state?.plan) ? state.plan : {}
  const log = Array.isArray(plan.attemptLog) ? plan.attemptLog : []
  const graphNodes = Array.isArray(plan.graph?.nodes) ? plan.graph.nodes.filter((node) => node && nonEmpty(node.id)) : []
  const nodeIds = []
  const seen = new Set()
  for (const node of graphNodes) {
    if (!seen.has(node.id)) { seen.add(node.id); nodeIds.push(node.id) }
  }
  const byMission = new Map()
  for (const attempt of log) {
    if (!isPlainObject(attempt) || !nonEmpty(attempt.missionId)) continue
    if (!byMission.has(attempt.missionId)) byMission.set(attempt.missionId, [])
    byMission.get(attempt.missionId).push(attempt)
    if (!seen.has(attempt.missionId)) { seen.add(attempt.missionId); nodeIds.push(attempt.missionId) }
  }
  /** @type {Array<{ type: 'attempt', missionId: string, attempt: Record<string, any>, isLatest: boolean, latest: Record<string, any> } | { type: 'node', missionId: string }>} */
  const descriptors = []
  for (const missionId of nodeIds) {
    const attempts = byMission.get(missionId) ?? []
    if (attempts.length === 0) {
      descriptors.push({ type: 'node', missionId })
      continue
    }
    const latest = attempts[attempts.length - 1]
    for (const attempt of attempts) descriptors.push({ type: 'attempt', missionId, attempt, isLatest: attempt === latest, latest })
  }
  const now = finite(options.now) ? Number(options.now) : undefined
  const totalNodes = nodeIds.length
  const totalAttempts = descriptors.filter((entry) => entry.type === 'attempt').length
  const totalActions = descriptors.reduce((sum, entry) => sum + (entry.type === 'attempt' ? planAttemptAuditActionCount(entry.attempt) : 0), 0)
  const total = descriptors.length
  const hasAttemptLedger = Array.isArray(plan.attemptLog)
  const base = {
    scope: 'operator',
    available: true,
    total,
    totalNodes,
    totalAttempts,
    totalActions,
    actionPreviewLimit: PLAN_AUDIT_ACTION_PREVIEW,
    authorityComplete: hasAttemptLedger,
    legacy: !hasAttemptLedger,
  }
  const includeEntries = options.includeEntries === true
  const rawOffset = Number(options.offset)
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  if (!includeEntries) {
    const omitted = total > 0
    return {
      ...base,
      offset: 0,
      limit: 0,
      entries: [],
      truncated: omitted,
      nextOffset: omitted ? 0 : null,
      omitted,
    }
  }
  const rawLimit = Number(options.limit)
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(PLAN_AUDIT_MAX_LIMIT, rawLimit) : PLAN_AUDIT_DEFAULT_LIMIT
  const page = descriptors.slice(offset, offset + limit)
  const context = {
    now,
    recoveryMap: options.recoveryMap ?? {},
    stopGates: options.stopGates ?? {},
    legacyView: options.legacyView ?? {},
  }
  const entries = page.map((descriptor) => {
    const missionId = descriptor.missionId
    const requiredOperatorAction = requiredOperatorActionForNode(state, missionId, context)
    if (descriptor.type === 'node') {
      const legacy = options.legacyView?.nodes?.[missionId] ?? null
      return {
        kind: 'node',
        nodeId: missionId,
        missionId,
        attemptId: null,
        state: 'no-durable-attempt',
        owner: null,
        currentOwner: null,
        provenance: legacy
          ? { label: legacy.label, classification: legacy.classification, unresolved: legacy.unresolved === true }
          : { label: 'no durable attempt', classification: 'unstarted' },
        planRevision: null,
        inputDigest: null,
        attemptsTotal: 0,
        requiredOperatorAction,
      }
    }
    const entry = planAttemptAuditEntry(descriptor.attempt, {
      now,
      actionOffset: 0,
      actionLimit: PLAN_AUDIT_ACTION_PREVIEW,
      actionMaxLimit: PLAN_AUDIT_ACTION_PREVIEW,
    })
    entry.isLatestForNode = descriptor.isLatest
    entry.node = {
      missionId,
      latestAttemptId: knownString(descriptor.latest.attemptId),
      currentOwner: knownString(descriptor.latest.owner),
      requiredOperatorAction,
    }
    if (descriptor.isLatest) entry.requiredOperatorAction = requiredOperatorAction
    return entry
  })
  const nextOffset = offset + entries.length < total ? offset + entries.length : null
  return {
    ...base,
    offset,
    limit,
    entries,
    truncated: offset + entries.length < total,
    nextOffset,
    omitted: false,
  }
}
