import './helpers/ptc-stub.mjs'
// State schema and semantic validation (#56 P4).
//
// The declarative schema in domain/state/schema.js must accept every shape the
// pure domain and legacy snapshots produce, reject the historical corrupt
// variants, and keep the operator-facing [tower:state-corrupt] diagnostics.
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateState } from '../domain/state.js'
import { ERROR_CODES } from '../domain/errors.js'
import { SCHEMA_VERSION } from '../domain/mission.js'
import { StateSchema, stateShapeError } from '../domain/state/schema.js'

/** A state exercising every declared collection and legacy extra field. */
function validState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 2,
    repoRoot: '/repo',
    commonDir: '/repo/.git',
    base: 'main',
    createdAt: 1,
    updatedAt: 2,
    dirtyBase: false,
    caseInsensitive: true,
    towerAgentId: null,
    missions: [
      {
        id: 'M1',
        title: 'Schema fixture',
        kind: 'build',
        status: 'active',
        scope: ['src/**'],
        deps: [],
        tasks: [{ text: 'a', status: 'open' }],
        blockers: [],
        notes: [],
        references: ['src/a.js'],
        reviewPolicy: 'required-clean',
        reviewExemptionReason: '',
        owner: null,
        worktree: { path: '/wt', branch: 'tower/m1', baseCommit: 'abc', createdAt: 1, realPath: '/wt' },
        reviews: [],
        extraLegacyField: 'kept',
      },
    ],
    roster: [
      { name: 'worker-m1', role: 'worker', state: 'active', agentId: 'a1', missionId: 'M1', spawnTip: 'abc' },
    ],
    reviews: [
      {
        id: 'R1',
        seq: 1,
        missionId: 'M1',
        branch: 'tower/m1',
        round: 1,
        status: 'clean',
        mergeVerdict: 'merge',
        reviewedCommit: 'abc',
        at: 2,
        // Legacy record: a pre-#282 row stores prose findings; the state schema
        // keeps it readable so an old store still loads.
        findings: 'none',
        checks: [],
        decision: 'ok',
        reviewer: 'reviewer-m1',
        reviewerRole: 'reviewer',
      },
    ],
    findings: [
      { id: 'F1', seq: 1, type: 'bug', title: 'x', status: 'open', severity: 'low', summary: 's', details: 'd', suggestedFix: 'f' },
    ],
    messages: [
      { id: 'msg-1', seq: 1, from: 'tower', to: 'worker-m1', subject: 's', body: 'b', at: 2, readBy: [], delivery: [], readAt: {} },
    ],
    // #265: one closed attempt and one still-open attempt, so the fixture proves
    // both halves of the ledger's shape and semantics.
    attempts: [
      {
        attemptId: 'attempt-1',
        missionId: 'M1',
        rosterName: 'worker-m1',
        agentId: 'a1',
        startedAt: 1,
        endedAt: 2,
        state: 'ended',
        cause: 'report',
        code: null,
        signal: null,
        message: 'done',
        lastEvent: 'report read',
        checkpointId: null,
      },
      {
        attemptId: 'attempt-2',
        missionId: 'M1',
        rosterName: 'worker-m2',
        agentId: null,
        startedAt: 2,
        endedAt: null,
        state: 'started',
        cause: null,
        code: null,
        signal: null,
        message: null,
        lastEvent: 'activation requested',
        checkpointId: null,
      },
    ],
    batches: [{ id: 'B1', status: 'open' }],
    legacySnapshots: [{ sourceHash: 'h' }],
    legacyMaps: [{ sourceHash: 'h', oldId: 'T1' }],
    deliveries: [{}],
    mergeIntent: null,
    messageSeq: 1,
    reviewSeq: 1,
    findingSeq: 1,
    batchSeq: 1,
    deliverySeq: 0,
    untouchedExtraRoot: true,
  }
}

/**
 * @param {unknown} state
 * @returns {{ code: string, message: string }}
 */
function stateError(state) {
  try {
    validateState(state, 'state.json')
  } catch (error) {
    return { code: String(error.code), message: String(error.message) }
  }
  assert.fail('expected the state to be rejected')
}

test('declarative StateSchema accepts a full valid state and returns it unchanged', () => {
  const state = validState()
  assert.equal(stateShapeError(state), null)
  assert.equal(validateState(state, 'state.json'), state)
  assert.equal(StateSchema.type, 'object')
})

