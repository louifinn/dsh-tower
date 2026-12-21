import './helpers/ptc-stub.mjs'
// #285: every cancelled Tower call is recorded once as activity, and the
// status projection counts last-hour cancellations per mission.
//
// The recorder is the runtime wrapper's outer boundary: an entry-phase abort,
// the spawn queue, every spawn pre-flight phase, merge git phases, lock waits
// and generic handler races all end as one `cancelled` activity row naming the
// tool, the phase that consumed the budget and the elapsed time, with the
// mission when the arguments name one. The row is activity only: it takes no
// state lock and never touches mission status, receipts, roster or blockers.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancel-record-home-'))
process.env.DSH_HOME = home
const { apply } = await import('./helpers/legacy-registry.mjs')
const { Tower: AppTower } = await import('../app/tower.js')
const { Tower: HostTower } = await import('../host/tower.js')
const { enqueueSpawn, spawnQueueView, runtimeState } = await import('../host/tool-runtime.js')
const { modeState } = await import('../host/mode-state.js')
const { __testResetComponentRegistry } = await import('../host/capability-registry.js')
const { SPAWN_PREFLIGHT_PHASES } = await import('../app/spawn-deadline.js')
const {
  CANCELLATION_TAIL_LIMIT,
  CANCELLATION_WINDOW_MS,
  ID_IS_MISSION_ID_TOOLS,
  cancellationCountsLastHour,
  cancellationMissionId,
  cancellationMissionIdKeys,
  cancellationRow,
  cancellationsLastHour,
  recordCancelledCall,
} = await import('../host/tool-cancel-record.js')

after(() => removeTemp(home))
afterEach(() => {
  __testResetComponentRegistry()
})

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

/** @param {string} prefix @param {Record<string, string>} [files] */
function seedRepo(prefix, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  const seeded = { 'README.md': 'seed\n', ...files }
  for (const [name, content] of Object.entries(seeded)) {
    const target = path.join(repo, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/** @param {string} repo @param {any} value */
function writeRepoConfig(repo, value) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value, null, 2))
}

/** @param {string[]} ids */
function fakeAgentPresets(ids = ['tower-worker', 'tower-reviewer']) {
  return { list: async () => ids.map((id) => ({ id })) }
}

