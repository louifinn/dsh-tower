import './helpers/ptc-stub.mjs'
// ADR 0023 / #360: DSH Go read-only native adaptation — manifest and pure
// builders. The manifest test asserts the published protocol constraints
// (the scratch schema validator against .git/dsh-go-native/manifest.schema.json
// is emitted alongside; these tests stay self-contained in the shipped tree).
// The builder tests drive only domain/dsh-go-native.js: deterministic data and
// view trees, both locales, all three states, budgets, bindings, code-point
// clipping, no input mutation and no internal error/path leakage.
// Run with: node --test tests/dsh-go-native.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DSH_GO_EXECUTION_LABELS,
  DSH_GO_KIND_LABELS,
  DSH_GO_MAX_MISSIONS,
  DSH_GO_MAX_MISSION_SUBTITLE,
  DSH_GO_MAX_MISSION_TITLE,
  DSH_GO_MAX_MISSION_TRAILING,
  DSH_GO_MAX_OWNER,
  DSH_GO_OVERVIEW_DATA_MAX_BYTES,
  DSH_GO_OVERVIEW_MAX_DEPTH,
  DSH_GO_OVERVIEW_MAX_NODES,
  DSH_GO_OVERVIEW_VIEW_MAX_BYTES,
  DSH_GO_STATUS_LABELS,
  DSH_GO_STRIP_MAX_CODE_POINTS,
  buildOverviewData,
  buildOverviewView,
  buildStripData,
  clipCodePoints,
  dshGoLocale,
} from '../domain/dsh-go-native.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

const codePoints = (value) => Array.from(value).length
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8')
const sorted = (object) => Object.keys(object).sort()

const DOCUMENTED_ICONS = new Set([
  'bolt', 'star', 'sparkle', 'heart', 'flag', 'bookmark', 'pin', 'bell', 'clock', 'alarm',
  'calendar', 'todo', 'note', 'document', 'folder', 'search', 'code', 'terminal', 'globe', 'chart',
  'lightbulb', 'book', 'puzzle', 'robot', 'chat', 'mail', 'translate', 'image', 'camera', 'mic',
  'link', 'summary', 'wrench', 'bug', 'travel', 'school', 'home', 'play', 'refresh', 'archive',
  'team', 'wallet', 'palette', 'coin', 'money', 'speaker', 'read', 'copy', 'quote', 'share',
  'edit', 'write', 'save', 'paste', 'add', 'remove', 'delete', 'clear', 'fork', 'regenerate',
  'reply', 'select-text', 'qr', 'download', 'downloads', 'external', 'info', 'warning', 'check',
  'done', 'success', 'error', 'question', 'pending', 'running', 'tip', 'list', 'table', 'panel',
  'sidebar', 'menu', 'more', 'expand', 'collapse', 'file', 'folder-open', 'workspace', 'storage',
  'pdf', 'zip', 'slides', 'article', 'text', 'diff', 'gallery', 'audio', 'music', 'video',
  'video-file', 'play-video', 'pause', 'stop', 'replay', 'generate-image', 'generate-video',
  'diagram', 'plugin', 'bot', 'agent', 'skill', 'model', 'tool', 'workflow', 'goal', 'plan', 'job',
  'automation', 'command', 'trajectory', 'web', 'web-search', 'browser', 'history', 'time',
  'today', 'timezone', 'schedule', 'repeat', 'reminder', 'user', 'account', 'group', 'chats',
  'mention', 'invite', 'announcement', 'reaction', 'poll', 'notification', 'send', 'community',
  'forum', 'feedback', 'wechat', 'qq', 'telegram', 'discord', 'phone', 'computer', 'cloud',
  'server', 'power', 'restart', 'retry', 'theme', 'color', 'text-size', 'pet', 'featured', 'badge',
  'favorite', 'settings',
])
const TONES = new Set(['good', 'warn', 'bad', 'info', 'muted'])
const STATIC_V1_TYPES = new Set(['stack', 'row', 'text', 'metric', 'list'])

function mission(id, overrides = {}) {
  return {
    id,
    title: `Mission ${id}`,
    kind: 'build',
    status: 'active',
    execution: 'idle',
    owner: 'worker:ada',
    tasks: { total: 3, done: 1, open: 1, dropped: 0, inProgress: 1 },
    updatedAt: 1000,
    ...overrides,
  }
}

function snapshot(missions, totals = {}) {
  return {
    active: true,
    available: true,
    revision: 7,
    totals: {
      missions: missions.length,
      done: 0,
      open: missions.length,
      inProgress: 0,
      executing: 0,
      ...totals,
    },
    missions,
    nextCursor: null,
  }
}

