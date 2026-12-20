// ADR 0023 / #360: DSH Go native tool cards (`output.presentationMeta`).
// Deterministic, I/O-free builder fixtures for all twelve selected Tower
// tools, budget/hostile-input/fallback proofs, validator tests and the real
// registration wiring (define() + the direct tower_mode registration).
// Run with: node --test tests/dsh-go-cards.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {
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

const SELECTED = [
  'tower_mode', 'tower_init', 'tower_inspect', 'tower_plan', 'tower_spawn', 'tower_mission',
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
      pluginVersion: '2.15.0', hotReload: { available: false, secret: 'SECRET_HOT' },
      planMode: { available: true, active: false, pending: null }, ralph: { policy: 'warn', detail: 'SECRET_RALPH' },
      baseBranch: 'release/2.15.0', lastDisclosure: 'SECRET_DISCLOSURE',
      workspaceLock: { enabled: true, held: true, commonDir: 'C:\\secret\\repo\\.git', self: true, stale: false, holder: 'token-123' },
    },
  },
  tower_init: {
    args: {},
    value: {
      created: true, repoRoot: 'C:\\Users\\secret\\repo', commonDir: 'C:\\Users\\secret\\repo\\.git',
      statePath: 'C:\\Users\\secret\\repo\\.git\\dsh-tower\\state.json', base: 'release/2.15.0', revision: 4,
      missions: 2, reanchored: false, dirty: false, snapshotCommit: null, snapshotRef: 'refs/SECRET_SNAPSHOT', caseInsensitive: true,
    },
  },
  tower_inspect: {
    args: {},
    value: {
      view: 'status', revision: 12, counts: { active: 2, completed: 1 }, total: 3, offset: 0, limit: 20, nextOffset: null,
      missions: [{ id: 'M1', title: 'SECRET_TITLE', completionReport: { report: 'SECRET_REPORT' } }],
      roster: 4, findings: 2, reviews: 1, activity: [{ text: 'SECRET_ACTIVITY' }], repoRoot: 'C:\\secret\\repo',
      statePath: 'C:\\secret\\state.json', mode: { detail: 'SECRET_MODE' }, ownership: { owner: 'SECRET_OWNER' },
    },
  },
  tower_plan: {
    args: {},
    value: {
      revision: 5,
      missions: [
        { id: 'M8', title: 'Fix ' + 'verylong'.repeat(20) + ' 🚀', kind: 'build', status: 'planned', scope: ['src/a.js', 'src/b.js', 'src/c.js'], deps: ['M1', 'M2'], worktree: { path: 'C:\\secret\\wt' }, notes: ['SECRET_NOTE'] },
        { id: 'M9', title: 'Survey code', kind: 'survey', status: 'planned', scope: ['docs/**'], deps: [] },
      ],
      warnings: [{ code: 'stale-survey', message: 'SECRET_WARNING_MESSAGE' }], archived: ['M2'], baseSource: { commit: 'SECRET_BASE' }, repoRoot: 'C:\\secret',
    },
  },
  tower_spawn: {
    args: {},
    value: {
      name: 'worker:ada', agentId: '2b7e1516-28ae-41d0-aa6a-0b5c1e3f9a01', role: 'worker', missionId: 'M12', preset: 'impl', provider: 'deepseek',
      maxDepth: 2, agentOptions: { system: 'SECRET_SYSTEM' }, worktree: { path: 'C:\\secret\\wt', branch: 'tower/m12-impl', baseCommit: 'a'.repeat(40) },
      nodeModulesLink: { target: 'C:\\secret\\node_modules' }, provisioning: 'created', created: true, briefingChars: 12345, takeover: false,
      rosterEntry: { agentId: 'SECRET_ROSTER' }, activation: { childId: 'child-1' }, output: 'SECRET_RAW_OUTPUT', instructions: 'SECRET_INSTRUCTIONS',
    },
  },
  tower_mission: {
    args: {},
    value: {
      revision: 15, mission: { id: 'M12', title: 'SECRET_LONG_TITLE', status: 'active', scope: ['src/secret'], deps: ['M1'], tasks: [{ text: 'SECRET_TASK' }], owner: 'worker:ada', completionReport: { report: 'SECRET_REPORT' } },
      changed: ['tasks', 'note'], notes: ['SECRET_NOTE'],
    },
  },
  tower_review: {
    args: {},
    value: {
      review: {
        id: 'R3', seq: 3, missionId: 'M12', branch: 'tower/m12-impl', reviewedCommit: 'e'.repeat(40), status: 'p1-1', mergeVerdict: 'fix-then-merge',
        findings: [
          { id: 'F12-1', severity: 'p1', file: 'src/a.js', line: 1, requirement: 'SECRET_REQUIREMENT', status: 'open', note: 'SECRET_NOTE' },
          { id: 'F12-2', severity: 'p2', requirement: 'SECRET_REQUIREMENT_2' },
        ],
        checks: ['SECRET_CHECK'], decision: 'changes-requested', reviewer: 'reviewer:bob', reviewerRole: 'reviewer', round: 2, at: 123,
        notes: [{ id: 'N3.1', text: 'SECRET_NOTE_BODY' }],
      },
      branchTip: 'e'.repeat(40), missionStatus: 'active', round: 2, appended: false, reviewerRounds: 2, request: { reason: 'SECRET_REQUEST' },
    },
  },
  tower_verify: {
    args: {},
    value: {
      ok: true, missionId: 'M12', by: 'worker:ada', role: 'worker', treeTip: null,
      checks: [
        { check: 'tests/a.test.mjs', kind: 'tests', command: 'node --test tests/a.test.mjs', status: 'passed', exitCode: 0, durationMs: 10, summary: 'SECRET_STDOUT ' + 'x'.repeat(4000), truncated: false, runId: 'run-1', by: 'worker:ada', role: 'worker', tip: 'f'.repeat(40) },
        { check: 'tsc', kind: 'tsc', command: 'node tsc --noEmit', status: 'failed', exitCode: 1, durationMs: 20, summary: 'SECRET_STDERR', truncated: true, runId: 'run-2' },
      ],
    },
  },
  tower_test: {
    args: {},
    value: {
      ok: true, configured: true, treeTip: 'a'.repeat(40), tests: [{ name: 'test 1', ok: true }],
      commands: [{ id: 'unit', ok: true, exitCode: 0, stdoutTail: 'SECRET_RAW_OUTPUT' }, { id: 'tsc', ok: true }],
      receipt: {
        id: 'run-4', missionId: 'M12', configured: true, ok: true, commands: [{ id: 'unit', error: null, ok: true }], tests: [{ name: 'secret', ok: true }],
        diagnosticsPath: 'C:\\secret\\diag', receiptPath: 'C:\\secret\\receipt.json', error: null, commit: 'b'.repeat(40), tip: 'b'.repeat(40), recordedAt: 123,
      },
    },
  },
  tower_complete: {
    args: {},
    value: {
      mission: {
        id: 'M12', title: 'SECRET_TITLE', status: 'completed', completionReport: { report: 'SECRET_REPORT ' + 'y'.repeat(10000), checks: [{ name: 'unit' }] },
        notes: ['SECRET_NOTE'], testRuns: [{ diagnosticsPath: 'C:\\secret' }], worktree: { path: 'C:\\secret\\wt' },
      },
      commits: 2, unread: 0, warnings: [{ code: 'red-proof-unverified', detail: 'SECRET_WARNING' }],
      resolves: { declared: ['F1'], pending: [], alreadyClosed: [] },
    },
  },
  tower_merge: {
    args: { missionId: 'M12' },
    value: {
      ok: true, mergedCommit: 'a1b2c3d4e5f6' + '0'.repeat(28), baseTip: '1'.repeat(40), branchTip: '2'.repeat(40),
      parents: ['1'.repeat(40), '2'.repeat(40)], warnings: ['SECRET_WARNING'],
    },
  },
  tower_wait: {
    args: { until: 'settled' },
    value: {
      status: 'reached', waitedMs: 1234, target: { missionId: 'M12' },
      detail: { until: 'settled', mission: { id: 'M12', title: 'SECRET_TITLE', notes: ['SECRET_NOTE'] }, agent: { name: 'SECRET_AGENT' } },
    },
  },
}

