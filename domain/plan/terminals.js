// Fenced stop and terminal-write arbitration for durable plan attempts (#448).
//
// Pure domain: callers own the state lock, persistence and Host side effects.
// - Explicit stop: active -> fenced with an ordered fence record (authorised
//   operator actor/role, time, call/session/action ref, bounded reason,
//   previous -> new state/owner) and a durable Host-cancellation request intent.
//   Fenced is permanent; Host errors/timeouts/callbacks/restarts never unfence.
// - Terminal write: only the current owning, unfenced, active attempt may
//   commit completion, failure, interruption or cancellation. First write wins
//   and stores a receipt; identical repeats return that receipt with no write;
//   conflicting, stale or late submissions append bounded quarantine history
//   only and never touch mission/task/evidence/review/merge/ownership state.
// Confirmed-stop evidence and replacement eligibility belong to #449; manual
// failed/interrupted attempts stay owned and parked for explicit #450 choices.
// @ts-check
import { TowerToolError } from '../errors.js'
import { sanitizePlanAuditText } from './audit-text.js'
import { isTowerRole } from '../roles.js'
import {
  PLAN_ATTEMPT_CODE_MAX,
  PLAN_ATTEMPT_ID_MAX,
  PLAN_ATTEMPT_OWNERS,
  PLAN_ATTEMPT_QUARANTINE_KINDS,
  PLAN_ATTEMPT_TERMINAL_OUTCOMES,
  PLAN_ATTEMPT_TOKEN_MAX,
  PLAN_ATTEMPT_VALUE_MAX,
  PLAN_ATTEMPT_CANCELLATION_HOST_OUTCOMES,
} from './attempt-constants.js'
import {
  planAttemptById,
  planAttemptForAction,
  planAttemptLog,
  latestPlanAttempt,
} from './attempts.js'
import { confirmedStopRecordError, planAttemptHasConfirmedStop } from './confirmed-stop.js'
import { planAttemptOwnershipChoice } from './attempt-choices.js'

