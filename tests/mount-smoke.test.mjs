// Contract tests for the mount smoke's expected-surface derivation.
//
// These are the cheap half of #95: they pin the oracle (module name -> tool id,
// skill file -> skill name, one top-level bundle row) without booting a host.
// The real loaded-surface proof is `npm run smoke:mount`.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fixtures } from '../scripts/mount-smoke/fixtures.mjs'
import {
  BUNDLE_CHILD_IDS,
  BUNDLE_ID,
  CLIENT_CHUNKS,
  CLIENT_ENTRY_ID,
  CLIENT_EXTERNALS,
  CLIENT_INJECTS,
  DEFAULT_OFF_ROW_IDS,
  INDEX_TOOL_IDS,
  OPTIONAL_ROW_IDS,
  PRESET_IDS,
  PRESET_ROWS,
  PRESET_SPECIFIERS,
  SHELL_LESS_PRESET_IDS,
  SHELL_MODULES,
  SHELL_MODULE_BY_TOOL,
  SHELL_PRESET_IDS,
  checkBundleRow,
  checkClientEntry,
  checkPresetLabels,
  checkPresetRows,
  checkPresetShellComposition,
  checkRowStates,
  compareIds,
  defaultOffToolIds,
  expectedShellModule,
  expectedSkillIds,
  expectedToolIds,
  failedEntryStates,
  pendingEntryStates,
  toolIdForModule,
} from '../scripts/mount-smoke/surface.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('tool module names are internal facade handlers; only the optional reload module is a direct tool', () => {
  assert.equal(toolIdForModule('inspect.js'), null, 'tower_inspect is now an internal read handler behind tower_script')
  assert.equal(toolIdForModule('views/doctor.js'), null, 'view implementations under tools/views/ are not tool modules')
  assert.equal(toolIdForModule('import.js'), null, 'import.* methods live inside tower_script')
  assert.equal(toolIdForModule('reload.js'), 'tower_reload', 'the optional HMR row still owns the direct tower_reload tool')
  assert.equal(toolIdForModule('index.js'), null, 'the wiring module registers nothing itself')
})

test('expected tool ids are the 3.0 facade surface: tower_script + tower_mode default, optional tower_reload', () => {
  const modules = fs.readdirSync(path.join(root, 'tools')).filter((name) => name.endsWith('.js'))
  const off = defaultOffToolIds()
  const ids = expectedToolIds(modules)
  // ADR 0026: every declared role exposes tower_script; the host tower adds direct tower_mode and optional tower_reload.
  assert.equal(ids.length, 2, 'the shipped profile mounts tower_mode and tower_script (tower-hmr ships off)')
  assert.deepEqual(ids, ['tower_mode', 'tower_script'])
  assert.deepEqual(ids, [...ids].sort(), 'ids stay sorted for stable diagnostics')
  for (const id of INDEX_TOOL_IDS) assert.ok(ids.includes(id))
  assert.deepEqual([...off], ['tower_reload'])
  assert.ok(!ids.includes('tower_reload'), 'tower_reload is owned by the shipped-off tower-hmr row')
  for (const old of ['tower_init', 'tower_inspect', 'tower_plan', 'tower_mission', 'tower_spawn', 'tower_complete', 'tower_review', 'tower_merge', 'tower_test', 'tower_batch', 'tower_wait']) {
    assert.ok(!ids.includes(old), `${old} must not be an expected direct tool`)
  }
  const allRowsOn = expectedToolIds(modules, { enabledRows: [...BUNDLE_CHILD_IDS, ...OPTIONAL_ROW_IDS] })
  assert.deepEqual(allRowsOn, ['tower_mode', 'tower_reload', 'tower_script'], 'enabling tower-hmr yields the full 3-tool build surface')
})

