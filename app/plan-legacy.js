// App-layer state-lock transaction for explicit legacy resolution (#452).
// Pure validation/transition lives in domain/plan/legacy.js; this module owns
// the single durable write, bounded actor-neutral advisory activity row,
// abandoned lifecycle event emission and idempotent duplicate no-op. It never
// calls the Host, launches, spawns, retries or mints attempts/owners/evidence.
// @ts-check
import { validateState } from '../domain/state.js'
import { PLAN_LEGACY_REF_MAX, resolveLegacyPlanNodeInState } from '../domain/plan/legacy.js'
import { planClockNow } from './plan-terminals.js'
import { restoreClosedPlanAuthority } from './plan-cycle.js'

/**
 * Bounded call/session reference recorded in the audited attestation. Supplied
 * non-empty refs are used verbatim; otherwise the operator's resolved agent id
 * or a deterministic per-mission reference is recorded, so every accepted
 * attestation carries one.
 * @param {{ missionId?: unknown, callRef?: unknown, actor?: any }} input
 * @returns {string}
 */
function legacyResolutionRef(input) {
  const supplied = typeof input.callRef === 'string' ? input.callRef.trim() : ''
  if (supplied.length > 0) return supplied.slice(0, PLAN_LEGACY_REF_MAX)
  const agentId = typeof input.actor?.agentId === 'string' && input.actor.agentId.length > 0 ? input.actor.agentId : ''
  const raw = agentId.length > 0 ? `operator:${agentId}` : `legacy-resolution:${String(input.missionId ?? 'unknown')}`
  return raw.length <= PLAN_LEGACY_REF_MAX ? raw : raw.slice(0, PLAN_LEGACY_REF_MAX)
}

/**
 * Apply one explicit tower-only legacy resolution under the state lock. Returns
 * the bounded receipt for the first accepted transition and the same receipt
 * with `duplicate:true`/`changed:false` for a same-outcome repeat (no second
 * write or activity row). Invalid/unauthorized/conflicting calls throw without
 * any state, revision or activity change. Never calls the Host.
 * @param {any} tower
 * @param {{ missionId: string, outcome: string, reason: string, callRef?: string, actor: any, at?: number }} input
 */
export async function resolvePlanLegacyNode(tower, input) {
  const at = Number.isFinite(input?.at) ? Number(input.at) : planClockNow(tower)
  const ref = legacyResolutionRef({ ...input, actor: input?.actor })
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: legacy resolutions append to the authoritative legacyResolutions
    // ledger. A closed cycle reloads its archived authority under the lock first.
    await restoreClosedPlanAuthority(tower, state, { now: at })
    const result = resolveLegacyPlanNodeInState(state, {
      missionId: input?.missionId,
      outcome: input?.outcome,
      actor: input?.actor,
      reason: input?.reason,
      ref,
      at,
      config: tower.config ?? {},
    })
    if (result.changed !== true) {
      const { events: _events, ...duplicate } = result
      return duplicate
    }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    // Activity is readable by every role, so this advisory row stays
    // actor/reason/callRef-neutral (ADR 0033 §7). The operator attestation lives
    // in the durable plan.legacyResolutions ledger and the tower read view.
    await tower.appendActivity({
      at,
      type: 'plan.ownership',
      missionId: result.missionId,
      text: `plan node ${result.missionId} legacy active-unowned record was explicitly resolved by a Tower operator as ${result.outcome}: node ${result.previousMissionStatus} -> ${result.missionStatus}; no attempt, owner, confirmed stop or Host launch was created`,
    }).catch(() => {})
    const { events, ...receipt } = result
    if (Array.isArray(events) && events.length > 0) {
      try {
        if (typeof tower.emitEvents === 'function') tower.emitEvents(events, { revision: state.revision, at })
      } catch {
        // events are an observation channel; the durable state is authoritative
      }
    }
    return receipt
  })
}
