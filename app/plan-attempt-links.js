// #445: link operational attempt/turn/roster projections to the authoritative
// scheduler-owned plan attempt ledger and settle them in the same transaction.
// Bounded operational ledgers remain projections; the frozen attempt record is
// authoritative and first terminal settlement wins.
import {
  linkPlanAttemptRuntimeInState,
  planAttemptBoundToRosterRow,
  settlePlanAttemptFromOperationalInState,
} from '../domain/plan/attempts.js'
export { restoreClosedPlanAuthorityForOpenAttempts, restoreClosedPlanAuthorityForTargets } from './plan-cycle.js'

/**
 * #454: whether a roster row is tied to a durable plan attempt (stamped id or
 * active/fenced attempt runtime identity). Derived interrupt rows must not
 * copy the operator narrative for such plan-bound rows, including immediately
 * after the stop's durable fence has moved an un-stamped attempt to fenced.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function planBoundRosterRowForNarrative(state, row) {
  if (!row) return false
  return Boolean((typeof row.planAttemptId === 'string' && row.planAttemptId.length > 0) || planAttemptBoundToRosterRow(state?.plan, row, { includeFenced: true }))
}

/**
 * #454: derived interrupt input for one roster row: plan-bound rows get a
 * neutral outcome text, generic non-plan rows keep their historical reason.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} entry
 * @param {Record<string, any>} input
 */
export function derivedInterruptInputFor(state, entry, input) {
  return planBoundRosterRowForNarrative(state, entry)
    ? { ...input, reason: 'plan attempt stop recorded in the durable ownership audit' }
    : input
}

/**
 * #454 async helper for pre-interrupt activity request rows.
 * @param {any} tower
 * @param {Record<string, any>} input
 * @returns {Promise<boolean>}
 */
export async function isPlanBoundInterruptTarget(tower, input) {
  try {
    const state = await tower.load({ persist: false })
    const roster = Array.isArray(state?.roster) ? state.roster : []
    const row = roster.find((entry) => entry && (
      (input.agentId !== undefined && input.agentId !== null && String(entry.agentId) === String(input.agentId)) ||
      (input.to !== undefined && input.to !== null && entry.name === input.to)
    ))
    return planBoundRosterRowForNarrative(state, row)
  } catch {
    return false
  }
}

/**
 * Link a newly started operational attempt that carries a scheduler launch's
 * request token/action id to its durable plan attempt.
 * @param {Record<string, any>} state @param {Record<string, any>} record
 */
export function linkOperationalAttemptToPlan(state, record) {
  if (typeof record?.requestId !== 'string' || record.requestId.length === 0) return null
  return linkPlanAttemptRuntimeInState(state, {
    actionId: record.requestId,
    missionId: record.missionId,
    rosterName: record.rosterName,
    operationalAttemptId: record.attemptId,
    ...(typeof record.agentId === 'string' && record.agentId.length > 0 ? { agentId: record.agentId } : {}),
  })
}

/**
 * Attach the child agent id to an already linked scheduler plan attempt.
 * @param {Record<string, any>} state @param {Record<string, any>} attempt @param {Record<string, any>} input
 */
export function linkPlanAttemptChild(state, attempt, input) {
  if (typeof attempt?.planAttemptId !== 'string' || attempt.planAttemptId.length === 0) return null
  if (typeof input?.agentId !== 'string' || input.agentId.length === 0) return null
  return linkPlanAttemptRuntimeInState(state, {
    planAttemptId: attempt.planAttemptId,
    operationalAttemptId: attempt.attemptId,
    rosterName: attempt.rosterName,
    agentId: input.agentId,
  })
}

/**
 * Settle the linked durable plan attempt when its operational row ends.
 * @param {Record<string, any>} state @param {Record<string, any>} attempt @param {Record<string, any>} input @param {number} now
 */
export function settleOperationalPlanAttempt(state, attempt, input, now) {
  return settlePlanAttemptFromOperationalInState(state, attempt, {
    cause: input.cause,
    ...(typeof input.code === 'string' ? { code: input.code } : {}),
    ...(typeof (input.detail ?? input.message) === 'string' ? { detail: input.detail ?? input.message } : {}),
  }, now)
}
