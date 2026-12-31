// #470: an automatic Tower background writer must never advance state revision
// while a manual tower_spawn is inside its two-phase Git provisioning, which
// used to force a raw retryable stale-base rollback (or an orphan/duplicate
// launch in the worse interleaving). These regressions drive the real
// auto-attached scheduler runtime with fake timers and a real Git repo/barrier,
// plus the real roster-watchdog interval that was the ambient writer observed
// in the Windows CI failures. Production core registration stays default-on;
// tests that drive manual spawning opt out explicitly through the seams.
import './helpers/ptc-stub.mjs'
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import { configureRuntime } from '../host/config.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower as AppTower } from '../app/tower.js'
import { Tower } from '../host/tower.js'
import { validateState } from '../domain/state.js'

const realSetTimeout = globalThis.setTimeout
const realSetInterval = globalThis.setInterval

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/**
 * Real Host stand-in: records activations and keeps each worker live. With
 * `reportDescendants`, the catalog authoritatively lists every activated child
 * as running, which is exactly what lets a watchdog pass record observations
 * and progress for live workers.
 */
function fakeSubagents({ reportDescendants = false } = {}) {
  let seq = 0
  const activations = []
  let catalogReads = 0
  return {
    activations,
    get catalogReads() { return catalogReads },
    list: () => ['spawn'],
    async startActivation(input) {
      seq += 1
      const childId = `child-${seq}`
      activations.push({ ...input, childId })
      return { childId, result: new Promise(() => {}) }
    },
    async sendMessage() {},
    async listDescendants() {
      catalogReads += 1
      return reportDescendants ? activations.map((activation) => ({ id: activation.childId, activity: 'running' })) : []
    },
  }
}

/** Register the real legacy tool surface with captured disposers. */
function makeCtx(services = {}, options = {}) {
  const tools = new Map()
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') {
        disposers.push(dispose)
        return dispose
      }
      return () => {}
    },
    get(name) { return services[name] },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() { return () => {} },
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) { callback(ctx) },
  }
  registerTowerTools(ctx, options)
  withRepoRootCwd(tools)
  return { ctx, tools, disposers }
}

function disposeCtx(disposers) {
  for (const dispose of [...disposers].reverse()) {
    try { dispose() } catch { /* best-effort fixture teardown */ }
  }
}

async function call(tools, name, args, exec = { agent: { id: 'tower-e2e' } }) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  return tool.execute(args, exec)
}

function deferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

/**
 * Deterministically park the manual spawn inside real Git worktree creation
 * (`git worktree add` runs under the Git mutex). While parked the test lets the
 * real attached background timer fire, then releases the spawn.
 */
function installGitBarrier(repo) {
  const realGit = AppTower.prototype.git
  let armed = false
  let reached = null
  let release = null
  AppTower.prototype.git = async function blockedGit(cwd, args, options) {
    if (armed && path.resolve(String(cwd)) === path.resolve(repo) && Array.isArray(args) && args[0] === 'worktree' && args[1] === 'add') {
      armed = false
      reached.resolve()
      await release.promise
    }
    return realGit.call(this, cwd, args, options)
  }
  return {
    arm() {
      armed = true
      reached = deferred()
      release = deferred()
      return reached.promise
    },
    release() {
      if (release) release.resolve()
    },
    restore() {
      if (armed && reached) { reached.resolve(); armed = false }
      if (release) release.resolve()
      AppTower.prototype.git = realGit
    },
  }
}

async function readState(repo) {
  const reader = await Tower.open(repo)
  const state = await reader.load({ persist: false })
  validateState(state, reader.paths.state)
  return state
}

async function waitForReal(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await new Promise((resolve) => realSetTimeout(resolve, 25))
  }
}

