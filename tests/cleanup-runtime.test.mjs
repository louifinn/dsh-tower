import './helpers/ptc-stub.mjs'
// #408: deterministic fake-clock tests for the Host cleanup runtime and
// real temporary Git repository integration tests for merged A/B automatic
// cleanup. Run with: node --test tests/cleanup-runtime.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createCleanupRuntime, CLEANUP_DEBOUNCE_MS } from '../host/cleanup-runtime.js'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from '../host/tool-registry.js'
import { configureRuntime, repoConfigPath } from '../host/config.js'
import { runtimeState } from '../host/tool-runtime.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import { worktreePath, worktreeRoot } from '../domain/integration/provision.js'
import { cleanupWorktreeRecordOwnership } from '../domain/integration/cleanup-plan.js'
import { cleanupActivityReport, buildCleanupActivity } from '../domain/integration/cleanup-activity.js'
import { validateState } from '../domain/state.js'
import { pendingWidenRequestId, recordWidenRequest } from '../domain/missions/widen.js'

const T0 = 1_800_000_000_000

/** Deterministic virtual clock + timer bag injected into the cleanup runtime. */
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
    async flush() {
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
  return { root: path.resolve(os.tmpdir(), `dsh-tower-runtime-${name}`, 'repo'), commonDir: path.resolve(os.tmpdir(), `dsh-tower-runtime-${name}`, 'repo', '.git') }
}

function logCapture() {
  const warnings = []
  return { warnings, log: { warn: (...args) => warnings.push(args.join(' ')), debug: () => {} } }
}

test('runtime debounce: fixed 250 ms window, coalescing without reset, attach idempotence and independent repos', async () => {
  const clock = fakeTimers()
  const calls = []
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    runRound: async (tower, context) => {
      calls.push({ tower, at: clock.now(), signal: context.signal?.aborted })
      return { skipped: 'no-candidates' }
    },
  })
  const towerA = fakeTower('A')
  const towerB = fakeTower('B')
  try {
    assert.equal(CLEANUP_DEBOUNCE_MS, 250)
    runtime.attach(towerA)
    assert.equal(towerA.cleanupRuntime, runtime.adapter)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.deepEqual(runtime.status(towerA).pending, true)
    assert.equal(clock.pendingCount(), 1)
    assert.deepEqual(clock.pending().map((entry) => entry.at - T0), [250], 'first trigger arms a fixed 250 ms window')

    // Repeating attach for the same Tower is idempotent; notifications inside
    // the window coalesce and never reset/extend the schedule.
    await clock.advance(100)
    runtime.attach(towerA)
    runtime.onStateCommitted(towerA, {})
    runtime.onStateCommitted(towerA, {})
    assert.equal(clock.pendingCount(), 1)
    assert.deepEqual(clock.pending().map((entry) => entry.at), [T0 + 250], 'later notifications do not move the fixed window')
    await clock.advance(149)
    assert.equal(calls.length, 0, 'no round before the window elapses')
    assert.equal(runtime.running, false)
    await clock.advance(1)
    assert.equal(calls.length, 1, 'all notifications in the window run one round')
    assert.equal(calls[0].at, T0 + 250)
    assert.equal(runtime.status(towerA).rounds, 1)
    await runtime.drain(towerA)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)

    // Different repositories own independent windows and single-flight state.
    const gateB = deferred()
    const held = []
    const runtime2 = createCleanupRuntime(null, {
      now: clock.now,
      timers: clock.bag,
      runRound: async (tower) => {
        held.push(tower)
        if (tower === towerB) await gateB.promise
        return {}
      },
    })
    runtime2.attach(towerA)
    await clock.advance(25)
    runtime2.attach(towerB)
    assert.equal(clock.pendingCount(), 2)
    await clock.advance(225)
    assert.deepEqual(held, [towerA], 'repo A fired at its own deadline; repo B still waits')
    assert.equal(runtime2.status(towerA).running, false)
    await clock.advance(25)
    assert.deepEqual(held, [towerA, towerB], 'repo B fires independently at its own deadline')
    assert.equal(runtime2.status(towerB).running, true)
    assert.equal(runtime2.isRunning(towerA), false)
    gateB.resolve()
    await runtime2.drain(towerB)
    assert.equal(runtime2.running, false)
  } finally {
    runtime.dispose()
    runtime.dispose()
  }
})

test('runtime single-flight: notifications while running only set again and converge one queued rerun', async () => {
  const clock = fakeTimers()
  const gate = deferred()
  const calls = []
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    runRound: async (tower, context) => {
      calls.push({ tower, at: clock.now(), disposed: context.disposed() })
      if (calls.length === 1) await gate.promise
      return { round: calls.length }
    },
  })
  const tower = fakeTower('single-flight')
  try {
    runtime.attach(tower)
    await clock.advance(250)
    assert.equal(calls.length, 1)
    assert.equal(runtime.running, true)
    assert.equal(runtime.isRunning(tower), true)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)

    // Many commits while the round is in flight: still max one round running,
    // no concurrent start and only the boolean queued flag.
    runtime.onStateCommitted(tower, {})
    runtime.onStateCommitted(tower, {})
    runtime.onStateCommitted(tower, {})
    assert.equal(calls.length, 1, 'no concurrent round starts')
    assert.equal(runtime.again, true)
    assert.equal(runtime.isAgain(tower), true)
    assert.equal(clock.pendingCount(), 0, 'in-flight notifications do not arm a competing timer')

    const drained = runtime.drain(tower)
    gate.resolve()
    await drained
    assert.equal(calls.length, 2, 'exactly one bounded queued rerun runs after the in-flight round')
    assert.equal(calls[1].at, T0 + 250)
    assert.equal(calls[1].disposed, false)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 2)
    assert.equal(clock.pendingCount(), 0)

    // No candidate/self-work means nothing more fires or writes.
    await clock.advance(5000)
    assert.equal(calls.length, 2)
    assert.equal(clock.pendingCount(), 0)
  } finally {
    runtime.dispose()
  }
})

test('runtime errors never escape timers, a throwing round does not loop, and timer failure never throws from attach/hook', async () => {
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  let rounds = 0
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    log,
    runRound: async () => {
      rounds += 1
      throw new Error('synthetic round failure')
    },
  })
  const tower = fakeTower('errors')
  try {
    runtime.onStateCommitted(tower, {})
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(rounds, 1)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.ok(warnings.some((line) => line.includes('synthetic round failure')))
    await clock.advance(5000)
    assert.equal(rounds, 1, 'errors are logged and never retried in a loop')
  } finally {
    runtime.dispose()
  }

  const broken = {
    setTimeout() {
      throw new Error('timer resource unavailable')
    },
    clearTimeout() {},
  }
  const { warnings: brokenWarnings, log: brokenLog } = logCapture()
  const brokenRuntime = createCleanupRuntime(null, { timers: broken, log: brokenLog, runRound: async () => ({}) })
  const t = fakeTower('broken-timers')
  try {
    assert.doesNotThrow(() => brokenRuntime.attach(t), 'attach never throws on timer failure')
    assert.doesNotThrow(() => brokenRuntime.onStateCommitted(t, {}), 'state hook never throws on timer failure')
    assert.equal(brokenRuntime.running, false)
    assert.ok(brokenWarnings.length >= 1, 'timer failure is logged')
  } finally {
    brokenRuntime.dispose()
  }
})

test('runtime dispose cancels future work, aborts in-flight signals, is idempotent and ignores later notifications', async () => {
  const clock = fakeTimers()
  const gate = deferred()
  const calls = []
  let signal
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    runRound: async (tower, context) => {
      calls.push(tower)
      signal = context.signal
      await gate.promise
      return {}
    },
  })
  const pendingTower = fakeTower('pending-dispose')
  const runningTower = fakeTower('running-dispose')
  try {
    // A pending debounce timer is cleared; the timer callback never runs.
    const pendingRuntime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, runRound: async () => { calls.push(pendingTower); return {} } })
    pendingRuntime.attach(pendingTower)
    assert.equal(clock.pendingCount(), 1)
    pendingRuntime.dispose()
    pendingRuntime.dispose()
    assert.equal(pendingRuntime.disposed, true)
    assert.equal(clock.pendingCount(), 0)
    await clock.advance(1000)
    assert.equal(calls.length, 0, 'disposed runtime has no future timer work')
    pendingRuntime.attach(pendingTower)
    pendingRuntime.onStateCommitted(pendingTower, {})
    assert.equal(clock.pendingCount(), 0, 'attach/notify after dispose arm nothing')

    // An in-flight round receives an aborted signal; late commits are ignored
    // and no queued rerun starts after dispose.
    runtime.attach(runningTower)
    await clock.advance(250)
    assert.equal(calls.length, 1)
    assert.equal(runtime.running, true)
    runtime.onStateCommitted(runningTower, {})
    assert.equal(runtime.again, true)
    runtime.dispose()
    assert.equal(runtime.disposed, true)
    assert.equal(signal.aborted, true, 'dispose aborts the in-flight round signal')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    runtime.onStateCommitted(runningTower, {})
    gate.resolve()
    await clock.flush()
    await clock.advance(1000)
    assert.equal(calls.length, 1, 'no rerun after disposal')
    assert.equal(clock.pendingCount(), 0)
  } finally {
    runtime.dispose()
  }
})

// ---------------------------------------------------------------------------
// Real temporary Git repository integration
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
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
  return { tempRoot, repo, head: git(repo, ['rev-parse', 'HEAD']) }
}

