import './helpers/ptc-stub.mjs'
// #93: the git mutex waiter owns a budget derived from the merge timeout, the
// timeout names the holder, and the holder is visible in tower_status/doctor.
//
// F58: on Windows the machine's system `core.autocrlf=true` reaches Tower (it
// strips `GIT_CONFIG_NOSYSTEM`) while a collaborating git — a DSH agent whose
// environment carries `GIT_CONFIG_NOSYSTEM=1`, which this test's fixture
// imitates — does not convert. Tower used to materialize the converted CRLF
// copy in its worktree, the fixture's `git add -A` then committed that copy of
// an untouched file, the gate reported it out of scope and the merge never
// reached `git merge --no-ff`, so `mergeReached` below waited forever.
// `mergeReadyMission` therefore sets a repository-scope `core.autocrlf=true`
// (the deterministic equivalent of a machine-level setting, since Tower reads
// repository config) while every fixture git call pins
// `-c core.autocrlf=false`, and the wait on `mergeReached` is bounded. The
// adapter fix is the write-side `-c core.autocrlf=false` in adapters/git.js;
// see the two merge tests at the end of this file for the bidirectional case.
//
// The fast fixtures use the injected clock/deps seam: a merge that would hold
// the mutex for 90 s is simulated by advancing virtual time and refreshing the
// holder's heartbeat, so the whole file adds seconds, not minutes, to CI.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import {
  GIT_LOCK_MARGIN_MS,
  gitLockTimeoutMs,
  pathsFor,
  withGitLock,
} from '../adapters/store.js'
import { touchLock } from '../adapters/persistence.js'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The fixture plays the role of a git in the DSH process environment: pinned
// to no conversion so its index never normalizes. That keeps the fixture
// deterministic on every machine while the repository's own
// `core.autocrlf` (below) stays the only setting Tower can inherit.
function git(cwd, args) {
  return execFileSync('git', ['-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(10)
  }
  return false
}

// F10: a loaded Windows host can spend many seconds between a merge's gate and
// its first `git merge --no-ff` (the M114 reproduction measured more than 5 s on
// a 24-core box with concurrent test suites), so a fixed wall-clock bound turns
// a slow but healthy run red against a file the change never touched. These
// waits are settled by observable state first and bounded only to keep a
// genuinely wedged process from hanging the file: the `done` promise makes a
// real failure (an out-of-scope gate blocker, a failed checkout) surface at once
// instead of waiting out the guard.
const SETTLE_LIMIT_MS = 60_000

/**
 * Resolve as soon as `reached` fires or `done` settles, whichever happens first.
 * @param {Promise<unknown>} reached an observable event on the success path
 * @param {Promise<unknown>} done the operation itself (settles on success or failure)
 * @param {number} [limitMs] wedged-process guard only
 * @returns {Promise<'reached'|'settled'|'timeout'>}
 */
function settleOrReach(reached, done, limitMs = SETTLE_LIMIT_MS) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), limitMs)
    if (typeof timer.unref === 'function') timer.unref()
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    reached.then(
      () => finish('reached'),
      () => finish('settled'),
    )
    done.then(
      () => finish('settled'),
      () => finish('settled'),
    )
  })
}

/** An injected clock shared by the merge holder and the waiting init. */
function createClock() {
  let value = Date.now()
  return {
    now: () => value,
    advance(ms) {
      value += ms
    },
    deps: { now: () => value },
  }
}

function makeCtx() {
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get() {
      return undefined
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  return { tools }
}

const exec = { agent: { id: 'tower-git-mutex-budget' } }

/**
 * A repository with one completed mission ready to merge.
 * @param {string} prefix
 * @param {{ autocrlf?: boolean }} [options] when true, the repository carries
 *   `core.autocrlf=true`, the deterministic equivalent of the machine-level
 *   setting Tower inherits on Windows (F58).
 */
async function mergeReadyMission(prefix, { autocrlf = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  if (autocrlf) git(repo, ['config', 'core.autocrlf', 'true'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])

  const tower = await Tower.open(repo)
  await tower.init({})
  await tower.plan({
    missions: [{ title: 'Git mutex budget', scope: ['src/**'], tasks: ['write file', 'commit'] }],
  })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  // F58: whatever the repository/machine `core.autocrlf` says, Tower must
  // materialize the committed bytes verbatim. Otherwise the fixture's
  // no-conversion `git add -A` below stages the CRLF copy of README.md and the
  // mission diff falsely contains an out-of-scope file.
  assert.equal(fs.readFileSync(path.join(wt, 'README.md'), 'utf8'), 'seed\n')
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])

  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-git-mutex-budget'
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-git-mutex-budget',
    role: 'worker',
    agentId,
    parentSessionId: 'session-git-mutex-budget',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  return { root, repo, tower }
}