const UNAVAILABLE_MODES = [
  { active: false, available: false, reason: 'mode-off' },
  { active: false, available: false, reason: 'session-unavailable' },
  { active: false, available: false, reason: '/home/secret/state.json', error: 'ENOENT /secret/file' },
  { active: false, available: false, reason: 'invented-reason', error: 'Error: boom at C:\\secret\\path' },
  { active: true, available: true, totals: {}, missions: 'not-an-array' },
  { active: true, available: false, reason: 'mode-off' },
  { active: false, available: true },
  { reason: 'mode-off' },
  {},
  [],
  'oops',
  42,
  null,
  undefined,
]

function bindingPaths(node, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) bindingPaths(entry, out)
  } else if (node && typeof node === 'object') {
    const keys = Object.keys(node)
    if (keys.length === 1 && keys[0] === '$' && typeof node.$ === 'string') {
      out.push(node.$)
      return out
    }
    for (const value of Object.values(node)) bindingPaths(value, out)
  }
  return out
}

function viewNodes(node, out = []) {
  if (Array.isArray(node)) {
    for (const entry of node) viewNodes(entry, out)
  } else if (node && typeof node === 'object') {
    if (typeof node.type === 'string') out.push(node)
    for (const value of Object.values(node)) viewNodes(value, out)
  }
  return out
}

/** Nesting depth of typed view nodes (root = 1), matching the bridge's stats. */
function viewDepth(node, depth = 0) {
  if (Array.isArray(node)) return node.reduce((max, entry) => Math.max(max, viewDepth(entry, depth)), depth)
  if (!node || typeof node !== 'object') return depth
  const next = typeof node.type === 'string' ? depth + 1 : depth
  let max = next
  for (const value of Object.values(node)) max = Math.max(max, viewDepth(value, next))
  return max
}

/** Resolve `data.a.b` against a data model; returns whether every key exists. */
function hasDataPath(data, binding) {
  const path = binding.replace(/^data\./, '').split('.')
  let current = data
  for (const key of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return false
    current = current[key]
  }
  return true
}

function resolveDataPath(data, binding) {
  const path = binding.replace(/^data\./, '').split('.')
  return path.reduce((value, key) => (value === null || typeof value !== 'object' ? undefined : value[key]), data)
}

