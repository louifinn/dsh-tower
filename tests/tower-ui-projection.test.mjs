import './helpers/ptc-stub.mjs'
// #269 / ADR 0022: pure read-only towerUi projection contract.
// These tests exercise domain/tower-ui-projection.js only (no fs, no Host):
// shapes, totals, ordering, paging, cursor reset, bounds, taskDetail and
// JSON-safety/determinism. Run with: node --test tests/tower-ui-projection.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  TOWER_UI_MAX_BLOCKERS,
  TOWER_UI_MAX_MISSION_ID_CODE_POINTS,
  TOWER_UI_MAX_SCOPE_ENTRIES,
  TOWER_UI_MAX_TASKS,
  TOWER_UI_MAX_TEXT_CODE_POINTS,
  TOWER_UI_SNAPSHOT_DEFAULT_LIMIT,
  TOWER_UI_SNAPSHOT_MAX_LIMIT,
  emptyTotals,
  normalizeSnapshotRequest,
  normalizeTaskDetailRequest,
  projectSnapshot,
  projectTaskDetail,
  projectionTaskCounts,
  projectionTotals,
  unavailableSnapshot,
  unavailableTaskDetail,
} from '../domain/tower-ui-projection.js'
import { TowerToolError } from '../domain/errors.js'

function mission(id, overrides = {}) {
  return {
    id,
    title: `Mission ${id}`,
    kind: 'build',
    status: 'planned',
    scope: ['src/**'],
    deps: [],
    tasks: [],
    blockers: [],
    owner: null,
    ...overrides,
  }
}

function state(revision, missions) {
  return { schemaVersion: 5, revision, missions }
}

function assertInvalidArgument(fn, pattern) {
  assert.throws(
    fn,
    (error) => {
      assert.ok(error instanceof TowerToolError, `expected TowerToolError, got ${error}`)
      assert.equal(error.code, 'invalid-argument')
      assert.equal(typeof error.nextAction, 'string')
      assert.ok(error.nextAction.length > 0)
      assert.match(error.message, /\[tower:invalid-argument\]/)
      if (pattern) assert.match(error.message, pattern)
      return true
    },
  )
}

test('empty and missing state project an active empty snapshot at revision 0', () => {
  for (const input of [null, undefined, { missions: [] }]) {
    const result = projectSnapshot(input, {})
    assert.deepEqual(result, {
      active: true,
      available: true,
      revision: 0,
      totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 },
      missions: [],
      nextCursor: null,
    })
    assert.deepEqual(Object.keys(result), ['active', 'available', 'revision', 'totals', 'missions', 'nextCursor'])
    assert.equal('cursorReset' in result, false)
  }
  const withRevision = projectSnapshot(state(7, []), {})
  assert.equal(withRevision.revision, 7)
  assert.deepEqual(withRevision.totals, emptyTotals())
})

test('task counts separate inProgress from open and remain compatible with old tasks', () => {
  const counts = projectionTaskCounts([
    { text: 'a', status: 'open' },
    { text: 'b', status: 'in_progress' },
    { text: 'c', status: 'done' },
    { text: 'd', status: 'dropped', note: 'reason' },
  ])
  assert.deepEqual(counts, { total: 4, done: 1, open: 1, dropped: 1, inProgress: 1 })
  assert.equal(counts.open + counts.inProgress + counts.done + counts.dropped, counts.total)
  assert.deepEqual(projectionTaskCounts([{ text: 'old', status: 'open' }, { text: 'old done', status: 'done' }]), {
    total: 2,
    done: 1,
    open: 1,
    dropped: 0,
    inProgress: 0,
  })
  assert.deepEqual(projectionTaskCounts(undefined), { total: 0, done: 0, open: 0, dropped: 0, inProgress: 0 })
})