async function flushImmediate(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

test('#470 deterministic: an auto-attached scheduler tick during manual tower_spawn provisioning is deferred, then resumes without a stale-base or duplicate launch', { timeout: 30000 }, async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-scheduler-race-')
  // staleMs:0 keeps the watchdog from writing in the pre-fix ordering too, so
  // this regression isolates the scheduler runtime under test. Production core
  // registration still attaches it default-on; only the ordinary-host test
  // seam disables the watchdog interval here.
  configureRuntime({ spawn: { staleMs: 0 } })
  mock.timers.enable({ apis: ['setTimeout'] })
  const subagents = fakeSubagents()
  const owner = { id: 'tower-e2e', status: 'running' }
  const agents = new Map([['tower-e2e', owner]])
  const agentsService = {
    get: (id) => agents.get(id),
    list: () => [...agents.values()],
  }
  const { tools, disposers } = makeCtx({ subagents, agents: agentsService }, { watchdog: false })
  const barrier = installGitBarrier(repo)
  let spawnPromise = null
  try {
    assert.ok(runtimeState.schedulerRuntime, 'the real auto-attached scheduler runtime is active for this regression')
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Manual race', scope: ['src/**'], tasks: ['work'] },
        { title: 'Deferred automatic', scope: ['docs/**'], tasks: ['work'] },
      ],
    })
    const before = await readState(repo)
    assert.equal(before.scheduler.tickSeq, 0, 'the plan commit only armed the detached tick; it has not run yet')
    const reached = barrier.arm()
    spawnPromise = call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    await reached
    // The plan commit armed a real setTimeout(0) drain through onStateCommitted.
    // Fire it while the manual spawn is parked inside Git provisioning.
    mock.timers.tick(0)
    await flushImmediate()
    const during = await readState(repo)
    assert.equal(during.revision, before.revision, 'the automatic scheduler tick must not advance state during manual provisioning')
    assert.equal(during.missions.find((mission) => mission.id === 'M1').worktree ?? null, null, 'no scheduler/partial worktree record was written mid-provision')
    assert.equal(subagents.activations.length, 0, 'no automatic worker was launched during manual provisioning')
    barrier.release()
    const spawned = await spawnPromise
    spawnPromise = null
    assert.equal(spawned.missionId, 'M1')
    assert.equal(spawned.agentId, 'child-1')
    assert.equal(subagents.activations.length, 1, 'the manual spawn is the one and only activation inside its foreground window')
    const afterManual = await readState(repo)
    assert.equal(afterManual.plan.attemptLog.filter((entry) => entry.missionId === 'M1' && entry.role === 'worker').length, 1)
    assert.equal(afterManual.plan.attemptLog.find((entry) => entry.missionId === 'M1' && entry.role === 'worker').owner, 'manual')
    assert.equal(afterManual.scheduler.attempts.filter((entry) => entry.missionId === 'M1').length, 0, 'the scheduler never claimed the manually owned node')
    // Leaving foreground re-arms the deferred drain. Let its real timer fire
    // and wait for the real Git/activation work of the ready M2 node.
    mock.timers.tick(0)
    mock.timers.reset()
    const settled = await waitForReal(async () => {
      const state = await readState(repo)
      const m2 = state.missions.find((mission) => mission.id === 'M2')
      const row = state.roster.find((entry) => entry.missionId === 'M2' && entry.role === 'worker')
      return m2?.status === 'active' && row?.state === 'active' && state.plan.attemptLog.some((entry) => entry.missionId === 'M2' && entry.role === 'worker')
        ? state
        : null
    }, 15000, 'the deferred scheduler drain to auto-spawn the ready M2 node')
    assert.equal(subagents.activations.length, 2, 'only the deferred automatic action (M2) added one activation; M1 was never duplicated')
    assert.deepEqual(subagents.activations.map((activation) => activation.childId), ['child-1', 'child-2'])
    const m1Rows = settled.roster.filter((entry) => entry.missionId === 'M1' && entry.role === 'worker')
    assert.equal(m1Rows.length, 1)
    assert.equal(m1Rows[0].name, 'worker-m1')
    assert.equal(m1Rows[0].state, 'active')
    const m2Rows = settled.roster.filter((entry) => entry.missionId === 'M2' && entry.role === 'worker')
    assert.equal(m2Rows.length, 1)
    assert.equal(m2Rows[0].name, 'worker-m2')
    assert.equal(m2Rows[0].state, 'active')
    assert.equal(settled.missions.find((mission) => mission.id === 'M1').status, 'active')
    assert.equal(settled.missions.find((mission) => mission.id === 'M2').status, 'active')
    const m1PlanAttempts = settled.plan.attemptLog.filter((entry) => entry.missionId === 'M1' && entry.role === 'worker')
    assert.equal(m1PlanAttempts.length, 1, 'the manual node keeps exactly one durable plan attempt')
    assert.equal(m1PlanAttempts[0].owner, 'manual')
    assert.equal(m1PlanAttempts[0].state, 'active')
    const m2PlanAttempts = settled.plan.attemptLog.filter((entry) => entry.missionId === 'M2' && entry.role === 'worker')
    assert.equal(m2PlanAttempts.length, 1)
    assert.equal(m2PlanAttempts[0].owner, 'scheduler')
    assert.equal(m2PlanAttempts[0].state, 'active')
    assert.equal(settled.scheduler.attempts.filter((entry) => entry.missionId === 'M1').length, 0, 'the scheduler never claimed or retried the manual node')
    assert.equal(settled.scheduler.attempts.filter((entry) => entry.missionId === 'M2').length, 1)
    assert.ok(settled.scheduler.tickSeq > 0, 'the deferred tick really ran after the foreground window')
    assert.equal(settled.scheduler.needsHuman.some((entry) => entry.kind === 'spawn-failed'), false, 'no automatic action failed into raw stale-base')
    const m1Worktree = settled.missions.find((mission) => mission.id === 'M1').worktree
    assert.ok(m1Worktree && fs.existsSync(m1Worktree.path), 'the manual checkout survives with its recorded owner')
  } finally {
    barrier.restore()
    mock.timers.reset()
    if (spawnPromise) { try { await spawnPromise } catch { /* expected in the pre-fix red ordering */ } }
    disposeCtx(disposers)
    configureRuntime({})
    removeTemp(root)
  }
})

