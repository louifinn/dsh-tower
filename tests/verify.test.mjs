import './helpers/ptc-stub.mjs'
// #202: a reviewer can produce verifiable run evidence instead of restating the
// worker's prose. These tests pin the whitelist boundary (there is no shell and
// no arbitrary command), the path rule, the timeout contract, and the recorded
// runIds that tower_complete/tower_review checks cite.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { FACADE_ACL } from '../domain/facade/acl.js'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { killProcessTree } from '../adapters/process-tree.js'
import { roleAllowsTool } from '../host/tool-profiles.js'
import { PRESET_ALLOWS } from '../domain/exposure.js'
import { Tower } from '../host/tower.js'
import { workerBriefing } from '../app/briefing.js'

// The slow fixture sleeps this long *before* writing its sentinel. The timeout
// case kills it with a 5s limit, so a descendant that survived the kill reveals
// itself about 3s into the assertion window that follows the call.
const SLOW_SLEEP_MS = 8000
const TIMEOUT_MS = 5000

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-verify-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function makeCtx() {
  const tools = new Map()
  let childSeq = 0
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => {
      childSeq += 1
      return {
        childId: `child-${childSeq}`,
        result: new Promise(() => {}), // #448: keep the manual plan attempt live until the worker reports through the protocol
      }
    },
    sendMessage: async () => {},
    listDescendants: async () => [],
  }
  const agentPresets = {
    list: async () => [
      { id: 'tower-worker' },
      { id: 'tower-reviewer' },
      { id: 'tower-survey' },
      { id: 'tower-survey-sandbox' },
    ],
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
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
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools }
}

/**
 * A completed mission with a committed `tests/pass.test.mjs`, a slow test for
 * the timeout case, and a live owning worker plus assigned reviewer — the two
 * actors the capability table admits to tower_verify (#252).
 */
async function makeVerificationFixture() {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  const call = (name, args, exec = towerExec) => {
    const tool = tools.get(name)
    assert.ok(tool, `${name} is registered`)
    return tool.execute(args, exec)
  }

  await call('tower_init', { repoRoot: repo })
  const planned = await call('tower_plan', {
    repoRoot: repo,
    missions: [
      { title: 'Verification surface', scope: ['tests/**'], tasks: ['write a test'], kind: 'build' },
      // F104 needs a second live mission: the guard under test is "this actor is
      // recorded on *that* mission", which is only observable when two exist.
      { title: 'A neighbouring mission', scope: ['tests/**'], tasks: ['write another test'], kind: 'build' },
    ],
  })
  const missionId = planned.missions[0].id
  const otherMissionId = planned.missions[1].id
  const worker = await call('tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
  const workerExec = { agent: { id: worker.agentId } }
  const worktree = worker.worktree.path
  const otherWorker = await call('tower_spawn', { repoRoot: repo, missionId: otherMissionId, role: 'worker' })
  const otherWorkerExec = { agent: { id: otherWorker.agentId } }
  const otherWorktree = otherWorker.worktree.path
  fs.mkdirSync(path.join(otherWorktree, 'tests'), { recursive: true })
  fs.writeFileSync(
    path.join(otherWorktree, 'tests', 'pass.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('two plus two', () => assert.equal(2 + 2, 4))\n",
  )
  git(otherWorktree, ['add', '-A'])
  git(otherWorktree, ['commit', '-m', 'add the neighbour mission test'])
  await call('tower_mission', { repoRoot: repo, missionId: otherMissionId, taskDone: 'write another test' })
  await call('tower_complete', { repoRoot: repo, missionId: otherMissionId, report: 'neighbour completed' }, otherWorkerExec)
  const otherReviewer = await call('tower_spawn', { repoRoot: repo, missionId: otherMissionId, role: 'reviewer' })
  const otherReviewerExec = { agent: { id: otherReviewer.agentId } }
  fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
  fs.writeFileSync(
    path.join(worktree, 'tests', 'pass.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 2))\n",
  )
  // R191 P1: the timeout receipt is only honest if the whole tree died. A plain
  // sleeping test is not evidence, because Windows tears a child down with its
  // parent's stdio pipes. So the fixture detaches a grandchild from every pipe
  // and lets *it* write the sentinel: a direct kill of the orchestrator leaves
  // that grandchild running, and only a real tree kill ends it. The sentinel
  // sits beside the repository, not inside it, so a survivor leaves evidence
  // without dirtying the worktree under test.
  const sentinel = path.join(root, 'orphan-sentinel.txt')
  const grandchild = path.join(root, 'orphan-grandchild.mjs')
  fs.writeFileSync(
    grandchild,
    `import fs from 'node:fs'\nawait new Promise((resolve) => setTimeout(resolve, ${SLOW_SLEEP_MS}))\nfs.writeFileSync(${JSON.stringify(sentinel)}, 'a descendant survived the timeout kill')\n`,
  )
  fs.writeFileSync(
    path.join(worktree, 'tests', 'slow.test.mjs'),
    `import { spawn } from 'node:child_process'\nimport test from 'node:test'\ntest('leaves a detached grandchild behind', async () => {\n  spawn(process.execPath, [${JSON.stringify(grandchild)}], { stdio: 'ignore', detached: true, windowsHide: true }).unref()\n  await new Promise((resolve) => setTimeout(resolve, 60000))\n})\n`,
  )
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', 'add verification fixture tests'])
  await call('tower_mission', { repoRoot: repo, missionId, taskDone: 'write a test' })
  await call('tower_complete', { repoRoot: repo, missionId, report: 'fixture completed' }, workerExec)
  const reviewer = await call('tower_spawn', { repoRoot: repo, missionId, role: 'reviewer' })
  const reviewerExec = { agent: { id: reviewer.agentId } }

  return {
    root,
    repo,
    ctx,
    tools,
    call,
    towerExec,
    worker,
    reviewer,
    otherWorker,
    otherReviewer,
    workerExec,
    otherWorkerExec,
    reviewerExec,
    missionId,
    worktree,
    sentinel,
    otherMissionId,
    otherWorktree,
    otherReviewerExec,
  }
}

async function readMission(repo, missionId) {
  const tower = await Tower.open(repo)
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === missionId)
  return { ...mission, testRuns: mission.testRuns ?? [] }
}

test('a reviewer runs the whitelist and every check records its own runId', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const value = await fixture.call(
      'tower_verify',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        checks: [
          { kind: 'tests', files: ['tests/pass.test.mjs'] },
          { kind: 'tsc' },
          { kind: 'shards', batch: 99 },
        ],
      },
      fixture.reviewerExec,
    )
    assert.equal(value.missionId, fixture.missionId)
    assert.equal(value.ok, false, 'the unavailable tsc and missing shard batch make the whole call not ok')
    assert.equal(value.checks.length, 3)
    const [testsCheck, tscCheck, shardCheck] = value.checks
    assert.equal(testsCheck.check, 'tests tests/pass.test.mjs')
    assert.equal(testsCheck.kind, 'tests')
    assert.equal(testsCheck.status, 'passed')
    assert.equal(testsCheck.exitCode, 0)
    assert.equal(testsCheck.command, 'node --test tests/pass.test.mjs')
    assert.match(testsCheck.summary, /1 passed/)
    assert.equal(testsCheck.truncated, false)
    assert.match(testsCheck.runId, /^run-\d+$/)
    assert.equal(tscCheck.status, 'unavailable')
    assert.match(tscCheck.summary, /spawn\.nodeModules: 'link'/, 'the remedy names the spawn link knob')
    assert.equal(shardCheck.kind, 'shards')
    assert.equal(shardCheck.check, 'shards:99')
    assert.equal(shardCheck.status, 'failed', 'a batch outside the plan fails without running anything')
    assert.match(shardCheck.summary, /does not exist/)

    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.status, 'completed', 'verification never changes the mission status')
    assert.equal(mission.testRuns.length, 3)
    assert.deepEqual(mission.testRuns.map((run) => run.id), [testsCheck.runId, tscCheck.runId, shardCheck.runId])
    assert.equal(mission.testRuns[0].status, 'passed')
    assert.equal(mission.testRuns[0].ok, true)
    // #325: the passing receipt records the runner's own per-test points and
    // executed count, not the old hard-coded empty list.
    assert.deepEqual(mission.testRuns[0].tests, [{ name: 'one plus one', ok: true }])
    assert.equal(mission.testRuns[0].count, 1)
    assert.equal(mission.testRuns[1].status, 'unavailable')
    assert.equal(mission.testRuns[1].ok, false)
    assert.equal(mission.testRuns[2].status, 'failed')
    assert.equal(mission.testRuns[2].batch, 99)
    // #252: every receipt records who produced it and the worktree tip it ran on.
    const tip = git(fixture.worktree, ['rev-parse', 'HEAD'])
    for (const [index, run] of mission.testRuns.entries()) {
      assert.equal(run.by, fixture.reviewer.name, 'the reviewer is recorded as the receipt source')
      assert.equal(run.role, 'reviewer')
      assert.equal(run.agentId, fixture.reviewer.agentId)
      assert.equal(run.commit, tip)
      assert.equal(run.tip, tip)
      assert.equal(value.checks[index].by, fixture.reviewer.name)
      assert.equal(value.checks[index].role, 'reviewer')
      assert.equal(value.checks[index].tip, tip)
    }
  } finally {
    removeTemp(fixture.root)
  }
})

