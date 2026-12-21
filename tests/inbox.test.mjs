import './helpers/ptc-stub.mjs'
// #253: the inbox acknowledges, counts, and names dead letters.
//
// An acknowledgement is durable state (`ackAt` per reader), written under the
// inbox's existing single lock; the reply reports the queue shape as
// `counts {pending, deadLetter, total}` and flags each returned message whose
// target row cannot read it any more. A dead letter is visible, never pending,
// and never an error.
import assert from 'node:assert/strict'
import test from 'node:test'

import { inbox, ackInbox } from '../app/messages.js'
import { inboxView, ackInboxMessages } from '../domain/collab/messages.js'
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

test('ADR 0025/#253: reading is pure; explicit ack settles the whole unread page in one lock and one write', async () => {
  const tower = makeTower([
    message('msg-1', { from: 'worker-m1' }),
    message('msg-2', { from: 'worker-m2' }),
    message('msg-3', { to: 'worker-m2', from: 'tower' }),
    message('msg-4', { to: 'all', from: 'tower' }),
  ])
  const payload = await inbox(tower, { reader: 'tower' })
  assert.deepEqual(payload.messages.map((entry) => entry.id), ['msg-2', 'msg-1'])
  assert.equal(tower.locks, 0, 'a pure inbox read takes no state lock')
  assert.equal(tower.writes, 0, 'a pure inbox read writes nothing')
  assert.equal(tower.state.revision, 7, 'a pure read leaves the revision untouched')
  assert.deepEqual(payload.messages.map((entry) => entry.ackAt), [null, null])
  assert.deepEqual(payload.messages.map((entry) => entry.acknowledged), [false, false])
  assert.deepEqual(payload.messages.map((entry) => entry.ackable), [true, true])
  assert.equal(payload.unreadRemaining, 2)
  assert.deepEqual(payload.counts, { pending: 3, deadLetter: 0, total: 4, ackable: 2, acknowledged: 0 })
  assert.equal(stored(tower, 'msg-1').readBy.includes('tower'), false, 'reading does not acknowledge')

  const receipt = await ackInbox(tower, { reader: 'tower' })
  assert.deepEqual(receipt.acked, ['msg-2', 'msg-1'], 'newest unread page acknowledged')
  assert.equal(tower.locks, 1, 'the explicit ack settles the whole page under one lock')
  assert.equal(tower.writes, 1, 'one state write, not one per message')
  assert.equal(tower.state.revision, 8, 'one revision for the acknowledged page')
  assert.equal(typeof receipt.ackAt, 'number')
  assert.equal(stored(tower, 'msg-1').ackAt.tower, receipt.ackAt)
  assert.equal(stored(tower, 'msg-2').ackAt.tower, receipt.ackAt)
  assert.equal(receipt.unreadRemaining, 0)
  assert.deepEqual(receipt.counts, { pending: 1, deadLetter: 0, total: 4, ackable: 2, acknowledged: 2 })
  const again = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.deepEqual(again.messages.map((entry) => [entry.id, entry.acknowledged, entry.ackAt]), [['msg-2', true, receipt.ackAt], ['msg-1', true, receipt.ackAt]])
  assert.equal(tower.writes, 1, 'a later pure read does not rewrite the acknowledgement')
})

test('#253/ADR 0025: a second pure read changes nothing; explicit ack is idempotent and keeps the first timestamp', async () => {
  const tower = makeTower([message('msg-1'), message('msg-2')])
  const first = await inbox(tower, { reader: 'tower' })
  const second = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.equal(tower.locks, 0, 'pure reads never lock')
  assert.equal(tower.writes, 0, 'pure reads never write')
  assert.equal(tower.state.revision, 7)
  assert.equal(second.unreadRemaining, 2)
  assert.deepEqual(second.messages.map((entry) => [entry.id, entry.ackAt, entry.acknowledged]), [['msg-2', null, false], ['msg-1', null, false]])
  const ack = await ackInbox(tower, { reader: 'tower' })
  assert.equal(tower.writes, 1)
  const third = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.deepEqual(third.messages.map((entry) => [entry.id, entry.ackAt]), [['msg-2', ack.ackAt], ['msg-1', ack.ackAt]])
  const repeat = await ackInbox(tower, { reader: 'tower', ids: ['msg-2', 'msg-1'] })
  assert.deepEqual(repeat.acked, [])
  assert.deepEqual(repeat.alreadyAcknowledged, ['msg-2', 'msg-1'])
  assert.equal(repeat.changed, false)
  assert.equal(tower.writes, 1, 're-acknowledging never rewrites')
  assert.equal(stored(tower, 'msg-1').ackAt.tower, ack.ackAt, 'first acknowledgement time is durable')
})

