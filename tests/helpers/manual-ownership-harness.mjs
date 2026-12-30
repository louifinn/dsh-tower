// Real temporary Git repository + real tools/facade + fake Host services for
// manual execution ownership tests (#446). No DSH runtime or model calls.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, __testResetToolSurface } from './legacy-registry.mjs'
import { __testResetComponentRegistry } from '../../host/capability-registry.js'
import { configureRuntime } from '../../host/config.js'
import { openTower as openHostTower, runtimeState } from '../../host/tool-runtime.js'
import { withRepoRootCwd } from './tool-cwd.mjs'

export function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

export function seedRepo(prefix = 'dsh-tower-manual-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.mkdirSync(path.join(repo, 'src'))
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'export const b = 2\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed sources'])
  return { root, repo }
}

/** Controllable fake subagent catalog/activation/send service. */
export function fakeHost(options = {}) {
  const state = {
    activations: [],
    sendCalls: [],
    interrupts: [],
    activity: new Map(),
    hold: options.hold === true,
    onSendMessage: options.onSendMessage ?? null,
    defaultActivity: options.defaultActivity ?? 'inactive',
    seq: 0,
  }
  const childFor = (activation) => activation?.label ?? activation?.name ?? `child-${state.seq}`
  const service = {
    state,
    get activations() { return state.activations },
    get sendCalls() { return state.sendCalls },
    get interrupts() { return state.interrupts },
    setHold(value) { state.hold = value === true },
    setActivity(id, activity) { state.activity.set(String(id), activity) },
    setCatalog(rows) {
      for (const key of state.activity.keys()) state.activity.delete(key)
      for (const row of rows) state.activity.set(String(row.id), row.activity)
    },
    list: () => ['spawn'],
    async startActivation(input) {
      state.seq += 1
      state.activations.push(input)
      const childId = `child-${state.seq}`
      state.activity.set(childId, state.hold ? 'running' : 'inactive')
      const result = state.hold
        ? new Promise(() => {})
        : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null })
      return { childId, result }
    },
    async sendMessage(parent, target, content, sendOptions) {
      const call = { parent, target, content, options: sendOptions }
      state.sendCalls.push(call)
      if (typeof state.onSendMessage === 'function') await state.onSendMessage(call)
      return `msg-send-${state.sendCalls.length}`
    },
    async listDescendants() {
      return [...state.activity.entries()].map(([id, activity]) => ({ id, activity }))
    },
    async interrupt(id) { state.interrupts.push(id) },
  }
  return service
}

/**
 * Mount the real plugin tools in a lightweight fake Cordis context.
 * `tower_script` runs the real VM/dispatcher against this repository.
 */
export async function makeHarness(config = {}, { detachScheduler = false } = {}) {
  const profile = { mode: { heartbeatMs: 3_600_000 }, ...config }
  configureRuntime(profile)
  __testResetToolSurface()
  __testResetComponentRegistry()
  const { root, repo } = seedRepo()
  const subagents = fakeHost()
  const services = {
    subagents,
    agentPresets: { list: async () => ['tower-worker', 'tower-reviewer'].map((id) => ({ id })) },
    goals: undefined,
    userQuestions: undefined,
  }
  const tools = new Map()
  const effects = []
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return () => {} },
    get(name) { return services[name] },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    logger: { warn() {} },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() { return () => {} },
    },
    systemPrompt: { section() {} },
    commands: { register() {} },
  }
  const dispose = apply(ctx, profile)
  if (typeof dispose === 'function') effects.push(dispose)
  withRepoRootCwd(tools)
  const exec = { agent: { id: 'owner-1', session: { header: { cwd: repo } } }, signal: new AbortController().signal }
  const tower = await openHostTower(repo)
  if (detachScheduler) {
    // Explicit-tick harnesses must detach the plugin-created runtime before
    // init's state commit can arm its immediate fallback timer. Disposing it
    // later, after makeHarness returned, can leave an already-started drain
    // racing the test's own tick or manual spawn under scheduler pressure.
    if (runtimeState.schedulerRuntime && typeof runtimeState.schedulerRuntime.dispose === 'function') {
      try { runtimeState.schedulerRuntime.dispose() } catch { /* best effort */ }
    }
    runtimeState.schedulerRuntime = null
    tower.schedulerRuntime = null
    tower.planReviewRunner = null
  }
  const initialized = await script(tools, 'return await tower.repo.init({})', exec)
  if (initialized.ok !== true) throw new Error(`repo.init failed: ${initialized.output}`)
  return { root, repo, config, tools, ctx, services, subagents, effects, exec, tower }
}

export function disposeHarness(harness) {
  for (const dispose of [...harness.effects].reverse()) {
    try { dispose() } catch { /* best effort */ }
  }
  configureRuntime({})
  __testResetToolSurface()
  __testResetComponentRegistry()
}

export async function script(tools, code, exec, extra = {}) {
  return tools.get('tower_script').execute({ code, ...extra }, exec)
}

/**
 * Execute one tower.* expression through the real tower_script and return its
 * JSON value. Serialize only once: inspect(JSON.stringify(result)) plus a
 * returned object doubles the payload, and Windows worktree paths escape
 * their backslashes on both copies, pushing a normal completion receipt over
 * the real 12,000-character script output limit (#455 Windows CI).
 */
export async function callFacade(tools, expression, exec) {
  const result = await script(tools, `const result = await ${expression}; return JSON.stringify(result)`, exec)
  if (result.ok !== true) {
    const error = new Error(`script failed: ${result.output}`)
    error.result = result
    throw error
  }
  return JSON.parse(result.output.trim().split('\n')[0])
}

/** Facade call expected to fail at the protocol/ACL boundary (whole-script rejection). */
export async function facadeRejects(tools, expression, exec) {
  try {
    const result = await script(tools, `return await ${expression}`, exec)
    if (result.ok === true) throw new Error(`expected facade rejection, got success: ${result.output}`)
    return { ok: false, output: String(result.output ?? '') }
  } catch (error) {
    return { ok: false, output: String(error?.message ?? error), error, code: error?.code }
  }
}

export async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 15, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

export function workerRow(state, missionId = 'M1') {
  const rows = (state.roster ?? []).filter((row) => row.missionId === missionId && row.role === 'worker')
  return rows[rows.length - 1]
}

export async function waitForWorkerSettled(tower, missionId = 'M1') {
  return waitFor(async () => {
    const state = await tower.load({ persist: false })
    const row = workerRow(state, missionId)
    return row && !['active', 'reserved'].includes(row.state) ? { state, row } : null
  }, { label: `worker ${missionId} settled` })
}

export function stateRevision(state) {
  return state?.revision ?? 0
}