test('anything outside the whitelist or the tests/ path rule is rejected before it runs', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const verify = (checks, extra = {}) =>
      fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.missionId, checks, ...extra }, fixture.reviewerExec)
    const rejected = (pattern) => (error) => error.code === 'invalid-argument' && pattern.test(error.message)

    await assert.rejects(verify([{ kind: 'shell', command: 'rm -rf /' }]), rejected(/unknown kind/), 'no shell kind exists')
    await assert.rejects(verify([{ kind: 'tests', files: ['../outside.test.mjs'] }]), rejected(/not a tests\/\*\.test\.mjs path/), 'no traversal')
    await assert.rejects(verify([{ kind: 'tests', files: [path.join(fixture.worktree, 'tests', 'pass.test.mjs')] }]), rejected(/not a tests\/\*\.test\.mjs path/), 'no absolute path')
    await assert.rejects(verify([{ kind: 'tests', files: ['tests/pass.test.mjs; rm -rf /'] }]), rejected(/not a tests\/\*\.test\.mjs path/), 'shell text is not a path')
    await assert.rejects(verify([{ kind: 'tests', files: ['tests/pass.test.mjs && touch evil'] }]), rejected(/not a tests\/\*\.test\.mjs path/), 'no command chaining')
    await assert.rejects(verify([{ kind: 'tests', files: ['src/out.test.mjs'] }]), rejected(/not a tests\/\*\.test\.mjs path/), 'only tests/ files')
    await assert.rejects(verify([{ kind: 'tests', files: ['tests/pass.test.mjs', 'tests/pass.test.mjs'] }]), rejected(/duplicate/))
    await assert.rejects(verify([{ kind: 'tsc', files: ['tests/pass.test.mjs'] }]), rejected(/takes no files/))
    await assert.rejects(verify([{ kind: 'shards', files: ['tests/pass.test.mjs'] }]), rejected(/takes no files/))
    await assert.rejects(verify([{ kind: 'shards', batch: 0 }]), rejected(/batch must be an integer 1-100/))
    await assert.rejects(verify([{ kind: 'shards', batch: 101 }]), rejected(/batch must be an integer 1-100/))
    await assert.rejects(verify([{ kind: 'tests', files: ['tests/pass.test.mjs'] }], { timeoutMs: 10 }), rejected(/timeoutMs/))
    await assert.rejects(verify([{ kind: 'tests', files: [] }]), rejected(/needs files/))

    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.testRuns.length, 0, 'a rejected request never starts a check')
    assert.equal(fs.existsSync(path.join(fixture.repo, 'evil')), false)
  } finally {
    removeTemp(fixture.root)
  }
})

