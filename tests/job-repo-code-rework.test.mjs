import './helpers/ptc-stub.mjs'
// M298 R381 rework (#260, F298-1/F298-2): commit-boundary cancellation.
//
// F298-1: an abort before the completion mutation/lock cancels with no
// completion written; an abort during/immediately after the completion state
// write lands settles completed with the real result and completed notice.
// F298-2: no receipt/red-proof write begins after abort; a write already in
// flight that lands remains evidence, no later write begins, and the outcome
// follows what actually landed (final verify/discovery write -> real pass/fail
// outcome; non-final write -> cancelled without claiming a pass). Discovery
// (tower_test/complete) and sync verify/test coverage included.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { runtimeState, towerDeps } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { validateState } from '../domain/state.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeCtx() {
  const tools = new Map()
  const disposers = []
  let seq = 0
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => {
      seq += 1
      return {
        childId: `child-${seq}`,
        result: new Promise(() => {}), // #448: keep the manual plan attempt live until the worker reports through the protocol
      }
    },
    sendMessage: async () => {},
    listDescendants: async () => [],
    interrupt: () => {},
  }
  const agentPresets = {
    list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }, { id: 'tower-survey-sandbox' }],
  }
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
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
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
      restrict() {},
    },
    systemPrompt: { section() {} },
    emit() {},
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return {
    ctx,
    tools,
    disposeAll() {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // best effort cleanup
        }
      }
    },
  }
}

function installTools(options = {}) {
  const harness = makeCtx()
  registerTowerTools(harness.ctx, options)
  withRepoRootCwd(harness.tools)
  return { ...harness, runtime: runtimeState.jobsRuntime }
}

function seedRepo(prefix, baseFiles = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  for (const [rel, content] of Object.entries(baseFiles)) {
    const target = path.join(repo, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function writeRepoConfig(repo, value) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value))
}

function writeWorktreeFiles(worktree, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(worktree, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', message])
}

/**
 * Real initialized repo/mission/worktree with an optional patch hook for the
 * background runner's fresh Tower instance (#260 uses the runtime's injectable
 * openTower option; nothing debug-only or shipped is added).
 */
async function missionFixture(prefix, { tasks = ['write files'], repoConfig = null, baseFiles = {}, setup, patchTower } = {}) {
  const { root, repo } = seedRepo(prefix, baseFiles)
  if (repoConfig) writeRepoConfig(repo, repoConfig)
  const jobsOption = patchTower
    ? { jobs: { openTower: async (repoRoot) => { const fresh = await Tower.open(repoRoot, towerDeps()); await patchTower(fresh, repoRoot); return fresh } } }
    : {}
  const harness = installTools(jobsOption)
  const call = (name, args, exec = { agent: { id: 'tower-agent' } }) => harness.tools.get(name).execute(args, exec)
  try {
    await call('tower_init', { repoRoot: repo })
    const planned = await call('tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Rework cancellation job', scope: ['src/**', 'tests/**', 'package.json', '*.mjs'], tasks, kind: 'build' }],
    })
    const missionId = planned.missions[0].id
    const worker = await call('tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    const workerExec = { agent: { id: worker.agentId } }
    const worktree = worker.worktree.path
    if (setup) await setup({ root, repo, worktree })
    for (const task of tasks) await call('tower_mission', { repoRoot: repo, missionId, taskDone: task })
    return { root, repo, tools: harness.tools, disposeAll: harness.disposeAll, runtime: harness.runtime, call, missionId, worker, workerExec, worktree }
  } catch (error) {
    harness.disposeAll()
    removeTemp(root)
    throw error
  }
}

async function driveIdle(runtime) {
  await runtime.waitForIdle()
  await new Promise((resolve) => setImmediate(resolve))
}

async function bounded(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function readState(repo) {
  const tower = await Tower.open(repo)
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  validateState(state)
  return state
}

const PASS_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 2))\n"
const PASS_TEST_2 = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('two plus two', () => assert.equal(2 + 2, 4))\n"
const FAIL_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 3))\n"
const PASSING_TAP = "node -e \"console.log('TAP version 13'); console.log('ok 1 - pass'); console.log('1..1'); console.log('# tests 1'); console.log('# pass 1'); console.log('# fail 0')\""

function discoveryPackage(command) {
  return JSON.stringify({
    name: 'rework-job-fixture',
    version: '1.0.0',
    tower: { testDiscovery: { version: 1, commands: [{ id: 'smoke', command, format: 'node-tap' }] } },
  })
}

