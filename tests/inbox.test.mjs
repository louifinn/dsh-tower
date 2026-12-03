// #253: the inbox acknowledges, counts, and names dead letters.
//
// An acknowledgement is durable state (`ackAt` per reader), written under the
// inbox's existing single lock; the reply reports the queue shape as
// `counts {pending, deadLetter, total}` and flags each returned message whose
// target row cannot read it any more. A dead letter is visible, never pending,
// and never an error.
import assert from 'node:assert/strict'
import test from 'node:test'

import { inbox } from '../app/messages.js'
import { inboxView } from '../domain/collab/messages.js'
import { SCHEMA_VERSION } from '../domain/mission.js'

/** A stored message row with the fields the inbox reads. */
function message(id, { to = 'tower', from = 'worker-m1', at = 1, readBy = [], ...extra } = {}) {
  return {
    id,
    seq: Number(id.replace('msg-', '')),
    from,
    to,
    subject: `subject ${id}`,
    body: `body ${id}`,
    at,
    readBy,
    delivery: [],
    ...extra,
  }
}

/** One roster row; the inbox only reads name, state and missionId. */
function row(name, state, missionId) {
  return { name, role: 'worker', state, agentId: null, missionId }
}

/**
 * An app-layer tower with the state-lock, load and write surfaces `inbox` uses.
 * The counters are the test's proof that a page settles in one lock and, when
 * nothing is unread, in zero writes.
 */
function makeTower(messages, roster = []) {
  const tower = {
    paths: { state: 'state.json' },
    locks: 0,
    writes: 0,
    state: {
      schemaVersion: SCHEMA_VERSION,
      revision: 7,
      repoRoot: '/repo',
      commonDir: '/repo/.git',
      base: 'main',
      createdAt: 1,
      updatedAt: 1,
      missions: [],
      roster,
      messages,
    },
    async withStateLock(fn) {
      tower.locks += 1
      return fn({}, {})
    },
    async load() {
      return structuredClone(tower.state)
    },
    async writeState(next) {
      tower.writes += 1
      tower.state = structuredClone(next)
    },
    async appendActivity() {},
  }
  return tower
}

function stored(tower, id) {
  return tower.state.messages.find((entry) => entry.id === id)
}

test('#253: one read acknowledges the whole page in one lock and one write', async () => {
  const tower = makeTower([
    message('msg-1', { from: 'worker-m1' }),
    message('msg-2', { from: 'worker-m2' }),
    message('msg-3', { to: 'worker-m2', from: 'tower' }),
    message('msg-4', { to: 'all', from: 'tower' }),
  ])
  const payload = await inbox(tower, { reader: 'tower' })

  assert.deepEqual(payload.messages.map((entry) => entry.id), ['msg-2', 'msg-1'])
  assert.equal(tower.locks, 1, 'the whole returned set settles under one lock')
  assert.equal(tower.writes, 1, 'one state write, not one per message')
  assert.equal(tower.state.revision, 8, 'one revision for the page')
  const acked = new Set(payload.messages.map((entry) => entry.ackAt))
  assert.equal(acked.size, 1, 'one timestamp for the page')
  assert.equal(typeof payload.messages[0].ackAt, 'number')
  assert.equal(stored(tower, 'msg-1').ackAt.tower, payload.messages[0].ackAt)
  assert.equal(stored(tower, 'msg-2').ackAt.tower, payload.messages[0].ackAt)
  assert.equal(payload.unreadRemaining, 0)
  // Only the direct message to a reader that has not acknowledged it is
  // pending; the broadcast is not, and tower mail is direct mail.
  assert.deepEqual(payload.counts, { pending: 1, deadLetter: 0, total: 4 })
  assert.equal(payload.messages[0].deadLetter, false)
})

test('#253: a second read changes nothing and reports the same acknowledgement', async () => {
  const tower = makeTower([message('msg-1'), message('msg-2')])
  const first = await inbox(tower, { reader: 'tower' })
  const second = await inbox(tower, { reader: 'tower', includeRead: true })

  assert.equal(tower.locks, 2, 'each read takes the lock')
  assert.equal(tower.writes, 1, 'a read with nothing new to acknowledge does not write')
  assert.equal(tower.state.revision, 8)
  assert.equal(second.unreadRemaining, 0)
  assert.deepEqual(
    second.messages.map((entry) => [entry.id, entry.ackAt]),
    first.messages.map((entry) => [entry.id, entry.ackAt]),
  )
  // Reading again must not move the acknowledgement: it records when the
  // message was first read, not when the tool was last called.
  assert.equal(stored(tower, 'msg-1').ackAt.tower, first.messages[0].ackAt)
})

test('#253: a message read before ackAt existed is backfilled once from readAt', async () => {
  const tower = makeTower([
    message('msg-1', { readBy: ['tower'], readAt: { tower: 42 } }),
  ])
  const first = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.equal(first.messages[0].ackAt, 42, 'the historical read time is the acknowledgement')
  assert.equal(stored(tower, 'msg-1').ackAt.tower, 42)
  assert.equal(tower.writes, 1, 'the backfill is persisted, not recomputed for display only')

  const second = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.equal(second.messages[0].ackAt, 42)
  assert.equal(tower.writes, 1, 'a backfilled message is settled and never rewritten')
})