test('schema tolerance: minimal legacy rows, reserved roster rows and extra fields stay valid', () => {
  const minimal = {
    schemaVersion: SCHEMA_VERSION,
    missions: [{ id: 'M1', kind: 'build', status: 'planned', tasks: [], deps: [] }],
    roster: [{ name: 'reviewer-m1', role: 'reviewer', state: 'reserved' }],
    futureField: { anything: true },
  }
  assert.equal(stateShapeError(minimal), null)
  assert.equal(validateState(minimal), minimal)

  const e2e = validState()
  e2e.missions[0].legacy = { nested: ['kept'] }
  e2e.roster[0].future = true
  e2e.reviews[0].future = 'kept'
  assert.equal(stateShapeError(e2e, ' at state.json'), null)
  assert.equal(validateState(e2e, 'state.json'), e2e)
})

test('a terminal roster row may record a null agent id; a live row may not', () => {  // F57: a dispatch that failed before activation truthfully records "no agent"
  // on a terminal row. That is a legal state, not corruption — it is the only
  // way the failed-spawn cleanup can persist the outcome (its write used to fail
  // validation, which left the reservation `reserved` and wedged the mission).
  // A live row still has to name its child, and an *absent* agentId stays
  // invalid everywhere but `reserved` (the property suite pins both cases).
  for (const state of ['retired', 'failed', 'interrupted', 'missing', 'stale', 'inactive']) {
    const candidate = validState()
    candidate.roster[0] = { ...candidate.roster[0], state, agentId: null }
    assert.equal(stateShapeError(candidate), null, `${state} must pass the shape schema`)
    assert.equal(validateState(candidate, 'state.json'), candidate, `${state} must pass the semantics`)
  }

  const live = validState()
  live.roster[0] = { ...live.roster[0], state: 'active', agentId: null }
  assert.equal(stateError(live).code, 'state-corrupt')
  assert.match(stateError(live).message, /invalid roster entry/)

  const absent = validState()
  absent.roster[0] = { ...absent.roster[0], state: 'failed' }
  delete absent.roster[0].agentId
  assert.match(stateError(absent).message, /invalid roster entry/)
})

