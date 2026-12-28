import './helpers/ptc-stub.mjs'
// #365: inference health on the roster.
//
// The roster could say an agent was listed and whether its worktree moved, but
// not whether its current model step was alive and retrying. These tests use
// fake Host services only — a fake `agents` registry and a fake
// `sessionProjections.stateOf` returning the shape the installed Host
// 0.4.0-rc.1 `llmRetry` projection produces (re-measured identical to
// 0.3.0-rc.4: key `llmRetry`, stateVersion 1, `{retry:int>=0,retryId:string}`
// entries, init `{}`, reset on `step/start`/`turn/end` only) — plus a real temporary Tower for
// the read-only roster view:
//
// 1. running + empty/zero projection -> `working`, `modelRetries: 0`;
// 2. running + one or several provider entries -> `retrying`, max retry;
// 3. idle stays `idle` with a stale, empty or unreadable projection;
// 4. every missing service/handle/session and every malformed projection is a
//    bounded `unknown` reason, never a throw and never the error message;
// 5. a retrying child is still `retrying` before and after the 20-minute
//    worktree window, while `stalled` flips from false to true on its own;
// 6. the roster view probes only the selected rows, carries health on the
//    full table and the non-compact single-agent reply, keeps `compact` and
//    the identity shape intact, and never writes state or activity.
//
// Run with: node --test tests/model-health.test.mjs
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { readModelHealth, MODEL_HEALTH_REASONS } from '../host/model-health.js'
import { STALLED_WINDOW_MS } from '../host/tool-progress.js'
import { Tower } from '../host/tower.js'
import { runRosterView } from '../tools/views/roster.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'

const MINUTE = 60_000
/** A dummy opaque session handle: health never reads anything from it. */
const SESSION = Object.freeze({ opaque: 'session-handle' })

/** @type {string[]} */
const roots = []

afterEach(() => {
  while (roots.length > 0) removeTemp(roots.pop())
})

/**
 * A running agent whose `session` is an opaque handle and whose `status` comes
 * from the fake live registry, matching the installed Host fields.
 * @param {Record<string, any>} [overrides]
 */
function runningAgent(overrides = {}) {
  return { id: 'agent-1', session: SESSION, status: 'running', ...overrides }
}

/**
 * Build a fake Cordis-like context. Only `ctx.get('agents')` and
 * `ctx.get('sessionProjections')` are consulted by `readModelHealth`.
 * @param {{ agent?: any, agents?: any, projections?: any }} [options]
 */
function fakeCtx(options = {}) {
  const has = (key) => Object.prototype.hasOwnProperty.call(options, key)
  const agent = has('agent') ? options.agent : runningAgent()
  const agents = has('agents') ? options.agents : { get: (id) => (id === agent?.id ? agent : undefined) }
  const projections = has('projections') ? options.projections : { stateOf: () => ({}) }
  return {
    get(name) {
      if (name === 'agents') return agents
      if (name === 'sessionProjections') return projections
      return undefined
    },
  }
}

/**
 * @param {unknown} reading
 * @param {string} reason
 */
function assertUnknown(reading, reason) {
  assert.deepEqual(reading, { health: 'unknown', healthReason: reason })
  assert.ok(Object.values(MODEL_HEALTH_REASONS).includes(reason), `${reason} must be an exported bounded token`)
  assert.deepEqual(Object.keys(/** @type {any} */ (reading)).sort(), ['health', 'healthReason'])
}

test('#365 running with an empty or zero llmRetry projection is working', () => {
  const empty = readModelHealth(fakeCtx(), 'agent-1')
  assert.deepEqual(empty, { health: 'working', modelRetries: 0 })

  // The projection's zod schema allows an entry whose retry is still 0; a
  // readable record with only zero entries has recorded no retry attempt.
  const zero = readModelHealth(
    fakeCtx({ projections: { stateOf: () => ({ 'openai\0normal:maxRetries=5': { retry: 0, retryId: 'r0' } }) } }),
    'agent-1',
  )
  assert.deepEqual(zero, { health: 'working', modelRetries: 0 })
})

