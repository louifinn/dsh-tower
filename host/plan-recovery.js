// Host boundary for restart recovery / unknown-liveness observation (#451).
// Reads at most one fresh bounded subagent-catalog observation through the
// existing `observeCatalog` seam (which owns per-parent/whole-read bounds and
// timeouts) for the parent sessions named by durable active plan attempts.
// Only bounded outcome/reason tokens and clock instants cross back to the app
// layer; no prompt, model message, output or transcript is read or stored.
// @ts-check
import { observeCatalog } from './tool-observers.js'
import { planClockNow } from '../app/plan-terminals.js'
import {
  PLAN_RECOVERY_SOURCE_CATALOG,
  normalizeRecoveryObservation,
} from '../domain/plan/recovery.js'

/**
 * @param {any} ctx
 * @param {any} tower
 * @param {any[]} targets
 * @param {{ now?: number, signal?: AbortSignal | undefined }} [options]
 */
export async function observePlanRecoveryViaHost(ctx, tower, targets, options = {}) {
  const now = Number.isFinite(options?.now) ? Number(options.now) : planClockNow(tower)
  const list = Array.isArray(targets) ? targets.filter((target) => target && typeof target.attemptId === 'string' && target.attemptId.length > 0) : []
  const knownParents = [...new Set(list.map((target) => (typeof target.parentSessionId === 'string' && target.parentSessionId.length > 0 ? target.parentSessionId : '')).filter(Boolean))]
  /** @param {string} reason @returns {Record<string, any>} */
  const allUnknown = (reason) => {
    /** @type {Record<string, { outcome: 'unknown', reason: string }>} */
    const attempts = {}
    for (const target of list) {
      attempts[target.attemptId] = {
        outcome: 'unknown',
        reason: typeof target.agentId === 'string' && target.agentId.length > 0 && target.agentId !== 'unknown' ? reason : 'runtime-identity-unknown',
      }
    }
    return attempts
  }
  let subagents
  try {
    subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
  } catch {
    return normalizeRecoveryObservation({ source: PLAN_RECOVERY_SOURCE_CATALOG, status: 'unreadable', reason: 'catalog-lookup-threw', observedAt: now, checkedAt: now, attempts: allUnknown('catalog-unreadable') })
  }
  if (!subagents || typeof subagents.listDescendants !== 'function') {
    return normalizeRecoveryObservation({ source: PLAN_RECOVERY_SOURCE_CATALOG, status: 'unavailable', reason: 'catalog-unavailable', observedAt: now, checkedAt: now, attempts: allUnknown('catalog-unavailable') })
  }
  if (knownParents.length === 0) {
    // No bound parent session was discoverable from durable state/roster. Do not
    // call the Host; every bound-looking target is still explicit unknown.
    return normalizeRecoveryObservation({ source: PLAN_RECOVERY_SOURCE_CATALOG, status: 'unavailable', reason: 'observation-parent-unknown', observedAt: now, checkedAt: now, attempts: allUnknown('observation-parent-unknown') })
  }
  let observed = null
  try {
    observed = await observeCatalog(ctx, tower, { parents: knownParents, signal: options?.signal })
  } catch {
    return normalizeRecoveryObservation({ source: PLAN_RECOVERY_SOURCE_CATALOG, status: 'unreadable', reason: 'catalog-observation-threw', observedAt: now, checkedAt: now, attempts: allUnknown('catalog-unreadable') })
  }
  /** @type {Record<string, { outcome: 'live'|'unknown', reason: string }>} */
  const attempts = {}
  for (const target of list) {
    if (typeof target.agentId !== 'string' || target.agentId.length === 0 || target.agentId === 'unknown') {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'runtime-identity-unknown' }
      continue
    }
    if (typeof target.parentSessionId !== 'string' || target.parentSessionId.length === 0) {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'observation-parent-unknown' }
      continue
    }
    const entry = observed && observed.entries && typeof observed.entries === 'object' ? observed.entries[target.parentSessionId] : null
    const activity = entry && entry.activity && typeof entry.activity === 'object' && !Array.isArray(entry.activity) ? entry.activity : {}
    if (!entry) {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-unavailable' }
    } else if (Number(observed?.timedOut) > 0 && !Object.prototype.hasOwnProperty.call(activity, target.agentId)) {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-timeout' }
    } else if (entry.status !== 'ok') {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-unavailable' }
    } else if (entry.authoritative !== true) {
      // An empty/partial descendant list is absence of evidence, never proof of death or stop.
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-non-authoritative' }
    } else if (!Object.prototype.hasOwnProperty.call(activity, target.agentId)) {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-agent-absent' }
    } else if (activity[target.agentId] === 'running') {
      attempts[target.attemptId] = { outcome: 'live', reason: 'catalog-activity-running' }
    } else if (activity[target.agentId] === 'inactive') {
      // Idle/resumable is not live confirmation and never terminal/dead evidence.
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-activity-inactive' }
    } else {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'catalog-activity-other' }
    }
  }
  return normalizeRecoveryObservation({
    source: PLAN_RECOVERY_SOURCE_CATALOG,
    status: 'available',
    observedAt: now,
    checkedAt: now,
    attempts,
  })
}
