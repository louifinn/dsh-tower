import './helpers/ptc-stub.mjs'
// #271: the opt-in per-call timing envelope. Proves the disabled default is
// byte-identical, that an enabled call adds exactly one `timing` key, that a
// refused call is timed without changing its code or message, that the guard
// and the directly registered tower_mode share the wrapper, and that nothing is
// persisted. Run with: node --test "tests/*.test.mjs"
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { removeTemp } from './helpers/cleanup.mjs'

// index.js reads the mode store at import time; isolate it before the import.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-timing-'))
process.env.DSH_HOME = home
test.after(() => removeTemp(home))

const { apply } = await import('./helpers/legacy-registry.mjs')
const { registerTowerTools } = await import('./helpers/legacy-registry.mjs')
const { configureTiming, timingEnvelope, withTiming, __testResetTiming } = await import('../host/tool-timing.js')
const { SCHEMAS, timingEnvelopeSchema } = await import('../domain/contracts/outputs.js')
const { DEFAULT_DENY_TOOLS } = await import('../domain/deny-owners.js')
const { validateJsonSchema } = await import('./schema-validator.mjs')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-timing-repo-'))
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

/** The define()-path mock context (no exposure gate, as in tool-schemas). */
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

/** The apply()-path mock context, including guards and the /tower command. */
function makePluginCtx() {
  const tools = new Map()
  const guards = []
  const commands = new Map()
  const effects = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    get() {
      return undefined
    },
    provide(name, value) {
      ctx[name] = value
      const dispose = () => {
        delete ctx[name]
      }
      effects.push(dispose)
      return dispose
    },
    inject(_deps, callback) {
      callback(ctx)
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    systemPrompt: { section() {} },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
    skills: {
      registerProvider() {
        return () => {}
      },
    },
  }
  return { ctx, tools, guards, commands }
}

function makeAgent(id, cwd = os.tmpdir()) {
  return { id, ...(cwd ? { session: { header: { cwd } } } : {}), steer() {} }
}

const towerExec = { agent: { id: 'tower-agent' } }

function assertEnvelope(timing, where) {
  assert.ok(timing && typeof timing === 'object', `${where}: timing must be an object`)
  assert.deepEqual(Object.keys(timing).sort(), ['completedAt', 'durationMs', 'requestedAt'], `${where}: exact key set`)
  assert.equal(Number.isInteger(timing.requestedAt), true, `${where}: requestedAt is an integer`)
  assert.equal(Number.isInteger(timing.completedAt), true, `${where}: completedAt is an integer`)
  assert.equal(Number.isInteger(timing.durationMs), true, `${where}: durationMs is an integer`)
  assert.ok(timing.completedAt >= timing.requestedAt, `${where}: completedAt >= requestedAt`)
  assert.equal(timing.durationMs, timing.completedAt - timing.requestedAt, `${where}: durationMs is the difference`)
}

async function captureRefusal(promise) {
  try {
    await promise
  } catch (error) {
    return error
  }
  assert.fail('the call was expected to refuse')
}

test.beforeEach(() => __testResetTiming())

test('enabled: a define() result carries exactly one envelope and no field changes', async () => {
  const { root, repo } = makeRepo()
  try {
    const { ctx, tools } = makeToolCtx()
    registerTowerTools(ctx)
    withRepoRootCwd(tools)
    configureTiming({ diagnostics: { timing: true } })
    const initTool = tools.get('tower_init')
    const initial = await initTool.execute({ repoRoot: repo }, towerExec)
    assertEnvelope(initial.timing, 'tower_init')
    assert.deepEqual(validateJsonSchema(initTool.output.schema, initial), [], 'the declared contract accepts the envelope')

    // A read-only call is deterministic, so the disabled and enabled runs must
    // differ by exactly the one added key.
    const listTool = tools.get('tower_finding')
    configureTiming({ diagnostics: { timing: false } })
    const plain = await listTool.execute({ op: 'list', repoRoot: repo }, towerExec)
    assert.equal(Object.hasOwn(plain, 'timing'), false, 'disabled adds no key')
    configureTiming({ diagnostics: { timing: true } })
    const timed = await listTool.execute({ op: 'list', repoRoot: repo }, towerExec)
    assertEnvelope(timed.timing, 'tower_finding')
    const { timing, ...rest } = timed
    assert.deepEqual(rest, plain, 'every pre-existing field is untouched')
    assert.deepEqual(validateJsonSchema(listTool.output.schema, timed), [], 'the envelope is a declared property')
  } finally {
    removeTemp(root)
  }
})

