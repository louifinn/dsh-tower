// #470 round 2: load-bearing regressions for the shipped facade boundary,
// reentrant automatic auto-merge and coherent per-repository background
// serialization. These drive the real production registerCoreTowerTools()
// composition and the real tower_script VM/facade (never the test-only
// legacy-registry define() bridge) against the default-on scheduler drain and
// roster watchdog.
import './helpers/ptc-stub.mjs'
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerCoreTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { configureRuntime } from '../host/config.js'
import { openTower, runtimeState } from '../host/tool-runtime.js'
import { Tower as AppTower } from '../app/tower.js'
import { Tower } from '../host/tower.js'
import { validateState } from '../domain/state.js'
import { runInBackground, beginForeground, endForeground } from '../app/foreground-gate.js'
import { createCleanupRuntime } from '../host/cleanup-runtime.js'

const realSetTimeout = globalThis.setTimeout
const PTC_STUB = Object.freeze({ language: 'typescript', programFormat: 'function-body', resolve() {}, run() {} })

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

/** Production registerCoreTowerTools() context: only tower_script + tower_mode-style Host surface. */
function makeCoreCtx(services = {}, options = {}) {
  __testResetToolSurface()
  __testResetComponentRegistry()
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
    get(name) {
      if (name === 'ptcRuntime') return PTC_STUB
      return services[name]
    },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    emit() {},
    logger: { warn() {} },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() { return () => {} },
      restrict() {},
    },
    systemPrompt: { section() {} },
  }
  registerCoreTowerTools(ctx, options)
  return { ctx, tools, disposers }
}

function disposeCore(disposers) {
  for (const dispose of [...disposers].reverse()) {
    try { dispose() } catch { /* best-effort fixture teardown */ }
  }
  configureRuntime({})
  __testResetToolSurface()
  __testResetComponentRegistry()
}

function execFor(repo, id = 'tower-e2e') {
  return { agent: { id, session: { header: { cwd: repo } } }, signal: new AbortController().signal }
}

async function script(tools, code, exec) {
  const tool = tools.get('tower_script')
  assert.ok(tool, 'the shipped tower_script tool is registered')
  return tool.execute({ code }, exec)
}

function deferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

/** Park real Git worktree provisioning (the manual spawn's two-phase Git work). */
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

function parseScriptJson(result) {
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output.trim().split('\n')[0])
}