test('key structural and semantic failures keep historical state-corrupt messages', () => {
  const base = validState()
  const cases = [
    ['missing missions', { ...base, missions: 'nope' }, 'tower state has no missions array at state.json'],
    [
      'duplicate mission id',
      { ...base, missions: [base.missions[0], { ...base.missions[0] }] },
      'duplicate mission id M1 at state.json',
    ],
    [
      'unknown mission status',
      { ...base, missions: [{ ...base.missions[0], status: 'launched' }] },
      'mission M1 has unknown status launched for a build mission at state.json',
    ],
    [
      'unknown review status',
      { ...base, reviews: [{ ...base.reviews[0], status: 'ok' }] },
      'review R1 has unknown status ok at state.json',
    ],
    [
      'unknown merge verdict',
      { ...base, reviews: [{ ...base.reviews[0], mergeVerdict: 'approve' }] },
      'review R1 has unknown merge verdict approve at state.json',
    ],
    [
      'invalid roster entry',
      { ...base, roster: [{ name: 'worker-m1', role: 'worker', state: 'active' }] },
      'invalid roster entry at state.json',
    ],
    [
      'duplicate roster name',
      { ...base, roster: [{ ...base.roster[0] }, { ...base.roster[0], agentId: 'a2' }] },
      'duplicate roster name worker-m1 at state.json',
    ],
    [
      'duplicate roster agent',
      { ...base, roster: [{ ...base.roster[0] }, { ...base.roster[0], name: 'worker-m2' }] },
      'duplicate roster agent a1 at state.json',
    ],
    [
      'message readBy array',
      { ...base, messages: [{ ...base.messages[0], readBy: undefined }] },
      'message msg-1 has no readBy array at state.json',
    ],
    [
      'duplicate message id',
      { ...base, messages: [{ ...base.messages[0] }, { ...base.messages[0] }] },
      'duplicate message id msg-1 at state.json',
    ],
    // #253: the acknowledgement is a per-reader time map, so a scalar or an
    // empty reader name must be corrupt rather than silently unread. A wrong
    // value type is caught by the declarative schema; the semantics pass owns
    // the reader-key rule the schema cannot express.
    [
      'ackAt record',
      { ...base, messages: [{ ...base.messages[0], ackAt: 7 }] },
      'tower state does not match the state schema at state.json',
    ],
    [
      'ackAt entry',
      { ...base, messages: [{ ...base.messages[0], ackAt: { '': 5 } }] },
      'message msg-1 has an invalid ackAt entry for "" at state.json',
    ],
    [
      'unknown finding status',
      { ...base, findings: [{ ...base.findings[0], status: 'closed' }] },
      'finding F1 has unknown status closed at state.json',
    ],
    ['negative revision', { ...base, revision: -1 }, 'tower state revision is not a non-negative integer at state.json'],
    ['fractional revision', { ...base, revision: 1.5 }, 'tower state revision is not a non-negative integer at state.json'],
    [
      'caseInsensitive shape',
      { ...base, caseInsensitive: 'yes' },
      'tower state caseInsensitive is not a boolean at state.json',
    ],
    [
      'worktree record shape',
      { ...base, missions: [{ ...base.missions[0], worktree: { path: 7, branch: 'b', baseCommit: 'c' } }] },
      'mission M1 has an invalid worktree record at state.json',
    ],
    // F103: `spawn.nodeModules:"link"` persists `{target, path, createdAt}` as
    // `mission.worktree.nodeModulesLink`, and teardown/review/doctor read it to
    // decide which link they may unlink. A record that names no checkout is
    // corruption, not a broken link, so it is refused instead of surviving to a
    // later "dangling link" report.
    [
      'worktree link is not an object',
      { ...base, missions: [{ ...base.missions[0], worktree: { ...base.missions[0].worktree, nodeModulesLink: 'link' } }] },
      'mission M1 has an invalid worktree record at state.json',
    ],
    [
      'worktree link without a target',
      {
        ...base,
        missions: [
          { ...base.missions[0], worktree: { ...base.missions[0].worktree, nodeModulesLink: { path: '/wt/node_modules', createdAt: 1 } } },
        ],
      },
      'mission M1 has an invalid worktree record at state.json',
    ],
    [
      'worktree link target is not a string',
      {
        ...base,
        missions: [
          {
            ...base.missions[0],
            worktree: { ...base.missions[0].worktree, nodeModulesLink: { target: 7, path: '/wt/node_modules', createdAt: 1 } },
          },
        ],
      },
      'mission M1 has an invalid worktree record at state.json',
    ],
    [
      'worktree link createdAt is not a number',
      {
        ...base,
        missions: [
          {
            ...base.missions[0],
            worktree: {
              ...base.missions[0].worktree,
              nodeModulesLink: { target: '/repo/node_modules', path: '/wt/node_modules', createdAt: '2020-01-01' },
            },
          },
        ],
      },
      'mission M1 has an invalid worktree record at state.json',
    ],
    [
      'worktree link path is not a string',
      {
        ...base,
        missions: [
          {
            ...base.missions[0],
            worktree: { ...base.missions[0].worktree, nodeModulesLink: { target: '/repo/node_modules', path: [], createdAt: 1 } },
          },
        ],
      },
      'mission M1 has an invalid worktree record at state.json',
    ],
    ['mergeIntent shape', { ...base, mergeIntent: [] }, 'tower state mergeIntent is not an object at state.json'],
    ['rebaseIntent shape', { ...base, rebaseIntent: 'x' }, 'tower state rebaseIntent is not an object at state.json'],
    ['batches array', { ...base, batches: {} }, 'tower state batches is not an array at state.json'],
    ['reviewSeq integer', { ...base, reviewSeq: -1 }, 'tower state reviewSeq is not a non-negative integer at state.json'],
  ]
  for (const [label, state, expected] of cases) {
    const result = stateError(state)
    assert.equal(result.code, 'state-corrupt', label)
    // #74: the historical prose is preserved; the catalog recovery step is the
    // only allowed addition, rendered exactly once.
    assert.equal(
      result.message,
      `[tower:state-corrupt] ${expected} — next: ${ERROR_CODES['state-corrupt'].nextAction}`,
      label,
    )
  }
})

