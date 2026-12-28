// #418: default-on auto cleanup vs foreground state writers. A foreground tool
// or background job may never lose its revision CAS to Tower's own debounced
// cleanup bookkeeping; a genuine external change still fails closed. The
// ordinary-host cleanup-off seam is explicit (`cleanup: false`) and needs no
// partial runtime object. Real temporary Git repositories and a fake clock
// drive every overlap. Run with: node --test tests/cleanup-race.test.mjs
import './helpers/ptc-stub.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import { createCleanupRuntime, CLEANUP_DEBOUNCE_MS } from '../host/cleanup-runtime.js'
import { registerTowerTools as registerRealTowerTools, registerCoreTowerTools } from '../host/tool-registry.js'
import { registerTowerTools as registerLegacyTowerTools } from './helpers/legacy-registry.mjs'
import { repoConfigPath } from '../host/config.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { createDefaultDeps } from '../adapters/default.js'
import { validateState } from '../domain/state.js'

const T0 = 1_800_000_000_000

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function fakeTimers(start = T0) {
  let current = start
  let nextId = 1
  const pending = new Map()
  const bag = {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId
      nextId += 1
      pending.set(id, { fn, at: current + ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
  }
  const tickMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    bag,
    now: () => current,
    pendingCount: () => pending.size,
    pending: () => [...pending.values()],
    async advance(ms) {
      const target = current + ms
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, entry]) => entry.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])
        if (due.length === 0) break
        const [id, entry] = due[0]
        pending.delete(id)
        current = entry.at
        entry.fn()
        await tickMicrotasks()
      }
      current = target
      await tickMicrotasks()
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeTower(name) {
  return {
    root: path.resolve(os.tmpdir(), `dsh-tower-m358-${name}`, 'repo'),
    commonDir: path.resolve(os.tmpdir(), `dsh-tower-m358-${name}`, 'repo', '.git'),
  }
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function readActivity(tower) {
  if (!fs.existsSync(tower.paths.activity)) return []
  return fs.readFileSync(tower.paths.activity, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

function branchExists(repo, branch) {
  try {
    execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function makeCtx() {
  const tools = new Map()
  const disposers = []
  const services = {
    subagents: { list: () => ['spawn'], listDescendants: async () => [], sendMessage: async () => {} },
    agentPresets: { list: async () => [] },
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose !== 'function') return () => {}
      disposers.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'ptcRuntime') return { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} }
      return services[name]
    },
    provide() {},
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
      restrict() {},
    },
    systemPrompt: { section() {} },
    emit() {},
    on() {
      return () => {}
    },
    logger: { warn() {}, debug() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools, disposers }
}

function disposeCtx(disposers) {
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      // best effort fixture teardown
    }
  }
}

async function runScript(tools, repo, code, agentId = 'tower-agent') {
  const tool = tools.get('tower_script')
  assert.ok(tool, 'real production tower_script tool is registered')
  return tool.execute({ code }, { agent: { id: agentId, session: { header: { cwd: repo } } }, signal: new AbortController().signal })
}

async function runJson(tools, repo, code, agentId = 'tower-agent') {
  const outcome = await runScript(tools, repo, code, agentId)
  assert.equal(outcome.ok, true, `${code}: ${JSON.stringify(outcome.error ?? outcome.output)}`)
  return JSON.parse(outcome.output)
}

function registerHost(ctx, deps, cleanupRuntime) {
  const options = { deps }
  if (cleanupRuntime === false) options.cleanup = false
  else if (cleanupRuntime !== undefined) options.cleanupRuntime = cleanupRuntime
  registerRealTowerTools(ctx, options)
}

function registerLegacyHost(ctx, deps, cleanupRuntime, jobs) {
  registerLegacyTowerTools(ctx, {
    deps,
    ...(cleanupRuntime === undefined ? {} : { cleanupRuntime }),
    ...(jobs === undefined ? {} : { jobs }),
  })
}

function seedRepo(prefix) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(tempRoot, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { tempRoot, repo }
}

