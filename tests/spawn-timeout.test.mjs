import './helpers/ptc-stub.mjs'
// #237: a spawn is bounded, cancellable and visible while it runs.
//
// The defect: `tower_spawn` could hang forever *before* writing any state. A
// pre-flight read that never settled (a `listDescendants` on a host that never
// answered) held the call open indefinitely: no roster row, no worktree, no
// activity line, and a mission that stayed `planned` with no trace of why. The
// caller could not tell a stuck spawn from a slow one, and could not cancel it.
//
// These tests pin the properties the fix must have, and each one hangs (or
// fails) against the unbounded implementation:
//   1. the pre-flight is bounded — a read that never settles still fails within
//      the configured deadline, naming the phase it stalled in;
//   2. a queued spawn is bounded — waiting behind a stuck spawn refuses with the
//      queue facts instead of queueing forever;
//   3. the queue is visible — `tower_inspect` status reports depth and the
//      oldest wait while a spawn is running, without waiting for it;
//   4. a cancelled caller aborts the pre-flight instead of waiting it out.
//
// Assertions match substrings only: messages are `[tower:<code>] ` prefixed.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-spawn-timeout-home-'))
process.env.DSH_HOME = home
const { apply } = await import('./helpers/legacy-registry.mjs')
const { enqueueSpawn, spawnQueueView } = await import('../host/tool-runtime.js')

after(() => removeTemp(home))

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

/** A temp root containing `repo`, seeded with one commit (Tower needs a base). */
function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/**
 * A subagents service whose catalog read never settles. `hang: 'descendants'`
 * is the observed real-world wedge (#237): the `listDescendants` read for a
 * roster parent never answers, so `observeActivity` never returns. It honors the
 * signal the way a compliant host should, so the cancellation path is real.
 * @param {{ hang?: boolean, descendants?: any[] }} [options]
 */
function stuckSubagents(options = {}) {
  const descendants = options.descendants ?? []
  return {
    list: () => ['spawn'],
    async listDescendants(_parent, signal) {
      if (!options.hang) return descendants
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
      })
    },
    async startActivation() {
      return {
        childId: 'child-new',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    async sendMessage() {},
    interrupt() {},
  }
}

/**
 * A subagents service whose activation throws after the roster row is reserved
 * (#265). The child never exists, so the only evidence that an attempt happened
 * is the row it left behind — and today that row carries no cause.
 * @param {Error} error
 */
function crashingActivationSubagents(error) {
  const service = stuckSubagents()
  service.startActivation = async () => {
    throw error
  }
  return service
}

/** @param {string[]} ids */
function fakeAgentPresets(ids = ['tower-worker', 'tower-reviewer']) {
  return { list: async () => ids.map((id) => ({ id })) }
}

