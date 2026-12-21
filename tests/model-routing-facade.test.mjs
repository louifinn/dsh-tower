// M324 (#359, ADR 0027) facade, runtime-context, provenance and doctor integration tests.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-m324-home-'))
process.env.DSH_HOME = home
after(() => removeTemp(home))

const { registerTowerTools, __testResetToolSurface } = await import('../host/tool-registry.js')
const { __testResetComponentRegistry } = await import('../host/capability-registry.js')
const { Tower } = await import('../host/tower.js')
const { configureRuntime, runtimeConfig, repoConfigPath } = await import('../host/config.js')
const { FACADE_ACL, FACADE_METHOD_NAMES, checkFacadeAccess, methodsForRole } = await import('../domain/facade/acl.js')
const { validateFacadeInput } = await import('../domain/facade/input.js')
const { resolveTowerConfig } = await import('../domain/config/schema.js')
const { readHostModelSelection, inspectHostModelCatalog } = await import('../host/model-routing.js')
const { modelRoutingCheck } = await import('../host/doctor-model-routing.js')
const { RULE_TEXT_MAX_CHARS } = await import('../domain/routing/model-pool.js')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-m324-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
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

function makeEnv(services = {}) {
  const tools = new Map()
  const contexts = []
  const sections = []
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return services.ptcRuntime === undefined ? { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} } : services.ptcRuntime
      return services[name]
    },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    logger: { warn() {} },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() { return () => {} },
    },
    systemPrompt: {
      section(definition) { sections.push(definition); return () => {} },
      context(definition) { contexts.push(definition); return () => {} },
    },
  }
  return { ctx, tools, contexts, sections, disposers, services }
}

function disposeEnv(env) {
  for (const dispose of env.disposers.reverse()) {
    try { dispose() } catch { /* best effort */ }
  }
}

function execFor(agent, signal = new AbortController().signal) {
  return { agent, signal }
}

function ownerFor(repo) {
  return { id: 'tower-agent', cwd: repo, session: { header: { cwd: repo } } }
}

// Run a tower_script body that returns a JSON-serializable value and parse the
// VM's serialized result back into a plain object for direct assertions.
async function script(tools, code, exec, extra = {}) {
  const wrapped = `const __towerTestValue = await (async () => {\n${code}\n})();\nreturn JSON.stringify(__towerTestValue === undefined ? null : __towerTestValue)`
  const result = await tools.get('tower_script').execute({ code: wrapped, ...extra }, exec)
  if (result.ok !== true) throw new Error(`tower_script failed: ${result.output ?? JSON.stringify(result.error)}`)
  const text = String(result.output ?? '').trim()
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`tower_script did not return JSON: ${text.slice(0, 500)}`)
  }
}

function fakeAgentPresets(ids = ['tower-worker', 'tower-reviewer', 'tower-survey', 'tower-survey-sandbox']) {
  return { list: async () => ids.map((id) => ({ id })) }
}