function assertJsonSafe(value, label) {
  const json = JSON.stringify(value)
  assert.equal(typeof json, 'string', `${label} must serialize`)
  assert.deepEqual(JSON.parse(json), value, `${label} must round-trip as plain JSON`)
  assert.ok(bytes(value) <= DSH_GO_OVERVIEW_DATA_MAX_BYTES, `${label} exceeds the data budget`)
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

test('manifest: package.json.dshGo is a v1 minApp 2.1.0 read-only manifest within bounds', () => {
  const manifest = pkg.dshGo
  const manifestJson = JSON.stringify(manifest)
  assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest))
  assert.deepEqual(sorted(manifest), ['contributes', 'icon', 'minApp', 'title', 'v'])
  assert.equal(manifest.v, 1)
  assert.equal(manifest.minApp, '2.1.0')
  assert.equal(manifest.icon, 'tool')
  assert.match(manifest.icon, /^[a-z][a-z0-9-]{0,31}$/)
  assert.ok(Buffer.byteLength(manifestJson, 'utf8') <= 16384, 'serialized dshGo manifest must fit 16 KiB')

  for (const [field, max] of [['title', 24], ['icon', 32]]) {
    const value = manifest[field]
    if (field === 'title') {
      assert.deepEqual(sorted(value), ['en', 'zh'])
      for (const locale of ['zh', 'en']) {
        assert.equal(typeof value[locale], 'string')
        assert.ok(codePoints(value[locale]) >= 1 && codePoints(value[locale]) <= max, `title.${locale} must be 1..${max} code points`)
      }
    } else {
      assert.ok(codePoints(value) <= max)
    }
  }

  const contributes = manifest.contributes
  assert.deepEqual(sorted(contributes), ['composer.actions', 'composer.strip', 'panels'])
  for (const absent of ['message.actions', 'composer.tools', 'session.actions', 'turn.note', 'overlays', 'media', 'micro']) {
    assert.equal(Object.hasOwn(contributes, absent), false, `${absent} is deliberately omitted`)
  }
  for (const absent of ['wants', 'assets', 'capabilities']) {
    assert.equal(Object.hasOwn(manifest, absent), false, `${absent} is deliberately omitted`)
  }
  assert.equal(contributes['composer.actions'].length, 1)
  assert.equal(contributes['composer.strip'].length, 1)
  assert.equal(contributes.panels.length, 1)

  const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/
  const iconPattern = /^[a-z][a-z0-9-]{0,31}$/
  const allIds = []
  const assertText = (value, max, label) => {
    assert.deepEqual(sorted(value), ['en', 'zh'], `${label} must be bilingual`)
    for (const locale of ['zh', 'en']) {
      assert.equal(typeof value[locale], 'string', `${label}.${locale} must be a string`)
      assert.ok(codePoints(value[locale]) >= 1, `${label}.${locale} must be non-empty`)
      assert.ok(codePoints(value[locale]) <= max, `${label}.${locale} exceeds ${max} code points`)
    }
  }

  const [action] = contributes['composer.actions']
  allIds.push(action.id)
  assert.deepEqual(sorted(action), ['effect', 'icon', 'id', 'label'])
  assert.match(action.id, idPattern)
  assert.equal(action.id, 'tower-open')
  assert.equal(action.icon, 'panel')
  assert.match(action.icon, iconPattern)
  assertText(action.label, 10, 'action.label')
  assert.deepEqual(action.effect, { type: 'open', page: 'panel:tower-overview' })
  assert.deepEqual(sorted(action.effect), ['page', 'type'])
  assert.equal(action.effect.type, 'open', 'the action must be a static open effect, never invoke/command')
  assert.equal(JSON.stringify(manifest).includes('"command"'), false)
  assert.equal(Object.hasOwn(action, 'on'), false)

  const [strip] = contributes['composer.strip']
  allIds.push(strip.id)
  assert.deepEqual(sorted(strip), ['icon', 'id', 'panel', 'text'])
  assert.match(strip.id, idPattern)
  assert.equal(strip.id, 'tower-strip')
  assert.equal(strip.icon, 'tool')
  assert.match(strip.icon, iconPattern)
  assertText(strip.text, 24, 'strip.text')
  assert.equal(strip.panel, 'tower-overview')
  assert.equal(Object.hasOwn(strip, 'effect'), false)

  const [panel] = contributes.panels
  allIds.push(panel.id)
  assert.deepEqual(sorted(panel), ['icon', 'id', 'placement', 'title'])
  assert.match(panel.id, idPattern)
  assert.equal(panel.id, 'tower-overview')
  assert.equal(panel.icon, 'list')
  assert.match(panel.icon, iconPattern)
  assertText(panel.title, 16, 'panel.title')
  assert.deepEqual(panel.placement, ['session.tab', 'chat.panel'])
  for (const placement of panel.placement) {
    assert.ok(['session.tab', 'features', 'chat.panel', 'plugin'].includes(placement))
  }
  assert.equal(Object.hasOwn(panel, 'view'), false, 'the Host registers the view; no static view file')

  assert.equal(new Set(allIds).size, allIds.length, 'contribution ids must be unique across slots')
  assert.equal(action.effect.page, `panel:${panel.id}`)
  assert.equal(strip.panel, panel.id)
  for (const locale of ['zh', 'en']) {
    assert.ok(Object.hasOwn(manifest.title, locale))
    assert.ok(Object.hasOwn(action.label, locale))
    assert.ok(Object.hasOwn(strip.text, locale))
    assert.ok(Object.hasOwn(panel.title, locale))
  }
})

test('manifest: DSH Web declaration keeps immediate loading and declares the shell externals/injects the merged UI uses', () => {
  assert.deepEqual(pkg.dsh, {
    bundle: { patch: './cordis.patch.yml' },
    client: {
      platform: 'web',
      immediately: true,
      external: ['@deepseek-ai/dsh-client-ui-primitives'],
      inject: [
        '@deepseek-ai/dsh-client-ui-conversation',
        '@deepseek-ai/dsh-client-ui-tool',
        '@deepseek-ai/dsh-client-ui-layout',
      ],
    },
  })
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./package.json'], './package.json')
  for (const entry of ['index.js', 'host/*.js', 'domain/**/*.js', 'docs/', 'README.md', 'README.en.md']) {
    assert.ok(pkg.files.includes(entry), `package files must still include ${entry}`)
  }
  assert.equal(pkg.files.some((entry) => entry.startsWith('tests')), false)
  assert.equal(pkg.files.includes('package.json'), false, 'npm always ships package.json; files stays untouched')

  const manifest = fs.readFileSync(path.join(root, 'scripts', 'pack-manifest.txt'), 'utf8').split('\n').filter(Boolean)
  for (const file of [
    'package.json',
    'index.js',
    'host/dsh-go-native.js',
    'domain/dsh-go-native.js',
    'docs/reference/dsh-go.md',
    'docs/zh/reference/dsh-go.md',
  ]) {
    assert.ok(manifest.includes(file), `scripts/pack-manifest.txt must include ${file}`)
  }
})

