// App-layer transaction seam for manual plan ownership (#446). Pure eligibility,
// capacity and durable append live in domain/plan/ownership.js; this wrapper
// owns the state lock, single write, validation and advisory activity row.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { isWorkerRole, isReviewerRole } from '../domain/roles.js'
import {
  activePlanAttemptForNode,
  appendManualPlanAttempt,
  checkManualPlanAttemptEligibility,
  isPlanBearingMission,
} from '../domain/plan/ownership.js'
import { latestWorkerPlanAttempt, planAttemptById, settlePlanAttemptInState } from '../domain/plan/attempts.js'

/**
 * Register the durable plan attempt for a fresh/recreated operational spawn
 * inside beginAttempt's already-held state transaction. Non-plan nodes no-op.
 * @param {Record<string, any>} state @param {Record<string, any>} record @param {any} input @param {any} config @param {number} now
 */
export function attachManualPlanOwnershipToOperational(state, record, input, config, now) {
  if (!input?.planActor) return null
  // #445/#446 compatibility: a manual reviewer on a legacy workerless completed
  // plan node keeps the historical unbound review path; no synthetic reviewer
  // subject or durable attempt is fabricated. Plan-review role/gate checks ran
  // before activation.
  if (isReviewerRole(input.planRole) && isPlanBearingMission(state, record.missionId) && !latestWorkerPlanAttempt(state.plan, record.missionId)) return null
  const planAttempt = appendManualPlanAttempt(state, {
    missionId: record.missionId,
    role: input.planRole ?? 'worker',
    actor: input.planActor,
    ref: input.planRef ?? input.requestId ?? record.attemptId,
    at: now,
    ...(input.planReason ? { reason: input.planReason } : {}),
    ...(input.planSource ? { source: input.planSource } : {}),
    rosterName: input.rosterName,
    operationalAttemptId: record.attemptId,
    requestToken: input.requestId ?? record.attemptId,
    config,
  })
  if (planAttempt) record.planAttemptId = planAttempt.attemptId
  return planAttempt
}

/**
 * Facade-boundary refusal for generic mission.update/updateMany lifecycle
 * patches on plan-bearing nodes. Ordinary metadata/task edits and non-plan
 * legacy behavior are left to the existing handlers unchanged.
 * @param {any} tower @param {string} method @param {Record<string, any>} legacy
 */
export async function assertFacadePlanLifecyclePatch(tower, method, legacy) {
  if (method !== 'mission.update' && method !== 'mission.updateMany') return
  const items = method === 'mission.update'
    ? [{ ...legacy, id: legacy.id ?? legacy.missionId }]
    : (Array.isArray(legacy.missions) ? legacy.missions : [])
  if (items.length === 0) return
  const state = await tower.load({ persist: false })
  for (const item of items) {
    const missionId = typeof item?.id === 'string' ? item.id : item?.missionId
    if (!isPlanBearingMission(state, missionId)) continue
    const fields = [
      ...(item.status !== undefined ? ['status'] : []),
      ...(item.clear_blockers === true || item.clearBlockers === true ? ['clearBlockers'] : []),
      ...(item.blocker !== undefined ? ['blocker'] : []),
      // Generic scope patches can reopen a completed plan node or rewrite plan
      // content without an accepted revision (#446/R481 F365-3). Scope is
      // plan-bearing input and must travel through mission.hotEdit retask.
      ...(item.scope !== undefined ? ['scope'] : []),
    ]
    if (fields.length === 0) continue
    throw new TowerToolError(
      'invalid-transition',
      `mission ${missionId} is a plan-bearing node; direct generic lifecycle/plan-bearing patch (${fields.join(', ')}) is refused because mission.update/updateMany cannot start, retry, reopen, pause-as-owner or transfer execution or rewrite planned scope. Use mission.hotEdit for ordinary planning edits (retask/retitle/scope), mission.pauseScheduler/resumeScheduler or mission.hotEdit pause/resume for scheduling gates, and agent.spawn/wake/warm-resume (ownership-aware) for execution; no state changed`,
      { details: { reason: 'plan-lifecycle-owned', missionId, fields } },
    )
  }
}

/**
 * Read-only preflight using the same authority as the final transaction.
 * Refuses ineligible/over-budget/unauthorized manual execution before any
 * provisioning, reservation or Host side effect.
 * @param {any} tower
 * @param {{ missionId: string, role: string, actor: any, config?: any, reason?: string }} input
 */
export async function preflightManualPlanAttempt(tower, input) {
  const state = await tower.load({ persist: false })
  return checkManualPlanAttemptEligibility(state, { ...input, config: input.config ?? tower.config })
}

/**
 * Commit one manual-owned plan attempt under the state lock. On a non-plan
 * mission this is a no-op returning null (legacy behavior preserved).
 * @param {any} tower
 * @param {{ missionId: string, role: string, actor: any, ref: string, reason?: string, source?: string, rosterName?: string, agentId?: string, operationalAttemptId?: string, requestToken?: string, config?: any, linkRoster?: boolean }} input
 */