test('snapshot rows carry only the bounded contract fields and derived execution', () => {
  const rich = mission('M1', {
    title: 'Rich mission',
    kind: 'artifact',
    status: 'active',
    owner: 'worker:amy',
    updatedAt: 1234,
    notes: ['private note body'],
    reviews: [{ notes: 'private review body' }],
    artifacts: ['dist/huge.bin'],
    scope: ['a/**', 'b/**'],
    blockers: ['waiting'],
    tasks: [
      { text: 'one', status: 'done' },
      { text: 'two', status: 'in_progress' },
      { text: 'three', status: 'open' },
      { text: 'four', status: 'dropped', note: 'nope' },
    ],
  })
  const result = projectSnapshot(state(3, [rich]), {})
  assert.equal(result.revision, 3)
  assert.equal(result.missions.length, 1)
  const row = result.missions[0]
  assert.deepEqual(Object.keys(row), ['id', 'title', 'kind', 'status', 'execution', 'owner', 'tasks', 'updatedAt'])
  assert.deepEqual(row, {
    id: 'M1',
    title: 'Rich mission',
    kind: 'artifact',
    status: 'active',
    execution: 'executing',
    owner: 'worker:amy',
    tasks: { total: 4, done: 1, open: 1, dropped: 1, inProgress: 1 },
    updatedAt: 1234,
  })
  const serialized = JSON.stringify(result)
  assert.doesNotMatch(serialized, /private note body|private review body|dist\/huge\.bin/)
  assert.equal(Object.keys(row).includes('notes'), false)
  assert.equal(Object.keys(row).includes('reviews'), false)
  assert.equal(Object.keys(row).includes('scope'), false)
  assert.equal(Object.keys(row).includes('blockers'), false)
  assert.equal(Object.keys(row.tasks).includes('tasks'), false)
})

test('owner and updatedAt normalize missing or non-finite persisted values to null', () => {
  const result = projectSnapshot(
    state(1, [
      mission('M1', { owner: undefined, updatedAt: undefined }),
      mission('M2', { owner: '', updatedAt: Number.NaN }),
      mission('M3', { owner: null, updatedAt: Number.POSITIVE_INFINITY }),
    ]),
    {},
  )
  for (const row of result.missions) {
    assert.equal(row.owner, null)
    assert.equal(row.updatedAt, null)
  }
  assert.equal(result.missions.every((row) => row.execution === 'idle'), true)
  assert.equal(JSON.stringify(result).includes('null'), true)
  assert.equal(JSON.stringify(result).includes('undefined'), false)
})

test('totals aggregate every live mission, not only the current page', () => {
  const missions = [
    mission('M1', { status: 'completed', tasks: [{ text: 'a', status: 'done' }, { text: 'b', status: 'done' }] }),
    mission('M2', { status: 'merged', tasks: [{ text: 'a', status: 'done' }] }),
    mission('M3', {
      status: 'active',
      updatedAt: 500,
      tasks: [{ text: 'a', status: 'in_progress' }, { text: 'b', status: 'open' }],
    }),
    mission('M4', { status: 'blocked', blockers: ['wait'], tasks: [{ text: 'a', status: 'open' }] }),
    mission('M5', { status: 'paused', tasks: [{ text: 'a', status: 'in_progress' }] }),
    mission('M6', { status: 'planned' }),
    mission('M7', { status: 'abandoned', tasks: [{ text: 'a', status: 'dropped', note: 'why' }] }),
    mission('M8', { status: 'completed' }),
  ]
  const all = projectSnapshot(state(9, missions), { limit: 100 })
  assert.deepEqual(all.totals, { missions: 8, done: 3, open: 4, inProgress: 2, executing: 2 })
  assert.deepEqual(projectionTotals(missions), all.totals)
  const page = projectSnapshot(state(9, missions), { limit: 2 })
  assert.equal(page.missions.length, 2)
  assert.deepEqual(page.totals, all.totals, 'totals are workspace-wide on every page')
  const last = projectSnapshot(state(9, missions), { limit: 2, cursor: page.nextCursor })
  assert.equal(last.missions.length, 2)
  assert.deepEqual(last.totals, all.totals)
})

test('mission order is updatedAt descending then id code-unit ascending, independent of input order', () => {
  const missions = [
    mission('M10', { updatedAt: 200 }),
    mission('M2', { updatedAt: 300 }),
    mission('M1', { updatedAt: 300 }),
    mission('M3', { updatedAt: undefined }),
    mission('M4', { updatedAt: 100 }),
    mission('M5', { updatedAt: 300 }),
  ]
  const expected = ['M1', 'M2', 'M5', 'M10', 'M4', 'M3']
  assert.deepEqual(projectSnapshot(state(1, missions), {}).missions.map((row) => row.id), expected)
  assert.deepEqual(projectSnapshot(state(1, [...missions].reverse()), {}).missions.map((row) => row.id), expected)
  const rotated = [...missions.slice(3), ...missions.slice(0, 3)]
  assert.deepEqual(projectSnapshot(state(1, rotated), {}).missions.map((row) => row.id), expected)
})