test('a timeout kills the tree and records status "timeout"', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const started = Date.now()
    const value = await fixture.call(
      'tower_verify',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        checks: [{ kind: 'tests', files: ['tests/slow.test.mjs'] }],
        timeoutMs: TIMEOUT_MS,
      },
      fixture.reviewerExec,
    )
    assert.ok(Date.now() - started < 25000, 'the 30s test was killed by the 5s limit')
    assert.equal(value.ok, false)
    const check = value.checks[0]
    assert.equal(check.status, 'timeout')
    assert.match(check.summary, /timed out after 5000ms/)
    assert.equal(check.exitCode, null)
    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.testRuns.length, 1)
    assert.equal(mission.testRuns[0].status, 'timeout')
    assert.equal(mission.testRuns[0].ok, false)

    // R191 P1: the receipt claiming "timeout" is only true if the descendant
    // died. The fixture writes its sentinel SLOW_SLEEP_MS after it starts, so a
    // surviving `node --test` child would surface it inside this window while
    // the parent call has already returned a timeout receipt.
    await new Promise((resolve) => setTimeout(resolve, SLOW_SLEEP_MS + 2000))
    assert.equal(
      fs.existsSync(fixture.sentinel),
      false,
      'a test process outlived the timeout kill and wrote its sentinel; the tree is not actually killed',
    )
  } finally {
    removeTemp(fixture.root)
  }
})

test('a verify runId is citable by tower_complete checks and a bogus one is refused', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const verified = await fixture.call(
      'tower_verify',
      { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }] },
      fixture.reviewerExec,
    )
    const runId = verified.checks[0].runId
    assert.equal(runId, `run-1`)

    // Reopen the completed mission and complete it again citing the reviewer's
    // run: normalizeChecks resolves runId against the recorded testRuns, so the
    // citation is a proof the run exists, not free text.
    await reopenLegacyProtocol(fixture)
    await fixture.call(
      'tower_complete',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        report: 're-completed citing the reviewer run',
        checks: [{ name: 'reviewer verification', runId }],
      },
      fixture.workerExec,
    )
    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.status, 'completed')
    assert.deepEqual(mission.completionReport.checks, [{ name: 'reviewer verification', runId }])

    // A review check is a string list, so the reviewer cites the same run id
    // textually; the record keeps it byte-for-byte (#202 / M163 model).
    const review = await fixture.call(
      'tower_review',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        status: 'clean',
        merge: 'hold',
        // A clean verdict carries no findings (#282); the observable claim
        // lives in the decision and the cited run id.
        findings: [],
        decision: 'the tests kind reproduces the worker claim, citing the recorded run',
        checks: [runId],
      },
      fixture.reviewerExec,
    )
    // tower_review returns { review, branchTip, missionStatus, round, ... }; the
    // verdict row carries the checks the reviewer cited.
    assert.deepEqual(review.review.checks, [runId])

    await reopenLegacyProtocol(fixture)
    await assert.rejects(
      () =>
        fixture.call(
          'tower_complete',
          { repoRoot: fixture.repo, missionId: fixture.missionId, report: 'bogus citation', checks: [{ name: 'ghost', runId: 'run-99' }] },
          fixture.workerExec,
        ),
      (error) => error.code === 'invalid-argument' && /run-99/.test(error.message),
    )
  } finally {
    removeTemp(fixture.root)
  }
})

test('killProcessTree asks taskkill for the tree before any direct kill', async () => {
  // The injected seams record the order of operations. taskkill must be spawned
  // while the pid is still openable, and the direct kill must never come first:
  // on Windows `node --test` is an orchestrator whose per-file children die with
  // it only by accident, so a direct kill strands them (#202 R191 P1).
  const events = []

  const fakeSpawn = (command, args, options) => {
    events.push({ type: 'spawn', command, args, options })
    const emitter = {
      on(event, handler) {
        events.push({ type: `on:${event}` })
        if (event === 'close') setImmediate(() => handler(0))
        return emitter
      },
    }
    return emitter
  }

  await killProcessTree(
    { pid: 4321 },
    { platform: 'win32', spawn: fakeSpawn, kill: (pid, signal) => events.push({ type: 'kill', pid, signal }) },
  )

  assert.equal(events[0].type, 'spawn', 'taskkill is the first attempt')
  assert.equal(events[0].command, 'taskkill')
  assert.deepEqual(events[0].args, ['/pid', '4321', '/T', '/F'])
  assert.equal(events[0].options.windowsHide, true)
  assert.equal(events.some((event) => event.type === 'kill'), false, 'a successful taskkill needs no direct kill')

  // taskkill exiting non-zero (the pid was already gone: exit 128) must fall
  // back to the direct kill instead of trusting the failed attempt.
  const fallback = []
  const failingSpawn = () => ({
    on(event, handler) {
      if (event === 'close') setImmediate(() => handler(128))
      return this
    },
  })
  await killProcessTree(
    { pid: 99 },
    { platform: 'win32', spawn: failingSpawn, kill: (pid, signal) => fallback.push({ pid, signal }) },
  )
  assert.deepEqual(fallback, [{ pid: 99, signal: 'SIGKILL' }], 'a failed taskkill falls back to the direct kill')

  // A spawn that throws, and a taskkill that never reports, both hit the bound.
  const threw = []
  await killProcessTree(
    { pid: 7 },
    {
      platform: 'win32',
      spawn: () => {
        throw new Error('taskkill is not on PATH')
      },
      kill: (pid, signal) => threw.push({ pid, signal }),
    },
  )
  assert.deepEqual(threw, [{ pid: 7, signal: 'SIGKILL' }], 'a throw falls back to the direct kill')

  const hung = []
  await killProcessTree(
    { pid: 8 },
    { platform: 'win32', boundMs: 20, spawn: () => ({ on: () => {} }), kill: (pid, signal) => hung.push({ pid, signal }) },
  )
  assert.deepEqual(hung, [{ pid: 8, signal: 'SIGKILL' }], 'a taskkill that never settles hits the bound')
})

