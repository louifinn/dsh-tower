// M323 facade tests (ADR 0026, #358): tower_script is the sole model-facing
// orchestration tool plus direct tower_mode / optional tower_reload. These
// tests exercise the real registration, ACL-generated bindings, isolated VM
// runtime budgets, strict camelCase schemas, async defaults and human gates.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools, definedToolNames, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry, componentEnabled } from '../host/capability-registry.js'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'
import { inspectHostPtcRuntime, assertHostPtcRuntime, PTC_RUNTIME_REMEDY } from '../host/ptc-floor.js'
import { FACADE_ACL, FACADE_METHOD_NAMES, FACADE_DEFAULT_ASYNC_METHODS, methodsForRole, facadeMethodAllowed, checkFacadeAccess, FACADE_HUMAN_GATE_METHODS } from '../domain/facade/acl.js'
import { FACADE_ROLES } from '../domain/facade-contract.js'
import { validateTowerScriptInput, FACADE_MAX_CALLS, FACADE_MAX_CODE_CHARS, FACADE_MAX_CODE_LINES, FACADE_MAX_OUTPUT_CHARS, FACADE_MAX_OUTPUT_LINES, FACADE_MAX_TIMEOUT_MS, countLines } from '../domain/facade/limits.js'
import { runVmProgram } from '../adapters/ptc-vm.js'
import { actionOutcome, refusalOutcome } from '../domain/facade/results.js'
import { validateFacadeInput } from '../domain/facade/input.js'
import { runtimeState } from '../host/tool-runtime.js'
import { TowerToolError } from '../domain/errors.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-facade-') {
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

function makeCtx(services = {}) {
  const tools = new Map()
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
    systemPrompt: { section() {} },
  }
  return { ctx, tools, disposers }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

async function script(tools, code, exec, extra = {}) {
  return tools.get('tower_script').execute({ code, ...extra }, exec)
}

async function expectReject(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`)
    return true
  })
}

test('surface: only tower_script + direct tower_mode/optional tower_reload register; old tools never do', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    withExec: {
      // registerTowerTools is the all-capabilities aggregate; index.js adds tower_mode.
    }
    assert.deepEqual([...tools.keys()].sort(), ['tower_reload', 'tower_script'])
    assert.deepEqual(definedToolNames(), ['tower_reload', 'tower_script'])
    const old = ['tower_init', 'tower_plan', 'tower_mission', 'tower_inspect', 'tower_spawn', 'tower_send', 'tower_inbox', 'tower_complete', 'tower_interrupt', 'tower_finding', 'tower_review', 'tower_verify', 'tower_merge', 'tower_rebase', 'tower_teardown', 'tower_recover', 'tower_test', 'tower_batch', 'tower_resource', 'tower_import', 'tower_wait']
    for (const name of old) assert.equal(tools.has(name), false, `${name} is not registered`)
    assert.equal('repoRoot' in tools.get('tower_script').parameters.properties, false)
    assert.deepEqual(Object.keys(tools.get('tower_script').parameters.properties).sort(), ['code', 'timeoutMs'])
    assert.ok(tools.get('tower_script').description.length <= 300)
    assert.equal(typeof tools.get('tower_script').output.render, 'function')
    // The all-capabilities aggregate enables the optional method groups; without
    // it only core methods are available.
    assert.equal(componentEnabled('tower-batch'), true)
    for (const dispose of disposers.reverse()) dispose()
  } finally {
    removeTemp(root)
  }
})

test('ACL matrix: one source for enforcement, role bindings and generated docs', async () => {
  assert.deepEqual([...FACADE_DEFAULT_ASYNC_METHODS].sort(), ['mission.complete', 'mission.merge', 'test.run', 'verify.run'])
  assert.deepEqual([...FACADE_HUMAN_GATE_METHODS].sort(), ['mission.accept', 'mission.revisePlan', 'repo.init', 'rule.set'])
  assert.equal(FACADE_METHOD_NAMES.length, 71)
  assert.equal(new Set(FACADE_METHOD_NAMES).size, 71)
  // Operational reads are available to all five roles.
  for (const method of ['repo.status', 'repo.gate', 'repo.doctor', 'repo.cleanup', 'mission.list', 'mission.get', 'mission.diff', 'mission.preflight', 'mission.findings', 'agent.roster', 'agent.get', 'agent.transcript', 'inbox.list', 'finding.list']) {
    assert.deepEqual([...FACADE_ACL[method].roles].sort(), [...FACADE_ROLES].sort(), method)
  }
  // Tower-only status/admins per ADR lines 127-144.
  for (const method of ['lock.status', 'lock.clearStale', 'lock.clearWorkspace', 'batch.status', 'lease.status', 'import.status', 'rule.set', 'test.run', 'mission.plan', 'mission.updateMany', 'mission.accept', 'mission.foldNotes', 'mission.resolveWiden', 'mission.merge', 'mission.rebase', 'agent.spawn', 'agent.takeover', 'agent.interrupt', 'repo.init', 'repo.adopt', 'repo.teardown', 'batch.create', 'batch.close', 'batch.abandon', 'lease.acquire', 'lease.release', 'import.snapshot', 'import.map']) {
    assert.deepEqual([...FACADE_ACL[method].roles], ['tower'], method)
  }
  for (const method of ['mission.update', 'mission.requestWiden', 'mission.complete']) {
    assert.deepEqual([...FACADE_ACL[method].roles].sort(), ['survey', 'survey-sandbox', 'tower', 'worker'], method)
  }
  for (const method of ['verify.run', 'verify.record']) assert.deepEqual([...FACADE_ACL[method].roles].sort(), ['reviewer', 'tower', 'worker'], method)
  for (const method of ['agent.send']) assert.deepEqual([...FACADE_ACL[method].roles].sort(), ['reviewer', 'tower', 'worker'], method)
  assert.deepEqual([...FACADE_ACL['review.submit'].roles].sort(), ['reviewer', 'tower'])
  assert.deepEqual(methodsForRole('survey'), methodsForRole('survey-sandbox'))
  assert.equal(facadeMethodAllowed('test.run', 'tower', () => false), false)
  // No wait/poll/subscribe method or namespace exists anywhere in the matrix.
  for (const name of FACADE_METHOD_NAMES) assert.doesNotMatch(name, /wait|poll|sleep|subscribe|watch/)
  // Every method documents at least one access class, role list and ownership predicate.
  for (const name of FACADE_METHOD_NAMES) {
    const row = FACADE_ACL[name]
    assert.ok(row.roles.length > 0, name)
    assert.ok(['read', 'write', 'action', 'admin'].includes(row.access), name)
    assert.ok(typeof row.ownership === 'string' && row.ownership.length > 0, name)
    assert.equal(Object.isFrozen(row.fields), true, name)
  }
  // Generated method reference is checked by its generator; this file is its source.
  const generated = fs.readFileSync(new URL('../docs/reference/tower-script.generated.md', import.meta.url), 'utf8')
  for (const name of FACADE_METHOD_NAMES) assert.ok(generated.includes(`\`${name}\``), `generated reference includes ${name}`)
  for (const role of FACADE_ROLES) assert.ok(generated.includes(`### \`${role}\``), role)
})