test('#470 facade: default-on scheduler tick during manual tower.agent.spawn through tower_script is deferred, then resumes without stale-base or duplicate launch', { timeout: 45000 }, async () => {
  const { root, repo } = seedRepo('dsh-tower-facade-scheduler-')
  configureRuntime({ spawn: { staleMs: 0 }, mode: { heartbeatMs: 100000 }, scheduler: { fallbackIntervalMs: 300000 } })
  mock.timers.enable({ apis: ['setTimeout'] })
  const subagents = fakeSubagents()
  const owner = { id: 'tower-e2e', status: 'running' }
  const agents = new Map([['tower-e2e', owner]])
  const agentsService = { get: (id) => agents.get(id), list: () => [...agents.values()] }
  // cleanup:false isolates this regression to the default-on scheduler +
  // default-on watchdog registration; cleanup has its own serialization case.
  const { tools, disposers } = makeCoreCtx({ subagents, agents: agentsService }, { cleanup: false })
  const barrier = installGitBarrier(repo)
  let spawnPromise = null
  try {
    assert.ok(runtimeState.schedulerRuntime, 'production core registration attaches the scheduler default-on')
    const exec = execFor(repo)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true, init.output)
    const planned = await script(tools, `return await tower.mission.plan({ missions: [
      { title: 'Manual facade race', scope: ['src/**'], tasks: ['work'] },
      { title: 'Deferred automatic', scope: ['docs/**'], tasks: ['work'] },
    ] })`, exec)
    assert.equal(planned.ok, true, planned.output)
    const before = await readState(repo)
    assert.equal(before.scheduler.tickSeq, 0, 'the plan commit only armed the detached tick; it has not run yet')
    const reached = barrier.arm()
    spawnPromise = script(tools, `const r = await tower.agent.spawn({ missionId: 'M1', role: 'worker' }); return JSON.stringify(r)`, exec)
    await reached
    // This is the shipped tower_script facade -> dispatchFacadeCall ->
    // withForegroundWork(agent.spawn) path, parked inside real Git provisioning.
    const prepared = await readState(repo)
    mock.timers.tick(0)
    await flushImmediate()
    const during = await readState(repo)
    assert.equal(during.revision, prepared.revision, 'the automatic scheduler tick must not advance state while the facade spawn is provisioning')
    assert.equal(during.missions.find((mission) => mission.id === 'M1').worktree ?? null, null, 'no scheduler/partial worktree record was written mid-provision')
    assert.equal(subagents.activations.length, 0, 'no automatic worker launched during the facade foreground window')
    barrier.release()
    const spawned = parseScriptJson(await spawnPromise)
    spawnPromise = null
    assert.equal(spawned.ok, true, 'the manual facade spawn succeeds without a stale-base refusal')
    assert.equal(spawned.fields.missionId, 'M1')
    assert.equal(spawned.fields.agentId, 'child-1')
    assert.equal(subagents.activations.length, 1, 'the manual facade spawn is the one and only activation inside its foreground window')
    const afterManual = await readState(repo)
    const manualAttempts = afterManual.plan.attemptLog.filter((entry) => entry.missionId === 'M1' && entry.role === 'worker')
    assert.equal(manualAttempts.length, 1)
    assert.equal(manualAttempts[0].owner, 'manual')
    assert.equal(afterManual.scheduler.attempts.filter((entry) => entry.missionId === 'M1').length, 0, 'the scheduler never claimed the manually owned node')
    // Leaving the facade foreground section re-armed the deferred scheduler
    // drain; let its real timer fire and wait for the automatic M2 work.
    mock.timers.tick(0)
    mock.timers.reset()
    const settled = await waitForReal(async () => {
      const state = await readState(repo)
      const m2 = state.missions.find((mission) => mission.id === 'M2')
      const row = state.roster.find((entry) => entry.missionId === 'M2' && entry.role === 'worker')
      return m2?.status === 'active' && row?.state === 'active' && state.plan.attemptLog.some((entry) => entry.missionId === 'M2' && entry.role === 'worker') ? state : null
    }, 15000, 'the deferred scheduler drain to auto-spawn the ready M2 node')
    assert.equal(subagents.activations.length, 2, 'only the deferred automatic action (M2) added one activation; M1 was never duplicated')
    assert.deepEqual(subagents.activations.map((activation) => activation.childId), ['child-1', 'child-2'])
    const m1Rows = settled.roster.filter((entry) => entry.missionId === 'M1' && entry.role === 'worker')
    assert.equal(m1Rows.length, 1)
    assert.equal(m1Rows[0].name, 'worker-m1')
    assert.equal(m1Rows[0].state, 'active')
    const m2Rows = settled.roster.filter((entry) => entry.missionId === 'M2' && entry.role === 'worker')
    assert.equal(m2Rows.length, 1)
    assert.equal(m2Rows[0].state, 'active')
    assert.equal(settled.missions.find((mission) => mission.id === 'M2').status, 'active')
    assert.equal(settled.scheduler.attempts.filter((entry) => entry.missionId === 'M1').length, 0, 'the scheduler never claimed or retried the manual node')
    assert.equal(settled.scheduler.attempts.filter((entry) => entry.missionId === 'M2').length, 1)
    assert.ok(settled.scheduler.tickSeq > 0, 'the deferred tick really ran after the foreground window')
    assert.equal(settled.scheduler.needsHuman.some((entry) => entry.kind === 'spawn-failed'), false, 'no automatic action failed into raw stale-base')
    const m1Worktree = settled.missions.find((mission) => mission.id === 'M1').worktree
    assert.ok(m1Worktree && fs.existsSync(m1Worktree.path), 'the manual facade checkout survives with its recorded owner')
  } finally {
    barrier.restore()
    mock.timers.reset()
    if (spawnPromise) { try { await spawnPromise } catch { /* expected in the pre-fix red ordering */ } }
    disposeCore(disposers)
    removeTemp(root)
  }
})

