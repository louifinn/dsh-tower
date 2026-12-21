// N417.2: real production tower_script -> generated tower.mission.complete /
// tower.mission.merge default-async admission through the durable job runtime.
// Unlike the stub-based default-async unit test in facade.test.mjs, these rows
// use the real shipped handlers and assert the accepted detached handle plus
// the background job's settled ledger row.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'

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

function makeCtx() {
  const tools = new Map()
  const disposers = []
  const subagents = { list: () => [], listDescendants: async () => [], sendMessage: async () => {} }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') { disposers.push(dispose); return dispose }
      return () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return PTC_STUB
      if (name === 'subagents') return subagents
      return undefined
    },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    emit() {},
    logger: { warn() {} },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() { return () => {} },
    },
    systemPrompt: { section() {} },
  }
  return { ctx, tools, disposers }
}

function install(t) {
  __testResetToolSurface()
  __testResetComponentRegistry()
  configureRuntime({})
  const harness = makeCtx()
  registerTowerTools(harness.ctx, { jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  t.after(() => {
    for (const dispose of harness.disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
  })
  return harness
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

async function script(tools, code, exec, extra = {}) {
  return tools.get('tower_script').execute({ code, ...extra }, exec)
}

async function driveIdle() {
  await runtimeState.jobsRuntime.waitForIdle()
  await new Promise((resolve) => setImmediate(resolve))
}

test('N417.2 real facade: worker tower.mission.complete defaults to a detached durable job that settles the mission', async (t) => {
  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-job-complete-')
  t.after(() => removeTemp(root))
  const tower = await Tower.open(repo)
  const owner = { id: 'owner-complete', cwd: repo, session: { header: { cwd: repo } } }
  await tower.init({ towerAgentId: owner.id })
  await tower.plan({ missions: [{ title: 'Durable completion', scope: ['README.md', 'src/**'], tasks: ['write files'], kind: 'build' }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'complete fixture work'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.recordSpawn({ missionId: 'M1', name: 'worker-complete', role: 'worker', agentId: 'agent-worker-complete', parentSessionId: owner.id, cwd: wt, branch: provisioned.worktree.branch })
  await tower.mission({ id: 'M1', task_done: 'write files' })
  const workerExec = execFor({ id: 'agent-worker-complete', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } })
  const result = await script(tools, `const r = await tower.mission.complete({ missionId: 'M1', report: 'all work is done and verified' }); return { ok: r.ok, detached: r.detached === true, jobId: r.fields && r.fields.jobId }`, workerExec)
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /ok: true/, result.output)
  assert.match(result.output, /detached: true/, 'default mission.complete returned the detached contract')
  assert.match(result.output, /jobId: 'job-1'/, result.output)
  await driveIdle()
  const state = await tower.load({ persist: false })
  const job = state.jobs.find((entry) => entry.id === 'job-1')
  assert.ok(job, 'durable job ledger row exists')
  assert.equal(job.kind, 'complete')
  assert.equal(job.status, 'completed', JSON.stringify(job.error))
  assert.equal(job.error, null)
  assert.equal(job.result.ok, true)
  assert.equal(job.agentId, 'agent-worker-complete')
  const mission = state.missions.find((entry) => entry.id === 'M1')
  assert.equal(mission.status, 'completed')
  assert.equal(mission.completionReport.report, 'all work is done and verified')
  assert.ok(state.messages.some((message) => message.from === 'tower-jobs' && message.to === 'worker-complete' && /job-1 completed/.test(message.subject)))
})

test('N417.2 real facade: tower.mission.merge defaults to a detached durable job and completes the real merge through the job runner', async (t) => {
  const { tools } = install(t)
  const { root, repo } = seedRepo('dsh-tower-r417-job-merge-')
  t.after(() => removeTemp(root))
  const tower = await Tower.open(repo)
  const owner = { id: 'owner-merge', cwd: repo, session: { header: { cwd: repo } } }
  await tower.init({ towerAgentId: owner.id })
  await tower.plan({ missions: [{ title: 'Durable merge', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'b.txt'), 'b\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 b'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const workerAgentId = 'agent-durable-merge'
  await tower.recordSpawn({ missionId: 'M1', name: 'worker-merge', role: 'worker', agentId: workerAgentId, parentSessionId: owner.id, cwd: wt, branch: provisioned.worktree.branch })
  await tower.complete({ missionId: 'M1', agentId: workerAgentId, report: 'done' })
  await tower.submitReview({ missionId: 'M1', agentId: 'reviewer-not-in-roster', status: 'clean', merge: 'merge', findings: [], decision: 'single in-scope file', actor: { name: 'tower', role: 'tower' }, breakGlassReason: 'durable merge fixture has no independent reviewer' })
  const result = await script(tools, `const r = await tower.mission.merge({ missionId: 'M1' }); return { ok: r.ok, detached: r.detached === true, jobId: r.fields && r.fields.jobId }`, execFor(owner))
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /ok: true/, result.output)
  assert.match(result.output, /detached: true/, 'tower.mission.merge returned the detached contract by default')
  assert.match(result.output, /jobId: 'job-1'/, result.output)
  await driveIdle()
  const state = await tower.load({ persist: false })
  const job = state.jobs.find((entry) => entry.id === 'job-1')
  assert.ok(job, 'durable merge job row exists')
  assert.equal(job.kind, 'merge')
  assert.equal(job.status, 'completed', JSON.stringify(job.error))
  assert.equal(job.error, null)
  assert.equal(job.result.ok, true)
  const mission = state.missions.find((entry) => entry.id === 'M1')
  assert.equal(mission.status, 'merged')
  assert.ok(typeof mission.mergedCommit === 'string' && mission.mergedCommit.length === 40, 'the real merge commit is recorded on the mission')
  assert.equal(job.result.data.mergedCommit, mission.mergedCommit)
  assert.ok(state.messages.some((message) => message.from === 'tower-jobs' && /job-1 completed/.test(message.subject)))
})