/** @param {Record<string, any>} [overrides] */
function normalSubagents(overrides = {}) {
  return {
    list: () => ['spawn'],
    async listDescendants() {
      return []
    },
    async startActivation() {
      return {
        childId: 'child-new',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    async sendMessage() {},
    interrupt() {},
    ...overrides,
  }
}

/** @param {{ subagents?: any, agentPresets?: any, wrapCwd?: boolean }} [options] */
function makeHarness(options = {}) {
  const services = {
    subagents: options.subagents ?? normalSubagents(),
    agentPresets: options.agentPresets ?? fakeAgentPresets(),
    goals: undefined,
  }
  const tools = new Map()
  /** @type {any} */
  const ctx = {
    effect(fn) {
      fn()
      return () => {}
    },
    get(name) {
      return services[name]
    },
    inject(_deps, callback) {
      callback(ctx)
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
    },
    commands: {
      register() {
        return () => {}
      },
    },
  }
  apply(ctx, {})
  if (options.wrapCwd !== false) withRepoRootCwd(tools)
  return { ctx, tools }
}

/** @param {Map<string, any>} tools @param {string} name @param {any} args @param {any} [exec] */
function callTool(tools, name, args, exec = {}) {
  const definition = tools.get(name)
  assert.ok(definition, `tool ${name} is registered`)
  return definition.execute(args, { agent: { id: 'tower-agent' }, signal: undefined, ...exec })
}

/** @param {() => Promise<any>} factory @param {number} ms @param {string} what */
async function within(factory, ms, what) {
  let timer
  const bound = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([factory(), bound])
  } finally {
    clearTimeout(timer)
  }
}

/** @param {string} repo */
async function activityRows(repo) {
  const tower = await HostTower.open(repo)
  if (!fs.existsSync(tower.paths.activity)) return []
  return fs
    .readFileSync(tower.paths.activity, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

/** @param {string} repo */
async function initPlan(repo) {
  const { tools } = makeHarness()
  await callTool(tools, 'tower_init', { repoRoot: repo })
  await callTool(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Cancel record mission', scope: ['src/**'], tasks: ['work'] }],
  })
}

/** @param {string} repo */
async function seedLiveRow(repo) {
  const tower = await HostTower.open(repo)
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-live',
    role: 'worker',
    agentId: 'child-live',
    parentSessionId: 'tower-agent',
  })
}

/** @param {string} repo */
async function snapshot(repo) {
  const tower = await HostTower.open(repo)
  const stateRaw = fs.readFileSync(tower.paths.state, 'utf8')
  const state = JSON.parse(stateRaw)
  return {
    stateRaw,
    missions: (state.missions ?? []).map((mission) => ({
      id: mission.id,
      status: mission.status,
      blockers: mission.blockers ?? [],
      testRuns: mission.testRuns ?? [],
      worktree: mission.worktree ?? null,
    })),
    roster: state.roster ?? [],
    attempts: state.attempts ?? [],
    turns: state.turns ?? [],
    receipts: state.testRuns ?? [],
  }
}

/**
 * Cancel one real `tower_spawn` call during the named pre-flight phase.
 * Each injection aborts the caller's signal from the operation that owns the
 * phase, then lets the runtime unwind; the recorder must append exactly one
 * cancelled row for tower_spawn naming that phase.
 * @param {string} phase
 */
async function cancelSpawnAtPhase(phase) {
  const { root, repo } = seedRepo(`dsh-tower-cancel-phase-${phase}-`)
  /** @type {Array<() => void>} */
  const restores = []
  /** @type {(() => void) | null} */
  let releaseHolder = null
  const controller = new AbortController()
  const abort = () => controller.abort(new Error(`caller cancelled during ${phase}`))
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    if (phase === 'observe') await seedLiveRow(repo)

    /** @param {any} target @param {string} method @param {any} value */
    const patch = (target, method, value) => {
      const original = target[method]
      target[method] = value(original)
      restores.push(() => {
        target[method] = original
      })
    }
    const patchPrototype = (method, value) => patch(AppTower.prototype, method, value)
    let subagents = normalSubagents()
    let agentPresets = fakeAgentPresets()
    let args = { repoRoot: repo, missionId: 'M1', role: 'worker' }

    if (phase === 'open') {
      // The handler's openTower() reuses the call frame's already-opened tower,
      // so the first awaited step inside phase open is the pre-flight recorder
      // flushing its open marker through tower.appendActivity. Abort there:
      // the phase reached is still 'open' (reach('resolve') has not run yet).
      let fired = false
      patchPrototype('appendActivity', (original) => async function (row) {
        if (!fired && row?.type === 'spawn' && String(row?.text ?? '').startsWith('pre-flight open ')) {
          fired = true
          abort()
        }
        return original.call(this, row)
      })
    } else if (phase === 'resolve') {
      patchPrototype('assertBaseCheckout', (original) => async function (...callArgs) {
        abort()
        throw new Error('cancelled during resolve')
        return original.apply(this, callArgs)
      })
    } else if (phase === 'observe') {
      subagents = normalSubagents({
        listDescendants(_parent, signal) {
          abort()
          return new Promise((_resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason ?? new Error('aborted'))
              return
            }
            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
          })
        },
      })
    } else if (phase === 'roster') {
      // observeActivity itself reads the roster to choose parents from
      // tools/spawn.js; the handler's own phase-'roster' read moved to
      // dispatchSpawnInQueue in app/spawn-flow.js (#264) and is the frame here.
      // Identify that call by its stack, scoped to this fixture repository.
      patchPrototype('rosterView', (original) => async function (...callArgs) {
        if (this.root === repo && new Error().stack.includes('app/spawn-flow.js:47')) abort()
        return original.apply(this, callArgs)
      })
    } else if (phase === 'ownership') {
      // The ownership precheck reads state inside precheckWorkerOwnership; the
      // observation and reconcile loads happen in other modules. Abort on the
      // first state load whose call stack is the ownership precheck, scoped to
      // this fixture repository.
      let fired = false
      patchPrototype('load', (original) => async function (...callArgs) {
        if (!fired && this.root === repo && new Error().stack.includes('app/spawn-prechecks.js')) {
          fired = true
          abort()
        }
        return original.apply(this, callArgs)
      })
    } else if (phase === 'services') {
      agentPresets = {
        list: async () => {
          abort()
          throw new Error('cancelled during services')
        },
      }
    } else if (phase === 'provision') {
      patchPrototype('provision', (original) => async function () {
        abort()
        throw new Error('cancelled during provision')
        return original.apply(this, arguments)
      })
    } else if (phase === 'discovery') {
      // Once provision has produced the placement, the handler calls
      // reach('discovery') and reads tower.config.tests.admission. Abort from
      // that config read: phase is discovery and no child is started.
      patchPrototype('provision', (original) => async function (...callArgs) {
        const value = await original.apply(this, callArgs)
        const cancel = abort
        Object.defineProperty(this.config, 'tests', {
          configurable: true,
          get() {
            cancel()
            return { admission: 'off' }
          },
        })
        return value
      })
    } else if (phase === 'reserve') {
      let armed = false
      let fired = false
      patchPrototype('provision', (original) => async function (...callArgs) {
        const value = await original.apply(this, callArgs)
        armed = true
        return value
      })
      patchPrototype('withStateLock', (original) => async function (...callArgs) {
        if (armed && !fired) {
          fired = true
          abort()
          throw new Error('cancelled during reserve')
        }
        return original.apply(this, callArgs)
      })
    } else if (phase === 'activate') {
      subagents = normalSubagents({
        async startActivation() {
          abort()
          throw new Error('cancelled during activate')
        },
      })
    } else if (phase === 'record') {
      patchPrototype('recordSpawn', (original) => async function (...callArgs) {
        abort()
        throw new Error('cancelled during record')
        return original.apply(this, callArgs)
      })
    } else if (phase !== 'queue') {
      throw new Error(`no injection for phase ${phase}`)
    }

    const before = await snapshot(repo)
    const harness = makeHarness({ subagents, agentPresets })
    let holder = null
    if (phase === 'queue') {
      const towerRoot = (await HostTower.open(repo)).root
      holder = enqueueSpawn(towerRoot, () => new Promise((resolve) => { releaseHolder = resolve }), { timeoutMs: 60000 })
      holder.catch(() => {})
      const deadline = Date.now() + 2000
      while (Date.now() < deadline && typeof releaseHolder !== 'function') {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      assert.equal(typeof releaseHolder, 'function', 'the queue holder started')
      // Wait until the real spawn is visibly behind the holder.
    }
    const pending = callTool(harness.tools, 'tower_spawn', args, { signal: controller.signal })
    const pendingError = pending.catch((caught) => caught)
    if (phase === 'queue') {
      const towerRoot = (await HostTower.open(repo)).root
      const deadline = Date.now() + 20000
      while (spawnQueueView(towerRoot).depth < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.ok(spawnQueueView(towerRoot).depth >= 2, 'the spawn waits behind the queue holder')
      abort()
    }
    const error = await within(() => pendingError, 30000, `cancelled spawn in ${phase}`)
    if (phase === 'queue') releaseHolder?.('released')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const rows = await activityRows(repo)
    const cancelled = rows.filter((row) => row.type === 'cancelled')
    const after = await snapshot(repo)
    return { root, repo, error, rows, cancelled, before, after }
  } catch (error) {
    if (phase === 'queue') releaseHolder?.('released')
    removeTemp(root)
    throw error
  } finally {
    for (const restore of restores.reverse()) restore()
    // Cleanup happens after assertions at the call site; this helper returns root.
  }
}

for (const phase of SPAWN_PREFLIGHT_PHASES) {
  test(`#285: cancelling tower_spawn in pre-flight phase ${phase} appends one cancelled row naming that phase`, async () => {
    const result = await cancelSpawnAtPhase(phase)
    try {
      const { error, rows, cancelled, before, after } = result
      assert.ok(error instanceof Error, 'the cancelled spawn rejects')
      assert.equal(error.code, 'cancelled', `the refusal is catalogued (saw ${error.code}: ${error.message})`)
      assert.equal(error.details?.phase, phase, `the error names the phase that consumed the budget (saw ${error.details?.phase})`)
      assert.equal(cancelled.length, 1, `exactly one cancelled row (saw ${cancelled.length}: ${JSON.stringify(cancelled)})`)
      const row = cancelled[0]
      assert.equal(row.tool, 'tower_spawn')
      assert.equal(row.phase, phase)
      assert.equal(row.missionId, 'M1')
      assert.equal(typeof row.elapsedMs, 'number')
      assert.ok(Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)
      assert.equal(typeof row.at, 'number')
      // No second cancelled row and no non-activity cancelled marker.
      assert.equal(rows.filter((entry) => entry.type === 'cancelled').length, 1)
      // The recorder is activity only: mission status, receipts and blockers
      // stay exactly as they were; no mission is merged, completed or blocked.
      assert.equal(after.missions.length, 1)
      assert.equal(after.missions[0].status, before.missions[0].status, 'the mission status is unchanged')
      assert.deepEqual(after.missions[0].blockers, [])
      assert.deepEqual(after.missions[0].testRuns, [])
      assert.deepEqual(after.receipts, [])
      assert.deepEqual(after.turns, before.turns)
      // Early phases perform no state write at all; the recorder must not add
      // one through a state lock or a mission/roster update.
      if (['queue', 'open', 'resolve', 'observe', 'roster', 'ownership', 'services', 'provision'].includes(phase)) {
        assert.equal(after.stateRaw, before.stateRaw, `${phase}: state.json bytes are unchanged`)
        assert.deepEqual(after.roster, before.roster, `${phase}: the roster is unchanged`)
      } else {
        // Late-phase cancellation uses the existing pre-flight rollback; the
        // recorder itself adds no mission state, receipt, blocker or turn.
        assert.ok(after.roster.every((entry) => entry.state !== 'running' && entry.state !== 'active'), 'no live worker was left behind')
      }
    } finally {
      removeTemp(result.root)
    }
  })
}

test('#285: an already-aborted call records phase entry before authorization and writes no state', async () => {
  const { root, repo } = seedRepo('dsh-tower-cancel-entry-')
  try {
    await initPlan(repo)
    const before = await snapshot(repo)
    const controller = new AbortController()
    controller.abort(new Error('caller was already gone'))
    const { tools } = makeHarness()
    const error = await callTool(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal }).catch((caught) => caught)
    assert.equal(error.code, 'cancelled')
    assert.equal(error.details?.phase, 'entry')
    const rows = await activityRows(repo)
    const cancelled = rows.filter((row) => row.type === 'cancelled')
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0].tool, 'tower_spawn')
    assert.equal(cancelled[0].phase, 'entry')
    assert.equal(cancelled[0].missionId, 'M1')
    assert.equal(typeof cancelled[0].elapsedMs, 'number')
    const after = await snapshot(repo)
    assert.equal(after.stateRaw, before.stateRaw, 'entry cancellation writes no state')
  } finally {
    removeTemp(root)
  }
})