const FORBIDDEN = ['SECRET_HOT', 'SECRET_RALPH', 'SECRET_DISCLOSURE', 'token-123', 'C:\\', '/Users/', 'SECRET_SYSTEM', 'SECRET_RAW_OUTPUT', 'SECRET_INSTRUCTIONS', 'SECRET_STDOUT', 'SECRET_STDERR', 'SECRET_RAW', 'SECRET_REPORT', 'SECRET_WARNING', 'SECRET_NOTE', 'SECRET_TASK', 'SECRET_REQUIREMENT', 'SECRET_REQUEST', 'SECRET_TITLE', 'SECRET_OWNER', 'SECRET_MODE', 'SECRET_ACTIVITY', 'SECRET_SNAPSHOT', 'SECRET_BASE', 'SECRET_ROSTER', 'SECRET_CHECK', 'SECRET_WARNING_MESSAGE', 'SECRET_MISSING_PATH', 'SECRET_COMMIT_MESSAGE', 'SECRET_PATCH', 'SECRET_PARENT']

test('selected tool set is exactly the twelve documented Tower tools', () => {
  assert.deepEqual(DSH_GO_TOOL_CARD_TOOLS, SELECTED)
  assert.equal(Object.isFrozen(DSH_GO_TOOL_CARD_TOOLS), true)
  assert.equal(new Set(DSH_GO_TOOL_CARD_TOOLS).size, 12)
  for (const name of SELECTED) assert.equal(isDshGoToolCardTool(name), true, name)
  for (const name of ['tower_interrupt', 'tower_teardown', 'tower_findings', 'tower_batch', 'tower_reload', ...UNSELECTED]) {
    assert.equal(isDshGoToolCardTool(name), false, name)
    assert.equal(buildDshGoToolView(name, {}, { ok: true, mode: 'on', revision: 1 }), null, name)
  }
  for (const bad of [undefined, null, 42, {}, [], () => {}]) assert.equal(isDshGoToolCardTool(bad), false)
  for (const bad of [undefined, null, 42, {}, []]) assert.equal(buildDshGoToolView(bad, {}, {}), null)
})