test('#365 running with one or several provider entries is retrying with the highest retry', () => {
  const state = Object.freeze({
    'openai\0normal:maxRetries=5': Object.freeze({ retry: 2, retryId: 'retry-a' }),
    'anthropic\0always': Object.freeze({ retry: 5, retryId: 'retry-b' }),
    'local\0normal:maxRetries=3': Object.freeze({ retry: 1, retryId: 'retry-c' }),
  })
  /** @type {Array<{ self: any, session: any, key: any }>} */
  const calls = []
  const projections = {
    stateOf(/** @type {any} */ session, /** @type {any} */ key) {
      calls.push({ self: this, session, key })
      return state
    },
  }
  const snapshot = JSON.stringify(state)
  const reading = readModelHealth(fakeCtx({ projections }), 'agent-1')
  assert.deepEqual(reading, { health: 'retrying', modelRetries: 5 })
  assert.equal(calls.length, 1, 'one projection read per row')
  assert.equal(calls[0].self, projections, 'stateOf is called as a method of the Host service')
  assert.equal(calls[0].session, SESSION, 'the opaque session handle is passed through untouched')
  assert.equal(calls[0].key, 'llmRetry')
  assert.equal(JSON.stringify(state), snapshot, 'the live projection state is never mutated')
  assert.deepEqual(Object.keys(reading).sort(), ['health', 'modelRetries'])

  const single = readModelHealth(
    fakeCtx({ projections: { stateOf: () => ({ 'provider\0policy': { retry: 1, retryId: 'r1' } }) } }),
    'agent-1',
  )
  assert.deepEqual(single, { health: 'retrying', modelRetries: 1 })
})

test('#365 a running step with a recorded retry stays retrying until the projection resets', () => {
  // Host 0.4.0-rc.1 (like 0.3.0-rc.4) sets llmRetry on llm/retry and resets it to {} only on
  // step/start or turn/end (not on llm/retry-started). A non-empty state on a
  // live running turn is therefore "this step attempted provider retries",
  // even after the failing provider request recovered.
  const afterRecovery = { 'openai\0normal:maxRetries=5': { retry: 3, retryId: 'r3' } }
  const reading = readModelHealth(
    fakeCtx({ projections: { stateOf: () => afterRecovery } }),
    'agent-1',
  )
  assert.deepEqual(reading, { health: 'retrying', modelRetries: 3 })
  // The projection at the next step boundary is empty, so the same live
  // running agent reads as working again.
  const nextStep = readModelHealth(
    fakeCtx({ projections: { stateOf: () => ({}) } }),
    'agent-1',
  )
  assert.deepEqual(nextStep, { health: 'working', modelRetries: 0 })
})

test('#365 idle stays idle with an empty, stale or unreadable projection', () => {
  const idle = runningAgent({ status: 'idle' })
  assert.deepEqual(readModelHealth(fakeCtx({ agent: idle }), 'agent-1'), { health: 'idle', modelRetries: 0 })

  // A stale residual projection never makes an idle agent "retrying"; the
  // readable number is still reported so a reader can see the residue.
  const stale = { stateOf: () => ({ 'openai\0normal': { retry: 3, retryId: 'r3' } }) }
  assert.deepEqual(readModelHealth(fakeCtx({ agent: idle, projections: stale }), 'agent-1'), {
    health: 'idle',
    modelRetries: 3,
  })

  // Idleness is proven by the live status; an absent, throwing, undefined or
  // malformed projection does not turn a live idle agent into unknown.
  const unavailable = [
    null,
    undefined,
    {},
    { stateOf: () => undefined },
    {
      stateOf() {
        throw new Error('projection secret must not leak')
      },
    },
    { stateOf: () => ({ broken: { retry: -1, retryId: 'bad' } }) },
  ]
  for (const projections of unavailable) {
    assert.deepEqual(readModelHealth(fakeCtx({ agent: idle, projections }), 'agent-1'), {
      health: 'idle',
      modelRetries: 0,
    })
  }
  const noSession = { id: 'agent-1', status: 'idle' }
  assert.deepEqual(readModelHealth(fakeCtx({ agent: noSession }), 'agent-1'), { health: 'idle', modelRetries: 0 })
})