test('killProcessTree keeps the POSIX group kill and its direct fallback', async () => {
  // F107 gives POSIX a `ps` enumeration before it signals, so the injected
  // spawn seam now answers the table read. The group-kill contract is
  // unchanged: the group signal is the first attempt and the direct kill is
  // the fallback when the group cannot be signalled.
  const psSpawn = () => ({
    stdout: { on: (_event, handler) => setImmediate(() => handler(Buffer.from('500 1\n'))) },
    on(event, handler) {
      if (event === 'close') setImmediate(() => handler(0))
      return this
    },
  })
  const groupKilled = []
  await killProcessTree(
    { pid: 500 },
    { platform: 'linux', spawn: psSpawn, kill: (pid, signal) => groupKilled.push({ pid, signal }) },
  )
  assert.deepEqual(groupKilled, [{ pid: -500, signal: 'SIGKILL' }], 'the detached child leads its own process group')

  const direct = []
  await killProcessTree(
    { pid: 501 },
    {
      platform: 'darwin',
      spawn: psSpawn,
      kill: (pid, signal) => {
        if (pid < 0) throw new Error('no such process group')
        direct.push({ pid, signal })
      },
    },
  )
  assert.deepEqual(direct, [{ pid: 501, signal: 'SIGKILL' }], 'a missing group falls back to the direct kill')
})

test('a reviewer recorded on one mission cannot verify another mission', async () => {
  // F104: the role gate says "a reviewer"; the roster binding says *which*
  // mission's reviewer. Before the fix any assigned reviewer could run the
  // whitelist in any worktree and stamp receipts onto a mission it never saw.
  const fixture = await makeVerificationFixture()
  try {
    await assert.rejects(
      () =>
        fixture.call(
          'tower_verify',
          {
            repoRoot: fixture.repo,
            missionId: fixture.otherMissionId,
            checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }],
          },
          fixture.reviewerExec,
        ),
      (error) =>
        error.code === 'not-authorized' &&
        /does not participate in mission/.test(error.message) &&
        // Both ids are named, so the refusal explains the confusion.
        error.message.includes(fixture.otherMissionId) &&
        error.message.includes(fixture.missionId),
      'a reviewer bound to another mission is refused, not silently admitted',
    )
    const neighbour = await readMission(fixture.repo, fixture.otherMissionId)
    assert.equal(neighbour.testRuns.length, 0, 'the refused call took no receipt on the other mission')
    const own = await readMission(fixture.repo, fixture.missionId)
    assert.equal(own.testRuns.length, 0, 'the refused call took no receipt on its own mission either')
  } finally {
    removeTemp(fixture.root)
  }
})

test('an assigned reviewer still verifies, and its receipt lands on its own mission', async () => {
  // The binding must not lock out the legitimate caller. A receipt is stored
  // inside `mission.testRuns`, so its mission is structural rather than a field
  // on the receipt (tower_test receipts are shaped the same way): the proof is
  // that the run shows up under the reviewer's own mission and nowhere else.
  const fixture = await makeVerificationFixture()
  try {
    const value = await fixture.call(
      'tower_verify',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }],
      },
      fixture.reviewerExec,
    )
    assert.equal(value.ok, true)
    assert.equal(value.missionId, fixture.missionId)

    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.testRuns.length, 1)
    const [receipt] = mission.testRuns
    assert.equal(receipt.id, value.checks[0].runId, 'the returned runId is the stored receipt id')
    assert.equal(receipt.status, 'passed')
    assert.equal(receipt.by, fixture.reviewer.name, 'the receipt names the assigned reviewer')
    assert.equal(receipt.role, 'reviewer')
    assert.equal(receipt.commit, git(fixture.worktree, ['rev-parse', 'HEAD']))
    assert.equal(receipt.tip, receipt.commit)
    assert.equal((await readMission(fixture.repo, fixture.otherMissionId)).testRuns.length, 0, 'the run did not land on a neighbouring mission')

    // The neighbour's own reviewer is confined to its own mission in exactly the
    // same way, so the guard is a binding and not a single-mission special case.
    const neighbour = await fixture.call(
      'tower_verify',
      {
        repoRoot: fixture.repo,
        missionId: fixture.otherMissionId,
        checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }],
      },
      fixture.otherReviewerExec,
    )
    assert.equal(neighbour.missionId, fixture.otherMissionId)
    assert.equal(neighbour.checks[0].runId, 'run-1', 'run ids are minted per mission')
    assert.equal((await readMission(fixture.repo, fixture.missionId)).testRuns.length, 1)
    assert.equal((await readMission(fixture.repo, fixture.otherMissionId)).testRuns.length, 1)
  } finally {
    removeTemp(fixture.root)
  }
})

test('#252: the capability table admits the owning worker and the assigned reviewer', async () => {
  const fixture = await makeVerificationFixture()
  try {
    // M323: every role preset mounts the sole tower_script tool; capability ownership lives in the facade ACL.
    assert.ok(PRESET_ALLOWS['tower-reviewer'].includes('tower_script'))
    assert.ok(PRESET_ALLOWS['tower-worker'].includes('tower_script'), 'the owning worker shares the bounded facade runner')
    assert.ok(FACADE_ACL['verify.run'].roles.includes('worker'), 'owning worker owns verify.run')
    assert.ok(FACADE_ACL['verify.run'].roles.includes('reviewer'), 'assigned reviewer owns verify.run')
    assert.equal(FACADE_ACL['verify.run'].roles.includes('survey'), false, 'a survey has no worktree to verify')

    await assert.rejects(
      () =>
        fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'tsc' }] }, fixture.towerExec),
      (error) => error.code === 'not-authorized' && /owning worker or its assigned reviewer/.test(error.message),
      'an ordinary tower session is neither the owning worker nor the reviewer',
    )
    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.testRuns.length, 0, 'denied calls record nothing')
  } finally {
    removeTemp(fixture.root)
  }
})

