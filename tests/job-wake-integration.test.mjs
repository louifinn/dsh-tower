import './helpers/ptc-stub.mjs'
// #262 live-owner wake wired into real async Tower tools against a fake Host
// `ctx.get('agents')` registry (installed Host 0.3.0-rc.3 contract). Covers
// async merge/verify/test/complete success and failure, idle followup, busy
// steer, absent owner, notice-before-wake ordering, lock-free wake and an
// abort-after-commit completion that still settles completed and wakes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { runtimeState, towerDeps } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { validateState } from '../domain/state.js'
import { settleJob } from '../app/jobs.js'

const TOWER_EXEC = { agent: { id: 'tower-agent' } }
const PASS_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 2))\n"
const FAIL_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 3))\n"
const PASSING_TAP = "node -e \"console.log('TAP version 13'); console.log('ok 1 - pass'); console.log('1..1'); console.log('# tests 1'); console.log('# pass 1'); console.log('# fail 0')\""

function discoveryPackage(command) {
  return JSON.stringify({
    name: 'wake-repo-code-fixture',
    version: '1.0.0',
    tower: { testDiscovery: { version: 1, commands: [{ id: 'smoke', command, format: 'node-tap' }] } },
  })
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function createAgents(initial = []) {
  const map = new Map(initial.map((agent) => [agent.id, agent]))
  const lookups = []
  return {
    lookups,
    add(agent) {
      map.set(agent.id, agent)
      return agent
    },
    remove(id) {
      map.delete(id)
    },
    get(id) {
      lookups.push(id)
      return map.get(id)
    },
  }
}

function makeAgent({ id, status = 'idle', onFollowup, onSteer }) {
  const calls = []
  return {
    id,
    status,
    calls,
    followup(message) {
      calls.push({ delivery: 'followup', message })
      onFollowup?.(message, calls)
    },
    steer(message) {
      calls.push({ delivery: 'steer', message })
      onSteer?.(message, calls)
    },
  }
}

function createTracker() {
  return { lockDepth: 0, events: [], marked: new Set() }
}

function assertNoWakeErrors(runtime) {
  assert.deepEqual(runtime.errors.filter((entry) => ['wake', 'wake-mark', 'settle'].includes(entry.phase)), [], 'no wake or settlement diagnostics were logged')
}

/** Wrap the runtime's fresh background Tower with observable lock depth and terminal/notice write order. */
function trackedOpenTower(tracker, patchTower) {
  return async (repoRoot) => {
    const fresh = await Tower.open(repoRoot, towerDeps())
    if (typeof patchTower === 'function') await patchTower(fresh, repoRoot)
    const originalLock = fresh.withStateLock.bind(fresh)
    fresh.withStateLock = async (fn) => {
      tracker.lockDepth += 1
      try {
        return await originalLock(fn)
      } finally {
        tracker.lockDepth -= 1
      }
    }
    const originalWrite = fresh.writeState.bind(fresh)
    fresh.writeState = async (state, held) => {
      const written = await originalWrite(state, held)
      const jobs = Array.isArray(state.jobs) ? state.jobs : []
      const terminal = jobs.filter((job) => job.status === 'completed' || job.status === 'failed')
      const newlyMarked = terminal.filter((job) => job.notifiedAt !== null && !tracker.marked.has(job.id))
      if (newlyMarked.length > 0) {
        for (const job of newlyMarked) tracker.marked.add(job.id)
        tracker.events.push('write:notifiedAt')
      } else if (terminal.some((job) => job.notifiedAt === null)) {
        tracker.events.push('write:terminal-notice')
      }
      return written
    }
    return fresh
  }
}

function makeCtx({ agents } = {}) {
  const tools = new Map()
  const disposers = []
  const serviceLookups = []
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
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }, { id: 'tower-survey-sandbox' }] }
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
      serviceLookups.push(name)
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      if (name === 'agents') return agents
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
    serviceLookups,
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

