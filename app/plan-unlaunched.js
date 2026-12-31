// App-layer state-lock transaction for explicit recovery of a proven
// never-launched scheduler claim (#451 F370-1). Pure validation/transition
// lives in domain/plan/unlaunched.js; this module owns the single durable
// write, bounded operator audit action, advisory actor-neutral activity row and
// idempotent duplicate no-op. The domain transition also atomically settles a
// linked still-started operational attempt row from the real beginAttempt
// window (ended/cancelled, code never-launched) without any death notification.
// It never calls the Host, launches, spawns or changes plan/gate content.
// @ts-check
import { validateState } from '../domain/state.js'
import { PLAN_ATTEMPT_ID_MAX } from '../domain/plan/attempts.js'
import { cancelUnlaunchedPlanAttemptInState } from '../domain/plan/unlaunched.js'
import { planClockNow } from './plan-terminals.js'
import { restoreClosedPlanAuthority } from './plan-cycle.js'

/**
 * @param {{ attemptId: string, callRef?: unknown, actor?: any }} input
 * @returns {string}
 */
function unlaunchedRef(input) {
  const supplied = typeof input.callRef === 'string' ? input.callRef.trim() : ''
  if (supplied.length > 0) return supplied.slice(0, PLAN_ATTEMPT_ID_MAX)
  const agentId = typeof input.actor?.agentId === 'string' && input.actor.agentId.length > 0 ? input.actor.agentId : ''
  const raw = agentId.length > 0 ? `operator:${agentId}` : `plan-unlaunched:${input.attemptId}`
  return raw.length <= PLAN_ATTEMPT_ID_MAX ? raw : raw.slice(0, PLAN_ATTEMPT_ID_MAX)
}

/**
 * Apply one explicit tower-only cancellation under the state lock. Returns the
 * bounded receipt for the first accepted transition and the same receipt with
 * `duplicate:true`/`changed:false` for an identical repeat (no second write or
 * activity row). Unproven/invalid/unauthorized calls throw without mutation.
 * @param {any} tower
 * @param {{ attemptId: string, reason: string, callRef?: string, actor: any, at?: number }} input
 */
export async function cancelUnlaunchedPlanAttempt(tower, input) {
  const at = Number.isFinite(input?.at) ? Number(input.at) : planClockNow(tower)
  const ref = unlaunchedRef({ ...input, actor: input?.actor })
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: an explicit cancellation appends to the authenticated attempt
    // ledger; a closed cycle reloads its archived authority under the lock first.
    await restoreClosedPlanAuthority(tower, state, { now: at })
    const result = cancelUnlaunchedPlanAttemptInState(state, {
      attemptId: input?.attemptId,
      actor: input?.actor,
      reason: input?.reason,
      ref,
      at,
    })
    if (result.changed !== true) return result
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at,
      type: 'plan.ownership',
      missionId: result.missionId,
      text: `plan attempt ${result.attemptId} was proven never launched (${result.proof}) and explicitly cancelled by a Tower operator; terminal cancelled, no Host launch was performed; normal scheduler policy may decide a fresh attempt`,
    }).catch(() => {})
    return result
  })
}
