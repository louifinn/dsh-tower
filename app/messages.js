// Inbox/message use cases.
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import {
  assertMessageRecipient,
  createMessage,
  addDelivery,
  inboxView,
  ackInboxMessages,
} from '../domain/collab/messages.js'

function fail(message) {
  throw new TowerToolError('invalid-argument', message)
}

export async function recordMessage(tower, input) {
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      if (!Array.isArray(state.messages)) state.messages = []
      assertMessageRecipient({ roster: state.roster ?? [], to: input.to, from: input.from })
      const now = Date.now()
      const seq = (state.messageSeq ?? 0) + 1
      state.messageSeq = seq
      const message = createMessage(input, seq, now)
      state.messages.push(message)
      state.revision += 1
      state.updatedAt = now

      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'message',
        text: `${input.from} -> ${input.to}: ${input.subject}`,
      })
      return { ...message, readBy: [], delivery: [] }
    })
  }

  export async function recordDelivery(tower, messageId, results) {
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const message = (state.messages ?? []).find((entry) => entry.id === messageId)
      if (!message) fail(`unknown message "${messageId}"`)
      addDelivery(message, results)
      state.revision += 1
      state.updatedAt = Date.now()
      await tower.writeState(state, held)
      return message.delivery
    })
  }

  /**
   * Inbox read (ADR 0025). Default: a PURE read — no state lock, no write, no
   * incidental acknowledgement. Messages stay unread/unacknowledged until an
   * explicit `ackInbox` call. Only `ack:true` (the backward-compatible explicit
   * acknowledgement path used by tower_inbox) acknowledges the newest unread
   * page in one locked transaction and returns that page with its timestamps.
   * @param {any} tower
   * @param {{ reader: string, limit?: number, includeRead?: boolean, ack?: boolean }} input
   */
  export async function inbox(tower, input) {
    const reader = typeof input?.reader === 'string' ? input.reader : ''
    if (reader.length === 0) fail('tower_inbox requires a reader')
    // ADR 0025: the bounded inbox wait was removed at every layer. Refuse a
    // lingering option explicitly instead of silently ignoring a wait request.
    if (input && Object.prototype.hasOwnProperty.call(input, 'minWaitMs')) {
      fail('tower_inbox minWaitMs was removed in 3.0.0 (ADR 0025): the inbox read is pure and no bounded wait or polling option exists; new mail arrives through automatic events and the durable inbox')
    }
    const limit = input?.limit
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) fail('tower_inbox limit must be an integer between 1 and 100')
    if (input?.ack !== true) {
      const state = await tower.load({ persist: false })
      return inboxView(state.messages ?? [], input, Date.now(), { roster: state.roster ?? [] }).payload
    }
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const messages = Array.isArray(state.messages) ? state.messages : []
      const unread = inboxView(messages, { reader, limit }, now, { roster: state.roster ?? [] }).payload.messages.map((entry) => entry.id)
      const acknowledgement = ackInboxMessages(messages, { reader, ids: unread }, now, { roster: state.roster ?? [] })
      if (acknowledgement.changed) {
        state.revision += 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
      }
      const selection = input?.includeRead === true ? undefined : new Set(unread)
      const after = inboxView(messages, { ...input, includeRead: true }, now, { roster: state.roster ?? [] }).payload
      const page = selection ? after.messages.filter((entry) => selection.has(entry.id)) : after.messages.slice(0, Math.max(1, Math.min(100, limit ?? 20)))
      return {
        ...after,
        messages: page,
        pageSize: page.length,
        acked: acknowledgement.acked,
        alreadyAcknowledged: acknowledgement.alreadyAcknowledged,
        broadcast: acknowledgement.broadcast,
      }
    })
  }

  /**
   * Explicit inbox acknowledgement service (ADR 0025 `inbox.ack`). Acknowledges
   * the supplied message ids, or the newest unread page when ids are omitted,
   * in one locked state transaction. Returns the acknowledgement receipt plus
   * the reader's refreshed counts; reading alone never calls this.
   * @param {any} tower
   * @param {{ reader: string, ids?: string[], limit?: number }} input
   */
  export async function ackInbox(tower, input) {
    const reader = typeof input?.reader === 'string' ? input.reader : ''
    if (reader.length === 0) fail('inbox acknowledgement requires a reader')
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const messages = Array.isArray(state.messages) ? state.messages : []
      const result = ackInboxMessages(messages, input, now, { roster: state.roster ?? [] })
      if (result.changed) {
        state.revision += 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
      }
      const view = inboxView(messages, { reader, limit: 1 }, now, { roster: state.roster ?? [] }).payload
      return {
        reader,
        acked: result.acked,
        alreadyAcknowledged: result.alreadyAcknowledged,
        broadcast: result.broadcast,
        changed: result.changed,
        ackAt: result.at,
        unreadRemaining: view.unreadRemaining,
        counts: view.counts,
      }
    })
  }