test('#325: a failing test is named in the recorded receipt and its summary, not a trailing brace', async () => {
  const fixture = await makeVerificationFixture()
  try {
    fs.writeFileSync(
      path.join(fixture.worktree, 'tests', 'fail.test.mjs'),
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('the broken expectation', () => assert.equal(1, 2))",
        "test('the healthy control', () => assert.equal(2, 2))",
        '',
      ].join('\n'),
    )
    const value = await fixture.call(
      'tower_verify',
      { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'tests', files: ['tests/fail.test.mjs'] }] },
      fixture.reviewerExec,
    )
    assert.equal(value.ok, false)
    assert.equal(value.checks.length, 1)
    const check = value.checks[0]
    assert.equal(check.status, 'failed')
    assert.equal(check.exitCode, 1)
    assert.equal(check.summary, '1 failed: the broken expectation')
    assert.equal(check.summary.endsWith('}'), false, 'the assertion dump brace never becomes the summary')

    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.testRuns.length, 1)
    const [receipt] = mission.testRuns
    assert.equal(receipt.status, 'failed')
    assert.equal(receipt.ok, false)
    assert.equal(receipt.summary, check.summary)
    assert.equal(receipt.error, check.summary)
    assert.equal(receipt.count, 2, 'two tests really executed')
    assert.ok(Array.isArray(receipt.tests), 'the receipt carries per-test points')
    const failed = receipt.tests.find((entry) => entry.name === 'the broken expectation')
    const passed = receipt.tests.find((entry) => entry.name === 'the healthy control')
    assert.ok(failed, 'the failing test name is recorded')
    assert.equal(failed.ok, false)
    assert.ok(passed, 'the passing control is recorded too')
    assert.equal(passed.ok, true)

    // The recorded receipt is evidence of a failure, not a hollow pass: an
    // inconclusive-looking empty receipt cannot be confused with this one.
    assert.equal(receipt.tests.filter((entry) => entry.ok === false).length, 1)
  } finally {
    removeTemp(fixture.root)
  }
})

test('#252: the owning worker records a verification receipt, cites it on tower_complete, and preflight clears the warning', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const reopen = () => reopenLegacyProtocol(fixture)
    // N = 1 before the worker records a receipt: the completion claims the
    // command, but no test run at the tip corroborates it yet.
    await reopen()
    await fixture.call(
      'tower_complete',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        report: 'claim before worker verification',
        checks: [{ name: 'worker verification', command: 'node --test tests/pass.test.mjs', exitCode: 0 }],
      },
      fixture.workerExec,
    )
    const before = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId: fixture.missionId, view: 'preflight' })
    const beforeWarnings = before.warnings.filter((entry) => entry.code === 'checks-unverified')
    assert.equal(beforeWarnings.length, 1, JSON.stringify(before.warnings))
    assert.equal(beforeWarnings[0].check, 'worker verification')
    assert.equal(beforeWarnings[0].state, 'missing')
    const tip = before.branchTip
    assert.match(String(tip), /^[0-9a-f]{40}$/)

    await reopen()
    const verified = await fixture.call(
      'tower_verify',
      { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }] },
      fixture.workerExec,
    )
    assert.equal(verified.ok, true, JSON.stringify(verified))
    assert.equal(verified.by, fixture.worker.name)
    assert.equal(verified.role, 'worker')
    const runId = verified.checks[0].runId
    assert.equal(runId, 'run-1')
    assert.equal(verified.checks[0].by, fixture.worker.name)
    assert.equal(verified.checks[0].role, 'worker')
    assert.equal(verified.checks[0].tip, tip)

    const recorded = await readMission(fixture.repo, fixture.missionId)
    const receipt = recorded.testRuns.find((run) => run.id === runId)
    assert.ok(receipt, 'the worker receipt is stored on its own mission')
    assert.equal(receipt.by, fixture.worker.name)
    assert.equal(receipt.role, 'worker')
    assert.equal(receipt.agentId, fixture.worker.agentId)
    assert.equal(receipt.commit, tip)
    assert.equal(receipt.tip, tip)
    assert.equal(receipt.ok, true)
    assert.equal((await readMission(fixture.repo, fixture.otherMissionId)).testRuns.length, 0, 'the receipt stays on the owning mission')

    await fixture.call(
      'tower_complete',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        report: 'completed citing the owning worker receipt',
        checks: [{ name: 'worker verification', runId }],
      },
      fixture.workerExec,
    )
    const after = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId: fixture.missionId, view: 'preflight' })
    assert.deepEqual(after.warnings.filter((entry) => entry.code === 'checks-unverified'), [], 'N=1 drops to zero checks-unverified warnings')
    const row = after.checks.find((entry) => entry.name === 'worker verification')
    assert.ok(row, JSON.stringify(after.checks))
    assert.equal(row.state, 'passed')
    assert.equal(row.resolution, `passed at ${tip} (worker receipt by ${fixture.worker.name})`)
    assert.equal(row.by, fixture.worker.name)
    assert.equal(row.role, 'worker')
    assert.equal(row.commit, tip)
    assert.equal(row.runId, runId)
    assert.equal(after.branchTip, tip)
    assert.equal(after.ok, true)
  } finally {
    removeTemp(fixture.root)
  }
})

