import './helpers/ptc-stub.mjs'
// #241/#243/#244: the roster vocabulary is one closed set, and every write of a
// row's lifecycle state goes through one guarded chokepoint.
//
// The defect class: a writer could store any string as `entry.state`, so a
// timeout wrote `unknown` (not a ROSTER_STATES member) and every later consumer
// — prechecks, the watchdog, `tower_inspect` — had to guess whether the child
// was live or dead. These tests plant a bogus state through each public writer
// and assert the write is refused before the row is mutated.
import test from 'node:test'
import assert from 'node:assert/strict'

import { ROSTER_STATES } from '../domain/vocabulary.js'
import {
  ATTEMPT_STATES,
  DEATH_CAUSES,
  TERMINAL_DEATH_CAUSES,
  attemptEndingWording,
  isDeathCause,
  isOrdinaryAttemptEnding,
  isTerminalDeathCause,
} from '../domain/vocabulary.js'

/** A minimal active roster row. */
function fixture(overrides = {}) {
  return {
    name: 'worker-a',
    agentId: 'agent-a',
    role: 'worker',
    missionId: 'M1',
    state: 'active',
    spawnedAt: 1,
    ...overrides,
  }
}

test('setRosterState is the single chokepoint and refuses an out-of-vocabulary state', async () => {
  const collab = await import('../domain/collab/roster.js')
  assert.equal(typeof collab.setRosterState, 'function', 'every roster write goes through setRosterState')

  assert.ok(!ROSTER_STATES.includes('unknown'), 'the old timeout value is not a roster state')
  for (const bogus of ['unknown', 'paused', '', null, undefined, 42]) {
    const row = fixture()
    assert.throws(
      () => collab.setRosterState(row, bogus),
      (error) => {
        assert.equal(error.code, 'invalid-argument', error.message)
        assert.match(error.message, /refusing to write roster state/)
        assert.match(error.message, /legal states are/)
        return true
      },
      `setRosterState(${String(bogus)}) must be refused`,
    )
    assert.equal(row.state, 'active', 'a refused write leaves the previous state unchanged')
  }

  // Every legal state is accepted, including the terminal ones.
  for (const state of ROSTER_STATES) {
    const row = fixture()
    collab.setRosterState(row, state)
    assert.equal(row.state, state)
  }
})

test('applySpawnOutcome validates before mutating: the old "unknown" outcome cannot be stored', async () => {
  const spawn = await import('../domain/collab/spawn.js')
  const row = fixture({ state: 'reserved', reservationId: 'reservation-1' })

  assert.throws(
    () => spawn.applySpawnOutcome(row, { state: 'unknown', detail: 'spawn wait timed out' }, 5),
    (error) => {
      assert.equal(error.code, 'invalid-argument', error.message)
      assert.match(error.message, /unknown/)
      return true
    },
  )
  assert.equal(row.state, 'reserved', 'the row is not partially mutated')
  assert.equal(row.outcome, undefined)
  assert.equal(row.outcomeAt, undefined)

  spawn.applySpawnOutcome(row, { state: 'inactive', detail: 'completed' }, 6)
  assert.equal(row.state, 'inactive')
  assert.equal(row.outcome, 'completed')
})

test('applyInterrupt still records the terminal interrupted state', async () => {
  const spawn = await import('../domain/collab/spawn.js')
  const row = fixture()
  spawn.applyInterrupt(row, { reason: 'runaway loop' }, 7)
  assert.equal(row.state, 'interrupted')
  assert.equal(row.outcome, 'runaway loop')
  assert.equal(row.outcomeAt, 7)
})

test('every roster writer emits only vocabulary states', async () => {
  const roster = await import('../domain/collab/roster.js')

  const revived = fixture({ state: 'stale', stale: true, staleAt: 1 })
  roster.reviveSelfReportedEntry([revived], { missionId: 'M1', agentId: 'agent-a', now: 10 })
  assert.ok(ROSTER_STATES.includes(revived.state))

  const completed = fixture()
  roster.settleSelfReportedCompletion([completed], { missionId: 'M1', agentId: 'agent-a', now: 11 })
  assert.ok(ROSTER_STATES.includes(completed.state))

  const observed = fixture()
  roster.reconcileObservedInactive([observed], { 'agent-a': 'inactive' }, 12)
  assert.ok(ROSTER_STATES.includes(observed.state))

  const retired = fixture()
  roster.retireEntries([retired], ['agent-a'], 13)
  assert.ok(ROSTER_STATES.includes(retired.state))

  const missing = fixture()
  roster.markMissingEntries([missing], ['agent-a'], 14)
  assert.ok(ROSTER_STATES.includes(missing.state))

  const swept = fixture({ spawnedAt: 1 })
  roster.sweepRosterState([swept], { activity: {}, staleMs: 1, authoritative: true, residue: {} }, 100)
  assert.ok(ROSTER_STATES.includes(swept.state))
})

// #265: the death-cause vocabulary is the other closed set. `unknown` is an
// observation, not an ending: it may be stored on an open attempt but never
// accepted as a terminal cause.
test('#265: DEATH_CAUSES is a closed vocabulary and unknown is never terminal', () => {
  assert.deepEqual(DEATH_CAUSES, [
    'report',
    'crash',
    'quota',
    'timeout',
    'cancelled',
    'interrupted',
    'provider',
    'unknown',
  ])
  assert.deepEqual(
    TERMINAL_DEATH_CAUSES,
    ['report', 'crash', 'quota', 'timeout', 'cancelled', 'interrupted', 'provider'],
    'unknown is pending, never an ending',
  )
  assert.deepEqual(ATTEMPT_STATES, ['started', 'ended'])
  assert.equal(isDeathCause('provider'), true)
  assert.equal(isDeathCause('unknown'), true)
  assert.equal(isDeathCause('paused'), false)
  assert.equal(isTerminalDeathCause('unknown'), false)
  assert.equal(isTerminalDeathCause('report'), true)
  assert.equal(isTerminalDeathCause(undefined), false)
})

// #333: one wording helper drives both the notification subject and the
// activity line. Only a report that leaves the row healthy and terminal is
// ordinary; every other combination stays a notification.
test('#333: ending wording is per cause and ordinary only for report on an inactive row', () => {
  assert.equal(attemptEndingWording('report'), 'ended: report')
  assert.equal(attemptEndingWording('interrupted'), 'interrupted')
  for (const cause of ['crash', 'quota', 'timeout', 'cancelled', 'provider']) {
    assert.equal(attemptEndingWording(cause), `died: ${cause}`, `${cause} keeps the death template`)
  }
  assert.equal(isOrdinaryAttemptEnding('report', 'inactive'), true)
  for (const state of ROSTER_STATES.filter((entry) => entry !== 'inactive')) {
    assert.equal(isOrdinaryAttemptEnding('report', state), false, `a report ending on ${state} is not ordinary`)
  }
  assert.equal(isOrdinaryAttemptEnding('report', undefined), false, 'a report with no roster row is not ordinary')
  for (const cause of TERMINAL_DEATH_CAUSES.filter((entry) => entry !== 'report')) {
    assert.equal(isOrdinaryAttemptEnding(cause, 'inactive'), false, `${cause} is never the ordinary ending`)
  }
})