test('default limit is 40 and pagination walks every live mission once without gaps or duplicates', () => {
  assert.equal(TOWER_UI_SNAPSHOT_DEFAULT_LIMIT, 40)
  assert.equal(TOWER_UI_SNAPSHOT_MAX_LIMIT, 100)
  const missions = Array.from({ length: 45 }, (_, index) => mission(`M${String(index + 1)}`, { updatedAt: 1000 - index }))
  const first = projectSnapshot(state(4, missions), {})
  assert.equal(first.missions.length, 40)
  assert.equal(typeof first.nextCursor, 'string')
  const second = projectSnapshot(state(4, missions), { cursor: first.nextCursor })
  assert.equal(second.missions.length, 5)
  assert.equal(second.nextCursor, null)
  const combined = [...first.missions, ...second.missions]
  assert.equal(combined.length, 45)
  assert.equal(new Set(combined.map((row) => row.id)).size, 45)
  assert.deepEqual(combined.map((row) => row.id), missions.map((entry) => entry.id))
})

test('limit boundaries: 1 and 100 accepted; zero, negative, non-integer, too large and non-number rejected', () => {
  const missions = Array.from({ length: 101 }, (_, index) => mission(`M${index + 1}`, { updatedAt: 1000 - index }))
  const one = projectSnapshot(state(1, missions), { limit: 1 })
  assert.equal(one.missions.length, 1)
  const hundred = projectSnapshot(state(1, missions), { limit: 100 })
  assert.equal(hundred.missions.length, 100)
  assert.notEqual(hundred.nextCursor, null)
  const last = projectSnapshot(state(1, missions), { limit: 100, cursor: hundred.nextCursor })
  assert.equal(last.missions.length, 1)
  assert.equal(last.nextCursor, null)
  for (const limit of [0, -1, 1.5, 101, 1000, Number.NaN, Number.POSITIVE_INFINITY, '2', null, true, {}, []]) {
    assertInvalidArgument(() => projectSnapshot(state(1, missions), { limit }), /limit must be an integer between 1 and 100/)
    assertInvalidArgument(() => normalizeSnapshotRequest({ sessionId: 's', limit }), /limit must be an integer between 1 and 100/)
  }
})

test('cursor is opaque, strictly parsed, and invalid cursors are invalid-argument', () => {
  const missions = Array.from({ length: 5 }, (_, index) => mission(`M${index + 1}`, { updatedAt: 100 - index }))
  const first = projectSnapshot(state(2, missions), { limit: 2 })
  assert.equal(typeof first.nextCursor, 'string')
  assert.doesNotMatch(first.nextCursor, /\s/)
  assert.equal('cursorReset' in first, false)
  const invalid = [
    '', 'garbage', 'tu1', 'tu1.2', 'tu1.2.0', 'tu1.2.', 'tu1..2', 'tu1.-1.0', 'tu1.2.-1', 'tu1.2.0x', 'tu1.2.0 ',
    'tu1.02.0', 'tu1.2.01', 'tu2.2.0', 'tu1.999999999999999999999.0', 'tu1.2.999999999999999999999',
    'tu1.default.2.0.0', 'tu1.bad scope.2.0', 'tu1..2.0', 'tu1.default.02.0', 'tu1.default.2.01', 'tu1.default.-1.0',
    'tu1.default.999999999999999999999.0', 'tu1.default.2.999999999999999999999', ' TU1.default.2.0', 123, null, {}, [],
  ]
  for (const cursor of invalid) {
    assertInvalidArgument(() => projectSnapshot(state(2, missions), { cursor }), /cursor/)
    assertInvalidArgument(() => normalizeSnapshotRequest({ sessionId: 's', cursor }), /cursor/)
  }
})