// ---------------------------------------------------------------------------
// Pure builders
// ---------------------------------------------------------------------------

test('locale resolution: zh only for strings starting with zh; everything else is en', () => {
  for (const value of ['zh', 'zh-CN', 'ZH-cn', 'zh_TW', ' zh-Hant ']) assert.equal(dshGoLocale(value), 'zh', String(value))
  for (const value of ['en', 'en-US', 'fr', 'ja', '', '  ', undefined, null, 42, {}, ['zh']]) {
    assert.equal(dshGoLocale(value), 'en', String(value))
  }
})

test('clipCodePoints: code-point safe clipping never splits surrogate pairs', () => {
  assert.equal(clipCodePoints('abcdef', 4), 'abc\u2026')
  assert.equal(clipCodePoints('abc', 3), 'abc')
  assert.equal(clipCodePoints('\u{1F600}\u{1F600}', 2), '\u{1F600}\u{1F600}')
  assert.equal(clipCodePoints('\u{1F600}\u{1F600}', 1), '\u2026')
  const clipped = clipCodePoints('\u{1F600}'.repeat(20), 9)
  assert.equal(codePoints(clipped), 9)
  assert.ok(clipped.endsWith('\u2026'))
  assert.equal(clipCodePoints('\u{1F600}'.repeat(20), 9).isWellFormed(), true)
  assert.equal(clipCodePoints('  a\n b\u0000c  ', 40), 'a b c')
  assert.equal(clipCodePoints(undefined, 10), '')
  assert.equal(clipCodePoints('abc', 0), '')
})

test('overview data: active snapshot builds deterministic localized models without input mutation', () => {
  const rows = [
    mission('M7', {
      title: 'Build the native overview \u{1F680} with a title long enough to clip only when needed',
      status: 'active',
      execution: 'executing',
      kind: 'build',
      owner: 'worker:ada',
      tasks: { total: 5, done: 2, open: 2, inProgress: 1, dropped: 0 },
    }),
    mission('M8', {
      title: 'Survey the bridge',
      status: 'completed',
      execution: 'idle',
      kind: 'survey',
      owner: null,
      tasks: { total: 0, done: 0, open: 0, inProgress: 0, dropped: 0 },
    }),
  ]
  const input = snapshot(rows, { missions: 12, done: 4, open: 6, inProgress: 3, executing: 2 })
  const copy = JSON.parse(JSON.stringify(input))

  const zh = buildOverviewData(input, 'zh-CN')
  const en = buildOverviewData(input, 'en-US')
  assert.deepEqual(input, copy, 'the snapshot must not be mutated')
  assert.deepEqual(buildOverviewData(input, 'zh-CN'), zh, 'zh output is deterministic')
  assert.deepEqual(buildOverviewData(input, 'en-US'), en, 'en output is deterministic')

  for (const [locale, data] of [['zh', zh], ['en', en]]) {
    assert.deepEqual(sorted(data), ['headline', 'locale', 'missions', 'note', 'state', 'totals'])
    assert.equal(data.state, 'on')
    assert.equal(data.locale, locale)
    assert.ok(typeof data.headline === 'string' && data.headline.length > 0)
    assert.ok(typeof data.note === 'string' && data.note.length > 0)
    assert.deepEqual(sorted(data.totals), ['done', 'executing', 'inProgress', 'missions', 'open'])
    assert.deepEqual(data.totals, { missions: 12, done: 4, open: 6, inProgress: 3, executing: 2 })
    assert.equal(data.missions.length, 2)
    assertJsonSafe(data, `${locale} overview data`)
    assert.equal(bytes(data) <= DSH_GO_OVERVIEW_DATA_MAX_BYTES, true)
  }

  assert.match(zh.headline, /Tower/)
  assert.match(en.headline, /Tower/)
  const zhFirst = zh.missions[0]
  const zhSecond = zh.missions[1]
  const enFirst = en.missions[0]
  assert.deepEqual(sorted(zhFirst), ['icon', 'subtitle', 'title', 'tone', 'trailing'])
  assert.ok(zhFirst.title.startsWith('M7 \u00b7 Build the native overview'))
  assert.ok(codePoints(zhFirst.title) <= DSH_GO_MAX_MISSION_TITLE)
  assert.ok(zhFirst.title.endsWith('\u2026'))
  assert.match(zhFirst.subtitle, /进行中/)
  assert.match(zhFirst.subtitle, /执行中/)
  assert.match(zhFirst.subtitle, /构建/)
  assert.match(zhFirst.subtitle, /worker:ada/)
  assert.match(enFirst.subtitle, /Active/)
  assert.match(enFirst.subtitle, /Executing/)
  assert.match(enFirst.subtitle, /Build/)
  assert.match(enFirst.subtitle, /worker:ada/)
  assert.equal(zhFirst.tone, 'info')
  assert.equal(zhFirst.icon, 'running')
  assert.equal(zhFirst.trailing, '任务 2/5')
  assert.equal(enFirst.trailing, '2/5 tasks')
  assert.equal(zhSecond.trailing, '无任务')
  assert.equal(enSecondTrailing(en), 'No tasks')
  assert.doesNotMatch(zhSecond.subtitle, /null|undefined/)
  assert.doesNotMatch(en.missions[1].subtitle, /null|undefined/)
  for (const item of [...zh.missions, ...en.missions]) {
    assert.ok(DOCUMENTED_ICONS.has(item.icon), `icon ${item.icon} must be documented`)
    assert.ok(TONES.has(item.tone), `tone ${item.tone} must be documented`)
    for (const field of ['title', 'subtitle', 'trailing']) {
      assert.equal(typeof item[field], 'string')
      assert.ok(item[field].length > 0, `${field} must be non-empty`)
      assert.ok(codePoints(item[field]) <= (field === 'title' ? DSH_GO_MAX_MISSION_TITLE : field === 'subtitle' ? DSH_GO_MAX_MISSION_SUBTITLE : DSH_GO_MAX_MISSION_TRAILING))
    }
  }
})