test('#252: a worker recorded on one mission cannot verify another mission', async () => {
  const fixture = await makeVerificationFixture()
  try {
    await assert.rejects(
      () =>
        fixture.call(
          'tower_verify',
          { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }] },
          fixture.otherWorkerExec,
        ),
      (error) =>
        error.code === 'not-authorized' &&
        /does not participate in mission/.test(error.message) &&
        error.message.includes(fixture.missionId) &&
        error.message.includes(fixture.otherMissionId),
      'a worker bound to another mission is refused by the mission-participation guard',
    )
    assert.equal((await readMission(fixture.repo, fixture.missionId)).testRuns.length, 0, 'the refused call took no receipt on the target mission')
    assert.equal((await readMission(fixture.repo, fixture.otherMissionId)).testRuns.length, 0, 'the refused call took no receipt on the caller mission either')
  } finally {
    removeTemp(fixture.root)
  }
})

test('#252: a reviewer receipt at the old tip does not satisfy a claim about the moved tip', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const oldTip = git(fixture.worktree, ['rev-parse', 'HEAD'])
    const reviewed = await fixture.call(
      'tower_verify',
      { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }] },
      fixture.reviewerExec,
    )
    assert.equal(reviewed.ok, true, JSON.stringify(reviewed))
    const runId = reviewed.checks[0].runId
    assert.equal(reviewed.checks[0].tip, oldTip)
    assert.equal(reviewed.checks[0].by, fixture.reviewer.name)
    assert.equal(reviewed.checks[0].role, 'reviewer')
    await reopenLegacyProtocol(fixture)
    await fixture.call(
      'tower_complete',
      {
        repoRoot: fixture.repo,
        missionId: fixture.missionId,
        report: 'completed citing the reviewer receipt at the old tip',
        checks: [{ name: 'reviewer verification', runId }],
      },
      fixture.workerExec,
    )
    const clean = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId: fixture.missionId, view: 'preflight' })
    assert.deepEqual(clean.warnings.filter((entry) => entry.code === 'checks-unverified'), [])
    const cleanRow = clean.checks.find((entry) => entry.name === 'reviewer verification')
    assert.equal(cleanRow.state, 'passed')
    assert.equal(cleanRow.resolution, `passed at ${oldTip} (reviewer receipt by ${fixture.reviewer.name})`)
    assert.equal(cleanRow.commit, oldTip)
    assert.equal(cleanRow.by, fixture.reviewer.name)
    assert.equal(cleanRow.role, 'reviewer')

    git(fixture.worktree, ['commit', '--allow-empty', '-m', 'move the tip past the reviewer receipt'])
    const moved = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId: fixture.missionId, view: 'preflight' })
    assert.notEqual(moved.branchTip, oldTip)
    const warning = moved.warnings.find((entry) => entry.code === 'checks-unverified')
    assert.ok(warning, JSON.stringify(moved.warnings))
    assert.equal(warning.check, 'reviewer verification')
    assert.equal(warning.state, 'stale')
    assert.equal(warning.resolution, `no recorded run at ${moved.branchTip}`)
    assert.match(warning.message, new RegExp(`no recorded run at ${moved.branchTip}`))
    assert.match(warning.message, new RegExp(oldTip))
    assert.match(warning.message, /reviewer receipt by/)
    const movedRow = moved.checks.find((entry) => entry.name === 'reviewer verification')
    assert.equal(movedRow.state, 'stale', 'a moved tip is never passed')
    assert.equal(movedRow.commit, oldTip, 'the stale row keeps the tip the receipt actually ran on')
    assert.notEqual(movedRow.state, 'passed')
    assert.equal(moved.ok, true, 'a stale receipt is advisory, never a blocker')
    assert.equal(moved.blockers.some((blocker) => blocker.code === 'checks-unverified'), false)
  } finally {
    removeTemp(fixture.root)
  }
})

/** A worker-session exec for tower_script, bound to the fixture's owning worker. */
function workerScriptExec(fixture) {
  return {
    agent: {
      id: fixture.worker.agentId,
      session: { header: { cwd: fixture.worktree, agentPreset: 'tower-worker' } },
    },
    signal: new AbortController().signal,
  }
}

/** Run one tower_script as the owning worker and parse the JSON it returns. */
async function workerScript(fixture, code) {
  const result = await fixture.call('tower_script', { code }, workerScriptExec(fixture))
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output)
}