test('a cursor from an older revision resets to the first page of the new revision with cursorReset:true', () => {
  const missions = Array.from({ length: 5 }, (_, index) => mission(`M${index + 1}`, { updatedAt: 100 - index }))
  const oldFirst = projectSnapshot(state(1, missions), { limit: 2 })
  const oldSecond = projectSnapshot(state(1, missions), { limit: 2, cursor: oldFirst.nextCursor })
  assert.deepEqual(oldSecond.missions.map((row) => row.id), ['M3', 'M4'])
  assert.equal('cursorReset' in oldSecond, false)

  const newer = state(2, missions.map((entry) => ({ ...entry })))
  const reset = projectSnapshot(newer, { limit: 2, cursor: oldSecond.nextCursor })
  assert.equal(reset.revision, 2)
  assert.equal(reset.cursorReset, true)
  assert.deepEqual(reset.missions.map((row) => row.id), ['M1', 'M2'])
  assert.equal(typeof reset.nextCursor, 'string')
  assert.notEqual(reset.nextCursor, oldFirst.nextCursor, 'the new cursor carries the new revision')
  const continued = projectSnapshot(newer, { limit: 2, cursor: reset.nextCursor })
  assert.equal('cursorReset' in continued, false)
  assert.deepEqual(continued.missions.map((row) => row.id), ['M3', 'M4'])

  // Even a non-first-page cursor from the old revision resets, and an emptied state resets to an empty first page.
  const resetOnEmpty = projectSnapshot(state(3, []), { cursor: oldSecond.nextCursor ?? '' })
  assert.equal(resetOnEmpty.cursorReset, true)
  assert.deepEqual(resetOnEmpty.missions, [])
  assert.equal(resetOnEmpty.nextCursor, null)
})

test('a same-revision cursor past the end returns an empty final page', () => {
  const missions = [mission('M1'), mission('M2')]
  const first = projectSnapshot(state(5, missions), { limit: 1 })
  const last = projectSnapshot(state(5, missions), { limit: 1, cursor: first.nextCursor })
  assert.equal(last.nextCursor, null)
  const beyond = projectSnapshot(state(5, missions), { limit: 1, cursor: last.nextCursor ?? 'tu1.default.5.99' })
  assert.equal(beyond.nextCursor, null)
  assert.deepEqual(beyond.missions, [])
  assert.equal('cursorReset' in beyond, false)
  const explicitBeyond = projectSnapshot(state(5, missions), { limit: 1, cursor: 'tu1.default.5.99' })
  assert.deepEqual(explicitBeyond.missions, [])
  assert.equal(explicitBeyond.nextCursor, null)
})

test('cursors are bound to their issuing session/repository scope as well as revision', () => {
  const missions = Array.from({ length: 5 }, (_, index) => mission(`M${index + 1}`, { updatedAt: 100 - index }))
  const alpha = projectSnapshot(state(4, missions), { limit: 2, scope: 'scope-alpha' })
  const beta = projectSnapshot(state(4, missions), { limit: 2, scope: 'scope-beta' })
  assert.equal(typeof alpha.nextCursor, 'string')
  assert.equal(typeof beta.nextCursor, 'string')
  assert.notEqual(alpha.nextCursor, beta.nextCursor, 'different scopes issue different opaque cursors')
  // Same scope and revision continues from the second page.
  const alphaNext = projectSnapshot(state(4, missions), { limit: 2, scope: 'scope-alpha', cursor: alpha.nextCursor })
  assert.deepEqual(alphaNext.missions.map((row) => row.id), ['M3', 'M4'])
  assert.equal('cursorReset' in alphaNext, false)
  // Reusing the cursor under another scope is invalid even at the same revision.
  assertInvalidArgument(
    () => projectSnapshot(state(4, missions), { limit: 2, scope: 'scope-beta', cursor: alpha.nextCursor }),
    /another session or repository/,
  )
  assertInvalidArgument(
    () => projectSnapshot(state(4, missions), { limit: 2, cursor: alpha.nextCursor }),
    /another session or repository/,
  )
  // The full request validator checks format without yet knowing the resolved scope.
  const normalized = normalizeSnapshotRequest({ sessionId: 's', cursor: alpha.nextCursor })
  assert.deepEqual(normalized.cursor, { scope: 'scope-alpha', revision: 4, offset: 2 })
  for (const scope of ['', 'bad scope', 'x'.repeat(65), 'bad.scope', 42, null]) {
    assertInvalidArgument(() => projectSnapshot(state(4, missions), { limit: 1, scope }), /cursor scope/)
  }
})

