import './helpers/ptc-stub.mjs'
// #268: persist which task is in progress.
//
// A worker that starts task 3 and then dies used to leave no trace: every task
// stayed `open`. The position is now persisted on the task itself
// (`status: "in_progress"`), at most one per mission, returned to `open` when
// the mission is paused or abandoned, and a completion attempt is refused with
// the `tasks-in-progress` gate blocker until the task is finished or stopped.
//
// `in_progress` is a task status, never a mission lifecycle status: the state
// schema stays v5 and `tower_inspect` derives `execution` from the task list.
//
// Run with: node --test tests/task-in-progress.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { assertCompletionRequest } from '../domain/missions/completion.js'
import {
  TASK_STATUSES,
  applyMissionUpdate,
  inProgressTask,
  missionExecution,
} from '../domain/missions/lifecycle.js'
import { SCHEMA_VERSION } from '../domain/mission.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { Tower } from '../host/tower.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-task-in-progress-'))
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

function mission(overrides = {}) {
  return {
    id: 'M1',
    title: 'Mission',
    kind: 'build',
    status: 'active',
    scope: ['src/**'],
    deps: [],
    tasks: [],
    blockers: [],
    notes: [],
    ...overrides,
  }
}

function config() {
  return { mode: { requireResumeAuthorization: false } }
}

/** Apply one patch to `current` in place; the caller inspects the same object. */
function update(current, input, missions = [current]) {
  return applyMissionUpdate({ mission: current, state: { missions }, input, config: config() })
}

/** A tool context just large enough to register and call tower_inspect. */
function makeToolCtx() {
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
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools }
}

test('task_start moves the first matching open task to in_progress', () => {
  const current = mission({
    tasks: [
      { text: 'Write tests', status: 'open' },
      { text: 'Commit', status: 'open' },
    ],
  })
  const started = update(current, { task_start: 'write' })
  assert.deepEqual(started.changes, ['task_start="Write tests"'])
  assert.equal(current.tasks[0].status, 'in_progress')
  assert.equal(current.tasks[1].status, 'open')
  assert.equal(inProgressTask(current.tasks)?.text, 'Write tests')
  assert.equal(missionExecution(current), 'executing')
  assert.equal(missionExecution(mission()), 'idle')
  assert.deepEqual(TASK_STATUSES, ['open', 'in_progress', 'done', 'dropped'])
})

test('a second task_start is refused, naming the running task and both exits', () => {
  const current = mission({
    tasks: [
      { text: 'Write tests', status: 'open' },
      { text: 'Commit', status: 'open' },
    ],
  })
  update(current, { task_start: 'write' })
  assert.throws(
    () => update(current, { task_start: 'commit' }),
    (error) =>
      error.code === 'invalid-argument' &&
      /already has a task in progress: "Write tests"/.test(error.message) &&
      /task_done/.test(error.message) &&
      /task_stop/.test(error.message),
  )
  assert.equal(current.tasks[0].status, 'in_progress')
  assert.equal(current.tasks[1].status, 'open')
  assert.equal(missionExecution(current), 'executing')
})

test('task_start refuses unknown text and a done task (naming its status)', () => {
  const current = mission({
    tasks: [
      { text: 'Write tests', status: 'done' },
      { text: 'Commit', status: 'open' },
    ],
  })
  assert.throws(() => update(current, { task_start: 'nothing like it' }), /no task matching "nothing like it"/)
  assert.throws(
    () => update(current, { task_start: 'write' }),
    (error) => /task "Write tests" is done; task_start only starts an open task/.test(error.message),
  )
  assert.equal(current.tasks[1].status, 'open')
})

test('task_stop returns the in-progress task to open', () => {
  const current = mission({ tasks: [{ text: 'Write tests', status: 'in_progress' }] })
  const stopped = update(current, { task_stop: 'write' })
  assert.deepEqual(stopped.changes, ['task_stop="Write tests"'])
  assert.equal(current.tasks[0].status, 'open')
  assert.equal(missionExecution(current), 'idle')
})

