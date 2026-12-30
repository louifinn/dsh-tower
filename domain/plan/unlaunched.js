// Explicit recovery of a proven never-launched scheduler claim (#451 F370-1).
//
// A crash after the durable claim/attempt write and before any Host launch left
// an active scheduler-owned attempt with no runtime identity. Generic verbs
// cannot bind it: takeover only makes it a manual-owned active orphan, interrupt
// needs a bound roster row, confirmStop needs a fenced bindable identity, and
// #450 choices refuse active attempts. This module provides the one explicit
// tower-operator-only resolution, allowed ONLY when durable write order proves
// no Host activation could have been requested (see
// `planAttemptNeverLaunchedEvidence`), including the absence of the durable
// Host activation-request intent marker written before any startActivation.
// In the real `beginAttempt`-before-`reserveRoster` window it also settles the
// one linked still-started operational row in the same draft (ended/cancelled,
// code never-launched) and persists the normalized settlement on the recorded
// ownership action (F370-6) so a later reaper cannot turn the proven
// never-launched claim into a crash death and duplicate replays stay identical
// after that ended operational row is pruned;
// no death notification, Host stop or roster transition is fabricated. It never
// launches, calls the Host, fabricates a runtime identity or revives/rewrites
// any non-active history.
// @ts-check
import { TowerToolError } from '../errors.js'
import { sanitizePlanAuditText } from './audit-text.js'
import { isTowerRole } from '../roles.js'
import {
  PLAN_ATTEMPT_ID_MAX,
  PLAN_ATTEMPT_UNLAUNCHED_ACTION,
  PLAN_ATTEMPT_VALUE_MAX,
} from './attempt-constants.js'
import { latestPlanAttempt, planAttemptById } from './attempts.js'
import { planAttemptLinkedOperationalAttempts, planAttemptNeverLaunchedEvidence } from './recovery.js'
import { arbitratePlanAttemptTerminalInState } from './terminals.js'

const ACTOR_MAX = 120
const UNLAUNCHED_TERMINAL_CODE = 'never-launched'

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
/** @param {string} text @param {number} max @returns {string} */
function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}
/**
 * @param {string} reason
 * @param {string} message
 * @param {Record<string, any>} [details]
 */
function refuse(reason, message, details = {}) {
  return new TowerToolError('invalid-transition', message, { details: { reason, ...details } })
}
/**
 * @param {string} reason
 * @param {string} message
 * @param {Record<string, any>} [details]
 */
function invalid(reason, message, details = {}) {
  return new TowerToolError('invalid-argument', message, { details: { reason, ...details } })
}
/** @param {any} actor @param {string} attemptId */
function requireOperator(actor, attemptId) {
  if (!isPlainObject(actor) || !isTowerRole(actor.role)) {
    const name = isPlainObject(actor) && nonEmpty(actor.name) ? String(actor.name) : 'caller'
    const role = isPlainObject(actor) && nonEmpty(actor.role) ? String(actor.role) : 'unknown'
    throw new TowerToolError(
      'not-authorized',
      `only an authorised Tower/human operator can cancel a proven never-launched scheduler claim for plan attempt ${attemptId}; ${name} (${role}) cannot return, release or rewrite ownership`,
      { details: { reason: 'plan-ownership-unauthorized', attemptId, actor: name, role } },
    )
  }
  return { actor: clip(nonEmpty(actor.name) ? actor.name : 'tower', ACTOR_MAX), role: String(actor.role) }
}
/** @param {Record<string, any>} attempt @returns {Record<string, any> | null} */
function recordedUnlaunchedCancel(attempt) {
  const history = Array.isArray(attempt?.ownershipHistory) ? attempt.ownershipHistory : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const action = history[index]
    if (action && action.action === PLAN_ATTEMPT_UNLAUNCHED_ACTION) return action
  }
  return null
}
/**
 * The normalized operational settlement persisted on the recorded
 * `cancel-unlaunched` ownership action (F370-6 R495), if any. It is read from
 * durable attempt history, never from the bounded operational ledger, so an
 * idempotent duplicate replay returns the identical settlement even after the
 * ended operational row has been pruned from `state.attempts`.
 * @param {Record<string, any>} action
 * @returns {{ attemptId: string, state: 'ended', cause: 'cancelled', code: string, endedAt: number } | null}
 */