/** @param {{ subagents?: any, agentPresets?: any, hangPresets?: boolean }} [options] */
function makeHarness(options = {}) {
  // #237: a preset catalog that never answers and ignores its caller's signal.
  // This is the read that wedges a spawn *after* it owns the queue slot, which
  // is the only way a second spawn can be genuinely queued behind it: a wedged
  // pre-flight that had not taken the slot would let the second one run.
  const agentPresets = options.hangPresets
    ? { list: () => new Promise(() => {}) }
    : (options.agentPresets ?? fakeAgentPresets())
  const services = {
    subagents: options.subagents,
    agentPresets,
    goals: undefined,
  }
  const tools = new Map()
  /** @type {any} */
  const ctx = {
    effect(fn) {
      const dispose = fn()
      void dispose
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
  withRepoRootCwd(tools)
  return { ctx, tools, subagents: services.subagents }
}

/** @param {Map<string, any>} tools @param {string} name @param {any} args @param {any} [exec] */
function callTool(tools, name, args, exec = {}) {
  const definition = tools.get(name)
  assert.ok(definition, `tool ${name} is registered`)
  return definition.execute(args, { agent: { id: 'tower-agent' }, signal: undefined, ...exec })
}

/** @param {any} harness @param {any} args @param {any} [exec] */
function spawn(harness, args, exec) {
  return callTool(harness.tools, 'tower_spawn', args, exec)
}

/**
 * Run `factory` with a hard wall clock. A test that would wedge the suite is
 * itself a failure of the property under test, so this rejects instead of
 * relying on `node --test`'s own timeout.
 * @param {() => Promise<any>} factory @param {number} ms
 */
async function within(factory, ms) {
  let timer
  const bound = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms (the call is unbounded)`)), ms)
  })
  try {
    return await Promise.race([factory(), bound])
  } finally {
    clearTimeout(timer)
  }
}

/** @param {string} repo @param {any} value */
function writeRepoConfig(repo, value) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value, null, 2))
}

/**
 * Plan a one-mission repository with no roster row, so a spawn reaches the
 * queue and the later pre-checks instead of being refused on ownership.
 * @param {string} repo
 */
async function initPlan(repo) {
  const harness = makeHarness()
  await callTool(harness.tools, 'tower_init', { repoRoot: repo })
  await callTool(harness.tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Mission one', scope: ['README.md'], tasks: ['do the thing'] }],
  })
}

/**
 * Plan a one-mission repository, then record one live roster row so a catalog
 * read is on the spawn pre-flight path exactly as in the reported wedge.
 * @param {string} repo
 */
async function initPlanAndSeedLiveRow(repo) {
  const { Tower } = await import('../host/tower.js')
  const harness = makeHarness()
  await callTool(harness.tools, 'tower_init', { repoRoot: repo })
  await callTool(harness.tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Mission one', scope: ['README.md'], tasks: ['do the thing'] }],
  })
  const tower = await Tower.open(repo)
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-live',
    role: 'worker',
    agentId: 'child-live',
    parentSessionId: 'tower-agent',
  })
  return { tower }
}

test('#237: a pre-flight that never settles fails within the deadline instead of hanging', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-timeout-')
  try {
    const { tower } = await initPlanAndSeedLiveRow(repo)
    // The default bound is 30 s; the test configures a short one so the suite
    // stays fast while still proving the value is read from the repository.
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 1000 } })
    const stuck = makeHarness({ subagents: stuckSubagents({ hang: true }) })
    const before = await tower.load()
    const startedAt = Date.now()
    const error = await within(
      () => spawn(stuck, { repoRoot: repo, missionId: 'M1', role: 'worker' }).catch((caught) => caught),
      15000,
    )
    const elapsedMs = Date.now() - startedAt
    assert.ok(error instanceof Error, 'the stuck pre-flight rejects instead of hanging')
    assert.match(String(error.message), /spawn-unavailable/)
    assert.match(String(error.message), /spawn\.preflightTimeoutMs/)
    assert.ok(elapsedMs < 15000, `the pre-flight returned in ${elapsedMs}ms`)
    // The failure names the phase that stalled, so a caller can tell "the host
    // never answered" from "the queue never freed".
    assert.equal(error.details?.phase, 'observe')
    assert.ok(Number.isFinite(error.details?.elapsedMs), 'the failure carries how long it burned')
    // #239: the observe-phase deadline must not borrow the service-unavailable
    // remedy ("enable the subagents service") — the service answered; its read
    // is the expensive part. It names the slow read and what the caller can do.
    assert.match(String(error.message), /phase observe/)
    assert.match(String(error.message), /subagents\.listDescendants/)
    assert.match(String(error.message), /retry the spawn/)
    assert.match(String(error.message), /raise spawn\.preflightTimeoutMs/)
    assert.doesNotMatch(String(error.message), /enable the DSH subagents service/)
    // Nothing was written: no reservation, no second roster row, same status.
    // (The seeded live row already moved M1 to `active`; what the bound must not
    // do is move it further, or leave a reservation behind.)
    const after = await tower.load()
    assert.deepEqual(after.roster.map((row) => row.name), before.roster.map((row) => row.name), 'the stuck pre-flight writes no roster row')
    assert.equal(after.missions[0].status, before.missions[0].status, 'the stuck pre-flight does not change the mission status')
    assert.equal(after.roster[0].reservedAt ?? null, null, 'the stuck pre-flight leaves no reservation behind')
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #239: the pre-flight decides about exactly one mission, so it must not read
// the catalog of an unrelated parent — and a takeover must reuse the one
// observation the spawn already made instead of reading the same parent twice.
// ---------------------------------------------------------------------------

/** A catalog wrapper that records every parent the pre-flight reads. */
function countingSubagents(options = {}) {
  const inner = stuckSubagents(options)
  /** @type {string[]} */
  const reads = []
  return {
    ...inner,
    reads,
    async listDescendants(parent, signal) {
      reads.push(parent)
      return inner.listDescendants(parent, signal)
    },
  }
}

/** Write the state document directly, the way a crashed writer would. */
function editState(tower, mutate) {
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
}

test('#239: a fresh spawn reads no catalog when no row of its mission can be live', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-catalog-scope-')
  try {
    const harness = makeHarness()
    await callTool(harness.tools, 'tower_init', { repoRoot: repo })
    await callTool(harness.tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Mission one', scope: ['README.md'], tasks: ['do the thing'] },
        { title: 'Bystander', scope: ['README.md'], tasks: ['do the other thing'] },
      ],
    })
    const { Tower } = await import('../host/tower.js')
    const tower = await Tower.open(repo)
    editState(tower, (state) => {
      if (!Array.isArray(state.roster)) state.roster = []
      state.roster.push({
        name: 'worker-old',
        role: 'worker',
        agentId: 'child-old',
        missionId: 'M2',
        parentSessionId: 'tower-parent',
        state: 'retired',
        spawnedAt: Date.now() - 60_000,
        updatedAt: Date.now() - 60_000,
      })
    })

    const subagents = countingSubagents()
    const report = await spawn(makeHarness({ subagents }), { repoRoot: repo, missionId: 'M1', role: 'worker' })
    assert.equal(report.name, 'worker-m1')
    assert.deepEqual(subagents.reads, [], 'no catalog parent is read for a mission with no live row')
  } finally {
    removeTemp(root)
  }
})

test('#239: a takeover reuses the spawn observation instead of reading twice', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-takeover-observation-')
  try {
    const { tower } = await initPlanAndSeedLiveRow(repo)
    // #446: legacy unowned rows on plan nodes require explicit resolution; the
    // historical takeover-observation regression uses a non-plan legacy row.
    await tower.withStateLock(async (_paths, held) => {
      const draft = await tower.load()
      delete draft.plan
      delete draft.scheduler
      draft.revision += 1
      draft.updatedAt = Date.now()
      await tower.writeState(draft, held)
    })
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 5000 } })
    const subagents = countingSubagents({ descendants: [{ id: 'child-live', activity: 'stopped' }] })
    const successor = await spawn(makeHarness({ subagents }), {
      repoRoot: repo,
      missionId: 'M1',
      role: 'worker',
      op: 'takeover',
    })
    assert.notEqual(successor.name, 'worker-live')
    assert.deepEqual(subagents.reads, ['tower-agent'], 'the takeover reuses the one observation the spawn made')
  } finally {
    removeTemp(root)
  }
})

test('#237: the spawn queue refuses a wait past the deadline with the queue facts', async () => {
  // Unit-level: the guard is the queue itself, so it is proven without racing
  // the outer pre-flight deadline (both read the same configured bound).
  const key = 'dsh-tower-spawn-queue-unit'
  let release
  const blocker = enqueueSpawn(key, () => new Promise((resolve) => {
    release = resolve
  }), { timeoutMs: 60000 })
  const startedAt = Date.now()
  const error = await enqueueSpawn(key, async () => 'never runs', { timeoutMs: 50 }).catch((caught) => caught)
  const waitedMs = Date.now() - startedAt
  assert.ok(error instanceof Error, 'a spawn that outwaited its bound rejects')
  assert.match(String(error.message), /spawn-unavailable/)
  assert.match(String(error.message), /stayed queued/)
  assert.equal(error.details?.phase, 'queue')
  // Windows timer granularity can fire a 50 ms timer a millisecond or two early,
  // so the reported wait is compared against the bound with a small tolerance.
  const reportedWait = error.details?.waitedMs
  assert.equal(typeof reportedWait, 'number', 'the failure reports a numeric wait')
  assert.ok(reportedWait >= 40, `the failure reports the wait (saw ${reportedWait})`)
  assert.equal(error.details?.depth, 2, 'the failure reports the depth it found')
  assert.ok(waitedMs < 5000, 'the refusal is the deadline, not the blocker')
  // The read-only snapshot reports the same facts while the slot is held.
  const busy = spawnQueueView(key)
  assert.equal(busy.depth, 1)
  assert.equal(busy.oldestWaitMs, 0, 'a running spawn is not a wait')
  release('done')
  await blocker.catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(spawnQueueView(key), { depth: 0, oldestWaitMs: 0 }, 'the queue drains')
})

test('#237: a spawn queued behind a stuck spawn refuses instead of waiting forever', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-queue-')
  try {
    // No roster row: an earlier generation of this test seeded a live worker,
    // which made the second spawn fail in `ownership` before it ever reached the
    // queue — the queue phase was unreachable and the test proved nothing.
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 1000 } })
    // The first spawn wedges *inside* the queue slot: the preset catalog never
    // answers and ignores the caller's signal, so the slot is still held when
    // the second spawn arrives. (The roster reads are healthy on purpose — the
    // queue must be reachable for a reason that is not the roster.)
    const first = spawn(makeHarness({ subagents: stuckSubagents(), hangPresets: true }), {
      repoRoot: repo,
      missionId: 'M1',
      role: 'worker',
    })
    // Wait until the first spawn genuinely owns the slot, so the queueing of the
    // second is a fact and not a race with the first one's own start.
    const holdDeadline = Date.now() + 2000
    while (spawnQueueView(repo).depth < 1 && Date.now() < holdDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(spawnQueueView(repo).depth >= 1, 'the first spawn holds the queue slot')
    const second = spawn(makeHarness({ subagents: stuckSubagents() }), { repoRoot: repo, missionId: 'M1', role: 'worker' })
    const [firstError, secondError] = await within(
      () => Promise.all([first.catch((caught) => caught), second.catch((caught) => caught)]),
      15000,
    )
    // The holder's own deadline expires in the phase that actually stalled.
    assert.ok(firstError instanceof Error, 'the wedged spawn fails instead of hanging')
    assert.match(String(firstError.message), /spawn-unavailable/)
    assert.equal(firstError.details?.phase, 'services')
    // The waiter is refused by the queue, naming the queue and what it cost.
    assert.ok(secondError instanceof Error, 'the queued spawn fails instead of hanging')
    assert.match(String(secondError.message), /spawn-unavailable/)
    assert.equal(secondError.details?.phase, 'queue')
    assert.ok(Number.isFinite(secondError.details?.waitedMs), `the refusal reports a finite wait (saw ${secondError.details?.waitedMs})`)
    assert.ok(secondError.details?.waitedMs > 0, 'the reported wait is a real elapsed time')
    assert.ok(secondError.details?.depth >= 2, `the refusal reports the depth it saw (saw ${secondError.details?.depth})`)
  } finally {
    removeTemp(root)
  }
})

test('#237: tower_inspect status reports the spawn queue while a spawn runs', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-queue-view-')
  try {
    await initPlanAndSeedLiveRow(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 3000 } })
    // Idle repository: the queue is empty and the snapshot is a fact.
    const idle = await callTool(makeHarness().tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assert.equal(idle.spawn.depth, 0)
    assert.equal(idle.spawn.oldestWaitMs, 0)
    // A spawn is in flight: the dashboard reports the queue without waiting.
    const pending = spawn(makeHarness({ subagents: stuckSubagents({ hang: true }) }), {
      repoRoot: repo,
      missionId: 'M1',
      role: 'worker',
    })
    // Attach a settlement handler now so a failed assertion below cannot turn
    // the later deadline rejection into an unhandledRejection.
    const pendingSettled = pending.then(
      () => undefined,
      () => undefined,
    )
    // The pre-flight reaches the queue after a few async reads; poll for the
    // snapshot instead of assuming a fixed 50 ms is enough under full-suite load.
    const queued = async () => {
      const deadline = Date.now() + 2500
      while (Date.now() < deadline) {
        const view = await callTool(makeHarness().tools, 'tower_inspect', { view: 'status', repoRoot: repo })
        if (view.spawn.depth >= 1) return view
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      return null
    }
    const busy = await within(queued, 5000)
    assert.ok(busy, 'depth reports the spawn holding the slot')
    assert.ok(busy.spawn.depth >= 1, `depth reports the spawn holding the slot (saw ${busy.spawn.depth})`)
    await pendingSettled
    // The queue drains: a settled spawn leaves no phantom waiter behind.
    const settled = await callTool(makeHarness().tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assert.equal(settled.spawn.depth, 0, 'a settled spawn leaves the queue empty')
  } finally {
    removeTemp(root)
  }
})

test('#237: a cancelled caller aborts the pre-flight instead of running it to completion', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-cancel-')
  try {
    await initPlanAndSeedLiveRow(repo)
    // A long deadline: only the caller's cancellation can explain a fast return.
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const controller = new AbortController()
    const pending = spawn(
      makeHarness({ subagents: stuckSubagents({ hang: true }) }),
      { repoRoot: repo, missionId: 'M1', role: 'worker' },
      { signal: controller.signal },
    )
    // Give the pre-flight a moment to reach the stuck read.
    await new Promise((resolve) => setTimeout(resolve, 100))
    const startedAt = Date.now()
    controller.abort(new Error('caller went away'))
    const error = await within(() => pending.catch((caught) => caught), 5000)
    assert.ok(error instanceof Error, 'the cancelled pre-flight rejects')
    assert.match(String(error.message), /cancelled/)
    assert.ok(Date.now() - startedAt < 5000, 'cancellation does not wait for the deadline')
  } finally {
    removeTemp(root)
  }
})

// #305: the queue's abort listener is armed for the whole wait and stays armed
// after the turn starts, so a cancellation that lands as the wait ends can reach
// the caller as `cancelled` while the closure it released keeps working. Two
// things must hold: the abandoned pre-flight stops before its next write (the
// #237 gates), and the queue keeps counting the slot until that attempt settles,
// so a retry queues behind it instead of provisioning a second worktree.
test('#305: a spawn cancelled as its queue wait ends stops before its next write', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-cancel-queue-')
  try {
    await initPlanAndSeedLiveRow(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const { Tower } = await import('../host/tower.js')
    const key = (await Tower.open(repo)).root
    // Hold the queue with a bare turn: it exists only so the real spawn's wait
    // is a fact, and it can be released without a pre-flight of its own.
    /** @type {(() => void) | null} */
    let releaseHolder = null
    const holder = enqueueSpawn(key, () => new Promise((resolve) => { releaseHolder = resolve }), { timeoutMs: 60000 })
    holder.catch(() => {})
    const holdDeadline = Date.now() + 2000
    while (releaseHolder === null && Date.now() < holdDeadline) await new Promise((resolve) => setTimeout(resolve, 5))
    assert.ok(releaseHolder !== null, 'the holder owns the queue slot')

    // The catalog read ignores its caller's signal on purpose: the issue is a
    // pre-flight that keeps reading after the caller was told it stopped.
    /** @type {() => void} */
    let observeEntered = () => {}
    const entered = new Promise((resolve) => { observeEntered = resolve })
    /** @type {() => void} */
    let openObserve = () => {}
    const held = new Promise((resolve) => { openObserve = resolve })
    let activationCalls = 0
    const subagents = {
      list: () => ['spawn'],
      async listDescendants() {
        observeEntered()
        await held
        return []
      },
      async startActivation() {
        activationCalls += 1
        return { childId: 'child-late', result: Promise.resolve({ stopReason: 'completed', output: [], diagnostic: null }) }
      },
      async sendMessage() {},
      interrupt() {},
    }
    // The first state write of the pre-flight: a spy proves the gate stops the
    // abandoned attempt before this phase, not merely before provisioning.
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const originalReconcile = InjectedTower.prototype.reconcileObservedInactive
    let reconcileCalls = 0
    InjectedTower.prototype.reconcileObservedInactive = async function spiedReconcile(activity) {
      reconcileCalls += 1
      return originalReconcile.call(this, activity)
    }
    try {
      const controller = new AbortController()
      const pending = spawn(
        makeHarness({ subagents }),
        { repoRoot: repo, missionId: 'M1', role: 'worker' },
        { signal: controller.signal },
      )
      const queuedDeadline = Date.now() + 20000
      while (spawnQueueView(key).depth < 2 && Date.now() < queuedDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.ok(spawnQueueView(key).depth >= 2, 'the spawn waits behind the holder')

      // The queue wait ends and the closure starts; the cancellation then lands
      // in the window where the queue still owns the abort listener although the
      // pre-flight is already running.
      releaseHolder('done')
      await within(() => entered, 20000)
      controller.abort(new Error('the caller gave up as its queue wait ended'))

      const error = await within(() => pending.catch((caught) => caught), 20000)
      assert.ok(error instanceof Error, 'the cancelled spawn rejects')
      assert.equal(error.code, 'cancelled', `the refusal is the catalogued cancelled code (saw ${error.code})`)
      assert.equal(error.details?.cancelled, true)

      // Let the read answer: nothing after the cancel may write.
      openObserve()
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(reconcileCalls, 0, 'the abandoned pre-flight stops before its next state write')
      assert.equal(activationCalls, 0, 'no child is activated after the cancel')
      const after = await (await Tower.open(repo)).load()
      const mission = after.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.worktree ?? null, null, 'no worktree is provisioned after the cancel')

      // The abandoned attempt stops at its next gate, so the slot frees itself.
      const drainDeadline = Date.now() + 5000
      while (spawnQueueView(key).depth > 0 && Date.now() < drainDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      assert.equal(spawnQueueView(key).depth, 0, 'the abandoned attempt releases the slot when it settles')
    } finally {
      InjectedTower.prototype.reconcileObservedInactive = originalReconcile
    }
  } finally {
    removeTemp(root)
  }
})

test('#305: a cancelled queue turn keeps its slot until the abandoned turn settles', async () => {
  // The queue-level half of #305, without a tool pre-flight: a cancellation
  // that lands after the turn started must not hand the slot to a retry while
  // the abandoned operation still runs. The old code decremented in
  // `abandonQueueWait()` and again in the finalizer, so depth read 0 (and a
  // retry overlapped) before the operation settled.
  // Deterministic per-test key: the test-input guard rejects Math.random()
  // here, and a single test needs uniqueness only against its neighbours.
  const key = 'seam-305-cancelled-queue-slot'
  /** @type {() => void} */
  let releaseHolder = () => {}
  const holder = enqueueSpawn(key, () => new Promise((resolve) => { releaseHolder = resolve }), { timeoutMs: 60000 })
  holder.catch(() => {})
  // Let the holder's turn start, then queue the turn under test behind it.
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(spawnQueueView(key).depth, 1, 'the holder owns the slot')

  const controller = new AbortController()
  /** @type {() => void} */
  let openTurn = () => {}
  /** @type {() => void} */
  let settleTurn = () => {}
  const turnOpen = new Promise((resolve) => { openTurn = resolve })
  const turnHeld = new Promise((resolve) => { settleTurn = resolve })
  const turn = enqueueSpawn(
    key,
    async () => {
      openTurn()
      await turnHeld
      return 'done'
    },
    { timeoutMs: 60000, signal: controller.signal },
  )
  const pending = turn.catch((caught) => caught)
  assert.equal(spawnQueueView(key).depth, 2, 'the turn under test waits behind the holder')

  releaseHolder('released')
  await turnOpen
  assert.equal(spawnQueueView(key).depth, 1, 'the started turn holds the only slot')

  controller.abort(new Error('the caller gave up as its turn started'))
  const error = await within(() => pending, 5000)
  assert.equal(error.code, 'cancelled')
  assert.equal(error.details?.phase, 'queue')
  assert.equal(spawnQueueView(key).depth, 1, 'the abandoned turn still holds its slot while it runs')

  settleTurn()
  const drainDeadline = Date.now() + 5000
  while (spawnQueueView(key).depth > 0 && Date.now() < drainDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(spawnQueueView(key).depth, 0, 'the slot is released once the abandoned turn settles')
})

test('#237: a duck-typed exec signal without addEventListener still runs, and still cancels', async () => {
  // The host and the mock suite drive the tool with `{ aborted }` rather than a
  // real AbortSignal. Reading the listener API unconditionally turned that shape
  // into `tool-internal: signal.addEventListener is not a function` — a fresh
  // regression that was worse than the hang being fixed.
  const { withSpawnDeadline } = await import('../app/spawn-support.js')
  /** @type {{ aborted: boolean }} */
  const stub = { aborted: false }
  /** @type {string[]} */
  const phases = []
  const value = await withSpawnDeadline({
    timeoutMs: 5000,
    signal: /** @type {any} */ (stub),
    phase: 'pending',
    onPhase: (phase) => phases.push(phase),
    run: async ({ signal, reach }) => {
      reach('open')
      // The pre-flight runs to completion: no listener API, no throw.
      assert.equal(signal.aborted, false)
      return 'ran'
    },
  })
  assert.equal(value, 'ran', 'a stub signal does not stop the pre-flight running')
  assert.deepEqual(phases, ['open'])

  // A stub that reports itself aborted is honoured before any read runs.
  /** @type {string[]} */
  const ran = []
  const error = await withSpawnDeadline({
    timeoutMs: 5000,
    signal: /** @type {any} */ ({ aborted: true, reason: new Error('gone') }),
    phase: 'pending',
    run: async () => {
      ran.push('ran')
      return 'unreachable'
    },
  }).catch((caught) => caught)
  assert.deepEqual(ran, [], 'an already-cancelled caller starts nothing')
  assert.match(String(error.message), /cancelled/)
  assert.equal(error.details?.phase, 'pending')
})

// #305/F154 item 3: the lock waits read the call signal, but the window between
// the last wait-loop check and the held callback was uncovered, so a cancel
// landing there ran the critical section for a caller already told `cancelled`.
// A real AbortSignal cannot be scheduled into that window deterministically; the
// stub signal reports "not aborted" for the acquire read and "aborted" from the
// next read on, which is exactly a cancel that arrives after the lock is granted.
test('#305: a cancellation after a lock is acquired runs no critical section', async () => {
  const { withLock, withGitLock } = await import('../adapters/store.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-lock-seam-'))
  try {
    const paths = {
      dir,
      state: path.join(dir, 'state.json'),
      lock: path.join(dir, 'state.lock'),
      gitLock: path.join(dir, 'git.lock'),
      activity: path.join(dir, 'activity.jsonl'),
    }
    /** @returns {{ aborted: boolean, reason: Error }} */
    const seamSignal = () => {
      let reads = 0
      return {
        get aborted() {
          reads += 1
          return reads > 1
        },
        reason: new Error('the caller went away after the lock was granted'),
      }
    }

    let ran = false
    const stateError = await withLock(paths, async () => { ran = true }, { signal: seamSignal(), tool: 'tower_teardown', phase: 'state-lock' })
      .catch((caught) => caught)
    assert.ok(stateError instanceof Error, 'the cancelled lock holder rejects')
    assert.equal(stateError.code, 'cancelled', `the refusal is the catalogued cancelled code (saw ${stateError.code})`)
    assert.equal(stateError.details?.cancelled, true)
    assert.equal(stateError.details?.phase, 'state-lock')
    assert.match(String(stateError.message), /without running the critical section/)
    assert.equal(ran, false, 'the critical section never runs after the cancel')
    assert.equal(fs.existsSync(paths.lock), false, 'the acquired state lock was released')

    let gitRan = false
    const gitError = await withGitLock(paths, async () => { gitRan = true }, { signal: seamSignal(), tool: 'tower_merge', phase: 'merge' })
      .catch((caught) => caught)
    assert.equal(gitError?.code, 'cancelled', `the git mutex seam reports cancelled (saw ${gitError?.code})`)
    assert.match(String(gitError.message), /without running the critical section/)
    assert.equal(gitRan, false, 'the git critical section never runs after the cancel')
    assert.equal(fs.existsSync(paths.gitLock), false, 'the acquired git lock was released')
  } finally {
    removeTemp(dir)
  }
})

/**
 * A subagents service whose activation request never answers until its signal
 * aborts. `assertLive` cannot help here — the deadline has to reach *through*
 * the in-flight request — so this is the shape that proves a refusal rolls the
 * reservation back rather than leaving a row no worker owns.
 * @param {{ childId?: string }} [options]
 */
function activationHangSubagents(options = {}) {
  const childId = options.childId ?? 'child-late'
  return {
    list: () => ['spawn'],
    async listDescendants() {
      return []
    },
    async startActivation(spec) {
      // The test needs to know the request is genuinely in flight before it
      // refuses the spawn, so the assertion cannot race the pre-flight.
      options.onEnter?.()
      return await new Promise((_resolve, reject) => {
        const signal = spec?.signal
        // A host that ignores the signal must not hang the suite: the test's own
        // `within` bound is the backstop, but honoring the abort is the contract.
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('activated too late')), { once: true })
      })
    },
    async sendMessage() {},
    interrupt() {},
  }
}

/**
 * A latch the tests use to refuse a spawn at a named phase instead of hoping a
 * timer lands there. Timing-based refusal tests are load-sensitive: on a slow
 * runner the budget is already spent before the phase they mean to exercise, so
 * the deadline fires earlier and the assertion names the wrong phase (the
 * `test (24.9, windows)` leg caught exactly that). Every phase here is entered
 * through the same `assertLive`/abort machinery, so driving the refusal from
 * the test proves the rollback without guessing how long provisioning takes.
 * @returns {{ entered: Promise<void>, seen: () => void, hold: Promise<void>, open: () => void }}
 */
function phaseLatch() {
  /** @type {() => void} */
  let seen = () => {}
  /** @type {() => void} */
  let open = () => {}
  const entered = new Promise((resolve) => {
    seen = () => resolve(undefined)
  })
  const hold = new Promise((resolve) => {
    open = () => resolve(undefined)
  })
  return { entered, seen, hold, open }
}

test('#451 F370-8 R494: an activation refusal after Host intent keeps the created worktree and releases only the reservation', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-activate-refusal-')
  try {
    await initPlan(repo)
    // A long bound on purpose: the refusal is driven by the caller, so no timer
    // decides which phase this test exercises. Provisioning (a real
    // `git worktree add`) can take as long as the runner needs.
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const latch = phaseLatch()
    const { Tower } = await import('../host/tower.js')
    const harness = makeHarness({ subagents: activationHangSubagents({ onEnter: () => latch.seen() }) })
    const controller = new AbortController()
    const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal })
    // Refuse only once the activation request is genuinely in flight: that is the
    // window that used to leave a `reserved` row plus a recorded worktree.
    await within(() => latch.entered, 20000)
    controller.abort(new Error('the caller gave up during activation'))
    const error = await within(() => pending.catch((caught) => caught), 20000)
    assert.ok(error instanceof Error, 'the refused spawn rejects instead of hanging')
    assert.match(String(error.message), /cancelled/)
    // #245: the same refusal is the catalogued `cancelled` code, and it names
    // the tool and the phase instead of borrowing `spawn-unavailable`.
    assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
    assert.equal(error.details?.tool, 'tower_spawn', 'the refusal names the tool')
    assert.equal(error.details?.cancelled, true, 'details marks the cancellation')
    // The failure names the step the call was in when it was refused...
    assert.equal(error.details?.phase, 'activate', `the refusal names the activation (saw ${error.details?.phase})`)
    // ...and the rollback is a reported fact, not a promise in the prose (#237 R2 P1).
    assert.ok(error.details?.rollback, 'the refusal carries what the pre-flight released')
    assert.equal(error.details.rollback.reservation, 'released', 'the reservation this call wrote is gone')
    assert.match(error.details.rollback.worktree, /^kept at .*Host activation was requested and the child may exist$/)
    assert.match(String(error.nextAction), /preserved attempt .*tower_inspect.*view: "status"/, 'the refusal points at the preserved attempt')
    assert.doesNotMatch(String(error.message), /tower_inspect \(view: roster\)/, 'advice must not name a roster row rollback removed')

    const tower = await Tower.open(repo)
    const after = await tower.load()
    assert.deepEqual(
      after.roster.filter((row) => row.name === 'worker-m1'),
      [],
      'no roster row survives a spawn that never activated',
    )
    const mission = after.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'planned', 'the mission keeps its planned status')
    const created = mission.worktree?.path
    assert.equal(typeof created, 'string', 'the mission keeps the created worktree record')
    assert.equal(fs.existsSync(created), true, 'the workspace is kept while the child may exist')
    // The checkout is still registered with git and the attempt is preserved
    // open with its intent marker, never ended as cancelled or timed out.
    const listed = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
    assert.match(listed, /worktrees/, 'the created checkout remains registered with git')
    const open = after.attempts.find((row) => row.activationRequestedAt != null)
    assert.ok(open, 'the activation intent marker is durable')
    assert.equal(open.state, 'started')
    assert.equal(open.endedAt ?? null, null)
    assert.equal(open.agentId ?? null, null)
    assert.match(String(open.message), /child may exist/i)
    const planAttempt = after.plan.attemptLog.find((entry) => entry.attemptId === open.planAttemptId)
    assert.ok(planAttempt, 'the marked attempt is linked to its plan attempt')
    assert.equal(planAttempt.state, 'active', 'plan ownership stays active and unknown')
  } finally {
    removeTemp(root)
  }
})

test('#237 R2 P1: a refusal while the reservation is being written releases the row it wrote', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-reserve-refusal-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    // The tool opens its own tower through `host/tool-runtime.js`, which imports
    // the base class from `app/tower.js` directly — patching the host subclass
    // would never reach it. Patching the base prototype is the only seam that
    // lets the real reservation land and still stall inside the phase, which is
    // the shape of a slow state lock or filesystem.
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const { Tower } = await import('../host/tower.js')
    const original = InjectedTower.prototype.reserveRoster
    const latch = phaseLatch()
    InjectedTower.prototype.reserveRoster = async function gatedReservation(input) {
      const reserved = await original.call(this, input)
      // The row is real and on disk; hold the phase until the test has refused
      // the spawn, so the refusal provably lands inside `reserve`.
      latch.seen()
      await latch.hold
      return reserved
    }
    try {
      const harness = makeHarness({ subagents: stuckSubagents() })
      const controller = new AbortController()
      const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal })
      await within(() => latch.entered, 20000)
      controller.abort(new Error('the caller gave up while the reservation was written'))
      latch.open()
      const error = await within(() => pending.catch((caught) => caught), 20000)
      assert.ok(error instanceof Error, 'the refused spawn rejects instead of hanging')
      assert.match(String(error.message), /cancelled/)
      assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
      // The phase named is where the refusal happened, even though the run
      // advanced one step further before it could be stopped: that is the stall.
      assert.equal(error.details?.phase, 'reserve', `the refusal names the reservation (saw ${error.details?.phase})`)
      assert.ok(error.details?.rollback, 'the refusal carries what the pre-flight released')
      assert.equal(error.details.rollback.reservation, 'released', 'the reservation the phase wrote is released')
      assert.equal(error.details.rollback.worktree, 'removed', 'a refusal before Host activation intent still removes the newly created worktree')

      const { Tower } = await import('../host/tower.js')
      const tower = await Tower.open(repo)
      const after = await tower.load()
      assert.deepEqual(
        after.roster.filter((row) => row.name === 'worker-m1'),
        [],
        'no roster row survives the refused reservation',
      )
      const mission = after.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'planned', 'the mission keeps its planned status')
      assert.equal(mission.worktree ?? null, null, 'the mission records no worktree')
    } finally {
      InjectedTower.prototype.reserveRoster = original
    }
  } finally {
    removeTemp(root)
  }
})

test('#245 F134: a refusal after activation says the worker WAS started and names it', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-record-refusal-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    // The child is already started by the time `record` runs. Latching the real
    // `recordSpawn` keeps the call in that phase while the test refuses it, so
    // the window M205/F134 is about is a fact rather than a timer guess.
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const { Tower } = await import('../host/tower.js')
    const original = InjectedTower.prototype.recordSpawn
    const latch = phaseLatch()
    InjectedTower.prototype.recordSpawn = async function gatedRecord(input) {
      const entry = await original.call(this, input)
      latch.seen()
      await latch.hold
      return entry
    }
    try {
      const harness = makeHarness({ subagents: stuckSubagents() })
      const controller = new AbortController()
      const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal })
      await within(() => latch.entered, 20000)
      controller.abort(new Error('the caller gave up while the spawn was recorded'))
      latch.open()
      const error = await within(() => pending.catch((caught) => caught), 20000)
      assert.ok(error instanceof Error, 'the refused spawn rejects instead of hanging')
      // F134: the started child is reported as a fact, not denied.
      assert.match(String(error.message), /WAS started/, 'the message says the worker was started')
      assert.match(String(error.message), /worker-m1 \(child-new\)/, 'the message names the roster entry and agentId')
      assert.match(String(error.message), /do not retry the same name/, 'the message refuses a duplicate retry')
      assert.doesNotMatch(String(error.message), /no worker was started/, 'the pre-activation sentence is gone')
      assert.equal(error.details?.started, true, 'details records that activation already happened')
      assert.deepEqual(error.details?.agent, { name: 'worker-m1', agentId: 'child-new' }, 'details names the started worker')
      assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
      assert.equal(error.details?.phase, 'record', `the refusal names the record phase (saw ${error.details?.phase})`)

      // The roster row the message points at exists and carries the same child.
      const tower = await Tower.open(repo)
      const deadline = Date.now() + 5000
      /** @type {any} */
      let row = null
      while (!row && Date.now() < deadline) {
        const state = await tower.load()
        row = state.roster.find((entry) => entry.name === 'worker-m1') ?? null
        if (!row) await new Promise((resolve) => setTimeout(resolve, 25))
      }
      assert.ok(row, 'the roster names the worker that was started')
      assert.equal(row.agentId, 'child-new', 'the roster row carries the agent id the message names')
    } finally {
      InjectedTower.prototype.recordSpawn = original
    }
  } finally {
    removeTemp(root)
  }
})

/**
 * A completed mission with a real branch checkout. Only a completed mission can

 * be reviewed, so the fixture has to walk the same public path a worker does:
 * plan, provision, work, record, complete.
 * @param {string} repo
 */
async function completedMission(repo) {
  const { Tower } = await import('../host/tower.js')
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Mission one', scope: ['README.md'], tasks: ['do the thing'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.writeFileSync(path.join(wt, 'README.md'), 'done\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 done'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'do the thing' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId: 'agent-worker',
    parentSessionId: 'tower-agent',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'done' })
  return { tower, wt, branch: provisioned.worktree.branch }
}

/** Every checkout `git worktree list` registers, resolved for comparison. */
function registeredWorktrees(repo) {
  return execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice('worktree '.length).trim()))
}

/**
 * Every detached survey sandbox the checkout root holds. A `survey.sandbox:
 * 'detached'` survey provisions a real `git worktree add --detach` checkout
 * named `<missionId>-sandbox`, so this is the disk side of the rollback fact.
 * @param {string} repo
 * @returns {string[]}
 */
function sandboxCheckouts(repo, missionId = 'M1') {
  const root = path.join(path.dirname(repo), '.dsh-tower-worktrees')
  if (!fs.existsSync(root)) return []
  /** @type {string[]} */
  const found = []
  for (const entry of fs.readdirSync(root)) {
    const dir = path.join(root, entry)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const inner of fs.readdirSync(dir)) {
      if (inner === `${missionId}-sandbox`) found.push(path.join(dir, inner))
    }
  }
  return found
}

/**
 * Plan a one-mission repository whose only mission is a survey. A detached
 * placement is the one shape that provisions a sandbox instead of a branch
 * worktree, and it is configured before `tower_init` so provisioning sees it.
 *
 * A survey needs its capability row mounted: `tower_plan` refuses a shape whose
 * required component is off, and `tower-survey` is a preset row read through
 * `agentPresets` — so the harness has to offer that preset catalog.
 * @param {string} repo
 * @param {any} agentPresets
 */
async function initSurveyPlan(repo, agentPresets) {
  const harness = makeHarness({ agentPresets })
  await callTool(harness.tools, 'tower_init', { repoRoot: repo })
  const planned = await callTool(harness.tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Survey the seed commit', kind: 'survey' }],
  })
  assert.equal(planned.missions[0].kind, 'survey', 'the fixture plans a survey')
}

test('#451 F370-8 R494: an activation timeout after Host intent keeps the detached sandbox it provisioned', async () => {
  // A real detached sandbox is on disk and recorded when the activation
  // request times out. The timeout is after durable intent, so a child may
  // exist in that sandbox: only the reservation is released and the artifact
  // stays recorded for a later teardown decision.
  const { root, repo } = seedRepo('dsh-tower-spawn-sandbox-refusal-')
  try {
    writeRepoConfig(repo, { survey: { sandbox: 'detached' }, spawn: { preflightTimeoutMs: 1500 } })
    // The detached placement resolves its own preset; both the standing rows and
    // the survey rows have to exist in the catalog the host reports, and an
    // unregistered one is refused before provisioning ever runs.
    const agentPresets = fakeAgentPresets(['tower-worker', 'tower-reviewer', 'tower-survey', 'tower-survey-sandbox'])
    await initSurveyPlan(repo, agentPresets)
    const { Tower } = await import('../host/tower.js')
    const tower = await Tower.open(repo)
    const before = await tower.load()
    const planned = before.missions.find((entry) => entry.id === 'M1')
    assert.equal(planned.status, 'planned', 'the fixture survey is planned')
    assert.equal(planned.sandbox ?? null, null, 'the survey starts with no sandbox recorded')
    const harness = makeHarness({ subagents: activationHangSubagents(), agentPresets })
    const error = await within(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }).catch((caught) => caught),
      25000,
    )
    assert.ok(error instanceof Error, 'the refused survey spawn rejects instead of hanging')
    assert.match(String(error.message), /spawn-unavailable/)
    assert.match(String(error.message), /spawn\.preflightTimeoutMs/)
    // The bound has to outlast the detached `git worktree add` and expire inside
    // the activation request, so the sandbox exists when the refusal lands.
    assert.equal(error.details?.phase, 'activate', `the refusal names the activation (saw ${error.details?.phase})`)
    assert.ok(error.details?.rollback, 'the refusal carries what the pre-flight released')
    assert.match(error.details.rollback.sandbox, /^kept at .*Host activation was requested and the child may exist$/)
    assert.match(String(error.nextAction), /preserved attempt .*tower_inspect.*view: "status"/)
    assert.doesNotMatch(String(error.message), /tower_inspect \(view: roster\)/)
    const sandboxes = sandboxCheckouts(repo)
    assert.equal(sandboxes.length, 1, 'the created sandbox is still in the checkout root')
    assert.equal(sandboxes[0], error.details.rollback.sandbox.match(/^kept at (.*): Host activation/)[1])
    const after = await tower.load()
    const mission = after.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.sandbox, sandboxes[0], 'the mission still records the sandbox the child may occupy')
    assert.equal(mission.status, 'planned', 'the mission keeps its planned status')
    const open = after.attempts.find((row) => row.activationRequestedAt != null)
    assert.ok(open, 'the activation intent marker survives rollback')
    assert.equal(open.state, 'started')
    assert.equal(open.endedAt ?? null, null)
    assert.equal(open.agentId ?? null, null)
  } finally {
    removeTemp(root)
  }
})

test('#451 F370-8 R494: a refusal before Host activation intent still removes the newly provisioned detached sandbox', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-sandbox-before-intent-')
  try {
    writeRepoConfig(repo, { survey: { sandbox: 'detached' }, spawn: { preflightTimeoutMs: 30000 } })
    const agentPresets = fakeAgentPresets(['tower-worker', 'tower-reviewer', 'tower-survey', 'tower-survey-sandbox'])
    await initSurveyPlan(repo, agentPresets)
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const original = InjectedTower.prototype.reserveRoster
    const latch = phaseLatch()
    InjectedTower.prototype.reserveRoster = async function gatedReservation(input) {
      const reserved = await original.call(this, input)
      latch.seen()
      await latch.hold
      return reserved
    }
    try {
      const harness = makeHarness({ subagents: stuckSubagents(), agentPresets })
      const controller = new AbortController()
      const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal })
      await within(() => latch.entered, 20000)
      // The real detached sandbox exists now; no activation intent has been written.
      assert.equal(sandboxCheckouts(repo).length, 1)
      controller.abort(new Error('the caller gave up before activation intent'))
      latch.open()
      const error = await within(() => pending.catch((caught) => caught), 20000)
      assert.equal(error.code, 'cancelled')
      assert.equal(error.details?.phase, 'reserve')
      assert.ok(error.details?.rollback, 'the refusal carries what the pre-flight released')
      assert.equal(error.details.rollback.reservation, 'released')
      assert.equal(error.details.rollback.sandbox, 'removed', 'before intent the newly created sandbox is cleaned up')
      assert.deepEqual(sandboxCheckouts(repo), [], 'the unowned sandbox is gone from disk and git')
      const { Tower } = await import('../host/tower.js')
      const tower = await Tower.open(repo)
      const state = await tower.load()
      const mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.sandbox ?? null, null, 'the mission no longer records the removed sandbox')
      assert.equal((state.attempts ?? []).some((row) => row.activationRequestedAt != null), false, 'no Host activation intent was recorded')
    } finally {
      InjectedTower.prototype.reserveRoster = original
    }
  } finally {
    removeTemp(root)
  }
})

test('#451 F370-8 R494: an activation refusal after Host intent keeps the reviewed worktree, record and detached review checkout', async () => {
  // The round-2 fix released the writes a refused pre-flight made, but it read
  // ONE `created` flag as a claim about TWO artifacts: for a reviewer that flag
  // describes the detached review checkout while `worktree` names the mission's
  // own completed checkout. A refusal therefore deleted a checkout this spawn
  // never created, and dropped the completed mission's record with it.
  const { root, repo } = seedRepo('dsh-tower-spawn-review-refusal-')
  try {
    const { tower, wt, branch } = await completedMission(repo)
    // The bound must outlast the detached review checkout (a real `git worktree
    // add`) and expire inside the activation request, so the refusal lands after
    // the mission worktree was borrowed and before a reviewer was recorded.
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 1500 } })
    const before = await tower.load()
    const recorded = before.missions.find((entry) => entry.id === 'M1')
    assert.equal(recorded.status, 'completed', 'the fixture mission is completed before the reviewer spawn')
    assert.equal(recorded.worktree?.path, wt, 'the fixture mission records its own checkout')
    const baseCommit = recorded.worktree.baseCommit
    const harness = makeHarness({ subagents: activationHangSubagents() })
    const error = await within(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'reviewer' }).catch((caught) => caught),
      25000,
    )
    assert.ok(error instanceof Error, 'the refused reviewer spawn rejects instead of hanging')
    assert.match(String(error.message), /spawn-unavailable/)
    assert.equal(error.details?.phase, 'activate', `the refusal names the activation (saw ${error.details?.phase})`)
    // (5) the rollback reports the mission worktree as kept, never as removed —
    // the review checkout is the only artifact this spawn created.
    assert.ok(error.details?.rollback, 'the refusal carries what the pre-flight released')
    assert.match(
      String(error.details.rollback.worktree),
      /^kept/,
      `the review spawn keeps the mission worktree (saw ${error.details.rollback.worktree})`,
    )
    assert.equal(error.details.rollback.reservation, 'released', 'the reservation this call wrote is gone')
    // (1) the completed mission keeps the checkout record it had before.
    const after = await tower.load()
    const mission = after.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.worktree?.path, wt, 'the completed mission still records its own worktree path')
    assert.equal(mission.worktree?.baseCommit, baseCommit, 'the completed mission still records its base commit')
    // (2) the checkout is still on disk and still registered with git.
    assert.ok(fs.existsSync(wt), `the reviewed checkout still exists on disk (${wt})`)
    const registered = registeredWorktrees(repo)
    assert.ok(
      registered.some((entry) => entry === path.resolve(wt)),
      `git still registers the mission checkout (saw ${registered.join(', ')})`,
    )
    // (3) the branch survives, so the completed work is not orphaned.
    assert.doesNotThrow(() => git(repo, ['show-ref', '--verify', `refs/heads/${branch}`]), 'the mission branch still exists')
    // (4) the detached review checkout is also kept: the activation request may
    // have reached a reviewer in it, so rollback releases only the reservation.
    // The naming is `reviewCheckoutPath`'s: a sibling of the mission worktree
    // called `<missionId>-review-<reviewerName>`.
    const reviewRoot = path.dirname(wt)
    const reviewLeftovers = fs.existsSync(reviewRoot)
      ? fs.readdirSync(reviewRoot).filter((entry) => entry.startsWith('M1-review-'))
      : []
    assert.deepEqual(reviewLeftovers, ['M1-review-reviewer-m1'], 'the review checkout is preserved after activation intent')
    assert.ok(
      registered.some((entry) => path.basename(entry).startsWith('M1-review-')),
      `git still registers the preserved review checkout (saw ${registered.join(', ')})`,
    )
    assert.match(String(error.details.rollback.worktree), /^kept at .*Host activation was requested and the child may exist$/)
    assert.equal(
      error.details.rollback.reviewCheckout,
      `kept at ${path.join(reviewRoot, 'M1-review-reviewer-m1')}: Host activation was requested and the child may exist`,
      'the rollback names the detached review checkout as preserved',
    )
    assert.doesNotMatch(String(error.message), /tower_inspect \(view: roster\)/)
  } finally {
    removeTemp(root)
  }
})