test('#253: a dead letter is a message whose target row can never read it', () => {
  const roster = [
    row('worker-retired', 'retired', 'M1'),
    row('worker-failed', 'failed', 'M2'),
    row('worker-missing', 'missing', 'M3'),
    row('worker-interrupted', 'interrupted', 'M4'),
    row('worker-inactive', 'inactive', 'M5'),
    row('worker-stale', 'stale', 'M6'),
    row('worker-replaced', 'retired', 'M7'),
    row('worker-m7-r2', 'reserved', 'M7'),
    row('worker-live', 'active', 'M8'),
  ]
  const messages = [
    message('msg-1', { to: 'worker-retired', from: 'tower' }),
    message('msg-2', { to: 'worker-failed', from: 'tower' }),
    message('msg-3', { to: 'worker-missing', from: 'tower' }),
    message('msg-4', { to: 'worker-interrupted', from: 'tower' }),
    message('msg-5', { to: 'worker-inactive', from: 'tower' }),
    message('msg-6', { to: 'worker-stale', from: 'tower' }),
    message('msg-7', { to: 'worker-replaced', from: 'tower' }),
    message('msg-8', { to: 'worker-unknown', from: 'tower' }),
    message('msg-9', { to: 'all', from: 'tower' }),
    message('msg-10', { to: 'worker-live', from: 'tower' }),
  ]
  const { payload } = inboxView(messages, { reader: 'tower', limit: 20 }, 1000, { roster })
  // retired/failed/missing/interrupted with no live replacement are dead;
  // inactive/stale still occupy the roster and may come back, a retired row
  // with a live replacement on its mission is replaced, not dead, and a
  // broadcast or a direct message to tower can never be dead.
  assert.deepEqual(payload.counts, { pending: 5, deadLetter: 4, total: 10 })
  // Nothing the reader cannot see is claimed, and every message that counts as
  // a dead letter says so to whoever can still see it.
  assert.equal(payload.messages.length, 0)
  const flagFor = (reader, id) => {
    const view = inboxView(messages, { reader, limit: 20 }, 1000, { roster }).payload
    return view.messages.find((entry) => entry.id === id).deadLetter
  }
  assert.equal(flagFor('worker-retired', 'msg-1'), true)
  assert.equal(flagFor('worker-replaced', 'msg-7'), false)
  assert.equal(flagFor('worker-unknown', 'msg-8'), false, 'a message to a name with no row is not a dead letter')
})

test('#253: a dead letter is never pending', () => {
  const roster = [row('worker-gone', 'retired', 'M1'), row('worker-live', 'active', 'M2')]
  const messages = [
    message('msg-1', { to: 'worker-gone', from: 'tower' }),
    message('msg-2', { to: 'worker-live', from: 'tower' }),
  ]
  const { payload } = inboxView(messages, { reader: 'tower', limit: 20 }, 1000, { roster })
  assert.equal(payload.counts.deadLetter, 1)
  assert.equal(payload.counts.pending, 1, 'only the live reader is still expected to answer')
  assert.equal(payload.counts.total, 2)
})

test('#253: one read decrements pending by exactly the messages whose target it was', () => {
  const roster = [row('worker-m2', 'reserved', 'M2')]
  const messages = [
    message('msg-1', { to: 'worker-m2', from: 'tower' }),
    message('msg-2', { to: 'worker-m2', from: 'tower' }),
    message('msg-3', { to: 'tower', from: 'worker-m2' }),
    message('msg-4', { to: 'all', from: 'tower' }),
  ]
  const before = inboxView(messages, { reader: 'worker-m2', limit: 1 }, 1000, { roster }).payload
  assert.equal(before.counts.pending, 3)
  assert.equal(before.unreadRemaining, 2, 'the page is bounded but pending is not')
  assert.equal(before.messages[0].id, 'msg-4', 'the newest message is the broadcast')
  assert.equal(before.messages[0].ackAt, null, 'a broadcast is read, not answered')

  const after = inboxView(messages, { reader: 'worker-m2', limit: 20 }, 2000, { roster }).payload
  assert.equal(after.counts.pending, 1, 'two messages addressed to worker-m2 were acknowledged')
  assert.equal(after.counts.pending, before.counts.pending - 2)
  assert.equal(after.unreadRemaining, 0)
  assert.deepEqual(after.messages.map((entry) => entry.id), ['msg-2', 'msg-1'])
  assert.deepEqual(after.messages.map((entry) => entry.ackAt), [2000, 2000])

  const again = inboxView(messages, { reader: 'worker-m2', limit: 20, includeRead: true }, 3000, { roster }).payload
  assert.equal(again.counts.pending, 1)
  assert.deepEqual(again.messages.map((entry) => entry.id), ['msg-4', 'msg-2', 'msg-1'])
  assert.deepEqual(again.messages.map((entry) => entry.ackAt), [null, 2000, 2000], 'the first read time is the acknowledgement')
})
