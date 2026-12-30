// #445: link operational attempt/turn/roster projections to the authoritative
// scheduler-owned plan attempt ledger and settle them in the same transaction.
// Bounded operational ledgers remain projections; the frozen attempt record is
// authoritative and first terminal settlement wins.
import {
  linkPlanAttemptRuntimeInState,
  settlePlanAttemptFromOperationalInState,
} from '../domain/plan/attempts.js'
export { restoreClosedPlanAuthorityForOpenAttempts, restoreClosedPlanAuthorityForTargets } from './plan-cycle.js'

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