test('#451 F370-8 R494: a refusal before Host activation intent still removes only the detached review checkout', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-review-before-intent-')
  try {
    const { tower, wt, branch } = await completedMission(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const original = InjectedTower.prototype.reserveRoster
    const latch = phaseLatch()
    InjectedTower.prototype.reserveRoster = async function gatedReservation(input) {
      const reserved = await original.call(this, input)
      latch.seen()
      await latch.hold
      return reserved
    }
    try {
      const harness = makeHarness({ subagents: stuckSubagents() })
      const controller = new AbortController()
      const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'reviewer' }, { signal: controller.signal })
      await within(() => latch.entered, 20000)
      controller.abort(new Error('the caller gave up before reviewer activation intent'))
      latch.open()
      const error = await within(() => pending.catch((caught) => caught), 20000)
      assert.equal(error.code, 'cancelled')
      assert.equal(error.details?.phase, 'reserve')
      assert.ok(error.details?.rollback, 'the refusal carries what the pre-flight released')
      assert.equal(error.details.rollback.reservation, 'released')
      assert.match(String(error.details.rollback.worktree), /^kept/, 'the completed mission worktree is never the reviewer rollback artifact')
      const reviewRoot = path.dirname(wt)
      const leftovers = fs.existsSync(reviewRoot)
        ? fs.readdirSync(reviewRoot).filter((entry) => entry.startsWith('M1-review-'))
        : []
      assert.deepEqual(leftovers, [], 'before activation intent the detached review checkout is removed')
      const after = await tower.load({ persist: false })
      const mission = after.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'completed')
      assert.equal(mission.worktree?.path, wt)
      assert.ok(fs.existsSync(wt), 'the completed mission worktree still exists')
      assert.ok(registeredWorktrees(repo).some((entry) => entry === path.resolve(wt)))
      assert.doesNotThrow(() => git(repo, ['show-ref', '--verify', `refs/heads/${branch}`]))
      assert.equal((after.attempts ?? []).some((row) => row.activationRequestedAt != null), false, 'no Host activation intent was recorded')
    } finally {
      InjectedTower.prototype.reserveRoster = original
    }
  } finally {
    removeTemp(root)
  }
})

