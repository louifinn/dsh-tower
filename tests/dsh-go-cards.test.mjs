// ADR 0023 / #360: DSH Go native tool cards (`output.presentationMeta`).
// Deterministic, I/O-free builder fixtures for the two live 3.0 card tools
// (`tower_mode` and `tower_script`), budget/hostile-input/fallback proofs,
// validator tests and the real registration wiring (define() + the direct
// tower_mode registration). Retired 2.x tool names return no card and no
// metadata (#391, ADR 0025/0026).
// Run with: node --test tests/dsh-go-cards.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DSH_GO_TOOL_CARD_FACADE_TOOLS,
  DSH_GO_TOOL_CARD_MAX_BYTES,
  DSH_GO_TOOL_CARD_MAX_DEPTH,
  DSH_GO_TOOL_CARD_MAX_NODES,
  DSH_GO_TOOL_CARD_META_KEY,
  DSH_GO_TOOL_CARD_TOOLS,
  attachDshGoCard,
  buildDshGoToolView,
  isDshGoToolCardTool,
  validateDshGoToolView,
} from '../domain/dsh-go-cards.js'
import { apply } from '../index.js'
import { registerAllCapabilities } from '../host/tool-registry.js'

const LIVE_TOOLS = ['tower_mode', 'tower_script']
const RETIRED_TOOLS = [
  'tower_init', 'tower_inspect', 'tower_plan', 'tower_spawn', 'tower_mission',
  'tower_review', 'tower_verify', 'tower_test', 'tower_complete', 'tower_merge', 'tower_wait',
]
const UNSELECTED = [
  'tower_batch', 'tower_finding', 'tower_import', 'tower_inbox', 'tower_interrupt', 'tower_rebase',
  'tower_recover', 'tower_reload', 'tower_resource', 'tower_send', 'tower_teardown',
]
const ALLOWED_TYPES = new Set(['stack', 'row', 'text', 'metric', 'list', 'keyValue', 'callout'])
const MAX_BYTES = DSH_GO_TOOL_CARD_MAX_BYTES

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const entry of Object.values(value)) deepFreeze(entry)
  }
  return value
}
function nodes(view, type) {
  const out = []
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk)
    if (!node || typeof node !== 'object') return
    if (node.type === type) out.push(node)
    Object.values(node).forEach(walk)
  }
  walk(view)
  return out
}
function metricMap(view) {
  return Object.fromEntries(nodes(view, 'metric').map((entry) => [entry.label, entry.value]))
}
function kvMap(view) {
  const table = nodes(view, 'keyValue')[0]
  return Object.fromEntries((table?.items ?? []).map((item) => [item.label, item.value]))
}
function listItems(view) {
  return nodes(view, 'list')[0]?.items ?? []
}
function codePoints(text) {
  return Array.from(text).length
}
function bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Independent test-side re-check of the published tool-card protocol. */
function assertValidCard(view, label) {
  assert.ok(view && typeof view === 'object' && !Array.isArray(view), `${label}: view must be an object`)
  assert.equal(view.type, 'stack', `${label}: root must be a stack`)
  let count = 0
  const active = new Set()
  const primitive = (value) => {
    if (typeof value === 'string' || typeof value === 'boolean') return true
    return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
  }
  const checkJson = (value, path) => {
    assert.ok(primitive(value), `${label} ${path}: must be a JSON primitive`)
  }
  const walk = (node, depth, path) => {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${label} ${path}: plain node required`)
    const proto = Object.getPrototypeOf(node)
    assert.ok(proto === Object.prototype || proto === null, `${label} ${path}: plain object required`)
    assert.equal(active.has(node), false, `${label} ${path}: cycle`)
    active.add(node)
    assert.equal(typeof node.type, 'string', `${label} ${path}: component type`)
    assert.ok(ALLOWED_TYPES.has(node.type), `${label} ${path}: non-v1 tool-card type ${node.type}`)
    assert.ok(depth <= DSH_GO_TOOL_CARD_MAX_DEPTH, `${label} ${path}: depth ${depth}`)
    count += 1
    assert.ok(count <= DSH_GO_TOOL_CARD_MAX_NODES, `${label}: node budget`)
    assert.equal(Object.hasOwn(node, 'v') && node.v !== 1, false, `${label} ${path}: v2 node`)
    for (const forbidden of ['actions', 'options', 'confirm', 'inputs', 'on', 'action', '$', 'style', 'accent']) {
      assert.equal(Object.hasOwn(node, forbidden), false, `${label} ${path}: forbidden property ${forbidden}`)
    }
    assert.equal(Object.getOwnPropertySymbols(node).length, 0, `${label} ${path}: symbol keys`)
    if (node.title !== undefined) {
      assert.equal(typeof node.title, 'string')
      assert.ok(codePoints(node.title) >= 1 && codePoints(node.title) <= 80, `${label}: title bound`)
      assert.equal(depth, 1, `${label}: title belongs on root`)
    }
    if (node.type === 'stack' || node.type === 'row') {
      assert.ok(Array.isArray(node.children) && node.children.length >= 1 && node.children.length <= 16)
      node.children.forEach((child, index) => walk(child, depth + 1, `${path}.children[${index}]`))
    } else if (node.type === 'metric') {
      assert.equal(typeof node.label, 'string')
      assert.ok(codePoints(node.label) >= 1 && codePoints(node.label) <= 200)
      assert.ok(primitive(node.value), `${label} ${path}: metric value primitive`)
    } else if (node.type === 'list') {
      assert.ok(Array.isArray(node.items) && node.items.length <= 50)
      for (const [index, item] of node.items.entries()) {
        assert.ok(item && typeof item === 'object' && !Array.isArray(item), `${label} ${path}.items[${index}]`)
        assert.equal(Object.hasOwn(item, 'action'), false, `${label}: clickable list item`)
        assert.ok(typeof item.title === 'string' && item.title.length <= 200)
        for (const key of ['subtitle', 'trailing']) {
          if (item[key] !== undefined) assert.ok(typeof item[key] === 'string' && item[key].length <= 200)
        }
        for (const key of Object.keys(item)) assert.ok(['title', 'subtitle', 'trailing', 'icon', 'tone'].includes(key))
      }
    } else if (node.type === 'keyValue') {
      assert.ok(Array.isArray(node.items) && node.items.length <= 24)
      for (const item of node.items) {
        assert.ok(item && typeof item === 'object' && !Array.isArray(item))
        assert.equal(typeof item.label, 'string')
        checkJson(item.value, `${path}.items.${item.label}`)
        for (const key of Object.keys(item)) assert.ok(['label', 'value', 'tone'].includes(key))
      }
    } else if (node.type === 'text' || node.type === 'callout') {
      checkJson(node.text, `${path}.text`)
    }
    active.delete(node)
  }
  walk(view, 1, '$')
  const json = JSON.stringify(view)
  assert.ok(bytes(view) <= MAX_BYTES, `${label}: ${bytes(view)} bytes over ${MAX_BYTES}`)
  assert.deepEqual(JSON.parse(json), view, `${label}: lossless JSON round-trip`)
  assert.equal(json.includes('"$":'), false, `${label}: no data bindings`)
  assert.equal(validateDshGoToolView(view).ok, true, `${label}: exported validator rejects its own builder output`)
}

function expectCard(tool, fixture, expected) {
  const view = buildDshGoToolView(tool, fixture.args ?? {}, fixture.value)
  assert.ok(view, `${tool}: expected a card`)
  assertValidCard(view, tool)
  assert.equal(view.title, expected.title, `${tool}: title`)
  assert.deepEqual(metricMap(view), expected.metrics, `${tool}: metric map`)
  if (expected.kv !== undefined) assert.deepEqual(kvMap(view), expected.kv, `${tool}: keyValue map`)
  if (expected.noKv) assert.equal(nodes(view, 'keyValue').length, 0, `${tool}: unexpected keyValue detail`)
  if (expected.items !== undefined) assert.deepEqual(listItems(view), expected.items, `${tool}: list items`)
  if (expected.noList) assert.equal(nodes(view, 'list').length, 0, `${tool}: unexpected list`)
  for (const [kind, limit] of [['metric', 4], ['list', 1], ['keyValue', 1]]) {
    assert.ok(nodes(view, kind).length <= limit, `${tool}: too many ${kind} nodes`)
    if (kind === 'metric') assert.ok(nodes(view, 'row')[0].children.length >= 2 && nodes(view, 'row')[0].children.length <= 4)
  }
  return view
}

const FIXTURES = {
  tower_mode: {
    args: {},
    value: {
      mode: 'on', agentId: 'tower-agent', allowAgentControl: false,
      deniedWhileActive: ['create_goal', 'todo_write', 'spawn_teammate'],
      persistedAt: 'C:\\Users\\secret\\tower-mode\\modes.json', modeStore: { file: 'C:\\secret\\modes.json' },
      pluginVersion: '3.0.0-rc.1', hotReload: { available: false, secret: 'SECRET_HOT' },
      planMode: { available: true, active: false, pending: null }, ralph: { policy: 'warn', detail: 'SECRET_RALPH' },
      baseBranch: 'release/3.0.0', lastDisclosure: 'SECRET_DISCLOSURE',
      workspaceLock: { enabled: true, held: true, commonDir: 'C:\\secret\\repo\\.git', self: true, stale: false, holder: 'token-123' },
    },
  },
  tower_script: {
    args: { code: 'SECRET_CODE()' },
    value: {
      ok: true,
      output: '3 missions listed\n',
      detached: true,
      code: 'SECRET_CODE',
      nextAction: 'SECRET_NEXT',
      raw: 'SECRET_RAW_OUTPUT',
      payload: { secret: 'SECRET_PAYLOAD' },
    },
  },
}

const FORBIDDEN = [
  'SECRET_HOT', 'SECRET_RALPH', 'SECRET_DISCLOSURE', 'token-123', 'C:\\', '/Users/',
  'SECRET_CODE', 'SECRET_NEXT', 'SECRET_RAW_OUTPUT', 'SECRET_PAYLOAD', 'SECRET_DETAIL',
  'SECRET_SYSTEM', 'SECRET_INSTRUCTIONS', 'SECRET_STDOUT', 'SECRET_STDERR', 'SECRET_RAW',
  'SECRET_REPORT', 'SECRET_WARNING', 'SECRET_NOTE', 'SECRET_TASK', 'SECRET_REQUIREMENT',
  'SECRET_REQUEST', 'SECRET_TITLE', 'SECRET_OWNER', 'SECRET_MODE', 'SECRET_ACTIVITY',
  'SECRET_SNAPSHOT', 'SECRET_BASE', 'SECRET_ROSTER', 'SECRET_CHECK', 'SECRET_WARNING_MESSAGE',
  'SECRET_MISSING_PATH', 'SECRET_COMMIT_MESSAGE', 'SECRET_PATCH', 'SECRET_PARENT',
]

test('live card tool set is exactly tower_mode and tower_script; retired names are not selectable', () => {
  assert.deepEqual(DSH_GO_TOOL_CARD_TOOLS, ['tower_mode'])
  assert.deepEqual(DSH_GO_TOOL_CARD_FACADE_TOOLS, ['tower_script'])
  assert.equal(Object.isFrozen(DSH_GO_TOOL_CARD_TOOLS), true)
  assert.equal(Object.isFrozen(DSH_GO_TOOL_CARD_FACADE_TOOLS), true)
  assert.equal(new Set([...DSH_GO_TOOL_CARD_TOOLS, ...DSH_GO_TOOL_CARD_FACADE_TOOLS]).size, 2)
  for (const name of LIVE_TOOLS) assert.equal(isDshGoToolCardTool(name), true, name)
  for (const name of [...RETIRED_TOOLS, ...UNSELECTED]) {
    assert.equal(isDshGoToolCardTool(name), false, name)
    assert.equal(buildDshGoToolView(name, {}, { ok: true, mode: 'on', output: 'ok', revision: 1 }), null, name)
  }
  for (const name of RETIRED_TOOLS) {
    assert.equal(buildDshGoToolView(name, FIXTURES.tower_mode.args, FIXTURES.tower_mode.value), null, `${name}: mode shape`)
    assert.equal(buildDshGoToolView(name, FIXTURES.tower_script.args, FIXTURES.tower_script.value), null, `${name}: script shape`)
  }
  for (const bad of [undefined, null, 42, {}, [], () => {}]) assert.equal(isDshGoToolCardTool(bad), false)
  for (const bad of [undefined, null, 42, {}, []]) assert.equal(buildDshGoToolView(bad, {}, {}), null)
})

test('retired 2.x tool names produce no card metadata and never invoke a builder', () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  for (const name of RETIRED_TOOLS) {
    const output = { schema, render }
    let calls = 0
    const attached = attachDshGoCard(output, name, () => {
      calls += 1
      return FIXTURES.tower_mode.value
    })
    assert.equal(attached, output, `${name}: retired tool output is the same object`)
    assert.equal(calls, 0, `${name}: no builder runs for a retired tool`)
    assert.equal(Object.hasOwn(attached, 'presentationMeta'), false, `${name}: no presentationMeta`)
    const plain = attachDshGoCard(output, name)
    assert.equal(plain, output, `${name}: default attachment is a no-op`)
    assert.equal(Object.hasOwn(plain, 'presentationMeta'), false)
  }
})

test('tower_mode: bounded summary fields and no paths', () => {
  const mode = expectCard('tower_mode', FIXTURES.tower_mode, {
    title: 'tower_mode · on',
    metrics: { mode: 'on', pluginVersion: '3.0.0-rc.1', allowAgentControl: false, denied: 3 },
    kv: { workspace: 'held' },
  })
  assert.doesNotMatch(JSON.stringify(mode), /SECRET_|token-123|C:\\\\|persistedAt|modes\.json/)
  const enter = { ok: true, action: 'enter', mode: 'on', changed: true, changedBy: 'agent', reason: 'SECRET_REASON', goalNote: 'SECRET_GOAL', persisted: true }
  expectCard('tower_mode', { args: {}, value: enter }, {
    title: 'tower_mode · on', metrics: { mode: 'on', action: 'enter', changed: true, ok: true }, noKv: true,
  })
  const takeover = { ok: true, action: 'takeover', approved: true, transferred: false, alreadyOwner: true, owner: 'agent:SECRET_OWNER', unreadMessages: 2, reason: 'SECRET_REASON', mode: 'on' }
  expectCard('tower_mode', { args: {}, value: takeover }, {
    title: 'tower_mode · on', metrics: { mode: 'on', action: 'takeover', ownership: 'alreadyOwner', ok: true }, kv: { unread: 2 },
  })
  // The version token is clipped to the card bound without splitting code points.
  const version = 'v'.repeat(50)
  const clipped = expectCard('tower_mode', { args: {}, value: { mode: 'on', pluginVersion: version } }, {
    title: 'tower_mode · on', metrics: { mode: 'on', pluginVersion: `${'v'.repeat(23)}\u2026` }, noKv: true,
  })
  assert.equal(codePoints(metricMap(clipped).pluginVersion), 24)
  assert.equal(JSON.stringify(clipped).includes(version), false)
  for (const value of [null, undefined, 'on', 42, {}, { mode: 'bogus' }, { mode: 'on', pluginVersion: 42 }]) {
    assert.equal(buildDshGoToolView('tower_mode', {}, value), null)
  }
})

test('tower_script: bounded ok/error/detached summary and clipped output preview', () => {
  const base = expectCard('tower_script', FIXTURES.tower_script, {
    title: 'tower_script · ok',
    metrics: { ok: true, chars: FIXTURES.tower_script.value.output.length, detached: true },
    kv: { output: '3 missions listed' },
    noList: true,
  })
  assert.doesNotMatch(JSON.stringify(base), /SECRET_CODE|SECRET_NEXT|SECRET_RAW_OUTPUT|SECRET_PAYLOAD/)
  const failed = expectCard('tower_script', {
    args: { code: 'SECRET_CODE()' },
    value: { ok: false, output: 'timeout: budget exceeded', error: { kind: 'timeout', message: 'SECRET_DETAIL' }, detached: false },
  }, {
    title: 'tower_script · failed',
    metrics: { ok: false, chars: 'timeout: budget exceeded'.length, detached: false, error: 'timeout' },
    kv: { output: 'timeout: budget exceeded' },
    noList: true,
  })
  assert.doesNotMatch(JSON.stringify(failed), /SECRET_CODE|SECRET_DETAIL|budget exceeded.*budget exceeded/)
  const output = 'line one\nline two\t\n'
  const cleaned = expectCard('tower_script', { args: {}, value: { ok: true, output } }, {
    title: 'tower_script · ok',
    metrics: { ok: true, chars: output.length },
    kv: { output: 'line one line two' },
    noList: true,
  })
  assert.equal(JSON.stringify(cleaned).includes('\\n'), false)
  // A huge output is bounded by the shared keyValue token clip (64 code points) and never echoed.
  const huge = 'x'.repeat(5000) + '\ud83d\ude80'
  const hugeView = buildDshGoToolView('tower_script', { code: 'SECRET_CODE()' }, { ok: true, output: huge })
  assertValidCard(hugeView, 'tower_script huge')
  assert.ok(bytes(hugeView) <= MAX_BYTES)
  assert.equal(metricMap(hugeView).chars, huge.length)
  const preview = kvMap(hugeView).output
  assert.equal(codePoints(preview), 64)
  assert.equal(preview.endsWith('\u2026'), true)
  assert.equal(JSON.stringify(hugeView).includes('x'.repeat(1000)), false)
  assert.doesNotMatch(JSON.stringify(hugeView), /SECRET_CODE/)
  // Surrogate pairs are clipped by code point, never split.
  const emoji = '\ud83d\ude80'.repeat(300)
  const emojiView = buildDshGoToolView('tower_script', {}, { ok: false, output: emoji, error: { kind: '/secret/raw', message: 'SECRET_DETAIL' } })
  assertValidCard(emojiView, 'tower_script emoji')
  assert.equal(codePoints(kvMap(emojiView).output), 64)
  assert.equal(kvMap(emojiView).output.endsWith('\ud83d\ude80\u2026'), true)
  assert.doesNotMatch(JSON.stringify(emojiView), /secret|raw|SECRET_DETAIL/)
  // An empty output still yields a bounded zero-character summary with no preview row.
  const empty = buildDshGoToolView('tower_script', {}, { ok: true, output: '' })
  assertValidCard(empty, 'tower_script empty')
  assert.deepEqual(metricMap(empty), { ok: true, chars: 0 })
  assert.equal(kvMap(empty).output, undefined)
  // Malformed or summary-less shapes build no view.
  for (const value of [null, undefined, 'text', 42, {}, { ok: true }, { ok: true, output: 42 }, { output: 'only a preview' }]) {
    assert.equal(buildDshGoToolView('tower_script', {}, value), null)
  }
})

test('every live fixture round-trips with no hidden prose, path or secret leak', () => {
  for (const tool of LIVE_TOOLS) {
    const fixture = FIXTURES[tool]
    const frozen = deepFreeze(structuredClone(fixture))
    const before = JSON.stringify(frozen)
    const view = buildDshGoToolView(tool, frozen.args, frozen.value)
    assertValidCard(view, tool)
    assert.equal(JSON.stringify(frozen), before, `${tool}: builder mutated args/value`)
    const json = JSON.stringify(view)
    for (const marker of FORBIDDEN) assert.equal(json.includes(marker), false, `${tool}: leaked ${marker}`)
    assert.doesNotMatch(json, /"instructions"|"prompt"|"stdout"|"stderr"|"raw"|"notes"|"report"/)
  }
})

test('malformed, hostile, circular and throwing inputs never throw or escape bounds', () => {
  const boom = () => { throw new Error('SECRET_BOOM') }
  const throwingGetter = {}
  for (const key of ['mode', 'ok', 'output', 'error', 'detached', 'pluginVersion', 'action', 'changed', 'allowAgentControl', 'deniedWhileActive', 'workspaceLock', 'unreadMessages']) {
    Object.defineProperty(throwingGetter, key, { enumerable: true, get: boom })
  }
  const hostileProxy = new Proxy({}, { get: boom, getOwnPropertyDescriptor: boom, ownKeys: boom, getPrototypeOf: boom })
  const circular = { ok: true, output: 'circular' }
  circular.self = circular
  const odd = JSON.parse('{"__proto__":{"mode":"on","ok":true},"constructor":"SECRET_CONSTRUCTOR","prototype":{"x":1}}')
  const hostileValues = [
    null, undefined, 0, 42, NaN, Infinity, -Infinity, 10n, 'text', '', [], [{}], true, Symbol('x'), () => {},
    throwingGetter, hostileProxy, circular, odd,
    { mode: 'on', pluginVersion: 42n, action: 1n, allowAgentControl: 'yes', deniedWhileActive: 'nope', __proto__: { mode: 'off' } },
    { ok: true, output: 'preview', error: { kind: boom, message: 'SECRET' }, detached: 'yes', extra: 'SECRET' },
    { ok: true, output: 'x'.repeat(20000), error: { kind: 'boom', message: 'SECRET_DETAIL' } },
    { ok: true, output: '/secret/absolute/path', error: { kind: '/secret/raw', message: 'SECRET' } },
    { mode: 'on', workspaceLock: { held: true, path: '/secret/raw' }, deniedWhileActive: new Array(1000).fill('x') },
  ]
  const hostileArgs = [null, undefined, 'x', 42, [], {}, throwingGetter, hostileProxy]
  for (const tool of LIVE_TOOLS) {
    const fixture = FIXTURES[tool]
    for (const value of hostileValues) {
      let result
      assert.doesNotThrow(() => { result = buildDshGoToolView(tool, fixture.args, value) }, `${tool}: hostile value threw`)
      assert.ok(result === null || typeof result === 'object', `${tool}: result must be view or null`)
      if (result !== null) assertValidCard(result, `${tool} hostile`)
    }
    for (const args of hostileArgs) {
      let result
      assert.doesNotThrow(() => { result = buildDshGoToolView(tool, args, structuredClone(fixture.value)) }, `${tool}: hostile args threw`)
      if (result !== null) assertValidCard(result, `${tool} hostile args`)
    }
  }
  const pathView = buildDshGoToolView('tower_script', {}, { ok: false, output: '/secret/raw', error: { kind: '/secret/raw' } })
  assertValidCard(pathView, 'script path-shaped path')
  assert.doesNotMatch(JSON.stringify(pathView), /secret|raw/)
  assert.equal(kvMap(pathView).output, undefined)
})

test('the exported validator rejects invalid, non-v1, over-budget and cyclic views', () => {
  const valid = buildDshGoToolView('tower_mode', FIXTURES.tower_mode.args, FIXTURES.tower_mode.value)
  assert.deepEqual(validateDshGoToolView(valid), { ok: true, errors: [] })
  const metric = { type: 'metric', label: 'ok', value: true }
  const nested = (depth) => depth <= 1 ? { type: 'stack', title: 'x', children: [metric, metric] } : { type: 'stack', title: 'x', children: [nested(depth - 1)] }
  const manyChildren = { type: 'stack', title: 'many', children: Array.from({ length: 3 }, () => ({ type: 'row', children: Array.from({ length: 16 }, () => ({ ...metric })) })) }
  const big = { type: 'stack', title: 'big', children: [{ type: 'row', children: [metric, metric] }, { type: 'keyValue', items: Array.from({ length: 24 }, () => ({ label: 'l'.repeat(200), value: 'v'.repeat(200) })) }] }
  const cyclic = { type: 'stack', title: 'cycle', children: [metric, metric] }
  cyclic.children.push(cyclic)
  const boom = () => { throw new Error('SECRET_BOOM') }
  const throwing = new Proxy({}, { getOwnPropertyNames: boom, getPrototypeOf: boom, getOwnPropertySymbols: boom })
  const invalid = [
    ['null', null], ['array', []], ['string', 'stack'], ['wrong root', { type: 'row', children: [metric] }],
    ['empty stack', { type: 'stack', title: 'x', children: [] }],
    ['v2 root', { ...nested(1), v: 2 }],
    ['v2 node', { type: 'stack', title: 'x', children: [metric, { type: 'textField', name: 'secret' }] }],
    ['actions', { type: 'stack', title: 'x', children: [metric, { type: 'actions', items: [] }] }],
    ['options', { type: 'stack', title: 'x', children: [metric, { type: 'options', items: [] }] }],
    ['on handler', { type: 'stack', title: 'x', children: [metric, { ...metric, on: 'invoke' }] }],
    ['binding', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: { $: 'data.x' } }] }],
    ['undefined value', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: undefined }] }],
    ['function value', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: () => 1 }] }],
    ['NaN value', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: NaN }] }],
    ['Infinity value', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: Infinity }] }],
    ['negative zero', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: -0 }] }],
    ['unknown metric prop', { type: 'stack', title: 'x', children: [metric, { type: 'metric', label: 'm', value: 1, extra: 2 }] }],
    ['child title', { type: 'stack', title: 'x', children: [metric, { ...metric, title: 'child' }] }],
    ['list action', { type: 'stack', title: 'x', children: [metric, { type: 'list', items: [{ title: 'a', action: { effect: 'invoke' } }] }] }],
    ['keyValue extra', { type: 'stack', title: 'x', children: [metric, { type: 'keyValue', items: [{ label: 'a', value: 1, extra: 1 }] }] }],
    ['long title', { type: 'stack', title: 't'.repeat(81), children: [metric, metric] }],
    ['cycle', cyclic],
    ['too many nodes', manyChildren],
    ['too deep', nested(7)],
    ['too many bytes', big],
    ['throwing proxy', throwing],
    ['non-plain root', Object.assign(Object.create({ type: 'stack' }), { title: 'x', children: [metric, metric] })],
  ]
  assert.equal(validateDshGoToolView({ type: 'stack', title: 'x', children: [metric, { type: 'callout', text: 'read only', tone: 'info' }] }).ok, true, 'a read-only v1 callout remains allowed')
  for (const [label, view] of invalid) {
    const result = validateDshGoToolView(view)
    assert.equal(result.ok, false, `${label}: must be rejected`)
    assert.ok(result.errors.length > 0, `${label}: names a reason`)
  }
  assert.equal(validateDshGoToolView(big).errors.some((error) => /8192|bytes/.test(error)), true)
  assert.equal(validateDshGoToolView(manyChildren).errors.some((error) => /40|nodes/.test(error)), true)
  assert.equal(validateDshGoToolView(nested(7)).errors.some((error) => /deeper|levels/.test(error)), true)
})

test('attachDshGoCard preserves schema/render, isolates results and composes prior metadata', () => {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
  const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  const output = { schema, render }
  const decorated = attachDshGoCard(output, 'tower_script')
  assert.notEqual(decorated, output)
  assert.equal(decorated.schema, schema)
  assert.equal(decorated.render, render)
  assert.equal(typeof decorated.presentationMeta, 'function')
  assert.equal(Object.hasOwn(output, 'presentationMeta'), false, 'input output object is not mutated')
  assert.deepEqual(Object.keys(decorated).sort(), ['presentationMeta', 'render', 'schema'])
  for (const name of UNSELECTED) {
    const plain = { schema, render }
    assert.equal(attachDshGoCard(plain, name), plain, `${name}: unselected output is the same object`)
    assert.equal(Object.hasOwn(plain, 'presentationMeta'), false)
  }
  assert.equal(attachDshGoCard(null, 'tower_script'), null)
  assert.equal(attachDshGoCard(output, undefined), output)

  const fixture = FIXTURES.tower_script
  const frozen = deepFreeze(structuredClone(fixture.value))
  const before = JSON.stringify(frozen)
  const args = deepFreeze(structuredClone(fixture.args))
  const first = decorated.presentationMeta(args, frozen)
  assert.deepEqual(Object.keys(first), [DSH_GO_TOOL_CARD_META_KEY])
  const expected = buildDshGoToolView('tower_script', args, frozen)
  assert.deepEqual(first[DSH_GO_TOOL_CARD_META_KEY], expected)
  assertValidCard(first[DSH_GO_TOOL_CARD_META_KEY], 'attached')
  assert.equal(JSON.stringify(frozen), before, 'metadata call did not mutate the tool result')
  const second = decorated.presentationMeta(args, frozen)
  assert.notEqual(first, second)
  assert.notEqual(first[DSH_GO_TOOL_CARD_META_KEY], second[DSH_GO_TOOL_CARD_META_KEY])
  first[DSH_GO_TOOL_CARD_META_KEY].title = 'mutated'
  first[DSH_GO_TOOL_CARD_META_KEY].children.push({ type: 'text', text: 'mutated' })
  assert.deepEqual(second[DSH_GO_TOOL_CARD_META_KEY], expected)
  assert.deepEqual(decorated.presentationMeta(args, frozen)[DSH_GO_TOOL_CARD_META_KEY], expected)

  // Pre-existing presentationMeta: other keys are kept, prior view survives a null build.
  const prior = {
    schema, render,
    presentationMeta: (_args, value) => ({ web: { kept: true }, 'dsh-go/view': { type: 'stack', title: 'prior', children: [{ type: 'row', children: [{ type: 'metric', label: 'ok', value: true }, { type: 'metric', label: 'x', value: 1 }] }] }, value: value === null ? 'null' : 'not-null' }),
  }
  const composed = attachDshGoCard(prior, 'tower_script')
  const priorOnly = composed.presentationMeta({}, null)
  assert.equal(priorOnly.web.kept, true)
  assert.equal(priorOnly.value, 'null')
  assert.equal(priorOnly[DSH_GO_TOOL_CARD_META_KEY].title, 'prior')
  const withView = composed.presentationMeta({}, frozen)
  assert.equal(withView.web.kept, true)
  assert.deepEqual(withView[DSH_GO_TOOL_CARD_META_KEY], expected)
  const throwingPrior = { schema, render, presentationMeta: () => { throw new Error('prior boom') } }
  assert.equal(attachDshGoCard(throwingPrior, 'tower_script').presentationMeta({}, frozen), undefined)
  const primitivePrior = { schema, render, presentationMeta: () => 'ignored' }
  assert.ok(attachDshGoCard(primitivePrior, 'tower_script').presentationMeta({}, frozen)[DSH_GO_TOOL_CARD_META_KEY])
})

test('attachDshGoCard contains throwing builders, invalid views and throwing values', () => {
  const output = { schema: { type: 'object' }, render: () => [] }
  const throwingBuilder = attachDshGoCard(output, 'tower_script', () => { throw new Error('SECRET_BUILDER_BOOM') })
  assert.doesNotThrow(() => assert.equal(throwingBuilder.presentationMeta({}, { ok: true }), undefined))
  let calls = 0
  const spy = attachDshGoCard(output, 'tower_script', () => {
    calls += 1
    return { type: 'stack', title: 'oversized', children: [{ type: 'keyValue', items: Array.from({ length: 24 }, () => ({ label: 'l'.repeat(200), value: 'v'.repeat(200) })) }] }
  })
  assert.equal(spy.presentationMeta({}, {}), undefined)
  assert.equal(calls, 1)
  for (const invalid of [null, undefined, 'text', 42, {}, { type: 'stack', children: [] }, { type: 'stack', title: 'x', children: [{ type: 'actions', items: [] }] }]) {
    assert.equal(attachDshGoCard(output, 'tower_script', () => invalid).presentationMeta({}, {}), undefined)
    assert.equal(attachDshGoCard(output, 'tower_mode', () => invalid).presentationMeta({}, {}), undefined)
  }
  const getter = {}
  Object.defineProperty(getter, 'mode', { enumerable: true, get: () => { throw new Error('value boom') } })
  const mode = attachDshGoCard(output, 'tower_mode')
  assert.doesNotThrow(() => assert.equal(mode.presentationMeta({}, getter), undefined))
  assert.doesNotThrow(() => assert.equal(mode.presentationMeta({}, new Proxy({}, { get: () => { throw new Error('proxy boom') }, getOwnPropertyDescriptor: () => { throw new Error('proxy boom') } })), undefined))
  assert.equal(attachDshGoCard(output, 'tower_batch', () => { throw new Error('must not run') }), output)
})

function makePluginCtx() {
  const tools = new Map()
  const calls = []
  const ctx = {
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    get(name) { return name === 'ptcRuntime' ? { language: 'typescript', programFormat: 'function-body', resolve() {}, run() {} } : undefined },
    provide(name, value) { ctx[name] = value; return () => { delete ctx[name] } },
    inject(_deps, callback) { callback(ctx) },
    tools: {
      register(definition) { calls.push(definition.name); tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() {},
    },
    systemPrompt: { section() {} },
    commands: { register() { return () => {} } },
    skills: { registerProvider() { return () => {} } },
    emit() {},
  }
  return { ctx, tools, calls }
}

test('real registrations cover the 3.0 facade tools once; tower_script and tower_mode carry native cards', () => {
  const { ctx, tools, calls } = makePluginCtx()
  apply(ctx, {})
  withRepoRootCwd(tools)
  registerAllCapabilities(ctx)
  assert.deepEqual([...calls].sort(), ['tower_mode', 'tower_reload', 'tower_script'])
  assert.deepEqual([...tools.keys()].sort(), ['tower_mode', 'tower_reload', 'tower_script'])
  for (const name of RETIRED_TOOLS) assert.equal(tools.has(name), false, `${name}: retired tool is not registered`)
  for (const name of [...tools.keys()].sort()) {
    const tool = tools.get(name)
    assert.ok(tool.output && typeof tool.output.render === 'function', name + ': output.render kept')
    assert.ok(tool.output.schema && typeof tool.output.schema === 'object', name + ': output.schema kept')
    if (name === 'tower_script' || name === 'tower_mode') assert.equal(typeof tool.output.presentationMeta, 'function', name + ': presentationMeta attached')
    else assert.equal(Object.hasOwn(tool.output, 'presentationMeta'), false, name + ': optional module tool stays untouched')
  }
  // The scripts card is bounded, never echoes code/raw payloads, and works for ok/error/detached shapes.
  const scriptTool = tools.get('tower_script')
  for (const [value, title] of [
    [{ ok: true, output: '3 missions listed\n' }, 'tower_script · ok'],
    [{ ok: false, output: 'timeout: budget exceeded', error: { kind: 'timeout', message: 'SECRET_DETAIL' } }, 'tower_script · failed'],
    [{ ok: true, output: '{ jobId: job-1 }', detached: true }, 'tower_script · ok'],
  ]) {
    const meta = scriptTool.output.presentationMeta({ code: 'SECRET_CODE()' }, value)
    assert.ok(meta && meta[DSH_GO_TOOL_CARD_META_KEY], 'script card emitted')
    assertValidCard(meta[DSH_GO_TOOL_CARD_META_KEY], 'tower_script registered')
    assert.equal(meta[DSH_GO_TOOL_CARD_META_KEY].title, title)
    const expected = { ok: value.ok, chars: value.output.length }
    if (value.detached !== undefined) expected.detached = value.detached
    if (value.error) expected.error = value.error.kind
    assert.deepEqual(metricMap(meta[DSH_GO_TOOL_CARD_META_KEY]), expected)
    assert.doesNotMatch(JSON.stringify(meta), /SECRET_CODE|SECRET_DETAIL/)
  }
  const hostile = new Proxy({}, { get: () => { throw new Error('boom') }, getOwnPropertyDescriptor: () => { throw new Error('boom') } })
  assert.doesNotThrow(() => {
    const result = scriptTool.output.presentationMeta({}, hostile)
    assert.equal(result === undefined || result[DSH_GO_TOOL_CARD_META_KEY] === undefined, true)
  })
  // Only the two live tools build cards; retired names are no longer selectable.
  for (const name of RETIRED_TOOLS) {
    assert.equal(isDshGoToolCardTool(name), false, name)
    assert.equal(buildDshGoToolView(name, {}, FIXTURES.tower_mode.value), null, name)
  }
  const modeTool = tools.get('tower_mode')
  let reads = 0
  const value = { get mode() { reads += 1; return 'on' }, pluginVersion: '3.0.0-rc.1', allowAgentControl: false, deniedWhileActive: [] }
  const meta = modeTool.output.presentationMeta({}, value)
  assert.equal(reads, 1, 'tower_mode presentationMeta must be one decoration, not nested wrappers')
  assert.equal(meta[DSH_GO_TOOL_CARD_META_KEY].title, 'tower_mode · on')
  assert.equal(modeTool.output.schema.properties.mode.enum.join(','), 'on,off,unknown')
  assert.deepEqual(modeTool.output.render({}, { mode: 'on' }), [{ type: 'text', text: JSON.stringify({ mode: 'on' }, null, 2) }])
})

test('registered tower_mode still executes normally and metadata leaves the result untouched', async () => {
  const { ctx, tools, calls } = makePluginCtx()
  apply(ctx, {})
  withRepoRootCwd(tools)
  assert.equal(calls.filter((name) => name === 'tower_mode').length, 1)
  const tool = tools.get('tower_mode')
  const agent = { id: 'agent-cards', steer() {} }
  const value = await tool.execute({}, { agent })
  assert.equal(value.mode, 'off')
  const before = JSON.stringify(value)
  const meta = tool.output.presentationMeta({}, value)
  assert.ok(meta[DSH_GO_TOOL_CARD_META_KEY])
  assertValidCard(meta[DSH_GO_TOOL_CARD_META_KEY], 'live tower_mode')
  assert.equal(meta[DSH_GO_TOOL_CARD_META_KEY].title, 'tower_mode · off')
  assert.equal(JSON.stringify(value), before, 'metadata does not rewrite the tool result')
  assert.doesNotMatch(JSON.stringify(meta), /persistedAt|C:\\\\|SECRET|modes\.json/)
  const again = await tool.execute({}, { agent })
  assert.equal(again.mode, 'off')
})