test('missing, null or empty sessionId normalizes to unavailable; wrong sessionId type is invalid-argument', () => {
  for (const sessionId of [undefined, null, '']) {
    assert.deepEqual(normalizeSnapshotRequest({ sessionId }), { sessionId: null, limit: 40, cursor: null })
    assert.deepEqual(normalizeTaskDetailRequest({ sessionId, missionId: 'M1' }), { sessionId: null, missionId: 'M1', taskIndex: null })
  }
  for (const sessionId of [0, 1, true, false, {}, [], ['s']]) {
    assertInvalidArgument(() => normalizeSnapshotRequest({ sessionId }), /sessionId must be a string/)
    assertInvalidArgument(() => normalizeTaskDetailRequest({ sessionId, missionId: 'M1' }), /sessionId must be a string/)
  }
  for (const request of [null, undefined, 'session', 42, true, [], ['session']]) {
    assertInvalidArgument(() => normalizeSnapshotRequest(request), /request must be an object/)
    assertInvalidArgument(() => normalizeTaskDetailRequest(request), /request must be an object/)
  }
})

test('unavailable projections carry no path, revision or data and are fresh objects', () => {
  const snap = unavailableSnapshot('mode-off')
  assert.deepEqual(snap, {
    active: false,
    available: false,
    reason: 'mode-off',
    revision: null,
    missions: [],
    nextCursor: null,
    totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 },
  })
  assert.deepEqual(Object.keys(snap), ['active', 'available', 'reason', 'revision', 'missions', 'nextCursor', 'totals'])
  const other = unavailableSnapshot('session-unavailable')
  assert.equal(other.reason, 'session-unavailable')
  snap.totals.missions = 99
  snap.missions.push({ id: 'x' })
  assert.equal(unavailableSnapshot('mode-off').totals.missions, 0)
  assert.deepEqual(unavailableSnapshot('mode-off').missions, [])

  const detail = unavailableTaskDetail('mode-off', 'M42')
  assert.deepEqual(detail, {
    active: false,
    available: false,
    reason: 'mode-off',
    revision: null,
    missionId: 'M42',
    mission: null,
    tasks: null,
    task: null,
  })
  assert.deepEqual(Object.keys(detail), ['active', 'available', 'reason', 'revision', 'missionId', 'mission', 'tasks', 'task'])
  assert.equal(unavailableTaskDetail('session-unavailable', 'custom').reason, 'session-unavailable')
})

test('taskDetail request validation: missionId exact string, bounded; taskIndex non-negative integer', () => {
  assertInvalidArgument(() => normalizeTaskDetailRequest({ sessionId: 's' }), /missionId must be a non-empty string/)
  for (const missionId of [null, 1, true, {}, [], '', '   ', '\t\n']) {
    assertInvalidArgument(() => normalizeTaskDetailRequest({ sessionId: 's', missionId }), /missionId must be a non-empty string/)
  }
  const long = 'M'.repeat(TOWER_UI_MAX_MISSION_ID_CODE_POINTS + 1)
  assertInvalidArgument(() => normalizeTaskDetailRequest({ sessionId: 's', missionId: long }), /missionId must be at most 200 characters/)
  assert.equal(normalizeTaskDetailRequest({ sessionId: 's', missionId: 'M'.repeat(TOWER_UI_MAX_MISSION_ID_CODE_POINTS) }).missionId.length, 200)
  assert.deepEqual(normalizeTaskDetailRequest({ sessionId: 's', missionId: 'custom-id', taskIndex: 0 }), {
    sessionId: 's',
    missionId: 'custom-id',
    taskIndex: 0,
  })
  for (const taskIndex of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '0', null, true, {}, [], 1n]) {
    assertInvalidArgument(() => normalizeTaskDetailRequest({ sessionId: 's', missionId: 'M1', taskIndex }), /taskIndex must be a non-negative integer/)
    assertInvalidArgument(() => projectTaskDetail(state(1, []), { missionId: 'M1', taskIndex }), /taskIndex must be a non-negative integer/)
  }
  assertInvalidArgument(() => projectTaskDetail(state(1, []), null), /options must be an object/)
  assertInvalidArgument(() => projectTaskDetail(state(1, []), { missionId: 'M1', taskIndex: -3 }), /taskIndex/)
})