// #396: this is the end-to-end proof for the worker briefing. A worker that
// only reports a shell command's exit code leaves no receipt and preflight
// warns checks-unverified; a worker following the briefing runs the real
// tower.verify.run at the tip, cites the returned runId on
// tower.mission.complete, and preflight clears the warning.
test('#396: a briefing-following worker completes with verify.run runIds and preflight clears checks-unverified', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const missionId = fixture.missionId
    const tower = await Tower.open(fixture.repo)
    const context = await tower.missionContext(missionId)
    const worktree = context.mission.worktree ?? fixture.worker.worktree
    const briefing = workerBriefing({
      repoRoot: tower.root,
      base: context.base,
      mission: { ...context.mission, worktree },
      deps: context.deps,
      worktree,
      reviews: context.reviews,
      findings: context.findings,
      completionReport: context.completionReport,
      instructions: null,
    })
    // Preconditions: the briefing really teaches the calls this worker follows.
    assert.ok(
      briefing.includes(`tower.verify.run({missionId:"${missionId}",checks:[{kind:"tests",files:["tests/<name>.test.mjs"]}]})`),
      'the worker briefing teaches verify.run for this mission',
    )
    assert.ok(
      briefing.includes(
        `tower.mission.complete({missionId:"${missionId}",report:"<full handoff>",checks:[{name:"<check name>",runId:"<runId from tower.verify.run>"}]})`,
      ),
      'the worker briefing teaches citing runIds on completion',
    )
    assert.ok(briefing.includes('Shell commands alone create no receipt'), 'the worker briefing denies receipt credit to shell-only checks')
    assert.ok(briefing.includes(`tower.verify.record({missionId:"${missionId}",name:"<declared check name>"`), 'the briefing also states the outside-run route')

    const head = git(fixture.worktree, ['rev-parse', 'HEAD'])
    await reopenLegacyProtocol(fixture)

    // First attempt: a shell command claimed directly in the completion report.
    // No verify.run (and no test.run) executed, so no receipt exists.
    const shellOnly = await workerScript(
      fixture,
      `const r = await tower.mission.complete({ missionId: ${JSON.stringify(missionId)}, report: 'shell-only claim', checks: [{ name: 'unit tests', command: 'node --test tests/pass.test.mjs', exitCode: 0, evidence: '1 passing' }], async: false }); return JSON.stringify({ ok: r.ok, output: r.output })`,
    )
    assert.equal(shellOnly.ok, true, shellOnly.output)
    const afterShell = await readMission(fixture.repo, missionId)
    assert.equal(afterShell.testRuns.length, 0, 'a shell command alone creates no receipt')
    assert.equal(afterShell.completionReport.checks[0].name, 'unit tests')
    const before = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId, view: 'preflight' })
    const beforeWarnings = before.warnings.filter((entry) => entry.code === 'checks-unverified')
    assert.equal(beforeWarnings.length, 1, JSON.stringify(before.warnings))
    assert.equal(beforeWarnings[0].check, 'unit tests')
    assert.equal(beforeWarnings[0].state, 'missing')
    assert.equal(before.ok, true, 'checks-unverified is advisory and never flips ok')
    assert.equal(before.blockers.some((blocker) => blocker.code === 'checks-unverified'), false)

    // Second attempt, following the briefing: the worker runs the whitelist at
    // the final tip, takes the runId from the receipt and cites it on completion.
    await reopenLegacyProtocol(fixture)
    const followed = await workerScript(
      fixture,
      `const verified = await tower.verify.run({ missionId: ${JSON.stringify(missionId)}, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }], async: false }); if (!verified.ok) return JSON.stringify({ stage: 'verify', ok: false, output: verified.output }); const receipt = verified.fields.checks[0]; await tower.inbox.list({}); await tower.inbox.ack({}); const completed = await tower.mission.complete({ missionId: ${JSON.stringify(missionId)}, report: 'verified at the final tip with a tip-bound receipt', checks: [{ name: 'unit tests', runId: receipt.runId }], async: false }); return JSON.stringify({ stage: 'complete', ok: completed.ok, completeOutput: completed.output, runId: receipt.runId, status: receipt.status, tip: receipt.tip, by: receipt.by, role: receipt.role })`,
    )
    assert.equal(followed.stage, 'complete', JSON.stringify(followed))
    assert.equal(followed.ok, true, followed.completeOutput)
    assert.equal(followed.runId, 'run-1', 'the synchronous verify.run result carries the minted receipt id')
    assert.equal(followed.status, 'passed')
    assert.equal(followed.tip, head, 'the receipt binds to the mission tip it ran on')
    assert.equal(followed.by, fixture.worker.name)
    assert.equal(followed.role, 'worker')

    const after = await readMission(fixture.repo, missionId)
    assert.equal(after.status, 'completed')
    assert.deepEqual(after.completionReport.checks, [{ name: 'unit tests', runId: followed.runId }], 'the completion cites the receipt by runId')
    assert.equal(after.testRuns.length, 1)
    assert.equal(after.testRuns[0].id, followed.runId)
    assert.equal(after.testRuns[0].commit, head)
    assert.equal(after.testRuns[0].tip, head)
    assert.equal(after.testRuns[0].ok, true)

    const clean = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId, view: 'preflight' })
    assert.deepEqual(clean.warnings.filter((entry) => entry.code === 'checks-unverified'), [], 'citing the tip-bound receipt clears checks-unverified')
    const row = clean.checks.find((entry) => entry.name === 'unit tests')
    assert.ok(row, JSON.stringify(clean.checks))
    assert.equal(row.state, 'passed')
    assert.equal(row.runId, followed.runId)
    assert.equal(row.commit, head)
    assert.equal(row.resolution, `passed at ${head} (worker receipt by ${fixture.worker.name})`)
    assert.equal(clean.branchTip, head)
    assert.equal(clean.ok, true)
  } finally {
    removeTemp(fixture.root)
  }
})

