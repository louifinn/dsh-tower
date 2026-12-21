// #266 / ADR 0020 real tower_script integration: landing.* is reachable only as
// resource.verb methods through the generated tower.* bindings, tower-only for
// mutations, pure-read status, PR-mode mission.merge inside the existing durable
// merge job, and the Host credential seam is composed with ctx.get('credentials').
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createDefaultDeps } from '../adapters/default.js'
import { createFakeForge, fakeSha } from './helpers/fake-forge.mjs'
import { registerTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'

const PTC_STUB = Object.freeze({ language: 'typescript', programFormat: 'function-body', resolve() {}, run() {} })

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeCtx({ credentials } = {}) {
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
      if (name === 'credentials') return credentials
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

function install(t, { forge, credentials } = {}) {
  __testResetToolSurface()
  __testResetComponentRegistry()
  configureRuntime({
    scheduler: { enabled: false },
    forge: { provider: 'github', remote: 'origin' },
    landing: { default: 'branch', mergeMethod: 'squash' },
    review: { mode: 'optional' },
  })
  const harness = makeCtx({ credentials: credentials ?? (forge ? { resolve: async () => ({ value: 'ghp_unused_fake_token_0123456789' }), describe: () => ({ configured: true }) } : undefined) })
  runtimeState.deps = null
  runtimeState.facadeHandlers.clear()
  registerTowerTools(harness.ctx, { ...(forge ? { forge } : {}), jobs: { boot: 'boot-forge-facade', pid: process.pid, isAlive: (pid) => pid === process.pid } })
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

async function script(tools, code, exec) {
  return tools.get('tower_script').execute({ code }, exec)
}

async function driveIdle() {
  await runtimeState.jobsRuntime.waitForIdle()
  await new Promise((resolve) => setImmediate(resolve))
}

async function repoWithPrMission(t, fake) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-forge-facade-'))
  t.after(() => removeTemp(root))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  const bare = path.join(root, 'remote.git')
  fs.mkdirSync(bare)
  git(bare, ['init', '--bare'])
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'])
  git(repo, ['config', `url.${bare.replace(/\\/g, '/')}.insteadOf`, 'https://github.com/acme/demo.git'])
  const tower = await Tower.open(repo, { ...createDefaultDeps(), forge: fake })
  const owner = { id: 'agent-facade-owner', cwd: repo, session: { header: { cwd: repo } } }
  await tower.init({ towerAgentId: owner.id })
  return { root, repo, bare, tower, owner }
}

async function addReadyMission(tower, repo, bare, missionId, { landing = 'pr' } = {}) {
  await tower.plan({ missions: [{ title: `Facade PR ${missionId}`, scope: ['src/**'], tasks: ['write file'], landing }] })
  const provisioned = await tower.provision({ missionId })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', `${missionId}.txt`), `${missionId}\n`)
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', `${missionId} work`])
  const tip = git(wt, ['rev-parse', 'HEAD'])
  await tower.mission({ id: missionId, status: 'active' })
  await tower.mission({ id: missionId, task_done: 'write file' })
  const agentId = `agent-worker-${missionId}`
  await tower.recordSpawn({ missionId, name: `worker-${missionId}`, role: 'worker', agentId, parentSessionId: 'agent-facade-owner', cwd: wt, branch: provisioned.worktree.branch })
  await tower.complete({ missionId, agentId, report: `done ${missionId}` })
  await tower.submitReview({ missionId, agentId: 'reviewer-facade', status: 'clean', merge: 'merge', findings: [], decision: `clean ${missionId}`, actor: { name: 'tower', role: 'tower' }, breakGlassReason: 'facade fixture has no independent reviewer' })
  return { wt, tip, branch: provisioned.worktree.branch }
}

test('real tower_script: landing.status/open/land work through generated bindings, worker ACL is denied, and no dedicated forge tool exists', async (t) => {
  let bareRef = null
  const fake = createFakeForge({ headShaFor: (_repo, ref) => { try { return git(bareRef, ['rev-parse', `refs/heads/${ref}`]) } catch { return null } } })
  const harness = install(t, { forge: fake })
  const { repo, bare, tower, owner } = await repoWithPrMission(t, fake)
  bareRef = bare
  assert.ok(!harness.tools.has('tower_forge') && !harness.tools.has('tower_landing') && !harness.tools.has('landing'))
  assert.ok(!runtimeState.definedTools || ![...runtimeState.definedTools].some((name) => /forge|landing/.test(name)))
  const mission = await addReadyMission(tower, repo, bare, 'M1')
  const towerExec = execFor(owner)
  // landing.status is a pure read available to the tower.
  const status0 = await script(harness.tools, `const s = await tower.landing.status({ missionId: 'M1' }); return s`, towerExec)
  assert.equal(status0.ok, true, status0.output)
  assert.match(status0.output, /found: true/)
  assert.match(status0.output, /landing: 'pr'/)
  assert.match(status0.output, /pr: null/)
  // landing.open is a synchronous action (not default-async), returns ok/output/fields.
  const opened = await script(harness.tools, `const r = await tower.landing.open({ missionId: 'M1', title: 'Facade PR' }); return { ok: r.ok, opened: r.fields && r.fields.opened, number: r.fields && r.fields.pr && r.fields.pr.number, detached: r.detached === true }`, towerExec)
  assert.equal(opened.ok, true, opened.output)
  assert.match(opened.output, /ok: true/)
  assert.match(opened.output, /opened: true/)
  assert.match(opened.output, /number: 1/)
  assert.match(opened.output, /detached: false/)
  const status1 = await script(harness.tools, `const s = await tower.landing.status({ missionId: 'M1' }); return { landing: s.landing, number: s.pr && s.pr.number, headSha: s.headSha, origin: s.landingOrigin, checks: s.checks && s.checks.state }`, towerExec)
  assert.equal(status1.ok, true, status1.output)
  assert.match(status1.output, /number: 1/)
  assert.match(status1.output, /origin: null/)
  assert.match(status1.output, /checks: 'passing'/)
  // Worker role sees landing.status but is refused landing.open before any handler.
  const workerExec = execFor({ id: 'agent-worker-M1', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } })
  await assert.rejects(() => script(harness.tools, `await tower.landing.open({ missionId: 'M1' }); return 'called'`, workerExec), (error) => {
    assert.equal(error.code, 'not-authorized')
    assert.match(error.message, /tower_script method "landing\.open" is not authorized for role worker/)
    return true
  })
  assert.equal(fake.callsOf('createChangeRequest').length, 1, 'denied worker call created no PR')
  // Worker can still read landing.status through its role-filtered binding.
  const workerStatus = await script(harness.tools, `const s = await tower.landing.status({ missionId: 'M1' }); return { landing: s.landing, number: s.pr && s.pr.number }`, workerExec)
  assert.equal(workerStatus.ok, true, workerStatus.output)
  assert.match(workerStatus.output, /number: 1/)
  // landing.land runs the shared gate + squash merge through the forge.
  const landed = await script(harness.tools, `const r = await tower.landing.land({ missionId: 'M1' }); return { ok: r.ok, merged: r.fields && r.fields.merged, origin: r.fields && r.fields.landingOrigin, commit: r.fields && r.fields.mergedCommit }`, towerExec)
  assert.equal(landed.ok, true, landed.output)
  assert.match(landed.output, /merged: true/)
  assert.match(landed.output, /origin: 'pr-tower'/)
  assert.match(landed.output, new RegExp(fakeSha(`merged:${mission.tip}:squash`)))
})

test('real tower_script: worker mission.update cannot change landing in either direction; not-authorized before any preflight/write', async (t) => {
  let bareRef = null
  const fake = createFakeForge({ headShaFor: (_repo, ref) => { try { return git(bareRef, ['rev-parse', `refs/heads/${ref}`]) } catch { return null } } })
  const harness = install(t, { forge: fake })
  const { repo, bare, tower } = await repoWithPrMission(t, fake)
  bareRef = bare
  await addReadyMission(tower, repo, bare, 'M1', { landing: 'pr' })
  await addReadyMission(tower, repo, bare, 'M2', { landing: 'branch' })
  const stateBefore = fs.readFileSync(tower.paths.state, 'utf8')
  const activityBefore = fs.readFileSync(tower.paths.activity, 'utf8')
  const callsBefore = fake.calls.length
  const workerExec = (id) => execFor({ id, session: { header: { cwd: repo, agentPreset: 'tower-worker' } } })
  // Worker owns M1 (mode pr): switching it to branch would drop PR-mode forced review.
  await assert.rejects(
    () => script(harness.tools, `await tower.mission.update({ missionId: 'M1', landing: 'branch' }); return 'called'`, workerExec('agent-worker-M1')),
    (error) => {
      assert.equal(error.code, 'not-authorized')
      assert.match(error.message, /only the tower can change a mission landing mode/)
      assert.match(error.message, /M1|landing/)
      return true
    },
  )
  // Worker owns M2 (mode branch): switching it to pr would force review/forge/push later.
  await assert.rejects(
    () => script(harness.tools, `await tower.mission.update({ missionId: 'M2', landing: 'pr' }); return 'called'`, workerExec('agent-worker-M2')),
    (error) => {
      assert.equal(error.code, 'not-authorized')
      assert.match(error.message, /only the tower can change a mission landing mode/)
      assert.match(error.message, /landing|M2/)
      return true
    },
  )
  assert.equal(fake.calls.length, callsBefore, 'worker landing refusals happen before provider/capability preflight')
  assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore, 'state bytes are unchanged (no revision bump, no landing flip, no event)')
  assert.equal(fs.readFileSync(tower.paths.activity, 'utf8'), activityBefore, 'activity log is unchanged')
  const state = JSON.parse(stateBefore)
  assert.deepEqual(state.missions.map((mission) => [mission.id, mission.landing]), [['M1', 'pr'], ['M2', 'branch']])
})