test('#470 facade: default-on roster-watchdog progress pass is deferred during real-timer tower_script tower.agent.spawn provisioning', { timeout: 30000 }, async () => {
  const { root, repo } = seedRepo('dsh-tower-facade-watchdog-')
  // The scheduler is disabled by supported runtime config to isolate the
  // default-on watchdog interval as the ambient writer; facade registration
  // keeps both timers installed default-on.
  configureRuntime({ scheduler: { enabled: false }, mode: { heartbeatMs: 2000 }, spawn: { staleMs: 30000 } })
  const subagents = fakeSubagents({ reportDescendants: true })
  const { tools, disposers } = makeCoreCtx({ subagents }, { cleanup: false })
  const barrier = installGitBarrier(repo)
  let spawnPromise = null
  try {
    const exec = execFor(repo)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true, init.output)
    const planned = await script(tools, `return await tower.mission.plan({ missions: [
      { title: 'Live worker', scope: ['src/**'], tasks: ['work'] },
      { title: 'Second manual facade', scope: ['docs/**'], tasks: ['work'] },
    ] })`, exec)
    assert.equal(planned.ok, true, planned.output)
    const first = parseScriptJson(await script(tools, `const r = await tower.agent.spawn({ missionId: 'M1', role: 'worker' }); return JSON.stringify(r)`, exec))
    assert.equal(first.ok, true)
    assert.equal(first.fields.agentId, 'child-1')
    const before = await readState(repo)
    assert.equal(before.roster.filter((entry) => entry.missionId === 'M1' && entry.state === 'active').length, 1)
    const reached = barrier.arm()
    spawnPromise = script(tools, `const r = await tower.agent.spawn({ missionId: 'M2', role: 'worker' }); return JSON.stringify(r)`, exec)
    // A pre-fix ambient collision may already refuse the facade spawn before
    // it reaches the Git barrier; surface that outcome instead of waiting for
    // a barrier the failed spawn will never hit.
    let early = null
    const outcome = await Promise.race([
      reached.then(() => 'reached'),
      spawnPromise.then((result) => { early = result; return 'settled' }, (error) => { early = error; return 'settled' }),
    ])
    if (outcome !== 'reached') {
      const message = early instanceof Error ? String(early.message ?? early) : String(early?.output ?? JSON.stringify(early))
      assert.fail(`the manual facade spawn settled before reaching Git provisioning under the pre-fix ordering: ${message}`)
    }
    const prepared = await readState(repo)
    const readsAtStart = subagents.catalogReads
    // More than one real heartbeat beat while the facade spawn is parked.
    await new Promise((resolve) => realSetTimeout(resolve, 2250))
    const during = await readState(repo)
    assert.equal(during.revision, prepared.revision, 'the watchdog progress pass must not advance state beside the facade foreground section')
    assert.equal(subagents.catalogReads, readsAtStart, 'the foreground section deferred the watchdog before it read the catalog or wrote progress')
    assert.equal(during.missions.find((mission) => mission.id === 'M2').worktree ?? null, null)
    barrier.release()
    const second = parseScriptJson(await spawnPromise)
    spawnPromise = null
    assert.equal(second.ok, true, 'the second manual facade spawn succeeds without a stale-base refusal')
    assert.equal(second.fields.missionId, 'M2')
    assert.equal(second.fields.agentId, 'child-2')
    assert.equal(subagents.activations.length, 2)
    const after = await readState(repo)
    assert.equal(after.missions.find((mission) => mission.id === 'M1').status, 'active')
    assert.equal(after.missions.find((mission) => mission.id === 'M2').status, 'active')
    assert.equal(after.roster.filter((entry) => entry.state === 'active' && entry.role === 'worker').length, 2)
    assert.ok(fs.existsSync(second.fields.worktree.path), 'the second manual facade checkout is recorded and present')
  } finally {
    barrier.restore()
    if (spawnPromise) { try { await spawnPromise } catch { /* expected in the pre-fix red ordering */ } }
    disposeCore(disposers)
    removeTemp(root)
  }
})