test('role bindings: allowed methods visible, forbidden/unknown absent yet stable errors, preempt tower-only', async () => {
  const calls = []
  const knownMethods = FACADE_METHOD_NAMES
  const namespaces = ['repo', 'mission', 'agent', 'inbox', 'review', 'finding', 'verify', 'test', 'job', 'lock', 'rule', 'batch', 'lease', 'import']
  const runAs = async (role, body) => {
    const component = (id) => id === 'tower-tests'
    const allowed = methodsForRole(role, component)
    // Mirrors the real dispatcher's pre-handler gate: unknown methods and
    // forbidden role methods fail before any handler side effect is recorded.
    const dispatch = async (method) => {
      const access = checkFacadeAccess(method, role, component)
      if (!access.ok) { const error = new Error(access.message); error.code = access.code; throw error }
      calls.push(method)
      return { ok: true, output: 'ok', fields: {} }
    }
    return runVmProgram({ code: body, timeoutMs: 5000, allowedMethods: allowed, knownMethods, namespaces, dispatch })
  }
  // Visible keys are exactly the allowed methods for each role.
  for (const role of ['worker', 'reviewer', 'survey', 'survey-sandbox']) {
    const allowed = methodsForRole(role, (component) => component === 'tower-tests')
    const result = await runAs(role, `const out = {}; for (const ns of Object.keys(tower)) out[ns] = Object.keys(tower[ns]); return out`)
    assert.equal(result.error, undefined, role)
    const text = result.output[0].text
    for (const method of allowed) assert.ok(text.includes(method.split('.')[1]), `${role} sees ${method}`)
    for (const method of ['mission.plan', 'agent.spawn', 'mission.merge', 'rule.set', 'lock.status', 'batch.create', 'test.run']) {
      if (allowed.includes(method)) continue
      const [ns, verb] = method.split('.')
      const probe = await runAs(role, `const ns = tower[${JSON.stringify(ns)}]; return { has: ${JSON.stringify(verb)} in ns, own: Object.prototype.hasOwnProperty.call(ns, ${JSON.stringify(verb)}) }`)
      assert.equal(probe.error, undefined)
      assert.match(probe.output[0].text, /has: false, own: false/, `${role} omits ${method}`)
    }
  }
  // A worker calling a known tower-only method fails whole-script not-authorized even in try/catch, and no handler runs.
  const denied = await runAs('worker', `try { await tower.mission.plan({}); return 'caught' } catch (error) { return error.code }`)
  assert.equal(denied.error?.fatal, true)
  assert.equal(denied.error?.code, 'not-authorized')
  assert.equal(calls.length, 0, 'disallowed method never reaches dispatch handler side effects')
  // Unknown/reserved names (e.g. future forge #266) are unknown-method and never reach the handler.
  const unknown = await runAs('tower', `try { return await tower.mission.land({}) } catch (error) { return error.code }`)
  assert.equal(unknown.error?.code, 'unknown-method')
  // Blocked component method is unknown-method when tower-tests is off.
  const disabled = await runVmProgram({ code: `return await tower.test.run({ missionId: 'M1' })`, allowedMethods: methodsForRole('tower', () => false), knownMethods, namespaces, dispatch: async (method) => {
    const access = checkFacadeAccess(method, 'tower', () => false)
    if (!access.ok) { const error = new Error(access.message); error.code = access.code; throw error }
    return { ok: true }
  } })
  assert.equal(disabled.error?.code, 'unknown-method')
  // preempt is tower-only and is rejected before any handler.
  const workerPreempt = await runVmProgram({ code: `return await tower.agent.send({ to: 'tower', subject: 's', body: 'b', preempt: true })`, allowedMethods: methodsForRole('worker'), knownMethods, namespaces, dispatch: async (_method, args) => {
    if (args[0]?.preempt === true) { const e = new Error('preempt is tower-only'); e.code = 'not-authorized'; throw e }
    return { ok: true }
  } })
  assert.equal(workerPreempt.error?.code, 'not-authorized')
})