test('real tower_script: mission.merge for a PR-mode mission defaults to the existing durable merge job, settles completed via the forge and wakes once', async (t) => {
  let bareRef = null
  const fake = createFakeForge({ headShaFor: (_repo, ref) => { try { return git(bareRef, ['rev-parse', `refs/heads/${ref}`]) } catch { return null } } })
  const harness = install(t, { forge: fake })
  const { repo, bare, tower, owner } = await repoWithPrMission(t, fake)
  bareRef = bare
  const mission = await addReadyMission(tower, repo, bare, 'M1')
  const towerExec = execFor(owner)
  const opened = await script(harness.tools, `const r = await tower.landing.open({ missionId: 'M1' }); return { ok: r.ok, number: r.fields.pr.number }`, towerExec)
  assert.equal(opened.ok, true, opened.output)
  const result = await script(harness.tools, `const r = await tower.mission.merge({ missionId: 'M1' }); return { ok: r.ok, detached: r.detached === true, jobId: r.fields && r.fields.jobId }`, towerExec)
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, /detached: true/, 'mission.merge stays default-async through the existing job layer')
  assert.match(result.output, /jobId: 'job-1'/)
  await driveIdle()
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  const job = state.jobs.find((entry) => entry.id === 'job-1')
  assert.ok(job)
  assert.equal(job.kind, 'merge')
  assert.equal(job.status, 'completed', JSON.stringify(job.error))
  assert.equal(job.result.ok, true)
  const merged = state.missions.find((entry) => entry.id === 'M1')
  assert.equal(merged.status, 'merged')
  assert.equal(merged.mergedCommit, fakeSha(`merged:${mission.tip}:squash`), 'repo config mergeMethod squash is applied inside the job')
  assert.equal(merged.landingOrigin, 'pr-tower')
  assert.equal(job.result.data.mergedCommit, merged.mergedCommit)
  assert.equal(job.result.data.landingOrigin, 'pr-tower')
  assert.equal(fake.callsOf('merge').length, 1)
  assert.ok(state.messages.some((message) => message.from === 'tower-jobs' && /job-1 completed/.test(message.subject)))
  assert.equal(state.events.filter((event) => event.type === 'tower.mission.pr-merged').length, 1)
  // job.get exposes the settled PR landing result through the same facade.
  const jobRead = await script(harness.tools, `const j = await tower.job.get({ jobId: 'job-1' }); return { status: j.status, kind: j.kind, ok: j.result && j.result.ok, origin: j.result && j.result.data && j.result.data.landingOrigin }`, towerExec)
  assert.equal(jobRead.ok, true, jobRead.output)
  assert.match(jobRead.output, /status: 'completed'/)
  assert.match(jobRead.output, /origin: 'pr-tower'/)
})