test('renamed-tool-id fixture seeds a live Host-registered tool and removes the id the smoke claims', () => {
  const fixture = fixtures.find((entry) => entry.name === 'renamed-tool-id')
  assert.ok(fixture, 'the renamed-tool-id fixture is declared')
  assert.equal(fixture.source, 'index.js', 'the seed must target the Host entry that registers tower_mode directly')
  // The fixture is only meaningful while the id it renames belongs to the
  // registered Host surface the smoke derives. After ADR 0026 the legacy
  // tools/*.js handlers are internal behind tower_script and invisible to the
  // smoke, so a seed mutating one of those could never flip the run red.
  assert.ok(
    INDEX_TOOL_IDS.includes(fixture.toolId),
    `fixture.toolId ${fixture.toolId} is not a registered Host tool id (expected one of ${INDEX_TOOL_IDS.join(', ')})`,
  )
  const modules = fs.readdirSync(path.join(root, 'tools')).filter((name) => name.endsWith('.js'))
  const expected = expectedToolIds(modules)
  assert.ok(expected.includes(fixture.toolId), `the shipped profile expects ${fixture.toolId}`)

  const liveSource = fs.readFileSync(path.join(root, fixture.source), 'utf8')
  const registration = `name: '${fixture.toolId}'`
  const renamed = `name: '${fixture.renamedTo}'`
  assert.ok(
    liveSource.includes(registration),
    `${fixture.source} must still contain the live registration literal ${registration}; update the fixture with the renamed Host tool`,
  )

  // Apply the real fixture seed to a throwaway copy of the live registered
  // source: the seed must replace the Host-visible registration, not a stale
  // literal in an internal handler module.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-mount-fixture-guard-'))
  try {
    fs.copyFileSync(path.join(root, fixture.source), path.join(tmp, fixture.source))
    fixture.seed(tmp)
    const seeded = fs.readFileSync(path.join(tmp, fixture.source), 'utf8')
    assert.equal(seeded, liveSource.replace(registration, renamed), 'the seed changes exactly the registered Host tool id')
    assert.equal(seeded.includes(registration), false, 'the seeded source no longer registers the claimed id')
    assert.ok(seeded.includes(renamed), 'the seeded source registers the renamed id')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  // The red markers are exactly what compareIds emits for the registered
  // surface when the Host loads the renamed id instead of the claimed one.
  const loadedAfterSeed = expected.map((id) => (id === fixture.toolId ? fixture.renamedTo : id))
  assert.deepEqual(compareIds('tool', expected, loadedAfterSeed), fixture.expect)
})

test('expected skill ids are the bundled skill files', () => {
  const files = fs.readdirSync(path.join(root, 'skills')).filter((name) => name.endsWith('.md'))
  const ids = expectedSkillIds(files)
  assert.deepEqual(ids, ['tower-recovery', 'tower-review', 'tower-worker-protocol'])
  assert.equal(ids.length, files.length)
})

test('compareIds names every missing and unexpected id', () => {
  assert.deepEqual(compareIds('tool', ['tower_a', 'tower_b'], ['tower_a', 'tower_renamed']), [
    'tool: missing tower_b',
    'tool: unexpected tower_renamed',
  ])
  assert.deepEqual(compareIds('tool', ['tower_a'], []), ['tool: missing tower_a', 'tool: loaded 0 ids, expected 1'])
})

const baseRows = [
  { id: 'session', name: '@deepseek-ai/dsh-session', group: false },
  { id: 'tools', name: '@deepseek-ai/dsh-tools', group: false },
]
const hostRow = (childIds) => ({
  id: BUNDLE_ID,
  name: 'cordis:group',
  group: true,
  childIds,
})
const optionalRows = () => OPTIONAL_ROW_IDS.map((id) => ({ id, name: `dsh-tower/${id.replace(/^tower-/, '')}` }))
const expectedChildren = [...BUNDLE_CHILD_IDS].sort()
const activeStates = () => {
  const states = { [BUNDLE_ID]: 2 }
  for (const id of [...BUNDLE_CHILD_IDS, ...OPTIONAL_ROW_IDS]) states[id] = 2
  for (const id of DEFAULT_OFF_ROW_IDS) delete states[id]
  return states
}

test('one mandatory host group plus the optional top-level rows is the #121 invariant', () => {
  const failures = checkBundleRow([hostRow(expectedChildren), ...optionalRows(), ...baseRows], activeStates())
  assert.deepEqual(failures, [])
})

test('a host child leaked to the top level is named', () => {
  const children = expectedChildren.filter((id) => id !== 'tower-host')
  const failures = checkBundleRow([hostRow(children), { id: 'tower-host', name: 'dsh-tower' }, ...optionalRows(), ...baseRows], activeStates())
  assert.ok(failures.includes('bundle: tower-host is a top-level row; it must stay nested in tower'))
  assert.ok(failures.includes('bundle: tower is missing child tower-host'))
})

test('a missing host row is named', () => {
  const failures = checkBundleRow([...optionalRows(), ...baseRows], activeStates())
  assert.deepEqual(failures, ['bundle: no top-level tower host row; the bundle did not compose'])
})

test('two host rows fail the single-row invariant', () => {
  const failures = checkBundleRow([hostRow(expectedChildren), hostRow(expectedChildren), ...optionalRows(), ...baseRows], activeStates())
  assert.ok(failures.includes('bundle: found 2 top-level tower rows, expected exactly 1'))
})

test('a missing optional row is named', () => {
  const rows = optionalRows().filter((row) => row.id !== 'tower-batch')
  const failures = checkBundleRow([hostRow(expectedChildren), ...rows, ...baseRows], activeStates())
  assert.ok(failures.includes('bundle: missing optional top-level row tower-batch'))
})

test('the shipped-off dev reload row must not be active', () => {
  const states = { ...activeStates(), 'tower-hmr': 2 }
  const failures = checkBundleRow([hostRow(expectedChildren), ...optionalRows(), ...baseRows], states)
  assert.deepEqual(failures, ['bundle: tower-hmr ships disabled but is active'])
})

test('a composed but not mounted section is reported with its entry state', () => {
  const states = { ...activeStates(), 'tower-skills': 1 }
  const failures = checkBundleRow([hostRow(expectedChildren), ...optionalRows(), ...baseRows], states)
  assert.deepEqual(failures, ['bundle: entry tower-skills is not active (entry state 1)'])
})

test('the presets claim all preset ids', () => {
  assert.deepEqual(PRESET_IDS, ['tower-reviewer', 'tower-survey', 'tower-survey-sandbox', 'tower-worker'])
  assert.deepEqual(
    PRESET_ROWS.map((row) => [row.id, row.name, row.order]),
    [
      ['tower-worker', 'Tower Worker', 60],
      ['tower-reviewer', 'Tower Reviewer', 61],
      ['tower-survey', 'Tower Survey', 62],
      ['tower-survey-sandbox', 'Tower Survey Sandbox', 63],
    ],
  )
})

test('each preset row must mount with its label and no activation diagnostic', () => {
  const loaded = [
    { id: 'tower-worker', name: 'Tower Worker', order: 60 },
    { id: 'tower-reviewer', name: 'Tower Reviewer', order: 61 },
    { id: 'tower-survey', name: 'Tower Survey', order: 62 },
    { id: 'tower-survey-sandbox', name: 'Tower Survey Sandbox', order: 63 },
  ]
  assert.deepEqual(checkPresetRows(loaded), [])

  // A preset that mounts but whose definition fails to activate is a failure.
  assert.deepEqual(checkPresetRows([loaded[0], { ...loaded[1], broken: 'row tower-reviewer-fs is not active' }, loaded[2], loaded[3]]), [
    'preset: tower-reviewer failed to mount: row tower-reviewer-fs is not active',
  ])
  // So is a missing preset, or one that lost its name/order.
  assert.ok(checkPresetRows([loaded[0]]).includes('preset: missing tower-reviewer'))
  assert.ok(checkPresetRows([{ ...loaded[0], name: 'Worker' }, loaded[1]]).some((line) => /name "Worker"/.test(line)))
  assert.ok(checkPresetRows([{ ...loaded[0], order: 99 }, loaded[1]]).some((line) => /order 99/.test(line)))
})

test('every preset row resolves a distinct Plugins-page label', () => {
  assert.deepEqual(PRESET_SPECIFIERS, [
    'dsh-tower/preset-worker',
    'dsh-tower/preset-reviewer',
    'dsh-tower/preset-survey',
    'dsh-tower/preset-survey-sandbox',
  ])
  const labels = {
    'dsh-tower/preset-worker': {
      title: { en: 'Tower Worker preset', zh: 'Tower Worker 预设' },
      description: { en: 'Declares the Tower Worker preset: mandatory dependency, not a switch.', zh: '声明 Tower Worker 预设：强制依赖，不是开关。' },
    },
    'dsh-tower/preset-reviewer': {
      title: { en: 'Tower Reviewer preset', zh: 'Tower Reviewer 预设' },
      description: { en: 'Declares the Tower Reviewer preset: read-only review. When off: nothing reviews.', zh: '声明 Tower Reviewer 预设：只读审查。关闭后：没有审查。' },
    },
    'dsh-tower/preset-survey': {
      title: { en: 'Tower Survey preset', zh: 'Tower Survey 预设' },
      description: { en: 'Declares the Tower Survey preset: read-only inspection of one commit. When off: surveys cannot be planned.', zh: '声明 Tower Survey 预设：只读勘察一个提交。关闭后：无法规划勘察。' },
    },
    'dsh-tower/preset-survey-sandbox': {
      title: { en: 'Tower Survey Sandbox preset', zh: 'Tower Survey Sandbox 预设' },
      description: {
        en: 'The detached-survey dependency: a disposable sandbox that may write and run commands inside its checkout while reading one recorded commit, with no branch and no commit of its own. Mandatory dependency, not a switch: A detached survey cannot be dispatched; shared surveys and build missions keep working.',
        zh: '分离勘察的依赖项：一个一次性沙箱，可在读取一个已记录提交时于检出中写入并运行命令，没有分支，也没有自己的提交。强制依赖，不是开关：无法派发分离勘察；共享检出勘察与普通构建任务线继续工作。',
      },
    },
  }
  assert.deepEqual(checkPresetLabels(labels), [])

  // The old defect was two rows sharing one module and therefore one title.
  const shared = {
    ...labels,
    'dsh-tower/preset-reviewer': { ...labels['dsh-tower/preset-reviewer'], title: labels['dsh-tower/preset-worker'].title },
  }
  assert.ok(checkPresetLabels(shared).some((line) => /share the same en title/.test(line)))
  assert.ok(checkPresetLabels(shared).some((line) => /share the same zh title/.test(line)))
  // A shared description is just as indistinguishable as a shared title.
  const sharedDescription = {
    ...labels,
    'dsh-tower/preset-reviewer': {
      ...labels['dsh-tower/preset-reviewer'],
      description: labels['dsh-tower/preset-worker'].description,
    },
  }
  assert.ok(checkPresetLabels(sharedDescription).some((line) => /share the same en description/.test(line)))

  // Missing metadata, a specifier fallback, or a title that does not name the
  // preset are all failures.
  assert.ok(checkPresetLabels({ ...labels, 'dsh-tower/preset-worker': null }).some((line) => /resolves no locale metadata/.test(line)))
  const fallback = {
    ...labels,
    'dsh-tower/preset-worker': { title: { en: 'dsh-tower/preset-worker', zh: 'x' }, description: { en: 'd', zh: 'd' } },
  }
  assert.ok(checkPresetLabels(fallback).some((line) => /falls back to the module specifier/.test(line)))
  const wrongName = {
    ...labels,
    'dsh-tower/preset-worker': { title: { en: 'Agent preset', zh: '预设' }, description: { en: 'd', zh: 'd' } },
  }
  assert.ok(checkPresetLabels(wrongName).some((line) => /does not name Tower Worker/.test(line)))
})

test('no row may fail or stay pending', () => {
  assert.deepEqual(checkRowStates({ tower: 2, 'tower-host': 2, 'preset-tower-worker': 2 }), [])
  assert.deepEqual(failedEntryStates({ tower: 2, 'tower-skills': 3 }), ['tower-skills'])
  assert.deepEqual(pendingEntryStates({ tower: 1, 'tower-skills': 2 }), ['tower'])
  assert.deepEqual(checkRowStates({ tower: 2, 'tower-skills': 3, 'preset-tower-reviewer': 1 }), [
    'row: tower-skills failed to mount (entry state 3)',
    'row: preset-tower-reviewer is still pending (entry state 1)',
  ])
})

test('CI runs the seeded fixtures against one shared host install', () => {
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/test.yml'), 'utf8')
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['smoke:fixtures'], 'node scripts/mount-smoke/fixtures.mjs')
  assert.match(workflow, /^ {2}mount-fixtures:/m, 'the fixtures run as their own job')
  assert.match(workflow, /npm run smoke:fixtures -- --host-dir/)
  assert.match(
    workflow,
    /^ {8}uses: actions\/cache@5a3ec84eff668545956fd18022155c47e93e2684 # v4\.2\.3$/m,
    'the pinned host install is cached by the SHA-pinned cache action with its version comment',
  )
  assert.match(workflow, /hashFiles\('scripts\/mount-smoke\/host\.json'\)/)
  // W5-D: the required contexts are exactly `mount`, `test (24.9)`,
  // `test (25)` and `test (24.9, windows)`; the fixtures job is evidence, not a
  // merge gate, so it must not borrow one of those names. The frozen legacy
  // `test` job is deleted and must not come back.
  assert.doesNotMatch(workflow, /^ {2}test:$/m, 'the frozen legacy "test" job must stay deleted')
  assert.match(workflow, /^ {4}name: \$\{\{ matrix\.label \}\}$/m, 'the canonical legs pin their required context names')
  const matrixLabels = [...workflow.matchAll(/^ {12}label: (.+)$/gm)].map((match) => match[1])
  assert.deepEqual(matrixLabels, ['test (24.9)', 'test (25)', 'test (24.9, windows)'])
  assert.match(workflow, /^ {10}- os: windows-latest$/m, 'the Windows leg runs on windows-latest')
  assert.match(workflow, /^ {10}- os: ubuntu-latest$/m, 'the required legs stay on ubuntu-latest')
  assert.equal((workflow.match(/^ {4}name: mount$/gm) ?? []).length, 1)
  assert.doesNotMatch(workflow, /^ {4}name: mount-fixtures$/m)
})