test('#237: the pre-flight phase list is frozen, small and used verbatim', async () => {
  const { SPAWN_PREFLIGHT_PHASES, SPAWN_PHASE_PENDING, isSpawnPreflightPhase } = await import('../app/spawn-support.js')
  assert.deepEqual([...SPAWN_PREFLIGHT_PHASES], [
    'queue', 'open', 'resolve', 'observe', 'roster', 'ownership',
    'services', 'provision', 'discovery', 'reserve', 'activate', 'record',
  ])
  assert.equal(SPAWN_PHASE_PENDING, 'pending')
  assert.ok(!isSpawnPreflightPhase(SPAWN_PHASE_PENDING), 'the pending marker is not a phase')
  assert.ok(!isSpawnPreflightPhase('nonsense'))
})

// #241: a wait:true timeout must report the expiry without inventing a roster
// state. The old writer stored `unknown` — a value that is not a roster state —
// so every later vocabulary consumer could read a child as neither live nor
// dead. The fix keeps the row exactly as the spawn wrote it and reports the
// timeout in the result and the activity log.
test('ADR 0025: spawn has no wait option; a pending activation result returns immediately with the recorded roster row live', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-nowait-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { maxWaitMs: 1000, preflightTimeoutMs: 30000 } })
    const slow = stuckSubagents()
    slow.startActivation = async () => ({ childId: 'child-slow', result: new Promise(() => {}) })
    const harness = makeHarness({ subagents: slow })

    // The removed wait option is refused as invalid-argument before any row is minted.
    const refused = await spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker', wait: true }).catch((caught) => caught)
    assert.equal(refused?.code, 'invalid-argument')
    assert.match(refused.message, /wait was removed in 3.0.0/)
    const { Tower } = await import('../host/tower.js')
    const { ROSTER_STATES } = await import('../domain/vocabulary.js')
    let tower = await Tower.open(repo)
    assert.equal((await tower.load()).roster ?? undefined, undefined, 'refused wait:true wrote no roster row')

    // Without wait the call returns after recording the activation even though
    // the activation result promise never settles; there is no timedOut report.
    const startedAt = Date.now()
    const report = await within(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }),
      20000,
    )
    assert.equal(report.timedOut, undefined, 'no wait/timedOut facts exist on the spawn report')
    assert.equal(report.timeoutMs, undefined)
    assert.equal(report.waitUnsupported, undefined)
    assert.equal(report.stopReason, undefined)
    assert.equal(report.agentId, 'child-slow')
    assert.ok(Date.now() - startedAt < 15000, 'spawn did not block on the pending result')

    tower = await Tower.open(repo)
    const row = (await tower.load()).roster.find((entry) => entry.agentId === 'child-slow')
    assert.ok(row, 'the spawned row is recorded')
    assert.equal(row.state, 'active', 'a pending activation result leaves the live row as recorded')
    assert.equal(row.outcome, undefined)
    assert.equal(row.timedOut, undefined, 'no timeout is invented or stored on the roster')
    assert.ok(ROSTER_STATES.includes(row.state), 'the row state is a member of the roster vocabulary')

    const view = await callTool(harness.tools, 'tower_inspect', { repoRoot: repo, view: 'roster' })
    const visible = view.roster.find((entry) => entry.agentId === 'child-slow')
    assert.equal(visible.state, 'active')
    assert.ok(ROSTER_STATES.includes(visible.state))
    const detail = await callTool(harness.tools, 'tower_inspect', { repoRoot: repo, view: 'roster', agent: report.name })
    assert.equal(detail.activity.some((line) => /spawn wait timed out/.test(line.text ?? '')), false, 'no wait timeout activity is written')

    const error = await spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }).catch((caught) => caught)
    assert.equal(error?.code, 'invalid-transition', error?.message)

    // An authoritative sweep may mark the silent row stale; it stays a vocabulary state.
    const swept = await tower.sweepRoster({ staleMs: 1, authoritative: true, activity: {} })
    await new Promise((resolve) => setTimeout(resolve, 10))
    const sweptAgain = await tower.sweepRoster({ staleMs: 1, authoritative: true, activity: {} })
    assert.ok(sweptAgain.marked.includes(report.name) || swept.marked.includes(report.name), 'the unchanged live row can still be swept')
    const staleRow = (await tower.load()).roster.find((entry) => entry.agentId === 'child-slow')
    assert.equal(staleRow.state, 'stale')
    assert.ok(ROSTER_STATES.includes(staleRow.state))
  } finally {
    removeTemp(root)
  }
})