test('task_stop is refused when nothing runs or the text names another task', () => {
  const current = mission({ tasks: [{ text: 'Write tests', status: 'open' }] })
  assert.throws(() => update(current, { task_stop: 'write' }), /has no task in progress to stop/)
  current.tasks[0].status = 'in_progress'
  current.tasks.push({ text: 'Commit', status: 'open' })
  assert.throws(
    () => update(current, { task_stop: 'commit' }),
    /has "Write tests" in progress; task_stop "commit" names a different task/,
  )
  assert.equal(current.tasks[0].status, 'in_progress')
})

test('task_done finishes the in-progress task', () => {
  const current = mission({ tasks: [{ text: 'Write tests', status: 'in_progress' }] })
  const done = update(current, { task_done: 'write' })
  assert.deepEqual(done.changes, ['task_done="Write tests"'])
  assert.equal(current.tasks[0].status, 'done')
  assert.equal(missionExecution(current), 'idle')
})

test('a paused or terminal mission cannot start a task', () => {
  const paused = mission({ status: 'paused', tasks: [{ text: 'Write tests', status: 'open' }] })
  assert.throws(
    () => update(paused, { task_start: 'write' }),
    /is paused; a paused or terminal mission cannot start a task/,
  )
  const completed = mission({ status: 'completed', tasks: [{ text: 'Write tests', status: 'open' }] })
  assert.throws(
    () => update(completed, { task_start: 'write' }),
    /is completed; a paused or terminal mission cannot start a task/,
  )
})

test('pausing or abandoning a mission returns its in-progress task to open', () => {
  const paused = mission({ tasks: [{ text: 'Write tests', status: 'in_progress' }] })
  const pausedResult = update(paused, { status: 'paused', pause_cause: 'failure' })
  assert.deepEqual(pausedResult.changes, ['status=paused', 'task_open="Write tests"'])
  assert.equal(paused.tasks[0].status, 'open')
  assert.equal(missionExecution(paused), 'idle')

  const abandoned = mission({ id: 'M2', tasks: [{ text: 'Write tests', status: 'in_progress' }] })
  const abandonedResult = update(abandoned, { status: 'abandoned', note: 'descoped' })
  assert.deepEqual(abandonedResult.changes, ['status=abandoned', 'task_open="Write tests"', 'note added'])
  assert.equal(abandoned.tasks[0].status, 'open')
})

test('a direct completed patch is refused while a task is in progress', () => {
  const current = mission({ tasks: [{ text: 'Write tests', status: 'in_progress' }] })
  assert.throws(
    () => update(current, { status: 'completed' }),
    (error) => {
      assert.equal(error.code, 'invalid-transition')
      assert.match(error.message, /has a task in progress \("Write tests"\)/)
      assert.match(error.message, /task_done/)
      assert.match(error.message, /task_stop/)
      return true
    },
  )
  assert.equal(current.status, 'active')
  assert.equal(current.tasks[0].status, 'in_progress')
})

test('tower_complete refuses with the tasks-in-progress gate blocker', () => {
  const current = mission({
    owner: 'worker-1',
    tasks: [
      { text: 'Write tests', status: 'in_progress' },
      { text: 'Commit', status: 'open' },
    ],
  })
  const worker = { name: 'worker-1', role: 'worker', state: 'active', agentId: 'a1', missionId: 'M1' }
  assert.throws(
    () => assertCompletionRequest({ mission: current, roster: [worker], input: { agentId: 'a1', report: 'done' } }),
    (error) => {
      assert.equal(error.code, 'invalid-transition')
      assert.match(error.message, /has a task in progress: "Write tests"/)
      assert.match(error.message, /tasks-in-progress/)
      assert.match(error.message, /task_done/)
      assert.match(error.message, /task_stop/)
      assert.deepEqual(error.details.blockers.map((entry) => entry.code), ['tasks-in-progress'])
      return true
    },
  )
  // The refusal is a check, not a transition: the mission and its task stay put.
  assert.equal(current.status, 'active')
  assert.equal(current.tasks[0].status, 'in_progress')
})