test('mount smoke client oracle requires one dsh-tower entry with merged UI metadata and all internal chunks (#276)', () => {
  const clean = {
    source: 'clientModules',
    entries: [{ id: CLIENT_ENTRY_ID, external: CLIENT_EXTERNALS, inject: CLIENT_INJECTS, immediately: true }],
    clientPath: '/profile/node_modules/dsh-tower/client.js',
    chunks: CLIENT_CHUNKS.slice().sort(),
  }
  assert.deepEqual(checkClientEntry(clean), [])
  assert.deepEqual(checkClientEntry({ ...clean, source: 'profile-package' }), [])

  const duplicate = {
    ...clean,
    entries: [...clean.entries, { id: CLIENT_ENTRY_ID, external: CLIENT_EXTERNALS, inject: CLIENT_INJECTS }],
  }
  assert.ok(checkClientEntry(duplicate).some((line) => /found 2 dsh-tower Client entries/.test(line)))

  const legacy = {
    ...clean,
    entries: [...clean.entries, { id: 'dsh-tower-ui', external: CLIENT_EXTERNALS, inject: CLIENT_INJECTS }],
  }
  assert.ok(checkClientEntry(legacy).some((line) => /legacy separate UI client entry present \(dsh-tower-ui\)/.test(line)))

  const missing = { ...clean, entries: [] }
  assert.ok(checkClientEntry(missing).some((line) => /no dsh-tower Client entry/.test(line)))

  const missingMetadata = {
    ...clean,
    entries: [{ id: CLIENT_ENTRY_ID, external: [], inject: [CLIENT_INJECTS[0]] }],
  }
  const metadataFailures = checkClientEntry(missingMetadata)
  assert.ok(metadataFailures.some((line) => line.includes(`missing external ${CLIENT_EXTERNALS[0]}`)))
  assert.ok(metadataFailures.some((line) => line.includes(`missing inject ${CLIENT_INJECTS[1]}`)))
  assert.ok(metadataFailures.some((line) => line.includes(`missing inject ${CLIENT_INJECTS[2]}`)))

  const missingChunk = { ...clean, chunks: clean.chunks.filter((name) => name !== 'client.section.js') }
  assert.deepEqual(checkClientEntry(missingChunk), ['client: dsh-tower internal chunk missing: client.section.js'])
  const extraChunk = { ...clean, chunks: [...clean.chunks, 'client.legacy.js'] }
  assert.deepEqual(checkClientEntry(extraChunk), ['client: unexpected internal chunk client.legacy.js'])
  const wrongPath = { ...clean, clientPath: '/profile/node_modules/dsh-tower/ui-bundle/client.js' }
  assert.ok(checkClientEntry(wrongPath).some((line) => /package-root client\.js/.test(line)))
  assert.ok(checkClientEntry({ error: 'clientModules service is not mounted' }).some((line) => /not mounted/.test(line)))
})