test('taskDetail on a missing mission returns the documented not-found shape without throwing', () => {
  const result = projectTaskDetail(state(6, [mission('M1')]), { missionId: 'M404' })
  assert.deepEqual(result, {
    active: true,
    available: true,
    revision: 6,
    missionId: 'M404',
    mission: null,
    tasks: null,
    task: null,
  })
  const empty = projectTaskDetail(null, { missionId: 'M1' })
  assert.deepEqual(empty, { active: true, available: true, revision: 0, missionId: 'M1', mission: null, tasks: null, task: null })
  const withIndex = projectTaskDetail(state(6, [mission('M1')]), { missionId: 'M404', taskIndex: 0 })
  assert.deepEqual(withIndex, {
    active: true,
    available: true,
    revision: 6,
    missionId: 'M404',
    taskIndex: 0,
    task: null,
    mission: null,
  })
})

test('mission expansion returns bounded scope, blockers, counts and task items only', () => {
  const tasks = [
    { text: 'first', status: 'done', note: 'finished well' },
    { text: 'second', status: 'in_progress' },
    { text: 'third', status: 'dropped', note: 'not needed' },
  ]
  const entry = mission('M1', {
    title: 'Expand me',
    kind: 'survey',
    status: 'blocked',
    owner: 'tower',
    updatedAt: 777,
    scope: ['src/**', 'lib/**'],
    blockers: ['waiting on review', 'second blocker'],
    tasks,
    notes: ['private note body'],
    completionReport: { body: 'huge private report' },
    testRuns: [{ id: 'run-1', ok: true }],
    references: ['private ref'],
  })
  const result = projectTaskDetail(state(8, [entry]), { missionId: 'M1' })
  assert.equal(result.active, true)
  assert.equal(result.available, true)
  assert.equal(result.revision, 8)
  assert.equal(result.missionId, 'M1')
  assert.equal(result.tasksTruncated, false)
  assert.deepEqual(Object.keys(result), ['active', 'available', 'revision', 'missionId', 'mission', 'tasks', 'tasksTruncated'])
  assert.deepEqual(Object.keys(result.mission), ['id', 'title', 'kind', 'status', 'execution', 'owner', 'updatedAt', 'scope', 'blockers', 'tasks'])
  assert.deepEqual(result.mission, {
    id: 'M1',
    title: 'Expand me',
    kind: 'survey',
    status: 'blocked',
    execution: 'executing',
    owner: 'tower',
    updatedAt: 777,
    scope: { total: 2, entries: ['src/**', 'lib/**'], truncated: false },
    blockers: { total: 2, entries: ['waiting on review', 'second blocker'], truncated: false },
    tasks: { total: 3, done: 1, open: 0, dropped: 1, inProgress: 1 },
  })
  assert.deepEqual(result.tasks, [
    { index: 0, text: 'first', status: 'done', note: 'finished well' },
    { index: 1, text: 'second', status: 'in_progress', note: null },
    { index: 2, text: 'third', status: 'dropped', note: 'not needed' },
  ])
  const serialized = JSON.stringify(result)
  assert.doesNotMatch(serialized, /private note body|huge private report|run-1|private ref/)
  assert.equal('evidence' in result.mission, false)
  assert.equal('notes' in result.mission, false)
  assert.equal('testRuns' in result.mission, false)
  assert.equal('task' in result, false)
})

test('scope and blockers truncate at 20 entries with total and truncated flags', () => {
  assert.equal(TOWER_UI_MAX_SCOPE_ENTRIES, 20)
  assert.equal(TOWER_UI_MAX_BLOCKERS, 20)
  for (const count of [0, 19, 20, 21, 35]) {
    const scope = Array.from({ length: count }, (_, index) => `path/${index}/**`)
    const blockers = Array.from({ length: count }, (_, index) => `blocker ${index}`)
    const result = projectTaskDetail(state(1, [mission('M1', { scope, blockers })]), { missionId: 'M1' })
    assert.equal(result.mission.scope.total, count)
    assert.equal(result.mission.scope.entries.length, Math.min(count, 20))
    assert.equal(result.mission.scope.truncated, count > 20)
    assert.deepEqual(result.mission.scope.entries, scope.slice(0, 20))
    assert.equal(result.mission.blockers.total, count)
    assert.equal(result.mission.blockers.entries.length, Math.min(count, 20))
    assert.equal(result.mission.blockers.truncated, count > 20)
    assert.deepEqual(result.mission.blockers.entries, blockers.slice(0, 20))
  }
})