function enSecondTrailing(en) {
  return en.missions[1].trailing
}

// (helper kept beside the assertion that uses it; hoisted for readability)

test('overview data: every status, execution and kind label is localized (zh/en)', () => {
  const statuses = ['planned', 'active', 'blocked', 'paused', 'completed', 'merged', 'abandoned', 'draft']
  const executions = ['executing', 'idle']
  const kinds = ['build', 'survey', 'artifact']
  for (const status of statuses) {
    for (const execution of executions) {
      for (const kind of kinds) {
        const input = snapshot([mission('M1', { status, execution, kind, owner: null })], { missions: 1 })
        for (const locale of ['zh', 'en']) {
          const data = buildOverviewData(input, locale)
          const item = data.missions[0]
          assert.ok(item.subtitle.includes(DSH_GO_STATUS_LABELS[locale][status]), `${locale} ${status} status label`)
          assert.ok(item.subtitle.includes(DSH_GO_EXECUTION_LABELS[locale][execution]), `${locale} ${execution} execution label`)
          assert.ok(item.subtitle.includes(DSH_GO_KIND_LABELS[locale][kind]), `${locale} ${kind} kind label`)
          assert.equal(item.subtitle.includes(' \u00b7  \u00b7 '), false)
          if (locale === 'zh') {
            assert.equal(item.subtitle.startsWith('Active'), false)
            assert.equal(item.subtitle.includes(`\u00b7 ${status} \u00b7`), false, `raw status ${status} must not leak into zh labels`)
          }
          assert.ok(TONES.has(item.tone))
          assert.ok(DOCUMENTED_ICONS.has(item.icon))
          assert.ok(codePoints(item.subtitle) <= DSH_GO_MAX_MISSION_SUBTITLE)
        }
      }
    }
  }
  const unknown = snapshot([mission('M2', { status: 'mystery', execution: 'sleepy', kind: 'unknown-kind', owner: '' })], { missions: 1 })
  const zhUnknown = buildOverviewData(unknown, 'zh').missions[0]
  const enUnknown = buildOverviewData(unknown, 'en').missions[0]
  assert.match(zhUnknown.subtitle, /未知状态/)
  assert.match(zhUnknown.subtitle, /未知/)
  assert.match(zhUnknown.subtitle, /其他/)
  assert.doesNotMatch(zhUnknown.subtitle, /mystery|sleepy|unknown-kind/)
  assert.match(enUnknown.subtitle, /Unknown status/)
  assert.match(enUnknown.subtitle, /Other/)
  assert.doesNotMatch(enUnknown.subtitle, /mystery|sleepy|unknown-kind/)
  assert.equal(zhUnknown.tone, 'muted')
  assert.equal(enUnknown.tone, 'muted')
})