test('#470 deterministic: a roster-watchdog progress tick during manual tower_spawn provisioning is deferred and writes no competing revision', { timeout: 30000 }, async () => {
  const { root, repo } = seedRepo('dsh-tower-spawn-watchdog-race-')
  // The scheduler is disabled by runtime config here (on the pre-fix code too),
  // isolating the real default-on watchdog interval as the ambient writer.
  configureRuntime({ scheduler: { enabled: false }, mode: { heartbeatMs: 1000 }, spawn: { staleMs: 30000 } })
  // Real timers: the production-default watchdog interval really beats every
  // second while the manual spawn is parked inside real Git provisioning.
  const subagents = fakeSubagents({ reportDescendants: true })
  const { tools, disposers } = makeCtx({ subagents })
  const barrier = installGitBarrier(repo)
  let spawnPromise = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Live worker', scope: ['src/**'], tasks: ['work'] },
        { title: 'Second manual', scope: ['docs/**'], tasks: ['work'] },
      ],
    })
    const first = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    assert.equal(first.agentId, 'child-1')
    const before = await readState(repo)
    assert.equal(before.roster.filter((entry) => entry.missionId === 'M1' && entry.state === 'active').length, 1)
    const reached = barrier.arm()
    spawnPromise = call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M2', role: 'worker' })
    await reached
    // Baseline after the foreground gate has waited for any earlier in-flight
    // background pass to settle: this is the revision the manual spawn prepared.
    const prepared = await readState(repo)
    const readsAtStart = subagents.catalogReads
    // More than one real heartbeat beat: the registered watchdog interval
    // calls watchdogPass(ctx), which without the gate would record observations
    // and progress for M1 and advance the revision under manual M2 provisioning.
    await new Promise((resolve) => realSetTimeout(resolve, 1250))
    const during = await readState(repo)
    assert.equal(during.revision, prepared.revision, 'the watchdog progress pass must not advance state during manual provisioning')
    assert.equal(subagents.catalogReads, readsAtStart, 'the foreground window deferred the pass before it read the catalog or wrote progress')
    assert.equal(during.missions.find((mission) => mission.id === 'M2').worktree ?? null, null)
    barrier.release()
    const second = await spawnPromise
    spawnPromise = null
    assert.equal(second.missionId, 'M2')
    assert.equal(second.agentId, 'child-2')
    assert.equal(subagents.activations.length, 2)
    const after = await readState(repo)
    assert.equal(after.missions.find((mission) => mission.id === 'M1').status, 'active')
    assert.equal(after.missions.find((mission) => mission.id === 'M2').status, 'active')
    assert.equal(after.roster.filter((entry) => entry.state === 'active' && entry.role === 'worker').length, 2)
    assert.ok(fs.existsSync(second.worktree.path), 'the second manual checkout is recorded and present')
  } finally {
    barrier.restore()
    if (spawnPromise) { try { await spawnPromise } catch { /* expected in the pre-fix red ordering */ } }
    disposeCtx(disposers)
    configureRuntime({})
    removeTemp(root)
  }
})

test('#470 explicit scheduler/watchdog opt-out seam installs no background timers, while default registration keeps both enabled', async () => {
  configureRuntime({ mode: { heartbeatMs: 1000 } })
  const originalSetInterval = globalThis.setInterval
  let intervals = 0
  globalThis.setInterval = (...args) => {
    intervals += 1
    return originalSetInterval(...args)
  }
  try {
    const optedOut = makeCtx({}, { cleanup: false, watchdog: false, scheduler: false })
    try {
      assert.equal(runtimeState.schedulerRuntime, null, 'scheduler:false creates and attaches no scheduler runtime')
      assert.equal(intervals, 0, 'watchdog:false installs no interval timer')
    } finally {
      disposeCtx(optedOut.disposers)
    }
    const defaulted = makeCtx({}, { cleanup: false })
    try {
      assert.ok(runtimeState.schedulerRuntime, 'ordinary default registration still attaches the real scheduler runtime')
      assert.equal(intervals, 1, 'ordinary default registration still installs the default-on watchdog interval')
    } finally {
      disposeCtx(defaulted.disposers)
    }
  } finally {
    globalThis.setInterval = originalSetInterval
    runtimeState.schedulerRuntime = null
    configureRuntime({})
  }
})