function writeRepoConfig(repo, value) {
  const file = repoConfigPath(path.join(repo, '.git'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  return file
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

/** Build a real repository with merged local A, dirty A, moved A, missing B, forge squash A, legacy no-proof and non-merged records. */
async function buildFixture(prefix = 'dsh-tower-auto-cleanup-') {
  const { tempRoot, repo, head: seedHead } = seedRepo(prefix)
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
  const tower = await Tower.open(repo)
  await tower.init({})
  const titles = ['Auto remove', 'Auto dirty', 'Auto moved', 'Auto missing', 'Auto forge', 'Auto noproof', 'Auto completed']
  const planned = await tower.plan({ missions: titles.map((title) => ({ title, kind: 'build', scope: ['src/**'] })) })
  const byTitle = Object.fromEntries(planned.missions.map((mission) => [mission.title, mission]))
  const m = {
    remove: byTitle['Auto remove'],
    dirty: byTitle['Auto dirty'],
    moved: byTitle['Auto moved'],
    missing: byTitle['Auto missing'],
    forge: byTitle['Auto forge'],
    noProof: byTitle['Auto noproof'],
    completed: byTitle['Auto completed'],
  }
  const stateBase = (await tower.load()).base
  const now = T0
  const branchFor = (key) => `tower/${m[key].id.toLowerCase()}-${key}`
  const targetFor = (key) => worktreePath(checkoutRoot, m[key].id)
  const records = {}
  const add = (key) => {
    const branch = branchFor(key)
    const target = targetFor(key)
    const start = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['worktree', 'add', '-b', branch, target, start])
    fs.writeFileSync(path.join(target, `${key}.txt`), `${key} work\n`)
    git(target, ['add', '-A'])
    git(target, ['commit', '-m', `commit ${branch}`])
    records[key] = { branch, target, start, tip: git(target, ['rev-parse', 'HEAD']) }
    return records[key]
  }
  const mergeNoFf = (key) => {
    const record = records[key]
    git(repo, ['merge', '--no-ff', record.branch, '-m', `merge ${record.branch}`])
    record.mergeSha = git(repo, ['rev-parse', 'HEAD'])
    return record
  }
  const worktreeRecord = (record) => ({ path: record.target, branch: record.branch, baseCommit: record.start, createdAt: now })

  add('remove')
  mergeNoFf('remove')

  add('dirty')
  mergeNoFf('dirty')
  fs.writeFileSync(path.join(records.dirty.target, 'untracked-dirty.txt'), 'uncommitted\n')

  add('moved')
  mergeNoFf('moved')
  fs.writeFileSync(path.join(records.moved.target, 'after-merge.txt'), 'later commit\n')
  git(records.moved.target, ['add', '-A'])
  git(records.moved.target, ['commit', '-m', 'after merge'])
  records.moved.movedHead = git(records.moved.target, ['rev-parse', 'HEAD'])

  const missingTarget = worktreePath(checkoutRoot, m.missing.id)
  records.missing = { branch: branchFor('missing'), target: missingTarget, start: seedHead }

  add('forge')
  records.forge.mergeSha = null
  git(repo, ['merge', '--squash', records.forge.branch])
  git(repo, ['commit', '-m', `squash ${records.forge.branch}`])
  records.forge.squashed = git(repo, ['rev-parse', 'HEAD'])

  add('noProof')

  add('completed')

  editState(tower, (state) => {
    state.towerAgentId = 'tower-agent'
    const mission = (key) => state.missions.find((entry) => entry.id === m[key].id)
    const setMerged = (key, extra = {}) => {
      const record = records[key]
      Object.assign(mission(key), {
        status: 'merged',
        mergedCommit: record.mergeSha,
        mergedAt: now,
        updatedAt: now,
        worktree: worktreeRecord(record),
        ...extra,
      })
    }
    setMerged('remove')
    setMerged('dirty')
    setMerged('moved')
    Object.assign(mission('missing'), {
      status: 'merged',
      mergedCommit: seedHead,
      mergedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(records.missing),
    })
    Object.assign(mission('forge'), {
      status: 'merged',
      mergedCommit: records.forge.squashed,
      mergedAt: now,
      updatedAt: now,
      landing: 'pr',
      landingOrigin: 'pr-external',
      pr: {
        provider: 'github',
        repo: 'owner/repo',
        number: 77,
        url: 'https://github.com/owner/repo/pull/77',
        headSha: records.forge.tip,
        baseRef: stateBase,
        state: 'merged',
        mergedCommit: records.forge.squashed,
        mergedAt: now,
      },
      worktree: worktreeRecord(records.forge),
    })
    Object.assign(mission('noProof'), {
      status: 'merged',
      mergedCommit: seedHead,
      mergedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(records.noProof),
    })
    Object.assign(mission('completed'), {
      status: 'completed',
      updatedAt: now,
      worktree: worktreeRecord(records.completed),
    })
  })
  await tower.load()
  assert.equal(teardownWorktreeRoot(tower), path.resolve(checkoutRoot))
  return { tempRoot, repo, tower, seedHead, stateBase, checkoutRoot: path.resolve(checkoutRoot), records, m }
}

function editState(tower, mutate) {
  const state = readState(tower)
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
}

test('real repo automatic cleanup: merged A removed + branch -d, missing B reconciled, forge squash branch retained truthfully, keep rows byte-unchanged, second round no self-work', async () => {
  const fixture = await buildFixture()
  const { tower, repo, checkoutRoot, records, m, tempRoot } = fixture
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    log,
    removal: { attempts: 1, delayMs: 0 },
  })
  try {
    configureRuntime({})
    // Baseline snapshot of records that must stay untouched.
    const dirtyStatusBefore = git(records.dirty.target, ['--no-optional-locks', 'status', '--porcelain'])
    const movedHeadBefore = git(records.moved.target, ['rev-parse', 'HEAD'])
    const noProofHeadBefore = git(records.noProof.target, ['rev-parse', 'HEAD'])
    const completedHeadBefore = git(records.completed.target, ['rev-parse', 'HEAD'])
    const beforeState = readState(tower)
    const beforeActivity = readActivity(tower)

    // Attach arms the initial round; no work happens synchronously inside attach.
    runtime.attach(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.status(tower).pending, true)
    assert.equal(clock.pendingCount(), 1)
    assert.equal(fs.existsSync(records.remove.target), true, 'attach only schedules; nothing deleted synchronously')

    await clock.advance(249)
    assert.equal(fs.existsSync(records.remove.target), true, 'still inside the 250 ms window')
    await clock.advance(1)
    await runtime.drain(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0, 'one self-triggered rerun converged with no further timer')
    assert.equal(runtime.status(tower).rounds, 2, 'success state commit queued exactly one rerun, which found no candidates')
    assert.equal(warnings.length, 0, warnings.join('\n'))

    // A live clean local merge: worktree gone, unregistered, branch deleted with -d.
    assert.equal(fs.existsSync(records.remove.target), false)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).includes(path.resolve(records.remove.target).replace(/\\/g, '/')), false)
    assert.equal(branchExists(repo, records.remove.branch), false, 'merged branch removed with safe git branch -d')

    // B missing record: stamped reconciled and its merged branch deleted.
    assert.equal(fs.existsSync(records.missing.target), false)
    assert.equal(branchExists(repo, records.missing.branch), false)

    // Forge squash: PR observed headSha proves the tip, so worktree removal is
    // authorized; the branch tip is not an ancestor of main, so -d refuses and
    // the branch is retained with a truthful error while top-level is removed.
    assert.equal(fs.existsSync(records.forge.target), false, 'forge squash proof authorized removal of a clean observed-tip worktree')
    assert.equal(branchExists(repo, records.forge.branch), true, 'forge squash branch is retained; never -D')

    // Hazards kept untouched, no state stamp no activity.
    assert.equal(fs.existsSync(records.dirty.target), true)
    assert.equal(git(records.dirty.target, ['--no-optional-locks', 'status', '--porcelain']), dirtyStatusBefore)
    assert.equal(fs.existsSync(records.moved.target), true)
    assert.equal(git(records.moved.target, ['rev-parse', 'HEAD']), movedHeadBefore)
    assert.equal(fs.existsSync(records.noProof.target), true)
    assert.equal(git(records.noProof.target, ['rev-parse', 'HEAD']), noProofHeadBefore)
    assert.equal(fs.existsSync(records.completed.target), true)
    assert.equal(git(records.completed.target, ['rev-parse', 'HEAD']), completedHeadBefore)
    assert.deepEqual(git(repo, ['status', '--porcelain']), '', 'main checkout clean after merges')

    const after = readState(tower)
    const mission = (key) => after.missions.find((entry) => entry.id === m[key].id)
    for (const key of ['remove', 'missing', 'forge']) {
      assert.equal(typeof mission(key).worktreeRemovedAt, 'number', `${key} stamped with the injected clock`)
      assert.equal(mission(key).worktreeRemovedAt, T0 + 250)
      assert.equal(mission(key).updatedAt, T0 + 250)
    }
    assert.equal(mission('forge').branchDeleteError !== undefined, true, 'refused branch deletion is recorded on the mission')
    assert.match(mission('forge').branchDeleteError, /not fully merged|is not fully merged/i)
    assert.equal(mission('remove').branchDeleteError, undefined)
    assert.equal(mission('missing').branchDeleteError, undefined)
    for (const key of ['dirty', 'moved', 'noProof', 'completed']) assert.equal(mission(key).worktreeRemovedAt, undefined, `${key} kept without stamp`)
    assert.equal(after.revision, beforeState.revision + 3, 'three real successes = three state commits; the empty rerun writes nothing')

    // Activity: exactly one cleanup row per actual success, no keep rows.
    const newRows = readActivity(tower).slice(beforeActivity.length)
    const cleanupRows = newRows.filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 3)
    const byMission = Object.fromEntries(cleanupRows.map((row) => [row.missionId, row]))
    const removedRow = byMission[m.remove.id]
    assert.equal(removedRow.category, 'worktree')
    assert.equal(removedRow.outcome, 'removed')
    assert.equal(removedRow.path, path.resolve(records.remove.target))
    assert.equal(removedRow.at, T0 + 250)
    assert.equal(typeof removedRow.text, 'string')
    assert.ok(removedRow.text.length > 0)
    assert.deepEqual(removedRow.branch, { name: records.remove.branch, outcome: 'deleted' })
    const reconciledRow = byMission[m.missing.id]
    assert.equal(reconciledRow.outcome, 'reconciled')
    assert.equal(reconciledRow.path, path.resolve(records.missing.target))
    assert.deepEqual(reconciledRow.branch, { name: records.missing.branch, outcome: 'deleted' })
    const forgeRow = byMission[m.forge.id]
    assert.equal(forgeRow.outcome, 'removed', 'top-level removed even when branch is retained')
    assert.equal(forgeRow.branch.name, records.forge.branch)
    assert.equal(forgeRow.branch.outcome, 'retained')
    assert.equal(typeof forgeRow.branch.error, 'string')
    assert.equal(forgeRow.reason, undefined, 'success rows do not carry a failure reason')
    for (const key of ['dirty', 'moved', 'noProof', 'completed']) assert.equal(byMission[m[key].id], undefined, `no cleanup activity for kept ${key}`)
    // No teardown rows / no archive mutations from auto cleanup.
    assert.equal(newRows.some((row) => row.type === 'teardown'), false)

    // Read-only cleanup view reports the bounded tail and real outcomes while
    // remaining unchanged by the read itself.
    configureRuntime({})
    const { tools, disposers } = makeCtxWithClock(clock)
    try {
      const result = await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))')
      assert.equal(result.ok, true, JSON.stringify(result.error ?? result.output))
      const parsed = JSON.parse(result.output)
      assert.equal(parsed.activity.available, true)
      assert.equal(parsed.activity.truncated, false)
      assert.equal(parsed.activity.totals.removed, 2)
      assert.equal(parsed.activity.totals.reconciled, 1)
      assert.equal(parsed.activity.totals.failed, 0)
      assert.deepEqual(parsed.activity.branches, { deleted: 2, retained: 1 })
      assert.equal(parsed.activity.events.length, 3)
      assert.deepEqual(parsed.activity.events.map((event) => event.outcome), ['removed', 'reconciled', 'removed'])
      assert.equal(parsed.inventory.worktrees.count, 4, 'only dirty/moved/no-proof/completed remain recorded')
      const stateAfterRead = readState(tower)
      assert.deepEqual(stateAfterRead, after, 'repo.cleanup read changes no state')
      assert.equal(readActivity(tower).length, beforeActivity.length + newRows.length, 'repo.cleanup read appends no activity')
    } finally {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* best effort */ }
      }
    }
    configureRuntime({})
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

