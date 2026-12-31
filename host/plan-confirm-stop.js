// Host boundary for confirmed stop (#449): take one fresh authoritative catalog
// observation through the existing injected `subagents.listDescendants` service
// and Tower clock, then hand it to the app-layer state-lock transaction. No raw
// prompt/output/transcript is read or stored here; only the bound identity,
// activity reading, source reference and observation times cross the boundary.
// @ts-check
import { observeCatalog } from './tool-observers.js'
import { confirmPlanAttemptStop, planClockNow } from '../app/plan-terminals.js'
import { hydrateClosedPlanForRead } from '../app/plan-cycle.js'
import { CONFIRMED_STOP_SOURCE, confirmedStopObservationTarget } from '../domain/plan/confirmed-stop.js'

/**
 * @param {any} ctx
 * @param {any} tower
 * @param {any} actor
 * @param {{ attemptId?: unknown, signal?: AbortSignal | undefined }} input
 */
export async function confirmPlanAttemptStopViaHost(ctx, tower, actor, input) {
  const attemptId = typeof input?.attemptId === 'string' ? input.attemptId : ''
  // #453: resolve the target attempt from complete authority; a closed cycle
  // rehydrates its archived attempt ledger in memory for this Host observation.
  const pre = await hydrateClosedPlanForRead(tower, await tower.load({ persist: false }))
  const target = confirmedStopObservationTarget(pre, attemptId)
  /** @type {Record<string, any> | null} */
  let observation = null
  if (target.ready === true) {
    const parent = String(target.parentSessionId)
    const agentId = String(target.agentId)
    const observedAt = planClockNow(tower)
    /** @type {any} */
    let observed = null
    try {
      observed = await observeCatalog(ctx, tower, { parents: [parent], signal: input?.signal })
    } catch {
      observed = null
    }
    const checkedAt = planClockNow(tower)
    const entry = observed?.entries && typeof observed.entries === 'object' ? observed.entries[parent] : null
    const activity = entry && entry.activity && typeof entry.activity === 'object' && !Array.isArray(entry.activity)
      ? { ...entry.activity }
      : {}
    observation = {
      source: CONFIRMED_STOP_SOURCE,
      ref: `subagent-catalog:${parent}:${agentId}`,
      observedAt,
      checkedAt,
      parentSessionId: parent,
      agentId,
      rosterName: String(target.rosterName ?? ''),
      boundAttemptId: target.boundAttemptId ?? null,
      status: typeof entry?.status === 'string' ? entry.status : 'unavailable',
      authoritative: entry?.authoritative === true,
      timedOut: Number(observed?.timedOut) || 0,
      activity,
    }
  }
  return confirmPlanAttemptStop(tower, { attemptId, actor, observation })
}