test('#285: tower_mode entry cancellation is recorded once as activity too', async () => {
  const { root, repo } = seedRepo('dsh-tower-cancel-mode-')
  try {
    await initPlan(repo)
    const before = await snapshot(repo)
    const controller = new AbortController()
    controller.abort(new Error('caller was already gone'))
    const { tools } = makeHarness()
    const error = await callTool(tools, 'tower_mode', { active: true }, {
      agent: { id: 'tower-agent', cwd: repo },
      signal: controller.signal,
    }).catch((caught) => caught)
    assert.equal(error.code, 'cancelled')
    assert.equal(error.details?.phase, 'entry')
    const cancelled = (await activityRows(repo)).filter((row) => row.type === 'cancelled')
    assert.equal(cancelled.length, 1)
    assert.equal(cancelled[0].tool, 'tower_mode')
    assert.equal(cancelled[0].phase, 'entry')
    const after = await snapshot(repo)
    assert.equal(after.stateRaw, before.stateRaw, 'entry cancellation writes no state')
  } finally {
    removeTemp(root)
  }
})

/** Snapshot Tower files without opening the repository or creating anything. @param {string} repo */
function towerFiles(repo) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  const read = (name) => {
    const target = path.join(dir, name)
    return fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null
  }
  return { dir: fs.existsSync(dir), state: read('state.json'), activity: read('activity.jsonl') }
}

