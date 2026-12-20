// Host-side best-effort wake for automatic events (ADR 0025, #357).
//
// Runs only after the state write that committed the event and its durable
// inbox notice has returned and the state lock is released. One event → at
// most one wake handoff through the live `ctx.get('agents')` seam: idle owners
// get `followup`, busy owners get `steer` (never a second concurrent turn),
// absent/cold owners and a missing service are notice-only. No timers, no
// retries, no cold-session resume. Pure message construction imports no
// Host-only package.
// @ts-check
import { randomUUID } from 'node:crypto'
import { AUTO_EVENT_FROM, assertAutomaticEventType } from '../domain/automatic-events.js'
import { markAutomaticEventWake } from '../app/auto-events.js'
import { withCallContext } from '../adapters/call-context.js'
import { boundJobWakeSummary, buildJobWakeMessage, wakeLiveOwner, JOB_WAKE_SUMMARY_MAX } from './job-wake.js'

/** Source kind on a non-job automatic-event wake UserMessage. */
export const AUTO_EVENT_WAKE_SOURCE_KIND = AUTO_EVENT_FROM

/** Recursively freeze a freshly built plain object graph in place. @template T @param {T} value @returns {T} */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(/** @type {any} */ (value))) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * Pure builder for the one wake UserMessage of any automatic event. Job
 * settlements keep the established `tower-jobs` wake shape/text; every other
 * event gets a compact factual `tower-events` notice naming only its type,
 * mission (when present) and durable inbox notice id — never instructions,
 * result bodies or error text.
 * @param {Record<string, any>} event persisted automatic event row
 */
export function buildAutomaticWakeMessage(event) {
  const type = assertAutomaticEventType(event?.type)
  const noticeId = typeof event?.noticeId === 'string' ? event.noticeId : ''
  if (!noticeId) throw new TypeError(`automatic event ${String(event?.id)} has no noticeId`)
  if (type === 'job.settled') {
    return buildJobWakeMessage({
      jobId: event.jobId,
      kind: event.jobKind,
      status: event.status,
      missionId: event.missionId,
      noticeId,
    })
  }
  const missionId = typeof event.missionId === 'string' && event.missionId.length > 0 ? event.missionId : ''
  const text = `Tower event notice: ${type}${missionId ? ` for mission ${missionId}` : ''}; inbox notice ${noticeId}.`
  const summary = boundJobWakeSummary(`event ${type}${missionId ? ` ${missionId}` : ''}; notice ${noticeId}`, JOB_WAKE_SUMMARY_MAX)
  return deepFreeze(/** @type {any} */ ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: AUTO_EVENT_WAKE_SOURCE_KIND, form: 'notice', summary },
  }))
}

/**
 * Drain committed event rows with exactly one best-effort wake attempt each,
 * after the lock/durable commit. The wake handoff is synchronous and never
 * awaited for a turn. A throw is contained as `{attempted:true,
 * delivery:'skipped', reason:'wake-threw'}` and recorded as the single attempt;
 * there is no retry loop. Disposal suppresses the attempt entirely. The marker
 * write is one short best-effort transaction; its failure never changes or
 * rolls back the committed state/event/notice. A skipped lookup (no agents
 * service, absent/cold owner) writes no marker: there was no attempt to retry.
 * @param {any} ctx existing Cordis context (optional ctx.get('agents'))
 * @param {any} tower fresh/mutating Tower instance
 * @param {{ events?: any[], disposed?: boolean, now?: () => number, boot?: string }} [options]
 */
/**
 * Per-Tower-instance ledger of events that already had their one wake attempt
 * handed off. A stale duplicate flush of the same event object (or a concurrent
 * one) therefore cannot invoke the Host a second time, even before the marker
 * write is visible; the durable `event.wake` remains the cross-instance record.
 * @type {WeakMap<object, Set<string>>}
 */
const attemptedByTower = new WeakMap()

/** @param {any} tower @returns {Set<string>} */
function attemptedSet(tower) {
  if (!tower || typeof tower !== 'object') return new Set()
  let set = attemptedByTower.get(tower)
  if (!set) {
    set = new Set()
    attemptedByTower.set(tower, set)
  }
  return set
}

export async function flushAutomaticEventWakes(ctx, tower, options = {}) {
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()
  /** @type {any[]} */
  let events
  if (Array.isArray(options.events)) events = options.events.slice().sort((a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0))
  else if (Array.isArray(tower?.pendingAutoEvents)) events = tower.pendingAutoEvents.splice(0, tower.pendingAutoEvents.length)
  else events = []
  const outcomes = []
  const seen = new Set()
  const attempted = attemptedSet(tower)
  for (const event of events) {
    if (!event || seen.has(event.id)) continue
    seen.add(event.id)
    if ((event.wake !== null && event.wake !== undefined) || attempted.has(event.id)) continue
    if (options.disposed === true) {
      outcomes.push({ eventId: event.id, attempted: false, delivery: 'skipped', reason: 'disposed' })
      continue
    }
    let message
    try {
      message = buildAutomaticWakeMessage(event)
    } catch {
      outcomes.push({ eventId: event.id, attempted: false, delivery: 'skipped', reason: 'wake-message-invalid' })
      continue
    }
    // One attempt only: latch before the synchronous handoff so a reentrant or
    // concurrent flush for the same event object cannot call the Host again.
    attempted.add(event.id)
    const at = now()
    let wake
    try {
      wake = wakeLiveOwner(ctx, { ownerId: typeof event.recipientAgentId === 'string' ? event.recipientAgentId : '', message })
    } catch {
      wake = { attempted: true, delivery: 'skipped', reason: 'wake-threw' }
    }
    /** @type {any} */
    const outcome = { eventId: event.id, ...wake }
    outcomes.push(outcome)
    if (wake?.attempted !== true) continue
    try {
      const marked = await markAutomaticEventWake(tower, { eventId: event.id, wake, at, ...(typeof options?.boot === 'string' ? { boot: options.boot } : {}) })
      if (marked?.recorded !== true && marked?.reason !== 'already-recorded') {
        outcome.markerError = `notifiedAt was not recorded: ${String(marked?.reason ?? 'unknown')}`
      }
    } catch (error) {
      // Marker persistence is best-effort; the notice and event stay durable.
      outcome.markerError = String(/** @type {any} */ (error)?.message ?? error)
    }
  }
  return outcomes
}

/**
 * Flush committed event wakes outside the submitting tool call's ambient
 * frame (detached background outcome handlers). Same one-attempt contract.
 * @param {any} ctx
 * @param {any} tower
 * @param {{ events?: any[], disposed?: boolean, now?: () => number, boot?: string }} [options]
 */
export function flushAutomaticEventWakesDetached(ctx, tower, options = {}) {
  return withCallContext({}, () => flushAutomaticEventWakes(ctx, tower, options))
}

/**
 * Tool-wrapper convenience: drain the committing Tower's pending automatic
 * events in a detached ambient frame. No pending events → no call at all.
 * @param {any} ctx @param {any} tower @param {{ disposed?: boolean }} [options]
 */
export function flushPendingAutomaticWakes(ctx, tower, options = {}) {
  const pending = Array.isArray(tower?.pendingAutoEvents) ? tower.pendingAutoEvents.length : 0
  if (pending === 0) return Promise.resolve([])
  return withCallContext({}, () => flushAutomaticEventWakes(ctx, tower, options))
}

export { wakeLiveOwner }