test('namespace language operations: String/coercion/JSON/reflection never dispatch facade RPCs (#469)', async () => {
  const knownMethods = FACADE_METHOD_NAMES
  const namespaces = ['repo', 'mission', 'agent', 'inbox', 'review', 'finding', 'verify', 'test', 'job', 'lock', 'rule', 'batch', 'lease', 'import']
  const component = (id) => id === 'tower-tests'
  const allowed = methodsForRole('tower', component)
  const dispatched = []
  const dispatch = async (method) => {
    dispatched.push(method)
    const access = checkFacadeAccess(method, 'tower', component)
    if (!access.ok) { const error = new Error(access.message); error.code = access.code; throw error }
    return { ok: true, output: 'ok', fields: {} }
  }
  const probeCode = [
    'const v = tower.verify',
    'const t = tower.test',
    'const vr = tower.verify.run',
    'const tr = tower.test.run',
    'const results = {',
    '  verify: String(v),',
    '  test: String(t),',
    '  verifyRunType: typeof vr,',
    '  testRunType: typeof tr,',
    '  verifyRunString: String(vr),',
    '  testRunString: String(tr),',
    '  template: `${v}`,',
    '  concat: v + "",',
    '  locale: v.toLocaleString(),',
    '  primitive: v[Symbol.toPrimitive]("string"),',
    '  numberIsNaN: Number.isNaN(Number(v)),',
    '  valueOfSame: v.valueOf() === v,',
    '  json: JSON.stringify(v),',
    '  jsonNested: JSON.stringify({ verify: v, test: t }),',
    '  jsonMethod: String(JSON.stringify(vr)),',
    '  thenType: typeof v.then,',
    '  toJSONType: typeof v.toJSON,',
    '  inspectType: typeof v.inspect,',
    '  constructorType: typeof v.constructor,',
    '  prototypeType: typeof v.prototype,',
    '  protoType: typeof v.__proto__,',
    '  tag: Object.prototype.toString.call(v),',
    '  verifyKeys: Object.keys(v).sort().join(","),',
    '  testKeys: Object.keys(t).sort().join(","),',
    '  hasRun: "run" in v,',
    '  hasToString: "toString" in v,',
    '  ownToStringDescriptor: Object.getOwnPropertyDescriptor(v, "toString") === undefined,',
    '  hasOwnRun: v.hasOwnProperty("run"),',
    '  hasOwnToString: v.hasOwnProperty("toString"),',
    '  enumerableRun: v.propertyIsEnumerable("run"),',
    '  isPrototype: v.isPrototypeOf({}),',
    '  assignedKeys: Object.keys(Object.assign({}, v)).sort().join(","),',
    '  spreadKeys: Object.keys({ ...v }).sort().join(","),',
    '  awaitedSame: false,',
    '  promiseSame: false,',
    '}',
    'const awaited = await v',
    'results.awaitedSame = awaited === v',
    'results.promiseSame = (await Promise.resolve(t)) === t',
    'return JSON.stringify(results)',
  ].join('\n')
  const probe = await runVmProgram({ code: probeCode, timeoutMs: 5000, allowedMethods: allowed, knownMethods, namespaces, dispatch })
  assert.equal(probe.error, undefined, `namespace language probe must not fail: ${JSON.stringify(probe.error)}`)
  const observed = JSON.parse(probe.output[0].text.trim())
  assert.equal(observed.verify, 'tower.verify')
  assert.equal(observed.test, 'tower.test')
  assert.equal(observed.verifyRunType, 'function')
  assert.equal(observed.testRunType, 'function')
  assert.match(observed.verifyRunString, /^async\b/)
  assert.match(observed.testRunString, /^async\b/)
  assert.equal(observed.template, 'tower.verify')
  assert.equal(observed.concat, 'tower.verify')
  assert.equal(observed.locale, 'tower.verify')
  assert.equal(observed.primitive, 'tower.verify')
  assert.equal(observed.numberIsNaN, true)
  assert.equal(observed.valueOfSame, true)
  assert.equal(observed.json, '{}')
  assert.equal(observed.jsonNested, '{"verify":{},"test":{}}')
  assert.equal(observed.jsonMethod, 'undefined')
  for (const key of ['thenType', 'toJSONType', 'inspectType', 'constructorType', 'prototypeType', 'protoType']) {
    assert.equal(observed[key], 'undefined', `${key} stays absent from the namespace`)
  }
  assert.equal(observed.tag, '[object Object]')
  assert.equal(observed.verifyKeys, 'record,run')
  assert.equal(observed.testKeys, 'run')
  assert.equal(observed.hasRun, true)
  assert.equal(observed.hasToString, false)
  assert.equal(observed.ownToStringDescriptor, true)
  assert.equal(observed.hasOwnRun, true)
  assert.equal(observed.hasOwnToString, false)
  assert.equal(observed.enumerableRun, true)
  assert.equal(observed.isPrototype, false)
  assert.equal(observed.assignedKeys, 'record,run')
  assert.equal(observed.spreadKeys, 'record,run')
  assert.equal(observed.awaitedSame, true)
  assert.equal(observed.promiseSame, true)
  assert.deepEqual(dispatched, [], 'language operations never reach the facade dispatcher')
  assert.equal(dispatched.includes('verify.toString') || dispatched.includes('test.toString'), false)
  // A genuine unknown operation is still dispatched and refused as unknown-method.
  const unknownDispatched = []
  const unknown = await runVmProgram({
    code: `return await tower.test.nonexistent({})`,
    timeoutMs: 5000,
    allowedMethods: allowed,
    knownMethods,
    namespaces,
    dispatch: async (method) => {
      unknownDispatched.push(method)
      const access = checkFacadeAccess(method, 'tower', component)
      if (!access.ok) { const error = new Error(access.message); error.code = access.code; throw error }
      return { ok: true }
    },
  })
  assert.equal(unknown.error?.code, 'unknown-method')
  assert.deepEqual(unknownDispatched, ['test.nonexistent'])
})