test('the contract declares the one shared envelope, not additionalProperties', () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    assert.equal(schema.properties.timing, timingEnvelopeSchema, `${name} references the shared envelope schema`)
  }
  assert.deepEqual(Object.keys(timingEnvelopeSchema.properties).sort(), ['completedAt', 'durationMs', 'requestedAt'])
  assert.deepEqual([...timingEnvelopeSchema.required].sort(), ['completedAt', 'durationMs', 'requestedAt'])
})

test('disabled is the default: a real call has no timing key at all', async () => {
  const { root, repo } = makeRepo()
  try {
    const { ctx, tools } = makeToolCtx()
    registerTowerTools(ctx)
    withRepoRootCwd(tools)
    const tool = tools.get('tower_init')
    const value = await tool.execute({ repoRoot: repo }, towerExec)
    assert.equal(Object.hasOwn(value, 'timing'), false, 'diagnostics.timing defaults to off')
    assert.equal(JSON.stringify(value).includes('"timing"'), false, 'not even the key name appears')
    assert.deepEqual(validateJsonSchema(tool.output.schema, value), [], 'the schema still accepts the plain result')
  } finally {
    removeTemp(root)
  }
})

test('a refused define() call is timed and keeps its code and message', async () => {
  const { ctx, tools } = makeToolCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const tool = tools.get('tower_mission')

  configureTiming({ diagnostics: { timing: false } })
  const plain = await captureRefusal(tool.execute({}, towerExec))
  configureTiming({ diagnostics: { timing: true } })
  const timed = await captureRefusal(tool.execute({}, towerExec))

  assert.equal(timed.code, plain.code, 'refusal code is byte-identical')
  assert.equal(timed.message, plain.message, 'refusal message is byte-identical')
  assert.equal(Object.hasOwn(plain, 'timing'), false, 'a disabled refusal carries no envelope')
  assertEnvelope(timed.timing, 'refused tower_mission')
  assert.equal(timed.timing.requestedAt > 0, true)
})

test('tower_mode is timed through its direct registration', async () => {
  const { ctx, tools } = makePluginCtx()
  apply(ctx, { diagnostics: { timing: true } })
  withRepoRootCwd(tools)
  const tool = tools.get('tower_mode')
  assert.equal(tool.output.schema.properties.timing, timingEnvelopeSchema, 'the inline schema declares the same envelope')
  const agent = makeAgent('agent-timing')
  const value = await tool.execute({}, { agent })
  assertEnvelope(value.timing, 'tower_mode')
  assert.equal(value.mode, 'off')
  assert.deepEqual(validateJsonSchema(tool.output.schema, value), [], 'tower_mode output stays schema-valid')
})

test('a guard denial is timed and the disabled reason is byte-identical', async () => {
  const { ctx, guards, commands } = makePluginCtx()
  apply(ctx, { diagnostics: { timing: true } })
  const agent = makeAgent('agent-guard-timing')
  const command = commands.get('tower')
  assert.ok(command, 'the /tower command is registered')
  await command.handler({ agent, rawInput: '', attachments: [] })

  const guard = guards[0]
  const denied = DEFAULT_DENY_TOOLS[0]
  const timed = guard({ agent, name: denied, arguments: {} })
  assert.equal(typeof timed, 'string')
  const match = timed.match(/^(.*) \[timing: (\{.*\})\]$/s)
  assert.ok(match, `the denial names the envelope: ${timed}`)
  assertEnvelope(JSON.parse(match[2]), 'guard denial')
  assert.match(match[1], /tower mode/, 'the original reason survives verbatim as the prefix')

  configureTiming({ diagnostics: { timing: false } })
  const plain = guard({ agent, name: denied, arguments: {} })
  assert.equal(plain, match[1], 'disabled guard reason is unchanged to the byte')
  assert.equal(guard({ agent, name: 'tower_plan', arguments: {} }), undefined, 'an allowed call stays undefined')
})