function jobNotices(state) {
  return state.messages.filter((message) => message.from === 'tower-jobs')
}

test('F298-1: abort immediately after the completion state write lands settles completed with the real result and one completed notice (never cancelled)', async () => {
  let controller = null
  const fix = await missionFixture('dsh-tower-r381-complete-landed-', {
    repoConfig: { tests: { admission: 'complete', timeoutMs: 20000 } },
    tasks: ['write files', 'run discovery'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage(PASSING_TAP) }, 'completion commit fixture'),
    patchTower: (fresh) => {
      const originalWriteState = fresh.writeState.bind(fresh)
      fresh.writeState = async (state, held) => {
        const written = await originalWriteState(state, held)
        // Simulate the turn abort arriving immediately after the durable
        // completion transaction has landed (mission status is completed in
        // the document just written). Discovery's earlier receipt write and
        // the later job-row settlement do not trigger this hook.
        if (controller && !controller.signal.aborted && state.missions?.some((mission) => mission.id === 'M1' && mission.status === 'completed')) {
          controller.abort(new Error('turn aborted immediately after the completion state write landed'))
        }
        return written
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'done', async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await bounded(driveIdle(fix.runtime), 30000, 'the completion job whose write landed under abort')
    assert.equal(controller.signal.aborted, true, 'the abort hook actually fired')
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'completed', 'a landed completion settles completed, never cancelled')
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.equal(job.result.summary, 'completed M1 (1 commit)')
    assert.equal(job.result.data.commits, 1)
    assert.equal(job.result.data.status, 'completed')
    assert.equal(job.result.data.mission.id, 'M1')
    assert.equal(job.result.data.mission.status, 'completed')
    assert.equal(state.jobs.filter((entry) => entry.status === 'cancelled').length, 0)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'completed')
    assert.equal(mission.completionReport.report, 'done')
    assert.equal(mission.testRuns.length, 1)
    assert.equal(mission.testRuns[0].ok, true)
    const notices = jobNotices(state)
    assert.equal(notices.length, 1, 'one completed notice and no cancelled notice')
    assert.equal(notices[0].id, job.noticeId)
    assert.equal(notices[0].to, fix.worker.name)
    assert.match(notices[0].subject, /job-1 completed: complete M1/)
    assert.match(notices[0].body, /completed M1 \(1 commit\)/)
    assert.equal(state.messages.some((message) => /cancelled/i.test(`${message.subject} ${message.body}`)), false)
    assert.equal(fix.runtime.lastSettlement.jobId, 'job-1')
    assert.equal(fix.runtime.lastSettlement.status, 'completed')
    assert.equal(fix.runtime.lastSettlement.settled, true)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-1: abort at completion state-lock acquisition settles cancelled, leaves the mission active and writes no completion report', async () => {
  let controller = null
  const fix = await missionFixture('dsh-tower-r381-complete-lockabort-', {
    tasks: ['write files'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n' }, 'completion lock fixture'),
    patchTower: (fresh) => {
      const originalWithStateLock = fresh.withStateLock.bind(fresh)
      fresh.withStateLock = async (fn, options = {}) => {
        // The background completion hands the runtime's linked signal (which
        // is not the test's submitting-turn controller object) to the
        // state-lock acquisition. Abort the submitting turn here; the runtime
        // listener aborts the linked signal, and the real withLock then rejects
        // with the catalogued cancelled-wait error before acquiring the lock.
        if (controller && !controller.signal.aborted && options?.signal) {
          controller.abort(new Error('turn aborted while waiting for the completion state lock'))
        }
        return originalWithStateLock(fn, options)
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'never written', async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await bounded(driveIdle(fix.runtime), 30000, 'the completion job cancelled at lock acquisition')
    assert.equal(controller.signal.aborted, true)
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_complete was cancelled while waiting for the complete/)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.completionReport ?? null, null, 'no completion report was written')
    assert.equal(mission.testRuns ?? null, null)
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: complete M1/)
    assert.equal(state.messages.some((message) => /job-1 completed/.test(message.subject)), false)
    assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
    assert.equal(fix.runtime.lastSettlement.settled, true)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-1: abort after the completion lock is acquired but before the mutation inside the transaction settles cancelled with no completion written', async () => {
  let controller = null
  const fix = await missionFixture('dsh-tower-r381-complete-mutationabort-', {
    tasks: ['write files'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n' }, 'completion mutation fixture'),
    patchTower: (fresh) => {
      const originalWithStateLock = fresh.withStateLock.bind(fresh)
      const originalLoad = fresh.load.bind(fresh)
      let insideLock = false
      fresh.withStateLock = async (fn, options = {}) => {
        insideLock = true
        try {
          return await originalWithStateLock(fn, options)
        } finally {
          insideLock = false
        }
      }
      fresh.load = async (options) => {
        const state = await originalLoad(options)
        // Abort only after the state read inside the completion state-lock
        // transaction returns (the earlier pre-lock checkCompletion /
        // missionContext reads are outside the lock), before the mutation and
        // state-write boundaries.
        if (insideLock && controller && !controller.signal.aborted) {
          controller.abort(new Error('turn aborted after the completion state-lock mutation began'))
        }
        return state
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'never written', async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    await bounded(driveIdle(fix.runtime), 30000, 'the completion job cancelled inside the lock before its mutation')
    assert.equal(controller.signal.aborted, true)
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_complete was cancelled after loading state and before the completion mutation began; no completion was written/)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.completionReport ?? null, null, 'no completion report was written')
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: complete M1/)
    assert.match(notices[0].body, /cancelled/)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2: abort after verify children finish but before the first receipt write begins settles cancelled and records no receipt or red proof', async () => {
  let controller = null
  let abortedAtRecord = false
  const fix = await missionFixture('dsh-tower-r381-verify-before-write-', {
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST }, 'verify pre-receipt fixture'),
    patchTower: (fresh) => {
      const originalRecordTestRun = fresh.recordTestRun.bind(fresh)
      fresh.recordTestRun = async (input) => {
        // The child checks have returned and runVerifyChecks reached the first
        // receipt write. Abort immediately before the app recording layer's
        // cancellable lock wait/write begins.
        if (controller && !controller.signal.aborted) {
          abortedAtRecord = true
          controller.abort(new Error('turn aborted after checks finished before first receipt write'))
        }
        return originalRecordTestRun(input)
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }], async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await bounded(driveIdle(fix.runtime), 20000, 'the verify job aborted before its first receipt write')
    assert.equal(abortedAtRecord, true)
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_verify was cancelled before the test receipt write began; no receipt was written/)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.testRuns ?? null, null, 'no receipt write began after abort')
    assert.equal(mission.redProofs ?? null, null, 'no red proof was recorded')
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: verify M1/)
    assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2: abort during the first of two in-flight verify receipt writes that lands keeps that receipt as evidence, starts no second write, and settles cancelled without a pass', async () => {
  let controller = null
  let receiptCalls = 0
  let writes = 0
  const fix = await missionFixture('dsh-tower-r381-verify-first-landed-', {
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST, 'tests/pass2.test.mjs': PASS_TEST_2 }, 'verify two-receipt fixture'),
    patchTower: (fresh) => {
      const originalRecordTestRun = fresh.recordTestRun.bind(fresh)
      fresh.recordTestRun = async (input) => {
        receiptCalls += 1
        return originalRecordTestRun(input)
      }
      const originalWriteState = fresh.writeState.bind(fresh)
      fresh.writeState = async (state, held) => {
        const written = await originalWriteState(state, held)
        writes += 1
        // The first receipt's durable state write landed. Abort now, while its
        // recordTestRun call is still returning to the verify loop.
        if (writes === 1 && controller && !controller.signal.aborted) {
          controller.abort(new Error('turn aborted during the first verify receipt write that landed'))
        }
        return written
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_verify').execute({
      repoRoot: fix.repo,
      missionId: fix.missionId,
      checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }, { kind: 'tests', files: ['tests/pass2.test.mjs'] }],
      async: true,
    }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    await bounded(driveIdle(fix.runtime), 20000, 'the verify job whose first receipt write landed under abort')
    assert.equal(receiptCalls, 1, 'no second recordTestRun call began after the abort')
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled', 'the pipeline stopped before the second write; the job does not claim a pass')
    assert.equal(job.result, null, 'a cancelled job never carries a passing result')
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_verify was cancelled before the next test-run receipt write began; 1 already-recorded receipt\(s\) remain evidence/)
    assert.equal(job.error.details.receipts.length, 1)
    assert.equal(job.error.details.receipts[0].runId, 'run-1')
    assert.equal(job.error.details.receipts[0].status, 'passed')
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.testRuns.length, 1, 'only the already-landed receipt remains; the second write never began')
    assert.equal(mission.testRuns[0].id, 'run-1')
    assert.equal(mission.testRuns[0].ok, true, 'the committed receipt remains real evidence of the first check')
    assert.equal(mission.testRuns[0].status, 'passed')
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: verify M1/)
    assert.equal(state.messages.some((message) => /job-1 completed/.test(message.subject)), false)
    assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2: abort during the final single verify receipt write that lands settles the real completed or failed outcome (never cancelled)', async () => {
  for (const [label, testFile, expectedStatus, expectedOk, expectedCode] of [
    ['pass', 'tests/pass.test.mjs', 'completed', true, null],
    ['fail', 'tests/fail.test.mjs', 'failed', null, 'tests-failed'],
  ]) {
    let controller = null
    const fix = await missionFixture(`dsh-tower-r381-verify-final-${label}-`, {
      setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST, 'tests/fail.test.mjs': FAIL_TEST }, `${label} final verify receipt fixture`),
      patchTower: (fresh) => {
        const originalWriteState = fresh.writeState.bind(fresh)
        let writes = 0
        fresh.writeState = async (state, held) => {
          const written = await originalWriteState(state, held)
          writes += 1
          if (writes === 1 && controller && !controller.signal.aborted) {
            controller.abort(new Error('turn aborted during the final verify receipt write that landed'))
          }
          return written
        }
      },
    })
    try {
      controller = new AbortController()
      const accepted = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: [testFile] }], async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
      assert.equal(accepted.accepted, true)
      await bounded(driveIdle(fix.runtime), 20000, `the verify job whose final ${label} receipt landed under abort`)
      const state = await readState(fix.repo)
      const job = state.jobs.find((entry) => entry.id === 'job-1')
      assert.equal(job.status, expectedStatus, `${label}: the landed final write determines the real outcome`)
      const mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.testRuns.length, 1)
      assert.equal(mission.testRuns[0].id, 'run-1')
      assert.equal(mission.testRuns[0].ok, expectedOk === true)
      assert.equal(mission.testRuns[0].status, expectedStatus === 'completed' ? 'passed' : 'failed')
      const notices = jobNotices(state)
      assert.equal(notices.length, 1)
      if (expectedStatus === 'completed') {
        assert.equal(job.error, null)
        assert.equal(job.result.ok, true)
        assert.match(job.result.summary, /verified M1: 1\/1 checks passed/)
        assert.deepEqual(job.result.runIds, ['run-1'])
        assert.match(notices[0].subject, /job-1 completed: verify M1/)
        assert.equal(fix.runtime.lastSettlement.status, 'completed')
      } else {
        assert.equal(job.result, null)
        assert.equal(job.error.code, expectedCode)
        assert.match(notices[0].subject, /job-1 failed: verify M1/)
        assert.equal(fix.runtime.lastSettlement.status, 'failed')
      }
    } finally {
      fix.disposeAll()
      removeTemp(fix.root)
    }
  }
})