test('overview data: off, unavailable, null and malformed snapshots are honest and leak nothing', () => {
  const off = buildOverviewData({ active: false, available: false, reason: 'mode-off', revision: null, missions: [], totals: {} }, 'zh')
  assert.equal(off.state, 'off')
  assert.deepEqual(off.totals, { missions: null, done: null, open: null, inProgress: null, executing: null })
  assert.deepEqual(off.missions, [])
  assert.match(off.headline, /Tower/)
  assert.doesNotMatch(JSON.stringify(off), /mode-off|reason|revision/)

  for (const input of UNAVAILABLE_MODES) {
    for (const locale of ['zh', 'en', undefined, 'fr-FR']) {
      const data = buildOverviewData(input, locale)
      const expectedState = input && input.reason === 'mode-off' && input.active === false && input.available === false ? 'off' : 'unavailable'
      assert.equal(data.state, expectedState, `state for ${JSON.stringify(input)} (${String(locale)})`)
      assert.deepEqual(data.totals, { missions: null, done: null, open: null, inProgress: null, executing: null })
      assert.deepEqual(data.missions, [])
      assert.equal(dshGoLocale(locale), data.locale)
      const json = JSON.stringify(data)
      assert.doesNotMatch(json, /secret|ENOENT|state\.json|invented-reason|session-unavailable|mode-off|Error:|undefined/)
      assert.ok(codePoints(data.headline) >= 1)
      assert.ok(codePoints(data.note) >= 1)
      assertJsonSafe(data, 'inactive overview data')
    }
  }

  // The active-empty projection is still on, with real zero totals and no invented rows.
  for (const locale of ['zh', 'en']) {
    const empty = buildOverviewData(snapshot([], {}), locale)
    assert.equal(empty.state, 'on')
    assert.deepEqual(empty.totals, { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 })
    assert.deepEqual(empty.missions, [])
    assert.match(empty.headline, /Tower/)
  }
})

test('overview data: bounded missions, code-point clipping, sanitized counts and malformed rows', () => {
  const rows = []
  for (let index = 0; index < 30; index += 1) {
    rows.push(
      mission(`M${index + 1}`, {
        title: `${'\u{1F600}'.repeat(120)}\nline\u0000two`,
        execution: 'executing',
        owner: `owner-${'\u{1F600}'.repeat(80)}`,
        tasks: { total: 100000 + index, done: 99999, open: 1, inProgress: 1, dropped: 0 },
      }),
    )
  }
  rows.splice(2, 0, null, 'not-a-row', 7, [])
  const input = snapshot(rows, { missions: 30, done: 7, open: 20, inProgress: 4, executing: 9 })
  const original = JSON.parse(JSON.stringify(input))
  for (const locale of ['zh', 'en']) {
    const data = buildOverviewData(input, locale)
    assert.equal(data.missions.length, DSH_GO_MAX_MISSIONS)
    for (const [index, item] of data.missions.entries()) {
      assert.ok(item.title.startsWith(`M${index + 1} \u00b7 `), `order preserved at ${index}`)
      assert.ok(codePoints(item.title) <= DSH_GO_MAX_MISSION_TITLE)
      assert.ok(item.title.endsWith('\u2026'))
      assert.ok(codePoints(item.subtitle) <= DSH_GO_MAX_MISSION_SUBTITLE)
      assert.ok(codePoints(item.trailing) <= DSH_GO_MAX_MISSION_TRAILING)
      assert.doesNotMatch(JSON.stringify(item), /line|undefined|NaN|Infinity|\\u0000|\\n/)
    }
    assertJsonSafe(data, `${locale} bounded data`)
  }
  assert.deepEqual(input, original, 'clipping must not mutate snapshot rows')

  const malformed = snapshot(
    [
      null,
      mission('M1', { title: undefined, owner: 17, tasks: undefined, status: 3, kind: null, execution: [] }),
      mission('M2', { title: 'ok', owner: null, tasks: { total: 3, done: 9, open: 0, inProgress: 0, dropped: 0 } }),
    ],
    { missions: 1e20, done: -3, open: 'x', inProgress: NaN, executing: 4.9 },
  )
  const sanitized = buildOverviewData(malformed, 'en')
  assert.deepEqual(sanitized.totals, {
    missions: Number.MAX_SAFE_INTEGER,
    done: 0,
    open: 0,
    inProgress: 0,
    executing: 4,
  })
  assert.equal(sanitized.missions.length, 2)
  assert.equal(sanitized.missions[0].title, 'M1')
  assert.equal(sanitized.missions[1].trailing, '3/3 tasks', 'done is clamped to total for display')
  assert.doesNotMatch(JSON.stringify(sanitized), /undefined|NaN|Infinity|null/)
  assert.ok(DSH_GO_MAX_OWNER >= 1)
})

