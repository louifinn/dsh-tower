// App-layer state-lock transaction for explicit manual-attempt failure choices
// and release controls (#450). Pure validation/transition lives in
// domain/plan/choices.js; this module owns the single durable write, advisory
// activity row and idempotent duplicate no-op. Never calls the Host, spawns,
// completes, reviews, merges or changes plan/gate content.
// @ts-check
import { validateState } from '../domain/state.js'
import { PLAN_ATTEMPT_ID_MAX } from '../domain/plan/attempts.js'
import { applyManualOwnershipChoice as applyChoiceInState } from '../domain/plan/choices.js'
import { planClockNow } from './plan-terminals.js'
import { restoreClosedPlanAuthority } from './plan-cycle.js'

/**
 * Bounded call/session reference recorded in the audited ownership choice.
 * Caller-supplied non-empty refs are used verbatim; otherwise the operator's
 * resolved agent/session id or a deterministic per-attempt/action reference is
 * recorded, so every successful choice always carries one.
 * @param {{ action: string, attemptId: string, callRef?: unknown, actor?: any }} input
 * @returns {string}
 */
function choiceRef(input) {
  const supplied = typeof input.callRef === 'string' ? input.callRef.trim() : ''
  if (supplied.length > 0) return supplied.slice(0, PLAN_ATTEMPT_ID_MAX)
  const agentId = typeof input.actor?.agentId === 'string' && input.actor.agentId.length > 0 ? input.actor.agentId : ''
  const raw = agentId.length > 0 ? `operator:${agentId}` : `plan-choice:${input.action}:${input.attemptId}`
  return raw.length <= PLAN_ATTEMPT_ID_MAX ? raw : raw.slice(0, PLAN_ATTEMPT_ID_MAX)
}

/**
 * Apply one explicit ownership choice under the state lock. Returns the bounded
 * receipt for the first accepted transition and the same receipt with
 * `duplicate:true`/`changed:false` for an identical repeat (no second write,
 * activity row or launch). Conflicting/invalid/unauthorized calls throw without
 * any state/history/activity mutation and the facade returns a stable refusal.
 * @param {any} tower
 * @param {{ attemptId: string, action: string, reason: string, callRef?: string, actor: any, at?: number }} input
 */
export async function applyManualOwnershipChoice(tower, input) {
  const at = Number.isFinite(input?.at) ? Number(input.at) : planClockNow(tower)
  const ref = choiceRef({ ...input, actor: input?.actor })
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: an explicit choice targets an attempt in the authoritative ledger.
    // A closed cycle reloads its archived authority under the lock first; an
    // identical repeat returns its receipt without writing the reopened draft.
    await restoreClosedPlanAuthority(tower, state, { now: at })
    const result = applyChoiceInState(state, {
      attemptId: input?.attemptId,
      action: input?.action,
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
    // Activity is readable by every role (mission.get / roster / transcript),
    // so this advisory row never names the operator actor, role, callRef or
    // reason (#450 R489/F369-1). The operator audit lives in ownershipHistory.
    await tower.appendActivity({
      at,
      type: 'plan.ownership',
      missionId: result.missionId,
      text: `plan attempt ${result.attemptId} recorded explicit choice ${result.action}: owner ${result.previousOwner} -> ${result.owner}, state ${result.state}, node ${result.previousMissionStatus} -> ${result.missionStatus}; no Host launch was performed`,
    }).catch(() => {})
    return result
  })
}
