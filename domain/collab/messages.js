// Pure message routing, read tracking, and inbox projections.
//
// app/messages.js owns the state lock, load, persistence, and activity log;
// app/roster.js's unreadFor delegates to `unreadMessages` here.
// @ts-check
import { TowerToolError } from '../errors.js'
import { ROSTER_INACTIVE } from '../roster.js'
import { ROSTER_STATE } from '../vocabulary.js'

/** @typedef {import('../../types/index.js').RosterEntry} RosterEntry */
/** @typedef {import('../../types/index.js').TowerState} TowerState */

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new TowerToolError('invalid-argument', message)
}

/**
 * Validate the recipient against the roster plus the synthetic `tower` name.
 * @param {{ roster?: RosterEntry[], to: string, from: string }} params
 * @returns {void}
 */
export function assertMessageRecipient({ roster = [], to, from }) {
  const names = new Set(roster.map((entry) => entry.name))
  names.add('tower')
  if (to !== 'all' && !names.has(to)) {
    fail(`unknown message recipient "${to}" (known: ${[...names].join(', ')}, all)`)
  }
  if (to === from) fail('refusing to send a message to yourself')
}

/**
 * Project the persisted message record.
 * @param {any} input
 * @param {number} seq
 * @param {number} now
 * @returns {any}
 */
export function createMessage(input, seq, now) {
  return {
    id: `msg-${seq}`,
    seq,
    from: input.from,
    to: input.to,
    subject: input.subject,
    body: input.body,
    scope: input.scope ?? null,
    consentRef: input.consentRef ?? null,
    at: now,
    readBy: [],
    delivery: [],
  }
}

/**
 * Append one persisted message row to a state draft and advance messageSeq.
 * Used inside an existing state-lock transaction (widen request/outcome
 * notifications) so the row and any revision bump land in the same write.
 * @param {any} state
 * @param {any} input
 * @param {number} now
 * @returns {any}
 */
export function appendStateMessage(state, input, now) {
  if (!Array.isArray(state.messages)) state.messages = []
  const seq = (state.messageSeq ?? 0) + 1
  state.messageSeq = seq
  const message = createMessage(input, seq, now)
  state.messages.push(message)
  return message
}

/**
 * Append delivery results to a message, preserving earlier entries.
 * @param {{ delivery?: unknown[] }} message
 * @param {unknown[]} results
 * @returns {unknown[]}
 */
export function addDelivery(message, results) {
  message.delivery = [...(message.delivery ?? []), ...results]
  return message.delivery
}

/**
 * The roster states that mean a target can never read again: the row was
 * retired, its agent failed, the row went missing, or its attempt was
 * interrupted. `inactive` and `stale` are not terminal — a row that merely
 * stopped being active is still a place a message can land.
 */
const DEAD_LETTER_STATES = new Set(['retired', 'failed', 'missing', 'interrupted'])

/**
 * Whether the mission that owned a dead row still has a row that can act on a
 * message. A live replacement (`reserved`, `active`, ...) keeps the mailbox
 * reachable, so its mail is pending, not dead.
 * @param {any} row
 * @param {any[]} roster
 */
function liveReplacementFor(row, roster) {
  if (typeof row.missionId !== 'string' || row.missionId.length === 0) return false
  return roster.some(
    (entry) => entry.name !== row.name && entry.missionId === row.missionId && !ROSTER_INACTIVE.has(entry.state),
  )
}

/**
 * #253: a dead letter is a direct message whose target roster row is terminal
 * and whose mission has no live replacement that could still read it. `tower`
 * and broadcasts have no roster row and are never dead letters; a message is
 * never silently dropped, it is classified.
 * @param {any} message
 * @param {any[]} roster
 */
function isDeadLetter(message, roster) {
  if (message.to === 'all' || message.to === 'tower') return false
  const rows = roster.filter((entry) => entry.name === message.to)
  if (rows.length === 0) return false
  if (!rows.every((row) => DEAD_LETTER_STATES.has(row.state))) return false
  return !rows.some((row) => liveReplacementFor(row, roster))
}