test('tower_mode and tower_init: bounded summary fields and no paths', () => {
  const mode = expectCard('tower_mode', FIXTURES.tower_mode, {
    title: 'tower_mode · on',
    metrics: { mode: 'on', pluginVersion: '2.15.0', allowAgentControl: false, denied: 3 },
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
  const init = expectCard('tower_init', FIXTURES.tower_init, {
    title: 'tower_init · created',
    metrics: { created: true, reanchored: false, base: 'release/2.15.0', revision: 4 },
    kv: { missions: 2, dirty: false },
  })
  assert.doesNotMatch(JSON.stringify(init), /SECRET_|C:\\\\|repoRoot|commonDir|statePath/)
  expectCard('tower_init', { args: {}, value: { created: false, repoRoot: '/secret/repo', base: 'main', revision: 9, missions: 3, reanchored: true, dirty: true } }, {
    title: 'tower_init · reanchored', metrics: { created: false, reanchored: true, base: 'main', revision: 9 }, kv: { missions: 3, dirty: true },
  })
  expectCard('tower_init', { args: {}, value: { retired: ['a', 'b'], missing: ['c'], reaped: ['r1'], unreaped: [{ checkout: '/secret' }], skippedUnknownParents: [] } }, {
    title: 'tower_init · adopt', metrics: { retired: 2, missing: 1, reaped: 1, unreaped: 1 }, noKv: true,
  })
})

test('tower_inspect: one bounded summary per view, never the payload', () => {
  const status = expectCard('tower_inspect', FIXTURES.tower_inspect, {
    title: 'tower_inspect · status', metrics: { revision: 12, missions: 3, roster: 4, findings: 2 }, kv: { offset: 0, limit: 20 },
  })
  assert.doesNotMatch(JSON.stringify(status), /SECRET_|C:\\\\|SECRET_REPORT/)
  const detail = expectCard('tower_inspect', { args: {}, value: {
    view: 'status', missionId: 'M7', revision: 12, missions: [{ id: 'M7', title: 'SECRET_TITLE' }],
    detail: { mission: { id: 'M7', title: 'SECRET_TITLE', status: 'completed', completionReport: { report: 'SECRET_REPORT' } }, reviews: [{ notes: ['SECRET_NOTE'] }], reviewCount: 2 },
    repoRoot: 'C:\\secret',
  } }, { title: 'tower_inspect · status · M7', metrics: { status: 'completed', revision: 12, reviews: 2 }, noKv: true })
  assert.doesNotMatch(JSON.stringify(detail), /SECRET_|C:\\\\/)
  expectCard('tower_inspect', { args: {}, value: {
    view: 'status', revision: 9, agent: { name: 'worker:ada', role: 'worker', missionId: 'M7', state: 'running', activity: 'executing' },
    mission: { id: 'M7', status: 'active', title: 'SECRET_TITLE' }, activity: [{ text: 'SECRET_ACTIVITY' }], repoRoot: 'C:\\secret',
  } }, { title: 'tower_inspect · status · M7', metrics: { agent: 'worker:ada', role: 'worker', state: 'running', status: 'active' }, noKv: true })
  expectCard('tower_inspect', { args: {}, value: { view: 'roster', revision: 9, roster: [{ name: 'a', state: 'running' }, { name: 'b', state: 'idle' }], parentStatus: { p: 'SECRET_PARENT' }, missions: [{ id: 'M1' }] } }, {
    title: 'tower_inspect · roster', metrics: { revision: 9, roster: 2, missions: 1 }, noKv: true,
  })
  expectCard('tower_inspect', { args: {}, value: { view: 'roster', revision: 9, agent: { name: 'reviewer:bob', role: 'reviewer', missionId: 'M7', state: 'active', activity: 'idle', outcome: 'SECRET_OUTCOME' }, activity: [{ text: 'SECRET_ACTIVITY' }], parentStatus: {} } }, {
    title: 'tower_inspect · roster · M7', metrics: { agent: 'reviewer:bob', role: 'reviewer', state: 'active', activity: 'idle' }, noKv: true,
  })
  const diff = expectCard('tower_inspect', { args: {}, value: {
    view: 'diff', missionId: 'M7', branch: 'tower/m7-secret-branch', baseTip: '1'.repeat(40), branchTip: '2'.repeat(40), mergeBase: '3'.repeat(40),
    files: ['src/a.js', 'src/b.js', 'src/c.js'], commits: ['SECRET_COMMIT_MESSAGE'], truncated: true, patch: 'SECRET_PATCH ' + 'x'.repeat(100000),
  } }, { title: 'tower_inspect · diff · M7', metrics: { files: 3, commits: 1, truncated: true }, noKv: true })
  assert.doesNotMatch(JSON.stringify(diff), /SECRET_|tower\/m7-secret-branch|src\/a\.js|patch/)
  expectCard('tower_inspect', { args: {}, value: { view: 'diff', missionId: 'M7', files: ['a'], commits: [], truncated: true, degraded: true, budgetExceeded: true, degradedReason: 'SECRET_REASON', patch: '' } }, {
    title: 'tower_inspect · diff · M7', metrics: { files: 1, commits: 0, truncated: true, degraded: true }, noKv: true,
  })
  const preflight = expectCard('tower_inspect', { args: {}, value: {
    view: 'preflight', ok: true, status: 'complete', missionId: 'M7', blockers: [], order: [], cycle: null, warnings: ['SECRET_WARNING'],
    checks: [{ id: 'a', status: 'pass' }], changedFiles: ['a', 'b'], branchTip: '1'.repeat(40), baseTip: '2'.repeat(40), review: { round: 2, secret: 'SECRET_REVIEW' },
  } }, { title: 'tower_inspect · preflight · M7', metrics: { ok: true, status: 'complete', blockers: 0, checks: 1 }, noKv: true })
  assert.doesNotMatch(JSON.stringify(preflight), /SECRET_|changedFiles|branchTip/)
  expectCard('tower_inspect', { args: {}, value: { view: 'preflight', ok: false, status: 'partial', missionId: 'M7', blockers: [{ code: 'review-missing', detail: 'SECRET_BLOCKER_DETAIL' }], warnings: [], checks: [], order: [{ step: 1, action: 'review', missionIds: ['M7'] }] } }, {
    title: 'tower_inspect · preflight · M7', metrics: { ok: false, status: 'partial', blockers: 1, checks: 0 }, noKv: true,
  })
  const findings = expectCard('tower_inspect', { args: {}, value: { view: 'findings', missionId: 'M7', findings: [{ id: 'F7-1', severity: 'p1', requirement: 'SECRET_REQUIREMENT', note: 'SECRET_NOTE' }], findingsLegacy: ['SECRET_LEGACY'], open: { p1: ['F7-1'], p2: [], p3: [] }, total: 1, legacyRounds: 1 } }, {
    title: 'tower_inspect · findings · M7', metrics: { findings: 1, p1: 1, p2: 0, p3: 0 }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(findings), /SECRET_|F7-1/)
  const doctor = expectCard('tower_inspect', { args: {}, value: { view: 'doctor', ok: false, checks: [{ id: 'state', status: 'pass', detail: 'SECRET_DETAIL' }, { id: 'mode', status: 'warn', detail: 'SECRET_DETAIL' }, { id: 'lock', status: 'fail', detail: 'SECRET_DETAIL' }], ownership: { secret: 'SECRET_OWNER' }, environmentContract: { repoRoot: 'C:\\secret' } } }, {
    title: 'tower_inspect · doctor', metrics: { ok: false, checks: 3, fail: 1, warn: 1 }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(doctor), /SECRET_|C:\\\\|SECRET_DETAIL/)
  assert.equal(buildDshGoToolView('tower_inspect', {}, { view: 'bogus', revision: 1 }), null)
})

test('tower_plan and tower_spawn: titles/counts clipped, no paths or instructions', () => {
  const plan = expectCard('tower_plan', FIXTURES.tower_plan, {
    title: 'tower_plan · M8, M9',
    metrics: { revision: 5, missions: 2, warnings: 1 },
  })
  const items = listItems(plan)
  assert.equal(items.length, 2)
  assert.match(items[0].title, /^M8 · Fix /)
  assert.equal(items[0].title.endsWith('…'), true)
  assert.ok(codePoints(items[0].title) <= 72)
  assert.equal(items[0].subtitle, 'planned')
  assert.equal(items[0].trailing, 'deps=2 scope=3')
  assert.equal(items[1].title, 'M9 · Survey code')
  assert.equal(items[1].subtitle, 'planned')
  assert.equal(items[1].trailing, 'deps=0 scope=1')
  assert.equal(JSON.stringify(plan).includes('verylong'.repeat(20)), false, 'the long title is clipped, not echoed')
  assert.doesNotMatch(JSON.stringify(plan), /SECRET_|C:\\\\|src\/a\.js|SECRET_WARNING_MESSAGE/)
  const dry = expectCard('tower_plan', { args: {}, value: { dry_run: true, ok: true, revision: 5, missions: [{ index: 0, key: 'a', wouldBeId: 'M10', title: 'Dry mission', kind: 'build', scope: ['src/x'], deps: ['M1'], overlaps: [] }], problems: [], baseSource: { commit: 'SECRET_BASE' } } }, {
    title: 'tower_plan · M10 · dry-run', metrics: { revision: 5, missions: 1, ok: true, dry_run: true },
    items: [{ title: 'M10 · Dry mission', subtitle: 'build', trailing: 'deps=1 scope=1' }],
  })
  assert.doesNotMatch(JSON.stringify(dry), /SECRET_BASE|src\/x/)
  const huge = {
    revision: 99,
    missions: Array.from({ length: 300 }, (_, index) => ({ id: `M${index + 1}`, title: 'T'.repeat(5000) + '🚀', kind: 'build', status: 'planned', scope: new Array(500).fill('src/secret'), deps: new Array(500).fill('M1') })),
    warnings: new Array(200).fill({ message: 'SECRET_WARNING' }),
  }
  const hugeView = buildDshGoToolView('tower_plan', {}, huge)
  assertValidCard(hugeView, 'tower_plan huge')
  assert.ok(bytes(hugeView) <= MAX_BYTES)
  assert.equal(listItems(hugeView).length, 4)
  assert.equal(metricMap(hugeView).missions, 300)
  assert.ok(codePoints(hugeView.title) <= 80)
  assert.ok(listItems(hugeView).every((item) => codePoints(item.title) <= 72))
  assert.equal(JSON.stringify(hugeView).includes('T'.repeat(5000)), false, 'the huge title is clipped')
  assert.doesNotMatch(JSON.stringify(hugeView), /SECRET_WARNING|src\/secret/)

  const spawn = expectCard('tower_spawn', FIXTURES.tower_spawn, {
    title: 'tower_spawn · M12',
    metrics: { role: 'worker', provider: 'deepseek', preset: 'impl', branch: 'tower/m12-impl' },
    kv: { name: 'worker:ada', mission: 'M12', agentId: '2b7e1516-28ae-4…' },
  })
  assert.doesNotMatch(JSON.stringify(spawn), /SECRET_|C:\\\\|2b7e1516-28ae-41d0-aa6a|12345|instructions|output/)
  expectCard('tower_spawn', { args: {}, value: { name: 'survey:ada', agentId: 'abc123def456ghi789', role: 'survey', missionId: 'M13', preset: 'survey', provider: 'deepseek', worktree: null, created: false, takeover: false } }, {
    title: 'tower_spawn · M13', metrics: { role: 'survey', provider: 'deepseek', preset: 'survey', created: false },
    kv: { name: 'survey:ada', mission: 'M13', agentId: 'abc123def456ghi…' },
  })
})

test('tower_mission: single summary, widen/record_check, full and bulk', () => {
  const summary = expectCard('tower_mission', FIXTURES.tower_mission, {
    title: 'tower_mission · M12', metrics: { missionStatus: 'active', changed: 'tasks,note', revision: 15 }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(summary), /SECRET_|worker:ada/)
  expectCard('tower_mission', { args: {}, value: { revision: 16, mission: { id: 'M12', status: 'active' }, changed: ['request'], ok: true, request: { reason: 'SECRET_REASON', scope: ['src/secret'] }, requestId: 'W-1', status: 'pending', outcome: { secret: 'SECRET_OUTCOME' } } }, {
    title: 'tower_mission · M12', metrics: { missionStatus: 'active', changed: 'request', status: 'pending', ok: true }, kv: { requestId: 'W-1' },
  })
  expectCard('tower_mission', { args: {}, value: { revision: 17, mission: { id: 'M12', status: 'active' }, changed: ['scope'], ok: true, requestId: 'W-1', status: 'approved', alreadyResolved: false, dryRun: false, outcome: { secret: 'SECRET_OUTCOME' }, widen: { mode: 'edit' }, scope: ['src/secret'] } }, {
    title: 'tower_mission · M12', metrics: { missionStatus: 'active', changed: 'scope', status: 'approved', ok: true }, kv: { requestId: 'W-1' },
  })
  const record = expectCard('tower_mission', { args: {}, value: { revision: 18, mission: { id: 'M12', status: 'active' }, changed: ['record_check'], record_check: { name: 'unit', ok: true, commit: 'd'.repeat(40), resolution: { detail: 'SECRET_RESOLUTION' }, state: { secret: 'SECRET_STATE' } } } }, {
    title: 'tower_mission · M12', metrics: { missionStatus: 'active', changed: 'record_check', revision: 18 }, kv: { check: 'unit', ok: true, commit: 'd'.repeat(12) },
  })
  assert.doesNotMatch(JSON.stringify(record), /SECRET_|d{40}/)
  expectCard('tower_mission', { args: {}, value: { revision: 19, mission: { id: 'M12', status: 'completed', title: 'SECRET_TITLE', completionReport: { report: 'SECRET_REPORT' }, testRuns: [{ diagnosticsPath: 'C:\\secret' }] } } }, {
    title: 'tower_mission · M12', metrics: { missionStatus: 'completed', revision: 19 }, noKv: true,
  })
  const bulk = expectCard('tower_mission', { args: {}, value: { revision: 20, atomic: true, missions: [{ id: 'M1', status: 'active', title: 'SECRET_TITLE' }, { id: 'M2', status: 'blocked' }], results: [{ id: 'M1', ok: true, changed: ['status'] }, { id: 'M2', ok: false, error: 'SECRET_ERROR', code: 'blocked' }] } }, {
    title: 'tower_mission · M1, M2', metrics: { revision: 20, missions: 2, atomic: true, failed: 1 },
    items: [{ title: 'M1', subtitle: 'status', trailing: 'ok' }, { title: 'M2', trailing: 'failed' }],
  })
  assert.doesNotMatch(JSON.stringify(bulk), /SECRET_|blocked\b.*SECRET/)
  expectCard('tower_mission', { args: {}, value: { revision: 21, atomic: true, missions: [{ id: 'M1', status: 'active' }], results: [{ id: 'M1', ok: true, changes: ['tasks'] }] } }, {
    title: 'tower_mission · M1', metrics: { revision: 21, missions: 1, atomic: true }, items: [{ title: 'M1', subtitle: 'tasks', trailing: 'ok' }],
  })
})

test('tower_review, tower_verify and tower_test: verdicts and receipts only', () => {
  const review = expectCard('tower_review', FIXTURES.tower_review, {
    title: 'tower_review · M12', metrics: { status: 'p1-1', mergeVerdict: 'fix-then-merge', round: 2, findings: 2 },
    items: [{ title: 'F12-1', trailing: 'p1' }, { title: 'F12-2', trailing: 'p2' }],
  })
  assert.doesNotMatch(JSON.stringify(review), /SECRET_|requirement|notes|branchTip|tower\/m12-impl/)
  expectCard('tower_review', { args: {}, value: { review: { missionId: 'M12', status: 'clean', mergeVerdict: 'merge', findings: [], notes: [{ text: 'SECRET_NOTE' }] }, branchTip: 'e'.repeat(40), missionStatus: 'completed', round: 1, appended: false, reviewerRounds: 1 } }, {
    title: 'tower_review · M12', metrics: { status: 'clean', mergeVerdict: 'merge', round: 1, findings: 0 }, noList: true,
  })
  const verify = expectCard('tower_verify', FIXTURES.tower_verify, {
    title: 'tower_verify · M12', metrics: { ok: true, checks: 2, runId: 'run-1', passed: 1 },
    items: [{ title: 'tests/a.test.mjs', subtitle: 'run-1', trailing: 'passed' }, { title: 'tsc', subtitle: 'run-2', trailing: 'failed' }],
  })
  assert.doesNotMatch(JSON.stringify(verify), /SECRET_|node --test|command|summary|exitCode|durationMs/)
  expectCard('tower_verify', { args: {}, value: { ok: false, missionId: 'M12', checks: [{ check: 'tests/a.test.mjs', kind: 'tests', status: 'failed', runId: 'run-3', summary: 'SECRET_STDERR' }] } }, {
    title: 'tower_verify · M12', metrics: { ok: false, checks: 1, runId: 'run-3', passed: 0 },
    items: [{ title: 'tests/a.test.mjs', subtitle: 'run-3', trailing: 'failed' }],
  })
  const testCard = expectCard('tower_test', FIXTURES.tower_test, {
    title: 'tower_test · M12', metrics: { ok: true, runId: 'run-4', commands: 2, tests: 1 },
    items: [{ title: 'unit', trailing: 'ok' }, { title: 'tsc', trailing: 'ok' }],
  })
  assert.doesNotMatch(JSON.stringify(testCard), /SECRET_|C:\\\\|diagnosticsPath|receiptPath|stdoutTail|commit|recordedAt/)
  expectCard('tower_test', { args: { missionId: 'M12' }, value: { ok: false, configured: false, error: 'SECRET_MISSING_PATH C:\\secret', tests: [], commands: [] } }, {
    title: 'tower_test · M12', metrics: { ok: false, configured: false }, noList: true,
  })
})

test('tower_complete, tower_merge and tower_wait: receipts, abbreviated commits and plain waits', () => {
  const complete = expectCard('tower_complete', FIXTURES.tower_complete, {
    title: 'tower_complete · M12', metrics: { status: 'completed', checks: 1, commits: 2, unread: 0 }, kv: { warnings: 1 },
  })
  assert.doesNotMatch(JSON.stringify(complete), /SECRET_|C:\\\\|report|notes|testRuns|worktree/)
  const merge = expectCard('tower_merge', FIXTURES.tower_merge, {
    title: 'tower_merge · M12', metrics: { ok: true, mergedCommit: 'a1b2c3d4e5f6', warnings: 1 }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(merge), /SECRET_WARNING|a1b2c3d4e5f6a1b2c3d4e5f6|parents|baseTip|branchTip/)
  const already = expectCard('tower_merge', { args: { missionId: 'M12' }, value: { ok: true, alreadyMerged: true, mergedCommit: null, baseTip: '1'.repeat(40) } }, {
    title: 'tower_merge · M12', metrics: { ok: true, alreadyMerged: true }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(already), /baseTip|1111111111/)
  expectCard('tower_merge', { args: { missionId: 'M12' }, value: { ok: true, reconciled: true, alreadyLanded: true, recorded: true, basis: 'content-equivalent', reason: 'SECRET_REASON', commits: ['SECRET_COMMIT'], mergedCommit: 'abcdef012345' + '9'.repeat(28), review: { reviewer: 'SECRET_REVIEWER', status: 'clean', mergeVerdict: 'merge', round: 1 } } }, {
    title: 'tower_merge · M12', metrics: { ok: true, mergedCommit: 'abcdef012345', recorded: true, alreadyLanded: true }, noKv: true,
  })
  const blocked = expectCard('tower_merge', { args: {}, value: { ok: false, missionId: 'M12', blockers: [{ code: 'merge-conflict', detail: 'SECRET_RAW_GIT_OUTPUT ' + 'x'.repeat(5000) }], warnings: ['SECRET_WARNING'], newTip: 'f'.repeat(40), parents: [] } }, {
    title: 'tower_merge · M12', metrics: { ok: false, blockers: 1, blocker: 'merge-conflict', warnings: 1 }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(blocked), /SECRET_|x{20}/)
  const reached = expectCard('tower_wait', FIXTURES.tower_wait, {
    title: 'tower_wait · M12', metrics: { status: 'reached', elapsedMs: 1234, condition: 'settled' }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(reached), /SECRET_|detail|mission|agent/)
  expectCard('tower_wait', { args: { until: 'inactive' }, value: { status: 'timeout', waitedMs: 30000, target: { agent: 'worker:ada' }, last: { revision: 7, secret: 'SECRET_LAST' } } }, {
    title: 'tower_wait · worker:ada', metrics: { status: 'timeout', elapsedMs: 30000, condition: 'inactive' }, noKv: true,
  })
  const unknown = expectCard('tower_wait', { args: {}, value: { status: 'unknown', waitedMs: 10, target: { missionId: 'M12' }, reason: 'Tower state is not initialized for C:\\secret\\repo', attempts: 1, lastReason: 'ENOENT C:\\secret' } }, {
    title: 'tower_wait · M12', metrics: { status: 'unknown', elapsedMs: 10, attempts: 1 }, noKv: true,
  })
  assert.doesNotMatch(JSON.stringify(unknown), /SECRET|C:\\\\|ENOENT|initialized/)
  expectCard('tower_wait', { args: { until: 'verdict' }, value: { status: 'died', waitedMs: 200, target: { missionId: 'M12' }, detail: { until: 'verdict', reviewer: { name: 'SECRET_REVIEWER', lastActivity: 'SECRET' } } } }, {
    title: 'tower_wait · M12', metrics: { status: 'died', elapsedMs: 200, condition: 'verdict' }, noKv: true,
  })
  expectCard('tower_wait', { args: undefined, value: { status: 'timeout', waitedMs: 50, target: { missionId: 'M12' }, detail: { until: 'any-change' } } }, {
    title: 'tower_wait · M12', metrics: { status: 'timeout', elapsedMs: 50, condition: 'any-change' }, noKv: true,
  })
})

test('async accepted job handles carry accepted/status/job only', () => {
  for (const kind of ['verify', 'test', 'complete', 'merge']) {
    const jobId = `job-${kind}-1`
    const value = { accepted: true, job: { id: jobId, kind, status: 'running', missionId: 'M12', requestedAt: 123 }, ...(kind === 'complete' ? { deduplicated: true } : {}), nextAction: 'SECRET_NEXT' }
    const expected = { accepted: true, status: 'running', job: jobId, ...(kind === 'complete' ? { deduplicated: true } : {}) }
    const view = expectCard(`tower_${kind}`, { args: { missionId: 'M12' }, value }, {
      title: `tower_${kind} · M12`, metrics: expected, noKv: true,
    })
    assert.doesNotMatch(JSON.stringify(view), /SECRET_NEXT|nextAction|requestedAt|job\.mission/)
    assert.equal(buildDshGoToolView(`tower_${kind}`, {}, { accepted: true, job: { ...value.job, kind: 'wrong-kind' } }), null)
    assert.equal(buildDshGoToolView(`tower_${kind}`, {}, { accepted: true, job: { ...value.job, status: 'invented' } }), null)
  }
})

test('every selected fixture round-trips with no hidden prose, path or secret leak', () => {
  for (const tool of SELECTED) {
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
  for (const key of ['mode', 'ok', 'status', 'view', 'revision', 'missions', 'missionsId', 'checks', 'review', 'mission', 'job', 'target', 'waitedMs', 'until']) {
    Object.defineProperty(throwingGetter, key, { enumerable: true, get: boom })
  }
  const hostileProxy = new Proxy({}, { get: boom, getOwnPropertyDescriptor: boom, ownKeys: boom, getPrototypeOf: boom })
  const circular = { ok: true, missionId: 'M12', checks: [] }
  circular.self = circular
  circular.checks.push(circular)
  const sparse = new Array(3); sparse[0] = { id: 'M1' }
  const odd = JSON.parse('{"__proto__":{"mode":"on","ok":true},"constructor":"SECRET_CONSTRUCTOR","prototype":{"x":1}}')
  const hostileValues = [
    null, undefined, 0, 42, NaN, Infinity, -Infinity, 10n, 'text', '', [], [{}], true, Symbol('x'), () => {},
    throwingGetter, hostileProxy, circular, sparse, odd,
    { mode: 'on', pluginVersion: 42n, revision: 1n, allowAgentControl: 'yes', deniedWhileActive: 'nope', __proto__: { mode: 'off' } },
    { ok: true, missionId: 'M12', checks: [null, 1, 'x', { check: boom, status: 7, runId: {} }], summary: 'SECRET' },
    { ok: true, accepted: true, job: { id: 'j', kind: 'merge', status: 'running', missionId: 'M12' } },
    { view: 'status', revision: NaN, total: -5, offset: 'x', missions: [null, 1, { id: 'M1' }, { id: 'M2' }] },
    { revision: Infinity, missions: [null, { id: 'M1', title: boom, scope: 5, deps: 'x' }], warnings: 'nope', problems: null },
    { review: { missionId: 'M12', status: 'clean', mergeVerdict: 'merge', findings: [null, 1, { id: 'F1-1' }, { id: 'F1-2' }] }, round: NaN },
    { ok: true, missionId: 'M12', checks: [{ check: '/secret/raw.test', kind: 'tests', status: 'passed', runId: 'run-1' }] },
  ]
  const hostileArgs = [null, undefined, 'x', 42, [], {}, throwingGetter, hostileProxy, { missionId: 'M12', until: Symbol('x') }, { id: 7, missionId: '/secret/path' }]
  for (const tool of SELECTED) {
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
  assert.equal(buildDshGoToolView('tower_merge', {}, { ok: true, mergedCommit: 'not-a-commit-SECRET', missionId: 'M12' }), null)
  const badName = buildDshGoToolView('tower_verify', {}, { ok: true, missionId: 'M12', checks: [{ check: '/secret/raw.test', kind: 'tests', status: 'passed', runId: 'run-1' }] })
  assert.doesNotMatch(JSON.stringify(badName), /secret|raw\.test/)
})

test('the exported validator rejects invalid, non-v1, over-budget and cyclic views', () => {
  const valid = buildDshGoToolView('tower_merge', FIXTURES.tower_merge.args, FIXTURES.tower_merge.value)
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
  const decorated = attachDshGoCard(output, 'tower_merge')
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
  assert.equal(attachDshGoCard(null, 'tower_merge'), null)
  assert.equal(attachDshGoCard(output, undefined), output)

  const fixture = FIXTURES.tower_merge
  const frozen = deepFreeze(structuredClone(fixture.value))
  const before = JSON.stringify(frozen)
  const args = deepFreeze({ missionId: 'M12' })
  const first = decorated.presentationMeta(args, frozen)
  assert.deepEqual(Object.keys(first), [DSH_GO_TOOL_CARD_META_KEY])
  const expected = buildDshGoToolView('tower_merge', args, frozen)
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
  const composed = attachDshGoCard(prior, 'tower_merge')
  const priorOnly = composed.presentationMeta({}, null)
  assert.equal(priorOnly.web.kept, true)
  assert.equal(priorOnly.value, 'null')
  assert.equal(priorOnly[DSH_GO_TOOL_CARD_META_KEY].title, 'prior')
  const withView = composed.presentationMeta({ missionId: 'M12' }, frozen)
  assert.equal(withView.web.kept, true)
  assert.deepEqual(withView[DSH_GO_TOOL_CARD_META_KEY], expected)
  const throwingPrior = { schema, render, presentationMeta: () => { throw new Error('prior boom') } }
  assert.equal(attachDshGoCard(throwingPrior, 'tower_merge').presentationMeta({}, frozen), undefined)
  const primitivePrior = { schema, render, presentationMeta: () => 'ignored' }
  assert.ok(attachDshGoCard(primitivePrior, 'tower_merge').presentationMeta({ missionId: 'M12' }, frozen)[DSH_GO_TOOL_CARD_META_KEY])
})

test('attachDshGoCard contains throwing builders, invalid views and throwing values', () => {
  const output = { schema: { type: 'object' }, render: () => [] }
  const throwingBuilder = attachDshGoCard(output, 'tower_merge', () => { throw new Error('SECRET_BUILDER_BOOM') })
  assert.doesNotThrow(() => assert.equal(throwingBuilder.presentationMeta({}, { ok: true }), undefined))
  let calls = 0
  const spy = attachDshGoCard(output, 'tower_merge', () => {
    calls += 1
    return { type: 'stack', title: 'oversized', children: [{ type: 'keyValue', items: Array.from({ length: 24 }, () => ({ label: 'l'.repeat(200), value: 'v'.repeat(200) })) }] }
  })
  assert.equal(spy.presentationMeta({}, {}), undefined)
  assert.equal(calls, 1)
  for (const invalid of [null, undefined, 'text', 42, {}, { type: 'stack', children: [] }, { type: 'stack', title: 'x', children: [{ type: 'actions', items: [] }] }]) {
    assert.equal(attachDshGoCard(output, 'tower_merge', () => invalid).presentationMeta({}, {}), undefined)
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
    get() { return undefined },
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

test('real registrations cover all 23 tools once; exactly the 12 selected are decorated', () => {
  const { ctx, tools, calls } = makePluginCtx()
  apply(ctx, {})
  withRepoRootCwd(tools)
  registerAllCapabilities(ctx)
  assert.equal(calls.length, 23)
  assert.equal(new Set(calls).size, 23, 'no tool registered twice')
  for (const name of [...SELECTED, ...UNSELECTED]) assert.equal(calls.filter((entry) => entry === name).length, 1, `${name}: one registration`)
  for (const name of [...tools.keys()].sort()) {
    const tool = tools.get(name)
    assert.ok(tool.output && typeof tool.output.render === 'function', `${name}: output.render kept`)
    assert.ok(tool.output.schema && typeof tool.output.schema === 'object', `${name}: output.schema kept`)
    if (SELECTED.includes(name)) {
      assert.equal(typeof tool.output.presentationMeta, 'function', `${name}: presentationMeta attached`)
    } else {
      assert.equal(Object.hasOwn(tool.output, 'presentationMeta'), false, `${name}: unselected tool stays untouched`)
    }
  }
  for (const name of SELECTED) {
    const fixture = FIXTURES[name]
    const frozen = deepFreeze(structuredClone(fixture))
    const meta = tools.get(name).output.presentationMeta(frozen.args, frozen.value)
    assert.ok(meta && typeof meta === 'object', `${name}: meta object`)
    assert.deepEqual(Object.keys(meta), [DSH_GO_TOOL_CARD_META_KEY])
    assertValidCard(meta[DSH_GO_TOOL_CARD_META_KEY], `${name} registered`)
    assert.deepEqual(meta[DSH_GO_TOOL_CARD_META_KEY], buildDshGoToolView(name, fixture.args, fixture.value))
    const hostile = new Proxy({}, { get: () => { throw new Error('boom') }, getOwnPropertyDescriptor: () => { throw new Error('boom') } })
    assert.doesNotThrow(() => {
      const result = tools.get(name).output.presentationMeta({}, hostile)
      assert.equal(result === undefined || result[DSH_GO_TOOL_CARD_META_KEY] === undefined, true)
    })
  }
  // Direct tower_mode registration is decorated exactly once: one value.mode read.
  const modeTool = tools.get('tower_mode')
  let reads = 0
  const value = { get mode() { reads += 1; return 'on' }, pluginVersion: '2.15.0', allowAgentControl: false, deniedWhileActive: [] }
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