test('#232 N232.2: a backwards clock never makes the envelope go negative', () => {
  // `durationMs` is documented (docs/reference/config.md) and asserted above
  // (`assertEnvelope`) as exactly `completedAt - requestedAt`. A clock that
  // steps backwards between the two reads used to clamp only `durationMs`,
  // leaving `completedAt < requestedAt` and breaking that identity. Clamp the
  // endpoint instead, so the documented difference is the only shape emitted.
  const backwards = timingEnvelope(1000, 400)
  assert.deepEqual(backwards, { requestedAt: 1000, completedAt: 1000, durationMs: 0 }, 'the endpoint clamps up to requestedAt')
  const forwards = timingEnvelope(1000, 1750)
  assert.deepEqual(forwards, { requestedAt: 1000, completedAt: 1750, durationMs: 750 }, 'a normal clock keeps its exact difference')
  assertEnvelope(backwards, 'backwards clock')
  assertEnvelope(forwards, 'forwards clock')
})

test('#232 N232.3: diagnostics.timing refuses a non-object tool result', async () => {
  // The two documented `TypeError` refusals are contract bugs, not cases to
  // absorb: a timing envelope must never silently disappear or overwrite data.
  await assert.rejects(
    withTiming(true, () => 'a string result'),
    /#271: diagnostics\.timing needs an object tool result; this tool returned a non-object value/,
  )
  await assert.rejects(
    withTiming(true, () => [1, 2, 3]),
    /#271: diagnostics\.timing needs an object tool result/,
  )
})

test('#232 N232.3: diagnostics.timing refuses to replace an existing timing field', async () => {
  await assert.rejects(
    withTiming(true, () => ({ ok: true, timing: { requestedAt: 1, completedAt: 2, durationMs: 1 } })),
    /#271: tool result already carries a "timing" field; diagnostics\.timing refuses to replace it/,
  )
  // Disabled stays an exact pass-through of the same object, refusals included.
  const payload = { ok: true, timing: { requestedAt: 1, completedAt: 2, durationMs: 1 } }
  assert.equal(await withTiming(false, () => payload), payload, 'disabled returns the same object untouched')
})

test('a timed call persists nothing: state bytes and activity lines stay equal', async () => {
  const { root, repo } = makeRepo()
  try {
    const { ctx, tools } = makeToolCtx()
    registerTowerTools(ctx)
    withRepoRootCwd(tools)
    configureTiming({ diagnostics: { timing: true } })
    await tools.get('tower_init').execute({ repoRoot: repo }, towerExec)

    const dir = path.join(repo, '.git', 'dsh-tower')
    const stateFile = path.join(dir, 'state.json')
    const activityFile = path.join(dir, 'activity.jsonl')
    const before = fs.readFileSync(stateFile)
    const activityBefore = fs.existsSync(activityFile) ? fs.readFileSync(activityFile, 'utf8').split('\n').length : 0

    const inspected = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, towerExec)
    assertEnvelope(inspected.timing, 'tower_inspect')

    assert.deepEqual(fs.readFileSync(stateFile), before, 'state.json bytes are unchanged')
    const activityAfter = fs.existsSync(activityFile) ? fs.readFileSync(activityFile, 'utf8').split('\n').length : 0
    assert.equal(activityAfter, activityBefore, 'the activity log did not grow')
    assert.equal(before.includes(Buffer.from('"timing"')), false, 'the envelope never reached state')
    if (activityBefore > 0) {
      assert.equal(fs.readFileSync(activityFile, 'utf8').includes('"timing"'), false, 'the envelope never reached activity')
    }
  } finally {
    removeTemp(root)
  }
})