// #265: a child that dies while activation is still starting must leave a
// durable, classified attempt and exactly one tower notification. Today the
// roster row is written with no cause and a restart cannot tell what happened.
test('#265: an activation that dies before it returns leaves a classified attempt and one tower message', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-attempt-death-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const crash = new Error('provider crashed: 503')
    const harness = makeHarness({ subagents: crashingActivationSubagents(crash) })
    const error = await within(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }).then(() => null, (caught) => caught),
      20000,
    )
    assert.ok(error instanceof Error, 'the failed activation rejects the spawn')
    assert.match(String(error.message), /provider crashed: 503/, 'the caller sees the provider failure')

    const { Tower } = await import('../host/tower.js')
    const { DEATH_CAUSES } = await import('../domain/vocabulary.js')
    const tower = await Tower.open(repo)
    const state = await tower.load()
    const row = (state.roster ?? []).find((entry) => entry.name === 'worker-m1')
    assert.ok(row, 'the reserved roster row is written')
    assert.equal(row.state, 'failed', 'the row is terminal and says it failed')
    assert.match(String(row.failureReason), /provider crashed: 503/, 'the row says what killed it')

    // The red assertion: a restart used to see a failed row with no record of
    // which attempt ended, why, and whether the child could be resumed.
    assert.ok(Array.isArray(state.attempts), 'the state carries an attempt ledger after a restart')
    const attempt = state.attempts.find((entry) => entry.rosterName === 'worker-m1')
    assert.ok(attempt, 'the attempt that died is recorded')
    assert.match(String(attempt.attemptId), /^attempt-/, 'the attempt has a stable id')
    assert.equal(attempt.missionId, 'M1')
    assert.equal(attempt.state, 'ended')
    assert.equal(attempt.cause, 'provider', 'the crash is classified, not left unknown')
    assert.ok(DEATH_CAUSES.includes(attempt.cause), 'the cause is a death-cause vocabulary member')
    assert.equal(typeof attempt.startedAt, 'number', 'the attempt records when it started')
    assert.equal(typeof attempt.endedAt, 'number', 'the attempt records when it ended')

    const deaths = (state.messages ?? []).filter((message) => message.kind === 'agent-died')
    assert.equal(deaths.length, 1, 'exactly one tower notification for one death')
    const message = deaths[0]
    assert.equal(message.to, 'tower', 'the death is addressed to the tower')
    assert.equal(message.attemptId, attempt.attemptId, 'the message names the attempt it reports')
    assert.equal(message.missionId, 'M1')
    assert.equal(message.cause, 'provider')
    assert.equal(message.resume, true, 'a pre-activation death leaves nothing to resume')
    assert.ok(String(message.nextAction).length > 0, 'the message says what to do next')
  } finally {
    removeTemp(root)
  }
})