test('the in-progress position is persisted and survives a reload', async () => {
  const { root, repo } = makeRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-agent' })
    const planned = await tower.plan({
      missions: [{ title: 'Persist position', scope: ['src/**'], tasks: ['write it', 'commit it'] }],
    })
    const id = planned.missions[0].id
    await tower.mission({ id, status: 'active' })
    const started = await tower.mission({ id, task_start: 'write' })
    assert.equal(started.mission.tasks[0].status, 'in_progress')

    const onDisk = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
    assert.equal(onDisk.schemaVersion, SCHEMA_VERSION)
    assert.equal(SCHEMA_VERSION, 5, 'no schema bump: the fourth task status rides the existing document')
    assert.equal(onDisk.missions[0].tasks[0].status, 'in_progress')

    const reloaded = await Tower.open(repo)
    const state = await reloaded.load()
    assert.equal(state.missions[0].tasks[0].status, 'in_progress')
    assert.equal(missionExecution(state.missions[0]), 'executing')

    await reloaded.mission({ id, task_stop: 'write' })
    const reopened = await Tower.open(repo)
    const after = await reopened.load()
    assert.equal(after.missions[0].tasks[0].status, 'open')
    assert.equal(missionExecution(after.missions[0]), 'idle')
  } finally {
    removeTemp(root)
  }
})

test('pausing a mission returns the persisted position to open', async () => {
  const { root, repo } = makeRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-agent' })
    const planned = await tower.plan({
      missions: [{ title: 'Pause position', scope: ['src/**'], tasks: ['write it'] }],
    })
    const id = planned.missions[0].id
    await tower.mission({ id, status: 'active' })
    await tower.mission({ id, task_start: 'write' })
    const paused = await tower.mission({ id, status: 'paused', pause_cause: 'failure' })
    assert.equal(paused.mission.tasks[0].status, 'open')
    const reloaded = await Tower.open(repo)
    const state = await reloaded.load()
    assert.equal(state.missions[0].status, 'paused')
    assert.equal(state.missions[0].tasks[0].status, 'open')
    assert.equal(missionExecution(state.missions[0]), 'idle')
  } finally {
    removeTemp(root)
  }
})

test('two missions can each hold one in-progress task', async () => {
  const { root, repo } = makeRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-agent' })
    const planned = await tower.plan({
      missions: [
        { title: 'First', scope: ['src/**'], tasks: ['write it'] },
        { title: 'Second', scope: ['docs/**'], tasks: ['write docs'] },
      ],
    })
    const ids = planned.missions.map((entry) => entry.id)
    assert.equal(ids.length, 2, 'disjoint scopes plan without an implicit dependency')
    for (const id of ids) await tower.mission({ id, status: 'active' })
    await tower.mission({ id: ids[0], task_start: 'write' })
    await tower.mission({ id: ids[1], task_start: 'write' })

    const state = await tower.load()
    assert.deepEqual(state.missions.map((entry) => entry.tasks[0].status), ['in_progress', 'in_progress'])
    assert.deepEqual(state.missions.map(missionExecution), ['executing', 'executing'])

    await tower.mission({ id: ids[0], task_stop: 'write' })
    const after = await tower.load()
    assert.deepEqual(after.missions.map((entry) => entry.tasks[0].status), ['open', 'in_progress'])
  } finally {
    removeTemp(root)
  }
})

test('tower_inspect derives execution and shows the in-progress task', async () => {
  const { root, repo } = makeRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-agent' })
    const planned = await tower.plan({
      missions: [{ title: 'Inspect execution', scope: ['src/**'], tasks: ['write it', 'commit it'] }],
    })
    const id = planned.missions[0].id
    await tower.mission({ id, status: 'active' })

    const { ctx, tools } = makeToolCtx()
    registerTowerTools(ctx)
    withRepoRootCwd(tools)
    const inspect = tools.get('tower_inspect')
    assert.ok(inspect, 'tower_inspect is registered')
    const exec = { agent: { id: 'tower-agent' } }

    const idle = await inspect.execute({ view: 'status', missionId: id, repoRoot: repo }, exec)
    assert.equal(idle.detail.mission.execution, 'idle')
    assert.equal(idle.detail.mission.taskInProgress, null)
    assert.equal(idle.missions[0].execution, 'idle')
    assert.equal(idle.missions[0].taskInProgress, null)

    await tower.mission({ id, task_start: 'write' })
    const executing = await inspect.execute({ view: 'status', missionId: id, repoRoot: repo }, exec)
    assert.equal(executing.detail.mission.execution, 'executing')
    assert.equal(executing.detail.mission.taskInProgress, 'write it')
    assert.equal(executing.missions[0].execution, 'executing')
    assert.equal(executing.missions[0].taskInProgress, 'write it')
  } finally {
    removeTemp(root)
  }
})