// #396: verify.record is only for outside runs. This pins the facade contract
// the briefing and protocol describe: the check name must already be declared,
// an explicit commit must be the full 40-character sha the run executed on,
// omitting commit binds the current tip, and only a passing run at the tip
// preflight reads clears checks-unverified. A failed run never clears it.
test('#396: verify.record outside runs need a declared name and clear checks-unverified only when passing at the tip', async () => {
  const fixture = await makeVerificationFixture()
  try {
    const missionId = fixture.missionId
    const head = git(fixture.worktree, ['rev-parse', 'HEAD'])
    const oldCommit = git(fixture.worktree, ['rev-parse', 'HEAD~1'])
    assert.match(oldCommit, /^[0-9a-f]{40}$/)
    await reopenLegacyProtocol(fixture)
    // The completion report declares the outside check name; only its citation
    // is missing, which is exactly what verify.record exists to corroborate.
    const declared = await workerScript(
      fixture,
      `const r = await tower.mission.complete({ missionId: ${JSON.stringify(missionId)}, report: 'declares a hand gate run outside Tower', checks: [{ name: 'manual gate' }], async: false }); return JSON.stringify({ ok: r.ok, output: r.output })`,
    )
    assert.equal(declared.ok, true, declared.output)

    const refused = await workerScript(
      fixture,
      `const r = await tower.verify.record({ missionId: ${JSON.stringify(missionId)}, name: 'not declared', ok: true }); return JSON.stringify({ ok: r.ok, code: r.fields && r.fields.code, output: r.output })`,
    )
    assert.equal(refused.ok, false, 'an undeclared check name is a business refusal')
    assert.equal(refused.code, 'invalid-argument')
    assert.match(refused.output, /never declared/)
    let state = await readMission(fixture.repo, missionId)
    assert.equal((state.checkRuns ?? []).length, 0, 'the refused record persists nothing')

    const oldRun = await workerScript(
      fixture,
      `const r = await tower.verify.record({ missionId: ${JSON.stringify(missionId)}, name: 'manual gate', ok: true, commit: ${JSON.stringify(oldCommit)}, detail: 'CI at an older commit' }); return JSON.stringify({ ok: r.ok, output: r.output, checkRun: r.fields && r.fields.checkRun, runId: r.fields && r.fields.runId })`,
    )
    assert.equal(oldRun.ok, true, oldRun.output)
    assert.equal(oldRun.checkRun.name, 'manual gate')
    assert.equal(oldRun.checkRun.ok, true)
    assert.equal(oldRun.checkRun.commit, oldCommit, 'an explicit commit is recorded as given')
    assert.equal(oldRun.checkRun.detail, 'CI at an older commit')
    assert.equal(oldRun.runId, undefined)
    state = await readMission(fixture.repo, missionId)
    assert.equal(state.testRuns.length, 0, 'verify.record writes no testRuns receipt')
    assert.equal(state.checkRuns.length, 1)
    let preflight = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId, view: 'preflight' })
    let warnings = preflight.warnings.filter((entry) => entry.code === 'checks-unverified')
    assert.equal(warnings.length, 1, JSON.stringify(preflight.warnings))
    assert.equal(warnings[0].check, 'manual gate')
    assert.equal(warnings[0].state, 'stale', 'a pass recorded at an older commit stays stale')
    assert.equal(preflight.checks.find((entry) => entry.name === 'manual gate').state, 'stale')
    assert.equal(preflight.ok, true, 'the stale outside run is advisory and never flips ok')
    assert.equal(preflight.blockers.some((blocker) => blocker.code === 'checks-unverified'), false)

    const tipRun = await workerScript(
      fixture,
      `const r = await tower.verify.record({ missionId: ${JSON.stringify(missionId)}, name: 'manual gate', ok: true, detail: 'CI rerun at the tip' }); return JSON.stringify({ ok: r.ok, output: r.output, checkRun: r.fields && r.fields.checkRun, runId: r.fields && r.fields.runId })`,
    )
    assert.equal(tipRun.ok, true, tipRun.output)
    assert.equal(tipRun.checkRun.ok, true)
    assert.equal(tipRun.checkRun.commit, head, 'omitting commit binds to the current mission branch tip')
    assert.equal(tipRun.checkRun.detail, 'CI rerun at the tip')
    assert.equal(tipRun.runId, undefined)
    state = await readMission(fixture.repo, missionId)
    assert.equal(state.testRuns.length, 0, 'an outside run mints no runId and no testRuns receipt')
    assert.equal(state.checkRuns.length, 2)
    preflight = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId, view: 'preflight' })
    assert.deepEqual(preflight.warnings.filter((entry) => entry.code === 'checks-unverified'), [], 'a passing outside run at the mission tip clears checks-unverified')
    const passedRow = preflight.checks.find((entry) => entry.name === 'manual gate')
    assert.equal(passedRow.state, 'passed')
    assert.equal(passedRow.commit, head)
    assert.equal(passedRow.resolution, `passed at ${head}`)

    // A later failing outside run at the tip is the newest evidence and keeps
    // the warning: recording an outside run never weakens checks-unverified.
    await new Promise((resolve) => setTimeout(resolve, 10))
    const failedRun = await workerScript(
      fixture,
      `const r = await tower.verify.record({ missionId: ${JSON.stringify(missionId)}, name: 'manual gate', ok: false, detail: 'CI rerun fails' }); return JSON.stringify({ ok: r.ok, output: r.output, checkRun: r.fields && r.fields.checkRun })`,
    )
    assert.equal(failedRun.ok, true, failedRun.output)
    assert.equal(failedRun.checkRun.ok, false)
    assert.equal(failedRun.checkRun.commit, head)
    preflight = await fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId, view: 'preflight' })
    warnings = preflight.warnings.filter((entry) => entry.code === 'checks-unverified')
    assert.equal(warnings.length, 1, JSON.stringify(preflight.warnings))
    assert.equal(warnings[0].check, 'manual gate')
    assert.equal(warnings[0].state, 'failed', 'a failing outside run never clears checks-unverified')
    assert.equal(preflight.checks.find((entry) => entry.name === 'manual gate').state, 'failed')
    assert.equal(preflight.ok, true)
  } finally {
    removeTemp(fixture.root)
  }
})

/**
 * #448 test-fixture adapter for historical protocol tests that "reopen" the
 * same completed mission through the legacy status tool and complete again as
 * the same worker. Production now keeps the terminal record immutable and
 * requires a new owning attempt; these protocol tests only exercise evidence
 * citation, so model a fresh writable cycle on the same fixture worker.
 */
async function reopenLegacyProtocol(fixture) {
  const tower = await Tower.open(fixture.repo)
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.missions.find((entry) => entry.id === fixture.missionId).status = 'active'
    for (const attempt of state.plan?.attemptLog ?? []) {
      if (attempt.missionId !== fixture.missionId || attempt.role !== 'worker' || attempt.state !== 'terminal') continue
      attempt.state = 'active'
      attempt.terminalOutcome = 'unknown'
      attempt.terminalAt = 'unknown'
      delete attempt.terminalDetail
      delete attempt.terminalCode
      delete attempt.terminalReceipt
      delete attempt.quarantine
      attempt.ownershipHistory = (attempt.ownershipHistory ?? []).filter((action) => action.action !== 'release')
      attempt.owner = attempt.ownershipHistory.at(-1)?.owner ?? attempt.owner
      attempt.dispatchOutcome = 'accepted'
    }
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = Date.now()
    await tower.writeState(state, held)
  })
}