/** Build a small real repository with one or more merged, clean local A worktrees. */
async function buildSimpleFixture(prefix, options = {}) {
  const count = options.count ?? 1
  const plannedCount = count + (options.extraPlanned ? 1 : 0)
  const { tempRoot, repo, head: seedHead } = seedRepo(prefix)
  let checkoutRoot = options.defaultRoot === true ? null : path.join(tempRoot, 'checkouts')
  if (checkoutRoot !== null) fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, {
    worktrees: {
      ...(checkoutRoot !== null ? { root: checkoutRoot } : {}),
      ...(options.autoCleanup ? { autoCleanup: options.autoCleanup } : {}),
    },
  })
  const tower = await Tower.open(repo)
  if (checkoutRoot === null) {
    checkoutRoot = path.resolve(worktreeRoot({ repoRoot: tower.root, commonDirHash: tower.deps.ids.shortHash(tower.commonDir) }))
    fs.mkdirSync(checkoutRoot, { recursive: true })
  }
  await tower.init({})
  const planned = await tower.plan({ missions: Array.from({ length: plannedCount }, (_, index) => ({ title: `Auto simple ${index + 1}`, kind: 'build', scope: ['src/**'] })) })
  const missions = planned.missions
  const records = []
  for (let index = 0; index < count; index += 1) {
    const mission = missions[index]
    const branch = `tower/${mission.id.toLowerCase()}-auto`
    const target = worktreePath(checkoutRoot, mission.id)
    const start = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['worktree', 'add', '-b', branch, target, start])
    fs.writeFileSync(path.join(target, `auto-${index}.txt`), `auto ${index}\n`)
    git(target, ['add', '-A'])
    git(target, ['commit', '-m', `commit ${branch}`])
    const tip = git(target, ['rev-parse', 'HEAD'])
    git(repo, ['merge', '--no-ff', branch, '-m', `merge ${branch}`])
    const mergeSha = git(repo, ['rev-parse', 'HEAD'])
    records.push({ mission, branch, target, start, tip, mergeSha })
  }
  const now = T0
  editState(tower, (state) => {
    state.towerAgentId = options.ownerId ?? 'tower-agent'
    for (const record of records) {
      const mission = state.missions.find((entry) => entry.id === record.mission.id)
      Object.assign(mission, {
        status: 'merged',
        mergedCommit: record.mergeSha,
        mergedAt: now,
        updatedAt: now,
        worktree: { path: record.target, branch: record.branch, baseCommit: record.start, createdAt: now },
      })
    }
    if (options.pendingWiden && missions.length > count) {
      const target = state.missions.find((entry) => entry.id === missions[count].id)
      recordWidenRequest({
        mission: target,
        state,
        input: { scope: ['README.md'], reason: 'preview the widen before approval' },
        actor: { name: 'worker-auto', role: 'worker' },
        now,
      })
    }
    if (options.withWorker && records.length > 0) {
      const workerMissionId = options.workerMission === 'planned' && missions.length > count ? missions[count].id : records[0].mission.id
      state.roster = [
        ...(Array.isArray(state.roster) ? state.roster : []),
        {
          name: 'worker-auto',
          role: 'worker',
          agentId: 'agent-worker-auto',
          missionId: workerMissionId,
          parentSessionId: 'tower-agent',
          expectedCommonDir: tower.commonDir,
          state: 'inactive',
        },
      ]
    }
  })
  await tower.load()
  assert.equal(teardownWorktreeRoot(tower), path.resolve(checkoutRoot))
  return { tempRoot, repo, tower, seedHead, checkoutRoot: path.resolve(checkoutRoot), records, missions }
}