test('task lists truncate at 200 items and mark tasksTruncated', () => {
  assert.equal(TOWER_UI_MAX_TASKS, 200)
  for (const count of [0, 199, 200, 201, 250]) {
    const tasks = Array.from({ length: count }, (_, index) => ({ text: `task ${index}`, status: index === 1 ? 'in_progress' : 'open' }))
    const result = projectTaskDetail(state(1, [mission('M1', { tasks })]), { missionId: 'M1' })
    assert.equal(result.tasks.length, Math.min(count, 200))
    assert.equal(result.tasksTruncated, count > 200)
    assert.equal(result.mission.tasks.total, count)
    assert.equal(result.mission.tasks.inProgress, count > 1 ? 1 : 0)
    assert.deepEqual(result.tasks.map((task) => task.index), Array.from({ length: Math.min(count, 200) }, (_, index) => index))
    if (count > 0) assert.equal(result.tasks.at(-1)?.text, `task ${Math.min(count, 200) - 1}`)
    if (count > 200) assert.equal(result.tasks.some((task) => task.index >= 200), false)
  }
})

test('string fields are clipped to 500 code points with an ellipsis without splitting surrogates', () => {
  assert.equal(TOWER_UI_MAX_TEXT_CODE_POINTS, 500)
  const longAscii = 'a'.repeat(700)
  const emoji = '\u{1F680}'
  const longEmoji = emoji.repeat(600)
  const longScope = 's'.repeat(650)
  const longBlocker = 'b'.repeat(650)
  const longNote = 'n'.repeat(650)
  const entry = mission('M1', {
    title: longAscii,
    owner: 'o'.repeat(650),
    scope: [longScope],
    blockers: [longBlocker],
    tasks: [{ text: longEmoji, status: 'dropped', note: longNote }],
  })
  const snap = projectSnapshot(state(1, [entry]), {})
  const row = snap.missions[0]
  assert.equal(Array.from(row.title).length, 500)
  assert.equal(row.title.endsWith('\u2026'), true)
  assert.equal(row.owner.length, 500)
  const detail = projectTaskDetail(state(1, [entry]), { missionId: 'M1' })
  assert.equal(Array.from(detail.mission.scope.entries[0]).length, 500)
  assert.equal(detail.mission.scope.entries[0].endsWith('\u2026'), true)
  assert.equal(Array.from(detail.mission.blockers.entries[0]).length, 500)
  assert.equal(Array.from(detail.tasks[0].text).length, 500)
  assert.equal(detail.tasks[0].text.endsWith('\u2026'), true)
  // A clipped surrogate-pair string is valid UTF-16: no lone high surrogate at the cut.
  assert.equal(detail.tasks[0].text.codePointAt(0), 0x1F680)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(detail.tasks[0].text), false)
  assert.equal(Array.from(detail.tasks[0].note).length, 500)
  assert.equal(detail.tasks[0].note.endsWith('\u2026'), true)
  const short = mission('M2', { title: 'a'.repeat(500), tasks: [{ text: 'x'.repeat(500), status: 'open' }] })
  const shortDetail = projectTaskDetail(state(1, [short]), { missionId: 'M2' })
  assert.equal(shortDetail.mission.title.length, 500)
  assert.equal(shortDetail.mission.title.endsWith('\u2026'), false)
  assert.equal(shortDetail.tasks[0].text.length, 500)
  assert.equal(shortDetail.tasks[0].text.endsWith('\u2026'), false)
})

