// #266 rework: landing is reachable through the real registered public tool
// definitions (tower_plan / tower_mission parameter schemas + handlers) and
// through the production tower_script mission.update/mission.updateMany path.
// The test-only legacy bridge mounts the raw internal command definitions the
// same way pre-3.0 suites do; Host define() wrapper, normalizeToolArgs and the
// real tools/plan.js or tools/mission.js handlers are exercised.
import './helpers/ptc-stub.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools, __testResetToolSurface } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'
import { createDefaultDeps } from '../adapters/default.js'
import { PlanInput, MissionInput } from '../domain/contracts/tool-inputs/index.js'
import { ForgeError } from '../domain/forge/model.js'
import { createFakeForge } from './helpers/fake-forge.mjs'

const PTC_STUB = Object.freeze({ language: 'typescript', programFormat: 'function-body', resolve() {}, run() {} })

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeCtx() {
  const tools = new Map()
  const disposers = []
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => ({ childId: 'unused-child', result: Promise.resolve({ stopReason: 'completed', output: [], diagnostic: null }) }),
    sendMessage: async () => {},
    listDescendants: async () => [],
  }
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }, { id: 'tower-survey-sandbox' }] }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') { disposers.push(dispose); return dispose }
      return () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return PTC_STUB
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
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
      restrict() {},
    },
    systemPrompt: { section() {} },
  }
  return { ctx, tools, disposers }
}