async function commitOrdinaryState(tower, at) {
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.revision += 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

test('real repo failure accounting: physical refusal appends one failed cleanup row, writes no state, never self-triggers, and a later normal state commit retries successfully', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-fail-')
  const { tower, repo, records, tempRoot } = fixture
  const [record] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realGit = tower.git.bind(tower)
  let refuse = true
  let removeAttempts = 0
  tower.git = async (cwd, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && cwd === tower.root && args.includes(record.target)) {
      removeAttempts += 1
      if (refuse) throw Object.assign(new Error('fatal: synthetic worktree removal refusal'), { name: 'GitError', code: 128 })
    }
    return realGit(cwd, args, opts)
  }
  try {
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeAttempts, 1, 'one bounded physical attempt when the injected helper seam uses one attempt')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 1, 'a failed removal writes no state, so its hook never queues a rerun')
    assert.equal(clock.pendingCount(), 0, 'failure arms no retry timer')
    assert.equal(fs.existsSync(record.target), true, 'the refused worktree is kept')
    assert.equal(branchExists(repo, record.branch), true, 'no branch command runs when the removal failed')
    assert.deepEqual(readState(tower), stateBefore, 'state bytes and revision are unchanged on failure')
    const failedRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(failedRows.length, 1, 'exactly one failed cleanup row for the real attempt; no kept rows')
    const row = failedRows[0]
    assert.equal(row.outcome, 'failed')
    assert.equal(row.category, 'worktree')
    assert.equal(row.missionId, record.mission.id)
    assert.equal(row.path, path.resolve(record.target))
    assert.equal(row.reason, 'removal-refused')
    assert.match(row.error, /synthetic worktree removal refusal/)
    assert.equal(row.branch, undefined, 'no branch annotation on a failed removal')
    assert.equal(typeof row.text, 'string')
    assert.equal(row.at, T0 + 250)

    // Still no self-triggered retry after more virtual time.
    await clock.advance(10_000)
    assert.equal(removeAttempts, 1)
    assert.equal(runtime.status(tower).rounds, 1)

    // A later ordinary committed state write is the normal trigger that retries.
    refuse = false
    await commitOrdinaryState(tower, clock.now())
    assert.equal(runtime.status(tower).pending, true)
    assert.equal(runtime.status(tower).rounds, 1)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeAttempts, 2)
    assert.equal(fs.existsSync(record.target), false)
    assert.equal(branchExists(repo, record.branch), false)
    const stateAfter = readState(tower)
    const mission = stateAfter.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(typeof mission.worktreeRemovedAt, 'number')
    assert.equal(mission.worktreeRemovedAt, clock.now())
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.mission.id)
    assert.deepEqual(cleanupRows.map((entry) => entry.outcome), ['failed', 'removed'], 'one failed row per actual failure and one removed row for the later real success')
    assert.equal(cleanupRows[1].branch.outcome, 'deleted')
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    tower.git = realGit
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo failure independence: a failing candidate does not stop an independent eligible sibling; the ordinary retry round converges both', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-siblings-', { count: 2 })
  const { tower, repo, records, tempRoot } = fixture
  const [first, second] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realGit = tower.git.bind(tower)
  let firstAttempts = 0
  tower.git = async (cwd, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && cwd === tower.root && args.includes(first.target)) {
      firstAttempts += 1
      if (firstAttempts === 1) throw Object.assign(new Error('fatal: transient synthetic refusal'), { name: 'GitError', code: 128 })
    }
    return realGit(cwd, args, opts)
  }
  try {
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    // First candidate failed once; second candidate succeeded and its state
    // commit queued the ordinary rerun, which retried the still-eligible first
    // candidate and converged. No failure-started timer or concurrent round.
    assert.equal(firstAttempts, 2, 'failed candidate retried only in the rerun caused by the sibling real state commit')
    assert.equal(fs.existsSync(first.target), false)
    assert.equal(fs.existsSync(second.target), false)
    assert.equal(branchExists(repo, first.branch), false)
    assert.equal(branchExists(repo, second.branch), false)
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    const firstRows = cleanupRows.filter((row) => row.missionId === first.mission.id)
    assert.deepEqual(firstRows.map((row) => row.outcome), ['failed', 'removed'], 'the failure is recorded truthfully and the later success separately')
    assert.equal(firstRows[0].reason, 'removal-refused')
    assert.equal(cleanupRows.filter((row) => row.missionId === second.mission.id).length, 1)
    assert.equal(cleanupRows.filter((row) => row.missionId === second.mission.id)[0].outcome, 'removed')
    // Round 1: first fails, second succeeds (its hook sets again). Round 2
    // (the queued rerun): first succeeds (its hook sets again). Round 3: no
    // candidates, no writes; the chain closes. Single-flight throughout.
    assert.equal(runtime.status(tower).rounds, 3)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    tower.git = realGit
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('disabled master does nothing (no locks/writes/activity) while explicit manual teardown keeps its semantics', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-disabled-', { autoCleanup: { enabled: false } })
  const { tower, repo, records, tempRoot } = fixture
  const [record] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
  const store = tower.deps.store
  const counts = { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }
  const countedStore = Object.assign({}, store, {
    withGitLock: async (...args) => {
      counts.gitLock += 1
      return store.withGitLock(...args)
    },
    withLock: async (...args) => {
      counts.stateLock += 1
      return store.withLock(...args)
    },
  })
  tower.deps.store = countedStore
  const realWrite = tower.writeState.bind(tower)
  const realActivity = tower.appendActivity.bind(tower)
  tower.writeState = async (...args) => {
    counts.writeState += 1
    return realWrite(...args)
  }
  tower.appendActivity = async (...args) => {
    counts.appendActivity += 1
    return realActivity(...args)
  }
  try {
    assert.equal(tower.config.worktrees.autoCleanup.enabled, false)
    const stateBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBytes = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(runtime.status(tower).rounds, 1, 'the debounce fired once, but the round was a master-disabled no-op')
    assert.deepEqual(counts, { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }, 'disabled master takes no lock and performs no write/activity')
    assert.equal(clock.pendingCount(), 0, 'disabled no-op arms no retry')
    assert.equal(fs.existsSync(record.target), true)
    assert.equal(branchExists(repo, record.branch), true)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes, 'state bytes unchanged')
    const activityNow = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    assert.equal(activityNow, activityBytes, 'no activity row for disabled cleanup')
    assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false)
    runtime.dispose()

    // Restore the raw methods and verify explicit manual teardown is unchanged
    // by the auto-cleanup master switch.
    tower.deps.store = store
    tower.writeState = realWrite
    tower.appendActivity = realActivity
    const manual = await tower.teardown({ activity: {} })
    assert.equal(manual.ok, true, JSON.stringify(manual))
    assert.ok(manual.removed.includes(record.mission.id))
    assert.equal(fs.existsSync(record.target), false, 'manual teardown still removes the worktree when auto cleanup is disabled')
    assert.equal(branchExists(repo, record.branch), false, 'manual teardown keeps its safe branch deletion')
    const mission = readState(tower).missions.find((entry) => entry.id === record.mission.id)
    assert.equal(typeof mission.worktreeRemovedAt, 'number')
    assert.equal(readActivity(tower).some((row) => row.type === 'teardown' && row.missionId === record.mission.id), true)
    assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false, 'manual teardown never turns into automatic cleanup activity')
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    tower.deps.store = store
    tower.writeState = realWrite
    tower.appendActivity = realActivity
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('crash-after-delete reconciliation: state commit fails after physical deletion, no stamp/activity, a fresh runtime attach on persisted state reconciles via B without deleting again', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-crash-')
  const { tower, repo, records, tempRoot } = fixture
  const [record] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime1 = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realWrite = tower.writeState.bind(tower)
  let failCommit = true
  let failedCommitAttempts = 0
  tower.writeState = async (state, held) => {
    if (failCommit && Array.isArray(state?.missions) && state.missions.some((entry) => entry.id === record.mission.id && entry.worktreeRemovedAt !== undefined)) {
      failedCommitAttempts += 1
      failCommit = false
      throw Object.assign(new Error('simulated state-io failure after deletion'), { code: 'state-io-failed' })
    }
    return realWrite(state, held)
  }
  try {
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime1.attach(tower)
    await clock.advance(250)
    await runtime1.drain(tower)
    assert.equal(failedCommitAttempts, 1)
    assert.equal(fs.existsSync(record.target), false, 'the physical deletion really happened')
    assert.equal(branchExists(repo, record.branch), false, 'branch -d cleaned the merged branch in the Git phase')
    assert.deepEqual(readState(tower), stateBefore, 'state is still the committed pre-deletion authority; no stamp, no revision')
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 0, 'no success event before a successful state commit')
    assert.equal(runtime1.running, false)
    assert.equal(runtime1.again, false)
    assert.equal(runtime1.status(tower).rounds, 1, 'a failed state commit does not schedule anything')
    assert.equal(clock.pendingCount(), 0)
    assert.ok(warnings.some((line) => line.includes('state commit failed')), warnings.join('\n'))
    runtime1.dispose()

    // Simulated process restart: a new runtime has no in-memory pending
    // outbox; attach alone derives category B from persisted state + Git.
    tower.writeState = realWrite
    const realGit = tower.git.bind(tower)
    let removeCallsAfterRestart = 0
    tower.git = async (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') removeCallsAfterRestart += 1
      return realGit(cwd, args, opts)
    }
    const runtime2 = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    try {
      runtime2.attach(tower)
      await clock.advance(250)
      await runtime2.drain(tower)
      assert.equal(removeCallsAfterRestart, 0, 'B reconciliation never calls worktree removal again')
      const after = readState(tower)
      const mission = after.missions.find((entry) => entry.id === record.mission.id)
      assert.equal(typeof mission.worktreeRemovedAt, 'number')
      assert.equal(mission.worktreeRemovedAt, T0 + 500, 'reconcile uses the fresh runtime clock')
      assert.equal(mission.updatedAt, T0 + 500)
      assert.equal(mission.branchDeleteError, undefined, 'the already-absent branch reports deleted without a stale error')
      assert.equal(after.revision, stateBefore.revision + 1)
      const cleanupRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
      assert.equal(cleanupRows.length, 1, 'the later normal attach appends exactly one reconciled event; no double delete or duplicate success')
      assert.equal(cleanupRows[0].outcome, 'reconciled')
      assert.equal(cleanupRows[0].missionId, record.mission.id)
      assert.equal(cleanupRows[0].at, T0 + 500)
      assert.deepEqual(cleanupRows[0].branch, { name: record.branch, outcome: 'deleted' })
      assert.equal(runtime2.running, false)
      assert.equal(runtime2.again, false)
      assert.equal(clock.pendingCount(), 0)
    } finally {
      tower.git = realGit
      runtime2.dispose()
    }
  } finally {
    tower.writeState = realWrite
    runtime1.dispose()
    removeTemp(tempRoot)
  }
})

