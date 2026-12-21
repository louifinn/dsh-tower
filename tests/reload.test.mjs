import './helpers/ptc-stub.mjs'
// HMR wiring tests: /tower reload and tower_reload must drive the DSH HMR
// service through runExclusive + reconcileProfile, and must degrade cleanly
// when the profile has no HMR service.
// Run with: node --test "tests/*.test.mjs"
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { removeTemp } from './helpers/cleanup.mjs'

// index.js reads the mode store at import time; isolate it before importing.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reload-'))
process.env.DSH_HOME = home

const { apply } = await import('./helpers/legacy-registry.mjs')
const hmrComponent = await import('../host/capability-hmr.js')
const { __testResetComponentRegistry } = await import('../host/capability-registry.js')

test.beforeEach(() => __testResetComponentRegistry())

function makeCtx(hmr) {
  const tools = new Map()
  const commands = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'hmr') return hmr
      return ctx[name]
    },
    provide(name, value) {
      ctx[name] = value
      return () => {
        delete ctx[name]
      }
    },
    emit() {},
    logger: { warn() {} },
    inject(_deps, callback) {
      callback(ctx)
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
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
  }
  return { ctx, tools, commands }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reload-repo-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

test('HMR wiring: tower_reload and /tower reload reconcile the profile', async () => {
  const calls = []
  const hmr = {
    async runExclusive(operation) {
      calls.push('runExclusive')
      return operation()
    },
    async reconcileProfile(ids) {
      calls.push({ ids })
      return { warnings: [], pending: [] }
    },
  }
  const { ctx, tools, commands } = makeCtx(hmr)
  apply(ctx, {})
  hmrComponent.apply(ctx)
  withRepoRootCwd(tools)
  try {
    assert.ok(tools.has('tower_reload'), 'tower_reload is registered when HMR is available')
    const result = await tools.get('tower_reload').execute({}, { agent: { id: 'agent-hmr' } })
    assert.equal(result.ok, true)
    assert.equal(result.scheduled, true)
    assert.ok(result.delayMs <= 1000)
    await new Promise((resolve) => setTimeout(resolve, Math.max(20, result.delayMs) + 80))
    assert.ok(calls.includes('runExclusive'), 'reload runs inside hmr.runExclusive')
    const call = calls.find((entry) => entry && Array.isArray(entry.ids))
    assert.ok(call, 'reconcileProfile was called with requiredIds')
    assert.ok(call.ids.includes('tower'), 'the tower entry is a required id')

    const reply = await commands.get('tower').handler({
      agent: { id: 'agent-hmr' },
      rawInput: 'reload',
      attachments: [],
    })
    assert.equal(reply.kind, 'success')
    assert.match(reply.text, /reload scheduled/i)
    await new Promise((resolve) => setTimeout(resolve, 120))
  } finally {
    removeTemp(home)
  }
})

test('HMR wiring: tower_reload is repository-optional; a supplied repoRoot is refused with the 3.0.0 migration message', async () => {
  const calls = []
  const hmr = {
    async runExclusive(operation) {
      calls.push('runExclusive')
      return operation()
    },
    async reconcileProfile(ids) {
      calls.push({ ids })
      return { warnings: [], pending: [] }
    },
  }
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx(hmr)
  apply(ctx, {})
  hmrComponent.apply(ctx)
  // Raw tools: this test drives the real contract, not the legacy fixture wrapper.
  const execAt = (id, cwd) => ({ agent: { id, ...(cwd ? { session: { header: { cwd } } } : {}) } })
  try {
    await tools.get('tower_init').execute({}, execAt('agent-owner', repo))

    // F39/#274/#277: tower_reload is the one repository-optional tool. With no
    // repository argument it is a profile operation and must not open a
    // repository at all, or this call would fail with repo-invalid.
    const profile = await tools.get('tower_reload').execute({}, execAt('agent-stranger'))
    assert.equal(profile.ok, true)
    assert.equal(profile.scheduled, true)

    // #277: repoRoot was removed from every tool, tower_reload included. Even
    // the owner at the repository root is refused with the migration message;
    // the non-owner is refused the same way before any authorization decision.
    for (const exec of [execAt('agent-stranger', repo), execAt('agent-owner', repo)]) {
      await assert.rejects(
        () => tools.get('tower_reload').execute({ repoRoot: repo }, exec),
        (error) => {
          assert.equal(error.code, 'invalid-argument')
          assert.match(error.message, /tower_reload does not declare the top-level input key "repoRoot"/)
          assert.match(error.message, /dsh-tower 3\.0\.0 removed the explicit repoRoot parameter \(#277\)/)
          return true
        },
      )
    }

    // Positive control: the repository owner still reaches the handler through
    // the same repository-optional path without any repository argument.
    const owned = await tools.get('tower_reload').execute({}, execAt('agent-owner', repo))
    assert.equal(owned.ok, true)
    assert.equal(owned.scheduled, true)

    await new Promise((resolve) => setTimeout(resolve, Math.max(20, profile.delayMs) + 80))
    assert.ok(calls.includes('runExclusive'), 'the scheduled profile reload still ran')
  } finally {
    removeTemp(root)
  }
})

test('HMR wiring: without HMR the tool reports reload-unavailable and /tower reload explains why', async () => {
  const { ctx, tools, commands } = makeCtx(undefined)
  apply(ctx, {})
  withRepoRootCwd(tools)
  hmrComponent.apply(ctx)
  assert.ok(tools.has('tower_reload'), 'tower_reload is still registered so the failure is actionable')
  await assert.rejects(
    () => tools.get('tower_reload').execute({}, { agent: { id: 'agent-no-hmr' } }),
    /\[tower:reload-unavailable\]/,
  )
  const reply = await commands.get('tower').handler({
    agent: { id: 'agent-no-hmr' },
    rawInput: 'reload',
    attachments: [],
  })
  assert.equal(reply.kind, 'error')
  assert.match(reply.text, /HMR|restart/i)
})

test('HMR wiring: the tower-hmr row off removes the tool and explains the component', async () => {
  const { ctx, tools, commands } = makeCtx(undefined)
  apply(ctx, {})
  withRepoRootCwd(tools)
  // The row is off by default: the capability entry point never ran.
  assert.equal(tools.has('tower_reload'), false)
  const reply = await commands.get('tower').handler({
    agent: { id: 'agent-reload-off' },
    rawInput: 'reload',
    attachments: [],
  })
  assert.equal(reply.kind, 'error')
  assert.match(reply.text, /disabled by component tower-hmr/)
})

test('HMR wiring: /tower reload does not disturb on/off parsing', async () => {
  const hmr = {
    async runExclusive(operation) {
      return operation()
    },
    async reconcileProfile() {
      return { warnings: [], pending: [] }
    },
  }
  const parseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reload-cwd-'))
  try {
    const { ctx, commands } = makeCtx(hmr)
    apply(ctx, {})
    const parseAgent = { id: 'agent-parse', session: { header: { cwd: parseDir } } }
    const on = await commands.get('tower').handler({ agent: parseAgent, rawInput: 'on', attachments: [] })
    assert.match(on.text, /Tower mode ON/)
    const off = await commands.get('tower').handler({ agent: parseAgent, rawInput: 'off', attachments: [] })
    assert.match(off.text, /Tower mode OFF/)
  } finally {
    removeTemp(parseDir)
  }
})