test('#274/#277 entry-cancelled calls record only into the repository canonically validated from cwd; repoRoot is refused before recording', async () => {
  const a = seedRepo('dsh-tower-cancel-identity-a-')
  const b = seedRepo('dsh-tower-cancel-identity-b-')
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancel-identity-plain-'))
  try {
    await initPlan(a.repo)
    await initPlan(b.repo)
    const { tools } = makeHarness({ wrapCwd: false })
    const subdir = path.join(a.repo, 'src')
    fs.mkdirSync(subdir)
    const beforeA = towerFiles(a.repo)
    const beforeB = towerFiles(b.repo)
    assert.equal(beforeA.dir, true, 'repository a is initialized before the entry-cancelled calls')
    assert.equal(beforeB.dir, true, 'repository b is initialized before the entry-cancelled calls')
    const aborted = () => {
      const controller = new AbortController()
      controller.abort(new Error('caller was already gone'))
      return controller.signal
    }
    /**
     * Run one already-aborted raw call and prove the cancelled row lands only
     * in the repository the cwd validates to (or nowhere).
     * @param {string} name @param {any} args @param {any} exec @param {'a' | 'b' | null} recordedIn
     */
    const expectEntryCancelled = async (name, args, exec, recordedIn) => {
      const prevA = towerFiles(a.repo)
      const prevB = towerFiles(b.repo)
      const error = await callTool(tools, name, args, { ...exec, signal: aborted() }).catch((caught) => caught)
      assert.equal(error.code, 'cancelled', `${name} from ${exec.agent.cwd} still reports entry cancellation: ${error.message}`)
      assert.equal(error.details?.phase, 'entry')
      const afterA = towerFiles(a.repo)
      const afterB = towerFiles(b.repo)
      if (recordedIn === 'a') {
        assert.equal(afterA.state, prevA.state, `${name}: state is never rewritten by cancellation`)
        assert.notEqual(afterA.activity, prevA.activity, `${name}: the row lands in the validated cwd repository`)
        assert.deepEqual(afterB, prevB, `${name}: the other repository is untouched`)
      } else if (recordedIn === 'b') {
        assert.equal(afterB.state, prevB.state, `${name}: state is never rewritten by cancellation`)
        assert.notEqual(afterB.activity, prevB.activity, `${name}: the row lands in the validated cwd repository`)
        assert.deepEqual(afterA, prevA, `${name}: the other repository is untouched`)
      } else {
        assert.deepEqual(afterA, prevA, `${name}: invalid cwd leaves repository a untouched`)
        assert.deepEqual(afterB, prevB, `${name}: invalid cwd leaves repository b untouched`)
      }
    }
    // #277: repoRoot is refused before the entry-cancellation recorder, even on
    // an already-aborted call: invalid-argument with the migration message and
    // zero activity/state writes in either repository.
    const expectRepoRootRefused = async (name, args, exec) => {
      const prevA = towerFiles(a.repo)
      const prevB = towerFiles(b.repo)
      const error = await callTool(tools, name, args, { ...exec, signal: aborted() }).catch((caught) => caught)
      assert.equal(error.code, 'invalid-argument', `${name} from ${exec.agent.cwd} refuses repoRoot with the migration error`)
      assert.match(error.message, /dsh-tower 3\.0\.0 removed the explicit repoRoot parameter \(#277\)/)
      assert.deepEqual(towerFiles(a.repo), prevA, `${name}: the repoRoot refusal leaves repository a untouched`)
      assert.deepEqual(towerFiles(b.repo), prevB, `${name}: the repoRoot refusal leaves repository b untouched`)
    }
    const mission = [{ title: 'must not be recorded', scope: ['x/**'] }]

    await expectRepoRootRefused('tower_plan', { repoRoot: b.repo, missions: mission }, { agent: { id: 'tower-agent', cwd: a.repo } })
    await expectRepoRootRefused('tower_plan', { repoRoot: a.repo, missions: mission }, { agent: { id: 'tower-agent', cwd: b.repo } })
    await expectRepoRootRefused('tower_plan', { repoRoot: a.repo, missions: mission }, { agent: { id: 'tower-agent', cwd: subdir } })
    await expectRepoRootRefused('tower_plan', { repoRoot: a.repo, missions: mission }, { agent: { id: 'tower-agent', cwd: plain } })

    // Entry-cancelled calls without repoRoot record only into the repository
    // the cwd canonically validates to; invalid cwds and lock mismatches record nothing.
    await expectEntryCancelled('tower_plan', { missions: mission }, { agent: { id: 'tower-agent', cwd: a.repo } }, 'a')
    await expectEntryCancelled('tower_plan', { missions: mission }, { agent: { id: 'tower-agent', cwd: b.repo } }, 'b')
    // Subdirectory and non-Git cwd cannot record via a raw cwd.
    await expectEntryCancelled('tower_plan', { missions: mission }, { agent: { id: 'tower-agent', cwd: subdir } }, null)
    await expectEntryCancelled('tower_plan', { missions: mission }, { agent: { id: 'tower-agent', cwd: plain } }, null)
    // tower_mode from a subdirectory cannot record via its raw cwd.
    await expectEntryCancelled('tower_mode', { active: true, reason: 'already cancelled' }, { agent: { id: 'tower-agent', cwd: subdir } }, null)
    // A bound lock to B cannot redirect tower_plan or tower_mode activity from cwd A to B or A.
    modeState.set('locked-a', { on: true, lock: { token: 't', commonDir: path.join(b.repo, '.git') } })
    await expectEntryCancelled('tower_mode', { active: true, reason: 'already cancelled' }, { agent: { id: 'locked-a', cwd: a.repo } }, null)
    await expectEntryCancelled('tower_plan', { missions: mission }, { agent: { id: 'locked-a', cwd: a.repo } }, null)
    // The reverse lock mismatch (lock A, cwd B) also records nothing in B.
    modeState.set('locked-b', { on: true, lock: { token: 't', commonDir: path.join(a.repo, '.git') } })
    await expectEntryCancelled('tower_mode', { active: true, reason: 'already cancelled' }, { agent: { id: 'locked-b', cwd: b.repo } }, null)
    await expectEntryCancelled('tower_plan', { missions: mission }, { agent: { id: 'locked-b', cwd: b.repo } }, null)
    // A non-Git tower_mode has no repository target at all.
    await expectEntryCancelled('tower_mode', { active: true, reason: 'already cancelled' }, { agent: { id: 'tower-agent', cwd: plain } }, null)
  } finally {
    modeState.clear()
    removeTemp(a.root)
    removeTemp(b.root)
    removeTemp(plain)
  }
})

test('#285: a non-cancellation error and a successful call write no cancelled row', async () => {
  const { root, repo } = seedRepo('dsh-tower-cancel-negative-')
  try {
    await initPlan(repo)
    const { tools } = makeHarness()
    const error = await callTool(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M404', role: 'worker' }).catch((caught) => caught)
    assert.notEqual(error.code, 'cancelled')
    assert.equal(error.code, 'mission-not-found')
    const rows = await activityRows(repo)
    assert.equal(rows.filter((row) => row.type === 'cancelled').length, 0, 'a normal error never produces a cancelled row')
    const status = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' })
    assert.equal(status.missions[0].cancellationsLastHour, 0)
    assert.equal((await activityRows(repo)).filter((row) => row.type === 'cancelled').length, 0)
  } finally {
    removeTemp(root)
  }
})

/** A repository with M1 completed and clean-reviewed, ready to merge. */
async function reviewedMission(prefix) {
  const { root, repo } = seedRepo(prefix)
  const { tools } = makeHarness()
  await callTool(tools, 'tower_init', { repoRoot: repo })
  await callTool(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Cancellable merge', scope: ['src/**'], tasks: ['write file', 'commit'] }],
  })
  await callTool(tools, 'tower_mission', { repoRoot: repo, id: 'M1', status: 'active' })
  const tower = await HostTower.open(repo)
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await callTool(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'write file' })
  await callTool(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'commit' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-cancel-merge',
    role: 'worker',
    agentId: 'agent-cancel-merge',
    parentSessionId: 'session-cancel-merge',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-cancel-merge', report: 'done' })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'the cancellation fixture has no independent reviewer',
  })
  return { root, repo, tools }
}

for (const landed of [false, true]) {
  test(`#285: a cancelled tower_merge returns mergeLanded:${landed} and writes one cancelled row for phase git`, async () => {
    const ctx = await reviewedMission(`dsh-tower-cancel-merge-${landed}-`)
    const originalGit = AppTower.prototype.git
    try {
      const controller = new AbortController()
      let attempted = false
      AppTower.prototype.git = async function (cwd, args, options = {}) {
        if (args[0] === 'merge' && args[1] === '--no-ff') {
          attempted = true
          if (landed) {
            await originalGit.call(this, cwd, args, options)
            controller.abort(new Error('caller left just after the merge commit landed'))
            // N353.2: wait past the abort so a recorded elapsedMs of ~0 can only
            // mean the cancellation error was built without the call's start.
            await new Promise((resolve) => setTimeout(resolve, 30))
            const after = new Error('git merge was cancelled after the commit')
            after.name = 'GitError'
            after.cancelled = true
            throw after
          }
          controller.abort(new Error('caller left during the merge hook'))
          await new Promise((resolve) => setTimeout(resolve, 30))
          const error = new Error('git merge was cancelled')
          error.name = 'GitError'
          error.cancelled = true
          throw error
        }
        return originalGit.call(this, cwd, args, options)
      }
      const error = await within(
        () => callTool(ctx.tools, 'tower_merge', { repoRoot: ctx.repo, missionId: 'M1' }, { signal: controller.signal }).catch((caught) => caught),
        20000,
        'the cancelled merge',
      )
      assert.equal(attempted, true, 'the merge child phase ran before cancellation')
      assert.equal(error.code, 'cancelled', `the merge refusal is catalogued (saw ${error.code}: ${error.message})`)
      assert.equal(error.details?.tool, 'tower_merge')
      assert.equal(error.details?.phase, 'git')
      assert.equal(error.details?.mergeLanded, landed, 'the cancelled merge result still carries mergeLanded')
      assert.ok(error.details?.elapsedMs >= 20, `the cancellation error carries real elapsed time (saw ${error.details?.elapsedMs})`)
      if (landed) assert.match(String(error.message), /already created commit/)
      else assert.match(String(error.message), /no merge commit exists/)
      const cancelled = (await activityRows(ctx.repo)).filter((row) => row.type === 'cancelled')
      assert.equal(cancelled.length, 1, `exactly one cancelled row (saw ${JSON.stringify(cancelled)})`)
      assert.equal(cancelled[0].tool, 'tower_merge')
      assert.equal(cancelled[0].phase, 'git')
      assert.equal(cancelled[0].missionId, 'M1')
      assert.equal(typeof cancelled[0].elapsedMs, 'number')
      assert.ok(cancelled[0].elapsedMs >= 20, `the cancelled row carries real elapsed time (saw ${cancelled[0].elapsedMs})`)
      const state = JSON.parse(fs.readFileSync((await HostTower.open(ctx.repo)).paths.state, 'utf8'))
      assert.equal(state.missions[0].status, 'completed', 'the cancelled merge did not record the merge itself')
    } finally {
      AppTower.prototype.git = originalGit
      removeTemp(ctx.root)
    }
  })
}

test('#285: the cancelled row carries the error phase, argument mission id, and never a non-cancellation error', () => {
  const row = cancellationRow({
    tool: 'tower_merge',
    args: { id: 'M1' },
    error: { code: 'cancelled', details: { phase: 'git', elapsedMs: 42 } },
    now: 1000,
  })
  assert.deepEqual(row, { at: 1000, type: 'cancelled', tool: 'tower_merge', phase: 'git', elapsedMs: 42, missionId: 'M1' })
  const generic = cancellationRow({ tool: 'tower_wait', args: { mission_id: 'M2' }, error: { code: 'cancelled', details: { cancelled: true } }, startedAt: 900, now: 1000 })
  assert.equal(generic.phase, 'handler', 'a generic race without a phase fact falls back to handler')
  assert.equal(generic.elapsedMs, 100)
  assert.equal(generic.missionId, 'M2')
  assert.equal(cancellationRow({ tool: 'tower_spawn', args: { missionId: 'M1' }, error: { code: 'mission-not-found' } }), null)
  assert.equal(cancellationRow({ tool: 'tower_spawn', args: { missionId: 'M1' }, error: new Error('boom') }), null)
})

test('#285 F283-1: mission attribution is tool-aware and a finding id is never a mission id', async () => {
  const error = { code: 'cancelled', details: { phase: 'state-lock', elapsedMs: 12 } }
  // tower_finding.id names the finding (F12), not a mission: no guessed missionId.
  assert.equal(cancellationMissionId({ id: 'F12' }, 'tower_finding'), null)
  assert.equal(cancellationMissionId({ id: 'F12' }), null, 'without a tool name id is never guessed as a mission id')
  const findingOnly = cancellationRow({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed' }, error, now: 1000 })
  assert.deepEqual(findingOnly, { at: 1000, type: 'cancelled', tool: 'tower_finding', phase: 'state-lock', elapsedMs: 12 })
  assert.equal('missionId' in findingOnly, false, 'a finding-only cancellation carries no missionId')
  // Supplying an explicit mission (canonical or legacy alias) attributes the real one.
  assert.equal(
    cancellationRow({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed', missionId: 'M5' }, error, now: 1000 }).missionId,
    'M5',
  )
  assert.equal(
    cancellationRow({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed', mission_id: 'M6' }, error, now: 1000 }).missionId,
    'M6',
  )
  assert.equal(
    cancellationRow({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed', missionId: 'M5', mission_id: 'M6' }, error, now: 1000 }).missionId,
    'M5',
    'the canonical missionId wins over the legacy alias',
  )

  // The same extraction feeds recordCancelledCall, with and without an explicit mission.
  const recorded = []
  const open = async () => ({ appendActivity: async (row) => { recorded.push(row) } })
  await recordCancelledCall({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed' }, error, open, repoRoot: '/repo', now: 2000 })
  await recordCancelledCall({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed', missionId: 'M5' }, error, open, repoRoot: '/repo', now: 2000 })
  await recordCancelledCall({ tool: 'tower_finding', args: { id: 'F12', status: 'fixed', mission_id: 'M6' }, error, open, repoRoot: '/repo', now: 2000 })
  assert.equal(recorded.length, 3)
  assert.equal('missionId' in recorded[0], false)
  assert.equal(recorded[1].missionId, 'M5')
  assert.equal(recorded[2].missionId, 'M6')

  // Tools whose input maps id -> mission (or whose canonical mission field is id) keep attribution.
  assert.deepEqual(
    [...ID_IS_MISSION_ID_TOOLS].sort(),
    ['tower_complete', 'tower_inspect', 'tower_merge', 'tower_mission', 'tower_rebase', 'tower_review', 'tower_spawn', 'tower_test', 'tower_verify'],
  )
  for (const tool of ID_IS_MISSION_ID_TOOLS) {
    assert.equal(cancellationRow({ tool, args: { id: 'M3' }, error, now: 1000 }).missionId, 'M3', `${tool}: id is the mission id`)
    assert.deepEqual(cancellationMissionIdKeys(tool), ['missionId', 'mission_id', 'id'])
  }
  assert.equal(cancellationRow({ tool: 'tower_inspect', args: { view: 'status', id: 'M4' }, error, now: 1000 }).missionId, 'M4')
  assert.equal(cancellationRow({ tool: 'tower_inspect', args: { view: 'status', missionId: 'M4' }, error, now: 1000 }).missionId, 'M4')
  assert.equal(cancellationRow({ tool: 'tower_mission', args: { missionId: 'M7', status: 'active' }, error, now: 1000 }).missionId, 'M7')
  assert.equal(cancellationRow({ tool: 'tower_spawn', args: { id: 'M8', role: 'worker' }, error, now: 1000 }).missionId, 'M8')

  // Other tools' generic-looking ids/fields are not mission ids; only explicit mission spellings count.
  for (const shape of [
    { tool: 'tower_batch', args: { action: 'status', batchId: 'B1' } },
    { tool: 'tower_send', args: { to: 'worker-m1', subject: 'hi', body: 'there' } },
    { tool: 'tower_wait', args: { agent: 'worker-m1' } },
    { tool: 'tower_import', args: { action: 'map', oldId: 'M1', newMissionId: 'M2' } },
    { tool: 'tower_mode', args: { id: 'M1', active: true } },
    { tool: 'tower_finding', args: { id: 'M1', status: 'fixed' } },
    { tool: 'some_future_tool', args: { id: 'M1' } },
  ]) {
    const row = cancellationRow({ tool: shape.tool, args: shape.args, error, now: 1000 })
    assert.equal('missionId' in row, false, `${shape.tool}: ${JSON.stringify(shape.args)} names no mission`)
  }
  assert.equal(cancellationRow({ tool: 'tower_send', args: { to: 'worker-m1', missionId: 'M7' }, error, now: 1000 }).missionId, 'M7')
  assert.equal(cancellationRow({ tool: 'tower_send', args: { to: 'worker-m1', mission_id: 'M7' }, error, now: 1000 }).missionId, 'M7')
  assert.equal(cancellationRow({ tool: 'tower_wait', args: { mission_id: 'M2' }, error, now: 1000 }).missionId, 'M2')
})

test('#285 F283-1: a pre-aborted tower_finding update writes one cancelled row without a missionId and status never keys F12', async () => {
  const { root, repo } = seedRepo('dsh-tower-cancel-finding-entry-')
  try {
    await initPlan(repo)
    const before = await snapshot(repo)
    const controller = new AbortController()
    controller.abort(new Error('caller was already gone'))
    const { tools } = makeHarness()
    const error = await callTool(tools, 'tower_finding', { id: 'F12', status: 'fixed' }, {
      agent: { id: 'tower-agent', cwd: repo },
      signal: controller.signal,
    }).catch((caught) => caught)
    assert.equal(error.code, 'cancelled')
    assert.equal(error.details?.phase, 'entry')
    const rows = await activityRows(repo)
    const cancelled = rows.filter((row) => row.type === 'cancelled')
    assert.equal(cancelled.length, 1, `exactly one cancelled row (saw ${JSON.stringify(cancelled)})`)
    assert.equal(cancelled[0].tool, 'tower_finding')
    assert.equal(cancelled[0].phase, 'entry')
    assert.equal('missionId' in cancelled[0], false, 'the finding id F12 is not recorded as a mission id')
    const after = await snapshot(repo)
    assert.equal(after.stateRaw, before.stateRaw, 'entry cancellation writes no state')
    const status = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' })
    assert.deepEqual(status.missions.map((mission) => [mission.id, mission.cancellationsLastHour]), [['M1', 0]])
    assert.equal(JSON.stringify(status).includes('F12'), false, 'status has no F12 key or row')
  } finally {
    removeTemp(root)
  }
})

test('#285: cancellation counts only last-hour cancelled rows per mission', () => {
  const now = 2_000_000_000_000
  const entries = [
    { at: now - CANCELLATION_WINDOW_MS, type: 'cancelled', tool: 'tower_spawn', phase: 'queue', elapsedMs: 4, missionId: 'M1' },
    { at: now - CANCELLATION_WINDOW_MS - 1, type: 'cancelled', tool: 'tower_spawn', phase: 'queue', elapsedMs: 4, missionId: 'M1' },
    { at: now - 10, type: 'cancelled', tool: 'tower_spawn', phase: 'observe', elapsedMs: 8, missionId: 'M1' },
    { at: now, type: 'cancelled', tool: 'tower_merge', phase: 'git', elapsedMs: 9, missionId: 'M2' },
    { at: now - 20, type: 'cancelled', tool: 'tower_spawn', phase: 'entry', elapsedMs: 0 },
    { at: now + 1, type: 'cancelled', tool: 'tower_spawn', phase: 'queue', elapsedMs: 1, missionId: 'M2' },
    { at: now - 30, type: 'spawn', missionId: 'M1', text: 'pre-flight observe' },
    { at: now - 40, type: 'complete', missionId: 'M2' },
  ]
  assert.deepEqual(cancellationCountsLastHour(entries, now), { M1: 2, M2: 1 })
})

test('#285: the zero-cancellation status path adds no read; a nonzero path reads one bounded tail', async () => {
  const reads = []
  const tail = [
    { at: Date.now(), type: 'cancelled', tool: 'tower_spawn', phase: 'observe', elapsedMs: 3, missionId: 'M1' },
    { at: Date.now() - 5000, type: 'spawn', missionId: 'M1' },
  ]
  const tower = {
    paths: { activity: 'activity.jsonl' },
    deps: {
      store: {
        async readActivityTail(file, limit) {
          reads.push({ file, limit })
          return tail
        },
      },
    },
  }
  assert.deepEqual(await cancellationsLastHour(tower, [{ type: 'spawn' }, { type: 'complete' }]), {}, 'zero hint returns the empty map')
  assert.equal(reads.length, 0, 'the common zero path loads no activity file')
  const counts = await cancellationsLastHour(tower, [{ type: 'spawn' }, { type: 'cancelled', missionId: 'M1' }])
  assert.deepEqual(counts, { M1: 1 })
  assert.deepEqual(reads, [{ file: 'activity.jsonl', limit: CANCELLATION_TAIL_LIMIT }], 'one bounded tail read')
})

test('#285: tower_inspect status exposes cancellationsLastHour per mission and adds no read when zero', async () => {
  const { root, repo } = seedRepo('dsh-tower-cancel-status-')
  try {
    await initPlan(repo)
    const { tools } = makeHarness()
    const { Tower } = await import('../host/tower.js')
    const tower = await Tower.open(repo)
    // Plan a second mission so per-mission attribution is observable.
    await callTool(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Second mission', scope: ['lib/**'], tasks: ['work'] }] })

    const store = runtimeState.deps.store
    const reads = []
    runtimeState.deps.store = {
      ...store,
      readActivityTail(file, limit) {
        reads.push(limit)
        return store.readActivityTail(file, limit)
      },
    }
    try {
      reads.length = 0
      const zero = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' })
      assert.deepEqual(zero.missions.map((mission) => [mission.id, mission.cancellationsLastHour]), [['M1', 0], ['M2', 0]])
      assert.deepEqual(reads, [12], 'the zero case adds no read beyond the existing recent-activity tail')
      const zeroDetail = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1' })
      assert.equal(zeroDetail.missions[0].cancellationsLastHour, 0)
      assert.equal(zeroDetail.detail.mission.cancellationsLastHour, 0)
      assert.equal(reads.includes(CANCELLATION_TAIL_LIMIT), false, 'zero detail also adds no bounded cancellation read')

      const now = Date.now()
      await tower.appendActivity({ at: now - 10 * 60 * 1000, type: 'cancelled', tool: 'tower_spawn', phase: 'observe', elapsedMs: 5, missionId: 'M1' })
      await tower.appendActivity({ at: now - 2 * 60 * 60 * 1000, type: 'cancelled', tool: 'tower_spawn', phase: 'observe', elapsedMs: 5, missionId: 'M1' })
      await tower.appendActivity({ at: now - 20 * 60 * 1000, type: 'cancelled', tool: 'tower_merge', phase: 'git', elapsedMs: 7, missionId: 'M1' })
      await tower.appendActivity({ at: now - 5 * 60 * 1000, type: 'cancelled', tool: 'tower_spawn', phase: 'queue', elapsedMs: 3, missionId: 'M2' })
      await tower.appendActivity({ at: now - 6 * 60 * 1000, type: 'cancelled', tool: 'tower_spawn', phase: 'entry', elapsedMs: 0 })
      await tower.appendActivity({ at: now - 7 * 60 * 1000, type: 'spawn', missionId: 'M2', text: 'not a cancellation' })

      reads.length = 0
      const nonzero = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' })
      assert.deepEqual(nonzero.missions.map((mission) => [mission.id, mission.cancellationsLastHour]), [['M1', 2], ['M2', 1]])
      assert.equal(reads.filter((limit) => limit === CANCELLATION_TAIL_LIMIT).length, 1, 'one bounded cancellation read on the nonzero path')

      const detail = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1' })
      assert.equal(detail.missions[0].cancellationsLastHour, 2)
      assert.equal(detail.detail.mission.cancellationsLastHour, 2)

      const projected = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status', fields: ['id', 'cancellationsLastHour'] })
      assert.deepEqual(projected.missions.map((mission) => [mission.id, mission.cancellationsLastHour]), [['M1', 2], ['M2', 1]])
    } finally {
      runtimeState.deps.store = store
    }
  } finally {
    removeTemp(root)
  }
})