test('collection and entry shape failures are rejected as state-corrupt', () => {
  const base = validState()
  const cases = [
    ['not an object', null],
    ['schemaVersion not an integer', { ...base, schemaVersion: 'v2' }],
    ['missions entries', { ...base, missions: [{ status: 'active', tasks: [], deps: [] }] }],
    ['tasks array', { ...base, missions: [{ ...base.missions[0], tasks: {} }] }],
    ['deps array', { ...base, missions: [{ ...base.missions[0], deps: 'M2' }] }],
    ['references array', { ...base, missions: [{ ...base.missions[0], references: 'src/a.js' }] }],
    ['reviewPolicy string', { ...base, missions: [{ ...base.missions[0], reviewPolicy: 7 }] }],
    ['testRuns array', { ...base, missions: [{ ...base.missions[0], testRuns: 'npm test' }] }],
    ['roster array', { ...base, roster: {} }],
    ['roster entry shape', { ...base, roster: [null] }],
    ['messages array', { ...base, messages: {} }],
    ['message entry shape', { ...base, messages: [{ id: 'msg-1' }] }],
    ['findings array', { ...base, findings: {} }],
    ['finding entry shape', { ...base, findings: [{ status: 'open' }] }],
    ['reviews array', { ...base, reviews: {} }],
    ['review entry shape', { ...base, reviews: [{ status: 'clean' }] }],
    ['legacySnapshots array', { ...base, legacySnapshots: {} }],
    ['legacyMaps array', { ...base, legacyMaps: {} }],
    ['deliveries array', { ...base, deliveries: {} }],
  ]
  for (const [label, state] of cases) {
    assert.equal(stateError(state).code, 'state-corrupt', label)
  }
})

test('a recorded node_modules link stays valid and round-trips unchanged', () => {
  // F103: the record `spawn.nodeModules:"link"` writes (app/spawn.js) must pass
  // both layers and be returned as the same object, or every spawn that links
  // dependencies would leave state that cannot be re-read.
  const link = { target: '/repo/node_modules', path: '/wt/node_modules', createdAt: 5 }
  const state = validState()
  state.missions[0].worktree = { ...state.missions[0].worktree, nodeModulesLink: link }
  assert.equal(stateShapeError(state), null)
  assert.equal(validateState(state, 'state.json'), state)
  assert.deepEqual(validateState(state, 'state.json').missions[0].worktree.nodeModulesLink, link)

  // Legacy rows predate the field, and a retried spawn may find no recorded
  // link: absence stays valid. So does an explicit null (never written by the
  // app, but equivalent to absence and not worth refusing).
  for (const value of [undefined, null]) {
    const legacy = validState()
    legacy.missions[0].worktree = { ...legacy.missions[0].worktree, nodeModulesLink: value }
    assert.equal(stateShapeError(legacy), null)
    assert.equal(validateState(legacy, 'state.json'), legacy)
  }

  // A minimal link record that omits the optional fields still validates: only
  // `target` is load-bearing (it names the checkout the link resolves to).
  const minimal = validState()
  minimal.missions[0].worktree = { ...minimal.missions[0].worktree, nodeModulesLink: { target: '/repo/node_modules' } }
  assert.equal(stateShapeError(minimal), null)
  assert.equal(validateState(minimal, 'state.json'), minimal)
})

test('stateShapeError is pure and reports the first structural problem', () => {  const invalid = { ...validState(), schemaVersion: SCHEMA_VERSION + 1 }
  const before = JSON.stringify(invalid)
  assert.match(
    String(stateShapeError(invalid, ' at x.json')),
    new RegExp(`schemaVersion ${SCHEMA_VERSION + 1} at x\\.json`),
  )
  assert.equal(JSON.stringify(invalid), before, 'shape validation must not mutate the state')
  assert.equal(stateShapeError(null, ' at x.json'), 'tower state is not an object at x.json')
})

test('a newer schemaVersion is version-unsupported, not corrupt, and carries a nextAction', () => {
  const newer = { ...validState(), schemaVersion: SCHEMA_VERSION + 1 }
  let error
  try {
    validateState(newer, 'state.json')
  } catch (thrown) {
    error = thrown
  }
  assert.equal(error.code, 'state-version-unsupported')
  assert.equal(error.nextAction === null, false)
  assert.match(error.message, /newer/)
})