const SHA256_HEX = /^[0-9a-f]{64}$/
const RUNTIME_REF_UNKNOWN = 'unknown'
const ACTOR_MAX = 120
const ROLE_MAX = 80
const OUTCOME_TEXT_MAX = 120
const FENCE_KEYS = new Set(['action', 'actor', 'role', 'at', 'ref', 'reason', 'previousState', 'previousOwner', 'state', 'owner', 'cancellation'])
const INTENT_KEYS = new Set(['requested', 'at', 'ref'])
const CANCELLATION_KEYS = new Set(['intent', 'requested', 'at', 'ref', 'hostOutcome', 'hostRecordedAt', 'hostRef', 'hostCode'])
const RECEIPT_KEYS = new Set(['receiptId', 'attemptId', 'missionId', 'outcome', 'at', 'actor', 'role', 'planRevision', 'inputDigest', 'ownerAtTerminal', 'evidenceRefs', 'requestDigest', 'rawRequestDigest'])
const QUARANTINE_KEYS = new Set(['seq', 'at', 'kind', 'reportedOutcome', 'disposition', 'actor', 'role', 'ref', 'requestDigest', 'detail'])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}
/** @param {unknown} value @param {number} max @returns {string | null} */
function bounded(value, max) {
  return nonEmpty(value) && value.length <= max ? value : null
}
/** @param {unknown} value @param {number} max @returns {string} */
function clip(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}
/** @param {Record<string, any>} value @param {Set<string>} allowed @returns {string | null} */
function unexpectedKey(value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.has(key)) return key
  return null
}
/** @param {unknown} value @returns {value is number} */
function nonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** @param {Record<string, any>} intent @param {string} where @returns {string | null} */
function cancellationIntentError(intent, where) {
  if (!isPlainObject(intent)) return `${where} is not an object`
  const extra = unexpectedKey(intent, INTENT_KEYS)
  if (extra !== null) return `${where} has unexpected field ${extra}`
  if (intent.requested !== true) return `${where}.requested must be true`
  if (!nonNegative(intent.at)) return `${where}.at is invalid`
  if (bounded(intent.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is invalid`
  return null
}

/** @param {unknown} cancellation @param {string} where @returns {string | null} */
function cancellationError(cancellation, where) {
  if (!isPlainObject(cancellation)) return `${where} is not an object`
  const extra = unexpectedKey(cancellation, CANCELLATION_KEYS)
  if (extra !== null) return `${where} has unexpected field ${extra}`
  if (cancellation.intent !== 'host-cancel') return `${where}.intent must be host-cancel`
  if (cancellation.requested !== true) return `${where}.requested must be true`
  if (!nonNegative(cancellation.at)) return `${where}.at is invalid`
  if (bounded(cancellation.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is invalid`
  if (!PLAN_ATTEMPT_CANCELLATION_HOST_OUTCOMES.includes(cancellation.hostOutcome)) return `${where}.hostOutcome is invalid`
  if (cancellation.hostOutcome !== 'pending' && !nonNegative(cancellation.hostRecordedAt)) return `${where}.hostRecordedAt is required once the Host answered`
  if (cancellation.hostRecordedAt !== undefined && !nonNegative(cancellation.hostRecordedAt)) return `${where}.hostRecordedAt is invalid`
  if (cancellation.hostRef !== undefined && bounded(cancellation.hostRef, PLAN_ATTEMPT_TOKEN_MAX) === null) return `${where}.hostRef is invalid`
  if (cancellation.hostCode !== undefined && bounded(cancellation.hostCode, PLAN_ATTEMPT_CODE_MAX) === null) return `${where}.hostCode is invalid`
  return null
}

/** @param {unknown} fence @param {string} where @returns {string | null} */
function fenceError(fence, where) {
  if (!isPlainObject(fence)) return `${where} is not an object`
  const extra = unexpectedKey(fence, FENCE_KEYS)
  if (extra !== null) return `${where} has unexpected field ${extra}`
  if (fence.action !== 'fence') return `${where}.action must be fence`
  if (bounded(fence.actor, PLAN_ATTEMPT_ID_MAX) === null || fence.actor === 'scheduler') return `${where}.actor is invalid`
  if (typeof fence.role !== 'string' || !isTowerRole(fence.role)) return `${where}.role must be an authorised tower operator role`
  if (!nonNegative(fence.at)) return `${where}.at is invalid`
  if (bounded(fence.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.ref is invalid`
  if (fence.reason !== undefined && (typeof fence.reason !== 'string' || fence.reason.length === 0 || fence.reason.length > PLAN_ATTEMPT_VALUE_MAX)) return `${where}.reason is invalid`
  if (fence.previousState !== 'active') return `${where}.previousState must be active`
  if (!PLAN_ATTEMPT_OWNERS.includes(fence.previousOwner)) return `${where}.previousOwner is invalid`
  if (fence.state !== 'fenced') return `${where}.state must be fenced`
  if (fence.owner !== fence.previousOwner) return `${where}.owner must equal previousOwner: fencing revokes mutation rights without transferring ownership`
  return cancellationIntentError(fence.cancellation, `${where}.cancellation`)
}

/** @param {unknown} refs @param {string} where @returns {string | null} */
function evidenceRefsError(refs, where) {
  if (!Array.isArray(refs)) return `${where} is not an array`
  // #453: accepted evidence refs are retained complete. Only each opaque ref's
  // own bounded length is validated; there is no rolling count cap.
  for (let index = 0; index < refs.length; index += 1) {
    if (bounded(refs[index], PLAN_ATTEMPT_ID_MAX) === null) return `${where}[${index}] is invalid`
  }
  return null
}

/** @param {unknown} receipt @param {Record<string, any>} attempt @param {string} where @returns {string | null} */
function receiptError(receipt, attempt, where) {
  if (!isPlainObject(receipt)) return `${where} is not an object`
  const extra = unexpectedKey(receipt, RECEIPT_KEYS)
  if (extra !== null) return `${where} has unexpected field ${extra}`
  if (bounded(receipt.receiptId, PLAN_ATTEMPT_ID_MAX) === null) return `${where}.receiptId is invalid`
  if (receipt.attemptId !== attempt.attemptId) return `${where}.attemptId does not match the attempt`
  if (receipt.missionId !== attempt.missionId) return `${where}.missionId does not match the attempt`
  if (receipt.outcome !== attempt.terminalOutcome) return `${where}.outcome does not match the terminal outcome`
  if (receipt.at !== attempt.terminalAt) return `${where}.at does not match terminalAt`
  if (!PLAN_ATTEMPT_TERMINAL_OUTCOMES.includes(receipt.outcome)) return `${where}.outcome is invalid`
  if (bounded(receipt.actor, ACTOR_MAX) === null) return `${where}.actor is invalid`
  if (bounded(receipt.role, ROLE_MAX) === null) return `${where}.role is invalid`
  if (receipt.planRevision !== attempt.planRevision) return `${where}.planRevision does not match the attempt`
  if (receipt.inputDigest !== attempt.inputDigest) return `${where}.inputDigest does not match the attempt`
  if (!PLAN_ATTEMPT_OWNERS.includes(receipt.ownerAtTerminal)) return `${where}.ownerAtTerminal is invalid`
  if (receipt.ownerAtTerminal === 'manual' && receipt.outcome === 'completed' && attempt.owner !== 'scheduler') return `${where} manual completion must release ownership to the scheduler atomically`
  if (receipt.ownerAtTerminal === 'manual' && receipt.outcome !== 'completed' && attempt.owner !== 'manual' && !(attempt.owner === 'scheduler' && planAttemptOwnershipChoice(attempt) !== null)) return `${where} failed/interrupted manual attempt must keep manual ownership until an explicit audited choice releases it`
  if (receipt.evidenceRefs !== undefined) {
    const refProblem = evidenceRefsError(receipt.evidenceRefs, `${where}.evidenceRefs`)
    if (refProblem) return refProblem
  }
  if (receipt.requestDigest !== undefined && (typeof receipt.requestDigest !== 'string' || !SHA256_HEX.test(receipt.requestDigest))) return `${where}.requestDigest is not a SHA-256 hex digest`
  if (receipt.rawRequestDigest !== undefined && (typeof receipt.rawRequestDigest !== 'string' || !SHA256_HEX.test(receipt.rawRequestDigest))) return `${where}.rawRequestDigest is not a SHA-256 hex digest`
  return null
}

/** @param {unknown} quarantine @param {string} where @returns {string | null} */
function quarantineError(quarantine, where) {
  if (!Array.isArray(quarantine)) return `${where} is not an array`
  // #453: quarantine records are immutable authority and are never capped,
  // evicted or trimmed by count while the cycle is open or archived.
  for (let index = 0; index < quarantine.length; index += 1) {
    const entry = quarantine[index]
    const at = `${where}[${index}]`
    if (!isPlainObject(entry)) return `${at} is not an object`
    const extra = unexpectedKey(entry, QUARANTINE_KEYS)
    if (extra !== null) return `${at} has unexpected field ${extra}`
    if (entry.seq !== index + 1) return `${at}.seq must be the append sequence ${index + 1}`
    if (!nonNegative(entry.at)) return `${at}.at is invalid`
    if (!PLAN_ATTEMPT_QUARANTINE_KINDS.includes(entry.kind)) return `${at}.kind is invalid`
    if (bounded(entry.reportedOutcome, OUTCOME_TEXT_MAX) === null) return `${at}.reportedOutcome is invalid`
    if (entry.disposition !== 'quarantined') return `${at}.disposition must be quarantined`
    if (entry.actor !== undefined && bounded(entry.actor, ACTOR_MAX) === null) return `${at}.actor is invalid`
    if (entry.role !== undefined && bounded(entry.role, ROLE_MAX) === null) return `${at}.role is invalid`
    if (entry.ref !== undefined && bounded(entry.ref, PLAN_ATTEMPT_ID_MAX) === null) return `${at}.ref is invalid`
    if (entry.requestDigest !== undefined && (typeof entry.requestDigest !== 'string' || !SHA256_HEX.test(entry.requestDigest))) return `${at}.requestDigest is invalid`
    if (entry.detail !== undefined && (typeof entry.detail !== 'string' || entry.detail.length === 0 || entry.detail.length > PLAN_ATTEMPT_VALUE_MAX)) return `${at}.detail is invalid`
  }
  return null
}

/**
 * Validate the #448 authority fields of one attempt record (state-specific).
 * Legacy active/terminal records without these optional fields stay valid.
 * @param {Record<string, any>} attempt
 * @param {string} label
 * @returns {string | null}
 */
export function planAttemptAuthorityError(attempt, label) {
  const has = (key) => attempt[key] !== undefined
  if (attempt.state === 'active') {
    if (has('fence') || has('cancellation') || has('terminalReceipt') || has('confirmedStop')) return `${label} active attempt must not carry fence, cancellation, confirmed-stop or terminal receipt`
    if (has('quarantine') && (!Array.isArray(attempt.quarantine) || attempt.quarantine.length > 0)) return `${label} active attempt must not carry quarantine history`
    return null
  }
  if (attempt.state === 'fenced') {
    const fenceProblem = fenceError(attempt.fence, `${label}.fence`)
    if (fenceProblem) return fenceProblem
    const cancellationProblem = cancellationError(attempt.cancellation, `${label}.cancellation`)
    if (cancellationProblem) return cancellationProblem
    const releasedByChoice = attempt.fence.previousOwner === 'manual' && attempt.owner === 'scheduler' && planAttemptOwnershipChoice(attempt) !== null
    if (attempt.fence.previousOwner !== attempt.owner && !releasedByChoice) return `${label}.owner changed while fenced`
    if (releasedByChoice && !planAttemptHasConfirmedStop(attempt)) return `${label} fenced ownership can only be released by an explicit choice after confirmed stop`
    const confirmedProblem = confirmedStopRecordError(attempt, label)
    if (confirmedProblem) return confirmedProblem
    if (attempt.quarantine !== undefined) {
      const problem = quarantineError(attempt.quarantine, `${label}.quarantine`)
      if (problem) return problem
    }
    if (has('terminalReceipt')) return `${label} fenced attempt cannot carry a terminal receipt`
    return null
  }
  if (attempt.state === 'terminal') {
    if (has('fence') || has('cancellation') || has('confirmedStop')) return `${label} terminal attempt cannot leave or carry fence/confirmed-stop state`
    if (attempt.terminalReceipt !== undefined) {
      const problem = receiptError(attempt.terminalReceipt, attempt, `${label}.terminalReceipt`)
      if (problem) return problem
    }
    if (attempt.quarantine !== undefined) {
      const problem = quarantineError(attempt.quarantine, `${label}.quarantine`)
      if (problem) return problem
    }
    return null
  }
  return `${label}.state is invalid`
}

/** @param {Record<string, any>} attempt @returns {boolean} */
export function planAttemptStartedExecution(attempt) {
  if (!isPlainObject(attempt)) return false
  if (attempt.owner !== 'manual') return true
  if (attempt.dispatchOutcome === 'accepted') return true
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  return nonEmpty(refs.turnId) && refs.turnId !== RUNTIME_REF_UNKNOWN
}

/** @param {Record<string, any>} attempt @returns {string} */
export function planAttemptFenceReceiptId(attempt) {
  return `plan-fence-${attempt.seq}`
}

/** @param {Record<string, any>} attempt @returns {Record<string, any>} */
export function planAttemptFenceReceipt(attempt) {
  const fence = attempt.fence
  return {
    receiptId: planAttemptFenceReceiptId(attempt),
    kind: 'plan-attempt-fence',
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    state: 'fenced',
    previousState: fence.previousState,
    previousOwner: fence.previousOwner,
    owner: fence.owner,
    actor: fence.actor,
    role: fence.role,
    at: fence.at,
    ref: fence.ref,
    ...(fence.reason !== undefined ? { reason: fence.reason } : {}),
    cancellation: { requested: true, at: fence.cancellation.at, ref: fence.cancellation.ref },
  }
}

/** @param {Record<string, any>} attempt @returns {Record<string, any> | null} */
export function planAttemptTerminalReceipt(attempt) {
  if (!isPlainObject(attempt) || attempt.terminalOutcome === 'unknown' || attempt.terminalAt === 'unknown') return null
  if (isPlainObject(attempt.terminalReceipt)) return structuredClone(attempt.terminalReceipt)
  return {
    receiptId: `plan-terminal-${attempt.seq}`,
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    outcome: attempt.terminalOutcome,
    at: attempt.terminalAt,
    actor: attempt.owner === 'manual' ? 'system' : 'scheduler',
    role: attempt.owner === 'manual' ? 'manual' : 'scheduler',
    planRevision: attempt.planRevision,
    inputDigest: attempt.inputDigest,
    ownerAtTerminal: attempt.owner,
    evidenceRefs: [],
  }
}

/** @param {Record<string, any>} state @param {string} missionId @param {Record<string, any>} attempt @returns {Record<string, any> | null} */
function currentNonTerminalAttempt(state, missionId, attempt) {
  const log = planAttemptLog(state?.plan)
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const candidate = log[index]
    if (!candidate || candidate.missionId !== missionId) continue
    return candidate.state === 'active' || candidate.state === 'fenced' ? candidate : null
  }
  return null
}

/** @param {unknown} actor @param {string} action @param {string} missionId @returns {{ actor: string, role: string }} */
function requireOperator(actor, action, missionId) {
  if (!isPlainObject(actor) || !isTowerRole(actor.role)) {
    const name = isPlainObject(actor) && nonEmpty(actor.name) ? String(actor.name) : 'caller'
    const role = isPlainObject(actor) && nonEmpty(actor.role) ? String(actor.role) : 'unknown'
    throw new TowerToolError('not-authorized', `only an authorised Tower/human operator can ${action} a plan attempt on ${missionId}; ${name} (${role}) cannot fence, stop or release ownership`, { details: { reason: 'plan-fence-unauthorized', missionId, actor: name, role } })
  }
  return { actor: clip(nonEmpty(actor.name) ? actor.name : 'tower', ACTOR_MAX), role: String(actor.role) }
}

/**
 * Explicit stop: persist the durable fence and cancellation-request intent in
 * the caller's state draft. Caller must persist the SAME draft under the state
 * lock before making any Host cancellation call. A repeat stop on an already
 * fenced attempt returns the existing receipt without a write/audit/action;
 * a terminal attempt can never be fenced.
 * @param {Record<string, any>} state
 * @param {{ attemptId: string, actor: any, ref: string, at: number, reason?: string }} input
 * @returns {{ attempt: Record<string, any>, changed: boolean, duplicate: boolean, receipt: Record<string, any> }}
 */
export function fencePlanAttemptInState(state, input) {
  if (!isPlainObject(state?.plan)) throw new TypeError('fencePlanAttemptInState requires plan state')
  const attemptId = bounded(input?.attemptId, PLAN_ATTEMPT_ID_MAX)
  if (!attemptId) throw new TypeError('fencePlanAttemptInState requires a bounded attemptId')
  const actor = requireOperator(input?.actor, 'fence', String(planAttemptById(state.plan, attemptId)?.missionId ?? 'unknown'))
  const ref = bounded(input?.ref, PLAN_ATTEMPT_ID_MAX)
  if (!ref) throw new TypeError('fencePlanAttemptInState requires a bounded call/session/action reference')
  if (!nonNegative(input?.at)) throw new TypeError('fencePlanAttemptInState requires a finite non-negative fence time')
  const attempt = planAttemptById(state.plan, attemptId)
  if (!attempt) {
    throw new TowerToolError('invalid-transition', `plan attempt ${attemptId} is not retained; nothing can be fenced`, { details: { reason: 'plan-attempt-missing', attemptId } })
  }
  if (attempt.state === 'fenced') {
    return { attempt, changed: false, duplicate: true, receipt: planAttemptFenceReceipt(attempt) }
  }
  if (attempt.state === 'terminal') {
    throw new TowerToolError('invalid-transition', `plan attempt ${attemptId} is already terminal (${String(attempt.terminalOutcome)}); a terminal record is immutable and can never be fenced`, { details: { reason: 'plan-attempt-terminal', attemptId, outcome: attempt.terminalOutcome, receipt: planAttemptTerminalReceipt(attempt) } })
  }
  const current = currentNonTerminalAttempt(state, attempt.missionId, attempt)
  if (!current || current.attemptId !== attempt.attemptId || attempt.state !== 'active') {
    throw new TowerToolError('invalid-transition', `plan attempt ${attemptId} is not the current live owning attempt for ${attempt.missionId}; only that attempt can be fenced`, { details: { reason: 'plan-attempt-not-current', attemptId, missionId: attempt.missionId, currentAttemptId: current?.attemptId ?? null } })
  }
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? sanitizePlanAuditText(input.reason.trim(), PLAN_ATTEMPT_VALUE_MAX) : undefined
  const at = Number(input.at)
  const intent = { requested: true, at, ref }
  attempt.state = 'fenced'
  attempt.fence = {
    action: 'fence',
    actor: actor.actor,
    role: actor.role,
    at,
    ref,
    ...(reason !== undefined ? { reason } : {}),
    previousState: 'active',
    previousOwner: attempt.owner,
    state: 'fenced',
    owner: attempt.owner,
    cancellation: { ...intent },
  }
  attempt.cancellation = { intent: 'host-cancel', requested: true, at, ref, hostOutcome: 'pending' }
  return { attempt, changed: true, duplicate: false, receipt: planAttemptFenceReceipt(attempt) }
}

/**
 * Record the Host cancellation call outcome after the fence committed. Never
 * changes the attempt state, owner, frozen input or fence record; only the
 * first recorded Host outcome is kept (explicit unknown when unobservable).
 * @param {Record<string, any>} state
 * @param {{ attemptId: string, hostOutcome: 'pending'|'requested'|'error'|'timeout'|'unknown', at: number, hostRef?: string, hostCode?: string }} input
 * @returns {{ attempt: Record<string, any> | null, changed: boolean }}
 */
export function recordPlanAttemptCancellationOutcomeInState(state, input) {
  const attempt = planAttemptById(state?.plan, input?.attemptId)
  if (!attempt || attempt.state !== 'fenced' || !isPlainObject(attempt.cancellation)) return { attempt: attempt ?? null, changed: false }
  // A late callback/error after the first outcome, after confirmed stop or
  // after a restart is reconciliation detail only and never mutates the frozen
  // fence/confirmed-stop history.
  if (attempt.cancellation.hostOutcome !== 'pending' || planAttemptHasConfirmedStop(attempt)) return { attempt, changed: false }
  const outcome = PLAN_ATTEMPT_CANCELLATION_HOST_OUTCOMES.includes(input.hostOutcome) ? input.hostOutcome : 'unknown'
  if (!nonNegative(input.at)) return { attempt, changed: false }
  attempt.cancellation.hostOutcome = outcome
  attempt.cancellation.hostRecordedAt = Number(input.at)
  if (bounded(input.hostRef, PLAN_ATTEMPT_TOKEN_MAX)) attempt.cancellation.hostRef = input.hostRef
  if (bounded(input.hostCode, PLAN_ATTEMPT_CODE_MAX)) attempt.cancellation.hostCode = input.hostCode
  return { attempt, changed: true }
}

/**
 * Append one immutable quarantine record to a fenced or terminal attempt.
 * Active attempts are never quarantined (their accepted terminal write is the
 * authority). Identical repeats are deduplicated and never create a second
 * audit entry. Records are bounded metadata only: no raw reports/prompts/output.
 * @param {Record<string, any>} state
 * @param {string} attemptId
 * @param {{ kind?: string, reportedOutcome?: string, at: number, actor?: string, role?: string, ref?: string, requestDigest?: string, detail?: string }} input
 * @returns {{ attempt: Record<string, any> | null, changed: boolean, duplicate: boolean, record: Record<string, any> | null }}
 */
export function appendPlanAttemptQuarantineInState(state, attemptId, input) {
  const attempt = planAttemptById(state?.plan, attemptId)
  if (!attempt || (attempt.state !== 'fenced' && attempt.state !== 'terminal')) return { attempt: attempt ?? null, changed: false, duplicate: false, record: null }
  const existing = Array.isArray(attempt.quarantine) ? attempt.quarantine : []
  const kind = PLAN_ATTEMPT_QUARANTINE_KINDS.includes(String(input?.kind ?? '')) ? String(input.kind) : 'stale-or-non-owning'
  const reportedOutcome = clip(nonEmpty(input?.reportedOutcome) ? input.reportedOutcome : 'unknown', OUTCOME_TEXT_MAX)
  const actor = nonEmpty(input?.actor) ? clip(String(input.actor), ACTOR_MAX) : undefined
  const role = nonEmpty(input?.role) ? clip(String(input.role), ROLE_MAX) : undefined
  const ref = bounded(input?.ref, PLAN_ATTEMPT_ID_MAX) ?? undefined
  const requestDigest = typeof input?.requestDigest === 'string' && SHA256_HEX.test(input.requestDigest) ? input.requestDigest : undefined
  const detail = nonEmpty(input?.detail) ? sanitizePlanAuditText(input.detail, PLAN_ATTEMPT_VALUE_MAX) : undefined
  const same = existing.find((entry) => entry.kind === kind && entry.reportedOutcome === reportedOutcome && entry.actor === actor && entry.ref === ref && entry.requestDigest === requestDigest)
  if (same) return { attempt, changed: false, duplicate: true, record: same }
  // #453: no count cap. Every distinct late/conflicting record is appended and
  // retained as authority for the whole open cycle and its archive.
  const record = {
    seq: existing.length + 1,
    at: nonNegative(input?.at) ? Number(input.at) : 0,
    kind,
    reportedOutcome,
    disposition: 'quarantined',
    ...(actor !== undefined ? { actor } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(ref !== undefined ? { ref } : {}),
    ...(requestDigest !== undefined ? { requestDigest } : {}),
    ...(detail !== undefined ? { detail } : {}),
  }
  attempt.quarantine = [...existing, record]
  return { attempt, changed: true, duplicate: false, record }
}

/** @param {string} outcome @param {string} attemptRole @returns {string} */
function defaultQuarantineKind(outcome, attemptRole) {
  if (attemptRole === 'reviewer') return 'late-review-verdict'
  if (outcome === 'completed') return 'late-completion'
  if (outcome === 'interrupted') return 'late-interruption'
  if (outcome === 'cancelled') return 'late-cancellation'
  return 'late-failure'
}

/**
 * First-wins terminal arbitration for one durable attempt. Caller holds the
 * state lock, persists the draft when `changed` or `mutated` is true, and
 * applies/rejects the surrounding node lifecycle on the returned `status`:
 * - `terminalized`: first accepted write; outcome/terminalAt/receipt (actor,
 *   ownerAtTerminal, attempt-bound evidence refs) recorded atomically. A manual
 *   completion releases ownership to the scheduler in the same draft.
 * - `duplicate`: identical repeat; no write, audit, evidence or action.
 * - `quarantined` / `conflict` / `stale`: rejected; only immutable quarantine
 *   history on the old fenced/terminal attempt may be appended (`mutated`).
 * - `missing`: no durable attempt resolved.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} input may carry `requestDigest` (normalized payload digest) and `rawRequestDigest` (raw submission digest for reviewer idempotency)
 * @returns {{ attempt: Record<string, any> | null, changed: boolean, mutated?: boolean, status: string, receipt?: Record<string, any> | null, record?: Record<string, any> | null }}
 */
export function arbitratePlanAttemptTerminalInState(state, input) {
  const plan = state?.plan
  if (!isPlainObject(plan)) return { attempt: null, changed: false, status: 'missing' }
  /** @type {Record<string, any> | null} */
  let attempt = null
  if (nonEmpty(input?.attemptId)) attempt = planAttemptById(plan, input.attemptId)
  else if (nonEmpty(input?.actionId)) attempt = planAttemptForAction(plan, { actionId: input.actionId, missionId: input.missionId, role: input.role })
  else if (input?.latest === true) attempt = latestPlanAttempt(plan, input.missionId ?? '', input.role !== undefined ? { role: input.role } : {})
  if (!attempt) {
    if (nonEmpty(input?.missionId)) {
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
  if (!attempt) return { attempt: null, changed: false, status: 'missing' }
  if (!PLAN_ATTEMPT_TERMINAL_OUTCOMES.includes(String(input.outcome))) {
    throw new TypeError(`plan attempt terminal outcome must be one of ${PLAN_ATTEMPT_TERMINAL_OUTCOMES.join('|')}`)
  }
  if (!nonNegative(input.at)) throw new TypeError('plan attempt terminal time must be a finite non-negative number')
  const at = Number(input.at)
  const actor = clip(nonEmpty(input.terminalActor) ? input.terminalActor : (nonEmpty(attempt.runtimeRefs?.rosterName) && attempt.runtimeRefs.rosterName !== RUNTIME_REF_UNKNOWN ? attempt.runtimeRefs.rosterName : attempt.owner === 'manual' ? 'system' : 'scheduler'), ACTOR_MAX)
  const actorRole = clip(nonEmpty(input.terminalRole) ? input.terminalRole : (actor === 'scheduler' ? 'scheduler' : attempt.role), ROLE_MAX)
  if (attempt.state === 'fenced') {
    const quarantined = appendPlanAttemptQuarantineInState(state, attempt.attemptId, {
      kind: input.quarantineKind ?? defaultQuarantineKind(String(input.outcome), attempt.role),
      reportedOutcome: String(input.outcome),
      at: nonNegative(input.quarantinedAt) ? Number(input.quarantinedAt) : at,
      actor,
      role: actorRole,
      ...(nonEmpty(input.ref) ? { ref: input.ref } : {}),
      ...(typeof input.requestDigest === 'string' ? { requestDigest: input.requestDigest } : {}),
      ...(nonEmpty(input.quarantineDetail) ? { detail: input.quarantineDetail } : {}),
    })
    return { attempt, changed: false, mutated: quarantined.changed, status: 'quarantined', record: quarantined.record, receipt: planAttemptFenceReceipt(attempt) }
  }
  if (attempt.state === 'terminal') {
    const existing = isPlainObject(attempt.terminalReceipt) ? attempt.terminalReceipt : null
    const sameOutcome = attempt.terminalOutcome === input.outcome
    const storedDigest = existing?.requestDigest
    const rawOk = !existing?.rawRequestDigest || !nonEmpty(input.rawRequestDigest) || existing.rawRequestDigest === input.rawRequestDigest
    const digestOk = (!storedDigest || !nonEmpty(input.requestDigest) || storedDigest === input.requestDigest) && rawOk
    if (sameOutcome && digestOk) return { attempt, changed: false, status: 'duplicate', receipt: planAttemptTerminalReceipt(attempt) }
    const quarantined = appendPlanAttemptQuarantineInState(state, attempt.attemptId, {
      kind: 'conflicting-terminal',
      reportedOutcome: String(input.outcome),
      at: at,
      actor,
      role: actorRole,
      ...(nonEmpty(input.ref) ? { ref: input.ref } : {}),
      ...(typeof input.requestDigest === 'string' ? { requestDigest: input.requestDigest } : {}),
      ...(nonEmpty(input.quarantineDetail) ? { detail: input.quarantineDetail } : {}),
    })
    return { attempt, changed: false, mutated: quarantined.changed, status: 'conflict', record: quarantined.record, receipt: planAttemptTerminalReceipt(attempt) }
  }
  if (attempt.state !== 'active') return { attempt, changed: false, status: 'stale' }
  const current = currentNonTerminalAttempt(state, attempt.missionId, attempt)
  if (!current || current.attemptId !== attempt.attemptId) return { attempt, changed: false, status: 'stale' }
  const ownerAtTerminal = attempt.owner
  // #453: accepted evidence links are retained complete; never slice to a cap.
  const evidenceRefs = Array.isArray(input.evidenceRefs) ? input.evidenceRefs.filter((entry) => bounded(entry, PLAN_ATTEMPT_ID_MAX)) : []
  const receipt = {
    receiptId: `plan-terminal-${attempt.seq}`,
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    outcome: String(input.outcome),
    at,
    actor,
    role: actorRole,
    planRevision: attempt.planRevision,
    inputDigest: attempt.inputDigest,
    ownerAtTerminal,
    evidenceRefs,
    ...(typeof input.requestDigest === 'string' && SHA256_HEX.test(input.requestDigest) ? { requestDigest: input.requestDigest } : {}),
    ...(typeof input.rawRequestDigest === 'string' && SHA256_HEX.test(input.rawRequestDigest) ? { rawRequestDigest: input.rawRequestDigest } : {}),
  }
  attempt.state = 'terminal'
  attempt.terminalOutcome = String(input.outcome)
  attempt.terminalAt = at
  if (nonEmpty(input.detail)) attempt.terminalDetail = sanitizePlanAuditText(input.detail, PLAN_ATTEMPT_VALUE_MAX)
  if (nonEmpty(input.code)) attempt.terminalCode = sanitizePlanAuditText(input.code, PLAN_ATTEMPT_CODE_MAX)
  if (input.dispatchOutcome === 'failed') attempt.dispatchOutcome = 'failed'
  attempt.terminalReceipt = receipt
  if (outcomeIsCompleted(input.outcome) && ownerAtTerminal === 'manual') {
    attempt.ownershipHistory.push({
      action: 'release',
      owner: 'scheduler',
      previousOwner: 'manual',
      actor: 'scheduler',
      role: 'scheduler',
      at,
      ref: `terminal:${attempt.attemptId}`,
      reason: 'manual ownership returned to the scheduler after accepted completion',
    })
    attempt.owner = 'scheduler'
  }
  // #448: a non-completed manual outcome keeps owner manual and gets no
  // release action. Existing mission failure/death policy is left intact (for
  // example unexpected death blocks with worker-died); the scheduler's
  // unresolvedManualPlanHold gate keeps the node visibly parked with
  // manual-attempt-held attention and never auto-retries it (#450 chooses).
  return { attempt, changed: true, mutated: true, status: 'terminalized', receipt }
}

/** @param {unknown} outcome @returns {boolean} */
function outcomeIsCompleted(outcome) {
  return outcome === 'completed'
}