test('F298-2 red proof: abort after the red-check test receipt lands stops the red-proof write; the receipt stays evidence and the job is cancelled, never a verified pass', async () => {
  let controller = null
  let abortedAfterReceipt = false
  const fix = await missionFixture('dsh-tower-r381-verify-red-abort-', {
    tasks: ['fix the bug with a regression test'],
    baseFiles: { 'src/add.mjs': 'export function add(a, b) { return a - b } // bug at base\n' },
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, {
      'src/add.mjs': 'export function add(a, b) { return a + b }\n',
      'tests/add.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\ntest('adds two numbers with the fix', () => assert.equal(add(2, 3), 5))\n",
    }, 'fix add and add regression'),
    patchTower: (fresh) => {
      const originalRecordTestRun = fresh.recordTestRun.bind(fresh)
      fresh.recordTestRun = async (input) => {
        const stored = await originalRecordTestRun(input)
        if (input.tool === 'tower_verify' && input.phase === 'record-receipt' && controller && !controller.signal.aborted) {
          abortedAfterReceipt = true
          controller.abort(new Error('turn aborted after the red-check test receipt landed before the red-proof write'))
        }
        return stored
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'red', files: ['tests/add.test.mjs'] }], async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    await bounded(driveIdle(fix.runtime), 30000, 'the red-proof job aborted after its test receipt landed')
    assert.equal(abortedAfterReceipt, true)
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled', 'a cancelled verify job never claims the verified red pass')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_verify was cancelled before the red-proof write began; 1 already-recorded receipt\(s\) remain evidence/)
    assert.equal(job.error.details.receipts.length, 1)
    assert.equal(job.error.details.receipts[0].runId, 'run-1')
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.testRuns.length, 1, 'the landed red-check receipt remains evidence')
    assert.equal(mission.testRuns[0].id, 'run-1')
    assert.equal(mission.testRuns[0].ok, true)
    assert.equal(mission.testRuns[0].kind, 'red')
    assert.equal(mission.redProofs ?? null, null, 'no red-proof write began after abort')
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: verify M1/)
    assert.equal(state.messages.some((message) => /job-1 completed/.test(message.subject)), false)
    // Direct app-layer coverage: an already-aborted signal is refused before
    // validating or acquiring the lock, so no red-proof write starts.
    const tower = await Tower.open(fix.repo)
    const aborted = new AbortController()
    aborted.abort(new Error('already cancelled before red-proof recording'))
    await assert.rejects(
      tower.recordRedProof({ missionId: fix.missionId, signal: aborted.signal, tool: 'tower_verify', phase: 'record-red-proof' }),
      (error) => error?.code === 'cancelled' && /tower_verify was cancelled before the red-proof write began; no red proof was recorded/.test(error.message),
    )
    const after = await readState(fix.repo)
    assert.equal(after.missions.find((entry) => entry.id === 'M1').redProofs ?? null, null)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2 discovery: tower_test aborted after the discovery command finished but before its receipt write settles cancelled with no receipt', async () => {
  let controller = null
  let abortedAtRecord = false
  const fix = await missionFixture('dsh-tower-r381-test-before-write-', {
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'package.json': discoveryPackage(PASSING_TAP) }, 'test pre-receipt fixture'),
    patchTower: (fresh) => {
      const originalRecordTestRun = fresh.recordTestRun.bind(fresh)
      fresh.recordTestRun = async (input) => {
        if (controller && !controller.signal.aborted) {
          abortedAtRecord = true
          controller.abort(new Error('turn aborted after discovery command finished before receipt write'))
        }
        return originalRecordTestRun(input)
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_test').execute({ repoRoot: fix.repo, missionId: fix.missionId, async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await bounded(driveIdle(fix.runtime), 20000, 'the discovery job aborted before its receipt write')
    assert.equal(abortedAtRecord, true)
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_test was cancelled before the test receipt write began; no receipt was written/)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.testRuns ?? null, null, 'no discovery receipt write began after abort')
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: test M1/)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2 discovery: tower_test whose final discovery receipt write lands under abort settles the real completed outcome with the receipt', async () => {
  let controller = null
  const fix = await missionFixture('dsh-tower-r381-test-final-landed-', {
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'package.json': discoveryPackage(PASSING_TAP) }, 'test final receipt fixture'),
    patchTower: (fresh) => {
      const originalWriteState = fresh.writeState.bind(fresh)
      let writes = 0
      fresh.writeState = async (state, held) => {
        const written = await originalWriteState(state, held)
        writes += 1
        if (writes === 1 && controller && !controller.signal.aborted) {
          controller.abort(new Error('turn aborted during the final discovery receipt write that landed'))
        }
        return written
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_test').execute({ repoRoot: fix.repo, missionId: fix.missionId, async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    await bounded(driveIdle(fix.runtime), 20000, 'the discovery job whose final receipt write landed under abort')
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'completed')
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.match(job.result.summary, /test discovery passed for M1: 1 test\(s\), receipt run-1/)
    assert.deepEqual(job.result.runIds, ['run-1'])
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.testRuns.length, 1)
    assert.equal(mission.testRuns[0].id, 'run-1')
    assert.equal(mission.testRuns[0].ok, true)
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 completed: test M1/)
    assert.equal(fix.runtime.lastSettlement.status, 'completed')
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2 completion discovery: abort during the in-flight discovery receipt write that lands cancels the completion job with the receipt kept and no completion written', async () => {
  let controller = null
  const fix = await missionFixture('dsh-tower-r381-complete-receipt-landed-', {
    repoConfig: { tests: { admission: 'complete', timeoutMs: 20000 } },
    tasks: ['write files', 'run discovery'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage(PASSING_TAP) }, 'completion discovery receipt fixture'),
    patchTower: (fresh) => {
      const originalWriteState = fresh.writeState.bind(fresh)
      let writes = 0
      fresh.writeState = async (state, held) => {
        const written = await originalWriteState(state, held)
        writes += 1
        // First durable write in this background completion is the discovery
        // receipt (mission still active, no completion report).
        if (writes === 1 && controller && !controller.signal.aborted) {
          controller.abort(new Error('turn aborted during the completion discovery receipt write that landed'))
        }
        return written
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'never written', async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    await bounded(driveIdle(fix.runtime), 30000, 'the completion job whose discovery receipt landed under abort')
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active', 'no completion write started after the abort was observed')
    assert.equal(mission.completionReport ?? null, null)
    assert.equal(mission.testRuns.length, 1, 'the landed discovery receipt remains evidence')
    assert.equal(mission.testRuns[0].id, 'run-1')
    assert.equal(mission.testRuns[0].ok, true)
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: complete M1/)
    assert.equal(state.jobs.some((entry) => entry.status === 'completed'), false)
    assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2 completion discovery: abort after the discovery command finishes before its receipt write begins settles cancelled with no receipt and no completion', async () => {
  let controller = null
  let abortedAtRecord = false
  const fix = await missionFixture('dsh-tower-r381-complete-before-receipt-', {
    repoConfig: { tests: { admission: 'complete', timeoutMs: 20000 } },
    tasks: ['write files', 'run discovery'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage(PASSING_TAP) }, 'completion pre-receipt fixture'),
    patchTower: (fresh) => {
      const originalRecordTestRun = fresh.recordTestRun.bind(fresh)
      fresh.recordTestRun = async (input) => {
        if (controller && !controller.signal.aborted) {
          abortedAtRecord = true
          controller.abort(new Error('turn aborted after completion discovery finished before receipt write'))
        }
        return originalRecordTestRun(input)
      }
    },
  })
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'never written', async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    await bounded(driveIdle(fix.runtime), 30000, 'the completion job aborted before its discovery receipt write')
    assert.equal(abortedAtRecord, true)
    const state = await readState(fix.repo)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'cancelled')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'cancelled')
    assert.match(job.error.message, /tower_complete was cancelled before the test receipt write began; no receipt was written/)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.completionReport ?? null, null)
    assert.equal(mission.testRuns ?? null, null, 'no discovery receipt write began after abort')
    const notices = jobNotices(state)
    assert.equal(notices.length, 1)
    assert.match(notices[0].subject, /job-1 cancelled: complete M1/)
    assert.equal(state.jobs.some((entry) => entry.status === 'completed'), false)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('F298-2 sync coverage: synchronous verify and tower_test with a live non-aborted signal keep the existing payload bytes and record receipts normally', async () => {
  const fix = await missionFixture('dsh-tower-r381-sync-unchanged-', {
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST, 'package.json': discoveryPackage(PASSING_TAP) }, 'sync fixture'),
  })
  try {
    const controller = new AbortController()
    const workerExec = { agent: { id: fix.worker.agentId }, signal: controller.signal }
    const verified = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }], async: false }, workerExec)
    const tip = git(fix.worktree, ['rev-parse', 'HEAD'])
    const normalized = JSON.stringify(verified).replace(/"durationMs":\d+/g, '"durationMs":<ms>')
    const expected = `{"ok":true,"missionId":"M1","by":"${fix.worker.name}","role":"worker","treeTip":null,"checks":[{"check":"tests tests/pass.test.mjs","kind":"tests","command":"node --test tests/pass.test.mjs","status":"passed","exitCode":0,"durationMs":<ms>,"summary":"1 passed","truncated":false,"runId":"run-1","by":"${fix.worker.name}","role":"worker","tip":"${tip}"}]}`
    assert.equal(normalized, expected, 'sync verify bytes keep the historical object and key order')
    assert.equal(Object.hasOwn(verified, 'accepted'), false)
    const tested = await fix.tools.get('tower_test').execute({ repoRoot: fix.repo, missionId: fix.missionId, async: false }, workerExec)
    assert.deepEqual(Object.keys(tested), ['ok', 'configured', 'treeTip', 'tests', 'commands', 'receipt'])
    assert.equal(tested.ok, true)
    assert.equal(tested.configured, true)
    assert.equal(tested.receipt.id, 'run-2')
    assert.equal(tested.receipt.ok, true)
    assert.equal(Object.hasOwn(tested, 'accepted'), false)
    assert.equal(Object.hasOwn(tested, 'error'), false)
    const state = await readState(fix.repo)
    assert.equal(state.jobs ?? null, null)
    assert.equal(state.missions[0].testRuns.length, 2)
    assert.deepEqual(state.missions[0].testRuns.map((run) => run.id), ['run-1', 'run-2'])
    assert.equal(fix.runtime.pendingJobIds.length, 0)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})
