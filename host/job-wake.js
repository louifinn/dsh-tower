// Host-side settlement wake for durable jobs (#262, ADR 0013).
//
// The installed Host 0.3.0-rc.3 composed agent registry is `ctx.get('agents')`
// (`AgentRegistry.get(ownerId)`); the submitted owner id is `String(exec.agent.id)`,
// which equals the Host Agent/Session id. `ctx.get` is an optional lookup: this
// plugin does not inject `agents`, so composition still succeeds on a Host
// without the service and the wake degrades to the durable inbox notice.
//
// The wake is a synchronous best-effort handoff. ADR 0025: a live idle owner
// gets `followup` (starts a new turn); any other live owner is busy and gets
// `steer` (notice delivered into the current turn, never a second concurrent
// turn). There is no `inject` path, timer, retry, await `whenIdle()`,
// `subagents.sendMessage` or cold-session resume.
// Pure message construction uses no Host-only package import.
// @ts-check
import { randomUUID } from 'node:crypto'
import { JOB_NOTICE_FROM } from '../domain/jobs.js'

/** Source kind on the wake UserMessage; the same synthetic sender as the notice. */
export const JOB_WAKE_SOURCE_KIND = JOB_NOTICE_FROM
/** Source form shown as a collapsed one-line notice by the Host UI. */
export const JOB_WAKE_FORM = 'notice'
/** Host `boundContextSummary` cap for a notice summary. */
export const JOB_WAKE_SUMMARY_MAX = 120
/**
 * Every terminal job settlement is one automatic event with one best-effort
 * wake attempt (ADR 0025): completed, failed, cancelled and unknown.
 */
export const JOB_WAKE_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'unknown'])

/**
 * Bound a one-line summary to at most `limit` UTF-16 code units, never
 * splitting a surrogate pair and marking truncation with an ellipsis.
 * @param {string} text
 * @param {number} [limit]
 * @returns {string}
 */
export function boundJobWakeSummary(text, limit = JOB_WAKE_SUMMARY_MAX) {
  const raw = String(text ?? '')
  const cap = Number.isInteger(limit) && limit > 0 ? limit : JOB_WAKE_SUMMARY_MAX
  if (raw.length <= cap) return raw
  let cut = Math.max(0, cap - 1)
  if (cut > 0) {
    const last = raw.charCodeAt(cut - 1)
    if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  }
  return `${raw.slice(0, cut)}…`
}

/**
 * Recursively freeze a freshly built plain object graph in place.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(/** @type {any} */ (value))) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * @param {string} name
 * @param {unknown} value
 * @returns {string}
 */
function requireFact(name, value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`buildJobWakeMessage requires a non-empty ${name}`)
  }
  return value
}

/**
 * Pure builder for the one wake UserMessage. The result is a plain, deeply
 * frozen object compatible with the installed Host's runtime inbox validation:
 * `{id, role:'user', content:[{type:'text', text}], source:{kind:'tower-jobs',
 * form:'notice', summary}}`. Each call mints a fresh UUID. The text names only
 * the job id, kind, status, mission id and inbox notice id: no instructions,
 * result body, error text or prompt. The summary also names those four job and
 * notice facts and is capped at 120 characters.
 *
 * `status` is restricted to the four terminal settlement statuses; running
 * facts are rejected so they can never be turned into a wake message.
 * @param {{ jobId: string, kind: string, status: 'completed'|'failed'|'cancelled'|'unknown', missionId: string, noticeId: string }} input
 */
export function buildJobWakeMessage(input) {
  const facts = input ?? /** @type {any} */ ({})
  const jobId = requireFact('jobId', facts.jobId)
  const kind = requireFact('kind', facts.kind)
  const status = requireFact('status', facts.status)
  if (!JOB_WAKE_STATUSES.includes(status)) {
    throw new TypeError(`buildJobWakeMessage status must be one of ${JOB_WAKE_STATUSES.join(', ')}, got ${status}`)
  }
  const missionId = requireFact('missionId', facts.missionId)
  const noticeId = requireFact('noticeId', facts.noticeId)
  const text = `Tower job notice: ${jobId} (${kind}) settled ${status} for mission ${missionId}; inbox notice ${noticeId}.`
  const summary = boundJobWakeSummary(`job ${jobId} ${status} (${kind}) for mission ${missionId}; notice ${noticeId}`, JOB_WAKE_SUMMARY_MAX)
  return deepFreeze(/** @type {any} */ ({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: JOB_WAKE_SOURCE_KIND, form: JOB_WAKE_FORM, summary },
  }))
}

/**
 * @param {string} reason
 * @returns {{ attempted: false, delivery: 'skipped', reason: string }}
 */
function skipped(reason) {
  return { attempted: false, delivery: 'skipped', reason }
}

/**
 * Synchronous, never-throwing best-effort wake of the one captured owner.
 *
 * Lookup is lazy at settlement on the existing Host context:
 * `const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined`;
 * `const owner = typeof agents?.get === 'function' ? agents.get(ownerId) : undefined`.
 * A missing context/service/registry/owner is skipped without attempting a
 * delivery (`attempted:false`); a throw while reading owner status or invoking
 * `followup`/`steer` is contained and reported as `{attempted:true,
 * delivery:'skipped', reason:'wake-threw'}`. The status branch, lookup and call
 * are one synchronous section so a turn cannot change status between the
 * check and the selected handoff.
 *
 * Returns `{attempted, delivery:'followup'|'steer'|'skipped', reason?}`.
 * `attempted` is true only when `followup` or `steer` was actually invoked
 * (even if it threw); it is an attempt report, not proof a new turn started
 * (busy owners receive `steer` inside their current turn).
 * @param {any} ctx existing Cordis context (optional `ctx.get('agents')` lookup)
 * @param {{ ownerId: string, message: any }} input
 * @returns {{ attempted: boolean, delivery: 'followup'|'steer'|'skipped', reason?: string }}
 */
export function wakeJobOwner(ctx, input) {
  try {
    const ownerId = input?.ownerId
    const message = input?.message
    if (typeof ownerId !== 'string' || ownerId.trim().length === 0) return skipped('invalid-owner-id')
    if (message === null || typeof message !== 'object') return skipped('invalid-message')
    if (typeof ctx?.get !== 'function') return skipped('agents-unavailable')
    /** @type {any} */
    let agents
    try {
      agents = ctx.get('agents')
    } catch {
      return skipped('agents-lookup-threw')
    }
    if (!agents) return skipped('agents-unavailable')
    if (typeof agents.get !== 'function') return skipped('owner-not-live')
    /** @type {any} */
    let owner
    try {
      owner = agents.get(ownerId)
    } catch {
      return skipped('owner-lookup-threw')
    }
    if (!owner) return skipped('owner-not-live')
    try {
      // ADR 0025: an idle owner is woken with a next-turn message (`followup`);
      // any other live phase is busy and receives the notice through `steer`,
      // which never opens a second concurrent turn. There is no inject path or
      // cold-session resume.
      if (owner.status === 'idle') {
        owner.followup(message)
        return { attempted: true, delivery: 'followup' }
      }
      owner.steer(message)
      return { attempted: true, delivery: 'steer' }
    } catch {
      return { attempted: true, delivery: 'skipped', reason: 'wake-threw' }
    }
  } catch {
    // Never let a wake escape into job settlement, even for a hostile object.
    return skipped('wake-threw')
  }
}

/**
 * Provider-neutral name for the one best-effort wake of a live owner: any
 * automatic event (job or otherwise) uses this exact idle→followup /
 * busy→steer rule against the optional `ctx.get('agents')` seam.
 */
export const wakeLiveOwner = wakeJobOwner