test('stale preview is revalidated under Git authority: a worktree made dirty after the shortlist is kept without state or activity', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-stale-')
  const { tower, records, tempRoot } = fixture
  const [record] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const store = tower.deps.store
  let dirtied = 0
  let gitLockCalls = 0
  const instrumentedStore = Object.assign({}, store, {
    withGitLock: async (paths, fn, options) => {
      gitLockCalls += 1
      if (dirtied === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'auto-cleanup') {
        dirtied += 1
        // The initial read-only shortlist outside the lock saw a clean tree.
        // This simulates a concurrent edit landing before the Git operation
        // right is acquired; only a fresh revalidation can catch it.
        fs.writeFileSync(path.join(record.target, 'late-dirty.txt'), 'changed after preview\n')
      }
      return store.withGitLock(paths, fn, options)
    },
  })
  tower.deps.store = instrumentedStore
  try {
    const stateBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBytes = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(gitLockCalls, 1, 'the shortlist saw one candidate and acquired Git authority once to revalidate it')
    assert.equal(dirtied, 1)
    assert.equal(fs.existsSync(record.target), true, 'the newly dirty worktree must never be force-removed')
    assert.equal(fs.existsSync(path.join(record.target, 'late-dirty.txt')), true)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes, 'pure keep writes no state')
    const activityNow = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    assert.equal(activityNow, activityBytes, 'pure keep appends no cleanup activity')
    assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false)
    const mission = readState(tower).missions.find((entry) => entry.id === record.mission.id)
    assert.equal(mission.worktreeRemovedAt, undefined)
    assert.equal(runtime.status(tower).rounds, 1, 'a stale candidate is a pure keep; no rerun or retry is queued')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    tower.deps.store = store
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('post-removal state commit rechecks ownership: a record reassigned before the state lock is never overwritten with the old result', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-reassign-')
  const { tower, checkoutRoot, records, tempRoot } = fixture
  const [record] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realWithStateLock = tower.withStateLock.bind(tower)
  let reassigned = 0
  const beforeRevision = readState(tower).revision
  tower.withStateLock = async (fn, options) => {
    if (reassigned === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'state-lock') {
      reassigned += 1
      // Simulate a competing owner committing while the Git right was held:
      // the record now names a different live worktree path. The old physical
      // result must not be stamped onto the reassigned record.
      const disk = readState(tower)
      const mission = disk.missions.find((entry) => entry.id === record.mission.id)
      mission.worktree.path = path.join(checkoutRoot, `reassigned-${mission.id}`)
      mission.updatedAt = clock.now()
      disk.revision += 1
      disk.updatedAt = clock.now()
      validateState(disk, tower.paths.state)
      fs.writeFileSync(tower.paths.state, `${JSON.stringify(disk, null, 2)}\n`)
    }
    return realWithStateLock(fn, options)
  }
  try {
    const activityBefore = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(reassigned, 1)
    assert.equal(fs.existsSync(record.target), false, 'the physical deletion authorized for the old owner already happened')
    const after = readState(tower)
    const mission = after.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(mission.worktreeRemovedAt, undefined, 'the reassigned record is not stamped with the old result')
    assert.equal(mission.worktree.path, path.join(checkoutRoot, `reassigned-${mission.id}`))
    assert.equal(after.revision, beforeRevision + 1, 'only the competing owner revision is on disk; cleanup wrote nothing')
    const cleanupRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 0, 'no success event when the original ownership did not hold at commit time')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 1)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    tower.withStateLock = realWithStateLock
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('pure record ownership and cleanup activity report: reservations/duplicates/changed records refused; bounded tail truncation never infers hidden history', () => {
  const root = path.resolve(os.tmpdir(), 'dsh-tower-ownership-pure', 'checkouts')
  const canonicalRoot = root
  const target = path.join(root, 'M1')
  const mission = { id: 'M1', status: 'merged', worktree: { path: target, branch: 'tower/m1' } }
  const lowerKey = (value) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value))
  const baseInput = { missionId: 'M1', expectedPath: target, expectedBranch: 'tower/m1', targetKey: lowerKey(target), root: path.resolve(root), canonicalRoot: path.resolve(canonicalRoot) }
  assert.equal(cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [mission] } }).ok, true)
  // A new reservation of the recorded path denies the write.
  assert.deepEqual(
    cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [mission] }, reservedKeys: [lowerKey(target)] }),
    { ok: false, reason: 'ownership-unclear' },
  )
  // A new reservation expressed in the canonical root's keys also denies the
  // write even when the recorded lexical spelling differs.
  const alias = { id: 'M2', status: 'active', worktree: { path: path.join(root, 'alias-m1'), branch: 'tower/m2' } }
  assert.equal(
    cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [mission, alias] }, reservedKeys: [lowerKey(target)] }).ok,
    false,
  )
  // Duplicate/other state claim of the same recorded path is ownership-unclear.
  const duplicate = { id: 'M2', status: 'completed', worktree: { path: target, branch: 'tower/m2' } }
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [mission, duplicate] } }), { ok: false, reason: 'ownership-unclear' })
  // Changed path/branch, stamped-removed, missing or unknown root are refused.
  const changed = { ...mission, worktree: { ...mission.worktree, branch: 'tower/other' } }
  assert.equal(cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [changed] } }).ok, false)
  assert.equal(cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [{ ...mission, worktreeRemovedAt: 1 }] } }).ok, false)
  assert.equal(cleanupWorktreeRecordOwnership({ ...baseInput, state: { missions: [{ ...mission, id: 'M9' }] } }).ok, false)
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...baseInput, canonicalRoot: null, state: { missions: [mission] } }), { ok: false, reason: 'root-unavailable' })

  // Pure activity row shape and bounded window projection.
  const failed = buildCleanupActivity({ at: 10, text: 'failed removal', category: 'worktree', missionId: 'M1', path: target, outcome: 'failed', reason: 'removal-failed', error: 'x'.repeat(600), branch: { name: 'tower/m1', outcome: 'retained', error: 'should not annotate failure' } })
  assert.equal(failed.type, 'cleanup')
  assert.equal(failed.outcome, 'failed')
  assert.equal(failed.reason, 'removal-failed')
  assert.equal(failed.error.length, 400, 'raw errors are bounded')
  assert.equal(Object.hasOwn(failed, 'branch'), false, 'failed attempts carry no branch note')
  const retained = buildCleanupActivity({ at: 11, text: 'removed', category: 'worktree', missionId: 'M2', path: target, outcome: 'removed', branch: { name: 'tower/m2', outcome: 'retained', error: 'not merged' } })
  assert.deepEqual(retained.branch, { name: 'tower/m2', outcome: 'retained', error: 'not merged' })
  assert.equal(retained.reason, undefined, 'success rows omit failure reason')

  // Old event sits before the bounded window; later fillers push it out.
  const oldEvent = buildCleanupActivity({ at: 1, text: 'old removed', category: 'worktree', missionId: 'MOLD', path: target, outcome: 'removed', branch: { name: 'old', outcome: 'deleted' } })
  const filler = Array.from({ length: 250 }, (_, index) => ({ at: 2 + index, type: 'lock-holds', text: 'filler' }))
  const recentFailed = buildCleanupActivity({ at: 900, text: 'recent failed', category: 'worktree', missionId: 'M1', path: target, outcome: 'failed', reason: 'removal-refused', error: 'fatal: refused' })
  const recentReconciled = buildCleanupActivity({ at: 901, text: 'recent reconciled', category: 'worktree', missionId: 'M3', path: target, outcome: 'reconciled', branch: { name: 'tower/m3', outcome: 'deleted' } })
  const rows = [oldEvent, ...filler, recentFailed, recentReconciled]
  const bounded = cleanupActivityReport(rows, { limit: 200 })
  assert.equal(bounded.tailLimit, 200)
  assert.equal(bounded.inspected, rows.length)
  assert.equal(bounded.truncated, true, 'more rows than the window means older history was truncated')
  assert.equal(bounded.events.length, 2, 'the old removed event outside the window is not reported as recent success')
  assert.deepEqual(bounded.events.map((event) => event.outcome), ['failed', 'reconciled'])
  assert.deepEqual(bounded.totals, { removed: 0, reconciled: 1, failed: 1 }, 'aggregates cover only the bounded window')
  assert.deepEqual(bounded.branches, { deleted: 1, retained: 0 })
  const complete = cleanupActivityReport(rows, { limit: 300 })
  assert.equal(complete.truncated, false)
  assert.equal(complete.events.length, 3)
  assert.deepEqual(complete.totals, { removed: 1, reconciled: 1, failed: 1 })
})

test('cleanup view activity window is bounded, reports truncation explicitly and stays a pure read on a real repository', async () => {
  const { tempRoot, repo } = seedRepo('dsh-tower-auto-tail-')
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
  const tower = await Tower.open(repo)
  try {
    await tower.init({})
    const oldEvent = buildCleanupActivity({ at: 1, text: 'old removed', category: 'worktree', missionId: 'MOLD', path: path.join(checkoutRoot, 'MOLD'), outcome: 'removed', branch: { name: 'old', outcome: 'deleted' } })
    const filler = Array.from({ length: 250 }, (_, index) => ({ at: 2 + index, type: 'synthetic', text: `filler ${index}` }))
    const recentFailed = buildCleanupActivity({ at: 900, text: 'recent failed', category: 'worktree', missionId: 'MFAIL', path: path.join(checkoutRoot, 'MFAIL'), outcome: 'failed', reason: 'removal-refused', error: 'fatal: refused' })
    const recentReconciled = buildCleanupActivity({ at: 901, text: 'recent reconciled', category: 'worktree', missionId: 'MB', path: path.join(checkoutRoot, 'MB'), outcome: 'reconciled', branch: { name: 'tower/b', outcome: 'deleted' } })
    fs.appendFileSync(tower.paths.activity, [oldEvent, ...filler, recentFailed, recentReconciled].map((row) => JSON.stringify(row)).join('\n') + '\n')
    const stateBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBytes = fs.readFileSync(tower.paths.activity, 'utf8')
    const { runCleanupView } = await import('../tools/views/cleanup.js')
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.equal(view.activity.available, true)
    assert.equal(view.activity.tailLimit, 200)
    assert.equal(view.activity.inspected, 201, 'reads one extra row to prove whether older history exists before the window')
    assert.equal(view.activity.truncated, true, 'explicit truncation marker: the window is not lifetime history')
    assert.deepEqual(view.activity.events.map((event) => event.missionId), ['MFAIL', 'MB'], 'the older removed event before the window is not inferred as a recent success')
    assert.deepEqual(view.activity.totals, { removed: 0, reconciled: 1, failed: 1 })
    assert.deepEqual(view.activity.branches, { deleted: 1, retained: 0 })
    assert.equal(JSON.stringify(view).includes('MOLD'), false)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes, 'view read leaves state bytes unchanged')
    assert.equal(fs.readFileSync(tower.paths.activity, 'utf8'), activityBytes, 'view read appends no activity')
  } finally {
    removeTemp(tempRoot)
  }
})

/** Build a real clean-reviewed mission ready for the production merge use case. */
async function buildReadyToMerge(prefix = 'dsh-tower-auto-merge-') {
  const { tempRoot, repo } = seedRepo(prefix)
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
  const tower = await Tower.open(repo)
  await tower.init({})
  await tower.plan({ missions: [{ title: 'Real merge auto cleanup', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  const branch = provisioned.worktree.branch
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-auto-merge'
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-auto-merge',
    role: 'worker',
    agentId,
    parentSessionId: 'session-auto-merge',
    cwd: wt,
    branch,
  })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'cleanup-runtime test has no independent reviewer',
  })
  assert.equal(fs.existsSync(wt), true)
  assert.equal(tower.config.worktrees.autoCleanup.enabled, true)
  return { tempRoot, repo, tower, wt, branch, missionId: 'M1' }
}