test('#365 missing or hostile Host pieces return bounded unknown reasons and never throw', () => {
  const throwingStatus = { id: 'agent-1', session: SESSION }
  Object.defineProperty(throwingStatus, 'status', {
    get() {
      throw new Error('status secret')
    },
  })
  const throwingSession = { id: 'agent-1', status: 'running' }
  Object.defineProperty(throwingSession, 'session', {
    get() {
      throw new Error('session secret')
    },
  })
  const ctxGetThrows = {
    get() {
      throw new Error('ctx secret')
    },
  }
  const projectionLookupThrows = {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === 'agent-1' ? runningAgent() : undefined) }
      if (name === 'sessionProjections') throw new Error('projection lookup secret')
      return undefined
    },
  }
  /** @type {Array<[string, any, any, string]>} */
  const cases = [
    ['null ctx', null, 'agent-1', 'agents-unavailable'],
    ['ctx without get', {}, 'agent-1', 'agents-unavailable'],
    ['ctx.get throws', ctxGetThrows, 'agent-1', 'agents-lookup-threw'],
    ['missing agents service', fakeCtx({ agents: null }), 'agent-1', 'agents-unavailable'],
    ['agents service without get', fakeCtx({ agents: {} }), 'agent-1', 'agents-unavailable'],
    [
      'agents.get throws',
      fakeCtx({
        agents: {
          get() {
            throw new Error('agent lookup secret')
          },
        },
      }),
      'agent-1',
      'agent-lookup-threw',
    ],
    ['missing agent handle', fakeCtx({ agent: { id: 'someone-else', status: 'running' } }), 'agent-1', 'agent-not-live'],
    ['null agent handle', fakeCtx({ agent: null }), 'agent-1', 'agent-not-live'],
    ['invalid agent id', fakeCtx(), '', 'invalid-agent-id'],
    ['blank agent id', fakeCtx(), '   ', 'invalid-agent-id'],
    ['non-string agent id', fakeCtx(), undefined, 'invalid-agent-id'],
    ['status getter throws', fakeCtx({ agent: throwingStatus }), 'agent-1', 'status-unavailable'],
    ['unknown status token', fakeCtx({ agent: runningAgent({ status: 'maintenance' }) }), 'agent-1', 'status-unknown'],
    ['missing status', fakeCtx({ agent: runningAgent({ status: undefined }) }), 'agent-1', 'status-unknown'],
    ['missing session', fakeCtx({ agent: { id: 'agent-1', status: 'running' } }), 'agent-1', 'session-unavailable'],
    ['null session', fakeCtx({ agent: runningAgent({ session: null }) }), 'agent-1', 'session-unavailable'],
    ['session getter throws', fakeCtx({ agent: throwingSession }), 'agent-1', 'session-unavailable'],
    ['projections lookup throws', projectionLookupThrows, 'agent-1', 'projections-lookup-threw'],
    ['missing projections service', fakeCtx({ projections: null }), 'agent-1', 'projections-unavailable'],
    ['projections without stateOf', fakeCtx({ projections: {} }), 'agent-1', 'projections-unavailable'],
    ['non-function stateOf', fakeCtx({ projections: { stateOf: 'nope' } }), 'agent-1', 'projections-unavailable'],
    [
      'stateOf throws',
      fakeCtx({
        projections: {
          stateOf() {
            throw new Error('projection read secret')
          },
        },
      }),
      'agent-1',
      'projection-read-threw',
    ],
    ['stateOf returns undefined', fakeCtx({ projections: { stateOf: () => undefined } }), 'agent-1', 'projection-unavailable'],
  ]
  for (const [label, ctx, agentId, reason] of cases) {
    let reading
    assert.doesNotThrow(() => {
      reading = readModelHealth(ctx, agentId)
    }, label)
    assertUnknown(reading, reason)
    assert.ok(!JSON.stringify(reading).includes('secret'), `${label}: no raw error text may leak`)
  }

  // A hostile outer Proxy fails while reading `ctx.get` itself. The outermost
  // guard turns it into a bounded unknown instead of throwing into the view.
  const hostile = new Proxy(
    {},
    {
      get() {
        throw new Error('proxy secret')
      },
    },
  )
  /** @type {any} */
  let hostileReading
  assert.doesNotThrow(() => {
    hostileReading = readModelHealth(hostile, 'agent-1')
  })
  assertUnknown(hostileReading, 'probe-threw')
  assert.ok(!JSON.stringify(hostileReading).includes('secret'))
})