function install(t, fake) {
  __testResetToolSurface()
  __testResetComponentRegistry()
  configureRuntime({ scheduler: { enabled: false } })
  runtimeState.deps = null
  runtimeState.facadeHandlers.clear()
  const harness = makeCtx()
  registerTowerTools(harness.ctx, { forge: fake, jobs: { boot: 'boot-public-tools', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  t.after(() => {
    for (const dispose of harness.disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
  })
  return harness
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-forge-public-tools-'))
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
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
    forge: { provider: 'github', remote: 'origin' },
    landing: { default: 'pr', mergeMethod: 'squash' },
    review: { mode: 'optional' },
    scheduler: { enabled: false },
  }))
  const fake = createFakeForge()
  const harness = install(t, fake)
  const tower = await Tower.open(repo, { ...createDefaultDeps(), forge: fake })
  await tower.init({ towerAgentId: 'agent-public-owner' })
  const exec = { agent: { id: 'agent-public-owner', session: { header: { cwd: repo } } }, signal: new AbortController().signal }
  return { root, repo, fake, tower, tools: harness.tools, exec }
}

test('public tower_plan / tower_mission TypeBox schemas declare landing branch|pr on mission items and both mission forms', () => {
  for (const [name, schema] of [['PlanInput', PlanInput], ['MissionInput', MissionInput]]) {
    assert.ok(schema, name)
  }
  assert.deepEqual(PlanInput.properties.missions.items.properties.landing.enum, ['branch', 'pr'])
  assert.equal(PlanInput.properties.missions.items.additionalProperties, false)
  assert.deepEqual(MissionInput.properties.landing.enum, ['branch', 'pr'])
  assert.deepEqual(MissionInput.properties.missions.items.properties.landing.enum, ['branch', 'pr'])
  assert.equal(MissionInput.additionalProperties, false)
  assert.equal(MissionInput.properties.missions.items.additionalProperties, false)
  assert.match(PlanInput.properties.missions.items.properties.landing.description, /forge-unavailable|landing\.default/)
})

test('real tower_plan tool accepts landing per mission, applies the repo default to omission and forwards explicit choices', async (t) => {
  const { tower, tools, exec } = await fixture(t)
  const planTool = tools.get('tower_plan')
  assert.ok(planTool, 'tower_plan is registered by the test bridge')
  assert.deepEqual(planTool.parameters.properties.missions.items.properties.landing.enum, ['branch', 'pr'])
  const planned = await planTool.execute({
    missions: [
      { title: 'public default pr', scope: ['src/a/**'], tasks: ['a'] },
      { title: 'public explicit branch', scope: ['src/b/**'], tasks: ['b'], landing: 'branch' },
      { title: 'public explicit pr', scope: ['src/c/**'], tasks: ['c'], landing: 'pr' },
    ],
  }, exec)
  assert.deepEqual(planned.missions.map((mission) => [mission.id, mission.landing]), [['M1', 'pr'], ['M2', 'branch'], ['M3', 'pr']])
  const state = readState(tower)
  assert.deepEqual(state.missions.map((mission) => [mission.id, mission.landing]), [['M1', 'pr'], ['M2', 'branch'], ['M3', 'pr']])
})

test('real tower_mission tool forwards single-form landing, bulk items carry it, and bulk preflight still refuses up front', async (t) => {
  const { tower, tools, exec, fake } = await fixture(t)
  const planTool = tools.get('tower_plan')
  await planTool.execute({ missions: [
    { title: 'single edit', scope: ['src/a/**'], landing: 'branch' },
    { title: 'bulk edit', scope: ['src/b/**'], landing: 'pr' },
    { title: 'bulk refusal', scope: ['src/c/**'], landing: 'branch' },
  ] }, exec)
  const missionTool = tools.get('tower_mission')
  assert.deepEqual(missionTool.parameters.properties.landing.enum, ['branch', 'pr'])
  assert.deepEqual(missionTool.parameters.properties.missions.items.properties.landing.enum, ['branch', 'pr'])
  // Single form: tools/mission.js must forward args.landing to tower.mission (was dropped before rework).
  const single = await missionTool.execute({ id: 'M1', landing: 'pr' }, exec)
  assert.equal(single.mission.landing, 'pr')
  assert.ok(single.changed.includes('landing'), JSON.stringify(single.changed))
  assert.equal(readState(tower).missions.find((mission) => mission.id === 'M1').landing, 'pr')
  // Bulk form: schema + normalizeMissionBatch whitelist + app preflight carry landing through.
  const bulk = await missionTool.execute({ missions: [{ id: 'M2', landing: 'branch' }] }, exec)
  assert.equal(bulk.missions[0].landing, 'branch')
  assert.ok(bulk.results[0].changed.includes('landing'), JSON.stringify(bulk.results[0]))
  assert.equal(readState(tower).missions.find((mission) => mission.id === 'M2').landing, 'branch')
  const bulkPr = await missionTool.execute({ missions: [{ id: 'M2', landing: 'pr' }] }, exec)
  assert.equal(bulkPr.missions[0].landing, 'pr')
  assert.equal(readState(tower).missions.find((mission) => mission.id === 'M2').landing, 'pr')
  // A bulk switch to pr is refused before any write when the credential/provider probe fails.
  const revisionBefore = readState(tower).revision
  fake.hooks.capabilitiesError = new ForgeError('unauthenticated', 'no GitHub credential resolved for public bulk preflight')
  await assert.rejects(() => missionTool.execute({ missions: [{ id: 'M3', landing: 'pr' }] }, exec), (error) => {
    assert.equal(error.code, 'forge-unavailable')
    assert.match(error.message, /unauthenticated|credential/i)
    return true
  })
  const afterRefusal = readState(tower)
  assert.equal(afterRefusal.revision, revisionBefore, 'refused bulk landing edit writes nothing')
  assert.equal(afterRefusal.missions.find((mission) => mission.id === 'M3').landing, 'branch')
  fake.hooks.capabilitiesError = null
  // In-progress lock is still enforced through the public tool.
  await tower.mission({ id: 'M2', status: 'active' })
  await assert.rejects(() => missionTool.execute({ id: 'M2', landing: 'branch' }, exec), (error) => error.code === 'invalid-transition')
})

test('production tower_script mission.update and mission.updateMany reach the forwarded landing field', async (t) => {
  const { tower, tools, exec } = await fixture(t)
  const scriptTool = tools.get('tower_script')
  assert.ok(scriptTool, 'production tower_script is registered')
  // Seed through the public plan tool, then edit through the only model-facing facade.
  await tools.get('tower_plan').execute({ missions: [
    { title: 'facade single', scope: ['src/a/**'], landing: 'branch' },
    { title: 'facade bulk', scope: ['src/b/**'], landing: 'branch' },
  ] }, exec)
  const updated = await scriptTool.execute({ code: `const r = await tower.mission.update({ missionId: 'M1', landing: 'pr' }); return { landing: r.fields.mission.landing, changed: r.fields.changed }` }, exec)
  assert.equal(updated.ok, true, updated.output)
  assert.match(updated.output, /landing: 'pr'/)
  assert.match(updated.output, /changed: \[ 'landing' \]|changed: \['landing'\]/, updated.output)
  assert.equal(readState(tower).missions.find((mission) => mission.id === 'M1').landing, 'pr')
  const many = await scriptTool.execute({ code: `const r = await tower.mission.updateMany({ missions: [{ missionId: 'M2', landing: 'pr' }] }); return { landing: r.fields.missions[0].landing, changed: r.fields.results[0].changed }` }, exec)
  assert.equal(many.ok, true, many.output)
  assert.match(many.output, /landing: 'pr'/)
  assert.match(many.output, /changed: \[ 'landing' \]|changed: \['landing'\]/, many.output)
  assert.equal(readState(tower).missions.find((mission) => mission.id === 'M2').landing, 'pr')
})
