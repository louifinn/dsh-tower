// Bounded read projection for the automatic event ledger (ADR 0025, #357).
//
// Pure: the caller supplies the already-loaded state. Models read at most one
// bounded page; there is no unbounded transcript or whole-state export. The
// tower reads every event row; any other actor reads only rows whose derived
// recipient is that actor.
// @ts-check
import { TowerToolError } from './errors.js'
import { EVENT_HISTORY_LIMIT, isAutomaticEventType } from './automatic-events.js'
import { isTowerRole } from './vocabulary.js'
import { isKnownFacadeRole } from './facade-contract.js'

/** Default event.list page size. */
export const EVENT_LIST_DEFAULT_LIMIT = 20
/** Maximum event.list page size. */
export const EVENT_LIST_MAX_LIMIT = 100
const EVENT_ID_RE = /^evt-([1-9]\d*)$/

/**
 * Whether an actor may read one event row. Unknown actors read nothing.
 * @param {any} actor
 * @param {any} event
 * @returns {boolean}
 */
export function canReadEvent(actor, event) {
  if (!actor || !event) return false
  if (isTowerRole(actor.role) || actor.access === 'tower') return true
  if (!isKnownFacadeRole(actor.role) || isTowerRole(actor.role)) return false
  if (typeof actor.name !== 'string' || actor.name.length === 0 || actor.name === 'tower') return false
  if (event.recipient !== actor.name) return false
  if (typeof event.recipientAgentId === 'string' && typeof actor.agentId === 'string' && event.recipientAgentId !== actor.agentId) return false
  return true
}

/**
 * Whether a known actor may call event.list at all.
 * @param {any} actor
 */
export function canListEvents(actor) {
  if (!actor) return false
  if (isTowerRole(actor.role) || actor.access === 'tower') return true
  return isKnownFacadeRole(actor.role) && !isTowerRole(actor.role)
}

/**
 * Bounded summary of one event row. Wake facts are reported truthfully:
 * `wake:null` means no live delivery attempt was made (for example an absent
 * or cold owner); otherwise the recorded attempt outcome.
 * @param {any} event
 */
export function eventSummary(event) {
  /** @type {Record<string, any>} */
  const row = {
    id: event.id,
    seq: event.seq,
    type: event.type,
    at: event.at,
    recipient: event.recipient,
    noticeId: event.noticeId,
    wake: event.wake ? { ...event.wake } : null,
  }
  for (const field of [
    'missionId', 'jobId', 'jobKind', 'status', 'agentId', 'agentName', 'rosterName', 'reviewId',
    'round', 'reviewStatus', 'mergeVerdict', 'reviewerName', 'attemptId', 'cause', 'questionId', 'summary',
  ]) {
    if (event[field] !== undefined) row[field] = event[field]
  }
  return row
}

/**
 * Validate and normalize an event.list query.
 * @param {any} input
 */
export function normalizeEventListQuery(input) {
  const raw = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  if (raw.type !== undefined && !isAutomaticEventType(raw.type)) {
    throw new TowerToolError('invalid-argument', `event.list type must be one of the catalogued automatic event types; saw ${JSON.stringify(raw.type)}`)
  }
  if (raw.missionId !== undefined && (typeof raw.missionId !== 'string' || raw.missionId.trim().length === 0)) {
    throw new TowerToolError('invalid-argument', 'event.list missionId must be a non-empty string')
  }
  let afterSeq = 0
  if (raw.after !== undefined) {
    const match = typeof raw.after === 'string' ? EVENT_ID_RE.exec(raw.after) : null
    if (!match) throw new TowerToolError('invalid-argument', 'event.list after must be an event id cursor such as "evt-12"')
    afterSeq = Number(match[1])
  }
  const limit = raw.limit === undefined ? EVENT_LIST_DEFAULT_LIMIT : raw.limit
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENT_LIST_MAX_LIMIT) {
    throw new TowerToolError('invalid-argument', `event.list limit must be an integer between 1 and ${EVENT_LIST_MAX_LIMIT} (default ${EVENT_LIST_DEFAULT_LIMIT})`)
  }
  return {
    ...(raw.type !== undefined ? { type: raw.type } : {}),
    ...(raw.missionId !== undefined ? { missionId: raw.missionId.trim() } : {}),
    afterSeq,
    limit,
  }
}

/**
 * Pure cursor-paginated event listing. Events are ordered by their monotonic
 * `evt-<n>` sequence ascending; `after` is an exclusive cursor. `total` is the
 * visible, filtered row count currently retained (the ledger is bounded to
 * EVENT_HISTORY_LIMIT rows). `nextAfter` is the cursor for the next page, or
 * null when there is no further matching row.
 * @param {any} state
 * @param {any} actor
 * @param {{ type?: string, missionId?: string, afterSeq?: number, limit?: number }} query normalized
 */
export function listEventsFromState(state, actor, query) {
  const limit = query.limit ?? EVENT_LIST_DEFAULT_LIMIT
  const afterSeq = query.afterSeq ?? 0
  const base = { retention: EVENT_HISTORY_LIMIT, limit, after: afterSeq > 0 ? `evt-${afterSeq}` : null }
  if (!canListEvents(actor)) return { events: [], count: 0, total: 0, nextAfter: null, hasMore: false, ...base }
  const visible = (Array.isArray(state?.events) ? state.events : [])
    .filter((event) =>
      event &&
      canReadEvent(actor, event) &&
      (query.type === undefined || event.type === query.type) &&
      (query.missionId === undefined || event.missionId === query.missionId))
    .slice()
    .sort((a, b) => a.seq - b.seq)
  const remaining = visible.filter((event) => event.seq > afterSeq)
  const page = remaining.slice(0, limit).map(eventSummary)
  const hasMore = remaining.length > page.length
  return {
    events: page,
    count: page.length,
    total: visible.length,
    nextAfter: page.length > 0 ? page[page.length - 1].id : null,
    hasMore,
    ...base,
  }
}