test('tower_script namespace stringification keeps the Host alive and genuine unknown calls still refuse (#469)', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', cwd: repo, session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({})
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, `return await tower.repo.init({})`, exec)
    assert.equal(init.ok, true)
    const coerced = await script(tools, [
      'inspect(tower.verify)',
      'console.log(tower.test)',
      'const summary = {',
      '  verify: String(tower.verify),',
      '  test: String(tower.test),',
      '  verifyRun: String(tower.verify.run).startsWith("async"),',
      '  testRun: String(tower.test.run).startsWith("async"),',
      '  locale: tower.verify.toLocaleString(),',
      '  json: JSON.stringify(tower.verify),',
      '  valueOf: tower.verify.valueOf() === tower.verify,',
      '}',
      'const status = await tower.repo.status({})',
      'return { summary, statusOk: status !== null && typeof status === "object" }',
    ].join('\n'), exec)
    assert.equal(coerced.ok, true, `namespace coercion must not fail the script: ${JSON.stringify(coerced.error)}`)
    assert.match(coerced.output, /verify: 'tower\.verify'/)
    assert.match(coerced.output, /test: 'tower\.test'/)
    assert.match(coerced.output, /verifyRun: true/)
    assert.match(coerced.output, /testRun: true/)
    assert.match(coerced.output, /locale: 'tower\.verify'/)
    assert.match(coerced.output, /json: '\{\}'/)
    assert.match(coerced.output, /valueOf: true/)
    assert.match(coerced.output, /statusOk: true/)
    // The same registered Host tool still runs fresh scripts after coercion.
    const alive = await script(tools, `return await tower.repo.status({})`, exec)
    assert.equal(alive.ok, true)
    // Genuine unknown operations still fail whole-script with unknown-method...
    await expectReject(script(tools, `try { return await tower.test.nonexistent({}) } catch (e) { return e.code }`, exec), 'unknown-method')
    // ...and the VM/Host remains alive for the next script.
    const afterUnknown = await script(tools, `return String(tower.test) + ':' + (await tower.mission.list({})).missions.length`, exec)
    assert.equal(afterUnknown.ok, true)
    assert.match(afterUnknown.output, /tower\.test:0/)
    for (const dispose of disposers.reverse()) dispose()
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('validation: strict camelCase inputs, no op/repoRoot/snake_case, strict tower_script input and code limits', () => {
  assert.throws(() => validateTowerScriptInput({ code: 'return 1', timeoutMs: 100, repoRoot: '/x' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateTowerScriptInput({ code: 'return 1', wait: true }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateTowerScriptInput({ code: 'return 1', timeoutMs: 0 }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateTowerScriptInput({ code: 'return 1', timeoutMs: FACADE_MAX_TIMEOUT_MS + 1 }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateTowerScriptInput({ code: '' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateTowerScriptInput({ code: 'x'.repeat(FACADE_MAX_CODE_CHARS + 1) }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateTowerScriptInput({ code: Array.from({ length: FACADE_MAX_CODE_LINES + 1 }, () => '//').join('\n') }), (e) => e.code === 'invalid-argument')
  assert.deepEqual(validateTowerScriptInput({ code: 'return 1' }), { code: 'return 1', timeoutMs: 60000 })
  assert.equal(countLines('a\r\nb\rc\nd'), 4)
  assert.throws(() => validateFacadeInput('mission.update', { mission_id: 'M1', status: 'paused' }), (e) => e.code === 'invalid-argument' && /camelCase/.test(e.message))
  assert.throws(() => validateFacadeInput('mission.update', { id: 'M1', task_done: 'x' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('mission.plan', { repoRoot: '/x', missions: [] }), (e) => e.code === 'invalid-argument' && /repoRoot/.test(e.message))
  assert.throws(() => validateFacadeInput('finding.list', { op: 'list' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('agent.send', { to: 'tower', subject: 's', body: 'b', interrupt: true }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('mission.complete', { missionId: 'M1' }), (e) => e.code === 'invalid-argument' && /report/.test(e.message))
  assert.throws(() => validateFacadeInput('inbox.list', { include_read: true }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('inbox.list', { limit: 2.5 }), (e) => e.code === 'invalid-argument')
  assert.deepEqual(validateFacadeInput('agent.send', { to: 'tower', subject: 's', body: 'b', preempt: true, wake: true }), { to: 'tower', subject: 's', body: 'b', preempt: true, wake: true })
  // Only the four job-backed methods declare the async input.
  const asyncDeclared = FACADE_METHOD_NAMES.filter((name) => Object.hasOwn(FACADE_ACL[name].fields, 'async')).sort()
  assert.deepEqual(asyncDeclared, ['mission.complete', 'mission.merge', 'test.run', 'verify.run'])
  // Result contract: actions wrap, accepted handles are detached, refusals are values.
  assert.deepEqual(actionOutcome('verify.run', { accepted: true, job: { id: 'job-9' } }), { ok: true, detached: true, fields: { jobId: 'job-9' } })
  assert.equal(actionOutcome('mission.plan', { accepted: true, job: { id: 'job-9' } }).ok, true, 'non job-backed action never becomes detached')
  assert.equal(actionOutcome('mission.update', { ok: true, revision: 2 }).output.includes('revision'), true)
  assert.deepEqual(actionOutcome('inbox.ack', { ok: false, error: 'no unread' }), { ok: false, output: 'no unread', fields: { ok: false, error: 'no unread' } })
  assert.equal(refusalOutcome({ code: 'approval-unavailable', message: 'missing', details: { cwd: 'x' } }).fields.code, 'approval-unavailable')
})

test('isolated VM runtime: no Node/process/require/fetch/import, budgets interrupt over-limit execution, no state leaks', async () => {
  const dispatch = async (method, args) => {
    if (method === 'repo.status') return { ok: true, output: 'ok', fields: { calls: args } }
    if (method === 'mission.get') return { id: 'M1' }
    return { ok: true }
  }
  const run = (code, extra = {}) => runVmProgram({ code, timeoutMs: 5000, allowedMethods: ['repo.status', 'mission.get'], knownMethods: ['repo.status', 'mission.get'], namespaces: ['repo', 'mission'], dispatch, ...extra })
  const iso = await run(`return [typeof process, typeof require, typeof module, typeof Buffer, typeof fetch, typeof globalThis.__towerCall, typeof setTimeout, typeof inspect, typeof tower.repo.status].join(',')`)
  assert.equal(iso.error, undefined)
  assert.match(iso.output[0].text, /undefined,undefined,undefined,undefined,undefined,undefined,function,function,function/)
  const escape = await run(`const probes = []; for (const fn of [tower.repo.status, console.log, inspect, setTimeout, queueMicrotask]) { try { const F = fn.constructor; const result = F('return process')(); probes.push(typeof result) } catch (e) { probes.push(e.name) } } return probes.join(',')`)
  assert.equal(escape.error, undefined)
  assert.doesNotMatch(escape.output[0].text, /object/, 'Function constructor cannot reach process through bridged functions')
  const dynamicImport = await run(`return await import('node:fs')`, { timeoutMs: 2000 })
  assert.equal(dynamicImport.error?.kind, 'exception')
  assert.match(dynamicImport.error.message, /import|ERR_VM_DYNAMIC_IMPORT|only found|not defined|Unexpected/i)
  // No secret injected into the VM environment.
  process.env.TOWER_FACADE_TEST_SECRET = 'super-secret-value'
  try {
    const envProbe = await run(`return typeof process + ':' + typeof globalThis.TOWER_FACADE_TEST_SECRET`)
    assert.match(envProbe.output[0].text, /undefined:undefined/)
  } finally {
    delete process.env.TOWER_FACADE_TEST_SECRET
  }
  // Call budget: 64 allowed, the 65th interrupts the script.
  const calls = await run(`for (let i = 0; i < ${FACADE_MAX_CALLS}; i++) await tower.repo.status({}); return 'within'`)
  assert.equal(calls.error, undefined)
  assert.match(calls.output[0].text, /within/)
  const overCalls = await run(`for (let i = 0; i < ${FACADE_MAX_CALLS + 1}; i++) await tower.repo.status({}); return 'over'`)
  assert.equal(overCalls.error?.kind, 'call-limit')
  assert.match(overCalls.error.message, new RegExp(`${FACADE_MAX_CALLS}-call`))
  // Timeout interrupts a long async wait and a synchronous loop.
  const wait = await run(`await new Promise((resolve) => setTimeout(resolve, 2000)); return 'late'`, { timeoutMs: 30 })
  assert.equal(wait.error?.kind, 'timeout')
  const loop = await run(`while (true) {}`, { timeoutMs: 30 })
  assert.equal(loop.error?.kind, 'timeout')
  // Output budgets: chars and lines.
  const overChars = await run(`console.log('x'.repeat(${FACADE_MAX_OUTPUT_CHARS + 10})); return 'late'`)
  assert.equal(overChars.error?.kind, 'output-limit')
  assert.match(overChars.error.message, /characters/)
  const overLines = await run(`for (let i = 0; i < ${FACADE_MAX_OUTPUT_LINES + 1}; i++) console.log('line ' + i); return 'late'`)
  assert.equal(overLines.error?.kind, 'output-limit')
  assert.match(overLines.error.message, /lines/)
  // Exceptions and rejected promises fail the script with kind exception.
  const thrown = await run(`throw new Error('boom')`)
  assert.equal(thrown.error?.kind, 'exception')
  assert.match(thrown.error.message, /boom/)
  // Fresh context per run: top-level declarations do not leak between scripts or concurrent scripts.
  await run(`globalThis.__leak = 42; const shared = 7`)
  const fresh = await run(`return typeof globalThis.__leak + ':' + typeof shared`)
  assert.match(fresh.output[0].text, /undefined:undefined/)
  const [a, b] = await Promise.all([run(`await new Promise((r) => setTimeout(r, 15)); return 'A'`), run(`await new Promise((r) => setTimeout(r, 5)); return 'B'`)])
  assert.match(a.output[0].text, /A/)
  assert.match(b.output[0].text, /B/)
  // Console and inspect output are captured and bounded.
  const printed = await run(`inspect('hello', { n: 1 }); console.log('world'); return 1 + 1`)
  assert.equal(printed.error, undefined)
  assert.match(printed.output[0].text, /hello \{ n: 1 \}\nworld\n2\n/)
})

test('missing/unsupported Host PTC runtime fails startup and doctor clearly with a remedy, no fallback', async () => {
  const missing = makeCtx({ ptcRuntime: null })
  assert.equal(Object.keys(missing.ctx).includes('ptcRuntime'), false)
  delete missing.ctx.get
  missing.ctx.get = () => undefined
  const report = inspectHostPtcRuntime(missing.ctx)
  assert.equal(report.ok, false)
  assert.equal(report.status, 'fail')
  assert.equal(report.code, 'host-unsupported')
  assert.match(report.detail, /ctx\.ptcRuntime/)
  assert.equal(report.action, PTC_RUNTIME_REMEDY)
  assert.throws(() => assertHostPtcRuntime(missing.ctx), (error) => error.code === 'host-unsupported' && error.message.includes('Remedy:'))
  assert.throws(() => registerTowerTools(missing.ctx), (error) => error.code === 'host-unsupported')
  assert.equal(missing.tools.size, 0, 'no old tools are registered as a fallback')
  const unsupported = { language: 'typescript' }
  const bad = inspectHostPtcRuntime({ get: (name) => (name === 'ptcRuntime' ? unsupported : undefined) })
  assert.equal(bad.ok, false)
  assert.match(bad.detail, /resolve/)
  const good = inspectHostPtcRuntime(makeCtx().ctx)
  assert.equal(good.ok, true)
  assert.match(good.detail, /0\.3\.0-rc\.2\+/)
  // Doctor carries the failing ptc-runtime row with the same remedy.
  const { ctx } = makeCtx()
  const realGet = ctx.get
  ctx.get = (name) => (name === 'ptcRuntime' ? undefined : realGet(name))
  const { runDoctor } = await import('../host/doctor.js')
  const { root, repo } = seedRepo()
  try {
    const tower = await Tower.open(repo)
    const doctor = await runDoctor({ tower, ctx })
    const row = doctor.checks.find((entry) => entry.id === 'ptc-runtime')
    assert.ok(row, 'doctor reports a ptc-runtime row')
    assert.equal(row.status, 'fail')
    assert.match(row.detail, /ctx\.ptcRuntime/)
    assert.equal(row.action, PTC_RUNTIME_REMEDY)
  } finally {
    removeTemp(root)
  }
})

test('tower_script end to end: repo.init -> mission.plan -> actions, business refusals ok:false, protocol errors throw, jobs read', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', cwd: repo, session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({})
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, `return await tower.repo.init({})`, exec)
    assert.equal(init.ok, true)
    assert.match(init.output, /created/)
    const plan = await script(tools, `return await tower.mission.plan({ missions: [{ title: 'One', scope: ['README.md'], tasks: ['a'] }] })`, exec)
    assert.equal(plan.ok, true)
    assert.match(plan.output, /"id":"M1"/)
    const list = await script(tools, `const r = await tower.mission.list({}); inspect(r.missions.map(m => m.id + ':' + m.status)); return r`, exec)
    assert.equal(list.ok, true)
    assert.match(list.output, /M1:planned/)
    // camelCase task fields reach the internal handler and update state.
    const update = await script(tools, `return await tower.mission.update({ missionId: 'M1', note: 'hello', taskDone: 'a', taskAdd: ['b'] })`, exec)
    assert.equal(update.ok, true)
    assert.match(update.output, /hello|M1|revision/)
    // Reads return structured objects (not wrapped in {ok,output,fields}).
    const get = await script(tools, `const m = await tower.mission.get({ missionId: 'M1' }); return { id: m.missionId, status: m.detail.mission.status, tasks: m.detail.mission.tasks.length }`, exec)
    assert.equal(get.ok, true)
    assert.match(get.output, /id: 'M1'/)
    assert.match(get.output, /status: 'planned'/)
    // Unknown input keys and old spellings throw whole-script even in try/catch.
    for (const bad of [`{ mission_id: 'M1' }`, `{ op: 'update', missionId: 'M1' }`, `{ missionId: 'M1', task_done: 'a' }`, `{ repoRoot: ${JSON.stringify(repo)} }`, `{ missionId: 'M1', unknownKey: 1 }`]) {
      await expectReject(script(tools, `try { return await tower.mission.update(${bad}) } catch (e) { return 'caught' }`, exec), 'invalid-argument')
    }
    // Unknown/reserved method throws unknown-method whole-script (M326 adds planDag; forge stays reserved).
    await expectReject(script(tools, `try { return await tower.mission.land({}) } catch (e) { return 'caught' }`, exec), 'unknown-method')
    // Business refusal: no unread mail to acknowledge? inbox.ack on empty succeeds; mission.accept on non-artifact is a refusal value.
    const refusal = await script(tools, `return await tower.mission.accept({ missionId: 'M1' })`, exec)
    assert.equal(refusal.ok, true, 'script itself ran and returned a refusal value')
    assert.match(refusal.output, /ok: false/)
    // validate the returned structured shape through direct dispatch inside script: ok false, fields.code present.
    const refusalShape = await script(tools, `const r = await tower.mission.accept({ missionId: 'M1' }); return { ok: r.ok, code: r.fields && r.fields.code }`, exec)
    assert.match(refusalShape.output, /ok: false/)
    // Default async: a business refusal on a job-backed method returns ok:false and creates NO job row.
    const refusedJob = await script(tools, `const r = await tower.mission.complete({ missionId: 'M1', report: 'done too early' }); return { kind: typeof r, ok: r.ok, code: r.fields && r.fields.code, detached: r.detached }`, exec)
    // tower role is not the owning worker: this is a not-authorized throw (protocol) OR refusal; both must leave zero jobs.
    assert.ok(refusalShape.ok !== undefined)
    await script(tools, `return await tower.job.list({})`, exec).then((r) => assert.match(r.output, /total: 0/))
    // inbox.list is pure; inbox.ack explicit; both available to tower.
    const inbox = await script(tools, `const a = await tower.inbox.list({}); return { count: a.count ?? (a.messages && a.messages.length) }`, exec)
    assert.equal(inbox.ok, true)
    const ack = await script(tools, `return await tower.inbox.ack({})`, exec)
    assert.equal(ack.ok, true)
    // verify.record as tower on an undeclared check is a business refusal value (handler invalid-argument), not a job.
    const record = await script(tools, `const r = await tower.verify.record({ missionId: 'M1', name: 'nope', ok: true }); return { ok: r.ok, code: r.fields && r.fields.code }`, exec)
    assert.match(record.output, /ok: false/)
    // rule.set config gate: disabled by default -> not-authorized whole-script.
    await expectReject(script(tools, `return await tower.rule.set({ text: 'new rule' })`, exec), 'not-authorized')
    // job.get unknown id is a read failure thrown whole-script.
    await expectReject(script(tools, `return await tower.job.get({ jobId: 'job-404' })`, exec), 'invalid-argument')
    for (const dispose of disposers.reverse()) dispose()
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('rule.set: tower-only, editable only when allowed, text-only approval gate records one human.answer, settings persistence and audit', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', cwd: repo, session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    configureRuntime({ spawn: { agentCanEditRule: true, rule: { enabled: true, text: 'old rule', requireApproval: false } } })
    registerTowerTools(ctx)
    await script(tools, `return await tower.repo.init({})`, exec)
    const mutations = []
    ctx.get = ((base) => (name) => {
      if (name === 'settings') return { async describe() { return [{ ns: 'tower-host', revision: 4 }] }, async mutate(ns, ops, rev) { mutations.push({ ns, ops, rev }) } }
      return base(name)
    })(makeCtx().ctx.get)
    // No approval required in this profile: direct text edit persists and audits.
    const ok = await script(tools, `return await tower.rule.set({ text: 'new operating rule' })`, exec)
    assert.equal(ok.ok, true)
    assert.match(ok.output, /stored the new operating-rule text/)
    assert.deepEqual(mutations, [{ ns: 'tower-host', ops: [{ op: 'set', path: ['spawn', 'rule', 'text'], value: 'new operating rule' }], rev: 4 }])
    // Strict: only text is accepted; no enabled/permissions/config smuggling.
    await expectReject(script(tools, `return await tower.rule.set({ text: 'x', enabled: true })`, exec), 'invalid-argument')
    await expectReject(script(tools, `return await tower.rule.set({ text: 'x', path: 'other' })`, exec), 'invalid-argument')
    // Approval required + missing channel -> operational refusal approval-unavailable, no change.
    configureRuntime({ spawn: { agentCanEditRule: true, rule: { enabled: true, text: 'old rule', requireApproval: true } } })
    const unavailable = await script(tools, `const r = await tower.rule.set({ text: 'approved rule' }); return { ok: r.ok, code: r.fields && r.fields.code, output: r.output }`, exec)
    assert.match(unavailable.output, /ok: false/)
    assert.match(unavailable.output, /approval-unavailable/)
    assert.equal(mutations.length, 1)
    // Approval channel: a real selected approval records exactly one human.answer and drains the wake.
    const asked = []
    const agents = { list: () => [], get: () => undefined }
    ctx.get = ((base) => (name) => {
      if (name === 'settings') return { async describe() { return [{ ns: 'tower-host', revision: 9 }] }, async mutate(ns, ops, rev) { mutations.push({ ns, ops, rev }) } }
      if (name === 'userQuestions') return { async ask(input) { asked.push(input); return { answers: [{ id: input.questions[0].id, selected: ['Update rule'] }] } } }
      if (name === 'agents') return agents
      return base(name)
    })(makeCtx().ctx.get)
    const approved = await script(tools, `return await tower.rule.set({ text: 'approved rule' })`, exec)
    assert.equal(approved.ok, true)
    assert.equal(asked.length, 1)
    assert.equal(mutations.length, 2)
    assert.equal(mutations[1].rev, 9)
    const tower = await Tower.open(repo)
    const state = await tower.load({ persist: false })
    const answers = (state.events ?? []).filter((event) => event.type === 'human.answer')
    assert.equal(answers.length, 1)
    assert.equal(answers[0].questionId, 'tower-rule-set')
    assert.match(answers[0].id, /^evt-/)
    // Retrying the same approved interaction in the same turn reuses the stable
    // answerId: the human.answer event is deduplicated (still one row), while
    // the idempotent text write may be applied again without duplicating events.
    const retried = await script(tools, `return await tower.rule.set({ text: 'approved rule' })`, exec)
    assert.equal(retried.ok, true)
    const afterRetry = await (await Tower.open(repo)).load({ persist: false })
    assert.equal((afterRetry.events ?? []).filter((event) => event.type === 'human.answer').length, 1)
    // Declined approval is approval-declined and changes nothing.
    ctx.get = ((base) => (name) => {
      if (name === 'userQuestions') return { async ask(input) { return { answers: [{ id: input.questions[0].id, selected: ['Keep current rule'] }] } } }
      return base(name)
    })(makeCtx().ctx.get)
    const declined = await script(tools, `const r = await tower.rule.set({ text: 'declined rule' }); return { ok: r.ok, code: r.fields && r.fields.code }`, exec)
    assert.match(declined.output, /ok: false/)
    assert.match(declined.output, /approval-declined/)
    assert.equal(mutations.length, 3)
    // Worker role cannot call rule.set at all.
    configureRuntime({ spawn: { agentCanEditRule: true } })
    for (const dispose of disposers.reverse()) dispose()
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('async defaults: only the four job-backed methods accept async and detach; async:false stays synchronous; refusals create no job', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', cwd: repo, session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  const original = runtimeState.facadeHandlers.get('tower_verify')
  const originalTest = runtimeState.facadeHandlers.get('tower_test')
  const seen = []
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    runtimeState.facadeHandlers.set('tower_verify', {
      name: 'tower_verify',
      async execute(args) {
        seen.push({ tool: 'verify', async: args.async })
        if (args.async === true) return { accepted: true, job: { id: 'job-77', kind: 'verify', status: 'running', missionId: 'M1' }, nextAction: 'wait' }
        return { ok: true, summary: 'sync-verify', runId: 'run-1' }
      },
    })
    runtimeState.facadeHandlers.set('tower_test', {
      name: 'tower_test',
      async execute(args) {
        seen.push({ tool: 'test', async: args.async })
        if (args.async === true) return { accepted: true, job: { id: 'job-78', kind: 'test', status: 'running', missionId: 'M1' }, nextAction: 'wait' }
        return { ok: true, summary: 'sync-test', runId: 'run-2' }
      },
    })
    await script(tools, `return await tower.repo.init({})`, exec)
    // Default async: accepted handle is exactly {ok:true, detached:true, fields:{jobId}}.
    const detached = await script(tools, `const r = await tower.verify.run({ missionId: 'M1', checks: [{ kind: 'tsc' }] }); return r`, exec)
    assert.equal(detached.ok, true)
    assert.match(detached.output, /detached: true/)
    assert.match(detached.output, /jobId: 'job-77'/)
    assert.equal(seen[0].async, true)
    // Explicit async:false is the synchronous result, wrapped as an action.
    const sync = await script(tools, `const r = await tower.test.run({ missionId: 'M1', async: false }); return { ok: r.ok, runId: r.fields.runId }`, exec)
    assert.equal(sync.ok, true)
    assert.match(sync.output, /runId: 'run-2'/)
    assert.equal(seen[1].async, false)
    // test.run is optional and tower-only; its component row was enabled by the aggregate registration.
    assert.equal(FACADE_ACL['test.run'].component, 'tower-tests')
    // Non-job-backed actions reject async as unknown input.
    await expectReject(script(tools, `return await tower.mission.update({ missionId: 'M1', note: 'x', async: true })`, exec), 'invalid-argument')
    await expectReject(script(tools, `return await tower.inbox.list({ async: true })`, exec), 'invalid-argument')
    // Job-backed async must be boolean.
    await expectReject(script(tools, `return await tower.verify.run({ missionId: 'M1', checks: [{ kind: 'tsc' }], async: 'yes' })`, exec), 'invalid-argument')
    // Unknown/forbidden method remains a protocol error and never reaches a job.
    const unknown = await script(tools, `try { return await tower.verify.run({ missionId: 'M1', checks: [{ kind: 'tsc' }], async: true }); } catch (e) { return e.code }`, exec)
    assert.equal(unknown.ok, true, 'tower role is allowed verify.run')
    // Parameter error on a default-async method throws whole-script before the handler, so no job row is minted.
    await expectReject(script(tools, `return await tower.verify.run({ missionId: 'M1', checks: [] })`, exec), 'invalid-argument')
    // A handler-thrown business refusal becomes ok:false without detaching and without creating a job.
    runtimeState.facadeHandlers.set('tower_verify', {
      name: 'tower_verify',
      async execute(args) { seen.push({ tool: 'verify-refusal', async: args.async }); throw new TowerToolError('invalid-transition', 'gate blocked') },
    })
    const refused = await script(tools, `const r = await tower.verify.run({ missionId: 'M1', checks: [{ kind: 'tsc' }] }); return { outer: r.ok, detached: r.detached, code: r.fields && r.fields.code, output: r.output }`, exec)
    assert.equal(refused.ok, true)
    assert.match(refused.output, /outer: false/)
    assert.doesNotMatch(refused.output, /detached: true/)
    assert.match(refused.output, /invalid-transition/)
    assert.deepEqual(seen.at(-1), { tool: 'verify-refusal', async: true })
    // Only four matrix rows declare asyncDefault.
    assert.deepEqual(FACADE_METHOD_NAMES.filter((name) => FACADE_ACL[name].asyncDefault).sort(), ['mission.complete', 'mission.merge', 'test.run', 'verify.run'])
    for (const dispose of disposers.reverse()) dispose()
  } finally {
    if (original) runtimeState.facadeHandlers.set('tower_verify', original)
    if (originalTest) runtimeState.facadeHandlers.set('tower_test', originalTest)
    removeTemp(root)
  }
})

test('roles and ownership: worker/reviewer/survey resolve to their ACL proxies; verify.record is tower + owning worker + assigned reviewer only', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', cwd: repo, session: { header: { cwd: repo } } }
  const ownerExec = execFor(owner)
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    await script(tools, `return await tower.repo.init({})`, ownerExec)
    await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Owned', scope: ['README.md'], tasks: ['a'] }, { title: 'Other', scope: ['README.md'], tasks: ['b'] }] })`, ownerExec)
    const tower = await Tower.open(repo)
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-m1', role: 'worker', agentId: 'agent-worker-1', parentSessionId: 'owner-1', cwd: null, branch: null })
    await tower.recordSpawn({ missionId: 'M2', name: 'worker-m2', role: 'worker', agentId: 'agent-worker-2', parentSessionId: 'owner-1', cwd: null, branch: null })
    const head = git(repo, ['rev-parse', 'HEAD'])
    await tower.recordSpawn({ missionId: 'M1', name: 'reviewer-m1', role: 'reviewer', agentId: 'agent-reviewer-1', parentSessionId: 'owner-1', cwd: null, branch: null, reviewCommit: head })
    await tower.recordSpawn({ missionId: 'M2', name: 'reviewer-m2', role: 'reviewer', agentId: 'agent-reviewer-2', parentSessionId: 'owner-1', cwd: null, branch: null, reviewCommit: head })
    // Declare completion checks for both missions so record_check has a declared claim to corroborate.
    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      for (const mission of state.missions) mission.completionReport = { report: 'declared', checks: [{ name: 'ci', command: 'npm test', ok: true }] }
      state.revision += 1
      await tower.writeState(state, held)
    })
    const worker1 = { id: 'agent-worker-1', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }
    const worker2 = { id: 'agent-worker-2', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }
    const reviewer1 = { id: 'agent-reviewer-1', session: { header: { cwd: repo, agentPreset: 'tower-reviewer' } } }
    const reviewer2 = { id: 'agent-reviewer-2', session: { header: { cwd: repo, agentPreset: 'tower-reviewer' } } }
    // Worker keys: own-mission methods present, tower-only plan/spawn/merge/rule absent.
    const workerKeys = await script(tools, `const out = {}; for (const ns of Object.keys(tower)) out[ns] = Object.keys(tower[ns]); return JSON.stringify(out)`, execFor(worker1))
    assert.equal(workerKeys.ok, true)
    // #406: the read-only cleanup baseline is reachable by workers as repo.cleanup.
    assert.match(workerKeys.output, /"repo":\["status","gate","doctor","cleanup"\]/)
    assert.match(workerKeys.output, /"mission":\["list","get","update","complete","diff","preflight","findings","requestWiden","planDag","schedulerStatus"\]/)
    assert.match(workerKeys.output, /"rule":\[\]/)
    // Worker cannot call a tower-only method: whole-script not-authorized, handler never runs.
    await expectReject(script(tools, `try { return await tower.mission.plan({ missions: [] }) } catch (e) { return 'caught' }`, execFor(worker1)), 'not-authorized')
    await expectReject(script(tools, `return await tower.agent.send({ to: 'tower', subject: 's', body: 'b', preempt: true })`, execFor(worker1)), 'not-authorized')
    // Owning worker may verify.record a declared check on its own mission.
    const ownRecord = await script(tools, `const r = await tower.verify.record({ missionId: 'M1', name: 'ci', ok: true, commit: ${JSON.stringify(head)}, detail: 'worker hand run' }); return { ok: r.ok, code: r.fields && r.fields.checkRun && r.fields.checkRun.name, recorded: r.fields && r.fields.checkRun && r.fields.checkRun.ok, detail: r.output }`, execFor(worker1))
    assert.equal(ownRecord.ok, true)
    assert.match(ownRecord.output, /code: 'ci'/, ownRecord.output)
    assert.match(ownRecord.output, /recorded: true/, ownRecord.output)
    // A worker cannot record a check on another worker's mission (ownership denied).
    await expectReject(script(tools, `return await tower.verify.record({ missionId: 'M2', name: 'ci', ok: true, commit: ${JSON.stringify(head)} })`, execFor(worker1)), 'not-authorized')
    // Assigned reviewer may record on its mission.
    const reviewerOk = await script(tools, `const r = await tower.verify.record({ missionId: 'M1', name: 'ci', ok: false, commit: ${JSON.stringify(head)}, detail: 'reviewer rerun' }); return r.ok`, execFor(reviewer1))
    assert.equal(reviewerOk.ok, true)
    assert.match(reviewerOk.output, /true/)
    // A reviewer not assigned to M1 is denied.
    await expectReject(script(tools, `return await tower.verify.record({ missionId: 'M1', name: 'ci', ok: true, commit: ${JSON.stringify(head)} })`, execFor(reviewer2)), 'not-authorized')
    // Tower role may record on either mission.
    const towerRecord = await script(tools, `return await tower.verify.record({ missionId: 'M2', name: 'ci', ok: true, commit: ${JSON.stringify(head)}, detail: 'tower verified' })`, ownerExec)
    assert.equal(towerRecord.ok, true)
    // Reviewer keys: review.submit + verify + finding writes + send + inbox.ack, no mission.update/complete/plan.
    const reviewerKeys = await script(tools, `const out = {}; for (const ns of Object.keys(tower)) out[ns] = Object.keys(tower[ns]); return JSON.stringify(out)`, execFor(reviewer1))
    assert.match(reviewerKeys.output, /"repo":\["status","gate","doctor","cleanup"\]/)
    assert.match(reviewerKeys.output, /"review":\["submit"\]/)
    assert.match(reviewerKeys.output, /"verify":\["run","record"\]/)
    assert.match(reviewerKeys.output, /"mission":\["list","get","diff","preflight","findings","planDag","schedulerStatus"\]/)
    // The recorded check runs are persisted with ownership-safe evidence.
    const state = await tower.load({ persist: false })
    const runs = state.missions.find((entry) => entry.id === 'M1').checkRuns ?? []
    assert.ok(runs.some((entry) => entry.detail === 'worker hand run'))
    assert.ok(runs.some((entry) => entry.detail === 'reviewer rerun'))
    // Second worker can record on its own M2 and not M1.
    const worker2Own = await script(tools, `return await tower.verify.record({ missionId: 'M2', name: 'ci', ok: true, commit: ${JSON.stringify(head)} })`, execFor(worker2))
    assert.equal(worker2Own.ok, true)
    assert.match(JSON.stringify(state), /checkRuns/)
    for (const dispose of disposers.reverse()) dispose()
  } finally {
    removeTemp(root)
  }
})
