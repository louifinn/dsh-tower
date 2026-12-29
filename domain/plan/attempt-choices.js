// Pure predicates over durable plan-attempt ownership choices (#450).
//
// Kept dependency-free (only the shared attempt vocabulary) so ownership,
// scheduling, validation and role-projected read modules can share the same
// interpretation without module cycles. A held manual attempt receives at most
// one explicit choice action appended to its append-only ownershipHistory.
// @ts-check
import { PLAN_ATTEMPT_OWNERSHIP_CHOICES } from './attempt-constants.js'

/** @param {unknown} action @returns {boolean} */
export function isPlanOwnershipChoiceAction(action) {
  return typeof action === 'string' && PLAN_ATTEMPT_OWNERSHIP_CHOICES.includes(action)
}

/**
 * The explicit operator choice recorded on one attempt, if any. History is
 * append-only and at most one choice is valid; the last choice action wins for
 * defensive readers of legacy/corrupt-looking drafts (validation rejects two).
 * @param {Record<string, any> | null | undefined} attempt
 * @returns {Record<string, any> | null}
 */
export function planAttemptOwnershipChoice(attempt) {
  if (!attempt || !Array.isArray(attempt.ownershipHistory)) return null
  for (let index = attempt.ownershipHistory.length - 1; index >= 0; index -= 1) {
    const action = attempt.ownershipHistory[index]
    if (action && isPlanOwnershipChoiceAction(action.action)) return action
  }
  return null
}

/** @param {Record<string, any> | null | undefined} attempt @returns {boolean} */
export function planAttemptReturnedForRetry(attempt) {
  return planAttemptOwnershipChoice(attempt)?.action === 'return-for-retry'
}

/**
 * Non-retry release disposition of an attempt (release-without-retry parks the
 * node; release-ownership clears only the claim label). Both are durable
 * barriers against automatic scheduler retry of the same node until an explicit
 * newer attempt exists.
 * @param {Record<string, any> | null | undefined} attempt
 * @returns {'release-without-retry' | 'release-ownership' | null}
 */
export function planAttemptReleaseChoice(attempt) {
  const action = planAttemptOwnershipChoice(attempt)?.action
  return action === 'release-without-retry' || action === 'release-ownership' ? action : null
}

/** @param {Record<string, any> | null | undefined} attempt @returns {boolean} */
export function planAttemptReleasedByChoice(attempt) {
  return isPlanOwnershipChoiceAction(planAttemptOwnershipChoice(attempt)?.action)
}