test('#249: baseCommit/baseTag are optional anchor fields with no schema-version bump', () => {
  // #249 is additive: no migration step and no SCHEMA_VERSION bump. A state
  // written before the anchor existed validates unchanged, a new state is
  // forward compatible (unknown top-level fields are tolerated), and `null` is
  // the same as absent because the writer deletes the fields instead.
  assert.equal(SCHEMA_VERSION, 5)

  const legacy = validState()
  assert.equal('baseCommit' in legacy, false)
  assert.equal('baseTag' in legacy, false)
  assert.equal(stateShapeError(legacy), null)

  const anchored = validState()
  anchored.baseCommit = 'a'.repeat(40)
  anchored.baseTag = 'release/2.9.10'
  assert.equal(stateShapeError(anchored), null)
  assert.equal(validateState(anchored, 'state.json'), anchored)

  const nulled = validState()
  nulled.baseCommit = null
  nulled.baseTag = null
  assert.equal(stateShapeError(nulled), null)
  assert.equal(validateState(nulled, 'state.json'), nulled)

  const badCommit = validState()
  badCommit.baseCommit = 'main'
  const commitError = stateError(badCommit)
  assert.equal(commitError.code, 'state-corrupt')
  assert.match(commitError.message, /^\[tower:state-corrupt\] tower state baseCommit is not a 40-hex commit at state\.json/)

  const badTag = validState()
  badTag.baseTag = '   '
  const tagError = stateError(badTag)
  assert.equal(tagError.code, 'state-corrupt')
  assert.match(tagError.message, /^\[tower:state-corrupt\] tower state baseTag is not a non-empty string at state\.json/)
})

// #265: the attempt ledger is optional (no schema-version bump) but never
// ambiguous. An open record may not carry a terminal field, and a closed record
// may only carry a terminal death cause — `unknown` is pending, not an ending.
test('#265: the attempt ledger validates closed and open records without a version bump', () => {
  assert.equal(SCHEMA_VERSION, 5)
  const legacy = validState()
  delete legacy.attempts
  assert.equal(stateShapeError(legacy), null, 'a legacy document without a ledger stays valid')
  assert.equal(validateState(legacy, 'state.json'), legacy)

  const valid = validState()
  assert.equal(stateShapeError(valid), null)
  assert.equal(validateState(valid, 'state.json'), valid)
})

test('#265: an attempt ledger with impossible records is state-corrupt', () => {
  const notArray = validState()
  notArray.attempts = {}
  assert.match(String(stateShapeError(notArray)), /tower state attempts is not an array/)

  const unknownCause = validState()
  unknownCause.attempts[0].cause = 'unknown'
  const unknownError = stateError(unknownCause)
  assert.equal(unknownError.code, 'state-corrupt')
  assert.match(unknownError.message, /attempt attempt-1 ended with non-terminal cause unknown/)

  const startedEndedAt = validState()
  startedEndedAt.attempts[1].endedAt = 3
  assert.match(stateError(startedEndedAt).message, /attempt attempt-2 is started but records endedAt/)

  const startedCause = validState()
  startedCause.attempts[1].cause = 'report'
  assert.match(stateError(startedCause).message, /attempt attempt-2 is started but records cause report/)

  const endedWithoutTime = validState()
  endedWithoutTime.attempts[0].endedAt = null
  assert.match(stateError(endedWithoutTime).message, /attempt attempt-1 ended without endedAt/)

  const beforeStart = validState()
  beforeStart.attempts[0].endedAt = 0
  assert.match(stateError(beforeStart).message, /attempt attempt-1 ended before it started/)

  const unknownState = validState()
  unknownState.attempts[1].state = 'dying'
  assert.match(stateError(unknownState).message, /attempt attempt-2 has unknown state dying/)

  const duplicate = validState()
  duplicate.attempts[1].attemptId = 'attempt-1'
  assert.match(stateError(duplicate).message, /duplicate attempt id attempt-1/)
})