/**
 * #333/R323: whether a stored message is an actual legacy attempt report
 * notification written before #333, when attempt endings still posted
 * `died: report` messages as plain text with no structured fields. The fallback
 * is anchored to the exact shapes that legacy writer produced, never to a bare
 * word or any occurrence in prose, so ordinary mail that merely mentions
 * `ended: report` is not mistaken for a notification:
 * - addressed to `tower` from a named sender;
 * - subject exactly `<from> died: report` or `<from> ended: report`; or
 * - a body line that is the old template `attempt <attemptId> for <from> on
 *   <missionId> ended: report`, optionally ` (signal)`, then `.`.
 * @param {any} message
 * @returns {boolean}
 */
function isLegacyReportEndingMessage(message) {
  if (message.to !== 'tower') return false
  if (typeof message.from !== 'string' || message.from.length === 0) return false
  const subject = typeof message.subject === 'string' ? message.subject : ''
  if (subject === `${message.from} died: report` || subject === `${message.from} ended: report`) return true
  const body = typeof message.body === 'string' ? message.body : ''
  const from = message.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const template = new RegExp(
    `(?:^|[\\r\\n])attempt \\S+ for ${from} on \\S+ ended: report(?: \\([^\\r\\n]+\\))?\\.(?:[\\r\\n]|$)`,
  )
  return template.test(body)
}

/**
 * #333/R323: whether a stored message is a legacy text-only ordinary report
 * notification that may be settled from the roster row.
 *
 * Since #333 an ordinary report ending on a healthy terminal row appends NO
 * message at all, so every message carrying structured attempt fields (`kind`
 * and/or `cause`) is an abnormal ending. Such a message must NEVER be excluded
 * by the ordinary-settlement rule: a later replacement retiring the failed,
 * missing, interrupted or inactive row must not hide the still-unread report.
 * Only rows with no `kind` and no `cause` can be the legacy text-only shape,
 * and only those reach the anchored legacy matcher above.
 * @param {any} message
 * @returns {boolean}
 */
function isReportEndingMessage(message) {
  if (message.kind !== undefined || message.cause !== undefined) return false
  return isLegacyReportEndingMessage(message)
}

/**
 * #333/R323: whether the roster row behind a legacy text-only report
 * notification shows a healthy terminal ending. Only legacy rows (no kind and
 * no cause) reach this check. They were written before #333, when even an
 * ordinary report posted a message, and they cannot distinguish an ordinary
 * report from an abnormal one. For those legacy rows only, `inactive` is the
 * healthy terminal state, and a row later retired by a replacement
 * (`outcome: "replaced by …"`) after the report was written is also settled:
 * that retirement belongs to the next attempt, not to an abnormal ending of
 * this one. This narrow allowance is for legacy text-only rows only; every
 * structured message is handled above and stays pending until acknowledged.
 * A failed, interrupted, missing or stale row, a still-live/reserved row, a
 * missing row, or a retired row that was already dead when the message was
 * written is not settled, so a legacy report that points at such a row keeps
 * counting as pending.
 * @param {any} message
 * @param {any[]} roster
 * @returns {boolean}
 */
function reportRowIsSettled(message, roster) {
  const missionId =
    typeof message.missionId === 'string' && message.missionId.length > 0
      ? message.missionId
      : typeof message.scope === 'string' && message.scope.length > 0
        ? message.scope
        : null
  const rows = roster.filter(
    (entry) => entry.name === message.from && (missionId === null || entry.missionId === missionId),
  )
  if (rows.length === 0) return false
  return rows.some((row) => {
    if (row.state === ROSTER_STATE.inactive) return true
    return (
      row.state === ROSTER_STATE.retired &&
      typeof row.outcome === 'string' &&
      /^replaced by\b/.test(row.outcome) &&
      typeof row.outcomeAt === 'number' &&
      typeof message.at === 'number' &&
      message.at < row.outcomeAt
    )
  })
}

/**
 * Whether a message still waits for its intended target to acknowledge it.
 * Broadcasts are answered per reader and are never counted; a dead letter can
 * never be answered, so it is reported as dead instead of pending forever.
 * #333: a legacy text-only ordinary report ending on a healthy terminal row is
 * settled by the child's report — it needs no decision, so it is not pending
 * even while its stored row is still unread. Structured attempt notifications
 * are always abnormal (an ordinary ending posts none) and stay pending until
 * acknowledged.
 * @param {any} message
 * @param {any[]} roster
 */