function routedSubagents() {
  const activations = []
  const messages = []
  const queue = []
  let nextChild = 1
  return {
    activations,
    messages,
    push(...actions) { queue.push(...actions) },
    getProvider(name) { return name === 'spawn' ? {} : undefined },
    async startActivation(input) {
      activations.push(input)
      const action = queue.shift()
      if (action instanceof Error) throw action
      if (typeof action === 'function') return action(input, activations.length)
      return {
        childId: `child-${nextChild++}`,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    async sendMessage(parent, target, content, options) {
      messages.push({ parent, target, content, options })
      return `msg-${messages.length}`
    },
    async interrupt() {},
    // An authoritative catalog answering at least one row (the same fixture shape
    // the existing spawn-context suite uses) so a settled roster row is provably gone.
    async listDescendants() { return [{ id: 'catalog-idle', activity: 'inactive' }] },
  }
}

async function initPlan(repo, titles) {
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  const planned = await tower.plan({ missions: titles.map((title) => ({ title, scope: ['src/**'] })) })
  return { tower, planned }
}

async function waitForRowSettled(tower, name, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = await tower.load({ persist: false })
    const row = (state.roster ?? []).find((entry) => entry.name === name)
    if (row && row.state !== 'active' && row.state !== 'reserved') return row
    if (Date.now() > deadline) throw new Error(`roster row ${name} never settled (saw ${row?.state})`)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}

// ---------------------------------------------------------------------------
// ACL, strict input, context injection and live rule reads
// ---------------------------------------------------------------------------

test('facade ACL/input: spawnModel exists only on agent.spawn and agent.takeover, strict camelCase; rule.set remains a tower-only sync human gate', () => {
  assert.equal(Object.hasOwn(FACADE_ACL['agent.spawn'].fields, 'spawnModel'), true)
  assert.equal(Object.hasOwn(FACADE_ACL['agent.takeover'].fields, 'spawnModel'), true)
  for (const method of FACADE_METHOD_NAMES) {
    if (method === 'agent.spawn' || method === 'agent.takeover') continue
    assert.equal(Object.hasOwn(FACADE_ACL[method].fields, 'spawnModel'), false, `${method} must not take spawnModel`)
    assert.equal(Object.hasOwn(FACADE_ACL[method].fields, 'model'), false, `${method} must not take model`)
  }
  for (const method of FACADE_METHOD_NAMES) {
    assert.equal(Object.hasOwn(FACADE_ACL[method].fields, 'spawn_model'), false, method)
  }
  // Strict camelCase validation: alias/inherit accepted, wrong type/strictness refused.
  assert.deepEqual(validateFacadeInput('agent.spawn', { missionId: 'M1', spawnModel: 'cheap' }), { missionId: 'M1', spawnModel: 'cheap' })
  assert.deepEqual(validateFacadeInput('agent.takeover', { missionId: 'M1', spawnModel: 'inherit' }), { missionId: 'M1', spawnModel: 'inherit' })
  for (const [method, args] of [
    ['agent.spawn', { missionId: 'M1', spawnModel: 7 }],
    ['agent.spawn', { missionId: 'M1', spawnModel: ['cheap'] }],
    ['agent.spawn', { missionId: 'M1', spawn_model: 'cheap' }],
    ['agent.spawn', { missionId: 'M1', model: 'cheap' }],
    ['agent.takeover', { missionId: 'M1', spawnModel: {} }],
    ['mission.plan', { missions: [{ title: 'x' }], spawnModel: 'cheap' }],
    ['mission.plan', { missions: [{ title: 'x', spawnModel: 'cheap' }] }],
    ['rule.set', { text: 'x', enabled: true }],
    ['rule.set', { text: 'x', agentCanEditRule: true }],
    ['rule.set', { text: 'x', path: ['spawn', 'rule', 'enabled'] }],
  ]) {
    assert.throws(() => validateFacadeInput(method, args), (error) => error.code === 'invalid-argument', `${method} ${JSON.stringify(args)}`)
  }
  // Tower-only ACL for spawn/takeover/rule.set remains untouched.
  for (const method of ['agent.spawn', 'agent.takeover', 'rule.set']) {
    assert.deepEqual([...FACADE_ACL[method].roles], ['tower'])
    assert.equal(checkFacadeAccess(method, 'worker').code, 'not-authorized')
    assert.equal(checkFacadeAccess(method, 'reviewer').code, 'not-authorized')
    assert.equal(checkFacadeAccess(method, 'tower').ok, true)
  }
  assert.equal(methodsForRole('worker').includes('rule.set'), false)
  assert.equal(FACADE_ACL['rule.set'].asyncDefault, false, 'rule.set is a synchronous human gate, never a detached job')
  assert.equal(FACADE_ACL['rule.set'].humanGate, true)
})

test('runtime context: live pool/rule injected outside stable tower_script schema; no interpolation; volatile rule update visible next request', async () => {
  const env = makeEnv({})
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    const cell = { value: 'first live rule {{not_interpolated}} ${literal}' }
    const liveRule = { [Symbol.for('cosmokit.volatile.write')]: true, get() { return cell.value } }
    configureRuntime({
      spawn: {
        models: { cheap: { provider: 'p', model: 'small', description: 'Cheap routine work', reasoningEffort: 'low' }, strong: { provider: 'p', model: 'large' } },
        defaults: { worker: 'cheap' },
        rule: { enabled: true, text: liveRule },
      },
    })
    registerTowerTools(env.ctx)
    assert.equal(env.contexts.length, 1)
    const context = env.contexts[0]
    assert.equal(context.name, 'tower:model-routing')
    assert.equal(context.interpolate, false)
    assert.equal(context.required, true)
    assert.equal(Number.isFinite(context.order), true)
    assert.equal(typeof context.text, 'function')
    const tool = env.tools.get('tower_script')
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['code', 'timeoutMs'])
    const beforeSchema = JSON.stringify(tool.parameters)
    const beforeDescription = tool.description
    const first = context.text({})
    assert.match(first, /- cheap: Cheap routine work \(reasoning effort: low\)/)
    assert.match(first, /- strong\s*$/m)
    // F324-5: followMain defaults false, so neither heading nor pool mentions inherit at all.
    assert.doesNotMatch(first, /inherit/i, 'followMain defaults false: inherit is not advertised anywhere in runtime context')
    assert.match(first, /Pass a configured alias from the pool as spawnModel/)
    assert.ok(first.includes('first live rule {{not_interpolated}} ${literal}'), 'rule text is literal, no variable/template interpolation')
    // Volatile settings write updates the live reference in place: the next request reads the new text with no remount/schema change.
    cell.value = 'second live rule after settings.mutate'
    const next = context.text({})
    assert.ok(next.includes('second live rule after settings.mutate'))
    assert.equal(next.includes('first live rule'), false)
    // Profile config change updates pool/rule content on next read; tool schema and description stay byte-stable.
    configureRuntime({
      spawn: {
        models: { reviewerOnly: { provider: 'p2', model: 'm2', description: 'Reviewer choice', reasoningEffort: 'high' } },
        defaults: { reviewer: 'reviewerOnly' },
        followMain: true,
        rule: { enabled: false, text: 'DISABLED RULE MUST NOT APPEAR' },
      },
    })
    const afterChange = context.text({})
    assert.match(afterChange, /Pass a configured alias or "inherit" as spawnModel/)
    assert.match(afterChange, /- inherit: follow the tower's current model/)
    assert.match(afterChange, /- reviewerOnly: Reviewer choice \(reasoning effort: high\)/)
    assert.doesNotMatch(afterChange, /Cheap routine work|cheap/)
    assert.doesNotMatch(afterChange, /DISABLED RULE MUST NOT APPEAR/)
    assert.equal(JSON.stringify(env.tools.get('tower_script').parameters), beforeSchema)
    assert.equal(env.tools.get('tower_script').description, beforeDescription)
    assert.deepEqual(Object.keys(env.tools.get('tower_script').parameters.properties).sort(), ['code', 'timeoutMs'])
  } finally {
    disposeEnv(env)
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
  }
})

// ---------------------------------------------------------------------------
// Rule.set approvals, refusal zero-write, audit and live context
// ---------------------------------------------------------------------------

test('rule.set through tower_script: human approval required/default, missing/policy-blocked/unavailable refuses with zero writes, approved edit audits and is immediately live in context', async () => {
  const { root, repo } = seedRepo('dsh-tower-m324-rule-')
  const env = makeEnv({})
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    const cell = { value: 'old literal rule {{x}}' }
    const liveRule = { [Symbol.for('cosmokit.volatile.write')]: true, get() { return cell.value } }
    configureRuntime({ spawn: { agentCanEditRule: true, rule: { enabled: true, text: liveRule, requireApproval: true } } })
    registerTowerTools(env.ctx)
    const owner = ownerFor(repo)
    const exec = execFor(owner)
    const initialized = await script(env.tools, `return await tower.repo.init({})`, exec)
    assert.equal(initialized.ok, true)
    const mutations = []
    let questionMode = 'missing'
    const asked = []
    const baseGet = env.ctx.get
    env.ctx.get = (name) => {
      if (name === 'settings') {
        return {
          async describe() { return [{ ns: 'tower-host', revision: 12 }] },
          async mutate(ns, ops, rev) {
            mutations.push({ ns, ops, rev })
            // Simulate Host volatile live update for the next request.
            if (ops.length === 1 && ops[0].op === 'set' && ops[0].path.join('.') === 'spawn.rule.text') cell.value = ops[0].value
          },
        }
      }
      if (name === 'userQuestions') {
        if (questionMode === 'missing') return undefined
        return {
          async ask(input) {
            asked.push(input)
            if (questionMode === 'policy-blocked') {
              const error = new Error('approval policy blocks this delegated context')
              error.code = 'APPROVAL_POLICY_BLOCKED'
              throw error
            }
            if (questionMode === 'declined') return { answers: [{ id: input.questions[0].id, selected: ['Keep current rule'] }] }
            if (questionMode === 'custom') return { answers: [{ id: input.questions[0].id, selected: ['Update rule'], custom: 'also enable it' }] }
            return { answers: [{ id: input.questions[0].id, selected: ['Update rule'] }] }
          },
        }
      }
      return baseGet(name)
    }
    const auditRows = async () => {
      const log = fs.existsSync((await Tower.open(repo)).paths.activity) ? fs.readFileSync((await Tower.open(repo)).paths.activity, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)) : []
      return log.filter((entry) => entry.type === 'rule')
    }
    const context = env.contexts.find((entry) => entry.name === 'tower:model-routing')
    assert.ok(context && context.text({}).includes('old literal rule {{x}}'))
    // Missing approval channel -> operational ok:false refusal approval-unavailable, no settings write and no audit row.
    let result = await script(env.tools, `const r = await tower.rule.set({ text: 'new approved rule {{y}}' }); return { ok: r.ok, code: r.fields?.code, fields: r.fields }`, exec)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'approval-unavailable')
    assert.equal(mutations.length, 0)
    assert.equal(asked.length, 0)
    assert.equal((await auditRows()).length, 0)
    assert.ok(context.text({}).includes('old literal rule {{x}}'))
    // Policy-blocked approval -> approval-unavailable, still no write/audit.
    questionMode = 'policy-blocked'
    result = await script(env.tools, `const r = await tower.rule.set({ text: 'new approved rule {{y}}' }); return { ok: r.ok, code: r.fields?.code }`, exec)
    assert.equal(result.ok, false)
    assert.equal(result.code, 'approval-unavailable')
    assert.equal(mutations.length, 0)
    assert.equal((await auditRows()).length, 0)
    // Declined/custom answer -> approval-declined, no writes.
    for (const mode of ['declined', 'custom']) {
      questionMode = mode
      result = await script(env.tools, `const r = await tower.rule.set({ text: 'new approved rule {{y}}' }); return { ok: r.ok, code: r.fields?.code }`, exec)
      assert.equal(result.ok, false)
      assert.equal(result.code, 'approval-declined', mode)
      assert.equal(mutations.length, 0)
    }
    assert.equal((await auditRows()).length, 0)
    // Text over the shared bound is refused before approval/persistence.
    questionMode = 'approve'
    // The strict frozen facade input schema refuses >12000 characters before the handler/approval; mutation and audit stay untouched.
    await assert.rejects(
      () => script(env.tools, `const r = await tower.rule.set({ text: 'x'.repeat(${RULE_TEXT_MAX_CHARS + 1}) }); return { ok: r.ok, code: r.fields?.code }`, exec),
      (error) => error.code === 'invalid-argument' && /at most 12000 characters/.test(error.message),
    )
    assert.equal(mutations.length, 0)
    assert.equal((await auditRows()).length, 0)
    assert.equal(asked.length, 3, 'oversized text was refused before any human approval was requested')
    // Approved: settings.mutate only spawn.rule.text at expected revision, one human answer, structured audit row, live context next request.
    questionMode = 'approve'
    result = await script(env.tools, `const r = await tower.rule.set({ text: 'new approved rule {{y}}' }); return { ok: r.ok, fields: r.fields }`, exec)
    assert.equal(result.ok, true)
    assert.deepEqual(mutations, [{ ns: 'tower-host', ops: [{ op: 'set', path: ['spawn', 'rule', 'text'], value: 'new approved rule {{y}}' }], rev: 12 }])
    assert.equal(asked.length, 4, 'policy-blocked, declined, custom and approved attempts each reached the question channel')
    assert.equal(asked[3].questions[0].options.length, 2)
    const rows = await auditRows()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].audit.actor, 'tower')
    assert.match(rows[0].audit.source, /rule\.set/)
    assert.equal(rows[0].audit.approval, 'approved')
    assert.equal(rows[0].audit.approvalRequired, true)
    assert.equal(rows[0].audit.previousHash.length, 64)
    assert.equal(rows[0].audit.textHash.length, 64)
    assert.equal(rows[0].audit.previousChars, 'old literal rule {{x}}'.length)
    assert.equal(rows[0].audit.chars, 'new approved rule {{y}}'.length)
    assert.equal(typeof rows[0].audit.at, 'number')
    const state = await Tower.open(repo).then((tower) => tower.load({ persist: false }))
    assert.equal((state.events ?? []).filter((event) => event.type === 'human.answer' && event.questionId === 'tower-rule-set').length, 1)
    const nextContext = context.text({})
    assert.ok(nextContext.includes('new approved rule {{y}}'), 'volatile rule update is read live on next request')
    assert.equal(nextContext.includes('old literal rule'), false)
    // Worker/reviewer cannot call rule.set at all: the role ACL rejects the whole script before the handler.
    await assert.rejects(
      () => script(env.tools, `return await tower.rule.set({ text: 'worker edit' })`, execFor({ id: 'worker-x', cwd: repo, session: { header: { cwd: repo, agentPreset: 'tower-worker' } } })),
      (error) => error.code === 'not-authorized' && /role worker/.test(error.message),
    )
    assert.equal(mutations.length, 1)
    // Config gate: agentCanEditRule false refuses the tower role before any approval/settings access.
    configureRuntime({ spawn: { agentCanEditRule: false, rule: { enabled: true, text: 'new approved rule {{y}}', requireApproval: false } } })
    await assert.rejects(
      () => script(env.tools, `return await tower.rule.set({ text: 'should not persist' })`, exec),
      (error) => error.code === 'not-authorized' && /agentCanEditRule is not enabled/.test(error.message),
    )
    assert.equal(mutations.length, 1)
  } finally {
    disposeEnv(env)
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// Config load policy and repository layer through real Tower.open
// ---------------------------------------------------------------------------

test('config load/dynamic policy and repository override: profile pool must fit Host allowed routes; repo may only select defaults and saves nothing else', async () => {
  const { root, repo } = seedRepo('dsh-tower-m324-config-')
  let allowed = [{ provider: 'p', model: 'small' }, { provider: 'p', model: 'large' }]
  let policyFault = null
  const policyService = {
    allowedRoutes: () => {
      if (policyFault !== null) {
        const error = new Error(policyFault)
        error.name = 'SubagentError'
        error.code = 'INVALID_MODEL_SELECTION_SETTINGS'
        throw error
      }
      return allowed === null ? undefined : allowed.map((route) => ({ ...route }))
    },
  }
  const subagents = routedSubagents()
  const env = makeEnv({ subagentModelSelection: policyService, subagents, agentPresets: fakeAgentPresets() })
  const writeRepo = (value) => {
    const file = repoConfigPath(path.join(repo, '.git'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(value, null, 2))
  }
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(env.ctx)
    configureRuntime({ spawn: {
      models: { cheap: { provider: 'p', model: 'small' }, strong: { provider: 'p', model: 'large' } },
      defaults: { worker: 'cheap' },
      followMain: false,
      rule: { enabled: true, text: 'profile rule', requireApproval: true },
      agentCanEditRule: false,
    } }, { hostPolicy: () => readHostModelSelection(env.ctx) })
    // Allowed set excludes a defined alias -> load-time failure naming alias, route and remedy.
    allowed = [{ provider: 'p', model: 'small' }]
    assert.throws(
      () => configureRuntime({ spawn: { models: { cheap: { provider: 'p', model: 'small' }, strong: { provider: 'p', model: 'large' } } } }, { hostPolicy: () => readHostModelSelection(env.ctx) }),
      (error) => error.code === 'model-route-not-allowed' && /spawn\.models\.strong/.test(error.message) && /p\/large/.test(error.message) && /p\/small/.test(error.message) && /spawn\.models\.strong/.test(error.nextAction ?? ''),
    )
    // Disabled setting imposes no restriction on the same config.
    allowed = null
    assert.doesNotThrow(() => configureRuntime({ spawn: { models: { strong: { provider: 'p', model: 'large' } } } }, { hostPolicy: () => readHostModelSelection(env.ctx) }))
    // Reconfigure full profile with all routes allowed for repository-layer cases.
    allowed = [{ provider: 'p', model: 'small' }, { provider: 'p', model: 'large' }]
    configureRuntime({ spawn: {
      models: { cheap: { provider: 'p', model: 'small' }, strong: { provider: 'p', model: 'large' } },
      defaults: { worker: 'cheap' }, followMain: false,
      rule: { enabled: true, text: 'profile rule', requireApproval: true }, agentCanEditRule: false,
    } }, { hostPolicy: () => readHostModelSelection(env.ctx) })
    // Repo selects an alias: only defaults changes; profile models/rule/followMain survive.
    writeRepo({ spawn: { defaults: { worker: 'strong', reviewer: 'inherit' } } })
    let tower = await Tower.open(repo)
    assert.deepEqual(tower.config.spawn.defaults, { worker: 'strong', reviewer: 'inherit' })
    assert.deepEqual(Object.keys(tower.config.spawn.models), ['cheap', 'strong'])
    assert.equal(tower.config.spawn.rule.text, 'profile rule')
    assert.equal(tower.config.spawn.followMain, false)
    assert.equal(tower.config.spawn.agentCanEditRule, false)
    // Repo cannot define models, rules, permissions or followMain, even with plausible payloads.
    for (const [spawn, pattern] of [
      [{ models: { evil: { provider: 'evil', model: 'x' } } }, /cannot set spawn\.models.*profile-owned/],
      [{ rule: { enabled: true, text: 'repo injected rule' } }, /cannot set spawn\.rule.*profile-owned/],
      [{ rule: { text: 'repo text only' } }, /cannot set spawn\.rule/],
      [{ agentCanEditRule: true }, /cannot set spawn\.agentCanEditRule.*profile-owned/],
      [{ followMain: true }, /cannot set spawn\.followMain.*profile-owned/],
      [{ defaults: { worker: 'ghost' } }, /model-alias-unknown|not defined under spawn\.models in the Tower profile/],
      [{ defaults: { builder: 'strong' } }, /spawn\.defaults.*builder/],
      [{ workerModel: { provider: 'p', model: 'old' } }, /spawn\.workerModel.*removed.*spawn\.models.*spawn\.defaults\.worker/],
    ]) {
      writeRepo({ spawn })
      await assert.rejects(() => Tower.open(repo), (error) => pattern.test(`${error.code}: ${error.message}`), JSON.stringify(spawn))
    }
    // Repo inherit selection is valid; then narrow live Host policy so strong is excluded: repo selecting strong is rejected at resolution.
    writeRepo({ spawn: { defaults: { worker: 'inherit' } } })
    tower = await Tower.open(repo)
    assert.equal(tower.config.spawn.defaults.worker, 'inherit')
    allowed = [{ provider: 'p', model: 'small' }]
    writeRepo({ spawn: { defaults: { worker: 'strong' } } })
    await assert.rejects(() => Tower.open(repo), (error) => error.code === 'model-route-not-allowed' && /repo config at/.test(error.message) && /spawn\.defaults\.worker/.test(error.message) && /p\/large/.test(error.message))
    // Even an unselected pool alias outside the live set is rejected when the effective config is opened again.
    writeRepo({ spawn: { defaults: { worker: 'cheap' } } })
    await assert.rejects(() => Tower.open(repo), (error) => error.code === 'model-route-not-allowed' && /spawn\.models\.strong/.test(error.message))
    // F324-4: enabled-but-invalid Host selection (rc.4 allowedRoutes() throws INVALID_MODEL_SELECTION_SETTINGS)
    // fails closed at config load, repository open and real facade spawn — never unrestricted.
    allowed = [{ provider: 'p', model: 'small' }, { provider: 'p', model: 'large' }]
    policyFault = 'enabled subagent model selection requires at least one allowed model'
    assert.throws(
      () => configureRuntime({ spawn: { models: { cheap: { provider: 'p', model: 'small' }, strong: { provider: 'p', model: 'large' } } } }, { hostPolicy: () => readHostModelSelection(env.ctx) }),
      (error) => error.code === 'model-selection-invalid'
        && /Tower config: Host subagent model selection configuration is invalid \(fail closed\)/.test(error.message)
        && /INVALID_MODEL_SELECTION_SETTINGS/.test(error.message)
        && /requires at least one allowed model/.test(error.message)
        && /allowedModels/.test(error.nextAction ?? '')
        && error.retryable === false,
    )
    await assert.rejects(
      () => Tower.open(repo),
      (error) => error.code === 'model-selection-invalid'
        && /repo config at/.test(error.message)
        && /Host subagent model selection configuration is invalid \(fail closed\)/.test(error.message)
        && /allowedModels/.test(error.nextAction ?? ''),
    )
    const owner = ownerFor(repo)
    await assert.rejects(
      () => script(env.tools, `return await tower.agent.spawn({ missionId: 'M1' })`, execFor(owner)),
      (error) => error.code === 'model-selection-invalid' && /fail closed/.test(error.message) && /allowedModels/.test(error.nextAction ?? ''),
    )
    assert.equal(subagents.activations.length, 0, 'invalid Host selection performs zero startActivation calls')
    // Disabling the setting again is the documented escape: valid config opens with no Tower restriction.
    policyFault = null
    allowed = null
    configureRuntime({ spawn: {
      models: { cheap: { provider: 'p', model: 'small' }, strong: { provider: 'p', model: 'large' } },
      defaults: { worker: 'cheap' }, followMain: false,
      rule: { enabled: true, text: 'profile rule', requireApproval: true }, agentCanEditRule: false,
    } }, { hostPolicy: () => readHostModelSelection(env.ctx) })
    tower = await Tower.open(repo)
    assert.equal(tower.config.spawn.defaults.worker, 'cheap')
  } finally {
    disposeEnv(env)
    configureRuntime({})
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// Real facade spawn: defaults, override, fallback, all-failed provenance, truthful resume
// ---------------------------------------------------------------------------

test('agent.spawn real facade: default/override/fallback/all-failed record actual model and attempts on roster, mission latest assignment and activity; resume never switches', async () => {
  const { root, repo } = seedRepo('dsh-tower-m324-spawn-')
  const subagents = routedSubagents()
  const env = makeEnv({ subagents, agentPresets: fakeAgentPresets() })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    configureRuntime({
      spawn: {
        models: {
          cheap: { provider: 'p-local', model: 'small-1', description: 'Cheap routine work', reasoningEffort: 'low', fallback: ['strong', 'cheap', 'backup'] },
          strong: { provider: 'p-cloud', model: 'large-2', description: 'Strong fallback', maxTokens: 2048, fallback: ['backup'] },
          backup: { provider: 'p-backup', model: 'mid-3' },
        },
        defaults: { worker: 'cheap', reviewer: 'inherit' },
        followMain: false,
        // Fixture-only: the fake catalog answers no live rows, so a settled row is immediately provably gone for warm resume.
        staleMs: 0,
        rule: { enabled: false, text: 'disabled rule not injected' },
      },
    }, { hostPolicy: () => readHostModelSelection(env.ctx) })
    registerTowerTools(env.ctx)
    const { tower } = await initPlan(repo, ['Default route', 'Override route', 'Fallback route', 'All routes fail', 'Non-route failure', 'Resume truthful'])
    const owner = ownerFor(repo)
    const exec = execFor(owner)

    // 1. Default alias -> cheap actual route, source default.
    subagents.push(null)
    const r1 = await script(env.tools, `return await tower.agent.spawn({ missionId: 'M1' })`, exec)
    assert.equal(r1.ok, true, JSON.stringify(r1.fields))
    assert.equal(subagents.activations[0].agentOptions.provider, 'p-local')
    assert.deepEqual(subagents.activations[0].agentOptions, { provider: 'p-local', model: 'small-1', reasoningEffort: 'low' })
    assert.equal(r1.fields.modelAssignment.known, true)
    assert.equal(r1.fields.modelAssignment.requestedAlias, 'cheap')
    assert.equal(r1.fields.modelAssignment.source, 'default')
    assert.equal(r1.fields.modelAssignment.alias, 'cheap')
    assert.equal(r1.fields.modelAssignment.provider, 'p-local')
    assert.equal(r1.fields.modelAssignment.model, 'small-1')
    assert.equal(r1.fields.modelAssignment.reasoningEffort, 'low')
    assert.equal(r1.fields.modelAssignment.outcome, 'started')
    assert.equal(r1.fields.modelAssignment.attempts.length, 1)
    const row1 = await waitForRowSettled(tower, 'worker-m1')
    assert.equal(row1.modelAssignment.provider, 'p-local')
    assert.equal(row1.modelAssignment.model, 'small-1')
    let state = await tower.load({ persist: false })
    assert.equal(state.missions.find((m) => m.id === 'M1').latestAssignment.model, 'small-1')
    assert.equal(state.missions.find((m) => m.id === 'M1').latestAssignment.source, 'default')

    // 2. Per-spawn override -> strong route with its own reasoning/max tokens, source override.
    subagents.push(null)
    const r2 = await script(env.tools, `return await tower.agent.spawn({ missionId: 'M2', spawnModel: 'strong' })`, exec)
    assert.equal(r2.ok, true, JSON.stringify(r2.fields))
    assert.deepEqual(subagents.activations[1].agentOptions, { provider: 'p-cloud', model: 'large-2', maxTokens: 2048 })
    assert.equal(r2.fields.modelAssignment.requestedAlias, 'strong')
    assert.equal(r2.fields.modelAssignment.source, 'override')
    assert.equal(r2.fields.modelAssignment.alias, 'strong')
    assert.equal(r2.fields.modelAssignment.provider, 'p-cloud')
    assert.equal(r2.fields.modelAssignment.model, 'large-2')
    assert.equal(r2.fields.modelAssignment.maxTokens, 2048)
    assert.equal(r2.fields.modelAssignment.reasoningEffort, undefined)
    const row2 = await waitForRowSettled(tower, 'worker-m2')
    assert.equal(row2.modelAssignment.source, 'override')
    assert.equal(row2.modelAssignment.model, 'large-2')

    // 3. Primary route fails at startActivation (pre-start); next direct allowed candidate succeeds.
    const rate = new Error('provider p-local returned HTTP 429 rate limit Authorization: Bearer sk-integration-secret123456 api_key=topsecretvalue')
    rate.name = 'LlmError'
    rate.code = 'RATE_LIMIT'
    subagents.push(rate, null)
    const r3 = await script(env.tools, `return await tower.agent.spawn({ missionId: 'M3' })`, exec)
    assert.equal(r3.ok, true, JSON.stringify(r3.fields))
    assert.equal(subagents.activations.length, 4, 'M1+M2 + M3 primary + M3 fallback')
    assert.equal(subagents.activations[3].agentOptions.provider, 'p-cloud')
    assert.equal(r3.fields.modelAssignment.requestedAlias, 'cheap')
    assert.equal(r3.fields.modelAssignment.source, 'fallback')
    assert.equal(r3.fields.modelAssignment.alias, 'strong')
    assert.equal(r3.fields.modelAssignment.provider, 'p-cloud')
    assert.equal(r3.fields.modelAssignment.model, 'large-2')
    assert.equal(r3.fields.modelAssignment.outcome, 'started')
    assert.deepEqual(r3.fields.modelAssignment.attempts.map((a) => [a.alias, a.outcome, a.code]), [['cheap', 'failed', 'RATE_LIMIT'], ['strong', 'started', undefined]])
    assert.doesNotMatch(JSON.stringify(r3.fields), /sk-integration-secret|topsecretvalue/)
    const row3 = await waitForRowSettled(tower, 'worker-m3')
    assert.equal(row3.modelAssignment.source, 'fallback')
    assert.equal(row3.modelAssignment.attempts.length, 2)
    state = await tower.load({ persist: false })
    assert.equal(state.missions.find((m) => m.id === 'M3').latestAssignment.model, 'large-2')
    assert.equal(state.missions.find((m) => m.id === 'M3').latestAssignment.provider, 'p-cloud')
    assert.equal(state.missions.find((m) => m.id === 'M3').latestAssignment.source, 'fallback')
    await new Promise((resolve) => setTimeout(resolve, 60))
    const activityText = fs.readFileSync(tower.paths.activity, 'utf8')
    assert.doesNotMatch(activityText, /sk-integration-secret|topsecretvalue/)
    const spawnLines = activityText.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.type === 'spawn')
    assert.ok(spawnLines.some((entry) => entry.text.includes('worker-m3 (child-3) — model requested "cheap" via fallback: started alias "strong" (p-cloud/large-2, maxTokens 2048); attempts: [1] cheap p-local/small-1: failed [RATE_LIMIT]')), 'activity records actual model + every attempt/failure code, bounded and secret-free')
    assert.ok(spawnLines.some((entry) => entry.text.includes('worker-m3 inactive') && entry.text.includes('model requested "cheap" via fallback: started alias "strong"')))
    // Inspection projection exposes the same provenance, plus unknown for legacy rows.
    const roster = await script(env.tools, `return await tower.agent.roster({})`, exec)
    const table = roster.roster
    const seen3 = table.find((row) => row.name === 'worker-m3')
    assert.equal(seen3.modelAssignment.known, true)
    assert.equal(seen3.modelAssignment.provider, 'p-cloud')
    assert.equal(seen3.modelAssignment.attempts.length, 2)
    const agent3 = await script(env.tools, `return await tower.agent.get({ agent: 'worker-m3' })`, exec)
    assert.equal(agent3.agent.modelAssignment.known, true)
    assert.equal(agent3.agent.modelAssignment.alias, 'strong')
    const mission3 = await script(env.tools, `return await tower.mission.get({ missionId: 'M3' })`, exec)
    assert.equal(mission3.detail.mission.latestAssignment.known, true)
    assert.equal(mission3.detail.mission.latestAssignment.model, 'large-2')
    assert.equal(mission3.detail.mission.latestAssignment.source, 'fallback')
    assert.equal(mission3.detail.mission.latestAssignment.attempts.length, 2)
    assert.equal(mission3.detail.activity.some((entry) => /model requested "cheap"/.test(entry.text)), true)

    // 4. All direct candidates fail -> bounded final cross-attempt error; failed provenance is still persisted.
    const failures = [
      Object.assign(new Error('model small-1 was not found on p-local'), { name: 'LlmError', code: 'UNKNOWN_MODEL' }),
      Object.assign(new Error('provider p-cloud quota exceeded'), { name: 'LlmError', code: 'QUOTA' }),
      Object.assign(new Error('provider p-backup overloaded 503'), { name: 'LlmError', code: 'SERVER' }),
    ]
    subagents.push(...failures)
    const r4 = await script(env.tools, `const r = await tower.agent.spawn({ missionId: 'M4' }); return { ok: r.ok, code: r.fields?.code, details: r.fields?.details, output: r.output }`, exec)
    assert.equal(r4.ok, false)
    assert.equal(r4.code, 'model-fallback-exhausted')
    assert.equal(subagents.activations.length, 7, 'exactly three direct call attempts for M4; cheap self-duplicate and strong.backup recursion never add calls')
    assert.deepEqual([4, 5, 6].map((i) => subagents.activations[i].agentOptions.model), ['small-1', 'large-2', 'mid-3'])
    assert.equal(r4.details.attempts.length, 3)
    assert.deepEqual(r4.details.attempts.map((a) => [a.alias, a.outcome, a.code]), [['cheap', 'failed', 'UNKNOWN_MODEL'], ['strong', 'failed', 'QUOTA'], ['backup', 'failed', 'SERVER']])
    assert.match(r4.output, /after 3 attempt\(s\).*UNKNOWN_MODEL.*QUOTA.*SERVER/)
    assert.equal(r4.details.modelAssignment.outcome, 'failed')
    assert.equal(r4.details.modelAssignment.source, 'fallback')
    state = await tower.load({ persist: false })
    const failedRow = state.roster.find((row) => row.name === 'worker-m4')
    assert.ok(failedRow, 'failed spawn row remains as the provenance record')
    assert.equal(failedRow.state, 'failed')
    assert.equal(failedRow.agentId, null)
    assert.equal(failedRow.modelAssignment.outcome, 'failed')
    assert.deepEqual(failedRow.modelAssignment.attempts.map((a) => a.code), ['UNKNOWN_MODEL', 'QUOTA', 'SERVER'])
    const mission4 = state.missions.find((m) => m.id === 'M4')
    assert.equal(mission4.latestAssignment.outcome, 'failed')
    assert.equal(mission4.latestAssignment.attempts.length, 3)
    assert.equal(mission4.owner ?? null, null, 'no agent became owner on all-failed routing')

    // 4b. F324-3: real rc.4 SubagentError UNSUPPORTED_CAPABILITY is a non-route capability failure: one attempt, original code preserved, no fallback, failed provenance still persisted.
    const unsupported = new Error('subagent provider "spawn" does not support the "agentOptions" capability')
    unsupported.name = 'SubagentError'
    unsupported.code = 'UNSUPPORTED_CAPABILITY'
    subagents.push(unsupported)
    const r5 = await script(env.tools, `const r = await tower.agent.spawn({ missionId: 'M5' }); return { ok: r.ok, code: r.fields?.code, message: r.fields?.message }`, exec)
    assert.equal(r5.ok, false)
    assert.equal(r5.code, 'UNSUPPORTED_CAPABILITY', 'the real rc.4 capability code reaches the facade unchanged')
    assert.match(r5.message, /does not support the "agentOptions" capability/)
    assert.doesNotMatch(`${r5.code} ${r5.message}`, /model-route-unavailable|model-fallback-exhausted|tool-internal/)
    assert.equal(subagents.activations.length, 8, 'only the primary was attempted; strong/backup fallback were never called and the original code was not rewritten')
    state = await tower.load({ persist: false })
    const failedNonRoute = state.roster.find((row) => row.name === 'worker-m5')
    assert.equal(failedNonRoute.state, 'failed')
    assert.equal(failedNonRoute.modelAssignment.outcome, 'failed')
    assert.equal(failedNonRoute.modelAssignment.source, 'default')
    assert.deepEqual(failedNonRoute.modelAssignment.attempts.map((a) => [a.alias, a.outcome, a.code]), [['cheap', 'failed', 'UNSUPPORTED_CAPABILITY']])
    assert.match(failedNonRoute.modelAssignment.attempts[0].error, /does not support the "agentOptions" capability/)
    assert.equal(state.missions.find((m) => m.id === 'M5').latestAssignment.outcome, 'failed')

    // 5. In-place resume of the already-started M1 worker never switches its model even with an explicit spawnModel override.
    const resume = await script(env.tools, `return await tower.agent.spawn({ missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', spawnModel: 'backup' })`, exec)
    assert.equal(resume.ok, true, JSON.stringify(resume.fields))
    assert.equal(subagents.messages.length, 1, 'warm resume used sendMessage on the existing child')
    assert.equal(resume.fields.agentOptions, undefined, 'warm resume sends no new model agent options')
    assert.equal(resume.fields.modelAssignment.known, true)
    assert.equal(resume.fields.modelAssignment.alias, 'cheap')
    assert.equal(resume.fields.modelAssignment.provider, 'p-local')
    assert.equal(resume.fields.modelAssignment.source, 'default')
    // N421.1: explicitly different spawnModel on warm in-place resume keeps prior truthful assignment but returns a receipt warning.
    assert.match(resume.fields.modelWarning, /spawnModel "backup" was not applied: worker-m1 is the same already-started child/)
    assert.match(resume.fields.modelWarning, /a started agent is never switched between models/)
    assert.match(resume.fields.modelWarning, /Kept model requested "cheap" via default: started alias "cheap" \(p-local\/small-1, reasoningEffort low\)/)
    assert.match(resume.fields.modelWarning, /Use a fresh spawn to choose a different model\./)
    assert.equal(subagents.activations.length, 8, 'warm in-place resume performed zero startActivation calls and never switched the started agent')
    const afterResume = await tower.load({ persist: false })
    const row1After = afterResume.roster.find((row) => row.name === 'worker-m1')
    assert.equal(row1After.modelAssignment.alias, 'cheap')
    assert.equal(row1After.modelAssignment.provider, 'p-local')
    assert.equal(row1After.modelAssignment.attempts.length, 1)
    assert.equal(afterResume.missions.find((m) => m.id === 'M1').latestAssignment.alias, 'cheap')
    assert.equal(afterResume.missions.find((m) => m.id === 'M1').latestAssignment.model, 'small-1')

    // 6. agent.takeover is the other method that accepts spawnModel: its replacement records the new override truthfully while the predecessor row keeps its prior actual assignment.
    subagents.push(null)
    const takeover = await script(env.tools, `return await tower.agent.takeover({ missionId: 'M2', spawnModel: 'backup' })`, exec)
    assert.equal(takeover.ok, true, JSON.stringify(takeover.fields))
    assert.notEqual(takeover.fields.name, 'worker-m2')
    assert.equal(subagents.activations.length, 9)
    assert.deepEqual(subagents.activations[8].agentOptions, { provider: 'p-backup', model: 'mid-3' })
    assert.equal(takeover.fields.modelAssignment.requestedAlias, 'backup')
    assert.equal(takeover.fields.modelAssignment.source, 'override')
    assert.equal(takeover.fields.modelAssignment.alias, 'backup')
    assert.equal(takeover.fields.modelAssignment.provider, 'p-backup')
    assert.equal(takeover.fields.modelAssignment.model, 'mid-3')
    assert.equal(takeover.fields.modelAssignment.outcome, 'started')
    const afterTakeover = await tower.load({ persist: false })
    const successor = afterTakeover.roster.find((row) => row.name === takeover.fields.name)
    assert.equal(successor.modelAssignment.source, 'override')
    assert.equal(successor.modelAssignment.provider, 'p-backup')
    const predecessor = afterTakeover.roster.find((row) => row.name === 'worker-m2')
    assert.equal(predecessor.modelAssignment.provider, 'p-cloud', 'the replaced started row keeps its prior truthful actual model')
    assert.equal(predecessor.modelAssignment.model, 'large-2')
    assert.equal(predecessor.modelAssignment.source, 'override')
    assert.equal(afterTakeover.missions.find((m) => m.id === 'M2').latestAssignment.provider, 'p-backup')

    // 7. F324-1 end-to-end persistence: an explicit inherit candidate whose pre-start resolution fails with rc.4 MODEL_UNAVAILABLE is never dropped as malformed.
    const inheritUnavailable = new Error('cannot validate the selected subagent model because the LLM service is unavailable')
    inheritUnavailable.name = 'SubagentError'
    inheritUnavailable.code = 'MODEL_UNAVAILABLE'
    subagents.push(inheritUnavailable)
    const r6 = await script(env.tools, `const r = await tower.agent.spawn({ missionId: 'M6', spawnModel: 'inherit' }); return { ok: r.ok, code: r.fields?.code, details: r.fields?.details, output: r.output }`, exec)
    assert.equal(r6.ok, false)
    assert.equal(r6.code, 'model-route-unavailable')
    assert.match(r6.output, /requested alias "inherit".*\[1\] inherit: failed \[MODEL_UNAVAILABLE\]/)
    assert.equal(subagents.activations.length, 10)
    assert.equal('agentOptions' in subagents.activations[9], false, 'inherit sends no explicit route to the Host')
    assert.equal(r6.details.modelAssignment.inherited, true)
    assert.equal(r6.details.modelAssignment.provider, null)
    assert.equal(r6.details.modelAssignment.model, null)
    const afterFailedInherit = await tower.load({ persist: false })
    const failedInheritRow = afterFailedInherit.roster.find((row) => row.name === 'worker-m6')
    assert.ok(failedInheritRow, 'failed inherit spawn row remains')
    assert.equal(failedInheritRow.state, 'failed')
    assert.equal(failedInheritRow.modelAssignment.inherited, true)
    assert.equal(failedInheritRow.modelAssignment.outcome, 'failed')
    assert.equal(failedInheritRow.modelAssignment.provider, null)
    assert.equal(failedInheritRow.modelAssignment.model, null)
    assert.deepEqual(failedInheritRow.modelAssignment.attempts.map((a) => [a.alias, a.provider, a.model, a.outcome, a.code]), [['inherit', null, null, 'failed', 'MODEL_UNAVAILABLE']])
    assert.equal(afterFailedInherit.missions.find((m) => m.id === 'M6').latestAssignment.inherited, true)
    assert.equal(afterFailedInherit.missions.find((m) => m.id === 'M6').latestAssignment.outcome, 'failed')
    const inspectedM6 = await script(env.tools, `return await tower.agent.get({ agent: 'worker-m6' })`, exec)
    const viewedM6 = inspectedM6.agent
    assert.equal(viewedM6.modelAssignment.known, true, 'persisted failed inherit provenance reads recorded, not unknown')
    assert.equal(viewedM6.modelAssignment.inherited, true)
    assert.equal(viewedM6.modelAssignment.attempts[0].code, 'MODEL_UNAVAILABLE')
  } finally {
    disposeEnv(env)
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})