function installTools(options = {}, { agents } = {}) {
  const harness = makeCtx({ agents })
  registerTowerTools(harness.ctx, options)
  withRepoRootCwd(harness.tools)
  return { ...harness, runtime: runtimeState.jobsRuntime }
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

function readState(tower) {
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  validateState(state)
  return state
}

async function readRepoState(repo) {
  return readState(await Tower.open(repo))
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

/** A reviewed, completed mission ready for a clean root-owned tower_merge. */
async function reviewedMission(prefix) {
  const { root, repo } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Wake merge job', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const worktree = provisioned.worktree.path
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
  fs.writeFileSync(path.join(worktree, 'src', 'a.txt'), 'a\n')
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-durable-merge'
  await tower.recordSpawn({ missionId: 'M1', name: 'worker-durable', role: 'worker', agentId, parentSessionId: 'session-durable', cwd: worktree, branch: provisioned.worktree.branch })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'wake test fixture has no independent reviewer',
  })
  return { root, repo, tower, worktree, agentId }
}

/** Real initialized repo with an active mission, committed worktree changes and its spawned worker. */
async function missionFixture(prefix, { agents, openTower, tasks = ['write files'], repoConfig = null, setup } = {}) {
  const { root, repo } = seedRepo(prefix)
  if (repoConfig) writeRepoConfig(repo, repoConfig)
  const harness = installTools(openTower ? { jobs: { openTower } } : {}, { agents })
  const call = (name, args, exec = TOWER_EXEC) => harness.tools.get(name).execute(args, exec)
  try {
    await call('tower_init', { repoRoot: repo })
    const planned = await call('tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Wake repo-code job', scope: ['src/**', 'tests/**', 'package.json', '*.mjs'], tasks, kind: 'build' }],
    })
    const missionId = planned.missions[0].id
    const worker = await call('tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    const workerExec = { agent: { id: worker.agentId } }
    const worktree = worker.worktree.path
    if (setup) await setup({ root, repo, worktree })
    for (const task of tasks) await call('tower_mission', { repoRoot: repo, missionId, taskDone: task })
    return { root, repo, tools: harness.tools, disposeAll: harness.disposeAll, runtime: harness.runtime, serviceLookups: harness.serviceLookups, missionId, worker, workerExec, worktree }
  } catch (error) {
    harness.disposeAll()
    removeTemp(root)
    throw error
  }
}