function recordedOperationalSettlement(action) {
  const value = action?.operationalSettlement
  if (!isPlainObject(value)) return null
  if (
    typeof value.attemptId !== 'string' ||
    value.state !== 'ended' ||
    value.cause !== 'cancelled' ||
    value.code !== UNLAUNCHED_TERMINAL_CODE ||
    typeof value.endedAt !== 'number' ||
    !Number.isFinite(value.endedAt)
  ) {
    return null
  }
  return { attemptId: value.attemptId, state: 'ended', cause: 'cancelled', code: UNLAUNCHED_TERMINAL_CODE, endedAt: value.endedAt }
}
/**
 * Close one linked still-started operational row directly on the caller's
 * state draft: it never existed as a Host child, so it is truthfully ended as
 * `cancelled` (code never-launched) with no death notification, no Host stop,
 * no roster mutation and no fabricated runtime identity. Later reapers skip a
 * closed row, so the never-launched claim can never become a crash death.
 * @param {Record<string, any>} row @param {number} at @param {string} detail
 */
function closeNeverLaunchedOperationalRow(row, at, detail) {
  const startedAt = typeof row.startedAt === 'number' && Number.isFinite(row.startedAt) ? row.startedAt : at
  const endedAt = Math.max(at, startedAt)
  row.endedAt = endedAt
  row.at = endedAt
  row.state = 'ended'
  row.cause = 'cancelled'
  row.code = UNLAUNCHED_TERMINAL_CODE
  row.signal = null
  row.message = detail
  row.lastEvent = 'cancelled before any Host launch (never-launched operator recovery)'
  row.resumable = false
  row.remedy = 'the scheduler claim was proven never launched and was explicitly cancelled by a Tower operator; no child existed and no Host stop was requested; normal scheduler policy may decide a fresh attempt'
  row.partialOutputRef = null
}
/** @param {Record<string, any>} attempt @param {Record<string, any>} action @param {boolean} duplicate @param {boolean} changed */
function unlaunchedReceipt(attempt, action, duplicate, changed) {
  const receiptId = `plan-unlaunched-${attempt.seq}`
  const operationalSettlement = recordedOperationalSettlement(action)
  return {
    receiptId,
    kind: 'plan-attempt-cancel-unlaunched',
    action: PLAN_ATTEMPT_UNLAUNCHED_ACTION,
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    attemptRole: attempt.role,
    state: 'terminal',
    terminalOutcome: 'cancelled',
    previousState: 'active',
    owner: 'scheduler',
    previousOwner: 'scheduler',
    proof: action.proof,
    actor: action.actor,
    role: action.role,
    at: action.at,
    ref: action.ref,
    reason: action.reason,
    duplicate,
    changed,
    schedulerEligible: true,
    terminalReceiptId: isPlainObject(attempt.terminalReceipt) && nonEmpty(attempt.terminalReceipt.receiptId) ? attempt.terminalReceipt.receiptId : `plan-terminal-${attempt.seq}`,
    operationalSettlement,
    summary: duplicate
      ? `plan attempt ${attempt.attemptId} already recorded ${PLAN_ATTEMPT_UNLAUNCHED_ACTION} by ${action.actor} at ${action.at}; duplicate request changed nothing`
      : `plan attempt ${attempt.attemptId} was proven never launched (${action.proof}); explicit operator cancellation by ${action.actor} (${action.role}) recorded terminal cancelled — no Host launch was performed${operationalSettlement ? `; linked operational attempt ${operationalSettlement.attemptId} was settled ended/cancelled in the same transaction` : ''} and normal scheduler policy may decide a fresh attempt`,
  }
}

/**
 * Cancel one active scheduler-owned attempt that is PROVEN never to have
 * requested a Host launch. Caller holds the state lock and persists the same
 * draft only when `changed` is true. Returns the bounded receipt for the first
 * accepted transition and the same receipt with `duplicate:true`/`changed:false`
 * for an identical repeat; every invalid/unproven/unauthorized call throws
 * before mutating the draft.
 * @param {Record<string, any>} state
 * @param {{ attemptId: string, actor: any, reason: string, ref: string, at: number }} input
 * @returns {Record<string, any>}
 */