test('overview view: static v1 tree is deterministic, localized, bound and within budgets', () => {
  const dataStates = [
    buildOverviewData(snapshot([mission('M1'), mission('M2', { status: 'completed' })], { missions: 2 }), 'zh'),
    buildOverviewData(snapshot([], {}), 'zh'),
    buildOverviewData({ active: false, available: false, reason: 'mode-off' }, 'zh'),
    buildOverviewData(null, 'zh'),
  ]
  const zh = buildOverviewView({ locale: 'zh-CN' })
  const en = buildOverviewView({ locale: 'en-US' })
  assert.deepEqual(buildOverviewView({ locale: 'zh-CN' }), zh)
  assert.deepEqual(buildOverviewView({ locale: 'fr-FR' }), en, 'odd locales deterministically fall back to en')
  assert.deepEqual(buildOverviewView(undefined), en)
  assert.deepEqual(buildOverviewView({}), en)
  assert.deepEqual(buildOverviewView({ locale: 42 }), en)
  assert.deepEqual(buildOverviewView({ locale: 'ZH-cn' }), zh)

  for (const [locale, view, expectedLabels] of [
    ['zh', zh, ['Tower \u72b6\u6001', '\u4efb\u52a1\u7ebf', '\u8fdb\u884c\u4e2d', '\u6267\u884c\u4e2d', '\u5df2\u5b8c\u6210', '\u6700\u8fd1\u4efb\u52a1\u7ebf']],
    ['en', en, ['Tower status', 'Missions', 'In progress', 'Executing', 'Done', 'Recent missions']],
  ]) {
    assert.ok(bytes(view) <= DSH_GO_OVERVIEW_VIEW_MAX_BYTES, `${locale} view bytes`)
    assertJsonSafe(view, `${locale} view`)
    const nodes = viewNodes(view)
    assert.ok(nodes.length <= DSH_GO_OVERVIEW_MAX_NODES, `${locale} node count ${nodes.length}`)
    assert.ok(viewDepth(view) <= DSH_GO_OVERVIEW_MAX_DEPTH, `${locale} depth ${viewDepth(view)}`)
    assert.equal(view.type, 'stack')
    assert.equal(typeof view.title, 'string')
    for (const node of nodes) {
      assert.ok(STATIC_V1_TYPES.has(node.type), `${locale} node type ${node.type}`)
      for (const key of ['action', 'actions', 'options', 'confirm', 'onChange', 'bind', 'submit', 'effect']) {
        assert.equal(Object.hasOwn(node, key), false, `${locale} ${node.type} must stay read-only (no ${key})`)
      }
    }
    const text = JSON.stringify(view)
    for (const label of expectedLabels) assert.ok(text.includes(label), `${locale} view must carry ${label}`)
    assert.doesNotMatch(text, /undefined|function|=>/)
    assert.doesNotMatch(text, /<(?:script|div|span|style)|style=|class=/i)

    const bindings = bindingPaths(view)
    assert.ok(bindings.length > 0)
    assert.equal(bindings.every((binding) => /^data(?:\.[^.\[\]]+|\[\d+\])+$/.test(binding)), true)
    assert.deepEqual([...new Set(bindings)].sort(), [
      'data.headline',
      'data.missions',
      'data.note',
      'data.totals.done',
      'data.totals.executing',
      'data.totals.inProgress',
      'data.totals.missions',
    ])
    for (const data of dataStates) {
      const sameLocaleData = data.locale === locale ? data : buildOverviewData(
        data.state === 'on' ? snapshot([mission('M1'), mission('M2', { status: 'completed' })], { missions: 2 }) : data.state === 'off' ? { active: false, available: false, reason: 'mode-off' } : null,
        locale,
      )
      for (const binding of bindings) {
        assert.equal(hasDataPath(sameLocaleData, binding), true, `${locale} ${data.state}: missing ${binding}`)
      }
      const available = resolveDataPath(sameLocaleData, 'data.missions')
      assert.ok(Array.isArray(available))
    }
  }

  // Metrics and list rows are bindings; only labels are literals. In
  // unavailable/off states the metric bindings resolve to null (the app shows an
  // em dash) while the list binding resolves to [].
  const metrics = viewNodes(zh).filter((node) => node.type === 'metric')
  assert.equal(metrics.length, 4)
  for (const metric of metrics) {
    assert.equal(typeof metric.label, 'string')
    assert.deepEqual(sorted(metric.value), ['$'])
    assert.match(metric.value.$, /^data\.totals\./)
  }
  const list = viewNodes(zh).find((node) => node.type === 'list')
  assert.deepEqual(list.items, { $: 'data.missions' })
  const unavailableData = buildOverviewData({ active: false, available: false, reason: 'mode-off' }, 'zh')
  for (const metric of metrics) {
    assert.equal(resolveDataPath(unavailableData, metric.value.$), null)
  }
  assert.deepEqual(resolveDataPath(unavailableData, list.items.$), [])

  // The returned tree is fresh each call: mutating one does not poison the next.
  const mutated = buildOverviewView({ locale: 'en' })
  mutated.children.push({ type: 'text', text: 'mutated' })
  assert.deepEqual(buildOverviewView({ locale: 'en' }), en)
})

