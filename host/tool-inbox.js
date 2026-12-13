// #280: the child inbox note (docs/adr/0015-child-inbox-note.md).
//
// A child — a worker, reviewer or survey session — that calls any Tower tool
// while it has unread mail gets a bounded, read-only `inbox` field on the
// returned value. The note is the delivery path for a steer: it names the newest
// unread subjects without consuming them, so only `tower_inbox` still reads mail.
//
// The wrapper sits outside `define()`'s ambient call frame, so it cannot resolve
// the actor or the repository by itself. The registration seam records those
// facts per call (`recordInboxCall`) from the frame it already opened, and the
// note is built from the same Tower instance the call was authorized against:
// one read-only load, never a second repository resolution, a lock, a state
// write or an activity row.
import { isTowerRole } from '../domain/vocabulary.js'
import { unreadMessages } from '../domain/collab/messages.js'

/** A subject is truncated to this many characters; the note never carries a body. */
const SUBJECT_LIMIT = 60
/** The note names at most this many unread messages; `unread` still counts them all. */
const LATEST_LIMIT = 3

/**
 * Per-call facts the registration seam hands to the wrapper, keyed by the call's
 * `exec` object. A WeakMap keeps the handoff from persisting, and a tool handler
 * never sees it.
 * @type {WeakMap<object, { actor?: any, tower?: any }>}
 */
const callFacts = new WeakMap()

/**
 * Record the actor and Tower of one admitted call (called from `define()` inside
 * the call's ambient frame, so `tower` is the frame's own instance).
 * @param {any} exec
 * @param {{ actor?: any, tower?: any }} facts
 */
export function recordInboxCall(exec, facts) {
  if (exec === null || typeof exec !== 'object') return
  callFacts.set(exec, facts)
}

/**
 * The read-only state read the note is built from: the call's own Tower, loaded
 * without persisting the legacy-migration write (`persist: false`). Never a lock,
 * a state write or an activity row.
 * @param {{ tower?: any }} facts
 * @returns {Promise<any> | null}
 */
export function readInboxState(facts) {
  return facts?.tower ? facts.tower.load({ persist: false }) : null
}

/** A result carries the note only when it is a plain object without its own `inbox`. */
function isNoteCarrier(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  if (Object.hasOwn(value, 'inbox')) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** The bounded subject the note may carry; never the body (#280). */
function noteSubject(subject) {
  const text = typeof subject === 'string' ? subject : String(subject ?? '')
  return text.length > SUBJECT_LIMIT ? text.slice(0, SUBJECT_LIMIT) : text
}

/**
 * The bounded inbox note for one recipient, or null when it has no unread mail.
 * Newest first, at most three entries, subject truncated to 60 characters,
 * `broadcast` for a message addressed to `all`, `at` as the recorded epoch ms.
 * @param {any} state
 * @param {string} name
 * @returns {{ unread: number, latest: Array<{ from: string, subject: string, at: number, broadcast: boolean }> } | null}
 */
export function inboxNoteFor(state, name) {
  if (state === null || typeof state !== 'object' || typeof name !== 'string' || name.length === 0) return null
  const unread = unreadMessages(state, name)
  if (unread.length === 0) return null
  const latest = unread
    .map((message, index) => ({ message, index }))
    // Messages are appended chronologically; the index breaks an equal `at`.
    .sort((left, right) => (Number(right.message.at) || 0) - (Number(left.message.at) || 0) || right.index - left.index)
    .slice(0, LATEST_LIMIT)
    .map(({ message }) => ({
      from: String(message.from ?? ''),
      subject: noteSubject(message.subject),
      at: Number(message.at) || 0,
      broadcast: message.to === 'all',
    }))
  return { unread: unread.length, latest }
}

/**
 * Wrap one registered tool so a child's successful result carries the inbox note.
 * The wrapper never fails the call: the note is attached to an attached value
 * only, so a thrown refusal keeps its bytes untouched (#245), and a non-object,
 * array, or a value that already owns `inbox` is returned as it was. A tower
 * caller never gets the note and pays no state read.
 * @param {any} tool
 * @param {(facts: any) => Promise<any> | null} [readStateFor]
 * @returns {any}
 */
export function inboxNoteTool(tool, readStateFor = readInboxState) {
  return {
    ...tool,
    async execute(args, exec) {
      const value = await tool.execute.call(tool, args, exec)
      // `tower_inbox` consumes mail; its own result must not advertise a count.
      if (tool.name === 'tower_inbox' || !isNoteCarrier(value)) return value
      const facts = exec !== null && typeof exec === 'object' ? callFacts.get(exec) : undefined
      // `facts` is absent outside a registered call (a direct wrapper unit test)
      // and for a call the seam never admitted (a refusal).
      if (!facts || isTowerRole(facts.actor?.role)) return value
      let note = null
      try {
        note = inboxNoteFor(await readStateFor(facts), facts.actor?.name)
      } catch {
        // The note is optional metadata; a read failure must not fail the call.
        return value
      }
      if (note === null) return value
      try {
        Object.defineProperty(value, 'inbox', { value: note, enumerable: true, configurable: true, writable: true })
      } catch {
        // A frozen or exotic result keeps its own shape.
        return value
      }
      return value
    },
  }
}