// #265: the delayed outcome write is best effort — but the attempt record is not.
// When that write throws (a throttled lock, a crashed store), the fallback still
// closes the attempt and settles the roster row. This is the ordinary `report`
// ending on a healthy terminal row, so under #333 it posts no tower message.
test('#265: a swallowed outcome error still leaves a terminal attempt and settles the roster', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-attempt-swallowed-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const harness = makeHarness({ subagents: stuckSubagents() })
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const { Tower } = await import('../host/tower.js')
    const original = InjectedTower.prototype.recordSpawnOutcome
    InjectedTower.prototype.recordSpawnOutcome = async () => {
      throw new Error('the state lock expired while recording the outcome')
    }
    try {
      const report = await spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' })
      const tower = await Tower.open(repo)
      const deadline = Date.now() + 5000
      let state = await tower.load()
      let attempt = (state.attempts ?? []).find((entry) => entry.rosterName === report.name)
      while ((!attempt || attempt.state !== 'ended') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25))
        state = await tower.load()
        attempt = (state.attempts ?? []).find((entry) => entry.rosterName === report.name)
      }
      assert.ok(attempt, 'the started attempt survives the swallowed error')
      assert.equal(attempt.state, 'ended', 'a swallowed outcome error cannot leave the attempt open')
      assert.equal(attempt.cause, 'report', 'the outcome classification survives the failed write')
      const row = (state.roster ?? []).find((entry) => entry.name === report.name)
      assert.ok(row, 'the roster row survives the swallowed error')
      assert.equal(row.state, 'inactive', 'the fallback settles the healthy terminal row')
      const deaths = (state.messages ?? []).filter(
        (message) => message.kind === 'agent-died' && message.attemptId === attempt.attemptId,
      )
      assert.equal(deaths.length, 0, 'an ordinary report ending is not a death and posts no message')
    } finally {
      InjectedTower.prototype.recordSpawnOutcome = original
    }
  } finally {
    removeTemp(root)
  }
})