test('#365 malformed projection state is unknown, never a guessed retry count', () => {
  const badStates = [
    null,
    [],
    'not-a-record',
    42,
    new Map(),
    new Date(),
    Object.assign(Object.create({ inherited: true }), { 'p\0policy': { retry: 1, retryId: 'r' } }),
    { entry: null },
    { entry: [] },
    { entry: 'retry' },
    { entry: {} },
    { entry: { retry: -1, retryId: 'r' } },
    { entry: { retry: 1.5, retryId: 'r' } },
    { entry: { retry: '2', retryId: 'r' } },
    { entry: { retry: Number.NaN, retryId: 'r' } },
    { entry: { retry: Number.POSITIVE_INFINITY, retryId: 'r' } },
    { good: { retry: 2, retryId: 'r2' }, bad: { retry: -3, retryId: 'r3' } },
  ]
  for (const state of badStates) {
    const reading = readModelHealth(fakeCtx({ projections: { stateOf: () => state } }), 'agent-1')
    assertUnknown(reading, 'projection-malformed')
  }

  // A throwing own-key enumeration or getter during validation is contained.
  const throwingKeys = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('keys secret')
      },
    },
  )
  assertUnknown(
    readModelHealth(fakeCtx({ projections: { stateOf: () => throwingKeys } }), 'agent-1'),
    'projection-malformed',
  )
  const stateWithThrowingValue = {}
  Object.defineProperty(stateWithThrowingValue, 'provider', {
    enumerable: true,
    get() {
      throw new Error('value secret')
    },
  })
  assertUnknown(
    readModelHealth(fakeCtx({ projections: { stateOf: () => stateWithThrowingValue } }), 'agent-1'),
    'projection-malformed',
  )

  // A record with a null prototype is still a plain record and stays readable.
  const nullProto = Object.create(null)
  nullProto['provider\0policy'] = { retry: 0, retryId: 'r0' }
  assert.deepEqual(
    readModelHealth(fakeCtx({ projections: { stateOf: () => nullProto } }), 'agent-1'),
    { health: 'working', modelRetries: 0 },
  )
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A real temporary Tower checkout with planned missions and no workers yet. */
async function seedTower(missions = ['inference health']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-model-health-'))
  roots.push(root)
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: missions.map((title) => ({ title, scope: ['src/**'] })) })
  return { root, repo, tower }
}

async function addWorker(tower, repo, { missionId = 'M1', name = 'worker-m1', agentId = 'agent-live' } = {}) {
  await tower.recordSpawn({
    missionId,
    name,
    role: 'worker',
    agentId,
    parentSessionId: 'tower-agent',
    cwd: repo,
    branch: null,
  })
}

/** Rewrite the persisted row the way the watchdog's prior state would look. */
async function ageWorker(tower, agentId, ageMs) {
  const state = await tower.load()
  const row = state.roster.find((entry) => entry.agentId === agentId)
  assert.ok(row, `roster row ${agentId} must exist`)
  const now = Date.now()
  row.spawnedAt = now - ageMs
  row.lastEventAt = row.spawnedAt
  row.edits = 0
  row.commits = 0
  delete row.lastWriteAt
  delete row.progressUnknown
  delete row.stalled
  delete row.stalledAt
  state.revision += 1
  state.updatedAt = now
  fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
}