test('Host composition reads the optional Cordis credentials service with ctx.get("credentials"); absence does not crash registration', async (t) => {
  const token = 'ghp_HostCredentialSeamTest0123456789abcdef'
  const calls = []
  const credentials = {
    async resolve(ref) { calls.push(ref); return { value: token } },
    async describe(ref) { return { configured: true, source: 'fake-host-service', ref } },
  }
  const harness = install(t, { credentials })
  assert.ok(runtimeState.deps.forge && typeof runtimeState.deps.forge.capabilities === 'function')
  const caps = await runtimeState.deps.forge.capabilities()
  assert.deepEqual(caps, { ok: true, provider: 'github', auth: 'rest', mergeMethods: null })
  assert.deepEqual(calls, ['GITHUB_TOKEN'], 'the adapter resolves the credential ref per call through the Host seam')
  assert.ok(!JSON.stringify(runtimeState.deps.forge).includes(token), 'token is not stored on the composed adapter')
  for (const dispose of harness.disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
  // Missing credentials service and ctx.get throwing are tolerated at composition.
  const brokenCtx = makeCtx()
  brokenCtx.ctx.get = (name) => { if (name === 'credentials') throw new Error('service absent on rc.4 proxy'); return name === 'ptcRuntime' ? PTC_STUB : name === 'subagents' ? { list: () => [], listDescendants: async () => [], sendMessage: async () => {} } : undefined }
  runtimeState.deps = null
  registerTowerTools(brokenCtx.ctx, { jobs: { boot: 'boot-broken-creds', pid: process.pid, isAlive: () => true } })
  assert.ok(runtimeState.deps.forge && typeof runtimeState.deps.forge.capabilities === 'function')
  for (const dispose of brokenCtx.disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
})