test('#253/ADR 0025: a legacy read row is shown as acknowledged without a write and backfilled once by explicit ack', async () => {
  const tower = makeTower([message('msg-1', { readBy: ['tower'], readAt: { tower: 42 } })])
  const first = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.equal(first.messages[0].ackAt, 42, 'the historical read time is the displayed acknowledgement')
  assert.equal(first.messages[0].acknowledged, true)
  assert.equal(stored(tower, 'msg-1').ackAt, undefined, 'a pure read never backfills')
  assert.equal(tower.writes, 0)
  const ack = await ackInbox(tower, { reader: 'tower', ids: ['msg-1'] })
  assert.deepEqual(ack.alreadyAcknowledged, ['msg-1'])
  assert.equal(stored(tower, 'msg-1').ackAt.tower, 42, 'the historical read time becomes the durable ack')
  assert.equal(tower.writes, 1, 'explicit ack persists the backfill')
  const repeat = await ackInbox(tower, { reader: 'tower', ids: ['msg-1'] })
  assert.equal(repeat.changed, false)
  assert.equal(tower.writes, 1, 'a backfilled message is settled and never rewritten')
  const second = await inbox(tower, { reader: 'tower', includeRead: true })
  assert.equal(second.messages[0].ackAt, 42)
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
  assert.deepEqual(payload.counts, { pending: 5, deadLetter: 4, total: 10, ackable: 0, acknowledged: 0 })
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

test('#253/ADR 0025: explicit acknowledgement decrements pending by exactly the messages its target owns; broadcasts stay marked', () => {
  const roster = [row('worker-m2', 'reserved', 'M2')]
  const messages = [
    message('msg-1', { to: 'worker-m2', from: 'tower' }),
    message('msg-2', { to: 'worker-m2', from: 'tower' }),
    message('msg-3', { to: 'tower', from: 'worker-m2' }),
    message('msg-4', { to: 'all', from: 'tower' }),
  ]
  const before = inboxView(messages, { reader: 'worker-m2', limit: 1 }, 1000, { roster }).payload
  assert.equal(before.counts.pending, 3)
  assert.equal(before.counts.ackable, 2)
  assert.equal(before.counts.acknowledged, 0)
  assert.equal(before.unreadRemaining, 3, 'the page is bounded but unread is not')
  assert.equal(before.messages[0].id, 'msg-4', 'the newest message is the broadcast')
  assert.equal(before.messages[0].broadcast, true)
  assert.equal(before.messages[0].ackable, false, 'a broadcast is read, not answered as a direct message')
  assert.equal(before.messages[0].ackAt, null)

  const receipt = ackInboxMessages(messages, { reader: 'worker-m2', ids: ['msg-2', 'msg-1'] }, 2000, { roster })
  assert.deepEqual(receipt.acked, ['msg-2', 'msg-1'])
  assert.equal(receipt.changed, true)
  const after = inboxView(messages, { reader: 'worker-m2', limit: 20 }, 2000, { roster }).payload
  assert.equal(after.counts.pending, 1, 'two messages addressed to worker-m2 were acknowledged')
  assert.equal(after.counts.pending, before.counts.pending - 2)
  assert.deepEqual(after.counts, { pending: 1, deadLetter: 0, total: 4, ackable: 2, acknowledged: 2 })
  assert.equal(after.unreadRemaining, 1, 'only the broadcast is still unread')
  assert.deepEqual(after.messages.map((entry) => entry.id), ['msg-4'])

  const again = inboxView(messages, { reader: 'worker-m2', limit: 20, includeRead: true }, 3000, { roster }).payload
  assert.equal(again.counts.pending, 1)
  assert.deepEqual(again.messages.map((entry) => entry.id), ['msg-4', 'msg-2', 'msg-1'])
  assert.deepEqual(again.messages.map((entry) => entry.ackAt), [null, 2000, 2000], 'the acknowledgement time is durable')
  assert.deepEqual(again.messages.map((entry) => entry.acknowledged), [false, true, true])

  const broadcastAck = ackInboxMessages(messages, { reader: 'worker-m2', ids: ['msg-4'] }, 4000, { roster })
  assert.deepEqual(broadcastAck.acked, ['msg-4'])
  assert.deepEqual(broadcastAck.broadcast, ['msg-4'])
  assert.equal(messages.find((entry) => entry.id === 'msg-4').ackAt, undefined, 'a broadcast stays read, never an answered direct message')
  assert.equal(messages.find((entry) => entry.id === 'msg-4').readBy.includes('worker-m2'), true)
  const done = inboxView(messages, { reader: 'worker-m2', limit: 20, includeRead: true }, 4000, { roster }).payload
  assert.equal(done.unreadRemaining, 0)
  assert.equal(done.counts.pending, 1, 'the unanswered message for tower still asks')
})

function reportMessage(id, from, missionId, overrides = {}) {
  return message(id, {
    from,
    subject: `${from} died: report`,
    body: `attempt attempt-${id} for ${from} on ${missionId} ended: report.\ndetail: completed`,
    at: 100,
    kind: 'agent-died',
    attemptId: `attempt-${id}`,
    missionId,
    cause: 'report',
    ...overrides,
  })
}

function legacyReportMessage(id, from, missionId, overrides = {}) {
  return message(id, {
    from,
    subject: `${from} died: report`,
    body: `attempt attempt-${id} for ${from} on ${missionId} ended: report.\ndetail: completed`,
    at: 100,
    missionId,
    ...overrides,
  })
}

test('#333: legacy text-only report notifications settle from healthy terminal rows only', () => {
  const roster = [
    row('legacy-old', 'inactive', 'M1'),
    row('legacy-new', 'inactive', 'M2'),
    row('legacy-body', 'inactive', 'M3'),
    row('legacy-signal', 'inactive', 'M4'),
    { ...row('legacy-replaced', 'retired', 'M5'), outcome: 'replaced by legacy-replaced-2', outcomeAt: 500 },
    { ...row('legacy-replaced-late', 'retired', 'M6'), outcome: 'replaced by legacy-m6-2', outcomeAt: 50 },
    row('legacy-failed', 'failed', 'M7'),
    row('legacy-missing', 'missing', 'M8'),
    row('legacy-interrupted', 'interrupted', 'M9'),
    row('legacy-stale', 'stale', 'M10'),
    row('legacy-live', 'active', 'M11'),
  ]
  const messages = [
    // 1: old subject, old body template, inactive row -> settled.
    legacyReportMessage('msg-1', 'legacy-old', 'M1'),
    // 2: corrected wording, exact subject, inactive row -> settled.
    legacyReportMessage('msg-2', 'legacy-new', 'M2', { subject: 'legacy-new ended: report' }),
    // 3: an exact old template body line alone identifies the legacy notification.
    message('msg-3', {
      from: 'legacy-body',
      subject: 'Worker update',
      body: 'attempt attempt-msg-3 for legacy-body on M3 ended: report.\ndetail: completed',
      missionId: 'M3',
      at: 100,
    }),
    // 4: the old template allowed an optional signal before the final period.
    message('msg-4', {
      from: 'legacy-signal',
      subject: 'Worker update',
      body: 'attempt attempt-msg-4 for legacy-signal on M4 ended: report (SIGKILL).\ndetail: completed',
      missionId: 'M4',
      at: 100,
    }),
    // 5: a replacement retired the healthy row after the legacy report.
    legacyReportMessage('msg-5', 'legacy-replaced', 'M5'),
    // 6: the row was already retired before the report; its replacement came too early to settle it.
    legacyReportMessage('msg-6', 'legacy-replaced-late', 'M6'),
    // 7-12: the legacy notification's row is not healthy and terminal.
    legacyReportMessage('msg-7', 'legacy-failed', 'M7'),
    legacyReportMessage('msg-8', 'legacy-missing', 'M8'),
    legacyReportMessage('msg-9', 'legacy-interrupted', 'M9'),
    legacyReportMessage('msg-10', 'legacy-stale', 'M10'),
    legacyReportMessage('msg-11', 'legacy-live', 'M11'),
    legacyReportMessage('msg-12', 'legacy-no-row', 'M404'),
  ]
  const { payload } = inboxView(messages, { reader: 'observer', limit: 100 }, 1000, { roster })
  assert.deepEqual(
    payload.counts,
    { pending: 7, deadLetter: 0, total: 12, ackable: 0, acknowledged: 0 },
    'only the five legacy reports on healthy/inactive or replacement-retired rows settle; the other seven still ask',
  )
  assert.equal(payload.messages.length, 0)

  // Settled legacy rows stay listed on a plain tower read until read (history
  // is not rewritten), but they never inflate pending.
  const stored = structuredClone(messages)
  const plain = inboxView(stored, { reader: 'tower', limit: 100 }, 2000, { roster }).payload
  const byId = new Map(plain.messages.map((entry) => [entry.id, entry]))
  for (const id of ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5']) {
    assert.ok(byId.has(id), `settled legacy report ${id} stays listed until read`)
    assert.equal(byId.get(id).deadLetter, false)
  }
  assert.equal(byId.get('msg-1').subject, 'legacy-old died: report', 'stored wording is not rewritten')
  assert.equal(stored.find((entry) => entry.id === 'msg-1').ackAt, undefined, 'a pure read acknowledges nothing, not even a legacy report row')
  assert.equal(stored.find((entry) => entry.id === 'msg-1').readBy.includes('tower'), false)
})

test('#333: every structured attempt notification stays pending, including report on inactive or replacement-retired rows', () => {
  const roster = [
    row('structured-idle', 'inactive', 'M1'),
    { ...row('structured-replaced', 'retired', 'M2'), outcome: 'replaced by structured-replaced-2', outcomeAt: 500 },
    row('structured-failed', 'failed', 'M3'),
    row('structured-missing', 'missing', 'M4'),
    row('structured-interrupted', 'interrupted', 'M5'),
    row('structured-stale', 'stale', 'M6'),
    row('structured-live', 'active', 'M7'),
    row('structured-kind-only', 'inactive', 'M8'),
    row('structured-cause-only', 'inactive', 'M9'),
  ]
  const messages = [
    reportMessage('msg-1', 'structured-idle', 'M1', { subject: 'structured-idle ended: report' }),
    // 2: R323 F257-1 regression: the structured abnormal report came first, a
    // replacement retired the row afterwards, and it still needs a decision.
    reportMessage('msg-2', 'structured-replaced', 'M2', { subject: 'structured-replaced ended: report' }),
    reportMessage('msg-3', 'structured-failed', 'M3', { subject: 'structured-failed ended: report' }),
    reportMessage('msg-4', 'structured-missing', 'M4', { subject: 'structured-missing ended: report' }),
    reportMessage('msg-5', 'structured-interrupted', 'M5', { subject: 'structured-interrupted ended: report' }),
    reportMessage('msg-6', 'structured-stale', 'M6', { subject: 'structured-stale ended: report' }),
    reportMessage('msg-7', 'structured-live', 'M7', { subject: 'structured-live ended: report' }),
    // 8-9: either structured field alone marks the message as new-shape and abnormal.
    legacyReportMessage('msg-8', 'structured-kind-only', 'M8', { subject: 'structured-kind-only ended: report', kind: 'agent-died' }),
    legacyReportMessage('msg-9', 'structured-cause-only', 'M9', { subject: 'structured-cause-only ended: report', cause: 'report' }),
  ]
  const { payload } = inboxView(messages, { reader: 'observer', limit: 100 }, 1000, { roster })
  assert.deepEqual(
    payload.counts,
    { pending: 9, deadLetter: 0, total: 9, ackable: 0, acknowledged: 0 },
    'no structured attempt notification is ever settled by the ordinary-report rule',
  )
})

test('#333: decision mail mentioning ended: report in prose stays pending', () => {
  const roster = [
    row('mail-idle', 'inactive', 'M1'),
    row('mail-peer', 'active', 'M2'),
  ]
  const messages = [
    // 1: R323 F257-3 regression: the exact phrase in an ordinary decision body.
    message('msg-1', {
      from: 'mail-idle',
      subject: 'Question about scope',
      body: 'The previous child ended: report. Should we proceed?',
      at: 100,
    }),
    // 2: even the old "died: report" phrase is not a legacy shape inside prose.
    message('msg-2', {
      from: 'mail-idle',
      subject: 'Question about scope',
      body: 'The child died: report.\nWe still need a decision.',
      at: 100,
    }),
    // 3: the subject must be exactly the sender's legacy notification, not a reply that mentions it.
    message('msg-3', { from: 'mail-idle', subject: 'Re: mail-idle died: report', body: 'needs a decision', at: 100 }),
    // 4: the template must start a line, not appear mid-sentence.
    message('msg-4', {
      from: 'mail-idle',
      subject: 'Question about scope',
      body: 'Please note attempt attempt-1 for mail-idle on M1 ended: report. Should we proceed?',
      at: 100,
    }),
    // 5: the exact subject must name this sender, not someone else.
    message('msg-5', { from: 'mail-idle', subject: 'worker-other died: report', body: 'needs a decision', at: 100 }),
    // 6: a legacy-shaped text addressed to a peer rather than tower is ordinary mail.
    message('msg-6', {
      to: 'mail-peer',
      from: 'mail-idle',
      subject: 'mail-idle died: report',
      body: 'attempt attempt-1 for mail-idle on M1 ended: report.',
      at: 100,
    }),
  ]
  const { payload } = inboxView(messages, { reader: 'observer', limit: 100 }, 1000, { roster })
  assert.deepEqual(
    payload.counts,
    { pending: 6, deadLetter: 0, total: 6, ackable: 0, acknowledged: 0 },
    'ordinary decision mail is never settled by a report phrase mention',
  )
})

test('#333/ADR 0025: tower_inbox pure read keeps only a settled legacy report out of pending; explicit ack settles returned mail', async () => {
  const tower = makeTower(
    [
      legacyReportMessage('msg-1', 'worker-old', 'M1'),
      reportMessage('msg-2', 'worker-bad', 'M2', { subject: 'worker-bad ended: report', at: 10 }),
      reportMessage('msg-3', 'worker-structured', 'M3', { subject: 'worker-structured ended: report', at: 20 }),
      message('msg-4', { from: 'worker-old', subject: 'Decision needed', body: 'still waiting', at: 30 }),
    ],
    [row('worker-old', 'inactive', 'M1'), row('worker-bad', 'failed', 'M2'), row('worker-structured', 'inactive', 'M3')],
  )
  const payload = await inbox(tower, { reader: 'tower', limit: 1 })
  assert.deepEqual(payload.messages.map((entry) => entry.id), ['msg-4'])
  assert.equal(tower.locks, 0)
  assert.equal(tower.writes, 0)
  assert.equal(tower.state.revision, 7)
  assert.equal(payload.messages[0].acknowledged, false)
  assert.equal(stored(tower, 'msg-1').ackAt, undefined, 'the settled legacy row was not read or rewritten')
  assert.deepEqual(
    payload.counts,
    { pending: 3, deadLetter: 0, total: 4, ackable: 3, acknowledged: 0 },
    'msg-2 (structured report, failed row), msg-3 (structured report, inactive row) and the unread decision msg-4 still ask; only legacy msg-1 is settled',
  )
  const receipt = await ackInbox(tower, { reader: 'tower', ids: ['msg-4'] })
  assert.deepEqual(receipt.acked, ['msg-4'])
  assert.equal(tower.locks, 1)
  assert.equal(tower.writes, 1, 'only explicit ack writes')
  assert.equal(tower.state.revision, 8)
  assert.equal(typeof stored(tower, 'msg-4').ackAt.tower, 'number')
  assert.deepEqual(receipt.counts, { pending: 2, deadLetter: 0, total: 4, ackable: 3, acknowledged: 1 })
  const after = await inbox(tower, { reader: 'tower' })
  assert.deepEqual(after.messages.map((entry) => entry.id), ['msg-3', 'msg-2', 'msg-1'])
  assert.equal(tower.writes, 1, 'the follow-up pure read does not write')
})