test('real merge path: state commit only schedules; the 250 ms round removes the clean merged worktree and branch, with one removed cleanup row', async () => {
  const fixture = await buildReadyToMerge()
  const { tower, repo, wt, branch, missionId, tempRoot } = fixture
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    runtime.attach(tower)
    assert.equal(runtime.status(tower).pending, true)
    const merged = await tower.merge({ missionId, activity: {} })
    assert.equal(merged.ok, true, JSON.stringify(merged))
    // The merge commit and its state write have returned; nothing was cleaned
    // synchronously inside the state lock.
    assert.equal(fs.existsSync(wt), true, 'merge returns with the worktree still present; cleanup is asynchronous')
    assert.equal(branchExists(repo, branch), true)
    assert.equal(runtime.status(tower).rounds, 0, 'no cleanup round ran inside the merge/state lock')
    assert.equal(runtime.status(tower).pending, true, 'the committed merge coalesced into the fixed 250 ms window')
    const stateAfterMerge = readState(tower)
    const mergedMission = stateAfterMerge.missions.find((entry) => entry.id === missionId)
    assert.equal(mergedMission.status, 'merged')
    assert.equal(mergedMission.worktreeRemovedAt, undefined)
    assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false, 'no cleanup activity before the round')

    await clock.advance(249)
    assert.equal(fs.existsSync(wt), true, 'inside the window nothing is deleted')
    await clock.advance(1)
    await runtime.drain(tower)
    assert.equal(fs.existsSync(wt), false, 'the debounced real-merge round removes the proven merged worktree')
    assert.equal(branchExists(repo, branch), false, 'safe branch -d removed the merged branch')
    const after = readState(tower)
    const mission = after.missions.find((entry) => entry.id === missionId)
    assert.equal(typeof mission.worktreeRemovedAt, 'number')
    assert.equal(mission.worktreeRemovedAt, T0 + 250)
    assert.equal(mission.status, 'merged')
    assert.equal(mission.branchDeleteError, undefined)
    assert.equal(after.revision, stateAfterMerge.revision + 1, 'one stamp commit; the empty convergence rerun writes nothing')
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 1)
    assert.equal(cleanupRows[0].outcome, 'removed')
    assert.equal(cleanupRows[0].missionId, missionId)
    assert.equal(cleanupRows[0].at, T0 + 250)
    assert.deepEqual(cleanupRows[0].branch, { name: branch, outcome: 'deleted' })
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 2, 'original round + one queued rerun triggered by its own real state commit; the rerun is empty')
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('R450/F340-1 production wiring: pure reads, dryRun plans and refused/unauthorized calls arm zero cleanup timers; a later authorized mutating state commit arms and converges; explicit attach and effect disposal preserved', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-plugin-', { extraPlanned: true, withWorker: true })
  const { tower, repo, records, missions, tempRoot } = fixture
  const [record] = records
  const planned = missions.find((entry) => entry.id !== record.mission.id)
  assert.ok(planned, 'fixture carries an extra planned mission for an authorized/refused mutating call')
  const clock = fakeTimers()
  const { tools, disposers } = makeCtxWithClock(clock)
  try {
    // Scheduler disabled + no agents service in ctx: cleanup stays independent.
    configureRuntime({ scheduler: { enabled: false } })
    const runtime = runtimeState.cleanupRuntime
    assert.ok(runtime && typeof runtime.armInitial === 'function' && typeof runtime.attachPassive === 'function', 'plugin composition created the passive/armInitial capable cleanup runtime')

    // Snapshot external truth before ANY production read call.
    const stateBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBytes = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    const worktreeListBefore = git(repo, ['worktree', 'list', '--porcelain'])
    const headBefore = git(repo, ['rev-parse', 'HEAD'])
    const assertNoCleanupSideEffect = (label) => {
      const status = runtime.status()
      assert.equal(status.pending, false, `${label}: no cleanup timer armed`)
      assert.equal(status.running, false, `${label}: no cleanup round running`)
      assert.equal(status.again, false, `${label}: no queued rerun`)
      assert.equal(status.repos.every((row) => row.pending === false && row.scheduled === false && row.rounds === 0), true, `${label}: every observed repo is passive/unarmed`)
      assert.equal(clock.pendingCount(), 0, `${label}: injected timer bag has zero timers`)
      assert.equal(runtime.status(tower).rounds, 0, `${label}: no round executed`)
      assert.equal(fs.existsSync(record.target), true, `${label}: live worktree still present`)
      assert.equal(branchExists(repo, record.branch), true, `${label}: branch still present`)
      assert.equal(git(repo, ['worktree', 'list', '--porcelain']), worktreeListBefore, `${label}: Git worktree registry unchanged`)
      assert.equal(git(repo, ['rev-parse', 'HEAD']), headBefore, `${label}: main HEAD unchanged`)
      assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes, `${label}: state bytes unchanged`)
      const nowActivity = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
      assert.equal(nowActivity, activityBytes, `${label}: activity bytes unchanged`)
    }

    // 1. Pure read facade calls with real production tower_script/openTower.
    for (const [label, code] of [
      ['repo.status', 'return JSON.stringify(await tower.repo.status({}))'],
      ['repo.cleanup', 'return JSON.stringify(await tower.repo.cleanup({}))'],
    ]) {
      const read = await runFacade(tools, repo, code)
      assert.equal(read.ok, true, `${label}: ${JSON.stringify(read.error ?? read.output)}`)
      assertNoCleanupSideEffect(label)
    }
    // Internal tower_inspect handler (the same projection repo.cleanup routes
    // to) also attaches only passively when opened by the Host.
    const inspect = await runFacade(tools, repo, "return JSON.stringify(await tower.repo.gate({}))")
    assert.equal(inspect.ok, true, JSON.stringify(inspect.error ?? inspect.output))
    assertNoCleanupSideEffect('repo.gate')

    // 2. Authorized dryRun plans are reads by declared predicate: never arm.
    for (const [label, code] of [
      ['repo.teardown dryRun', 'return JSON.stringify(await tower.repo.teardown({ dryRun: true }))'],
    ]) {
      const dry = await runFacade(tools, repo, code)
      assert.equal(dry.ok, true, `${label}: ${JSON.stringify(dry.error ?? dry.output)}`)
      assertNoCleanupSideEffect(label)
    }

    // 3. Failed validation, role-denied/unknown worker method and ownership
    // refusal never arm cleanup, even though tower_script/openTower were
    // entered before the ACL check.
    let invalid
    try {
      invalid = await runFacade(tools, repo, 'return await tower.repo.cleanup({ enabled: false })')
    } catch (error) {
      invalid = { ok: false, error: String(error?.message ?? error) }
    }
    assert.equal(invalid.ok, false, 'invalid cleanup argument is refused before handler')
    assertNoCleanupSideEffect('invalid repo.cleanup argument')
    let deniedUnknown
    try {
      deniedUnknown = await runFacade(tools, repo, 'return await tower.repo.teardown({})', 'agent-worker-auto')
    } catch (error) {
      deniedUnknown = { ok: false, error: String(error?.message ?? error) }
    }
    assert.equal(deniedUnknown.ok, false, 'worker binding does not expose repo.teardown; the refused call returns not-ok, never arms cleanup')
    assertNoCleanupSideEffect('worker unauthorized repo.teardown')
    let ownershipRefusal
    try {
      ownershipRefusal = await runFacade(tools, repo, `return await tower.verify.record({ missionId: ${JSON.stringify(planned.id)}, name: 'unauthorized worker receipt', ok: true })`, 'agent-worker-auto')
    } catch (error) {
      ownershipRefusal = { ok: false, error: String(error?.message ?? error) }
    }
    assert.equal(ownershipRefusal.ok, false, 'worker ownership refusal for a mission it does not own is not-ok')
    assertNoCleanupSideEffect('worker ownership-refused verify.record')
    let businessRefusal
    try {
      businessRefusal = await runFacade(tools, repo, `return JSON.stringify(await tower.mission.update({ missionId: ${JSON.stringify(planned.id)}, status: 'merged' }))`)
    } catch (error) {
      businessRefusal = { ok: false, error: String(error?.message ?? error) }
    }
    const businessOutcome = businessRefusal.ok === true && typeof businessRefusal.output === 'string' ? JSON.parse(businessRefusal.output) : { ok: false, error: businessRefusal.error }
    assert.equal(businessOutcome.ok, false, 'an authorized tower mutating call refused by handler preconditions is a business refusal, not ok')
    assertNoCleanupSideEffect('tower business-refused mission.update status')
    const deniedMessage = `${deniedUnknown.output ?? ''} ${deniedUnknown.error?.message ?? ''} ${deniedUnknown.error ?? ''}`
    const refusalMessage = `${ownershipRefusal.output ?? ''} ${ownershipRefusal.error?.message ?? ''} ${ownershipRefusal.error ?? ''}`
    assert.match(deniedMessage, /not a function|not-authorized|denied/i)
    assert.match(refusalMessage, /not-authorized|only the tower|owning worker|assigned reviewer|does not participate/i)

    // 4. Advancing the virtual clock, firing tick/drain, does nothing: zero
    // timers were ever armed so there is no round to run and no self-work.
    await clock.advance(5000)
    await runtime.drain()
    await runtime.tick()
    assertNoCleanupSideEffect('after clock advance/tick')

    // 5. The first genuinely authorized, successful mutating facade call on a
    // passive tower commits ordinary state; the commit hook and/or armInitial
    // arms the single initial 250 ms round. Scheduler remains disabled and no
    // owner agent is live; cleanup still converges.
    const armedAt = clock.now()
    const updated = await runFacade(tools, repo, `return JSON.stringify(await tower.mission.update({ missionId: ${JSON.stringify(planned.id)}, note: 'authorized mutation after pure reads' }))`)
    assert.equal(updated.ok, true, JSON.stringify(updated.error ?? updated.output))
    const afterMutation = readState(tower)
    assert.equal(afterMutation.missions.find((entry) => entry.id === planned.id).notes.includes('authorized mutation after pure reads'), true)
    assert.equal(afterMutation.revision, JSON.parse(stateBytes).revision + 1, 'the authorized mutating facade call committed one ordinary state revision')
    assert.equal(afterMutation.missions.find((entry) => entry.id === record.mission.id).worktreeRemovedAt, undefined, 'nothing is removed synchronously inside the mutating call/state lock')
    assert.equal(fs.existsSync(record.target), true)
    assert.equal(runtime.status(tower).pending, true, 'the authorized mutation/commit armed the fixed 250 ms window')
    assert.equal(runtime.status(tower).scheduled, true)
    assert.equal(runtime.status(tower).rounds, 0)
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(record.target), true, 'still inside the fixed window')
    await clock.advance(1)
    await runtime.drain()
    assert.equal(fs.existsSync(record.target), false, 'default-on auto cleanup converged after the authorized mutation with scheduler disabled and no live owner')
    assert.equal(branchExists(repo, record.branch), false)
    const state = readState(tower)
    const mission = state.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(mission.worktreeRemovedAt, armedAt + 250)
    assert.equal(state.missions.find((entry) => entry.id === planned.id).notes.includes('authorized mutation after pure reads'), true, 'authorized mutation state persists alongside cleanup stamp')
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 1)
    assert.equal(cleanupRows[0].outcome, 'removed')
    assert.equal(cleanupRows[0].at, armedAt + 250)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 2, 'the initial round plus one queued empty rerun from its own success state commit')

    // 6. HMR/plugin effect disposal is idempotent and clears published runtime/timers.
    for (const dispose of [...disposers].reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    assert.equal(runtime.disposed, true)
    assert.equal(runtimeState.cleanupRuntime, null)
    assert.equal(clock.pendingCount(), 0)
    runtime.dispose()
    await clock.advance(1000)
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 1)
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    removeTemp(tempRoot)
  }
})