/** Bytes of the files a read must never touch, plus the persisted revision. */
function snapshot(tower) {
  const stateFile = tower.paths.state
  const activityFile = tower.paths.activity
  return {
    state: fs.readFileSync(stateFile),
    revision: JSON.parse(fs.readFileSync(stateFile, 'utf8')).revision,
    activity: fs.existsSync(activityFile) ? fs.readFileSync(activityFile) : null,
  }
}

function assertUnchanged(tower, before, label) {
  assert.ok(fs.readFileSync(tower.paths.state).equals(before.state), `${label}: state.json bytes unchanged`)
  assert.equal(JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision, before.revision, `${label}: revision unchanged`)
  const activityFile = tower.paths.activity
  if (before.activity === null) {
    assert.equal(fs.existsSync(activityFile), false, `${label}: no activity log was created`)
  } else {
    assert.ok(fs.readFileSync(activityFile).equals(before.activity), `${label}: activity log bytes unchanged`)
  }
}

/**
 * Fake Host context for the real roster view: a fixed catalog for activity,
 * a live-agent map and a session projection reader that records its calls.
 */
function rosterCtx({ catalog, agentsById, projectionState }) {
  /** @type {string[]} */
  const agentLookups = []
  /** @type {Array<{ session: any, key: any }>} */
  const projectionCalls = []
  const projections = {
    stateOf(/** @type {any} */ session, /** @type {any} */ key) {
      projectionCalls.push({ session, key })
      return projectionState
    },
  }
  const ctx = {
    get(name) {
      if (name === 'subagents') return { listDescendants: async () => catalog }
      if (name === 'agents') {
        return {
          get(id) {
            agentLookups.push(id)
            return agentsById.get(id)
          },
        }
      }
      if (name === 'sessionProjections') return projections
      return undefined
    },
  }
  return { ctx, agentLookups, projectionCalls }
}

const RETRY_PROJECTION = Object.freeze({
  'openai\0normal:maxRetries=5': Object.freeze({ retry: 2, retryId: 'retry-r2' }),
  'anthropic\0always': Object.freeze({ retry: 5, retryId: 'retry-r5' }),
})