function readGitLockRecord(tower) {
  try {
    return JSON.parse(fs.readFileSync(tower.paths.gitLock, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Write a heartbeat timestamp into the live holder's record (F68).
 *
 * `touchLock` is a compare-and-swap: it re-reads the record before renaming its
 * updated copy and returns false when anything (here, the holder's real 1 s
 * heartbeat) rewrote the file in between. That false result is a *lost race*,
 * not a lost lock, so retrying re-reads the fresh bytes and applies the same
 * timestamp again. Once an attempt succeeds the caller advances the shared
 * virtual clock in the same promise continuation, before any timer callback can
 * run, so the accelerated record can no longer be rewritten by the heartbeat.
 *
 * @returns {Promise<number>} the attempt number that succeeded
 */
async function setHolderHeartbeat(lockPath, token, at, label) {
  for (let attempt = 1; attempt <= 25; attempt += 1) {
    if (await touchLock(lockPath, token, { now: at })) return attempt
  }
  assert.fail(`${label}: could not write the holder heartbeat; the git mutex was lost`)
}

function gitHolds(tower) {
  try {
    return fs
      .readFileSync(path.join(tower.paths.dir, 'lock-holds.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((hold) => hold.kind === 'git')
  } catch {
    return []
  }
}

test('the git-mutex budget follows the merge timeout, not the old 60 s default (#93)', () => {
  assert.equal(GIT_LOCK_MARGIN_MS, 60000)
  assert.equal(gitLockTimeoutMs({ merge: { timeoutMs: 900000 } }), 960000)
  assert.equal(gitLockTimeoutMs({ merge: { timeoutMs: 600000 } }, 120000), 180000)
  assert.equal(gitLockTimeoutMs(), 960000)
  assert.ok(gitLockTimeoutMs({ merge: { timeoutMs: 15000 } }) > 60000)
  assert.ok(gitLockTimeoutMs({}, 900000) - 900000 === GIT_LOCK_MARGIN_MS)
})

test('a smaller-budget git-mutex waiter fails with holder facts, not prose (#93)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-git-mutex-facts-'))
  const paths = pathsFor(path.join(root, '.git'))
  fs.mkdirSync(paths.dir, { recursive: true })
  let releaseHolder
  const holderGate = new Promise((resolve) => {
    releaseHolder = resolve
  })
  const holding = withGitLock(paths, () => holderGate, { phase: 'merge', timeoutMs: 5000 })
  try {
    assert.ok(await waitFor(() => fs.existsSync(paths.gitLock)), 'the holder must acquire the git mutex')
    let applied = false
    await assert.rejects(
      () =>
        withGitLock(
          paths,
          async () => {
            applied = true
          },
          { phase: 'init', timeoutMs: 120, pollMs: 10 },
        ),
      (error) => {
        assert.equal(error.code, 'state-locked')
        assert.equal(error.details.holderPid, process.pid)
        assert.equal(error.details.holderPhase, 'merge')
        assert.equal(typeof error.details.heldMs, 'number')
        assert.ok(error.details.heldMs >= 100, `heldMs ${error.details.heldMs} must reflect the holder age`)
        assert.equal(typeof error.details.waitedMs, 'number')
        assert.ok(error.details.waitedMs >= 100, `waitedMs ${error.details.waitedMs} must reflect the wait`)
        assert.match(error.message, new RegExp(`held by pid ${process.pid} \\(merge\\)`))
        return true
      },
    )
    assert.equal(applied, false, 'the waiter must not run while the holder is alive')
  } finally {
    releaseHolder()
    await holding
    removeTemp(root)
  }
})

test('a tower_init waits out a simulated 90 s merge, and status/doctor expose the holder (#93)', async () => {
  // The pathological F58 configuration: the repository carries
  // `core.autocrlf=true` (the machine-level default Tower inherits) while the
  // fixture git is pinned to no conversion. Before the adapter fix the gate
  // rejected the mission for an out-of-scope README.md and this test waited on
  // `mergeReached` forever; the `settleOrReach` wait below fails fast on a real
  // gate blocker and bounds only a genuinely wedged process (F10), so a slow
  // host no longer fails the file while the merge is still on its way.
  const ctx = await mergeReadyMission('dsh-tower-git-mutex-budget-', { autocrlf: true })
  try {
    const clock = createClock()
    const mergeTower = ctx.tower
    mergeTower.deps = { ...mergeTower.deps, clock: clock.deps }

    let releaseMerge
    const mergeGate = new Promise((resolve) => {
      releaseMerge = resolve
    })
    let reachedMerge
    const mergeReached = new Promise((resolve) => {
      reachedMerge = resolve
    })
    const realGit = mergeTower.git.bind(mergeTower)
    mergeTower.git = async (cwd, args, options) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        reachedMerge()
        await mergeGate
      }
      return realGit(cwd, args, options)
    }

    /** @type {any} */
    let mergeSettled = null
    let markMergeDone
    const mergeDone = new Promise((resolve) => {
      markMergeDone = resolve
    })
    const mergePromise = mergeTower.merge({ missionId: 'M1', activity: {} }).then(
      (result) => {
        mergeSettled = result
        markMergeDone()
        return result
      },
      (error) => {
        mergeSettled = { error: String(error?.message ?? error) }
        markMergeDone()
        throw error
      },
    )
    try {
      const reached = await settleOrReach(mergeReached, mergeDone)
      assert.equal(
        reached,
        'reached',
        `the merge must reach "git merge --no-ff" (wait ended: ${reached}); a gate blocker would otherwise hang this test: ${JSON.stringify(mergeSettled)}`,
      )
      const holder = readGitLockRecord(mergeTower)
      assert.ok(holder, 'the merge must hold the git mutex')
      assert.equal(holder.pid, process.pid)
      assert.equal(holder.phase, 'merge')

      // (c) The git mutex is visible while the merge runs.
      const { tools } = makeCtx()
      const heldStatus = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: ctx.repo }, exec)
      assert.equal(heldStatus.gitLock.held, true)
      assert.equal(heldStatus.gitLock.pid, process.pid)
      assert.equal(heldStatus.gitLock.phase, 'merge')
      assert.equal(typeof heldStatus.gitLock.heldMs, 'number')
      const heldDoctor = await tools.get('tower_inspect').execute({ view: 'doctor', repoRoot: ctx.repo }, exec)
      assert.equal(heldDoctor.gitLock.held, true)
      assert.equal(heldDoctor.gitLock.pid, process.pid)
      assert.equal(heldDoctor.gitLock.phase, 'merge')
      assert.equal(heldDoctor.checks.find((entry) => entry.id === 'git-lock').status, 'warn')

      // (a) A concurrent tower_init (create path, same repo/git mutex) is
      // started before virtual time advances, so its 60 s deadline is already
      // fixed when the merge is made to look 90 s old.
      const advancedAt = clock.now() + 90000
      let advancedSeenResolve
      const advancedSeen = new Promise((resolve) => {
        advancedSeenResolve = resolve
      })
      let initClockCalls = 0
      const initClock = {
        now() {
          initClockCalls += 1
          const value = clock.now()
          if (value >= advancedAt) advancedSeenResolve()
          return value
        },
      }
      const initTower = await Tower.open(ctx.repo)
      initTower.deps = { ...initTower.deps, clock: initClock }
      // Only the state path is diverted: the init exercises its real create
      // path (and therefore the real git mutex) against the same repository.
      initTower.paths = { ...initTower.paths, state: path.join(ctx.root, 'init-only-state.json') }
      let initSettled = false
      let markInitDone
      const initDone = new Promise((resolve) => {
        markInitDone = resolve
      })
      const initPromise = initTower.init({}).finally(() => {
        initSettled = true
        markInitDone()
      })
      assert.ok(
        await waitFor(() => initClockCalls >= 3, SETTLE_LIMIT_MS),
        'the init must enter the git-mutex wait loop before virtual time advances',
      )
      assert.equal(initSettled, false)

      // Simulate 90 s of merge time. Write the holder's heartbeat one jump
      // ahead first and only then move the shared clock: a record dated in the
      // future is never stale (the age clamps at zero), so the accelerated jump
      // cannot be mistaken for a silent/crashed holder and reclaimed. The write
      // retries a lost CAS against the holder's real heartbeat instead of racing
      // it (F68); by the time the clock moves, no timer can interleave.
      const attempts = await setHolderHeartbeat(
        mergeTower.paths.gitLock,
        holder.token,
        clock.now() + 90000,
        'before advancing virtual time',
      )
      assert.ok(attempts >= 1 && attempts <= 25, `heartbeat attempts must stay bounded, saw ${attempts}`)
      assert.equal(readGitLockRecord(mergeTower)?.at, clock.now() + 90000)
      clock.advance(90000)
      // Wait for the init's wait loop to observe the advanced clock instead of
      // betting on a fixed 150 ms sleep. The wait also ends as soon as the init
      // itself settles, so a failed init is reported immediately and the guard
      // only covers a genuinely stuck waiter; the assertion is unchanged.
      const advanced = await settleOrReach(advancedSeen, initDone)
      assert.equal(
        advanced,
        'reached',
        `the init must re-check its budget after virtual time advances (wait ended: ${advanced})`,
      )
      assert.equal(initSettled, false, 'the waiter must outlive the old 60 s budget')

      releaseMerge()
      const [merged, inited] = await Promise.all([mergePromise, initPromise])
      assert.equal(merged.ok, true, JSON.stringify(merged))
      assert.equal(inited.created, true)

      // The app-level waiter used the merge-derived budget, not 60 s, and it
      // really waited (the hold log is the durable evidence).
      const initHold = gitHolds(mergeTower).filter((hold) => hold.phase === 'init').at(-1)
      assert.ok(initHold, 'the waiting init must be recorded in lock-holds.jsonl')
      assert.equal(initHold.budgetMs, gitLockTimeoutMs(initTower.config))
      assert.ok(initHold.budgetMs > 60000, `budget ${initHold.budgetMs} must exceed the old 60 s default`)
      assert.ok(initHold.waitedMs >= 60000, `waitedMs ${initHold.waitedMs} must show the 90 s wait`)

      // (c) The lock is reported free after the merge finishes.
      const freeDoctor = await tools.get('tower_inspect').execute({ view: 'doctor', repoRoot: ctx.repo }, exec)
      assert.equal(freeDoctor.gitLock.held, false)
      assert.equal(freeDoctor.checks.find((entry) => entry.id === 'git-lock').status, 'pass')
    } finally {
      releaseMerge()
      await mergePromise.catch(() => {})
    }
  } finally {
    removeTemp(ctx.root)
  }
})

// F58, normal configuration: with no `core.autocrlf` override anywhere the
// mission branch must still contain exactly the file the worker wrote, and the
// merge must run. This is the other half of the bidirectional contract: the
// pathological case above and the ordinary case here both go through the same
// adapter checkout path.
test('a normal repository configuration keeps the mission diff to the files the worker wrote (F58)', async () => {
  const ctx = await mergeReadyMission('dsh-tower-git-autocrlf-normal-')
  try {
    const gate = await ctx.tower.evaluateGate({ missionId: 'M1', activity: {}, action: 'preflight' })
    assert.deepEqual(gate.changedFiles, ['src/a.txt'], JSON.stringify(gate.changedFiles))
    assert.equal(
      gate.blockers.some((blocker) => blocker.code === 'out-of-scope'),
      false,
      JSON.stringify(gate.blockers),
    )
    const merged = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(merged.ok, true, JSON.stringify(merged))
  } finally {
    removeTemp(ctx.root)
  }
})