test('#470 autoMerge: a real automatic scheduler drain merges a gate-clear mission without self-deadlocking on its own background section', { timeout: 45000 }, async () => {
  const { root, repo } = seedRepo('dsh-tower-automerge-reentrant-')
  configureRuntime({
    scheduler: { enabled: true, autoMerge: true, fallbackIntervalMs: 300000 },
    review: { mode: 'off' },
    gates: { requireChecks: false, requireTests: false, requireFreshSurvey: false },
    spawn: { maxLiveWorkers: 2, staleMs: 0 },
    mode: { heartbeatMs: 100000 },
  })
  mock.timers.enable({ apis: ['setTimeout'] })
  const subagents = fakeSubagents()
  const owner = { id: 'owner-1', status: 'running' }
  const agents = new Map([['owner-1', owner]])
  const { tools, disposers } = makeCoreCtx({ subagents, agents: { get: (id) => agents.get(id), list: () => [...agents.values()] } }, { cleanup: false })
  let drainSettled = false
  try {
    const exec = execFor(repo, 'owner-1')
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true, init.output)
    const planned = await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Auto merge', scope: ['src/**', 'README.md'], tasks: ['work'] }] })`, exec)
    assert.equal(planned.ok, true, planned.output)
    const tower = await openTower(repo)
    // Fire the detached scheduler tick once so production's raw tower_spawn
    // action provisions the real worktree and records the worker activation.
    mock.timers.tick(0)
    const active = await waitForReal(async () => {
      const state = await tower.load({ persist: false })
      const row = state.roster?.find((entry) => entry.missionId === 'M1' && entry.agentId)
      return state.missions[0]?.worktree && row ? { state, row, worktree: state.missions[0].worktree.path } : null
    }, 15000, 'the scheduler auto-spawn of M1')
    assert.equal(subagents.activations.length, 1)
    fs.mkdirSync(path.join(active.worktree, 'src'), { recursive: true })
    fs.writeFileSync(path.join(active.worktree, 'src', 'auto-merge.txt'), 'auto merge work\n')
    git(active.worktree, ['add', '-A'])
    git(active.worktree, ['commit', '-m', 'M1 auto merge work'])
    const workerExec = { agent: { id: String(active.row.agentId), session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }, signal: new AbortController().signal }
    const updated = await script(tools, `const r = await tower.mission.update({ missionId: 'M1', taskDone: 'work' }); return JSON.stringify(r)`, workerExec)
    assert.equal(parseScriptJson(updated).ok, true)
    const completed = await script(tools, `const r = await tower.mission.complete({ missionId: 'M1', report: 'implemented scoped work', async: false }); return JSON.stringify(r)`, workerExec)
    assert.equal(parseScriptJson(completed).fields.mission.status, 'completed')
    let state = await tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].mergedAt, undefined, 'completion committed while the armed timer has not run')
    assert.equal(state.scheduler.pending.length, 0)
    // Real automatic drain -> tickScheduler -> raw spawn/merge actions. With
    // scheduler.autoMerge:true the merge runs through Tower.merge inside the
    // drain's own background section and must settle promptly.
    let timer = null
    const timeout = new Promise((_, reject) => {
      timer = realSetTimeout(() => reject(new Error('automatic autoMerge drain did not settle within 5000ms (self-deadlock in its own background section)')), 5000)
    })
    try {
      await Promise.race([runtimeState.schedulerRuntime.run(tower), timeout])
      drainSettled = true
    } finally {
      clearTimeout(timer)
    }
    state = await tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'merged', 'the automatic drain completed the real merge')
    assert.equal(typeof state.missions[0].mergedAt, 'number')
    assert.match(String(state.missions[0].mergedCommit), /^[0-9a-f]{40}$/, 'the real merge commit is recorded')
    assert.equal(git(repo, ['rev-parse', 'HEAD']), state.missions[0].mergedCommit, 'the merge landed on the real main checkout')
    assert.equal(state.scheduler.pending.length, 0, 'no merge intent was left stuck pending')
    assert.equal(state.scheduler.running.length, 0)
    assert.equal(state.scheduler.workflow.status, 'completed')
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.kind === 'merge-failed'), false, 'auto-merge did not fail or bypass its gate')
    // The foreground/background gate is not left wedged: a fresh foreground
    // section and a fresh automatic background section both proceed promptly.
    const foreground = await Promise.race([
      tower.withCleanupForeground(async () => 'foreground-available'),
      new Promise((_, reject) => { const id = realSetTimeout(() => reject(new Error('foreground gate stayed wedged after autoMerge')), 2000); id.unref?.() }),
    ])
    assert.equal(foreground, 'foreground-available')
    const background = await runInBackground(tower, async () => 'background-available')
    assert.deepEqual(background, { ran: true, value: 'background-available' })
  } finally {
    mock.timers.reset()
    disposeCore(disposers)
    // On the pre-fix deadlock the automatic drain still owns the repository
    // gate forever; best-effort delete keeps the red proof bounded instead of
    // spending the helper's full Windows retry budget on that test tree.
    if (drainSettled) removeTemp(root)
    else { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* best effort for the red ordering */ } }
  }
})