export function cancelUnlaunchedPlanAttemptInState(state, input) {
  const attemptId = bounded(input?.attemptId, PLAN_ATTEMPT_ID_MAX)
  if (!attemptId) throw invalid('attempt-id-invalid', 'cancelUnlaunchedAttempt requires a bounded attemptId; no state changed')
  const operator = requireOperator(input?.actor, attemptId)
  if (typeof input?.reason !== 'string' || input.reason.trim().length === 0) {
    throw invalid('operator-reason-required', `cancelling a never-launched scheduler claim ${attemptId} requires a non-empty bounded operator reason; no state, ownership history or activity changed`, { attemptId })
  }
  if (input.reason.trim().length > PLAN_ATTEMPT_VALUE_MAX) {
    throw invalid('operator-reason-too-long', `cancelUnlaunchedAttempt reason for ${attemptId} must be at most ${PLAN_ATTEMPT_VALUE_MAX} characters; no state changed`, { attemptId, max: PLAN_ATTEMPT_VALUE_MAX })
  }
  const reason = sanitizePlanAuditText(input.reason.trim(), PLAN_ATTEMPT_VALUE_MAX)
  const ref = bounded(input?.ref, PLAN_ATTEMPT_ID_MAX)
  if (!ref) throw invalid('operator-call-ref-invalid', `cancelUnlaunchedAttempt for ${attemptId} requires a bounded call reference; no state changed`, { attemptId })
  if (typeof input?.at !== 'number' || !Number.isFinite(input.at) || input.at < 0) {
    throw invalid('operator-decision-time-invalid', `cancelUnlaunchedAttempt for ${attemptId} requires a finite non-negative decision time; no state changed`, { attemptId })
  }
  const at = Number(input.at)
  if (!isPlainObject(state?.plan)) {
    throw refuse('plan-node-not-plan', `plan attempt ${attemptId} does not belong to a plan-bearing Tower state; cancelUnlaunchedAttempt applies only to plan-node scheduler claims. No state changed`, { attemptId })
  }
  const plan = state.plan
  const attempt = planAttemptById(plan, attemptId)
  if (!attempt) {
    throw refuse('plan-attempt-missing', `plan attempt ${attemptId} is not retained; cancelUnlaunchedAttempt refused and no state, history or activity changed`, { attemptId })
  }
  const existing = recordedUnlaunchedCancel(attempt)
  if (existing) {
    if (attempt.state === 'terminal' && attempt.terminalOutcome === 'cancelled') return unlaunchedReceipt(attempt, existing, true, false)
    throw refuse('plan-attempt-unlaunched-conflict', `plan attempt ${attemptId} carries an inconsistent recorded ${PLAN_ATTEMPT_UNLAUNCHED_ACTION} action; no state changed`, { attemptId, state: attempt.state })
  }
  if (attempt.state !== 'active') {
    throw refuse('plan-attempt-not-active', `plan attempt ${attemptId} on ${attempt.missionId} is ${attempt.state}${attempt.state === 'terminal' ? ` (${String(attempt.terminalOutcome)})` : ''}, not an active scheduler claim; cancelUnlaunchedAttempt refused and no state, history or activity changed`, { attemptId, missionId: attempt.missionId, state: attempt.state, owner: attempt.owner })
  }
  if (attempt.owner !== 'scheduler') {
    throw refuse('plan-attempt-not-scheduler-owned', `plan attempt ${attemptId} on ${attempt.missionId} is owned by ${attempt.owner}, not by a scheduler claim; cancelUnlaunchedAttempt refused and no state, history or activity changed — held manual attempts use the #450 choices/release controls`, { attemptId, missionId: attempt.missionId, owner: attempt.owner, state: attempt.state })
  }
  const latest = latestPlanAttempt(plan, attempt.missionId)
  if (!latest || latest.attemptId !== attempt.attemptId) {
    throw refuse('plan-attempt-stale', `plan attempt ${attemptId} is not the current attempt for ${attempt.missionId} (current: ${latest?.attemptId ?? 'none'}); cancelUnlaunchedAttempt refused and no state, history or activity changed`, { attemptId, missionId: attempt.missionId, currentAttemptId: latest?.attemptId ?? null })
  }
  const evidence = planAttemptNeverLaunchedEvidence(state, attempt)
  if (evidence.proven !== true) {
    throw refuse('plan-attempt-not-proven-unlaunched', `plan attempt ${attemptId} on ${attempt.missionId} is not a proven never-launched scheduler claim (${evidence.reason}); cancelUnlaunchedAttempt requires an active scheduler-owned attempt with no recorded runtime identity AND no durable Host activation-request intent AND either no linked operational attempt/roster reservation at all or a still-started operational attempt with no child id, no activation-request intent and no roster reservation — because a Host activation may have been requested, no state, history or activity changed. Keep the durable owner/attempt preserved and use fresh Host observation or the #449/#450 operator paths for identity-bound attempts`, { attemptId, missionId: attempt.missionId, action: PLAN_ATTEMPT_UNLAUNCHED_ACTION, proof: evidence.reason, owner: attempt.owner, state: attempt.state })
  }
  const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === attempt.missionId)
  if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${attempt.missionId}"`)
  if (!['planned', 'active', 'paused', 'blocked'].includes(String(mission.status))) {
    throw refuse('plan-node-ineligible', `mission ${attempt.missionId} is ${String(mission.status)}; cancelUnlaunchedAttempt is refused and no state, history or activity changed`, { attemptId, missionId: attempt.missionId, status: mission.status })
  }
  // F370-1 R492: when the crash window left a linked operational attempt row
  // (beginAttempt before reserveRoster), the same transaction must settle it.
  // The proof already established the exact shape; re-check closability before
  // any mutation so a concurrently-ended/bound row fails closed with no write.
  const linkedOperational = planAttemptLinkedOperationalAttempts(state, attempt)
  if (evidence.proof === 'operational-attempt-without-reservation') {
    const row = linkedOperational.length === 1 ? linkedOperational[0] : null
    if (!row || row.state !== 'started' || (row.endedAt !== undefined && row.endedAt !== null) || nonEmpty(row.agentId) || nonEmpty(row.cause) || nonEmpty(row.code)) {
      throw refuse('plan-attempt-unlaunched-settlement-refused', `plan attempt ${attemptId} has no uniquely closable linked never-launched operational attempt row to settle atomically; no state, history or activity changed`, { attemptId, linked: linkedOperational.length })
    }
  } else if (linkedOperational.length !== 0) {
    throw refuse('plan-attempt-unlaunched-settlement-refused', `plan attempt ${attemptId} unexpectedly has a linked operational attempt row; cancelUnlaunchedAttempt refused and no state, history or activity changed`, { attemptId, linked: linkedOperational.length })
  }
  /** @type {Record<string, any>} */
  const action = {
    action: PLAN_ATTEMPT_UNLAUNCHED_ACTION,
    owner: 'scheduler',
    previousOwner: 'scheduler',
    actor: operator.actor,
    role: operator.role,
    at,
    ref,
    reason,
    proof: evidence.proof,
  }
  const cancellationDetail = clip(`cancelled by explicit operator action before any Host launch: ${reason}`, PLAN_ATTEMPT_VALUE_MAX)
  const settled = arbitratePlanAttemptTerminalInState(state, {
    attemptId: attempt.attemptId,
    outcome: 'cancelled',
    at,
    terminalActor: operator.actor,
    terminalRole: operator.role,
    detail: cancellationDetail,
    code: UNLAUNCHED_TERMINAL_CODE,
    evidenceRefs: [`operator:${ref}`],
  })
  if (settled.changed !== true || settled.status !== 'terminalized') {
    throw refuse('plan-attempt-unlaunched-settlement-refused', `plan attempt ${attemptId} could not be settled as terminal cancelled (${String(settled.status)}); no state changed`, { attemptId, status: settled.status })
  }
  attempt.ownershipHistory.push(action)
  for (const row of linkedOperational) {
    closeNeverLaunchedOperationalRow(row, at, clip(`operator cancelled proven never-launched claim ${attempt.attemptId} before any Host launch: ${reason}`, 1000))
    // F370-6 R495: persist the normalized settlement facts on the recorded
    // ownership action itself, so duplicate replays stay identical after the
    // bounded operational ledger prunes this ended row.
    action.operationalSettlement = {
      attemptId: row.attemptId,
      state: 'ended',
      cause: 'cancelled',
      code: UNLAUNCHED_TERMINAL_CODE,
      endedAt: row.endedAt,
    }
  }
  if (linkedOperational.length > 0 && Array.isArray(state.attemptTokens)) {
    const settledOperationalIds = new Set(linkedOperational.map((row) => row.attemptId))
    for (const tokenRow of state.attemptTokens) {
      if (isPlainObject(tokenRow) && settledOperationalIds.has(tokenRow.attemptId)) tokenRow.state = 'ended'
    }
  }
  const scheduler = isPlainObject(state.scheduler) ? state.scheduler : null
  if (scheduler) {
    if (Array.isArray(scheduler.pending)) {
      scheduler.pending = scheduler.pending.filter((entry) => !(entry && entry.actionId === attempt.actionId))
    }
    if (Array.isArray(scheduler.running)) {
      scheduler.running = scheduler.running.filter((run) => !(run && (
        run.planAttemptId === attempt.attemptId ||
        (nonEmpty(attempt.actionId) && (run.actionId === attempt.actionId || run.attemptId === attempt.actionId))
      )))
    }
    if (Array.isArray(scheduler.attempts)) {
      for (const row of scheduler.attempts) {
        if (!row || !(row.attemptId === attempt.actionId || row.actionId === attempt.actionId || row.planAttemptId === attempt.attemptId)) continue
        if (row.state === 'pending' || row.state === 'started') {
          row.state = 'cancelled'
          row.endedAt = at
          row.cause = UNLAUNCHED_TERMINAL_CODE
          row.detail = clip(`operator cancelled proven never-launched scheduler claim ${attempt.attemptId} (${evidence.proof}); no Host launch`, 300)
        }
      }
    }
  }
  return unlaunchedReceipt(attempt, action, false, true)
}