test('strip data: localized bounded text for every state and count', () => {
  const expectedActive = {
    zh: {
      0: 'Tower 开启 \u00b7 无任务线',
      1: 'Tower 开启 \u00b7 1 任务线',
      42: 'Tower 开启 \u00b7 42 任务线',
      999: 'Tower 开启 \u00b7 999 任务线',
      1000: 'Tower 开启 \u00b7 999+ 任务线',
      100000: 'Tower 开启 \u00b7 999+ 任务线',
    },
    en: {
      0: 'Tower on \u00b7 no missions',
      1: 'Tower on \u00b7 1 mission',
      42: 'Tower on \u00b7 42 missions',
      999: 'Tower on \u00b7 999 missions',
      1000: 'Tower on \u00b7 999+ missions',
      100000: 'Tower on \u00b7 999+ missions',
    },
  }
  for (const count of [0, 1, 42, 999, 1000, 100000]) {
    const input = snapshot([], { missions: count })
    for (const locale of ['zh', 'en']) {
      const strip = buildStripData(input, locale)
      assert.deepEqual(sorted(strip), ['icon', 'text', 'tone'])
      assert.equal(strip.icon, 'tool')
      assert.equal(strip.tone, 'good')
      assert.equal(strip.text, expectedActive[locale][count])
      assert.ok(codePoints(strip.text) >= 1 && codePoints(strip.text) <= DSH_GO_STRIP_MAX_CODE_POINTS)
      assert.doesNotMatch(strip.text, /undefined|null|NaN|Infinity/)
      assert.deepEqual(buildStripData(input, locale), strip)
    }
  }
  assert.equal(codePoints(buildStripData(snapshot([], { missions: 100000 }), 'en').text), 24, 'largest en strip fits exactly 24 code points')

  for (const [input, expectedZh, expectedEn, tone] of [
    [{ active: false, available: false, reason: 'mode-off' }, 'Tower 关闭', 'Tower off', 'muted'],
    [{ active: false, available: false, reason: 'session-unavailable' }, 'Tower 不可用', 'Tower unavailable', 'muted'],
    [null, 'Tower 不可用', 'Tower unavailable', 'muted'],
    [undefined, 'Tower 不可用', 'Tower unavailable', 'muted'],
    [{ active: false, available: false, reason: '/home/secret/state.json', error: 'ENOENT /secret' }, 'Tower 不可用', 'Tower unavailable', 'muted'],
    [{ active: true, available: true, totals: {}, missions: 'bad' }, 'Tower 不可用', 'Tower unavailable', 'muted'],
  ]) {
    const zh = buildStripData(input, 'zh')
    const en = buildStripData(input, 'en')
    assert.deepEqual(zh, { text: expectedZh, icon: 'tool', tone })
    assert.deepEqual(en, { text: expectedEn, icon: 'tool', tone })
    assert.equal(buildStripData(input, 'fr-FR').text, expectedEn)
    assert.equal(buildStripData(input, undefined).text, expectedEn)
    for (const strip of [zh, en]) {
      assert.ok(codePoints(strip.text) >= 1 && codePoints(strip.text) <= DSH_GO_STRIP_MAX_CODE_POINTS)
      assert.doesNotMatch(strip.text, /secret|ENOENT|state\.json|\/|undefined/)
    }
  }

  // Active empty/weird counts still produce a bounded, honest non-empty line.
  for (const totals of [{ missions: 0 }, { missions: -5 }, { missions: NaN }, { missions: 1e20 }]) {
    for (const locale of ['zh', 'en', undefined]) {
      const strip = buildStripData(snapshot([], totals), locale)
      assert.ok(codePoints(strip.text) >= 1 && codePoints(strip.text) <= DSH_GO_STRIP_MAX_CODE_POINTS)
      assert.doesNotMatch(strip.text, /NaN|Infinity|undefined/)
    }
  }
})
