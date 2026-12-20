// #201: the one bounded blocking wait (`tower_wait`).
//
// The contract under test: the call returns exactly one conclusion — reached,
// timeout or unknown — never a fake timeout for a missing target, never an
// unbounded block, and never a write. The tests use the real registered tool
// over a temporary git repository, so the authorization row, the repository
// resolution and the app load path are exercised together.
//
// Run with: node --test tests/wait.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools } from '../host/tool-registry.js'
import { Tower } from '../host/tower.js'
import { registerWaitTool } from '../tools/wait.js'
import { beginAttempt, recordDeath } from '../app/attempts.js'
import { observeVerdictWait } from '../domain/read/views.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-wait-'))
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

/** The tool surface a tower session registers, recorded by name. */
function makeCtx() {
  const tools = new Map()
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => {
      throw new Error('wait tests never activate a child')
    },
    sendMessage: async () => {},
    listDescendants: async () => [],
  }
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] }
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

const towerExec = { agent: { id: 'tower-agent' } }

/** A real Tower over a temp repository with one planned build mission. */
async function seeded() {
  const { root, repo } = makeRepo()
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Wait target', scope: ['src/**'], tasks: ['wait for it'] }] })
  return { root, repo, tower }
}

/**
 * Rewrite `state.json` atomically, the way a concurrent writer would: a wait
 * that happens to poll during the write must never see a torn file.
 */
async function mutateState(tower, mutate) {
  const state = await tower.load()
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  const temporary = `${tower.paths.state}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2))
  // A concurrent read-only poll can hold state.json for the instant Windows
  // needs to replace it, so the atomic rename reports a transient EPERM/EBUSY.
  // Retry the same rename briefly instead of failing the test fixture under load.
  let failure = null
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try {
      fs.renameSync(temporary, tower.paths.state)
      failure = null
      break
    } catch (error) {
      failure = error
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  if (failure) {
    try {
      fs.rmSync(temporary, { force: true })
    } catch {}
    throw failure
  }
}

/** Target one roster row through the real spawn records. */
async function attachWorker(tower, name = 'worker-m1') {
  await tower.reserveRoster({ missionId: 'M1', name, role: 'worker', parentSessionId: 'tower-agent' })
  await tower.recordSpawn({ missionId: 'M1', name, role: 'worker', agentId: 'child-1', parentSessionId: 'tower-agent' })
}

/**
 * A completed build mission with a real branch worktree, so a reviewer stub can
 * submit through the real tower_review path (#300). The seed worker owns the
 * mission and its commit is the branch tip the verdict is stamped with.
 */
async function reviewableMission() {
  const { root, repo } = makeRepo()
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Verdict wait', scope: ['src/**'], tasks: ['wait for a verdict'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const worktree = provisioned.worktree.path
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
  fs.writeFileSync(path.join(worktree, 'src', 'a.txt'), 'a\n')
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', 'M1 work'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'wait for a verdict' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId: 'agent-worker',
    parentSessionId: 'tower-agent',
    cwd: worktree,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'done' })
  const mission = (await tower.load()).missions.find((entry) => entry.id === 'M1')
  const tip = await tower.branchTip(mission)
  return { root, repo, tower, worktree, branch: provisioned.worktree.branch, tip }
}

/**
 * A reviewer roster row as tower_spawn records it, without provisioning a
 * checkout: the wait only reads state, and the stub submits through the domain
 * use case with the recorded review commit.
 */
async function attachReviewer(tower, { name = 'reviewer-m1', agentId = 'agent-review', tip, branch }) {
  return tower.recordSpawn({
    missionId: 'M1',
    name,
    role: 'reviewer',
    agentId,
    parentSessionId: 'tower-agent',
    cwd: null,
    branch: branch ?? null,
    reviewCommit: tip,
  })
}

function waitTool(tools) {
  const tool = tools.get('tower_wait')
  assert.ok(tool, 'tower_wait is registered')
  return tool
}

/**
 * A direct tower_wait harness over an injected tower (#315). The read failures
 * are injected at `load()` — the one read the poll loop performs — so the retry
 * budget, not a filesystem race, is what the test controls.
 */
function waitToolFor(tower) {
  let definition = null
  registerWaitTool(
    {},
    {
      define: (_ctx, tool) => {
        definition = tool
      },
      openTower: async () => tower,
      requireTowerActor: () => {},
    },
  )
  assert.ok(definition, 'tower_wait registers through define()')
  return definition
}

/**
 * A tower whose `load()` fails a fixed number of times before delegating to the
 * real reader. `failures: Infinity` never recovers.
 */
function flakyLoad(tower, failures, error) {
  const load = tower.load.bind(tower)
  const flaky = {
    root: tower.root,
    calls: 0,
    async load(...args) {
      flaky.calls += 1
      if (flaky.calls <= failures) throw error
      return load(...args)
    },
  }
  return flaky
}

/** A transient read failure: the catalog exists but this read lost the race. */
function readError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * A real tower with a poll counter on the one read the wait loop performs
 * (#324). Zero-row assertions observe the wait's conclusion and this counter,
 * never elapsed wall-clock time: a loaded runner can stretch a correct
 * first-poll reach past any millisecond threshold.
 */
function countingLoad(tower) {
  const load = tower.load.bind(tower)
  const polls = {
    root: tower.root,
    calls: 0,
    async load(...args) {
      polls.calls += 1
      return load(...args)
    },
  }
  return polls
}

/**
 * Like countingLoad, but counts a poll only after its read returned. Awaiting
 * `calls >= 1` therefore means the wait loop has already observed one state
 * document, so a mid-wait mutation can never race ahead of the first poll.
 */
function observedLoad(tower) {
  const load = tower.load.bind(tower)
  const polls = {
    root: tower.root,
    calls: 0,
    async load(...args) {
      const state = await load(...args)
      polls.calls += 1
      return state
    },
  }
  return polls
}

test('reached: completion returns the bound fact instead of the table', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await attachWorker(tower)
    // Record the target row once, then let the wait observe the lifecycle flip.
    const started = Date.now()
    const pending = waitTool(tools).execute({ repoRoot: repo, agent: 'worker-m1', until: 'inactive', timeoutMs: 5000 }, towerExec)
    await new Promise((resolve) => setTimeout(resolve, 700))
    await tower.recordSpawnOutcome({ missionId: 'M1', name: 'worker-m1', state: 'inactive', detail: 'finished the mission' })
    const result = await pending
    assert.equal(result.status, 'reached')
    assert.equal(result.target.agent, 'worker-m1')
    assert.ok(Date.now() - started >= 700, 'the wait covered the settle window the test injected')
    assert.equal(result.detail.until, 'inactive')
    assert.equal(result.detail.agent.state, 'inactive')
    assert.equal(result.detail.agent.name, 'worker-m1')
    assert.equal(result.last, undefined, 'a reached wait carries no timeout observation')
  } finally {
    removeTemp(root)
  }
})

test('reached: a completed mission satisfies until:"completed"', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const started = Date.now()
    const pending = waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'completed', timeoutMs: 5000 }, towerExec)
    await new Promise((resolve) => setTimeout(resolve, 700))
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = Date.now()
    })
    const result = await pending
    assert.equal(result.status, 'reached')
    assert.equal(result.target.missionId, 'M1')
    assert.equal(result.detail.mission.status, 'completed')
    assert.equal(result.detail.mission.id, 'M1')
    assert.ok(Date.now() - started >= 700, 'the wait covered the settle window the test injected')
  } finally {
    removeTemp(root)
  }
})

// R185 P1: an agent's `settled` is the row's state, never the bound mission's.
// A completed mission can still have a live reviewer row; waiting on that agent
// must not report it settled.
test('agent settled: a completed mission never settles a live row', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const call = (args) => waitTool(tools).execute({ repoRoot: repo, ...args }, towerExec)
  try {
    await attachWorker(tower)
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = Date.now()
    })
    const started = Date.now()
    const timedOut = await call({ agent: 'worker-m1', timeoutMs: 1000 })
    const elapsed = Date.now() - started
    assert.equal(timedOut.status, 'timeout', 'a completed mission with a live row is not agent-settled')
    assert.ok(elapsed >= 1000, `the wait stayed bounded and timed out (${elapsed}ms)`)
    assert.equal(timedOut.last.agent.state, 'active')
    // For an agent target, `completed` still means its bound mission.
    const completed = await call({ agent: 'worker-m1', until: 'completed', timeoutMs: 5000 })
    assert.equal(completed.status, 'reached')
    assert.equal(completed.detail.mission.status, 'completed')
    assert.equal(completed.detail.agent.state, 'active')
    // Settle the row itself and the default settled wait reaches on the next poll.
    await mutateState(tower, (state) => {
      state.roster.find((row) => row.name === 'worker-m1').state = 'inactive'
    })
    const reached = await call({ agent: 'worker-m1', timeoutMs: 5000 })
    assert.equal(reached.status, 'reached')
    assert.equal(reached.detail.until, 'settled')
    assert.equal(reached.detail.agent.state, 'inactive')
  } finally {
    removeTemp(root)
  }
})

// R185 P1: `paused` is a settled mission status, but it says nothing about a
// live worker row on that mission — the agent wait must still time out.
test('agent settled: a paused mission with a live row still times out', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await attachWorker(tower)
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'paused'
      mission.pauseCause = 'user'
      mission.blockers = []
    })
    const started = Date.now()
    const result = await waitTool(tools).execute({ repoRoot: repo, agent: 'worker-m1', timeoutMs: 1000 }, towerExec)
    const elapsed = Date.now() - started
    assert.equal(result.status, 'timeout', 'a paused mission does not settle its live worker')
    assert.ok(elapsed >= 1000, `the wait stayed bounded (${elapsed}ms)`)
    assert.equal(result.last.agent.state, 'active')
    assert.equal(result.last.mission.status, 'paused')
  } finally {
    removeTemp(root)
  }
})

// R185 P1: a mission with no roster rows is inactive; the old predicate
// required at least one row and made these waits time out forever.
test('mission inactive: a completed mission with no roster rows is inactive at once', async () => {
  const { root, repo, tower } = await seeded()
  try {
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = Date.now()
    })
    // #324: timing is not asserted on this zero-row path; the observable
    // contract is the reached conclusion, the bound facts and the poll count.
    const polls = countingLoad(tower)
    const result = await waitToolFor(polls).execute({ repoRoot: repo, missionId: 'M1', until: 'inactive', timeoutMs: 1000 }, towerExec)
    assert.equal(result.status, 'reached')
    assert.equal(result.detail.until, 'inactive')
    assert.equal(result.detail.mission.status, 'completed')
    assert.equal(result.detail.mission.id, 'M1')
    assert.equal(result.detail.agent, undefined, 'a mission target reports the mission, not one row')
    assert.equal(polls.calls, 1, 'a zero-row inactive mission reaches on the first poll')
  } finally {
    removeTemp(root)
  }
})

test('mission inactive: a planned mission with no roster rows is inactive at once', async () => {
  const { root, repo, tower } = await seeded()
  try {
    // #324: timing is not asserted on this zero-row path; the observable
    // contract is the reached conclusion, the bound facts and the poll count.
    const polls = countingLoad(tower)
    const result = await waitToolFor(polls).execute({ repoRoot: repo, missionId: 'M1', until: 'inactive', timeoutMs: 1000 }, towerExec)
    assert.equal(result.status, 'reached')
    assert.equal(result.detail.until, 'inactive')
    assert.equal(result.detail.mission.status, 'planned')
    assert.equal(result.detail.mission.id, 'M1')
    assert.equal(result.detail.agent, undefined, 'a mission target reports the mission, not one row')
    assert.equal(polls.calls, 1, 'a zero-row planned mission is inactive on the first poll, not a timeout')
  } finally {
    removeTemp(root)
  }
})

// R186 P2-3: `inactive` is "every roster row is settled", not "the mission is
// settled OR every row is settled". A mission with a live row must time out even
// when its status is terminal, and it must reach only after the row itself
// settles — the regression catcher for that OR.
test('mission inactive: a live worker row keeps the mission from being inactive', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    // Recording the spawn moves the planned mission to `active`; the live row
    // is the fact `inactive` must consult.
    await attachWorker(tower)
    const started = Date.now()
    const timedOut = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'inactive', timeoutMs: 1000 }, towerExec)
    const elapsed = Date.now() - started
    assert.equal(timedOut.status, 'timeout', 'an active row is not inactive')
    assert.ok(elapsed >= 1000, `the wait stayed bounded and timed out (${elapsed}ms)`)
    assert.equal(timedOut.last.mission.status, 'active')
    assert.equal(timedOut.last.roster[0].state, 'active')
    // The P1-B shape: a terminal mission status does not make its live row
    // settled. `inactive` must still time out here.
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = Date.now()
    })
    const stillLive = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'inactive', timeoutMs: 1000 }, towerExec)
    assert.equal(stillLive.status, 'timeout', 'a completed mission with a live row is not inactive')
    assert.equal(stillLive.last.mission.status, 'completed')
    assert.equal(stillLive.last.roster[0].state, 'active')
    await tower.recordSpawnOutcome({ missionId: 'M1', name: 'worker-m1', state: 'inactive', detail: 'mission finished' })
    const reached = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'inactive', timeoutMs: 5000 }, towerExec)
    assert.equal(reached.status, 'reached')
    assert.equal(reached.detail.until, 'inactive')
    assert.equal(reached.detail.mission.status, 'completed', 'the mission status alone never decided; the row did')
    assert.equal(reached.detail.agent, undefined, 'a mission target reports the mission, not one row')
  } finally {
    removeTemp(root)
  }
})

// The settled mission vocabulary is table-driven so a new status cannot be
// silently omitted from the default wait.
test('mission settled: every settled status reaches the default wait', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    for (const status of ['completed', 'merged', 'blocked', 'paused', 'abandoned']) {
      await mutateState(tower, (state) => {
        const mission = state.missions.find((entry) => entry.id === 'M1')
        mission.status = status
        mission.blockers = status === 'blocked' ? ['waiting for review'] : []
        mission.completedAt = Date.now()
      })
      const result = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', timeoutMs: 1000 }, towerExec)
      assert.equal(result.status, 'reached', `${status} is a settled mission status`)
      assert.equal(result.detail.mission.status, status)
      assert.equal(result.detail.until, 'settled')
    }
  } finally {
    removeTemp(root)
  }
})

// The settled agent vocabulary is table-driven for the same reason: each of the
// five resting row states must reach the default wait on its own.
test('agent settled: every settled row state reaches the default wait', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await attachWorker(tower)
    for (const state of ['inactive', 'retired', 'failed', 'interrupted', 'missing']) {
      await mutateState(tower, (stateDoc) => {
        stateDoc.roster.find((row) => row.name === 'worker-m1').state = state
        stateDoc.missions.find((entry) => entry.id === 'M1').status = 'active'
      })
      const result = await waitTool(tools).execute({ repoRoot: repo, agent: 'worker-m1', timeoutMs: 1000 }, towerExec)
      assert.equal(result.status, 'reached', `${state} is a settled agent state`)
      assert.equal(result.detail.agent.state, state)
      assert.equal(result.detail.until, 'settled')
    }
  } finally {
    removeTemp(root)
  }
})

// R185 P1: the reviewer's live case — the row vanishes mid-wait. It existed
// when the wait began, so its disappearance is the target's final `missing`
// state (settled), not an unknown target.
test('agent settled: a row that vanishes mid-wait is reached as missing', async () => {
  const { root, repo, tower } = await seeded()
  try {
    await attachWorker(tower)
    const polls = observedLoad(tower)
    const pending = waitToolFor(polls).execute({ repoRoot: repo, agent: 'worker-m1', timeoutMs: 5000 }, towerExec)
    while (polls.calls < 1) await new Promise((resolve) => setTimeout(resolve, 10))
    await mutateState(tower, (state) => {
      state.roster = state.roster.filter((row) => row.name !== 'worker-m1')
    })
    const result = await pending
    assert.equal(result.status, 'reached')
    assert.equal(result.detail.until, 'settled')
    assert.equal(result.detail.agent.name, 'worker-m1')
    assert.equal(result.detail.agent.state, 'missing')
  } finally {
    removeTemp(root)
  }
})

test('timeout: a bounded wait returns the last observation, not the whole table', async () => {
  const { root, repo } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const started = Date.now()
    const result = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'completed', timeoutMs: 1000 }, towerExec)
    const elapsed = Date.now() - started
    assert.equal(result.status, 'timeout')
    assert.ok(elapsed >= 1000 && elapsed < 10000, `bounded wait took ${elapsed}ms`)
    assert.equal(result.target.missionId, 'M1')
    assert.equal(result.last.mission.status, 'planned')
    assert.equal(typeof result.last.revision, 'number')
    assert.equal(result.detail, undefined, 'a timeout carries no reached detail')
    // A timeout summary may carry the bounded roster slice, never full tables.
    assert.equal(result.last.missions, undefined, 'no full mission table')
    if (result.last.roster !== undefined) assert.ok(result.last.roster.length <= 5)
  } finally {
    removeTemp(root)
  }
})

test('unknown: the target is absent, and that is not reported as a timeout', async () => {
  const { root, repo } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const mission = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M999', timeoutMs: 5000 }, towerExec)
    assert.equal(mission.status, 'unknown')
    assert.match(mission.reason, /M999/)
    assert.equal(mission.last, undefined)
    const agent = await waitTool(tools).execute({ repoRoot: repo, agent: 'worker-ghost', timeoutMs: 5000 }, towerExec)
    assert.equal(agent.status, 'unknown')
    assert.match(agent.reason, /worker-ghost/)
  } finally {
    removeTemp(root)
  }
})

test('unknown: state that disappears mid-wait is a reason, never a fake timeout', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const pending = waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'completed', timeoutMs: 5000 }, towerExec)
    await new Promise((resolve) => setTimeout(resolve, 700))
    fs.rmSync(tower.paths.state)
    const result = await pending
    assert.equal(result.status, 'unknown')
    assert.match(result.reason, /not initialized/i)
    assert.equal(result.last, undefined)
  } finally {
    removeTemp(root)
  }
})

// #315: one failed catalog read is not a conclusion. On a loaded machine a read
// can lose the race against a writer renaming `state.json`; the wild sample was
// this file itself failing with `actual: 'unknown', expected: 'reached'` and then
// passing 19/19 a moment later. The wait must retry inside its own budget and
// answer `unknown` only when the deadline expires without a readable state.
test('#315: a read that fails twice then succeeds still reaches the met condition', async () => {
  const { root, repo, tower } = await seeded()
  try {
    const flaky = flakyLoad(tower, 2, readError('EACCES', 'state.json is temporarily locked'))
    const result = await waitToolFor(flaky).execute({ repoRoot: repo, missionId: 'M1', until: 'inactive', timeoutMs: 2000 }, towerExec)
    assert.equal(result.status, 'reached', 'the successful read after two transient failures still concluded the wait')
    assert.equal(result.detail.until, 'inactive')
    assert.equal(result.detail.mission.status, 'planned')
    assert.equal(result.attempts, undefined, 'a reached receipt is unchanged by the retry')
    assert.equal(result.lastReason, undefined, 'a reached receipt carries no read-failure evidence')
    assert.equal(flaky.calls, 3, 'two failed reads were retried and the third read answered')
  } finally {
    removeTemp(root)
  }
})

test('#315: a read that never succeeds answers unknown only at the deadline, with its evidence', async () => {
  const { root, repo, tower } = await seeded()
  try {
    const broken = flakyLoad(tower, Number.POSITIVE_INFINITY, readError('EACCES', 'state.json is locked by another writer'))
    const started = Date.now()
    const result = await waitToolFor(broken).execute({ repoRoot: repo, missionId: 'M1', timeoutMs: 1000 }, towerExec)
    const elapsed = Date.now() - started
    assert.equal(result.status, 'unknown')
    assert.ok(result.attempts >= 2, `a single failed read is not an answer (attempts: ${result.attempts})`)
    assert.match(result.lastReason, /locked by another writer/)
    assert.match(result.reason, /unreadable/)
    assert.ok(elapsed >= 1000, `the unknown answer waited for the deadline (${elapsed}ms)`)
    assert.ok(elapsed < 5000, `the retry stayed inside the requested budget (${elapsed}ms)`)
  } finally {
    removeTemp(root)
  }
})

test('#315: a first read that finds no state answers unknown at once, without retrying', async () => {
  const { root, repo, tower } = await seeded()
  try {
    const broken = flakyLoad(tower, Number.POSITIVE_INFINITY, readError('not-initialized', 'tower is not initialized'))
    const started = Date.now()
    const result = await waitToolFor(broken).execute({ repoRoot: repo, missionId: 'M1', timeoutMs: 5000 }, towerExec)
    const elapsed = Date.now() - started
    assert.equal(result.status, 'unknown')
    assert.equal(result.attempts, 1, 'an uninitialized state is terminal on the very first read')
    assert.equal(broken.calls, 1, 'the wait did not retry the first not-initialized read')
    assert.match(result.lastReason, /not initialized/i)
    assert.ok(elapsed < 1000, `the terminal answer came back immediately (${elapsed}ms)`)
  } finally {
    removeTemp(root)
  }
})

test('#315 R298: a first-read ENOENT is terminal too, not a retried condition', async () => {
  const { root, repo, tower } = await seeded()
  try {
    // F118: load() checks for the file and then reads it, so a state file that
    // disappears in between throws a raw ENOENT instead of not-initialized. The
    // two mean the same thing to a waiting caller: there is no state to observe.
    const missing = Object.assign(new Error("ENOENT: no such file or directory, open 'state.json'"), { code: 'ENOENT' })
    const broken = flakyLoad(tower, Number.POSITIVE_INFINITY, missing)
    const started = Date.now()
    const result = await waitToolFor(broken).execute({ repoRoot: repo, missionId: 'M1', timeoutMs: 5000 }, towerExec)
    const elapsed = Date.now() - started
    assert.equal(result.status, 'unknown')
    assert.equal(result.attempts, 1, 'a vanished state file is terminal on the very first read')
    assert.equal(broken.calls, 1, 'the wait did not retry the first ENOENT read')
    assert.match(result.lastReason, /not initialized/i)
    assert.ok(elapsed < 1000, `the terminal answer came back immediately (${elapsed}ms)`)
  } finally {
    removeTemp(root)
  }
})
test('unreadable state fails closed before the handler instead of masquerading as timeout', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    fs.writeFileSync(tower.paths.state, '{"schemaVersion": 1, torn')
    await assert.rejects(
      () => waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', timeoutMs: 5000 }, towerExec),
      (error) => error.code === 'state-corrupt',
      'the authorization kernel must refuse a corrupt catalog before any wait starts',
    )
  } finally {
    removeTemp(root)
  }
})

test('any-change: returns on the first observed change after the baseline poll', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const pending = waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'any-change', timeoutMs: 8000 }, towerExec)
    // Keep changing the title until the wait resolves; a slow first poll may
    // already include an earlier mutation, so a single fixed race would flake.
    let change = 0
    const timer = setInterval(() => {
      change += 1
      void mutateState(tower, (state) => {
        state.missions[0].title = `Changed while waiting ${change}`
      }).catch(() => {})
    }, 400)
    const result = await pending
    clearInterval(timer)
    assert.equal(result.status, 'reached')
    assert.match(String(result.detail.mission.title), /^Changed while waiting \d+$/)
    assert.equal(result.detail.until, 'any-change')
  } finally {
    removeTemp(root)
  }
})

// R186: `any-change` observes the same target as the other modes, so a row that
// vanishes mid-wait is a reached change reported as `missing`, not `unknown`.
test('any-change: a row that vanishes mid-wait is reached as missing', async () => {
  const { root, repo, tower } = await seeded()
  try {
    await attachWorker(tower)
    const polls = observedLoad(tower)
    const pending = waitToolFor(polls).execute({ repoRoot: repo, agent: 'worker-m1', until: 'any-change', timeoutMs: 5000 }, towerExec)
    while (polls.calls < 1) await new Promise((resolve) => setTimeout(resolve, 10))
    await mutateState(tower, (state) => {
      state.roster = state.roster.filter((row) => row.name !== 'worker-m1')
    })
    const result = await pending
    assert.equal(result.status, 'reached')
    assert.equal(result.detail.until, 'any-change')
    assert.equal(result.detail.agent.name, 'worker-m1')
    assert.equal(result.detail.agent.state, 'missing')
  } finally {
    removeTemp(root)
  }
})

// R186: the observed projection is the mission/agent summary plus roster rows.
// A task edit changes state (and the revision) but not that projection, so it
// must not wake `any-change`; a title edit must.
test('any-change: a task edit is outside the observed projection', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    let settled = false
    const pending = waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'any-change', timeoutMs: 8000 }, towerExec)
    const tracked = pending.then((value) => {
      settled = true
      return value
    })
    await new Promise((resolve) => setTimeout(resolve, 700))
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.tasks = [...(mission.tasks ?? []), { text: 'not projected', status: 'open' }]
    })
    await new Promise((resolve) => setTimeout(resolve, 900))
    assert.equal(settled, false, 'a task-only edit does not wake any-change')
    await mutateState(tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.title = 'projected change'
    })
    const result = await tracked
    assert.equal(result.status, 'reached')
    assert.equal(result.detail.until, 'any-change')
    assert.equal(result.detail.mission.title, 'projected change')
  } finally {
    removeTemp(root)
  }
})

test('input validation: exactly one target and a bounded integer timeout', async () => {
  const { root, repo } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const call = (args) => waitTool(tools).execute({ repoRoot: repo, ...args }, towerExec)
  try {
    await assert.rejects(() => call({}), (error) => error.code === 'invalid-argument' && /exactly one of missionId or agent/.test(error.message))
    await assert.rejects(
      () => call({ missionId: 'M1', agent: 'worker-m1' }),
      (error) => error.code === 'invalid-argument' && /exactly one of missionId or agent/.test(error.message),
    )
    for (const timeoutMs of [0, 999, 600001, 1500.5, true]) {
      await assert.rejects(
        () => call({ missionId: 'M1', timeoutMs }),
        (error) => error.code === 'invalid-argument' && /between 1000 and 600000/.test(error.message),
        `timeoutMs ${JSON.stringify(timeoutMs)} must be rejected`,
      )
    }
    await assert.rejects(
      () => call({ missionId: 'M1', until: 'finished' }),
      (error) => error.code === 'invalid-argument' && /until must be one of/.test(error.message),
    )
    // #300: verdict is a mission target mode; an agent target is refused.
    await assert.rejects(
      () => call({ agent: 'worker-m1', until: 'verdict', timeoutMs: 1000 }),
      (error) => error.code === 'invalid-argument' && /until:"verdict"/.test(error.message) && /missionId target/.test(error.message),
      'until:"verdict" must be rejected for an agent target',
    )
  } finally {
    removeTemp(root)
  }
})

test('a wait writes nothing and never blocks the event loop while it polls', async () => {
  const { root, repo, tower } = await seeded()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const stateBefore = fs.readFileSync(tower.paths.state)
    const activityBefore = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity) : null
    let ticked = false
    const tick = setTimeout(() => {
      ticked = true
    }, 150)
    const result = await waitTool(tools).execute({ repoRoot: repo, missionId: 'M1', until: 'completed', timeoutMs: 1000 }, towerExec)
    clearTimeout(tick)
    assert.equal(result.status, 'timeout')
    assert.equal(ticked, true, 'the poll loop must yield to the event loop')
    assert.deepEqual(fs.readFileSync(tower.paths.state), stateBefore, 'state.json is byte-identical after a wait')
    const activityAfter = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity) : null
    assert.deepEqual(activityAfter, activityBefore, 'a wait appends no activity')
  } finally {
    removeTemp(root)
  }
})


// #300: the pure verdict-wait projection. These cases need no filesystem: the
// resolver reads one state document and decides verdict / died / waiting.
test('#300 verdict projection: a round from before the newest reviewer activation is history, not the awaited verdict', () => {
  const oldRound = {
    id: 'R1', seq: 1, missionId: 'M1', branch: 'tower/m1', round: 1, status: 'clean', mergeVerdict: 'merge',
    reviewedCommit: '1'.repeat(40), reviewer: 'reviewer-old', reviewerRole: 'reviewer', at: 1000,
  }
  // A round for a different tip recorded before the current reviewer activated
  // is still history: "wrong tip" for this wait is any round that predates the
  // activation, regardless of its status or reviewedCommit.
  const earlierWrongTipRound = {
    ...oldRound, id: 'R2', seq: 2, round: 2, status: 'p1-1items', mergeVerdict: 'fix-then-merge',
    reviewedCommit: '2'.repeat(40), at: 1900,
  }
  const row = { name: 'reviewer-new', role: 'reviewer', missionId: 'M1', state: 'active', agentId: 'agent-reviewer-new', spawnedAt: 2000 }
  const state = {
    missions: [{ id: 'M1', status: 'completed' }],
    roster: [
      { name: 'reviewer-old', role: 'reviewer', missionId: 'M1', state: 'retired', agentId: 'agent-old', spawnedAt: 500 },
      row,
    ],
    reviews: [oldRound, earlierWrongTipRound],
    attempts: [],
  }
  const waiting = observeVerdictWait(state, 'M1')
  assert.equal(waiting.state, 'waiting', 'earlier rounds never satisfy the current activation')
  assert.equal(waiting.reviewer.name, 'reviewer-new')
  assert.equal(waiting.review, null)
  assert.equal(waiting.activationAt, 2000)

  // A review row for another mission never resolves this one.
  const otherMission = observeVerdictWait(
    { ...state, reviews: [{ ...oldRound, id: 'R9', seq: 9, missionId: 'M2', at: 2100, reviewedCommit: '3'.repeat(40) }] },
    'M1',
  )
  assert.equal(otherMission.state, 'waiting')

  // The new round stamped for the current activation resolves the wait with
  // that round's own verdict and reviewedCommit.
  const fresh = {
    ...oldRound, id: 'R3', seq: 3, round: 3, status: 'clean', mergeVerdict: 'merge',
    reviewedCommit: '4'.repeat(40), reviewer: 'reviewer-new', at: 2500,
  }
  const reached = observeVerdictWait({ ...state, reviews: [...state.reviews, fresh] }, 'M1')
  assert.equal(reached.state, 'verdict')
  assert.equal(reached.review.id, 'R3')
  assert.equal(reached.review.reviewedCommit, '4'.repeat(40))
  assert.equal(reached.review.round, 3)

  // Two rounds inside one activation: the newest recorded round wins.
  const newer = { ...fresh, id: 'R4', seq: 4, round: 4, status: 'p2-1items', mergeVerdict: 'hold', reviewedCommit: '5'.repeat(40), at: 2600 }
  assert.equal(observeVerdictWait({ ...state, reviews: [...state.reviews, fresh, newer] }, 'M1').review.id, 'R4')

  // The reviewer ends without a new round: died, never the earlier clean round
  // and never a timeout.
  const ended = observeVerdictWait(
    {
      ...state,
      roster: [
        state.roster[0],
        { ...row, state: 'failed', outcome: 'crashed before submitting', failureReason: 'crashed before submitting', outcomeAt: 3000 },
      ],
      attempts: [
        {
          attemptId: 'attempt-r2', missionId: 'M1', rosterName: 'reviewer-new', agentId: 'agent-reviewer-new',
          startedAt: 1950, endedAt: 3100, at: 3100, state: 'ended', cause: 'crash',
          lastEvent: 'child activated', message: 'session lost', signal: null, code: null, resumable: false,
        },
      ],
    },
    'M1',
  )
  assert.equal(ended.state, 'died')
  assert.equal(ended.review, null)
  assert.equal(ended.reviewer.name, 'reviewer-new')
  assert.equal(ended.cause, 'crash')
  assert.equal(ended.attempt.attemptId, 'attempt-r2')
  assert.match(ended.reason, /reviewer-new ended without submitting a review verdict/)
  assert.match(ended.reason, /attempt attempt-r2 ended with cause crash/)
  assert.match(ended.reason, /session lost/)
  assert.equal(ended.lastActivity.event, 'child activated')
  assert.equal(ended.lastActivity.source, 'attempt')
  assert.equal(ended.lastActivity.at, 3100)
})

test('#300 verdict projection: a wake needs a new round, and an earlier ending never kills the new activation', () => {
  const row = {
    name: 'reviewer-r2', role: 'reviewer', missionId: 'M1', agentId: 'agent-r2', state: 'active',
    reservedAt: 1000, spawnedAt: 3000, wokeAt: 3000, wokeFrom: 'interrupted',
  }
  const oldReview = {
    id: 'R1', seq: 1, missionId: 'M1', round: 1, reviewer: 'reviewer-r2', reviewerRole: 'reviewer',
    status: 'p1-1items', mergeVerdict: 'fix-then-merge', reviewedCommit: 'a'.repeat(40), at: 2000,
  }
  const oldEnded = {
    attemptId: 'attempt-old', missionId: 'M1', rosterName: 'reviewer-r2', agentId: 'agent-r2', state: 'ended',
    cause: 'report', startedAt: 1100, endedAt: 2000, at: 2000, lastEvent: 'spawn outcome: inactive', message: null,
  }
  const state = { missions: [{ id: 'M1', status: 'active' }], roster: [row], reviews: [oldReview], attempts: [oldEnded] }
  const waiting = observeVerdictWait(state, 'M1')
  assert.equal(waiting.state, 'waiting', 'the old round and the old report ending belong to the previous activation')
  assert.equal(waiting.activationAt, 3000)
  assert.equal(waiting.attempt, null, "an ended attempt from before the wake is not this activation's attempt")

  // An ended attempt recorded after the wake is this activation's death, even
  // while the roster row has not yet been updated to a terminal state.
  const dead = observeVerdictWait(
    {
      ...state,
      attempts: [
        oldEnded,
        {
          attemptId: 'attempt-new', missionId: 'M1', rosterName: 'reviewer-r2', agentId: 'agent-r2', state: 'ended',
          cause: 'quota', startedAt: 3100, endedAt: 4000, at: 4000, lastEvent: 'outcome write failed',
          message: 'quota exhausted', code: 'insufficient-quota', resumable: true,
        },
      ],
    },
    'M1',
  )
  assert.equal(dead.state, 'died')
  assert.equal(dead.cause, 'quota')
  assert.equal(dead.attempt.attemptId, 'attempt-new')
  assert.match(dead.reason, /quota exhausted/)
  assert.equal(dead.lastActivity.event, 'outcome write failed')

  // A round recorded after the wake wins over an ending (the verdict landed
  // first), and the old round still does not count on its own.
  const newReview = { ...oldReview, id: 'R2', seq: 2, round: 2, status: 'clean', mergeVerdict: 'merge', at: 5000, reviewedCommit: 'b'.repeat(40) }
  const both = observeVerdictWait(
    {
      ...state,
      reviews: [oldReview, newReview],
      attempts: [oldEnded, { ...oldEnded, attemptId: 'attempt-new', cause: 'report', startedAt: 3100, endedAt: 4000 }],
    },
    'M1',
  )
  assert.equal(both.state, 'verdict')
  assert.equal(both.review.id, 'R2')
})

test('#300 verdict projection: terminal roster rows die without a ledger record; stale and absence stay unconfirmed', () => {
  const mission = [{ id: 'M1', status: 'completed' }]
  const baseRow = {
    name: 'reviewer-a', role: 'reviewer', missionId: 'M1', agentId: 'agent-a', state: 'inactive',
    spawnedAt: 1000, outcome: 'finished without a verdict', outcomeAt: 2000,
  }
  for (const state of ['inactive', 'retired', 'failed', 'interrupted', 'missing']) {
    const assessment = observeVerdictWait(
      { missions: mission, roster: [{ ...baseRow, state }], reviews: [], attempts: [] },
      'M1',
    )
    assert.equal(assessment.state, 'died', `${state} is terminal without a verdict`)
    assert.equal(assessment.cause, state, 'the roster state is the cause when no attempt recorded the ending')
    assert.equal(assessment.attempt, null)
    assert.equal(assessment.reviewer.name, 'reviewer-a')
    assert.match(assessment.reason, new RegExp(`roster row is ${state}`))
    assert.match(assessment.reason, /finished without a verdict/)
    assert.equal(assessment.lastActivity.event, 'finished without a verdict')
    assert.equal(assessment.lastActivity.source, 'roster-outcome')
    assert.equal(assessment.lastActivity.at, 2000)
  }

  // stale is an observation-health state, not an authoritative ending: the
  // reviewer may still be alive (or the catalog unreadable), so the wait keeps
  // waiting and only the budget decides the timeout.
  const stale = observeVerdictWait(
    { missions: mission, roster: [{ ...baseRow, state: 'stale' }], reviews: [], attempts: [] },
    'M1',
  )
  assert.equal(stale.state, 'waiting')
  assert.equal(stale.reviewer.state, 'stale')

  // No reviewer has been spawned yet: wait; old review rows have no activation
  // to belong to and never answer for one.
  const none = observeVerdictWait(
    { missions: mission, roster: [], reviews: [{ id: 'R1', missionId: 'M1', round: 1, status: 'clean', at: 500 }], attempts: [] },
    'M1',
  )
  assert.equal(none.state, 'waiting')
  assert.equal(none.reviewer, null)
  assert.equal(none.activationAt, null)

  // A reviewer row that vanishes mid-wait is the final `missing` ending.
  const remembered = { ...baseRow, state: 'active' }
  delete remembered.outcome
  delete remembered.outcomeAt
  const vanished = observeVerdictWait({ missions: mission, roster: [], reviews: [], attempts: [] }, 'M1', remembered)
  assert.equal(vanished.state, 'died')
  assert.equal(vanished.reviewer.state, 'missing')
  assert.equal(vanished.reviewer.name, 'reviewer-a')
  assert.match(vanished.reason, /roster row is missing/)
  assert.equal(vanished.lastActivity.source, 'roster-state')
})

test('#300 verdict reached: a reviewer stub submitting while the wait is in flight resolves it with the bounded verdict', async () => {
  const { root, repo, tower, branch, tip } = await reviewableMission()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const call = (args) => waitTool(tools).execute({ repoRoot: repo, ...args }, towerExec)
  try {
    await attachReviewer(tower, { tip, branch })
    let settled = false
    const pending = call({ missionId: 'M1', until: 'verdict', timeoutMs: 8000 })
    const tracked = pending.then((value) => {
      settled = true
      return value
    })
    await new Promise((resolve) => setTimeout(resolve, 900))
    assert.equal(settled, false, 'no round has been submitted yet, so the verdict wait must still be pending')

    const submitted = await tower.submitReview({
      missionId: 'M1',
      agentId: 'agent-review',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'the recorded commit is ready to merge',
    })
    const result = await tracked
    assert.equal(result.status, 'reached')
    assert.equal(result.target.missionId, 'M1')
    assert.equal(result.detail.until, 'verdict')
    assert.equal(result.detail.mission.id, 'M1')
    assert.equal(result.detail.mission.status, 'completed')
    assert.deepEqual(result.detail.verdict, {
      id: submitted.review.id,
      seq: submitted.review.seq,
      round: 1,
      status: 'clean',
      mergeVerdict: 'merge',
      reviewer: 'reviewer-m1',
      reviewerRole: 'reviewer',
      reviewedCommit: tip,
      at: submitted.review.at,
    })
    assert.equal(result.detail.verdict.findings, undefined, 'the wait returns a bounded verdict, not the stored findings')
    assert.equal(result.detail.verdict.notes, undefined)
    assert.equal(result.last, undefined, 'a reached verdict carries no timeout observation')
  } finally {
    removeTemp(root)
  }
})

test('#300 verdict reached: an already-answered latest round returns at the first poll even though the mission is completed', async () => {
  const { root, repo, tower, branch, tip } = await reviewableMission()
  try {
    await attachReviewer(tower, { tip, branch })
    const submitted = await tower.submitReview({
      missionId: 'M1',
      agentId: 'agent-review',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'answered before the wait started',
    })
    const polls = countingLoad(tower)
    const started = Date.now()
    const result = await waitToolFor(polls).execute({ repoRoot: repo, missionId: 'M1', until: 'verdict', timeoutMs: 5000 }, towerExec)
    assert.equal(result.status, 'reached')
    assert.equal(polls.calls, 1, 'the already-answered round is observed on the first poll')
    assert.ok(Date.now() - started < 5000, 'the wait did not sleep out its budget')
    assert.equal(result.detail.until, 'verdict')
    assert.equal(result.detail.mission.status, 'completed')
    assert.equal(result.detail.verdict.id, submitted.review.id)
    assert.equal(result.detail.verdict.round, 1)
    assert.equal(result.detail.verdict.reviewer, 'reviewer-m1')
    assert.equal(result.detail.verdict.reviewedCommit, tip)
  } finally {
    removeTemp(root)
  }
})

test('#300 verdict died: a reviewer stub that stops without submitting resolves died with its named evidence, not a timeout', async () => {
  const { root, repo, tower, branch, tip } = await reviewableMission()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const call = (args) => waitTool(tools).execute({ repoRoot: repo, ...args }, towerExec)
  try {
    await attachReviewer(tower, { tip, branch })
    const attempt = await beginAttempt(tower, { missionId: 'M1', rosterName: 'reviewer-m1', agentId: 'agent-review' })
    let settled = false
    const pending = call({ missionId: 'M1', until: 'verdict', timeoutMs: 8000 })
    const tracked = pending.then((value) => {
      settled = true
      return value
    })
    await new Promise((resolve) => setTimeout(resolve, 900))
    assert.equal(settled, false, 'the reviewer is alive and silent: the wait is still pending, not a guessed death')

    const died = await recordDeath(tower, {
      attemptId: attempt.attemptId,
      cause: 'crash',
      detail: 'reviewer session exited before submitting',
      lastEvent: 'authoritative observation: missing',
    })
    assert.equal(died.recorded, true)
    const result = await tracked
    assert.equal(result.status, 'died', 'an ended reviewer without a round is neither reached nor timeout')
    assert.equal(result.target.missionId, 'M1')
    assert.equal(result.detail.until, 'verdict')
    assert.equal(result.detail.mission.id, 'M1')
    assert.equal(result.detail.mission.status, 'completed')
    assert.equal(result.detail.reviewer.name, 'reviewer-m1')
    assert.equal(result.detail.reviewer.state, 'failed')
    assert.equal(result.detail.reviewer.outcome, 'reviewer session exited before submitting')
    assert.equal(result.detail.cause, 'crash')
    assert.match(result.detail.reason, /reviewer reviewer-m1 ended without submitting a review verdict/)
    assert.match(result.detail.reason, /attempt .* ended with cause crash/)
    assert.match(result.detail.reason, /reviewer session exited before submitting/)
    assert.deepEqual(result.detail.lastActivity, {
      at: result.detail.attempt.endedAt,
      event: 'authoritative observation: missing',
      source: 'attempt',
    })
    assert.equal(result.detail.attempt.attemptId, attempt.attemptId)
    assert.equal(result.detail.attempt.state, 'ended')
    assert.equal(result.detail.attempt.cause, 'crash')
    assert.equal(result.last, undefined, 'died carries its detail, not a timeout observation')
    assert.equal((await tower.load()).reviews?.length ?? 0, 0, 'no verdict was ever recorded')
  } finally {
    removeTemp(root)
  }
})

test('#300 verdict timeout: a live reviewer that never submits times out with the reviewer and open attempt, writing nothing', async () => {
  const { root, repo, tower } = await seeded()
  try {
    const spawnedAt = Date.now() - 2000
    const startedAt = spawnedAt + 100
    await mutateState(tower, (state) => {
      state.missions[0].status = 'completed'
      state.missions[0].completedAt = Date.now()
      state.roster = state.roster ?? []
      state.roster.push({
        name: 'reviewer-m1', role: 'reviewer', missionId: 'M1', agentId: 'agent-review', parentSessionId: 'tower-agent',
        state: 'active', spawnedAt, reservedAt: spawnedAt, reviewCommit: 'a'.repeat(40), branch: 'tower/m1', spawnTip: null,
      })
      state.attempts = [
        {
          attemptId: 'attempt-review-live', missionId: 'M1', rosterName: 'reviewer-m1', agentId: 'agent-review',
          startedAt, endedAt: null, state: 'started', cause: null, lastEvent: 'child activated', checkpointId: null,
        },
      ]
    })
    const stateBefore = fs.readFileSync(tower.paths.state)
    const activityBefore = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity) : null
    let ticked = false
    const tick = setTimeout(() => {
      ticked = true
    }, 150)
    const started = Date.now()
    const result = await waitToolFor(tower).execute({ repoRoot: repo, missionId: 'M1', until: 'verdict', timeoutMs: 1000 }, towerExec)
    const elapsed = Date.now() - started
    clearTimeout(tick)
    assert.equal(result.status, 'timeout', 'a live silent reviewer is a timeout, distinct from reached and died')
    assert.ok(elapsed >= 1000, `the wait stayed bounded by its budget (${elapsed}ms)`)
    assert.ok(elapsed < 8000, `the timeout did not hang (${elapsed}ms)`)
    assert.equal(result.target.missionId, 'M1')
    assert.equal(result.detail, undefined, 'a timeout carries no reached or died detail')
    assert.equal(typeof result.last.revision, 'number')
    assert.equal(result.last.mission.id, 'M1')
    assert.equal(result.last.mission.status, 'completed')
    assert.equal(result.last.reviewer.name, 'reviewer-m1')
    assert.equal(result.last.reviewer.state, 'active')
    assert.equal(result.last.reviewer.spawnedAt, spawnedAt)
    assert.equal(result.last.attempt.attemptId, 'attempt-review-live')
    assert.equal(result.last.attempt.state, 'started')
    assert.equal(result.last.attempt.endedAt, null)
    assert.equal(result.last.missions, undefined, 'no full mission table')
    assert.equal(ticked, true, 'the poll loop yields to the event loop')
    assert.deepEqual(fs.readFileSync(tower.paths.state), stateBefore, 'state.json is byte-identical after a verdict timeout')
    const activityAfter = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity) : null
    assert.deepEqual(activityAfter, activityBefore, 'a verdict wait appends no activity')
  } finally {
    removeTemp(root)
  }
})


// #300/R340: after-activation attribution. On da23d0b these cases all reached
// because only missionId and at >= activationAt were checked; the watched
// activation now needs its own reviewer identity and reviewed tip.
test('#300/R340 verdict attribution: only the watched reviewer\'s own round on its recorded commit reaches', () => {
  const T1 = '1'.repeat(40)
  const T2 = '2'.repeat(40)
  const T3 = '3'.repeat(40)
  const rowA = { name: 'reviewer-a', role: 'reviewer', missionId: 'M1', state: 'retired', agentId: 'agent-a', spawnedAt: 1000, reviewCommit: T1 }
  const rowB = { name: 'reviewer-b', role: 'reviewer', missionId: 'M1', state: 'active', agentId: 'agent-b', spawnedAt: 2000, reviewCommit: T2 }
  const round = (overrides = {}) => ({
    id: 'R1', seq: 1, missionId: 'M1', branch: 'tower/m1', round: 1, status: 'clean', mergeVerdict: 'merge',
    reviewer: 'reviewer-b', reviewerRole: 'reviewer', reviewedCommit: T2, at: 2500, ...overrides,
  })
  const stateWith = (reviews, roster = [rowA, rowB]) => ({
    missions: [{ id: 'M1', status: 'completed' }], roster, reviews, attempts: [],
  })

  // (a) Another reviewer posts after B activated: not B's verdict.
  const otherReviewer = round({ id: 'R-late-a', seq: 9, reviewer: 'reviewer-a', reviewedCommit: T1, at: 2500 })
  assert.equal(observeVerdictWait(stateWith([otherReviewer]), 'M1').state, 'waiting', 'reviewer-a is not the watched reviewer-b')
  // ... and when B then ends without its own round, the presence of A's late round does not stop died.
  const withBEnded = stateWith([otherReviewer], [rowA, { ...rowB, state: 'failed', outcome: 'stopped', outcomeAt: 3000 }])
  const diedAfterOther = observeVerdictWait(withBEnded, 'M1')
  assert.equal(diedAfterOther.state, 'died')
  assert.equal(diedAfterOther.reviewer.name, 'reviewer-b')
  assert.equal(diedAfterOther.review, null)

  // (b) The watched reviewer posts on a stale tip that differs from its row's reviewCommit: history.
  assert.equal(
    observeVerdictWait(stateWith([round({ id: 'R-stale-t1', reviewedCommit: T1, at: 2500 })]), 'M1').state,
    'waiting',
    'reviewer-b on T1 is not the awaited verdict for its recorded T2',
  )
  assert.equal(
    observeVerdictWait(stateWith([round({ id: 'R-other-tip', reviewedCommit: T3, at: 2500 })]), 'M1').state,
    'waiting',
    'any other tip is not the recorded reviewCommit',
  )
  // Same identity and commit but before the activation are still history.
  assert.equal(
    observeVerdictWait(stateWith([round({ id: 'R-old-own', at: 1999 })]), 'M1').state,
    'waiting',
    'a round before B activated never satisfies B',
  )

  // (c) The watched reviewer, at/after activation, stamped on the recorded commit: reached.
  const own = round({ id: 'R-own', seq: 3, at: 2500, reviewedCommit: T2 })
  const reached = observeVerdictWait(stateWith([otherReviewer, round({ id: 'R-stale', reviewedCommit: T1, at: 2400 }), own]), 'M1')
  assert.equal(reached.state, 'verdict')
  assert.equal(reached.review.id, 'R-own')
  assert.equal(reached.review.reviewer, 'reviewer-b')
  assert.equal(reached.review.reviewedCommit, T2)

  // Legacy roster row without reviewCommit: identity + activation time is the fallback.
  const legacy = { ...rowB }
  delete legacy.reviewCommit
  assert.equal(observeVerdictWait(stateWith([own], [rowA, legacy]), 'M1').state, 'verdict', 'legacy row has no recorded commit to compare')
  const emptyCommit = { ...rowB, reviewCommit: '' }
  assert.equal(observeVerdictWait(stateWith([round({ id: 'R-legacy-t1', reviewedCommit: T1, at: 2500 })], [rowA, emptyCommit]), 'M1').state, 'verdict', 'an empty reviewCommit is not a recorded commit')
  // The legacy fallback still requires identity and activation time.
  assert.equal(observeVerdictWait(stateWith([otherReviewer], [rowA, legacy]), 'M1').state, 'waiting', 'legacy fallback never accepts another reviewer')
  assert.equal(
    observeVerdictWait(stateWith([round({ id: 'R-legacy-early', at: 1999 })], [rowA, legacy]), 'M1').state,
    'waiting',
    'the legacy fallback still requires at >= activationAt',
  )

  // (d) Tower break-glass rounds never satisfy the reviewer wait, even on the same tip and after activation.
  const breakGlass = round({
    id: 'R-break-glass', reviewer: 'tower', reviewerRole: 'tower', reviewedCommit: T2, at: 2500, breakGlassReason: 'operator reviewed directly',
  })
  assert.equal(observeVerdictWait(stateWith([breakGlass]), 'M1').state, 'waiting', 'a tower break-glass round is not the watched reviewer activation')
  const afterTower = observeVerdictWait(stateWith([breakGlass], [rowA, { ...rowB, state: 'failed', outcome: 'crashed', outcomeAt: 3000 }]), 'M1')
  assert.equal(afterTower.state, 'died')
  assert.equal(afterTower.reason.includes('reviewer-b'), true)
  assert.equal(afterTower.review, null)
})

test('#300/R340 F268-1: a late older-reviewer T1 round never masks reviewer B dying without a T2 verdict', () => {
  const T1 = '1'.repeat(40)
  const T2 = '2'.repeat(40)
  const rowA = { name: 'reviewer-a', role: 'reviewer', missionId: 'M1', state: 'retired', agentId: 'agent-a', spawnedAt: 1000, reservedAt: 1000, reviewCommit: T1 }
  const rowB = { name: 'reviewer-b', role: 'reviewer', missionId: 'M1', state: 'active', agentId: 'agent-b', spawnedAt: 2000, reservedAt: 2000, reviewCommit: T2 }
  const roundA1 = {
    id: 'R1', seq: 1, missionId: 'M1', branch: 'tower/m1', round: 1, status: 'p1-1items', mergeVerdict: 'fix-then-merge',
    reviewer: 'reviewer-a', reviewerRole: 'reviewer', reviewedCommit: T1, at: 1500,
  }
  // Reviewer A's late round is recorded for T1 after B activated for T2.
  const lateA = { ...roundA1, id: 'R2', seq: 2, round: 2, status: 'clean', mergeVerdict: 'merge', reviewedCommit: T1, at: 2500 }
  const base = { missions: [{ id: 'M1', status: 'completed' }], roster: [rowA, rowB], reviews: [roundA1, lateA], attempts: [] }
  const early = observeVerdictWait(base, 'M1')
  assert.equal(early.state, 'waiting', 'late A round on T1 is not B\'s verdict on T2')
  assert.equal(early.review, null, 'the late round is not returned as the waited verdict')
  assert.equal(early.reviewer.name, 'reviewer-b')

  // B ends (crash) without ever submitting a round for T2. The wait must be died, never reached.
  const ended = {
    ...base,
    roster: [rowA, { ...rowB, state: 'failed', outcome: 'crashed before submitting T2', failureReason: 'crashed before submitting T2', outcomeAt: 3000 }],
    attempts: [
      {
        attemptId: 'attempt-b', missionId: 'M1', rosterName: 'reviewer-b', agentId: 'agent-b', state: 'ended',
        cause: 'crash', startedAt: 2100, endedAt: 3200, at: 3200, lastEvent: 'child activated', message: 'session lost',
      },
    ],
  }
  const result = observeVerdictWait(ended, 'M1')
  assert.equal(result.state, 'died', 'B died without a T2 round: the late A round must not turn this into reached')
  assert.equal(result.review, null)
  assert.equal(result.reviewer.name, 'reviewer-b')
  assert.equal(result.cause, 'crash')
  assert.equal(result.attempt.attemptId, 'attempt-b')
  assert.match(result.reason, /reviewer reviewer-b ended without submitting a review verdict/)
  assert.match(result.lastActivity.event, /child activated/)
  assert.equal(result.lastActivity.at, 3200)
})

test('#300/R340 break-glass: a real tower break-glass round recorded during the activation never resolves the wait', async () => {
  const { root, repo, tower, branch, tip } = await reviewableMission()
  try {
    await attachReviewer(tower, { name: 'reviewer-b', agentId: 'agent-reviewer-b', tip, branch })
    const attempt = await beginAttempt(tower, { missionId: 'M1', rosterName: 'reviewer-b', agentId: 'agent-reviewer-b' })
    const submitted = await tower.submitReview({
      missionId: 'M1',
      agentId: 'tower-agent',
      actor: { role: 'tower', name: 'tower' },
      breakGlassReason: 'operator reviewed the recorded tip directly',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'break-glass round by the tower',
    })
    assert.equal(submitted.review.reviewer, 'tower')
    assert.equal(submitted.review.reviewerRole, 'tower')
    assert.equal(submitted.review.reviewedCommit, tip)
    const stored = (await tower.load()).reviews ?? []
    assert.equal(stored.length, 1)
    assert.ok(stored[0].at >= attempt.startedAt, 'the break-glass round lands at/after the watched activation')
    // The read-only projection must keep waiting: this is not the watched reviewer's round.
    assert.equal(observeVerdictWait(await tower.load(), 'M1').state, 'waiting')
    let settled = false
    const pending = waitToolFor(tower).execute({ repoRoot: repo, missionId: 'M1', until: 'verdict', timeoutMs: 8000 }, towerExec)
    const tracked = pending.then((value) => {
      settled = true
      return value
    })
    await new Promise((resolve) => setTimeout(resolve, 900))
    assert.equal(settled, false, 'the break-glass round must not reach the waited reviewer activation')
    await recordDeath(tower, { attemptId: attempt.attemptId, cause: 'crash', detail: 'reviewer-b exited without a T2 verdict', lastEvent: 'authoritative observation: missing' })
    const result = await tracked
    assert.equal(result.status, 'died', 'with no own round from reviewer-b, its ending is died')
    assert.equal(result.detail.until, 'verdict')
    assert.equal(result.detail.reviewer.name, 'reviewer-b')
    assert.equal(result.detail.cause, 'crash')
    assert.equal(result.detail.verdict, undefined)
  } finally {
    removeTemp(root)
  }
})
