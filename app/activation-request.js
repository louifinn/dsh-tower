// #451 F370-5: durable Host activation-request intent write-ahead.
//
// A roster reservation alone does not prove that no Host activation was
// requested: refusal rollback releases the reserved row before the attempt is
// closed, and the Host call itself may have been in flight. This writer records
// a bounded finite timestamp on the operational attempt row (`state.attempts`)
// in ONE durable state transaction BEFORE any `startActivation` call. The row
// is never pruned while still `started`, and the marker survives roster
// rollback, so the never-launched proof can fail closed whenever intent exists.
// It is only written for an open, childless operational attempt owned by this
// spawn attempt; it never launches, stops or fabricates a runtime identity.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { ATTEMPT_STATE } from '../domain/vocabulary.js'

/** Durable marker field name on an operational attempt row. */
export const ACTIVATION_REQUEST_FIELD = 'activationRequestedAt'
const DEFAULT_ACTIVATION_TIMEOUT_MS = 12000

/**
 * Persist the activation-request intent marker for one open operational
 * attempt. Must complete (and validate) before the caller invokes any Host
 * `startActivation`. A repeat call on the same already-marked open row is an
 * idempotent no-op; malformed existing values and missing/ended/bound rows
 * fail closed with no write and no Host call.
 *
 * @param {any} tower
 * @param {{ attemptId: string, missionId?: string, rosterName?: string, timeoutMs?: number }} input
 * @returns {Promise<{ attemptId: string, activationRequestedAt: number, recorded: boolean }>}
 */
export async function recordActivationRequest(tower, input) {
  const attemptId = typeof input?.attemptId === 'string' ? input.attemptId : ''
  if (attemptId.length === 0) {
    throw new TowerToolError('invalid-argument', 'recordActivationRequest requires the operational attemptId; no Host activation was requested')
  }
  const timeoutMs = Number.isFinite(input?.timeoutMs) && Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : DEFAULT_ACTIVATION_TIMEOUT_MS
  /** @type {any} */
  let timer = null
  try {
    return await Promise.race([
      tower.withStateLock(async (_paths, held) => {
        const state = await tower.load()
        const attempt = (Array.isArray(state.attempts) ? state.attempts : []).find((row) => row && row.attemptId === attemptId)
        if (!attempt || attempt.state !== ATTEMPT_STATE.started) {
          throw new TowerToolError('invalid-transition', `cannot record Host activation intent for attempt ${attemptId}: the operational attempt is missing or no longer started; no Host activation was requested`, {
            details: { reason: 'activation-intent-unrecordable', attemptId },
          })
        }
        if (attempt.agentId || (attempt.endedAt !== undefined && attempt.endedAt !== null) || attempt.cause || attempt.code) {
          throw new TowerToolError('invalid-transition', `cannot record Host activation intent for attempt ${attemptId}: the operational attempt is already bound or ended; no Host activation was requested`, {
            details: { reason: 'activation-intent-unrecordable', attemptId },
          })
        }
        if (typeof input.missionId === 'string' && input.missionId.length > 0 && attempt.missionId !== input.missionId) {
          throw new TowerToolError('invalid-transition', `cannot record Host activation intent for attempt ${attemptId}: mission mismatch; no Host activation was requested`, {
            details: { reason: 'activation-intent-unrecordable', attemptId },
          })
        }
        if (typeof input.rosterName === 'string' && input.rosterName.length > 0 && attempt.rosterName !== input.rosterName) {
          throw new TowerToolError('invalid-transition', `cannot record Host activation intent for attempt ${attemptId}: roster name mismatch; no Host activation was requested`, {
            details: { reason: 'activation-intent-unrecordable', attemptId },
          })
        }
        const existing = attempt[ACTIVATION_REQUEST_FIELD]
        if (existing !== undefined && existing !== null) {
          if (typeof existing !== 'number' || !Number.isFinite(existing) || existing < 0) {
            throw new TowerToolError('invalid-transition', `cannot use malformed activation-request intent on attempt ${attemptId}; no Host activation was requested`, {
              details: { reason: 'activation-intent-malformed', attemptId },
            })
          }
          return { attemptId, activationRequestedAt: existing, recorded: false }
        }
        const now = Date.now()
        if (!Number.isFinite(now) || now < 0) {
          throw new TowerToolError('invalid-transition', `cannot record a finite activation-request timestamp for attempt ${attemptId}; no Host activation was requested`, {
            details: { reason: 'activation-intent-unrecordable', attemptId },
          })
        }
        attempt[ACTIVATION_REQUEST_FIELD] = now
        state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        return { attemptId, activationRequestedAt: now, recorded: true }
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new TowerToolError('spawn-unavailable', `could not durably record Host activation intent for attempt ${attemptId} within ${timeoutMs}ms; no Host activation was requested`, {
            details: { reason: 'activation-intent-timeout', attemptId },
          }))
        }, timeoutMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