/** Two conditional shell rows as the real rc.4 compositionInventory reports them. */
function shellRows(platform, prefix) {
  return [
    { entryId: `${prefix}-bash`, moduleName: SHELL_MODULE_BY_TOOL.bash, enabled: platform !== 'win32' },
    { entryId: `${prefix}-pwsh`, moduleName: SHELL_MODULE_BY_TOOL.pwsh, enabled: platform === 'win32' },
  ]
}

/** A readable Tower composition capture in the probe's `compositions` shape. */
function towerInventory(platform) {
  const base = (id, moduleName) => ({ entryId: id, moduleName, enabled: true })
  return {
    source: 'compositionInventory',
    presets: {
      'tower-worker': {
        rows: [
          base('tower-worker-policy', 'dsh-tower/worker'),
          base('tower-worker-fs', '@deepseek-ai/dsh-tool-fs'),
          ...shellRows(platform, 'tower-worker'),
        ],
      },
      'tower-reviewer': {
        rows: [
          base('tower-reviewer-policy', 'dsh-tower/reviewer'),
          base('tower-reviewer-fs', '@deepseek-ai/dsh-tool-fs'),
        ],
      },
      'tower-survey': {
        rows: [
          base('tower-survey-policy', 'dsh-tower/survey'),
          base('tower-survey-fs', '@deepseek-ai/dsh-tool-fs'),
        ],
      },
      'tower-survey-sandbox': {
        rows: [
          base('tower-survey-sandbox-policy', 'dsh-tower/survey-sandbox'),
          base('tower-survey-sandbox-fs', '@deepseek-ai/dsh-tool-fs'),
          ...shellRows(platform, 'tower-survey-sandbox'),
        ],
      },
    },
  }
}