// #265 F2: the death record is the central promise of the attempt ledger, so a
// failed write must leave a visible trace instead of vanishing into a bare catch.
// The store here refuses every write after the caller gives up — the same shape as
// a corrupt state file or a throttled lock — and the caller must still see the
// cancellation it was owed, plus a pointer at the attempt that could not be closed.
test('#265 F2: a failed attempt ledger write is visible and never masks the real error', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-ledger-failure-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const { Tower } = await import('../host/tower.js')
    const originalRecordSpawn = InjectedTower.prototype.recordSpawn
    const originalWriteState = InjectedTower.prototype.writeState
    const latch = phaseLatch()
    let refuseWrites = false
    // The record step parks until the caller gives up; from then on the store
    // refuses the state write, exactly like a store that cannot be written.
    InjectedTower.prototype.recordSpawn = async function gatedRecord() {
      latch.seen()
      await latch.hold
      throw new Error('the roster record could not be written')
    }
    InjectedTower.prototype.writeState = async function refusingWrite(state, held) {
      if (refuseWrites) throw new Error('the state write was refused: store is not writable')
      return originalWriteState.call(this, state, held)
    }
    try {
      const harness = makeHarness({ subagents: stuckSubagents() })
      const controller = new AbortController()
      const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal })
      await within(() => latch.entered, 20000)
      controller.abort(new Error('the caller gave up while the spawn was recorded'))
      refuseWrites = true
      latch.open()
      const error = await within(() => pending.catch((caught) => caught), 20000)
      // (a) the real refusal still reaches the caller unchanged: the catalogued
      // cancellation that names the phase, not a tool-internal ledger failure.
      assert.equal(error.code, 'cancelled', `the real refusal survives (saw ${error.code})`)
      assert.match(String(error.message), /tower_spawn was cancelled during pre-flight in phase record/)
      assert.doesNotMatch(String(error.message), /store is not writable/, 'the ledger failure does not replace the real error')
      // (c) the ledger failure rides on the refusal as a structured detail.
      const failure = error.details?.ledgerFailure
      assert.ok(failure, 'the refused spawn reports details.ledgerFailure')
      assert.match(String(failure.attemptId), /^attempt-/, 'the ledger failure names the attempt')
      assert.equal(failure.code, 'tool-internal', 'the ledger failure names the classified write error')

      const tower = await Tower.open(repo)
      const state = await tower.load()
      const attempt = (state.attempts ?? []).find((entry) => entry.attemptId === failure.attemptId)
      assert.ok(attempt, 'the attempt that could not be closed is still in the ledger')
      assert.equal(attempt.state, 'started', 'the record could not be written, so the attempt stays visibly open')
      // (b) the failed write leaves a trace the tower can find.
      const activity = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : ''
      assert.ok(
        activity.includes(`attempt ledger write failed for ${attempt.attemptId} (worker-m1, unknown)`),
        'the activity log names the attempt, the roster row and the cause whose write failed',
      )
      assert.match(activity, /store is not writable/, 'the activity line records the write failure itself')
    } finally {
      InjectedTower.prototype.recordSpawn = originalRecordSpawn
      InjectedTower.prototype.writeState = originalWriteState
    }
  } finally {
    removeTemp(root)
  }
})