test('explicit runtime.attach(tower) API still arms the initial round for explicit callers/tests, while passive attach never does', async () => {
  const clock = fakeTimers()
  const calls = []
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, runRound: async (tower) => { calls.push(tower); return {} } })
  const tower = fakeTower('explicit-attach')
  try {
    const passive = fakeTower('passive-attach')
    runtime.attachPassive(passive)
    assert.equal(passive.cleanupRuntime, runtime.adapter, 'passive attach installs the commit-hook adapter')
    assert.equal(runtime.status(passive).pending, false, 'passive attach arms nothing')
    assert.equal(runtime.status(passive).scheduled, false)
    assert.equal(clock.pendingCount(), 0)
    await clock.advance(1000)
    await runtime.tick(passive)
    assert.equal(calls.length, 0, 'even explicit tick on a passively attached repo is a no-op until a real trigger')
    assert.equal(runtime.armInitial(passive), true, 'the authorized-mutation seam arms the one initial round on a passively attached repo')
    assert.equal(runtime.status(passive).pending, true)
    assert.equal(runtime.status(passive).scheduled, true)
    assert.equal(runtime.armInitial(passive), false, 'the initial arm is idempotent/at most once per repo/runtime')
    await clock.advance(250)
    await runtime.drain(passive)
    assert.equal(calls.length, 1)
    assert.equal(calls[0], passive)
    assert.equal(clock.pendingCount(), 0)
    runtime.onStateCommitted(passive, {})
    assert.equal(runtime.status(passive).pending, true, 'a later durable commit on the passively attached tower still schedules a normal round')
    await clock.advance(250)
    await runtime.drain(passive)
    assert.equal(calls.length, 2)
    assert.equal(calls[1], passive)
    assert.equal(clock.pendingCount(), 0)

    // Public explicit attach remains arm-on-attach for tests/embedders.
    runtime.attach(tower)
    assert.equal(runtime.status(tower).pending, true)
    assert.equal(runtime.status(tower).scheduled, true)
    runtime.attach(tower)
    assert.equal(clock.pendingCount(), 1, 'repeat explicit attach of same Tower is idempotent')
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(calls.length, 3)
    assert.equal(calls[2], tower)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.armInitial(tower), false, 'a repo that already scheduled its initial round does not get another initial arm')
  } finally {
    runtime.dispose()
  }
})

test('R451/F340-1 tower_mission resolveWiden dryRun preview is read-only: arms zero cleanup timers, leaves state/Git/activity untouched, then a real approved resolve converges cleanup', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-r451-dryrun-', { extraPlanned: true, pendingWiden: true })
  const { tower, repo, records, missions, tempRoot } = fixture
  const [record] = records
  const planned = missions.find((entry) => entry.id !== record.mission.id)
  const initial = readState(tower)
  const targetMission = initial.missions.find((entry) => entry.id === planned.id)
  const requestId = pendingWidenRequestId(targetMission)
  assert.equal(typeof requestId, 'string', 'fixture carries one pending widen request')
  const clock = fakeTimers()
  const { tools, disposers } = makeCtxWithClock(clock)
  try {
    configureRuntime({ scheduler: { enabled: false } })
    const runtime = runtimeState.cleanupRuntime
    const stateBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBytes = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    const worktreeList = git(repo, ['worktree', 'list', '--porcelain'])
    const preview = await runFacade(tools, repo, `return JSON.stringify(await tower.mission.resolveWiden({ missionId: ${JSON.stringify(planned.id)}, requestId: ${JSON.stringify(requestId)}, approve: true, dryRun: true }))`)
    assert.equal(preview.ok, true, JSON.stringify(preview.error ?? preview.output))
    const previewOutcome = JSON.parse(preview.output)
    assert.equal(previewOutcome.ok, true, 'resolveWiden dryRun is an authorized successful pure preview')
    // The facade computes readsOnly from the legacy tower_mission definition's
    // readOnly predicate (resolveWiden.dryRun === true). Nothing arms or writes.
    assert.equal(runtime.status().pending, false, 'resolveWiden dryRun arms no cleanup timer')
    assert.equal(runtime.status().scheduled, false)
    assert.equal(runtime.status().running, false)
    assert.equal(runtime.status(tower).rounds, 0)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(fs.existsSync(record.target), true, 'preview never deletes the merged worktree')
    assert.equal(branchExists(repo, record.branch), true)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']), worktreeList)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes, 'dryRun preview does not write state or bump revision')
    const activityNow = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    assert.equal(activityNow, activityBytes, 'dryRun preview appends no activity')
    const previewState = readState(tower)
    const previewMission = previewState.missions.find((entry) => entry.id === planned.id)
    assert.equal(previewMission.scope.includes('README.md'), false, 'preview does not apply the requested scope')
    assert.equal(pendingWidenRequestId(previewMission), requestId, 'pending request still pending after preview')
    await clock.advance(5000)
    await runtime.drain()
    await runtime.tick()
    assert.equal(runtime.status().pending, false)
    assert.equal(runtime.status(tower).rounds, 0, 'clock advance/tick after dryRun preview execute no cleanup round')
    assert.equal(fs.existsSync(record.target), true)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes)
    assert.equal(clock.pendingCount(), 0)

    // A later real approved resolve is an authorized non-dryRun mutation: its
    // state commit/handler success arms the one initial round and converges.
    const armedAt = clock.now()
    const approved = await runFacade(tools, repo, `return JSON.stringify(await tower.mission.resolveWiden({ missionId: ${JSON.stringify(planned.id)}, requestId: ${JSON.stringify(requestId)}, approve: true }))`)
    assert.equal(approved.ok, true, JSON.stringify(approved.error ?? approved.output))
    assert.equal(JSON.parse(approved.output).ok, true)
    const afterApprove = readState(tower)
    const widened = afterApprove.missions.find((entry) => entry.id === planned.id)
    assert.equal(widened.scope.includes('README.md'), true, 'real approve applies the widen in committed state')
    assert.equal(pendingWidenRequestId(widened), null)
    assert.equal(afterApprove.revision > previewState.revision, true)
    assert.equal(afterApprove.missions.find((entry) => entry.id === record.mission.id).worktreeRemovedAt, undefined, 'no cleanup happens synchronously in the mutating call')
    assert.equal(runtime.status().pending, true, 'the real approved mutation armed the cleanup window')
    assert.equal(runtime.status().scheduled, true)
    assert.equal(runtime.status(tower).rounds, 0)
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(record.target), true, 'nothing removed inside the fixed 250 ms window')
    await clock.advance(1)
    await runtime.drain()
    assert.equal(fs.existsSync(record.target), false)
    assert.equal(branchExists(repo, record.branch), false)
    const cleaned = readState(tower)
    const stamped = cleaned.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(stamped.worktreeRemovedAt, armedAt + 250)
    assert.equal(cleaned.missions.find((entry) => entry.id === planned.id).scope.includes('README.md'), true)
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 1)
    assert.equal(cleanupRows[0].outcome, 'removed')
    assert.equal(cleanupRows[0].missionId, record.mission.id)
    assert.equal(cleanupRows[0].at, armedAt + 250)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 2)
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    removeTemp(tempRoot)
  }
})