test('mount composition oracle (#393): exactly the platform shell for writable presets and none for read-only presets', () => {
  assert.deepEqual(SHELL_MODULES, ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh'])
  assert.deepEqual(SHELL_PRESET_IDS, ['tower-worker', 'tower-survey-sandbox'])
  assert.deepEqual(SHELL_LESS_PRESET_IDS, ['tower-reviewer', 'tower-survey'])
  assert.equal(expectedShellModule('win32'), '@deepseek-ai/dsh-tool-pwsh')
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    assert.equal(expectedShellModule(platform), '@deepseek-ai/dsh-tool-bash', `${platform} selects the POSIX shell`)
  }
  for (const platform of ['win32', 'linux']) {
    assert.deepEqual(checkPresetShellComposition(towerInventory(platform), { platform }), [], `${platform}: shipped composition is green`)
    // The real probe wraps each surface in its `read()` envelope `{ value }`.
    assert.deepEqual(checkPresetShellComposition({ value: towerInventory(platform) }, { platform }), [], `${platform}: probe envelope is green`)
  }
  // The oracle is a pure function of the platform argument: the same captured
  // inventory fails when it is judged against the other platform's polarity.
  const win32Capture = towerInventory('win32')
  const judgedAsPosix = checkPresetShellComposition(win32Capture, { platform: 'linux' })
  assert.ok(judgedAsPosix.some((line) => /tower-worker enabled shell modules \[@deepseek-ai\/dsh-tool-pwsh\], expected \[@deepseek-ai\/dsh-tool-bash\] on linux/.test(line)))
  assert.ok(judgedAsPosix.some((line) => /tower-survey-sandbox enabled shell modules \[@deepseek-ai\/dsh-tool-pwsh\]/.test(line)))
})