export async function registerManualPlanAttempt(tower, input) {
  const attempt = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now()
    const registered = appendManualPlanAttempt(state, {
      ...input,
      config: input.config ?? tower.config,
      at: now,
    })
    if (!registered) return null
    if (input.linkRoster === true && Array.isArray(state.roster)) {
      const row = state.roster.find((entry) => entry && entry.missionId === input.missionId && (
        (typeof input.rosterName === 'string' && entry.name === input.rosterName) ||
        (typeof input.agentId === 'string' && entry.agentId === input.agentId)
      ))
      if (row) row.planAttemptId = registered.attemptId
    }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'plan.ownership',
      missionId: registered.missionId,
      text: `manual plan attempt ${registered.attemptId} acquired by ${registered.ownershipHistory[0].actor} (${registered.ownershipHistory[0].role}) for plan revision ${registered.planRevision}`,
    }).catch(() => {})
    return registered
  })
  return attempt
}

/**
 * Settle a manually-owned wake attempt as failed when Host delivery rejects,
 * times out or is cancelled (#446/R481 F365-1). The wake gate was never
 * mutated before delivery, so the blocked/paused/completed node stays exactly
 * as it was and remains retryable; the failed attempt no longer consumes the
 * shared live-worker slot and its roster link is removed in the same write.
 * A cancelled Host delivery has already aborted the ambient call signal, so
 * this cleanup write disarms that inherited cancellation for its state lock
 * (the same containment pattern as spawn rollback) and releases it in finally.
 * Only an active manual attempt on the matching mission is settled; repeats
 * are idempotent and mismatched ids are ignored.
 * @param {any} tower
 * @param {{ attemptId: string, missionId: string, detail: string, code?: string }} input
 */
export async function settleFailedManualWakeAttempt(tower, input) {
  if (typeof input?.attemptId !== 'string' || input.attemptId.length === 0) return null
  const paths = tower?.paths
  const suppressCancellation = Boolean(paths && typeof paths === 'object' && paths.cancellationSuppressed !== true)
  if (suppressCancellation) paths.cancellationSuppressed = true
  try {
    return await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const attempt = planAttemptById(state?.plan, input.attemptId)
      if (!attempt || attempt.owner !== 'manual' || attempt.missionId !== input.missionId) return null
      let changed = false
      if (attempt.state === 'active') {
        const detail = typeof input.detail === 'string' && input.detail.trim().length > 0
          ? input.detail.trim()
          : `wake delivery on ${attempt.missionId} failed before the Host confirmed the turn`
        const settled = settlePlanAttemptInState(state, {
          attemptId: attempt.attemptId,
          outcome: 'failed',
          at: now,
          detail,
          ...(typeof input.code === 'string' && input.code.length > 0 ? { code: input.code } : {}),
          dispatchOutcome: 'failed',
        })
        changed = settled.changed
      }
      if (attempt.state === 'terminal') {
        for (const row of Array.isArray(state.roster) ? state.roster : []) {
          if (row && row.planAttemptId === attempt.attemptId) {
            delete row.planAttemptId
            changed = true
          }
        }
      }
      if (!changed) return attempt
      state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'plan.ownership',
        missionId: attempt.missionId,
        text: `manual plan attempt ${attempt.attemptId} settled ${String(attempt.terminalOutcome)} after failed wake delivery (${String(input.code ?? 'delivery-failed')})`,
      }).catch(() => {})
      return attempt
    })
  } finally {
    if (suppressCancellation) delete paths.cancellationSuppressed
  }
}

/** Register a stopped/ended worker wake and return its additive public receipt. */
export async function registerManualWakeAttempt(tower, input) {
  const registered = await registerManualPlanAttempt(tower, {
    ...input,
    source: 'wake',
    linkRoster: true,
  })
  return registered
    ? { planAttemptId: registered.attemptId, planOwner: registered.owner, planRevision: registered.planRevision, inputDigest: registered.inputDigest }
    : null
}

/**
 * Preflight every plan-bearing recipient of a wake before the message is even
 * persisted. A currently-running owned attempt may still be steered; already
 * stopped/ineligible/unauthorized/over-budget targets refuse here with no
 * partial message, delivery, attempt or Host side effect.
 * @param {any} tower
 * @param {{ actor: any, to: string, roster: Array<Record<string, any>>, config?: any }} input
 */
export async function preflightPlanWake(tower, input) {
  const state = await tower.load({ persist: false })
  if (!Array.isArray(state.missions) || !state.plan) return
  const broadcast = input.to === 'all'
  const rows = (Array.isArray(input.roster) ? input.roster : []).filter((row) => row && (broadcast || row.name === input.to) && (isWorkerRole(row.role) || isReviewerRole(row.role)))
  for (const row of rows) {
    if (!isPlanBearingMission(state, row.missionId)) continue
    const active = activePlanAttemptForNode(state.plan, row.missionId)
    if (active) {
      if (row.state === 'active' || row.state === 'reserved') continue
      throw new TowerToolError(
        'invalid-transition',
        `plan node ${row.missionId} already has active ${active.owner}-owned attempt ${active.attemptId}; its roster row is ${row.state}, so wake cannot register a duplicate. Inspect or settle the current attempt before retrying; no new manual attempt, message or Host delivery was created`,
        { details: { reason: 'plan-attempt-active', missionId: row.missionId, attemptId: active.attemptId, owner: active.owner } },
      )
    }
    if (row.state === 'active' || row.state === 'reserved') continue
    checkManualPlanAttemptEligibility(state, {
      missionId: row.missionId,
      role: row.role,
      actor: input.actor,
      config: input.config ?? tower.config,
    })
  }
}
