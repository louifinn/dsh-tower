import './helpers/ptc-stub.mjs'
// ADR 0025 / #357: the single state-commit gateway derives automatic events
// from committed transitions only. These deterministic draft tests cover the
// central diff for mission transitions, new review rows and roster endings,
// plus the exclusions that must never notify anyone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { applyAutomaticStateEvents, captureAutomaticSnapshot, queueCommittedAutomaticEvents } from '../app/auto-events.js'
import { validateState } from '../domain/state.js'

function fixture() {
  const mission = (id, status) => ({
    id, title: id, kind: 'build', status, scope: ['src/**'], deps: [], tasks: [], blockers: [], notes: [], references: [],
    reviewPolicy: 'required-clean', reviewExemptionReason: '', owner: 'tower',
    worktree: { path: '/wt/' + id, branch: 'tower/' + id.toLowerCase(), baseCommit: 'abc', createdAt: 1, realPath: '/wt/' + id },
    reviews: [],
  })
  return {
    schemaVersion: 5,
    revision: 7,
    base: 'main',
    createdAt: 1,
    updatedAt: 1000,
    dirtyBase: false,
    caseInsensitive: true,
    towerAgentId: 'root',
    missions: [mission('M1', 'active'), mission('M2', 'planned')],
    reviews: [],
    roster: [
      { name: 'worker', role: 'worker', state: 'active', agentId: 'w1', missionId: 'M1', parentSessionId: 'root' },
    ],
    messages: [],
    events: [],
    eventSeq: 0,
  }
}

function towerFor(state) {
  return { loadedSnapshot: captureAutomaticSnapshot(state) }
}

test('central diff: notes, pause, planned→active and ordinary edits emit nothing', () => {
  const state = fixture()
  const tower = towerFor(state)
  state.revision += 1
  state.missions[0].status = 'paused'
  state.missions[1].status = 'active'
  state.missions[0].notes = ['a note']
  assert.deepEqual(applyAutomaticStateEvents(tower, state, { now: 1100 }), [])
  assert.equal(state.events.length, 0)
  assert.equal(state.messages.length, 0)
  // Reopening a paused mission is likewise not one of the four key statuses.
  state.missions[0].status = 'active'
  assert.deepEqual(applyAutomaticStateEvents(tower, state, { now: 1200 }), [])
  assert.equal(state.eventSeq, 0)
})

test('central diff: a real terminal mission transition derives one router-owned notice and validates', () => {
  const state = fixture()
  const tower = towerFor(state)
  state.revision += 1
  state.missions[0].blockers = ['waiting on review']
  state.missions[0].status = 'blocked'
  const appended = applyAutomaticStateEvents(tower, state, { now: 1300 })
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'mission.blocked')
  assert.equal(appended[0].recipient, 'tower')
  assert.equal(appended[0].recipientAgentId, 'root')
  assert.equal(state.events.length, 1)
  assert.equal(state.messages.length, 1)
  assert.equal(state.messages[0].id, appended[0].noticeId)
  assert.equal(state.messages[0].to, 'tower')
  assert.equal(state.messages[0].eventId, appended[0].id)
  assert.doesNotThrow(() => validateState(state))
  queueCommittedAutomaticEvents(tower, state)
  assert.deepEqual(tower.pendingAutoEvents.map((event) => event.id), [appended[0].id])
  // Re-applying the same committed draft is a dedupe no-op, not a second notice.
  assert.deepEqual(applyAutomaticStateEvents(tower, state, { now: 1400 }), [])
  assert.equal(state.messages.length, 1)
})

test('central diff: a new review row emits review.verdict to the tower, and an existing row never re-emits', () => {
  const state = fixture()
  const tower = towerFor(state)
  state.revision += 1
  state.reviews.push({
    id: 'RV7', missionId: 'M1', round: 2, reviewer: 'reviewer', status: 'changes-requested', mergeVerdict: 'reject',
    reviewedCommit: 'abc123', createdAt: 1500,
  })
  const appended = applyAutomaticStateEvents(tower, state, { now: 1500 })
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'review.verdict')
  assert.equal(appended[0].recipient, 'tower')
  assert.equal(appended[0].reviewId, 'RV7')
  assert.equal(state.messages.length, 1)
  assert.match(appended[0].summary, /RV7.*changes-requested.*reject/)
  queueCommittedAutomaticEvents(tower, state)
  // Snapshot advanced: editing metadata on an already emitted review is silent.
  state.revision += 1
  state.reviews[0].summary = 'edited'
  assert.deepEqual(applyAutomaticStateEvents(tower, state, { now: 1600 }), [])
  assert.equal(state.messages.length, 1)
})

test('central diff: a central roster ending routes to the parent once; an attempt-ended event suppresses the duplicate', () => {
  const state = fixture()
  const tower = towerFor(state)
  state.revision += 1
  state.roster[0].state = 'inactive'
  const appended = applyAutomaticStateEvents(tower, state, { now: 1700 })
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'agent.inactive')
  assert.equal(appended[0].recipient, 'tower') // parentSessionId 'root' is the captured tower root agent
  assert.equal(state.messages.length, 1)

  const second = fixture()
  const secondTower = towerFor(second)
  second.revision += 1
  second.roster[0].state = 'failed'
  second.eventSeq = 1
  second.events.push({
    id: 'evt-1', seq: 1, type: 'agent.died', key: 'attempt:w1:failed', recipient: 'worker', recipientAgentId: 'root',
    agentId: 'w1', rosterName: 'worker', status: 'failed', summary: 'attempt failed', noticeId: 'msg-1', at: 1800, wake: null,
  })
  second.messages.push({ id: 'msg-1', from: 'tower-events', to: 'worker', kind: 'agent-died', subject: 'attempt failed', body: 'attempt failed', createdAt: 1800, eventId: 'evt-1', eventType: 'agent.died' })
  assert.deepEqual(applyAutomaticStateEvents(secondTower, second, { now: 1800 }), [])
  assert.equal(second.messages.length, 1)
})