test('#365 retrying stays distinguishable before and after the 20-minute worktree window, with no writes', async () => {
  assert.equal(STALLED_WINDOW_MS, 20 * MINUTE)
  const { repo, tower } = await seedTower()
  await addWorker(tower, repo)
  await ageWorker(tower, 'agent-live', 19 * MINUTE)

  const catalog = [{ id: 'agent-live', activity: 'running' }]
  const live = new Map([['agent-live', { id: 'agent-live', session: SESSION, status: 'running' }]])
  const view = async (projectionState, agentsById = live) => {
    const host = rosterCtx({ catalog, agentsById, projectionState })
    const result = await runRosterView(host.ctx, { [RESOLVED_REPO_ROOT]: repo }, {}, { openTower: async () => tower })
    return { row: result.roster[0], host, result }
  }

  const before = snapshot(tower)

  // Inside the window a zero-edit child is not stalled; health separates a
  // recorded provider retry from an ordinary working step.
  const working = await view(Object.freeze({}))
  assert.equal(working.row.stalled, false)
  assert.equal(working.row.health, 'working')
  assert.equal(working.row.modelRetries, 0)
  assert.equal(working.row.healthReason, undefined)

  const retrying = await view(RETRY_PROJECTION)
  assert.equal(retrying.row.stalled, false)
  assert.equal(retrying.row.health, 'retrying')
  assert.equal(retrying.row.modelRetries, 5)
  assert.equal(retrying.row.healthReason, undefined)
  assert.ok(retrying.row.progress, 'the worktree progress detail from #309 is still carried')
  assert.equal(retrying.row.progress.edits, 0)
  assert.equal(retrying.row.progress.commits, 0)
  assert.deepEqual(retrying.host.agentLookups, ['agent-live'], 'one live-agent lookup for the selected row')
  assert.deepEqual(retrying.host.projectionCalls, [{ session: SESSION, key: 'llmRetry' }])
  assert.notEqual(retrying.row.health, working.row.health, 'retrying is distinguishable from working')

  // No live Host handle: health is unknown with a bounded reason (never
  // guessed from worktree silence) while stalled stays the worktree verdict.
  const missing = await view(RETRY_PROJECTION, new Map())
  assert.equal(missing.row.stalled, false)
  assert.equal(missing.row.health, 'unknown')
  assert.equal(missing.row.healthReason, 'agent-not-live')
  assert.equal(missing.row.modelRetries, undefined)
  assert.notEqual(missing.row.health, retrying.row.health, 'unknown is distinguishable from retrying')
  assert.notEqual(missing.row.health, working.row.health, 'unknown is distinguishable from working')

  const missingService = rosterCtx({ catalog, agentsById: new Map(), projectionState: RETRY_PROJECTION })
  // Drop the agents service entirely: the probe degrades to unknown, not a throw.
  missingService.ctx = {
    get(name) {
      if (name === 'subagents') return { listDescendants: async () => catalog }
      if (name === 'sessionProjections') return { stateOf: () => RETRY_PROJECTION }
      return undefined
    },
  }
  const noService = await runRosterView(missingService.ctx, { [RESOLVED_REPO_ROOT]: repo }, {}, { openTower: async () => tower })
  assert.equal(noService.roster[0].health, 'unknown')
  assert.equal(noService.roster[0].healthReason, 'agents-unavailable')
  assert.equal(noService.roster[0].stalled, false)

  assertUnchanged(tower, before, 'all reads inside the window')
  const persistedBefore = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).roster[0]
  assert.equal(persistedBefore.health, undefined, 'health is never persisted on the roster row')
  assert.equal(persistedBefore.modelRetries, undefined)
  assert.equal(persistedBefore.healthReason, undefined)

  // Cross the 20-minute worktree window: stalled flips on the worktree rule,
  // while a live retrying child still reads retrying (now also stalled).
  await ageWorker(tower, 'agent-live', 21 * MINUTE)
  const after = snapshot(tower)

  const afterRetrying = await view(RETRY_PROJECTION)
  assert.equal(afterRetrying.row.stalled, true)
  assert.equal(afterRetrying.row.health, 'retrying')
  assert.equal(afterRetrying.row.modelRetries, 5)
  assert.equal(afterRetrying.row.stalledReason, undefined)
  assert.ok(afterRetrying.row.progress)
  assert.equal(afterRetrying.row.progress.edits, 0)
  assert.equal(afterRetrying.row.progress.commits, 0)

  const afterWorking = await view(Object.freeze({}))
  assert.equal(afterWorking.row.stalled, true)
  assert.equal(afterWorking.row.health, 'working')
  assert.equal(afterWorking.row.modelRetries, 0)

  const afterMissing = await view(RETRY_PROJECTION, new Map())
  assert.equal(afterMissing.row.stalled, true)
  assert.equal(afterMissing.row.health, 'unknown')
  assert.equal(afterMissing.row.healthReason, 'agent-not-live')

  assertUnchanged(tower, after, 'all reads after the window')
})