test('async tower_merge completed wakes the live idle root owner once via followup AFTER the durable notice, outside the state lock, and a late settle cannot wake again', async () => {
  const tracker = createTracker()
  const agents = createAgents()
  let stateFile = null
  let observation = null
  const rootAgent = makeAgent({
    id: 'tower-agent',
    status: 'idle',
    onFollowup(message) {
      const atWake = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      observation = { lockDepth: tracker.lockDepth, state: atWake, message }
      assert.equal(tracker.lockDepth, 0, 'followup is called with no Tower state lock held')
      tracker.events.push('wake:followup')
    },
  })
  agents.add(rootAgent)
  const fix = await reviewedMission('dsh-tower-wake-merge-ok-')
  stateFile = fix.tower.paths.state
  const { tools, runtime, disposeAll, serviceLookups } = installTools({ jobs: { openTower: trackedOpenTower(tracker) } }, { agents })
  try {
    const accepted = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1', async: true }, TOWER_EXEC)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    assert.match(accepted.nextAction, /best-effort attempt to wake/)
    assert.equal(rootAgent.calls.length, 0, 'no wake before the job settles')
    await bounded(driveIdle(runtime), 20000, 'root-owned merge wake')

    assert.equal(rootAgent.calls.length, 1)
    assert.equal(rootAgent.calls[0].delivery, 'followup', 'an idle live root is woken, not merely injected')
    const message = rootAgent.calls[0].message
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'tower-jobs')
    assert.equal(message.source.form, 'notice')
    assert.match(message.source.summary, /job-1 completed \(merge\) for mission M1; notice msg-4/)
    assert.ok(message.source.summary.length <= 120)
    assert.match(message.content[0].text, /^Tower job notice: job-1 \(merge\) settled completed for mission M1; inbox notice msg-4\.$/)
    assert.equal(Object.isFrozen(message) && Object.isFrozen(message.content[0]) && Object.isFrozen(message.source), true)
    assert.equal(message.content[0].text.includes('merged M1 at'), false, 'no result summary in the wake body')

    assert.equal(observation.lockDepth, 0)
    assert.equal(observation.state.jobs[0].status, 'completed', 'terminal row committed before wake')
    assert.equal(observation.state.jobs[0].result.ok, true)
    assert.equal(observation.state.jobs[0].noticeId, 'msg-4')
    assert.equal(observation.state.jobs[0].notifiedAt, null, 'attempt marker is not yet written during wake')
    const observedJobNotice = observation.state.messages.find((entry) => entry.from === 'tower-jobs')
    assert.equal(observation.state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1, 'one durable job notice committed before wake')
    const otherEvents = observation.state.messages.filter((entry) => entry.from === 'tower-events')
    assert.ok(otherEvents.length >= 1, 'the committed mission event notice shares the transaction')
    assert.equal(otherEvents.some((entry) => entry.eventType === 'mission.merged'), true)
    assert.equal(observedJobNotice.id, 'msg-4')
    assert.equal(observedJobNotice.from, 'tower-jobs')
    assert.equal(observedJobNotice.to, 'tower')
    assert.equal(observedJobNotice.ackAt ?? null, null)
    assert.strictEqual(observation.message, message)

    const state = await readRepoState(fix.repo)
    validateState(state)
    const job = state.jobs[0]
    assert.equal(job.id, 'job-1')
    assert.equal(job.status, 'completed')
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.match(job.result.summary, /merged M1 at [0-9a-f]{7}/)
    assert.equal(job.noticeId, 'msg-4')
    assert.equal(typeof job.notifiedAt, 'number')
    assert.ok(job.notifiedAt >= job.settledAt)
    assert.equal(job.agentId, 'tower-agent')
    assert.equal(job.agentName, 'tower')
    const notices = state.messages.filter((entry) => entry.from === 'tower-jobs')
    assert.equal(notices.length, 1, 'wake + marker add no second notice')
    assert.equal(notices[0].to, 'tower')
    assert.match(notices[0].subject, /job-1 completed: merge M1/)
    assert.equal(state.missions[0].status, 'merged')
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'])
    assertNoWakeErrors(runtime)

    const inbox = await tools.get('tower_inbox').execute({ repoRoot: fix.repo }, TOWER_EXEC)
    assert.equal(inbox.messages.some((entry) => entry.id === 'msg-4' && entry.from === 'tower-jobs'), true, 'the durable notice remains visible in tower_inbox')

    const late = await settleJob(await Tower.open(fix.repo), { jobId: 'job-1', boot: runtime.boot, status: 'completed', result: { ok: true, summary: 'late overwrite attempt' } })
    assert.equal(late.settled, false)
    assert.equal(late.reason, 'already-terminal')
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(rootAgent.calls.length, 1, 'duplicate/late settlement sends no second wake')
    const afterLate = await readRepoState(fix.repo)
    assert.equal(afterLate.jobs.length, 1)
    assert.equal(afterLate.jobs[0].status, 'completed')
    assert.equal(afterLate.jobs[0].result.summary, job.result.summary)
    assert.equal(afterLate.jobs[0].notifiedAt, job.notifiedAt)
    assert.equal(afterLate.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)
    assert.equal(serviceLookups.filter((name) => name === 'agents').length >= 1, true)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_merge failed wakes a busy live root owner via steer only (no new-turn followup), after the failed terminal row and notice', async () => {
  const tracker = createTracker()
  const agents = createAgents()
  let stateFile = null
  let observation = null
  const rootAgent = makeAgent({
    id: 'tower-agent',
    status: 'running',
    onSteer(message) {
      const atWake = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      observation = { lockDepth: tracker.lockDepth, state: atWake, message }
      assert.equal(tracker.lockDepth, 0, 'steer runs with no Tower state lock held')
      tracker.events.push('wake:steer')
    },
  })
  agents.add(rootAgent)
  const fix = await reviewedMission('dsh-tower-wake-merge-failed-')
  stateFile = fix.tower.paths.state
  // Move the base after review: the real merge returns its stale-base blocker
  // (ok:false), which is a failed job outcome and therefore wakes.
  fs.writeFileSync(path.join(fix.repo, 'README.md'), 'base moved after review\n')
  git(fix.repo, ['add', '-A'])
  git(fix.repo, ['commit', '-m', 'base moved after review'])
  const { tools, runtime, disposeAll } = installTools({ jobs: { openTower: trackedOpenTower(tracker) } }, { agents })
  try {
    const accepted = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1', async: true }, TOWER_EXEC)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await bounded(driveIdle(runtime), 20000, 'root-owned failed merge wake')

    assert.equal(rootAgent.calls.length, 1)
    assert.equal(rootAgent.calls[0].delivery, 'steer')
    assert.equal(rootAgent.calls.some((call) => call.delivery === 'followup'), false, 'a busy owner is not given a followup')
    const message = rootAgent.calls[0].message
    assert.equal(message.source.kind, 'tower-jobs')
    assert.equal(message.source.form, 'notice')
    assert.match(message.source.summary, /job-1 failed \(merge\) for mission M1; notice msg-3/)
    assert.match(message.content[0].text, /^Tower job notice: job-1 \(merge\) settled failed for mission M1; inbox notice msg-3\.$/)
    assert.equal(message.content[0].text.includes('stale-base'), false, 'no error/result body in the wake text')

    assert.equal(observation.lockDepth, 0)
    assert.equal(observation.state.jobs[0].status, 'failed')
    assert.equal(observation.state.jobs[0].result, null)
    assert.equal(observation.state.jobs[0].noticeId, 'msg-3')
    assert.equal(observation.state.jobs[0].notifiedAt, null)
    assert.equal(observation.state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)
    assert.equal(observation.state.messages.find((entry) => entry.from === 'tower-jobs').from, 'tower-jobs')

    const state = await readRepoState(fix.repo)
    validateState(state)
    const job = state.jobs[0]
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'stale-base')
    assert.match(job.error.message, /stale-base/)
    assert.equal(job.noticeId, 'msg-3')
    assert.equal(typeof job.notifiedAt, 'number')
    assert.ok(job.notifiedAt >= job.settledAt)
    const notices = state.messages.filter((entry) => entry.from === 'tower-jobs')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].to, 'tower')
    assert.match(notices[0].subject, /job-1 failed: merge M1/)
    assert.match(notices[0].body, /stale-base/)
    assert.notEqual(state.missions[0].status, 'merged')
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:steer', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:steer', 'write:notifiedAt'])
    assertNoWakeErrors(runtime)
    assert.equal(runtime.lastSettlement.settled, true)
    assert.equal(runtime.lastSettlement.status, 'failed')
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_verify completed wakes the live idle worker owner via followup after the notice, with the verify outcome and one notice intact', async () => {
  const tracker = createTracker()
  const agents = createAgents()
  let stateFile = null
  let observation = null
  let owner = null
  const fix = await missionFixture('dsh-tower-wake-verify-ok-', {
    agents,
    openTower: trackedOpenTower(tracker),
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST }, 'wake verify passing fixture'),
  })
  stateFile = (await Tower.open(fix.repo)).paths.state
  owner = makeAgent({
    id: fix.worker.agentId,
    status: 'idle',
    onFollowup(message) {
      const atWake = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      observation = { lockDepth: tracker.lockDepth, state: atWake, message }
      assert.equal(tracker.lockDepth, 0)
      tracker.events.push('wake:followup')
    },
  })
  agents.add(owner)
  try {
    const accepted = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }], async: true }, fix.workerExec)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    assert.equal(accepted.job.kind, 'verify')
    await bounded(driveIdle(fix.runtime), 20000, 'worker verify completed wake')

    assert.equal(owner.calls.length, 1)
    assert.equal(owner.calls[0].delivery, 'followup')
    const message = owner.calls[0].message
    assert.equal(message.source.kind, 'tower-jobs')
    assert.equal(message.source.form, 'notice')
    assert.match(message.source.summary, /job-1 completed \(verify\) for mission M1; notice msg-1/)
    assert.match(message.content[0].text, /^Tower job notice: job-1 \(verify\) settled completed for mission M1; inbox notice msg-1\.$/)
    assert.equal(observation.lockDepth, 0)
    assert.equal(observation.state.jobs[0].status, 'completed')
    assert.equal(observation.state.jobs[0].noticeId, 'msg-1')
    assert.equal(observation.state.jobs[0].notifiedAt, null)
    assert.equal(observation.state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)
    assert.equal(observation.state.messages.find((entry) => entry.from === 'tower-jobs').from, 'tower-jobs')

    const state = await readRepoState(fix.repo)
    validateState(state)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'completed')
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.match(job.result.summary, /verified M1: 1\/1 checks passed/)
    assert.equal(job.agentId, fix.worker.agentId)
    assert.equal(job.agentName, fix.worker.name)
    assert.equal(job.noticeId, 'msg-1')
    assert.equal(typeof job.notifiedAt, 'number')
    assert.ok(job.notifiedAt >= job.settledAt)
    const notices = state.messages.filter((entry) => entry.from === 'tower-jobs')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].id, 'msg-1')
    assert.equal(notices[0].to, fix.worker.name)
    assert.match(notices[0].subject, /job-1 completed: verify M1/)
    assert.match(notices[0].body, /verified M1: 1\/1 checks passed/)
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'])
    assertNoWakeErrors(fix.runtime)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_verify failed wakes the live busy worker owner via steer only, after the failed row and notice', async () => {
  const tracker = createTracker()
  const agents = createAgents()
  let stateFile = null
  let observation = null
  let owner = null
  const fix = await missionFixture('dsh-tower-wake-verify-fail-', {
    agents,
    openTower: trackedOpenTower(tracker),
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/fail.test.mjs': FAIL_TEST }, 'wake verify failing fixture'),
  })
  stateFile = (await Tower.open(fix.repo)).paths.state
  owner = makeAgent({
    id: fix.worker.agentId,
    status: 'running',
    onSteer(message) {
      const atWake = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      observation = { lockDepth: tracker.lockDepth, state: atWake, message }
      assert.equal(tracker.lockDepth, 0)
      tracker.events.push('wake:steer')
    },
  })
  agents.add(owner)
  try {
    const accepted = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: ['tests/fail.test.mjs'] }], async: true }, fix.workerExec)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await bounded(driveIdle(fix.runtime), 20000, 'worker verify failed wake')

    assert.equal(owner.calls.length, 1)
    assert.equal(owner.calls[0].delivery, 'steer')
    assert.equal(owner.calls.some((call) => call.delivery === 'followup'), false)
    const message = owner.calls[0].message
    assert.equal(message.source.kind, 'tower-jobs')
    assert.equal(message.source.form, 'notice')
    assert.match(message.source.summary, /job-1 failed \(verify\) for mission M1; notice msg-1/)
    assert.match(message.content[0].text, /^Tower job notice: job-1 \(verify\) settled failed for mission M1; inbox notice msg-1\.$/)
    assert.equal(message.content[0].text.includes('tests-failed'), false, 'no error body in the wake text')
    assert.equal(observation.lockDepth, 0)
    assert.equal(observation.state.jobs[0].status, 'failed')
    assert.equal(observation.state.jobs[0].result, null)
    assert.equal(observation.state.jobs[0].noticeId, 'msg-1')
    assert.equal(observation.state.jobs[0].notifiedAt, null)
    assert.equal(observation.state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)

    const state = await readRepoState(fix.repo)
    validateState(state)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'tests-failed')
    assert.equal(job.noticeId, 'msg-1')
    assert.equal(typeof job.notifiedAt, 'number')
    assert.ok(job.notifiedAt >= job.settledAt)
    const notice = state.messages.find((entry) => entry.id === 'msg-1')
    assert.equal(notice.from, 'tower-jobs')
    assert.equal(notice.to, fix.worker.name)
    assert.match(notice.subject, /job-1 failed: verify M1/)
    assert.match(notice.body, /tests-failed/)
    assert.equal(state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)
    assert.equal(state.missions.find((entry) => entry.id === fix.missionId).status, 'active')
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:steer', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:steer', 'write:notifiedAt'])
    assertNoWakeErrors(fix.runtime)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_test completed wakes its live idle worker once; a fresh job after the owner left the registry keeps the durable notice with no wake marker', async () => {
  const tracker = createTracker()
  const agents = createAgents()
  let stateFile = null
  let observation = null
  let owner = null
  const fix = await missionFixture('dsh-tower-wake-test-ok-', {
    agents,
    openTower: trackedOpenTower(tracker),
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'package.json': discoveryPackage(PASSING_TAP) }, 'wake discovery fixture'),
  })
  stateFile = (await Tower.open(fix.repo)).paths.state
  owner = makeAgent({
    id: fix.worker.agentId,
    status: 'idle',
    onFollowup(message) {
      const atWake = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      observation = { lockDepth: tracker.lockDepth, state: atWake, message }
      assert.equal(tracker.lockDepth, 0)
      tracker.events.push('wake:followup')
    },
  })
  agents.add(owner)
  try {
    const first = await fix.tools.get('tower_test').execute({ repoRoot: fix.repo, missionId: fix.missionId, async: true }, fix.workerExec)
    assert.equal(first.accepted, true)
    assert.equal(first.job.id, 'job-1')
    assert.equal(first.job.kind, 'test')
    await bounded(driveIdle(fix.runtime), 20000, 'worker test completed wake')

    assert.equal(owner.calls.length, 1)
    assert.equal(owner.calls[0].delivery, 'followup')
    const message = owner.calls[0].message
    assert.equal(message.source.kind, 'tower-jobs')
    assert.equal(message.source.form, 'notice')
    assert.match(message.source.summary, /job-1 completed \(test\) for mission M1; notice msg-1/)
    assert.match(message.content[0].text, /^Tower job notice: job-1 \(test\) settled completed for mission M1; inbox notice msg-1\.$/)
    assert.equal(observation.lockDepth, 0)
    assert.equal(observation.state.jobs[0].status, 'completed')
    assert.equal(observation.state.jobs[0].noticeId, 'msg-1')
    assert.equal(observation.state.jobs[0].notifiedAt, null)
    assert.equal(observation.state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)

    let state = await readRepoState(fix.repo)
    validateState(state)
    const job1 = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job1.status, 'completed')
    assert.equal(job1.error, null)
    assert.equal(job1.result.ok, true)
    assert.match(job1.result.summary, /test discovery passed for M1: 1 test\(s\), receipt run-1/)
    assert.equal(job1.noticeId, 'msg-1')
    assert.equal(typeof job1.notifiedAt, 'number')
    assert.ok(job1.notifiedAt >= job1.settledAt)
    assert.equal(state.messages.find((entry) => entry.id === 'msg-1').to, fix.worker.name)
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'])

    // The worker child is no longer in the live registry for the next fresh job.
    agents.remove(fix.worker.agentId)
    const second = await fix.tools.get('tower_test').execute({ repoRoot: fix.repo, missionId: fix.missionId, async: true }, fix.workerExec)
    assert.equal(second.accepted, true)
    assert.equal(second.job.id, 'job-2', 'a settled matching key mints a fresh job id')
    await bounded(driveIdle(fix.runtime), 20000, 'worker test absent-owner settlement')

    assert.equal(owner.calls.length, 1, 'absent live owner gets no wake; no root proxy and no forged sender')
    state = await readRepoState(fix.repo)
    validateState(state)
    const job2 = state.jobs.find((entry) => entry.id === 'job-2')
    assert.equal(job2.status, 'completed')
    assert.equal(job2.result.ok, true)
    assert.equal(job2.noticeId, 'msg-2')
    assert.equal(job2.notifiedAt, null, 'skipped owner lookup is not a wake attempt')
    const notices = state.messages.filter((entry) => entry.from === 'tower-jobs')
    assert.equal(notices.length, 2)
    assert.deepEqual(notices.map((entry) => entry.id), ['msg-1', 'msg-2'])
    assert.equal(notices[1].to, fix.worker.name)
    assert.match(notices[1].subject, /job-2 completed: test M1/)
    assert.equal(tracker.events.filter((event) => event === 'wake:followup').length, 1)
    assert.equal(tracker.events.filter((event) => event === 'write:notifiedAt').length, 1)
    assert.equal(tracker.events.filter((event) => event === 'write:terminal-notice').length, 2, 'both terminal settlements committed their own notice; only job-1 was marked attempted')
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:followup', 'write:notifiedAt', 'write:terminal-notice'])
    assertNoWakeErrors(fix.runtime)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_complete whose completion state write landed under turn abort still settles the real completed outcome, keeps the notice and wakes the idle worker once', async () => {
  const tracker = createTracker()
  const agents = createAgents()
  let controller = null
  let stateFile = null
  let observation = null
  let owner = null
  const patchTower = (fresh) => {
    const originalWriteState = fresh.writeState.bind(fresh)
    fresh.writeState = async (state, held) => {
      const written = await originalWriteState(state, held)
      // The submitting turn aborts immediately after the completion state write
      // landed (mission completed in the document just written). The final
      // mutation is real, so #260 settles the actual completed outcome; #262
      // must still wake the owner for that completed outcome.
      if (controller && !controller.signal.aborted && state.missions?.some((mission) => mission.id === 'M1' && mission.status === 'completed')) {
        controller.abort(new Error('turn aborted immediately after the completion state write landed'))
      }
      return written
    }
  }
  const fix = await missionFixture('dsh-tower-wake-complete-commit-', {
    agents,
    openTower: trackedOpenTower(tracker, patchTower),
    repoConfig: { tests: { admission: 'complete', timeoutMs: 20000 } },
    tasks: ['write files', 'run discovery'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage(PASSING_TAP) }, 'wake completion fixture'),
  })
  stateFile = (await Tower.open(fix.repo)).paths.state
  owner = makeAgent({
    id: fix.worker.agentId,
    status: 'idle',
    onFollowup(message) {
      const atWake = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      observation = { lockDepth: tracker.lockDepth, state: atWake, message }
      assert.equal(tracker.lockDepth, 0)
      tracker.events.push('wake:followup')
    },
  })
  agents.add(owner)
  try {
    controller = new AbortController()
    const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'all work is done and verified', async: true }, { agent: { id: fix.worker.agentId }, signal: controller.signal })
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    assert.equal(accepted.job.kind, 'complete')
    await bounded(driveIdle(fix.runtime), 30000, 'abort-after-commit completion wake')
    assert.equal(controller.signal.aborted, true, 'the abort hook fired only after the completion write landed')
    assert.equal(owner.calls.length, 1, 'a completed outcome caused by abort-after-commit still wakes normally')
    assert.equal(owner.calls[0].delivery, 'followup')
    const message = owner.calls[0].message
    assert.equal(message.source.kind, 'tower-jobs')
    assert.equal(message.source.form, 'notice')
    assert.match(message.source.summary, /job-1 completed \(complete\) for mission M1; notice msg-2/)
    assert.match(message.content[0].text, /^Tower job notice: job-1 \(complete\) settled completed for mission M1; inbox notice msg-2\.$/)

    assert.equal(observation.lockDepth, 0)
    assert.equal(observation.state.missions.find((mission) => mission.id === 'M1').status, 'completed', 'the real completion write landed before wake')
    assert.equal(observation.state.jobs[0].status, 'completed')
    assert.equal(observation.state.jobs[0].noticeId, 'msg-2')
    assert.equal(observation.state.jobs[0].notifiedAt, null)
    assert.equal(observation.state.messages.filter((entry) => entry.from === 'tower-jobs').length, 1)
    assert.equal(observation.state.messages.find((entry) => entry.from === 'tower-jobs').from, 'tower-jobs')

    const state = await readRepoState(fix.repo)
    validateState(state)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'completed', 'landed completion is never rewritten cancelled')
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.equal(job.result.summary, 'completed M1 (1 commit)')
    assert.equal(job.result.data.status, 'completed')
    assert.equal(job.noticeId, 'msg-2')
    assert.equal(typeof job.notifiedAt, 'number')
    assert.ok(job.notifiedAt >= job.settledAt)
    assert.equal(job.agentId, fix.worker.agentId)
    assert.equal(job.agentName, fix.worker.name)
    assert.equal(state.jobs.filter((entry) => entry.status === 'cancelled').length, 0)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'completed')
    assert.equal(mission.completionReport.report, 'all work is done and verified')
    const notices = state.messages.filter((entry) => entry.from === 'tower-jobs')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].id, 'msg-2')
    assert.equal(notices[0].to, fix.worker.name)
    assert.match(notices[0].subject, /job-1 completed: complete M1/)
    assert.match(notices[0].body, /completed M1 \(1 commit\)/)
    assert.equal(state.messages.some((entry) => /cancelled/i.test(`${entry.subject} ${entry.body}`)), false)
    assert.deepEqual(tracker.events.filter((event) => ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'].includes(event)), ['write:terminal-notice', 'wake:followup', 'write:notifiedAt'])
    assertNoWakeErrors(fix.runtime)
    assert.equal(fix.runtime.lastSettlement.settled, true)
    assert.equal(fix.runtime.lastSettlement.status, 'completed')
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})