function isPending(message, roster) {
  if (message.to === 'all' || isDeadLetter(message, roster)) return false
  if (isReportEndingMessage(message) && reportRowIsSettled(message, roster)) return false
  return message.ackAt?.[message.to] === undefined && message.readAt?.[message.to] === undefined
}

/**
 * Inbox page plus read-marking mutation. Returns `changed` so the use case can
 * decide whether the state file needs a write. `context.roster` classifies
 * messages whose target can no longer read (#253); it is optional so a caller
 * without a roster still gets a correct projection.
 * @param {any[]} messages
 * @param {{ reader: string, limit?: number, includeRead?: boolean }} input
 * @param {number} now
 * @param {{ roster?: any[] }} [context]
 * @returns {{ payload: any, changed: boolean }}
 */
export function inboxView(messages, input, now, context = {}) {
  const reader = input.reader
  const limit = Math.max(1, Math.min(100, input.limit ?? 20))
  const includeRead = input.includeRead === true
  const roster = Array.isArray(context.roster) ? context.roster : []
  const visible = [...messages]
    .reverse()
    .filter((message) => (message.to === reader || message.to === 'all') && message.from !== reader)
  const unread = visible.filter((message) => !(message.readBy ?? []).includes(reader))
  const page = (includeRead ? visible : unread).slice(0, limit)

  let changed = false
  for (const message of page) {
    const read = (message.readBy ?? []).includes(reader)
    // #253: the acknowledgement is durable. `ackAt` is written by the read that
    // returns the message instead of being re-derived from `readAt` at display
    // time, so the record answers "when did this reader see it?" after the fact.
    // A message read before the field existed is backfilled from its `readAt`
    // under this same lock, so one read of a backlog settles every entry once.
    // A broadcast is recorded per reader by `readBy`/`readAt`; only a direct
    // message is answered, so only a direct message carries an acknowledgement.
    if (!read) {
      const acknowledgedAt = now
      message.readBy = [...(message.readBy ?? []), reader]
      message.readAt = { ...(message.readAt ?? {}), [reader]: acknowledgedAt }
      if (message.to === reader) message.ackAt = { ...(message.ackAt ?? {}), [reader]: acknowledgedAt }
      changed = true
    } else if (message.to === reader && message.ackAt?.[reader] === undefined) {
      message.ackAt = { ...(message.ackAt ?? {}), [reader]: message.readAt?.[reader] ?? now }
      changed = true
    }
  }
  const unreadRemaining = visible.filter((message) => !(message.readBy ?? []).includes(reader)).length
  return {
    payload: {
      reader,
      messages: page.map((message) => ({
        id: message.id,
        from: message.from,
        to: message.to,
        subject: message.subject,
        body: message.body,
        scope: message.scope ?? null,
        at: message.at,
        delivery: message.delivery ?? [],
        ackAt:
          message.to === reader ? message.ackAt?.[reader] ?? message.readAt?.[reader] ?? null : null,
        deadLetter: isDeadLetter(message, roster),
      })),
      pageSize: page.length,
      unreadRemaining,
      // #253: queue shape without reading bodies. The counts describe the whole
      // message store: `pending` is every direct message no intended target has
      // acknowledged yet (dead letters excluded — they can never be answered),
      // and #333 excludes only legacy text-only ordinary report endings on a
      // healthy terminal row: they stay listed until read, but no decision waits
      // on them. Every structured attempt notification stays pending.
      // `total` is every message ever recorded.
      counts: {
        pending: messages.filter((message) => isPending(message, roster)).length,
        deadLetter: messages.filter((message) => isDeadLetter(message, roster)).length,
        total: messages.length,
      },
    },
    changed,
  }
}

/**
 * Unread inbox rows for one recipient (messages from self never count).
 * @param {TowerState} state
 * @param {string} name
 * @returns {any[]}
 */
export function unreadMessages(state, name) {
  return (state.messages ?? []).filter((message) => {
    if (message.from === name) return false
    if (message.to !== name && message.to !== 'all') return false
    return !(/** @type {any[]} */ (message.readBy ?? [])).includes(name)
  })
}