test('#365 roster health is bounded to selected rows and the single-agent and compact shapes stay compatible', async () => {
  const { repo, tower } = await seedTower(['first worker', 'second worker'])
  await addWorker(tower, repo, { missionId: 'M1', name: 'worker-m1', agentId: 'agent-one' })
  await addWorker(tower, repo, { missionId: 'M2', name: 'worker-m2', agentId: 'agent-two' })
  await ageWorker(tower, 'agent-one', 19 * MINUTE)
  await ageWorker(tower, 'agent-two', 19 * MINUTE)

  const catalog = [
    { id: 'agent-one', activity: 'running' },
    { id: 'agent-two', activity: 'running' },
  ]
  const agentsById = new Map([
    ['agent-one', { id: 'agent-one', session: Object.freeze({ opaque: 's1' }), status: 'running' }],
    ['agent-two', { id: 'agent-two', session: Object.freeze({ opaque: 's2' }), status: 'running' }],
  ])
  const before = snapshot(tower)

  // Full table: every selected row is probed exactly once.
  const full = rosterCtx({ catalog, agentsById, projectionState: RETRY_PROJECTION })
  const table = await runRosterView(full.ctx, { [RESOLVED_REPO_ROOT]: repo }, {}, { openTower: async () => tower })
  assert.equal(table.roster.length, 2)
  for (const row of table.roster) {
    assert.equal(row.health, 'retrying')
    assert.equal(row.modelRetries, 5)
    assert.equal(row.healthReason, undefined)
    assert.equal(row.stalled, false)
  }
  assert.deepEqual([...full.agentLookups].sort(), ['agent-one', 'agent-two'])
  assert.equal(full.projectionCalls.length, 2)

  // tail narrowing happens before the probe: only the newest selected row is
  // read from the Host, never the whole catalog's agents.
  const tailed = rosterCtx({ catalog, agentsById, projectionState: RETRY_PROJECTION })
  const tailView = await runRosterView(tailed.ctx, { [RESOLVED_REPO_ROOT]: repo, tail: 1 }, {}, { openTower: async () => tower })
  assert.equal(tailView.roster.length, 1)
  assert.equal(tailView.roster[0].name, 'worker-m2')
  assert.equal(tailView.roster[0].health, 'retrying')
  assert.deepEqual(tailed.agentLookups, ['agent-two'])
  assert.equal(tailed.projectionCalls.length, 1)

  // The fast single-agent reply (`agent` + `tail`) carries the same health
  // fields and still never returns the roster table.
  const single = rosterCtx({ catalog, agentsById, projectionState: RETRY_PROJECTION })
  const one = await runRosterView(
    single.ctx,
    { [RESOLVED_REPO_ROOT]: repo, agent: 'worker-m1', tail: 3 },
    {},
    { openTower: async () => tower },
  )
  assert.equal(one.roster, undefined, 'the single-agent view is not the table')
  assert.equal(one.agent.name, 'worker-m1')
  assert.equal(one.agent.health, 'retrying')
  assert.equal(one.agent.modelRetries, 5)
  assert.equal(one.agent.healthReason, undefined)
  assert.ok(Array.isArray(one.activity))
  assert.ok(one.activity.length <= 3)
  assert.deepEqual(single.agentLookups, ['agent-one'], 'one probe for the single selected row')
  assert.equal(single.projectionCalls.length, 1)

  // compact remains identity-only per #207: no health fields appear there.
  const compact = rosterCtx({ catalog, agentsById, projectionState: RETRY_PROJECTION })
  const compactView = await runRosterView(
    compact.ctx,
    { [RESOLVED_REPO_ROOT]: repo, agent: 'worker-m1', tail: 3, compact: true },
    {},
    { openTower: async () => tower },
  )
  assert.deepEqual(Object.keys(compactView.agent).sort(), ['missionId', 'name', 'role', 'state'])
  assert.equal(compactView.agent.health, undefined)
  assert.equal(compactView.agent.modelRetries, undefined)
  assert.equal(compactView.agent.healthReason, undefined)
  assert.ok(Array.isArray(compactView.activity))

  assertUnchanged(tower, before, 'table, tail, single-agent and compact reads')
  const persisted = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).roster
  for (const row of persisted) {
    assert.equal(row.health, undefined)
    assert.equal(row.modelRetries, undefined)
    assert.equal(row.healthReason, undefined)
  }
})