test('R451/F340-2 linked-worktree worker raw-cwd open never displaces the main-rooted cleanup Tower; the worker mutation arms and default-root main cleanup really deletes/stamps/logs', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-r451-linked-', {
    extraPlanned: true,
    withWorker: true,
    workerMission: 'planned',
    defaultRoot: true,
  })
  const { tower, repo, records, missions, checkoutRoot, tempRoot } = fixture
  const [record] = records
  const planned = missions.find((entry) => entry.id !== record.mission.id)
  // The worker's session cwd is a real linked worktree under the main default
  // root. Its raw-cwd Tower has the same common dir but a linked-worktree root;
  // the main repo config has NO configured worktrees.root (default root only).
  const linkedCwd = path.join(checkoutRoot, 'worker-linked')
  git(repo, ['worktree', 'add', '-b', 'tower/worker-linked', linkedCwd, 'HEAD'])
  const clock = fakeTimers()
  const { tools, disposers } = makeCtxWithClock(clock)
  try {
    configureRuntime({ scheduler: { enabled: false } })
    const runtime = runtimeState.cleanupRuntime
    const armedAt = clock.now()
    const updated = await runFacade(
      tools,
      linkedCwd,
      `return JSON.stringify(await tower.mission.update({ missionId: ${JSON.stringify(planned.id)}, note: 'worker linked-cwd mutation' }))`,
      'agent-worker-auto',
    )
    assert.equal(updated.ok, true, JSON.stringify(updated.error ?? updated.output))
    assert.equal(JSON.parse(updated.output).ok, true)
    const afterMutation = readState(tower)
    assert.equal(afterMutation.missions.find((entry) => entry.id === planned.id).notes.includes('worker linked-cwd mutation'), true, 'worker mission mutation committed from the linked-worktree cwd')
    assert.equal(fs.existsSync(record.target), true, 'the merged main-root worktree is still present synchronously after the worker call')
    assert.equal(runtime.status().pending, true, 'worker mutation/commit armed the repo-level cleanup window')
    assert.equal(runtime.status().scheduled, true)
    assert.equal(runtime.status(tower).rounds, 0)
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(record.target), true)
    await clock.advance(1)
    await runtime.drain()
    assert.equal(fs.existsSync(record.target), false, 'cleanup ran against the main-checkout-rooted Tower and removed the eligible default-root worktree')
    assert.equal(branchExists(repo, record.branch), false)
    assert.equal(fs.existsSync(linkedCwd), true, 'the worker linked checkout itself is unrelated and untouched')
    const after = readState(tower)
    const stamped = after.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(stamped.worktreeRemovedAt, armedAt + 250)
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 1, 'one real cleanup activity row was appended')
    assert.equal(cleanupRows[0].outcome, 'removed')
    assert.equal(cleanupRows[0].missionId, record.mission.id)
    assert.equal(cleanupRows[0].path, path.resolve(record.target))
    assert.equal(cleanupRows[0].at, armedAt + 250)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 2)
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    removeTemp(tempRoot)
  }
})

test('R451/F340-3 approved tower_mode takeover on openTowerFor: declined/read path arms nothing; an approved transfer persists owner/revision, arms pending, nothing before 250, then removes/stamps/logs cleanup activity', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-r451-takeover-', { ownerId: 'owner-a' })
  const { tower, repo, records, tempRoot } = fixture
  const [record] = records
  const modeDir = path.join(tempRoot, 'modes')
  const clock = fakeTimers()
  const { tools, disposers } = makeCtxWithClock(clock)
  const { modeState, persistModes, openTowerFor } = await import('../host/mode-state.js')
  const { runTowerControl } = await import('../host/session-tools.js')
  const { runtimeConfig } = await import('../host/config.js')
  const nextKey = 'owner-b'
  const nextAgent = { id: nextKey, session: { header: { cwd: repo } } }
  try {
    configureRuntime({ scheduler: { enabled: false }, mode: { storePath: modeDir } })
    const runtime = runtimeState.cleanupRuntime
    // Cold openTowerFor used by reads/exposure/ralph release arms no cleanup.
    const cold = await openTowerFor(nextAgent)
    assert.equal(cold.cleanupRuntime, undefined, 'plain openTowerFor read does not attach/arm')
    assert.equal(runtime.status().pending, false)
    assert.equal(runtime.status().scheduled, false)
    assert.equal(clock.pendingCount(), 0)
    // Persist an active Tower-mode entry for the incoming owner; previous
    // owner-a is absent from the persisted mode store (inactive owner).
    modeState.set(nextKey, { on: true, at: T0, lastDisclosure: 'entry' })
    persistModes()
    const stateBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBytes = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    const worktreeList = git(repo, ['worktree', 'list', '--porcelain'])
    let selected = 'Keep current owner'
    const questions = { async ask() { return { answers: [{ id: 'tower-ownership', selected: [selected] }] } } }
    const ctx = { get(name) { return name === 'userQuestions' ? questions : undefined } }
    const args = { active: 'takeover', authorization: 'ticket R451 cleanup test', reason: 'previous session is gone' }
    const changedClock = { now: clock.now }
    // Declined authorization: readOwnership + userQuestions on the passively
    // attached takeover Tower must arm nothing and write nothing.
    const declined = await runTowerControl(ctx, args, { agent: nextAgent, signal: new AbortController().signal }, { config: runtimeConfig() })
    assert.equal(declined.approved, false)
    assert.equal(declined.transferred, false)
    assert.equal(runtime.status().pending, false, 'declined takeover arms no cleanup timer')
    assert.equal(runtime.status().scheduled, false)
    assert.equal(runtime.status(tower).rounds, 0)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(fs.existsSync(record.target), true)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytes, 'declined takeover changes no state/owner/revision')
    const activityNow = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    assert.equal(activityNow, activityBytes)
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']), worktreeList)
    await clock.advance(1000)
    await runtime.drain()
    await runtime.tick()
    assert.equal(runtime.status().pending, false)
    assert.equal(runtime.status(tower).rounds, 0, 'clock advance/tick after declined takeover execute no cleanup')
    assert.equal(fs.existsSync(record.target), true)

    // Approved transfer: performTakeover commits durable owner/revision through
    // the passively attached Tower; the commit hook reaches the runtime.
    selected = 'Transfer ownership'
    const beforeApprove = JSON.parse(stateBytes)
    const armedAt = changedClock.now()
    const approved = await runTowerControl(ctx, args, { agent: nextAgent, signal: new AbortController().signal }, { config: runtimeConfig() })
    assert.equal(approved.ok, true, JSON.stringify(approved))
    assert.equal(approved.approved, true)
    assert.equal(approved.transferred, true)
    assert.equal(approved.owner, nextKey)
    const afterTransfer = readState(tower)
    assert.equal(afterTransfer.towerAgentId, nextKey, 'persisted owner transferred')
    assert.equal(afterTransfer.revision > beforeApprove.revision, true, 'persisted revision advanced by the durable transfer write')
    assert.equal(fs.existsSync(record.target), true, 'takeover never deletes cleanup synchronously')
    assert.equal(runtime.status().pending, true, 'approved takeover commit armed the cleanup window through the passive hook')
    assert.equal(runtime.status().scheduled, true)
    assert.equal(runtime.status(tower).rounds, 0)
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(record.target), true, 'nothing removed before the fixed 250 ms window')
    assert.equal(runtime.status(tower).rounds, 0)
    await clock.advance(1)
    await runtime.drain()
    assert.equal(fs.existsSync(record.target), false, 'cleanup after takeover removes the eligible merged main worktree')
    assert.equal(branchExists(repo, record.branch), false)
    const after = readState(tower)
    assert.equal(after.towerAgentId, nextKey, 'ownership persists through cleanup')
    const stamped = after.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(stamped.worktreeRemovedAt, armedAt + 250)
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 1)
    assert.equal(cleanupRows[0].outcome, 'removed')
    assert.equal(cleanupRows[0].missionId, record.mission.id)
    assert.equal(cleanupRows[0].at, armedAt + 250)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 2)
  } finally {
    modeState.delete(nextKey)
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* best effort */ }
    }
    removeTemp(tempRoot)
  }
})

test('success state is authority when best-effort activity append fails: removed stamp persists, no success row, one bounded empty rerun and no error loop', async () => {
  const fixture = await buildSimpleFixture('dsh-tower-auto-activity-fail-')
  const { tower, records, tempRoot } = fixture
  const [record] = records
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realActivity = tower.appendActivity.bind(tower)
  let appendAttempts = 0
  tower.appendActivity = async (...args) => {
    appendAttempts += 1
    throw new Error('synthetic activity write failure')
  }
  try {
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.ok(appendAttempts >= 1, 'the success event append was attempted after the committed state')
    assert.equal(fs.existsSync(record.target), false)
    const mission = readState(tower).missions.find((entry) => entry.id === record.mission.id)
    assert.equal(typeof mission.worktreeRemovedAt, 'number', 'state is the inventory authority; its stamp landed')
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 0, 'the event is best-effort after a successful state commit')
    assert.equal(runtime.status(tower).rounds, 2, 'only the success state hook queued one rerun; append failure did not loop')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.ok(warnings.some((line) => line.includes('activity append failed')), warnings.join('\n'))
  } finally {
    tower.appendActivity = realActivity
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

function makeCtxWithClock(clock) {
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
  registerTowerTools(ctx, {
    cleanupRuntime: {
      now: clock.now,
      timers: clock.bag,
      removal: { attempts: 1, delayMs: 0 },
    },
  })
  return { ctx, tools, disposers }
}

async function runFacade(tools, repo, code, agentId = 'tower-agent') {
  const tool = tools.get('tower_script')
  assert.ok(tool, 'real production tower_script tool is registered')
  return tool.execute({ code }, { agent: { id: agentId, session: { header: { cwd: repo } } }, signal: new AbortController().signal })
}