test('#470 foreground gate: competing background sections serialize per repository, a foreground section skips queued writers and waits only for the active one', async () => {
  const target = { root: path.join(os.tmpdir(), `dsh-tower-fg-gate-unit-${process.pid}-${Date.now()}`) }
  const order = []
  let releaseFirst
  const holdFirst = new Promise((resolve) => { releaseFirst = resolve })
  const first = runInBackground(target, async () => {
    order.push('first-start')
    await holdFirst
    order.push('first-end')
    return 'first'
  })
  let secondEntered = false
  const second = runInBackground(target, async () => {
    secondEntered = true
    order.push('second-start')
    return 'second'
  })
  await Promise.resolve()
  assert.equal(secondEntered, false, 'a second automatic writer queues behind the active background section instead of running concurrently')
  let foregroundEntered = false
  const foreground = beginForeground(target).then(() => {
    foregroundEntered = true
    order.push('foreground')
  })
  // beginForeground increments synchronously and flushes queued background
  // waiters as skipped; it waits only for the already-active section.
  const secondResult = await second
  assert.deepEqual(secondResult, { ran: false, reason: 'foreground' })
  assert.equal(secondEntered, false, 'the queued background writer never started beside the foreground section')
  await Promise.resolve()
  assert.equal(foregroundEntered, false, 'foreground waits for the active background section to settle')
  let thirdEntered = false
  const third = await runInBackground(target, async () => {
    thirdEntered = true
    return 'third'
  })
  assert.deepEqual(third, { ran: false, reason: 'foreground' })
  assert.equal(thirdEntered, false, 'a new background writer is skipped while foreground is active')
  releaseFirst()
  const firstResult = await first
  assert.deepEqual(firstResult, { ran: true, value: 'first' })
  await foreground
  assert.equal(foregroundEntered, true)
  endForeground(target)
  const fourth = await runInBackground(target, async () => {
    order.push('fourth')
    return 'fourth'
  })
  assert.deepEqual(fourth, { ran: true, value: 'fourth' })
  assert.deepEqual(order, ['first-start', 'first-end', 'foreground', 'fourth'])
})

test('#470 cleanup serialization: an automatic cleanup round queues behind another background writer and runs only after it settles', async () => {
  const root = path.join(os.tmpdir(), `dsh-tower-cleanup-gate-unit-${process.pid}-${Date.now()}`)
  const target = { root, commonDir: path.join(root, '.git') }
  const order = []
  let releaseFirst
  const holdFirst = new Promise((resolve) => { releaseFirst = resolve })
  let armed = null
  const cleanup = createCleanupRuntime(null, {
    timers: {
      setTimeout(fn) { armed = fn; return 1 },
      clearTimeout() {},
    },
    runRound: async () => {
      order.push('cleanup-start')
      return { skipped: null, results: [] }
    },
  })
  try {
    const first = runInBackground(target, async () => {
      order.push('background-start')
      await holdFirst
      order.push('background-end')
      return 'background'
    })
    assert.deepEqual(order, ['background-start'])
    cleanup.onStateCommitted(target, {})
    assert.equal(typeof armed, 'function')
    const fire = armed
    armed = null
    fire()
    await Promise.resolve()
    assert.deepEqual(order, ['background-start'], 'the cleanup round must not start beside the active scheduler/watchdog background section')
    assert.equal(cleanup.isRunning(target), true, 'the cleanup runtime holds its single-flight promise while queued')
    releaseFirst()
    assert.deepEqual(await first, { ran: true, value: 'background' })
    await cleanup.drain(target)
    assert.deepEqual(order, ['background-start', 'background-end', 'cleanup-start'], 'cleanup ran exactly once after the active background writer settled')
    assert.equal(cleanup.status(target).rounds, 1)
  } finally {
    releaseFirst()
    cleanup.dispose()
  }
})
