// #267 (ADR 0021): read-only doctor row for plan auto-review state.
//
// Reports a plan whose auto-review is enabled but has no review for the current
// revision, whose pass is stale relative to plan content, or whose review is
// parked needs-human/exhausted/rejected. Default off returns null so doctor
// output is unchanged when the feature is disabled. Never writes or throws.
// @ts-check
import { planReviewProjection } from '../domain/plan/review.js'

const CHECK_ID = 'plan-review'

/**
 * @param {any} state persisted Tower state
 * @param {any} config effective config
 * @returns {{ id: string, status: 'pass'|'warn', detail: string, action?: string } | null}
 */
export function planReviewCheck(state, config) {
  try {
    const projection = planReviewProjection(state ?? {}, config)
    if (!projection.enabled) return null
    const rev = `plan revision ${projection.revision}`
    if (projection.status === 'unreviewed') {
      return {
        id: CHECK_ID,
        status: 'warn',
        detail: `plan.autoReview is enabled but ${rev} has no review record yet`,
        action: 'the scheduler does not spawn under this revision until mission.requestPlanReview runs a reviewer round or hook into the Host runtime',
      }
    }
    if (projection.stale || projection.status === 'stale') {
      return {
        id: CHECK_ID,
        status: 'warn',
        detail: `plan.autoReview pass for ${rev} is stale relative to the current plan content`,
        action: 'a fresh bounded reviewer round is required before the next spawn; run mission.requestPlanReview or edit the plan through mission.hotEdit',
      }
    }
    if (projection.status === 'needs-human' || projection.status === 'exhausted' || projection.status === 'rejected') {
      return {
        id: CHECK_ID,
        status: 'warn',
        detail: `plan review for ${rev} is ${projection.status}${projection.waitingForHuman ? ', waiting for human' : ''}`,
        action: 'resolve the durable human decision with mission.revisePlan (pass, revise with edits, or reject); reviewer errors never auto-pass',
      }
    }
    return { id: CHECK_ID, status: 'pass', detail: `plan review for ${rev} is ${projection.status}` }
  } catch (error) {
    return { id: CHECK_ID, status: 'warn', detail: `plan review state could not be inspected: ${String(error?.message ?? error).slice(0, 200)}` }
  }
}