// #295: the turn ledger is optional (no schema-version bump) but unambiguous.
// A closed turn carries a known outcome after its opening, an open turn carries
// no ending, at most one turn per agent is open, and a mission id is recorded as
// history even after the archive compacts that mission out of `state.missions`.
test('#295: the turn ledger validates closed and open records without a version bump', () => {
  assert.equal(SCHEMA_VERSION, 5)
  const legacy = validState()
  delete legacy.attempts
  assert.equal(legacy.turns, undefined, 'the fixture starts without a turn ledger')
  assert.equal(stateShapeError(legacy), null)
  assert.equal(validateState(legacy, 'state.json'), legacy)

  const valid = validState()
  valid.turns = [
    {
      id: 'turn-1',
      missionId: 'M1',
      agentId: 'a1',
      rosterName: 'worker-m1',
      reason: 'spawn',
      openedAt: 1,
      closedAt: 2,
      outcome: 'completed',
      tip: 'abc',
      promptedBy: null,
    },
    {
      id: 'turn-2',
      missionId: 'M1',
      agentId: 'a2',
      rosterName: 'worker-m2',
      reason: 'wake',
      openedAt: 3,
      closedAt: null,
      outcome: null,
      tip: null,
      promptedBy: 'msg-1',
    },
  ]
  assert.equal(stateShapeError(valid), null)
  assert.equal(validateState(valid, 'state.json'), valid)
})

test('#295: a turn ledger with impossible records is state-corrupt', () => {
  const notArray = validState()
  notArray.turns = {}
  assert.match(String(stateShapeError(notArray)), /tower state turns is not an array/)

  const twoOpen = validState()
  twoOpen.turns = [
    { id: 'turn-1', missionId: 'M1', agentId: 'a1', reason: 'spawn', openedAt: 1, closedAt: null, outcome: null },
    { id: 'turn-2', missionId: 'M1', agentId: 'a1', reason: 'wake', openedAt: 2, closedAt: null, outcome: null },
  ]
  assert.match(stateError(twoOpen).message, /agent a1 has more than one open turn/)

  const openWithOutcome = validState()
  openWithOutcome.turns = [
    { id: 'turn-1', missionId: 'M1', agentId: 'a1', reason: 'spawn', openedAt: 1, closedAt: null, outcome: 'died' },
  ]
  assert.match(stateError(openWithOutcome).message, /turn turn-1 is open but records outcome died/)

  const beforeStart = validState()
  beforeStart.turns = [
    { id: 'turn-1', missionId: 'M1', agentId: 'a1', reason: 'spawn', openedAt: 5, closedAt: 4, outcome: 'died' },
  ]
  assert.match(stateError(beforeStart).message, /turn turn-1 ended before it started/)

  const unknownOutcome = validState()
  unknownOutcome.turns = [
    { id: 'turn-1', missionId: 'M1', agentId: 'a1', reason: 'spawn', openedAt: 1, closedAt: 2, outcome: 'maybe' },
  ]
  assert.match(stateError(unknownOutcome).message, /turn turn-1 ended with unknown outcome maybe/)

  const unknownReason = validState()
  unknownReason.turns = [{ id: 'turn-1', missionId: 'M1', agentId: 'a1', reason: 'resume', openedAt: 1, closedAt: null }]
  assert.match(stateError(unknownReason).message, /turn turn-1 has unknown reason resume/)

  const duplicate = validState()
  duplicate.turns = [
    { id: 'turn-1', missionId: 'M1', agentId: 'a1', reason: 'spawn', openedAt: 1, closedAt: 2, outcome: 'died' },
    { id: 'turn-1', missionId: 'M1', agentId: 'a2', reason: 'wake', openedAt: 3, closedAt: null },
  ]
  assert.match(stateError(duplicate).message, /duplicate turn id turn-1/)

  // The mission may already be archived out of the live document: the turn is
  // the audit trail for the commit, so a missing mission is not corruption.
  const archivedMission = validState()
  archivedMission.missions = []
  archivedMission.turns = [
    { id: 'turn-1', missionId: 'M9', agentId: 'a1', reason: 'spawn', openedAt: 1, closedAt: 2, outcome: 'completed' },
  ]
  assert.equal(validateState(archivedMission, 'state.json'), archivedMission)
})

test('#253: a per-reader acknowledgement map validates without a schema-version bump', () => {
  const state = validState()
  state.messages = [
    { ...state.messages[0], ackAt: {} },
    { ...state.messages[0], id: 'msg-2', seq: 2, ackAt: { 'worker-m1': 5 } },
  ]
  const parsed = validateState(state, 'state.json')
  assert.deepEqual(parsed.messages[1].ackAt, { 'worker-m1': 5 }, 'the acknowledgement survives validation')
  assert.equal(stateShapeError(state), null)
  state.messages[1].ackAt = { '': 5 }
  assert.throws(() => validateState(state, 'state.json'), /invalid ackAt entry/)
})