test('single-task lookup is 0-based, exact on mission id and returns null task past the end', () => {
  const entry = mission('M1', {
    tasks: [
      { text: 'zero', status: 'done' },
      { text: 'one', status: 'in_progress', note: 'in flight' },
      { text: 'two', status: 'open' },
    ],
  })
  const custom = mission('not-an-m-id', { tasks: [{ text: 'only', status: 'open' }] })
  const input = state(12, [entry, custom])
  for (const index of [0, 1, 2]) {
    const result = projectTaskDetail(input, { missionId: 'M1', taskIndex: index })
    assert.deepEqual(Object.keys(result), ['active', 'available', 'revision', 'missionId', 'taskIndex', 'task', 'mission'])
    assert.equal(result.active, true)
    assert.equal(result.available, true)
    assert.equal(result.revision, 12)
    assert.equal(result.missionId, 'M1')
    assert.equal(result.taskIndex, index)
    assert.deepEqual(result.task, {
      index,
      text: ['zero', 'one', 'two'][index],
      status: ['done', 'in_progress', 'open'][index],
      note: index === 1 ? 'in flight' : null,
    })
    assert.deepEqual(result.mission, {
      id: 'M1',
      title: 'Mission M1',
      status: 'planned',
      execution: 'executing',
      owner: null,
      updatedAt: null,
    })
    assert.equal('tasks' in result, false)
  }
  const beyond = projectTaskDetail(input, { missionId: 'M1', taskIndex: 3 })
  assert.equal(beyond.task, null)
  assert.equal(beyond.taskIndex, 3)
  assert.equal(beyond.mission.id, 'M1')
  assert.equal(beyond.mission.execution, 'executing')
  const customHit = projectTaskDetail(input, { missionId: 'not-an-m-id', taskIndex: 0 })
  assert.equal(customHit.task.text, 'only')
  const customMiss = projectTaskDetail(input, { missionId: 'NOT-AN-M-ID', taskIndex: 0 })
  assert.equal(customMiss.mission, null)
  assert.equal(customMiss.task, null)
})

test('projection is deterministic, JSON-safe, read-only and isolated from caller mutation', () => {
  const input = state(2, [
    mission('M1', {
      title: 'One',
      updatedAt: 10,
      scope: ['a', 'b'],
      blockers: ['c'],
      tasks: [{ text: 't', status: 'in_progress' }],
    }),
    mission('M2', { title: 'Two', updatedAt: 20, tasks: [] }),
  ])
  const before = JSON.stringify(input)
  const snapA = projectSnapshot(input, { limit: 1 })
  const snapB = projectSnapshot(input, { limit: 1 })
  assert.deepEqual(snapA, snapB)
  assert.equal(JSON.stringify(snapA), JSON.stringify(snapB))
  assert.deepEqual(JSON.parse(JSON.stringify(snapA)), snapA)
  const detailA = projectTaskDetail(input, { missionId: 'M1' })
  const detailB = projectTaskDetail(input, { missionId: 'M1' })
  assert.deepEqual(detailA, detailB)
  assert.equal(JSON.stringify(detailA), JSON.stringify(detailB))
  assert.deepEqual(JSON.parse(JSON.stringify(detailA)), detailA)
  assert.equal(JSON.stringify(input), before, 'the input state must not be mutated')

  // Caller mutation of one response cannot leak into the next response or the state.
  snapA.missions[0].title = 'hacked'
  snapA.totals.missions = -1
  detailA.mission.scope.entries.push('injected')
  detailA.tasks[0].text = 'hacked'
  assert.equal(projectSnapshot(input, { limit: 1 }).missions[0].title, 'Two')
  assert.equal(projectSnapshot(input, { limit: 1 }).totals.missions, 2)
  assert.deepEqual(projectTaskDetail(input, { missionId: 'M1' }).mission.scope.entries, ['a', 'b'])
  assert.equal(projectTaskDetail(input, { missionId: 'M1' }).tasks[0].text, 't')
  assert.equal(JSON.stringify(input), before)

  // No undefined or non-JSON values anywhere in any response shape.
  const results = [
    projectSnapshot(input, {}),
    projectSnapshot(null, {}),
    unavailableSnapshot('mode-off'),
    projectTaskDetail(input, { missionId: 'M1' }),
    projectTaskDetail(input, { missionId: 'M1', taskIndex: 0 }),
    projectTaskDetail(input, { missionId: 'M404' }),
    projectTaskDetail(null, { missionId: 'M1', taskIndex: 0 }),
    unavailableTaskDetail('mode-off', 'M1'),
  ]
  for (const result of results) {
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
    const walk = (value) => {
      if (Array.isArray(value)) return value.forEach(walk)
      if (value && typeof value === 'object') return Object.values(value).forEach(walk)
      assert.notEqual(value, undefined)
      assert.notEqual(typeof value, 'function')
      assert.notEqual(typeof value, 'bigint')
      if (typeof value === 'number') assert.equal(Number.isFinite(value), true)
    }
    walk(result)
  }
})