test('mount composition oracle (#393) degrades gracefully when compositionInventory is unavailable', () => {
  const unavailable = [
    null,
    undefined,
    {},
    { unavailable: 'agentPresets exposes no compositionInventory' },
    { error: 'compositionInventory exploded' },
    { value: null },
    { value: { unavailable: 'agentPresets exposes no compositionInventory' } },
    { value: { error: 'compositionInventory exploded' } },
    { source: 'some-older-shape', presets: {} },
    { source: 'compositionInventory', presets: null },
  ]
  for (const value of unavailable) {
    assert.deepEqual(checkPresetShellComposition(value, { platform: 'win32' }), [], `unavailable shape ${JSON.stringify(value)} never fails`)
  }
})

test('mount composition oracle (#393) rejects every seeded shell mutation', () => {
  const clone = (value) => JSON.parse(JSON.stringify(value))
  const toggleShell = (rows, prefix, next) => {
    for (const row of rows) {
      if (row.entryId === `${prefix}-bash`) row.enabled = next.bash
      if (row.entryId === `${prefix}-pwsh`) row.enabled = next.pwsh
    }
  }

  // 1. Wrong-platform polarity: bash enabled and pwsh disabled on Windows.
  const swapped = clone(towerInventory('win32'))
  toggleShell(swapped.presets['tower-worker'].rows, 'tower-worker', { bash: true, pwsh: false })
  const swappedFailures = checkPresetShellComposition(swapped, { platform: 'win32' })
  assert.ok(
    swappedFailures.includes(
      'composition: tower-worker enabled shell modules [@deepseek-ai/dsh-tool-bash], expected [@deepseek-ai/dsh-tool-pwsh] on win32',
    ),
    'wrong-platform shell is named',
  )
  assert.ok(swappedFailures.includes('composition: tower-worker enables the wrong-platform shell @deepseek-ai/dsh-tool-bash on win32'))

  // 2. Guards stripped (the real seeded fixture mutation): both shells enabled
  //    on the writable presets in both platforms.
  for (const platform of ['win32', 'linux']) {
    const both = clone(towerInventory(platform))
    toggleShell(both.presets['tower-worker'].rows, 'tower-worker', { bash: true, pwsh: true })
    toggleShell(both.presets['tower-survey-sandbox'].rows, 'tower-survey-sandbox', { bash: true, pwsh: true })
    const bothFailures = checkPresetShellComposition(both, { platform })
    assert.equal(bothFailures.length, 4, 'each writable preset yields the exact-list and wrong-platform failures')
    assert.ok(
      bothFailures.some((line) =>
        line.startsWith('composition: tower-worker enabled shell modules [@deepseek-ai/dsh-tool-bash, @deepseek-ai/dsh-tool-pwsh]'),
      ),
    )
    assert.ok(
      bothFailures.some((line) =>
        line.startsWith('composition: tower-survey-sandbox enabled shell modules [@deepseek-ai/dsh-tool-bash, @deepseek-ai/dsh-tool-pwsh]'),
      ),
    )
  }

  // 3. The platform shell row removed: a writable preset loses its shell.
  const missingShell = clone(towerInventory('linux'))
  missingShell.presets['tower-worker'].rows = missingShell.presets['tower-worker'].rows.filter((row) => !SHELL_MODULES.includes(row.moduleName))
  assert.deepEqual(checkPresetShellComposition(missingShell, { platform: 'linux' }), [
    'composition: tower-worker enabled shell modules [], expected [@deepseek-ai/dsh-tool-bash] on linux',
  ])

  // 4. A read-only preset gains an enabled shell in either polarity.
  for (const id of SHELL_LESS_PRESET_IDS) {
    for (const moduleName of SHELL_MODULES) {
      const leaked = clone(towerInventory('linux'))
      leaked.presets[id].rows.push({ entryId: `${id}-leaked`, moduleName, enabled: true })
      const failures = checkPresetShellComposition(leaked, { platform: 'linux' })
      assert.ok(
        failures.includes(`composition: read-only preset ${id} enables shell modules [${moduleName}], expected none on linux`),
        `${id} with enabled ${moduleName} is rejected`,
      )
    }
    // A disabled shell row on a read-only preset is not an enabled shell.
    const disabled = clone(towerInventory('win32'))
    disabled.presets[id].rows.push({ entryId: `${id}-disabled-bash`, moduleName: SHELL_MODULE_BY_TOOL.bash, enabled: false })
    assert.deepEqual(checkPresetShellComposition(disabled, { platform: 'win32' }), [])
  }

  // 5. A readable inventory missing a Tower preset is not silently accepted.
  const absent = clone(towerInventory('linux'))
  delete absent.presets['tower-worker']
  assert.deepEqual(checkPresetShellComposition(absent, { platform: 'linux' }), [
    'composition: tower-worker is missing from agentPresets.compositionInventory()',
  ])
})

test('mount smoke host pin matches the newest compatibility row', () => {
  const pin = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'mount-smoke', 'host.json'), 'utf8'))
  assert.match(pin.dsh, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
  const row = fs
    .readFileSync(path.join(root, 'COMPATIBILITY.md'), 'utf8')
    .split('\n')
    .find((line) => /^\| \d+\.\d+\.\d+/.test(line))
  assert.ok(row, 'COMPATIBILITY.md needs a verified-host row')
  const verified = row.split('|')[1].trim()
  assert.equal(pin.dsh, verified, 'CI must mount the same host build COMPATIBILITY records; bump both via scripts/mount-smoke/host.json')
})