function writeRepoConfig(repo, value) {
  const file = repoConfigPath(path.join(repo, '.git'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  return file
}

async function finishReadyMission(tower, id) {
  const provisioned = await tower.provision({ missionId: id })
  const wt = provisioned.worktree.path
  const branch = provisioned.worktree.branch
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', `${id}.txt`), `${id}\n`)
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', `${id} work`])
  await tower.mission({ id, status: 'active' })
  await tower.mission({ id, task_done: 'write file' })
  await tower.mission({ id, task_done: 'commit' })
  const agentId = `agent-${id}`
  await tower.recordSpawn({
    missionId: id,
    name: `worker-${id}`,
    role: 'worker',
    agentId,
    parentSessionId: `session-${id}`,
    cwd: wt,
    branch,
  })
  await tower.complete({ missionId: id, agentId, report: 'done' })
  await tower.submitReview({
    missionId: id,
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'cleanup race test has no independent reviewer',
  })
  return { wt, branch }
}

/**
 * Real repository: M1 is merged with a live clean worktree and branch, so an
 * automatic cleanup round stamps/removes M1 and bumps the state revision. M3 is
 * a planned mission left free for a benign authorized mutation that arms the
 * same cleanup timer through the supported host path. `deps` carries a small
 * git-port observer the race tests arm only for the measured foreground call.
 */
async function seedMergedEligible(prefix) {
  const { tempRoot, repo } = seedRepo(prefix)
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
  const deps = createDefaultDeps()
  const observer = { armed: false, fired: false, handler: null }
  const realVcs = deps.vcs
  const observe = async (args) => {
    if (!observer.armed || observer.fired) return
    // Never pause Tower's own git merge while it holds the git mutex: the
    // measured overlap is the prepare window before any Git mutation.
    if (args[0] === 'merge') return
    observer.fired = true
    if (typeof observer.handler === 'function') await observer.handler(args)
  }
  deps.vcs = {
    ...realVcs,
    git: async (cwd, args, options) => {
      const output = await realVcs.git(cwd, args, options)
      await observe(args)
      return output
    },
    tryGit: async (cwd, args, options) => {
      const output = await realVcs.tryGit(cwd, args, options)
      await observe(args)
      return output
    },
  }
  const tower = await Tower.open(repo, deps)
  await tower.init({ towerAgentId: 'tower-agent' })
  const plannedM1 = await tower.plan({ missions: [{ title: 'Cleanup eligible merged mission', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  assert.equal(plannedM1.missions[0].id, 'M1')
  const m1 = await finishReadyMission(tower, 'M1')
  const merged = await tower.merge({ missionId: 'M1', activity: {} })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  // M2 is the foreground target slot reserved for the test (ready or abandoned);
  // M3 is the planned mission a benign authorized mutation updates to arm the
  // cleanup timer through the supported host path.
  const plannedSlots = await tower.plan({
    missions: [
      { title: 'Foreground raced mission slot', scope: ['src/**'], tasks: ['write file', 'commit'] },
      { title: 'Arming timer planned mission', scope: ['src/**'], tasks: ['write file', 'commit'] },
    ],
  })
  assert.deepEqual(plannedSlots.missions.map((mission) => mission.id), ['M2', 'M3'])
  assert.equal(readState(tower).missions.find((entry) => entry.id === 'M3')?.status, 'planned')
  assert.equal(fs.existsSync(m1.wt), true, 'M1 checkout is live for the cleanup round to race')
  return { tempRoot, repo, checkoutRoot, deps, observer, tower, m1 }
}

async function armCleanupTimer(tools, repo) {
  const updated = await runJson(tools, repo, "return JSON.stringify(await tower.mission.update({ missionId: 'M3', note: 'arm the cleanup timer' }))")
  assert.equal(updated.ok, true, JSON.stringify(updated))
  assert.equal(typeof updated.fields?.revision, 'number', JSON.stringify(updated))
  const runtime = runtimeState.cleanupRuntime
  assert.ok(runtime, 'default-on cleanup runtime is mounted')
  assert.equal(runtime.status().pending, true, 'the authorized mutating call armed the fixed debounce window')
}

function cleanupTrigger(clock) {
  return async () => {
    await clock.advance(CLEANUP_DEBOUNCE_MS)
    await runtimeState.cleanupRuntime.drain()
  }
}

test('cleanup runtime foreground deferral waits for an in-flight round, defers timer-fired work and runs one coalesced round after it settles', async () => {
  const clock = fakeTimers()
  const calls = []
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    runRound: async (tower, context) => {
      calls.push({ tower, at: clock.now(), aborted: context.signal?.aborted === true })
      return { skipped: 'no-candidates' }
    },
  })
  const towerA = fakeTower('foreground-defer')
  try {
    runtime.attach(towerA)
    assert.equal(runtime.status(towerA).pending, true)
    await runtime.beginForeground(towerA)
    assert.equal(runtime.status(towerA).foreground, 1, 'foreground work is tracked per repository')
    await clock.advance(CLEANUP_DEBOUNCE_MS)
    assert.equal(calls.length, 0, 'a timer firing during foreground work starts no cleanup round')
    assert.equal(runtime.running, false)
    assert.equal(runtime.status(towerA).deferred, true, 'the fired window is remembered as deferred work')
    assert.equal(runtime.status(towerA).pending, false)
    runtime.onStateCommitted(towerA, {})
    runtime.onStateCommitted(towerA, {})
    assert.equal(calls.length, 0, 'later notifications during the same foreground section stay deferred')
    await runtime.tick(towerA)
    await runtime.drain(towerA)
    assert.equal(calls.length, 0, 'explicit tick/drain while foreground work is active never starts cleanup')
    assert.equal(runtime.status(towerA).deferred, true)

    runtime.endForeground(towerA)
    assert.equal(runtime.status(towerA).foreground, 0)
    assert.equal(runtime.status(towerA).deferred, false)
    assert.equal(runtime.status(towerA).pending, true, 'one coalesced round is re-armed after the foreground section settles')
    assert.equal(runtime.status(towerA).rounds, 0, 'nothing cleaned synchronously inside the foreground section')
    await clock.advance(CLEANUP_DEBOUNCE_MS - 1)
    assert.equal(calls.length, 0)
    await clock.advance(1)
    await runtime.drain(towerA)
    assert.equal(calls.length, 1, 'many notifications and timer windows coalesced into one round')
    assert.equal(calls[0].tower, towerA)
    assert.equal(calls[0].at, T0 + CLEANUP_DEBOUNCE_MS * 2)
    assert.equal(calls[0].aborted, false)
    assert.equal(runtime.status(towerA).rounds, 1)
    assert.equal(clock.pendingCount(), 0)
  } finally {
    runtime.dispose()
  }

  // A foreground section that starts while a cleanup round is already running
  // waits for that round to finish (including its queued rerun) before it runs;
  // notifications during the overlap coalesce into the deferred work.
  const clock2 = fakeTimers()
  const gate = deferred()
  const secondCalls = []
  const runtime2 = createCleanupRuntime(null, {
    now: clock2.now,
    timers: clock2.bag,
    runRound: async (tower) => {
      secondCalls.push(clock2.now())
      if (secondCalls.length === 1) await gate.promise
      return {}
    },
  })
  const towerB = fakeTower('foreground-inflight')
  try {
    runtime2.attach(towerB)
    await clock2.advance(CLEANUP_DEBOUNCE_MS)
    assert.equal(secondCalls.length, 1)
    assert.equal(runtime2.running, true, 'a real cleanup round is in flight when foreground work begins')
    runtime2.onStateCommitted(towerB, {})
    let entered = false
    const beginning = runtime2.beginForeground(towerB).then(() => {
      entered = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(runtime2.status(towerB).foreground, 1)
    assert.equal(entered, false, 'foreground work waits for the in-flight cleanup round to settle')
    gate.resolve()
    await beginning
    assert.equal(entered, true)
    assert.equal(runtime2.running, false)
    assert.equal(secondCalls.length, 1, 'the queued rerun did not start beside foreground work')
    assert.equal(runtime2.status(towerB).deferred, true, 'the queued rerun became deferred work for after foreground settles')
    runtime2.endForeground(towerB)
    assert.equal(runtime2.status(towerB).pending, true)
    await clock2.advance(CLEANUP_DEBOUNCE_MS)
    await runtime2.drain(towerB)
    assert.equal(secondCalls.length, 2, 'the deferred queued rerun ran once after foreground settled')
    assert.equal(secondCalls[1], T0 + CLEANUP_DEBOUNCE_MS + CLEANUP_DEBOUNCE_MS)
  } finally {
    runtime2.dispose()
  }
})

test('the supported ordinary-host cleanup-off seam needs no partial runtime, while the production entry stays default-on', async () => {
  const clock = fakeTimers()
  const first = makeCtx()
  try {
    registerRealTowerTools(first.ctx, { cleanup: false })
    assert.equal(runtimeState.cleanupRuntime, null, 'cleanup:false disables the background writer entirely')
    assert.equal(first.disposers.length >= 1, true, 'ordinary host effects are still installed')
  } finally {
    disposeCtx(first.disposers)
  }

  const second = makeCtx()
  try {
    registerRealTowerTools(second.ctx)
    assert.equal(runtimeState.cleanupRuntime, null, 'ordinary aggregate host registration defaults to cleanup off')
  } finally {
    disposeCtx(second.disposers)
  }

  const third = makeCtx()
  try {
    registerCoreTowerTools(third.ctx)
    const runtime = runtimeState.cleanupRuntime
    assert.ok(runtime && typeof runtime.beginForeground === 'function' && typeof runtime.endForeground === 'function', 'production core registration remains default-on with the real runtime')
    assert.equal(runtime.debounceMs, CLEANUP_DEBOUNCE_MS)
    assert.equal(runtime.status().pending, false, 'opening the plugin arms no timer')
  } finally {
    disposeCtx(third.disposers)
  }

  const fourth = makeCtx()
  try {
    registerRealTowerTools(fourth.ctx, { cleanupRuntime: { now: clock.now, timers: clock.bag } })
    const runtime = runtimeState.cleanupRuntime
    assert.ok(runtime && typeof runtime.beginForeground === 'function', 'explicit cleanupRuntime options opt back into the real runtime')
    assert.equal(runtime.status().pending, false)
    assert.equal(clock.pendingCount(), 0)
  } finally {
    disposeCtx(fourth.disposers)
  }
})

test('real repo + fake clock: a foreground facade merge succeeds once when the cleanup timer fires during prepare, then the deferred round cleans the eligible merged worktree', async () => {
  const clock = fakeTimers()
  const fixture = await seedMergedEligible('dsh-tower-m358-race-merge-')
  const { tempRoot, repo, deps, observer, tower, m1 } = fixture
  const m2 = await finishReadyMission(tower, 'M2')
  const { ctx, tools, disposers } = makeCtx()
  registerHost(ctx, deps, { now: clock.now, timers: clock.bag, removal: { attempts: 1, delayMs: 0 } })
  try {
    await armCleanupTimer(tools, repo)
    observer.fired = false
    observer.armed = true
    observer.handler = cleanupTrigger(clock)

    const mergeEnvelope = await runJson(tools, repo, "return JSON.stringify(await tower.mission.merge({ missionId: 'M2', async: false }))")
    assert.equal(mergeEnvelope.ok, true, `the valid foreground merge must not lose its revision CAS to Tower cleanup: ${JSON.stringify(mergeEnvelope)}`)
    const merged = mergeEnvelope.fields
    const landedTip = git(repo, ['rev-parse', 'HEAD'])
    assert.equal(merged.mergedCommit, landedTip)
    assert.ok(m2.wt, 'M2 checkout exists')
    assert.equal(fs.existsSync(m2.wt), true, 'foreground merge leaves the target worktree for later lifecycle steps')
    const afterMerge = readState(tower)
    validateState(afterMerge, tower.paths.state)
    assert.equal(afterMerge.missions.find((entry) => entry.id === 'M2').status, 'merged')
    assert.equal(afterMerge.missions.find((entry) => entry.id === 'M2').mergedCommit, landedTip)
    assert.equal(fs.existsSync(m1.wt), true, 'the cleanup round that fired during prepare was deferred, not executed')
    assert.equal(afterMerge.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
    assert.equal(runtimeState.cleanupRuntime.status(tower).rounds, 0, 'no cleanup round ran inside the foreground merge')
    assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false, 'no cleanup activity inside the foreground merge')

    // The deferred work runs after the foreground merge settles and really
    // removes/stamps the merged mission.
    await clock.advance(CLEANUP_DEBOUNCE_MS)
    await runtimeState.cleanupRuntime.drain()
    assert.equal(fs.existsSync(m1.wt), false, 'the coalesced deferred round removed the eligible merged worktree')
    assert.equal(branchExists(repo, m1.branch), false, 'safe branch -d removed the merged branch')
    const afterCleanup = readState(tower)
    validateState(afterCleanup, tower.paths.state)
    assert.equal(typeof afterCleanup.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, 'number')
    assert.equal(afterCleanup.missions.find((entry) => entry.id === 'M2').status, 'merged', 'the foreground record survives the deferred cleanup commit')
    assert.equal(runtimeState.cleanupRuntime.status(tower).rounds >= 1, true)
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.some((row) => row.missionId === 'M1' && row.outcome === 'removed'), true)
    assert.equal(cleanupRows.every((row) => typeof row.at === 'number' && row.at >= T0 + CLEANUP_DEBOUNCE_MS), true)
  } finally {
    disposeCtx(disposers)
    removeTemp(tempRoot)
  }
})

test('real repo + fake clock: a foreground teardown (legacy registered tool) succeeds once when the cleanup timer fires during prepare, while the excluded eligible worktree is cleaned afterwards', async () => {
  const clock = fakeTimers()
  const { tempRoot, repo, deps, observer, tower, m1 } = await seedMergedEligible('dsh-tower-m358-race-teardown-')
  // M2 is abandoned: teardown may remove it, default-on auto cleanup must not
  // touch it, and M1 is excluded from teardown so cleanup alone owns M1.
  const provisioned = await tower.provision({ missionId: 'M2' })
  const m2wt = provisioned.worktree.path
  const m2branch = provisioned.worktree.branch
  await tower.mission({ id: 'M2', status: 'active' })
  await tower.mission({ id: 'M2', status: 'abandoned', note: 'abandoned before teardown race' })
  assert.equal(fs.existsSync(m2wt), true)
  const { ctx, tools, disposers } = makeCtx()
  registerLegacyHost(ctx, deps, { now: clock.now, timers: clock.bag, removal: { attempts: 1, delayMs: 0 } })
  withRepoRootCwd(tools)
  try {
    await armCleanupTimer(tools, repo)
    observer.fired = false
    observer.armed = true
    observer.handler = cleanupTrigger(clock)

    const result = await tools.get('tower_teardown').execute({ repoRoot: repo, exclude: ['M1'] }, { agent: { id: 'tower-agent' } })
    assert.equal(result.ok, true, `the valid foreground teardown must not lose its revision CAS to Tower cleanup: ${JSON.stringify(result)}`)
    assert.deepEqual(result.removed, ['M2'], 'only the excluded-away teardown candidate was removed by the foreground call')
    assert.equal(fs.existsSync(m2wt), false, 'the foreground teardown really removed M2 checkout')
    assert.equal(fs.existsSync(m1.wt), true, 'M1 was excluded from teardown and the cleanup round that fired during prepare was deferred')
    const afterTeardown = readState(tower)
    validateState(afterTeardown, tower.paths.state)
    assert.equal(typeof afterTeardown.missions.find((entry) => entry.id === 'M2').worktreeRemovedAt, 'number')
    assert.equal(afterTeardown.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
    assert.equal(runtimeState.cleanupRuntime.status(tower).rounds, 0, 'no cleanup round ran inside the foreground teardown')
    assert.equal(m2branch.length > 0, true)

    await clock.advance(CLEANUP_DEBOUNCE_MS)
    await runtimeState.cleanupRuntime.drain()
    assert.equal(fs.existsSync(m1.wt), false, 'the deferred coalesced cleanup round removed the eligible M1 worktree')
    assert.equal(branchExists(repo, m1.branch), false)
    const afterCleanup = readState(tower)
    validateState(afterCleanup, tower.paths.state)
    assert.equal(typeof afterCleanup.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, 'number')
    assert.equal(typeof afterCleanup.missions.find((entry) => entry.id === 'M2').worktreeRemovedAt, 'number', 'the teardown stamp survives the deferred cleanup commit')
    assert.equal(runtimeState.cleanupRuntime.status(tower).rounds >= 1, true)
  } finally {
    disposeCtx(disposers)
    removeTemp(tempRoot)
  }
})

test('a genuine external state change during foreground teardown still fails closed stale-base and keeps the external write', async () => {
  const clock = fakeTimers()
  const { tempRoot, repo, deps, observer, tower, m1 } = await seedMergedEligible('dsh-tower-m358-race-teardown-external-')
  const provisioned = await tower.provision({ missionId: 'M2' })
  const m2wt = provisioned.worktree.path
  await tower.mission({ id: 'M2', status: 'active' })
  await tower.mission({ id: 'M2', status: 'abandoned', note: 'abandoned before external race' })
  const { ctx, tools, disposers } = makeCtx()
  registerLegacyHost(ctx, deps, { now: clock.now, timers: clock.bag, removal: { attempts: 1, delayMs: 0 } })
  withRepoRootCwd(tools)
  try {
    await armCleanupTimer(tools, repo)
    observer.fired = false
    observer.armed = true
    observer.handler = async () => {
      // A different writer is not Tower cleanup: it is never deferred and the
      // foreground teardown must fail closed instead of overwriting its state.
      const other = await Tower.open(repo, deps)
      await other.mission({ id: 'M3', note: 'genuine external write during teardown' })
    }
    let caught = null
    try {
      await tools.get('tower_teardown').execute({ repoRoot: repo, exclude: ['M1'] }, { agent: { id: 'tower-agent' } })
    } catch (error) {
      caught = error
    }
    assert.ok(caught, 'the stale foreground teardown must throw, not report success')
    assert.equal(caught.code, 'stale-base', String(caught?.message ?? caught))
    assert.equal(fs.existsSync(m2wt), true, 'the stale candidate was refused before any removal')
    assert.equal(fs.existsSync(m1.wt), true)
    const after = readState(tower)
    validateState(after, tower.paths.state)
    assert.ok(after.missions.find((entry) => entry.id === 'M3').notes.includes('genuine external write during teardown'), 'the external write is preserved')
    assert.equal(after.missions.find((entry) => entry.id === 'M2').worktreeRemovedAt, undefined, 'no partial teardown stamp was written')
    assert.equal(after.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
  } finally {
    disposeCtx(disposers)
    removeTemp(tempRoot)
  }
})

test('a genuine external state change during foreground merge prepare still refuses stale-base before any merge commit and preserves the external write', async () => {
  const clock = fakeTimers()
  const { tempRoot, repo, deps, observer, tower, m1 } = await seedMergedEligible('dsh-tower-m358-race-merge-external-')
  const m2 = await finishReadyMission(tower, 'M2')
  const { ctx, tools, disposers } = makeCtx()
  registerHost(ctx, deps, { now: clock.now, timers: clock.bag, removal: { attempts: 1, delayMs: 0 } })
  try {
    const headBefore = git(repo, ['rev-parse', 'HEAD'])
    await armCleanupTimer(tools, repo)
    observer.fired = false
    observer.armed = true
    observer.handler = async () => {
      const other = await Tower.open(repo, deps)
      await other.mission({ id: 'M3', note: 'genuine external write during merge prepare' })
    }
    const envelope = await runJson(tools, repo, "return JSON.stringify(await tower.mission.merge({ missionId: 'M2', async: false }))")
    assert.equal(envelope.ok, false, JSON.stringify(envelope))
    const result = envelope.fields
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.reconciled ?? false, false)
    assert.equal(result.mergedCommit ?? null, null)
    assert.ok((result.blockers ?? []).some((blocker) => blocker.code === 'stale-base'), JSON.stringify(result.blockers))
    assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, 'no merge commit was created for the stale plan')
    const after = readState(tower)
    validateState(after, tower.paths.state)
    assert.equal(after.mergeIntent ?? null, null, 'the pre-merge refusal recorded no intent')
    const mission = after.missions.find((entry) => entry.id === 'M2')
    assert.equal(mission.status, 'completed')
    assert.equal(mission.mergedCommit ?? null, null)
    assert.ok(after.missions.find((entry) => entry.id === 'M3').notes.includes('genuine external write during merge prepare'), 'the external write survives')
    assert.equal(fs.existsSync(m2.wt), true)
    assert.equal(fs.existsSync(m1.wt), true, 'the cleanup timer stayed deferred for the foreground merge window')
  } finally {
    disposeCtx(disposers)
    removeTemp(tempRoot)
  }
})

test('real repo + fake clock: a background durable merge job defers cleanup while it runs and settles completed, then cleanup runs afterwards', async () => {
  const clock = fakeTimers()
  const fixture = await seedMergedEligible('dsh-tower-m358-race-job-')
  const { tempRoot, repo, deps, observer, tower, m1 } = fixture
  const m2 = await finishReadyMission(tower, 'M2')
  const jobOpen = deferred()
  const { ctx, tools, disposers } = makeCtx()
  const jobs = {
    boot: 'boot-m358',
    pid: process.pid,
    isAlive: (pid) => pid === process.pid,
    openTower: async (repoRoot) => {
      await jobOpen.promise
      const fresh = await Tower.open(repoRoot, runtimeState.deps)
      runtimeState.cleanupRuntime?.attachPassive?.(fresh)
      return fresh
    },
  }
  registerLegacyHost(ctx, deps, { now: clock.now, timers: clock.bag, removal: { attempts: 1, delayMs: 0 } }, jobs)
  try {
    await armCleanupTimer(tools, repo)
    const accepted = await runJson(tools, repo, "return JSON.stringify(await tower.mission.merge({ missionId: 'M2' }))")
    assert.equal(accepted.ok, true, JSON.stringify(accepted))
    assert.equal(accepted.detached, true, JSON.stringify(accepted))
    const jobId = accepted.fields?.jobId
    assert.equal(typeof jobId, 'string', JSON.stringify(accepted))
    // Arm the measured overlap only after the foreground acceptance returned:
    // the background job now starts and must defer the pending cleanup timer
    // before its own prepare reads.
    observer.fired = false
    observer.armed = true
    observer.handler = cleanupTrigger(clock)
    jobOpen.resolve()
    await runtimeState.jobsRuntime.waitForIdle()
    const afterJob = readState(tower)
    validateState(afterJob, tower.paths.state)
    const job = afterJob.jobs.find((entry) => entry.id === jobId)
    assert.equal(job.status, 'completed', `the background merge must not fail stale-base against Tower cleanup: ${JSON.stringify(job.error ?? job.result)}`)
    const landedTip = git(repo, ['rev-parse', 'HEAD'])
    assert.equal(afterJob.missions.find((entry) => entry.id === 'M2').status, 'merged')
    assert.equal(afterJob.missions.find((entry) => entry.id === 'M2').mergedCommit, landedTip)
    assert.equal(fs.existsSync(m2.wt), true)
    assert.equal(fs.existsSync(m1.wt), true, 'cleanup was deferred while the background job ran')
    assert.equal(afterJob.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
    assert.equal(runtimeState.cleanupRuntime.status(tower).rounds, 0, 'no cleanup round ran inside the background job')
    const inbox = afterJob.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(inbox.length, 1)
    assert.match(inbox[0].subject, /completed/)

    await clock.advance(CLEANUP_DEBOUNCE_MS)
    await runtimeState.cleanupRuntime.drain()
    assert.equal(fs.existsSync(m1.wt), false, 'the coalesced post-job round removed the eligible merged worktree')
    assert.equal(branchExists(repo, m1.branch), false)
    const afterCleanup = readState(tower)
    validateState(afterCleanup, tower.paths.state)
    assert.equal(typeof afterCleanup.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, 'number')
    assert.equal(afterCleanup.jobs.find((entry) => entry.id === jobId).status, 'completed', 'the durable job settlement survives the deferred cleanup commit')
  } finally {
    disposeCtx(disposers)
    removeTemp(tempRoot)
  }
})