// #265 F3: a refusal after `startActivation` is not a cancellation. The child was
// started, the spawn could not record it, and nobody observed it die — so the
// attempt stays open as an `unknown` observation for the next authoritative sweep,
// and the caller is told to look at the roster before reusing the name.
test('#265 F3: a post-activation refusal keeps the attempt open and says the child was not recorded', async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-post-activation-')
  try {
    await initPlan(repo)
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 30000 } })
    const { Tower: InjectedTower } = await import('../app/tower.js')
    const { Tower } = await import('../host/tower.js')
    const original = InjectedTower.prototype.recordSpawn
    const latch = phaseLatch()
    // The child starts, then the record write fails. This is the F3 window: an
    // activation that outlived its record, refused while the row is still only a
    // reservation and no roster row names the child.
    InjectedTower.prototype.recordSpawn = async function failedRecord() {
      latch.seen()
      await latch.hold
      throw new Error('the roster record could not be written')
    }
    try {
      const harness = makeHarness({ subagents: stuckSubagents() })
      const controller = new AbortController()
      const pending = spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'worker' }, { signal: controller.signal })
      await within(() => latch.entered, 20000)
      controller.abort(new Error('the caller gave up while the spawn was recorded'))
      latch.open()
      const error = await within(() => pending.catch((caught) => caught), 20000)
      assert.ok(error instanceof Error, 'the refused spawn rejects instead of hanging')
      const message = String(error.message)
      assert.match(message, /started but not recorded/, 'the message says the child was started but not recorded')
      assert.match(message, /may still be running/, 'the message says the child may still be running')
      assert.match(message, /tower_inspect/, 'the message tells the caller to check the roster')
      assert.match(message, /before spawning a replacement with the same name/, 'the message refuses a blind replacement')
      assert.equal(error.details?.agent?.agentId, 'child-new', 'the refusal details carry the started agent id')
      assert.equal(typeof error.details?.attemptId, 'string', 'the refusal details name the open attempt')

      const tower = await Tower.open(repo)
      let state = await tower.load()
      const attempt = (state.attempts ?? []).find((entry) => entry.rosterName === 'worker-m1')
      assert.ok(attempt, 'the started attempt is recorded')
      assert.equal(attempt.attemptId, error.details.attemptId, 'the refusal points at the attempt it left open')
      assert.equal(attempt.state, 'started', 'nobody observed the child die, so the attempt stays open')
      assert.equal(
        attempt.agentId,
        'child-new',
        'the started child id is persisted, so a child that is still running can be recognised',
      )
      assert.equal(attempt.cause, null, 'the attempt has no terminal cause yet')
      assert.equal(
        attempt.message,
        'spawn failed after activation child-new; the child may still be running',
        'the open record says what happened without claiming an ending',
      )

      const row = (state.roster ?? []).find((entry) => entry.name === 'worker-m1')
      assert.ok(row, 'the reservation row records the failed spawn')
      assert.equal(row.state, 'failed')
      assert.match(String(row.failureReason), /spawn failed after activation child-new/)

      // The next authoritative observation is what classifies the open attempt.
      await new Promise((resolve) => setTimeout(resolve, 10))
      // #265 R246 F1: the real refusal shape now carries the child id, so an
      // authoritative catalog that still reports the child running must keep the
      // attempt open instead of announcing a crash for a live child.
      await tower.sweepRoster({ staleMs: 1, authoritative: true, activity: { 'child-new': 'running' } })
      state = await tower.load()
      const stillOpen = state.attempts.find((entry) => entry.attemptId === attempt.attemptId)
      assert.equal(stillOpen.state, 'started', 'a catalog that still reports the child running keeps it open')
      assert.equal(stillOpen.cause, null, 'a live child has no cause')
      assert.equal(
        (state.messages ?? []).filter((entry) => entry.kind === 'agent-died').length,
        0,
        'no death is announced while the child is still running',
      )

      // Once the catalog no longer reports it running, the attempt settles.
      await tower.sweepRoster({ staleMs: 1, authoritative: true, activity: {} })
      state = await tower.load()
      const ended = state.attempts.find((entry) => entry.attemptId === attempt.attemptId)
      assert.equal(ended.state, 'ended', 'the next authoritative observation resolves the open attempt')
      assert.equal(ended.cause, 'crash', 'the started-but-unrecorded child ended without a report')
      const deaths = (state.messages ?? []).filter(
        (entry) => entry.kind === 'agent-died' && entry.attemptId === attempt.attemptId,
      )
      assert.equal(deaths.length, 1, 'exactly one death notification for the resolved attempt')
    } finally {
      InjectedTower.prototype.recordSpawn = original
    }
  } finally {
    removeTemp(root)
  }
})

// #316: the spawn pre-check's own catalog read lives inside the pre-flight
// budget. The defect: the read ran under the reader's 20000 ms per-parent
// default whatever `spawn.preflightTimeoutMs` allowed, so a Host that needs
// longer for a large session log was refused by a bound the operator could not
// see or raise. The pre-check now forwards the resolved budget, and the reader
// derives the read window from it. This test goes red (`preflightMs` undefined)
// the moment that forwarding is deleted.
test('#316 the spawn precheck forwards the resolved pre-flight budget into its own read', async () => {
  const { precheckWorkerOwnership } = await import('../app/spawn-prechecks.js')
  const { observationBounds } = await import('../host/tool-deadline.js')
  const calls = []
  const observation = {
    activity: { 'child-live': 'inactive' },
    parentStatus: { 'tower-agent': 'ok' },
    parentAuthoritative: { 'tower-agent': true },
    catalog: { 'tower-agent': { status: 'ok', authoritative: true, descendants: 1 } },
    parents: 1,
    timedOut: 0,
    deadlineMs: 120000,
    budgetMs: 120000,
    unfinished: [],
    elapsedMs: 1,
  }
  const view = {
    roster: [
      {
        name: 'worker-live',
        role: 'worker',
        missionId: 'M1',
        agentId: 'child-live',
        parentSessionId: 'tower-agent',
        state: 'running',
        spawnedAt: Date.now(),
      },
    ],
  }
  const run = async (config) => {
    calls.length = 0
    const tower = {
      config,
      load: async () => ({ missions: [{ id: 'M1', kind: 'build' }], attempts: [], roster: [] }),
      appendActivity: async () => {},
    }
    return precheckWorkerOwnership({
      role: 'worker',
      tower,
      ctx: {},
      view,
      missionId: 'M1',
      takeover: true,
      maxLiveWorkers: 4,
      budget: 4,
      observeActivity: async (_ctx, _tower, options) => {
        calls.push(options)
        return observation
      },
      observed: undefined,
      signal: undefined,
    })
  }

  assert.equal(await run({ spawn: { preflightTimeoutMs: 180000, staleMs: 0 } }), true)
  assert.equal(calls.length, 1, 'the pre-check made exactly one read')
  assert.equal(calls[0].preflightMs, 180000, 'the resolved pre-flight budget is forwarded')
  assert.deepEqual(calls[0].missions, ['M1'], 'the read stays scoped to the spawn mission')
  const derived = observationBounds(calls[0])
  assert.equal(derived.perParentMs, 120000, 'the forwarded budget derives the read window')
  assert.equal(derived.budgetMs, 120000, 'the whole observation lives inside the pre-flight budget')

  // An unconfigured repository forwards the schema default, the same value the
  // pre-flight deadline itself uses.
  assert.equal(await run({ spawn: { staleMs: 0 } }), true)
  assert.equal(calls[0].preflightMs, 180000, 'the schema default is resolved before forwarding')
})
