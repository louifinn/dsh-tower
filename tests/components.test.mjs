import './helpers/ptc-stub.mjs'
// Component-surface policy (#120). Principle 11 has three enforceable halves:
// locale coverage for every visible component, a denylist that keeps the host /
// health / recovery / review / merge contract out of reach of any switch, and a
// baselined component count. Each fixture below seeds exactly one failure, so
// the gate cannot quietly lose a tooth.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  checkForbidden,
  checkGroupLabelCoverage,
  checkKeyClassifications,
  checkLocaleCoverage,
  checkRowOverrides,
  mergeCordisPatches,
  parseComponentSurface,
  parseCordisPatch,
  renderComponentSurface,
  validateComponentSurface,
} from '../domain/components.js'
import { PRESET_LOCALES, ROW_LOCALES, rowLocalePaths } from '../scripts/generate-capability-locale.mjs'
import { configSurface } from '../domain/config/schema.js'
import { LEGACY_TOOL_REPLACEMENTS } from '../host/tool-profiles.js'
import { parseBaseline, validateSurfaceBaselineKey } from '../domain/surface.js'
import { readBaseline } from '../scripts/lib/surface.mjs'
import {
  checkComponents,
  checkReviewPolicySurface,
  checkRowLabelSources,
  checkRowLocaleCoverage,
  checkShippedPatchCoverage,
  discoverShippedPatches,
  liveKeyTypes,
} from '../scripts/check-components.mjs'
import { removeTemp } from './helpers/cleanup.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8')
const fixture = (name) => JSON.parse(read(`tests/fixtures/component-surface/${name}`))
const realSurface = () => parseComponentSurface(read('scripts/component-surface.json'))
const realLocales = () => ({
  'locale/en.json': JSON.parse(read('locale/en.json')),
  'locale/zh.json': JSON.parse(read('locale/zh.json')),
})
// #276: the separate ui-bundle patch and meta locale files are retired; the
// root package is the one shipped Cordis patch.
const realMergedPatch = () =>
  mergeCordisPatches({
    'cordis.patch.yml': parseCordisPatch(read('cordis.patch.yml')),
  })

// The files `checkComponents` reads from a root, so the integration proofs below
// can tamper with a throwaway copy instead of the worktree.
const GATE_FILES = [
  'cordis.patch.yml',
  'scripts/component-surface.json',
  'scripts/surface-baseline.json',
  'docs/reference/component-surface.md',
  'docs/adr/0005-component-surface.md',
  // The surface decisions cite this ADR as growth evidence.
  'docs/adr/0006-mission-shapes.md',
  // ADR 0027 is cited as the dated tuning-only exemption for spawn.followMain
  // and the M324 config-key replacement decision (#359).
  'docs/adr/0027-model-pool-and-routing.md',
  // M326 (#263/#267): dated tuning-only exemptions for scheduler.enabled,
  // scheduler.autoMerge and the plan.autoReview settings key cite these ADRs.
  'docs/adr/0018-autonomous-mission-dag-scheduler.md',
  'docs/adr/0021-plan-auto-review.md',
  'host/tool-registry.js',
  'locale/en.json',
  'locale/zh.json',
  // #137: the copy gate reads the generated row labels and the glossary.
  ...rowLocalePaths(),
  // #F22: the Web client string catalogue and the preset runtime failures.
  'client.locales.js',
  'host/presets.js',
  // #F69: the spawn-precondition failures and the environment-health remedies.
  'app/spawn-prechecks.js',
  'host/doctor.js',
  'GLOSSARY.md',
]

// The real registry imports the Host runtime, which a throwaway root cannot
// resolve. #138 makes the gate import the table, so the integration copies get a
// self-contained module with the same export contract.
const REGISTRY_STUB = `// Test stub: only the exported route table matters to the gate.
export const OPERATIONAL_TOOLS = new Map()
`

function gateRoot(transforms = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-components-'))
  for (const relative of GATE_FILES) {
    const target = path.join(dir, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const source = relative === 'host/tool-registry.js' ? REGISTRY_STUB : read(relative)
    fs.writeFileSync(target, transforms[relative] ? transforms[relative](source) : source)
  }
  return dir
}

test('the shipped component surface passes every rule and classifies all 83 keys', async () => {
  const report = await checkComponents(root)
  assert.deepEqual(report.findings.filter((entry) => entry.level === 'error'), [])
  assert.equal(report.surface.keys.length, configSurface().count)
  // #237 added spawn.preflightTimeoutMs; #224 adds lockHolds.maxBytes and lockHolds.retention as keys 61-62; #271 adds diagnostics.timing as key 63; #348 adds the four perf keys as keys 64-67.
  // M323 adds spawn.rule and spawn.agentCanEditRule as keys 68-69 (ADR 0026/0027 rule.set gate).
  // M325 (#276) adds ui.enabled as key 70 and retires the tower-ui visible row.
  // M326 (#263/#267) adds scheduler.{enabled,autoMerge,fallbackIntervalMs} and plan.autoReview: 74 keys.
  // M327 (#266, ADR 0020) adds forge.{provider,remote} and landing.{default,mergeMethod}: 78 keys.
  // #406 (M338) adds the five nested worktrees.autoCleanup booleans as keys 79-83: 83 keys, still 24 sections and 12 visible components.
  assert.equal(report.surface.keys.length, 83)
  assert.equal(new Set(report.surface.keys.map((key) => key.name)).size, 83)
  for (const leaf of ['enabled', 'includeAbandoned', 'includeSandboxes', 'includeReviewCheckouts', 'includeLeftovers']) {
    const entry = report.surface.keys.find((key) => key.name === `worktrees.autoCleanup.${leaf}`)
    assert.ok(entry, `worktrees.autoCleanup.${leaf} is classified`)
    assert.equal(entry.class, 'optional-config')
    assert.equal(report.live.keyTypes[entry.name], 'boolean')
    assert.equal(entry.exemption.issue, '#406')
    assert.match(entry.exemption.reason, /Tuning-only/i)
  }
  assert.equal(report.surface.keys.some((key) => key.name === 'worktrees.autoCleanup'), false, 'the nested object is not one opaque key')
  assert.ok(report.surface.keys.some((key) => key.name === 'ui.enabled' && key.class === 'optional-config'))
  const uiKey = report.surface.keys.find((key) => key.name === 'ui.enabled')
  assert.match(uiKey.exemption.reason, /Tuning-only presentation preference/)
  assert.equal(uiKey.exemption.issue, '#276')
  assert.deepEqual(report.live.patch.visible, [
    'tower',
    'tower-skills',
    'tower-batch',
    'tower-import',
    'tower-leases',
    'tower-tests',
    'tower-board',
    'tower-archive',
    'tower-hmr',
    'preset-tower-reviewer',
    'tower-survey',
    'tower-artifact',
  ])
  assert.equal(report.live.patch.visible.includes('tower-ui'), false)
  for (const className of ['core', 'optional-config', 'forbidden-to-disable']) {
    assert.ok(
      report.surface.keys.some((key) => key.class === className),
      `at least one key is classified ${className}`,
    )
  }
  // #136: no shipped key is `optional-component` any more. A config boolean that
  // only mirrors a row *is* the second switch the row model removed, so the class
  // stays available in the schema but must not claim a key.
  assert.deepEqual(
    report.surface.keys.filter((key) => key.class === 'optional-component').map((key) => key.name),
    [],
  )
  // #122: the shipped boolean-route table is empty — a review, merge or host
  // tool is never a switch.
  assert.deepEqual(report.live.registry, {})
  assert.deepEqual(report.surface.gateableTools, [])
})

test('the generated reference is a rendering of the source of truth, not prose', () => {
  const baseline = readBaseline(root)
  const expected = renderComponentSurface(realSurface(), { baselineDate: baseline.date })
  assert.equal(read('docs/reference/component-surface.md'), expected)
  for (const row of realSurface().keys) {
    assert.ok(expected.includes(`| \`${row.name}\` | \`${row.class}\` |`), `reference lists ${row.name}`)
  }
})

test('the review-policy decision is dated and count-consistent (#M42)', () => {
  const surface = realSurface()
  const baseline = readBaseline(root)
  const reference = read('docs/reference/component-surface.md')
  const adr = read(surface.adr)

  assert.match(surface.date, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(surface.date, '2026-11-01', 'the reclassification carries its own decision date')
  assert.match(
    adr,
    new RegExp(`## Addendum \\(wave 5\\)[\\s\\S]*?- Date: ${surface.date}`),
    'ADR 0005 records the wave-5 decision on the surface decision date',
  )
  assert.match(adr, /one tri-state control/)
  assert.match(adr, /not a component row/)
  assert.match(adr, /54 config keys, 11 visible components/)
  assert.match(reference, new RegExp(`decision date: ${surface.date}`))

  // The dated decision is count-consistent with the source of truth and the
  // baseline: the historical reclassification moved no key and no component,
  // later tuned additions (#348 perf keys, #276 ui.enabled) are counted in both,
  // and the #276 retirement removes the tower-ui row (13 -> 12 visible).
  assert.equal(surface.keys.length, 83)
  assert.equal(baseline.surfaces.configKeys.value, 83)
  assert.equal(realMergedPatch().visible.length, 12)
  assert.equal(baseline.surfaces.components.value, 12)
})

test('the review policy is one tri-state control, not a component row (#M42)', () => {
  const surface = realSurface()
  const live = { configKeys: configSurface().keys, patch: realMergedPatch() }
  assert.deepEqual(checkReviewPolicySurface(surface, live), [])

  // The policy key is configuration, never a switch, and the removed boolean
  // alias is not a classified row any more.
  assert.equal(surface.keys.find((key) => key.name === 'review.mode').class, 'core')
  assert.equal(surface.keys.some((key) => key.name === 'review.requireReview'), false)
  assert.ok(!surface.components.some((component) => /review.*policy|^review$|^review-mode/.test(component.id)))
  assert.equal(surface.components.filter((component) => component.id === 'preset-tower-reviewer').length, 1)

  // A review-policy row is refused.
  const policyRow = {
    ...surface,
    components: surface.components.map((component) =>
      component.id === 'tower-board' ? { ...component, id: 'review-policy' } : component,
    ),
  }
  assert.ok(checkReviewPolicySurface(policyRow, live).some((entry) => entry.code === 'review-policy-row'))

  // No component row may own the control, through `allowedOverrides` ...
  const allowed = {
    ...surface,
    components: surface.components.map((component) =>
      component.id === 'tower-board' ? { ...component, allowedOverrides: ['review.mode'] } : component,
    ),
  }
  assert.ok(checkReviewPolicySurface(allowed, live).some((entry) => entry.code === 'review-policy-switch'))

  // ... or through the shipped `config:` block, whatever value it picks.
  const rowPolicy = {
    ...live,
    patch: {
      ...live.patch,
      rows: live.patch.rows.map((row) =>
        row.id === 'tower-board' ? { ...row, configOverrides: [{ key: 'review.mode', value: 'off' }] } : row,
      ),
    },
  }
  assert.ok(checkReviewPolicySurface(surface, rowPolicy).some((entry) => entry.code === 'review-policy-switch'))

  // The required-mode gate must stay recorded as non-disableable.
  const noGate = { ...surface, forbidden: surface.forbidden.filter((capability) => capability.id !== 'review') }
  assert.ok(checkReviewPolicySurface(noGate, live).some((entry) => entry.code === 'review-policy-gate'))

  // The reviewer row is not mutually exclusive with the policy.
  const exclusive = {
    ...surface,
    forbidden: surface.forbidden.map((capability) =>
      capability.id === 'review' ? { ...capability, rowIds: ['preset-tower-reviewer'] } : capability,
    ),
  }
  assert.ok(checkReviewPolicySurface(exclusive, live).some((entry) => entry.code === 'review-policy-exclusive'))
})

test('the component count is baselined next to the other surfaces', () => {
  const baseline = readBaseline(root)
  assert.equal(baseline.surfaces.components.value, realMergedPatch().visible.length)
  assert.equal(baseline.surfaces.components.value, 12)
  // The seed keeps the 2.0.4 history: the 4 -> 1 contraction, the #121 growth
  // back to individually switchable optional rows, the wave-2 rows (#133
  // tower-board, #135 tower-archive, #134 tower-ui) and the #276 retirement of
  // the separate tower-ui row are recorded decisions.
  assert.equal(baseline.surfaces.components.seed, 4)
  const decisions = baseline.surfaces.components.decisions
  assert.equal(decisions.length, 8)
  assert.deepEqual(
    decisions.map((decision) => [decision.from, decision.to]),
    [
      [4, 1],
      [1, 8],
      [8, 9],
      [9, 10],
      [10, 11],
      [11, 12],
      [12, 13],
      [13, 12],
    ],
  )
  for (const [index, decision] of decisions.entries()) {
    assert.match(decision.date, /^\d{4}-\d{2}-\d{2}$/)
    // The historical decisions cite the component-surface ADR; the shape wave
    // decisions (tower-survey #148/#149, then tower-artifact #159) cite theirs;
    // the #276 contraction returns to ADR 0005.
    assert.equal(
      decision.adr,
      index === 5 || index === 6 ? 'docs/adr/0006-mission-shapes.md' : 'docs/adr/0005-component-surface.md',
    )
  }
  // The 13 -> 12 contraction is dated on the 3.0 UI merge date and carries
  // its own explicit decision.
  assert.deepEqual(
    { from: decisions[7].from, to: decisions[7].to, date: decisions[7].date, adr: decisions[7].adr },
    { from: 13, to: 12, date: '2026-12-21', adr: 'docs/adr/0005-component-surface.md' },
  )
})

test('a component or config-key contraction without a decision fails, unlike sections and tools', () => {
  const current = readBaseline(root)
  const ratcheted = parseBaseline({
    ...current,
    surfaces: {
      ...current.surfaces,
      components: { seed: 4, value: 1, decisions: [] },
    },
  })
  const findings = validateSurfaceBaselineKey(ratcheted, 'components', {
    components: 1,
    liveNames: { components: ['tower-bundle'] },
  })
  assert.ok(findings.some((entry) => entry.code === 'broken-chain'))
  assert.match(findings[0].message, /every count change needs a decision record/)

  // #138: the config-key surface is two-way too. Removing a switch is a
  // capability decision, so a pure shrink without a record no longer passes.
  const shrink = parseBaseline({
    ...current,
    surfaces: { ...current.surfaces, configKeys: { seed: 64, value: 63, decisions: [] } },
  })
  const shrinkFindings = validateSurfaceBaselineKey(shrink, 'configKeys', {
    configKeys: 63,
    liveNames: { configKeys: [] },
  })
  assert.ok(shrinkFindings.some((entry) => entry.code === 'broken-chain'))
  assert.match(shrinkFindings[0].message, /every count change needs a decision record/)

  // A dated decision naming an ADR is the way through.
  const recorded = parseBaseline({
    ...current,
    surfaces: {
      ...current.surfaces,
      configKeys: {
        seed: 64,
        value: 63,
        decisions: [{ from: 64, to: 63, date: '2026-11-03', adr: 'docs/adr/0005-component-surface.md' }],
      },
    },
  })
  assert.deepEqual(
    validateSurfaceBaselineKey(recorded, 'configKeys', { configKeys: 63, liveNames: { configKeys: [] } }, {
      exists: (relative) => relative === 'docs/adr/0005-component-surface.md',
    }),
    [],
  )

  // Sections keep the ADR 0004 cheap-shrink rule.
  const sectionShrink = parseBaseline({
    ...current,
    surfaces: { ...current.surfaces, sections: { seed: 15, value: 14, decisions: [] } },
  })
  assert.deepEqual(
    validateSurfaceBaselineKey(sectionShrink, 'sections', { sections: 14, liveNames: { sections: [] } }),
    [],
  )
})

test('parseCordisPatch separates visible rows, internal sections and plugin ids', () => {
  const patch = parseCordisPatch(read('cordis.patch.yml'))
  assert.deepEqual(patch.visible, [
    'tower',
    'tower-skills',
    'tower-batch',
    'tower-import',
    'tower-leases',
    'tower-tests',
    'tower-board',
    'tower-archive',
    'tower-hmr',
    'preset-tower-reviewer',
    'tower-survey',
    'tower-artifact',
  ])
  assert.deepEqual(
    patch.rows.map((row) => row.id),
    [
      'tower',
      'tower-host',
      'preset-tower-worker',
      'tower-skills',
      'tower-batch',
      'tower-import',
      'tower-leases',
      'tower-tests',
      'tower-board',
      'tower-archive',
      'tower-hmr',
      'preset-tower-reviewer',
      'tower-survey',
      'preset-tower-survey',
      'preset-tower-survey-sandbox',
      'tower-artifact',
    ],
  )
  assert.equal(patch.rows.find((row) => row.id === 'tower').kind, 'group')
  assert.equal(patch.rows.find((row) => row.id === 'tower-host').scope, 'internal')
  assert.equal(patch.rows.find((row) => row.id === 'preset-tower-worker').scope, 'internal')
  assert.ok(!patch.rows.some((row) => row.id === 'tower-worker-policy'), 'plugin ids are not components')
  assert.equal(patch.rows.find((row) => row.id === 'tower-survey').kind, 'group')
  assert.equal(patch.rows.find((row) => row.id === 'preset-tower-survey').scope, 'internal')
  assert.equal(patch.rows.find((row) => row.id === 'preset-tower-survey-sandbox').scope, 'internal')

  // #138: the row's own scalar config is captured as full key paths, while the
  // row metadata and the nested `plugins:` configs are not.
  assert.deepEqual(patch.rows.find((row) => row.id === 'tower-host').configOverrides, [
    { key: 'mode.allowAgentControl', value: 'true' },
    { key: 'mode.workspaceLock', value: 'true' },
    { key: 'mode.workspaceLockScope', value: 'all' },
    { key: 'mode.planModePolicy', value: 'clear' },
    { key: 'mode.ralphPolicy', value: 'stop' },
    { key: 'init.autoGitInit', value: 'true' },
    { key: 'send.interruptDefault', value: 'false' },
    { key: 'spawn.staleMs', value: '30000' },
  ])
  assert.deepEqual(patch.rows.find((row) => row.id === 'preset-tower-worker').configOverrides, [])
  assert.deepEqual(patch.rows.find((row) => row.id === 'preset-tower-reviewer').configOverrides, [])

  // #276: the separate ui-bundle patch no longer exists; the root patch is the
  // only shipped patch and its visible rows exclude the retired tower-ui row.
  assert.equal(patch.visible.includes('tower-ui'), false)
  assert.equal(fs.existsSync(path.join(root, 'ui-bundle', 'cordis.patch.yml')), false)
})

test('a boolean or behaviour knob cannot hide a capability on the optional-config class (#138)', () => {
  const surface = realSurface()
  const live = { keyTypes: liveKeyTypes() }
  assert.deepEqual(checkKeyClassifications(surface, live), [])

  const drop = (name) => ({
    ...surface,
    keys: surface.keys.map((key) => (key.name === name ? { ...key, exemption: undefined } : key)),
  })
  const noExemption = checkKeyClassifications(drop('send.interruptDefault'), live)
  assert.ok(noExemption.some((entry) => entry.code === 'boolean-class' && /send\.interruptDefault/.test(entry.message)))

  // A recorded exemption must name a tuning-only nature, not just exist.
  const wrongReason = {
    ...surface,
    keys: surface.keys.map((key) =>
      key.name === 'send.interruptDefault' ? { ...key, exemption: { ...key.exemption, reason: 'it was already like this' } } : key,
    ),
  }
  assert.ok(checkKeyClassifications(wrongReason, live).some((entry) => entry.code === 'boolean-exemption'))

  // The recorded behaviour knobs are reviewed on the same axis.
  const noKnob = checkKeyClassifications(drop('spawn.requireLease'), live)
  assert.ok(noKnob.some((entry) => entry.code === 'boolean-class' && /spawn\.requireLease/.test(entry.message)))

  // The exemption is only legal on a reviewed boolean/knob.
  const offAxis = {
    ...surface,
    keys: surface.keys.map((key) =>
      key.name === 'docs.boardLocation' ? { ...key, exemption: { ...surface.keys.find((entry) => entry.name === 'send.interruptDefault').exemption } } : key,
    ),
  }
  assert.ok(checkKeyClassifications(offAxis, live).some((entry) => entry.code === 'exemption-invalid'))

  // A knob recorded in the source of truth but absent from the live schema fails.
  const staleKnob = { ...surface, behaviorKnobs: [...surface.behaviorKnobs, 'ghost.requireLease'] }
  assert.ok(checkKeyClassifications(staleKnob, live).some((entry) => entry.code === 'behavior-knob-unknown'))
})

test('a row may only override the config its component owns (#138)', () => {
  const surface = realSurface()
  const live = { configKeys: configSurface().keys, patch: realMergedPatch() }
  assert.deepEqual(checkRowOverrides(surface, live), [])

  const withRow = (id, configOverrides) => ({
    ...live,
    patch: { ...live.patch, rows: live.patch.rows.map((row) => (row.id === id ? { ...row, configOverrides } : row)) },
  })
  const foreign = checkRowOverrides(surface, withRow('tower-board', [{ key: 'mode.workspaceLock', value: 'true' }]))
  assert.ok(foreign.some((entry) => entry.code === 'row-override-foreign' && /tower-board/.test(entry.message)))

  // #133/#135/#136 shapes: a removed switch is not a live key, so a row cannot
  // keep it working from config.
  for (const key of ['docs.board', 'archive.enabled', 'tests.enabled']) {
    const findings = checkRowOverrides(surface, withRow('tower-board', [{ key, value: 'false' }]))
    assert.ok(
      findings.some((entry) => entry.code === 'row-override-unknown' && entry.message.includes(key)),
      `${key} must not be a row override`,
    )
  }

  // A component cannot allow itself a forbidden-to-disable key, and cannot name
  // a key that does not exist. The removed `review.requireReview` boolean is not
  // a live key any more, so allowing it is the same failure as any ghost key.
  const forbidden = {
    ...surface,
    components: surface.components.map((component) =>
      component.id === 'tower-board' ? { ...component, allowedOverrides: ['review.maxRoundsPerReviewer'] } : component,
    ),
  }
  assert.ok(checkRowOverrides(forbidden, live).some((entry) => entry.code === 'row-override-forbidden'))
  const unknown = {
    ...surface,
    components: surface.components.map((component) =>
      component.id === 'tower-board' ? { ...component, allowedOverrides: ['ghost.key'] } : component,
    ),
  }
  assert.ok(checkRowOverrides(unknown, live).some((entry) => entry.code === 'component-override-unknown'))
  const removedAlias = {
    ...surface,
    components: surface.components.map((component) =>
      component.id === 'tower-board' ? { ...component, allowedOverrides: ['review.requireReview'] } : component,
    ),
  }
  assert.ok(
    checkRowOverrides(removedAlias, live).some(
      (entry) => entry.code === 'component-override-unknown' && /review\.requireReview/.test(entry.message),
    ),
    'the removed review alias must not come back through allowedOverrides',
  )
})

test('every shipped cordis.patch.yml is discovered and accounted for (#138)', () => {
  const discovered = discoverShippedPatches(root)
  assert.deepEqual(discovered, ['cordis.patch.yml'])
  assert.deepEqual(checkShippedPatchCoverage(discovered), [])

  const extra = [...discovered, 'packages/tower-extra/cordis.patch.yml']
  assert.ok(
    checkShippedPatchCoverage(extra).some(
      (entry) => entry.code === 'patch-unclassified' && /tower-extra/.test(entry.message),
    ),
  )

  const missing = discovered.filter((file) => file !== 'cordis.patch.yml')
  assert.ok(
    checkShippedPatchCoverage(missing).some(
      (entry) => entry.code === 'patch-missing' && /cordis\.patch\.yml/.test(entry.message),
    ),
  )
  // #276: a legacy ui-bundle/cordis.patch.yml restored on disk is an
  // unclassified shipped patch and fails closed until removed.
  assert.ok(
    checkShippedPatchCoverage([...discovered, 'ui-bundle/cordis.patch.yml']).some(
      (entry) => entry.code === 'patch-unclassified' && /ui-bundle/.test(entry.message),
    ),
  )
})

// F59: a shipped patch is read by users on the plugin page, so its comments are
// copy, not internal history. #163 folded legacy direct tools into then-live
// names, and 3.0 replaced those with registered direct tools or tower_script
// facade calls; a stale name teaches the reader to call a tool that no longer
// exists. The retired-name list is not restated here: it comes from
// LEGACY_TOOL_REPLACEMENTS, the same table the docs gate (`scripts/check-docs.mjs`)
// reads, so the two checks cannot drift into two lists.
const RETIRED_TOOL_NAMES = Object.keys(LEGACY_TOOL_REPLACEMENTS)

/** Retired tool ids in `text`, whole-name matched so comments are covered too. */
const retiredToolNamesIn = (text) =>
  RETIRED_TOOL_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(text))

test('F59: no shipped cordis.patch.yml names a retired tool, not even in a comment', () => {
  const shipped = discoverShippedPatches(root)
  assert.deepEqual(shipped, ['cordis.patch.yml'])
  for (const file of shipped) {
    const names = retiredToolNamesIn(read(file))
    assert.deepEqual(
      names.map((name) => `${file} names the retired tool "${name}"; use ${LEGACY_TOOL_REPLACEMENTS[name]}`),
      [],
      `${file} ships a retired tool name (F59); the merged tool is the current name`,
    )
  }

  // The detector has teeth: a comment that still pairs `tower_status` /
  // `tower_doctor` with their old roles is reported, so a future edit cannot
  // quietly reintroduce the F59 stale copy.
  const stale = `${read('cordis.patch.yml')}# tower_doctor and tower_status list every disabled row.\n`
  assert.deepEqual(retiredToolNamesIn(stale), ['tower_status', 'tower_doctor'])
  assert.equal(retiredToolNamesIn('tower_inspect with view: doctor\n').length, 0)
})

test('F59/R470: every retired-name suggestion names a callable 3.0 surface, never a retired direct tool', () => {
  for (const [retired, replacement] of Object.entries(LEGACY_TOOL_REPLACEMENTS)) {
    assert.match(
      replacement,
      /^(?:tower_mode|tower_reload)$|^tower_script tower\.[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*\(\{.*\}\)$/,
      `${retired} replacement must be tower_mode/tower_reload or an exact tower_script facade call, got ${replacement}`,
    )
  }
})

test('a shipped row or a live config key without a classification fails', () => {
  const surface = realSurface()
  const live = { configKeys: configSurface().keys, patch: realMergedPatch() }
  assert.deepEqual(validateComponentSurface(surface, live), [])

  const missingRow = {
    ...surface,
    components: surface.components.filter((component) => component.id !== 'tower-skills'),
  }
  assert.ok(
    validateComponentSurface(missingRow, live).some((entry) => entry.code === 'component-unclassified'),
  )

  const missingKey = { ...surface, keys: surface.keys.filter((key) => key.name !== 'dev.reloadDelayMs') }
  assert.ok(validateComponentSurface(missingKey, live).some((entry) => entry.code === 'key-unclassified'))
})

test('fixture: a visible component without three locale strings fails (#120 check 1)', () => {
  const data = fixture('locale-missing.json')
  const surface = parseComponentSurface(data.surface)
  const findings = checkLocaleCoverage(surface, data.locales)
  const missing = findings.filter((entry) => entry.code === 'component-locale')
  assert.equal(missing.length, 1)
  assert.match(missing[0].message, /"disables"/)
  assert.match(missing[0].message, /locale\/zh\.json/)

  // The English entry is covered; adding the missing Chinese string clears it.
  const complete = {
    ...data.locales,
    'locale/zh.json': {
      components: {
        'tower-bundle': { ...data.locales['locale/zh.json'].components['tower-bundle'], disables: '关闭后整个 Tower 一起停用。' },
      },
    },
  }
  assert.deepEqual(checkLocaleCoverage(surface, complete), [])
})

test('fixture: a generated row label needs the three locale strings, even for an internal row (#121)', () => {
  const surface = realSurface()
  const locales = {
    'locale/en.json': JSON.parse(read('locale/en.json')),
    'locale/zh.json': JSON.parse(read('locale/zh.json')),
  }
  assert.deepEqual(checkRowLocaleCoverage(surface, locales, PRESET_LOCALES), [])

  // The worker preset is internal, so the visible-only rule does not cover it;
  // the row-label rule does. Dropping its English entry is a finding.
  const missing = {
    ...locales,
    'locale/en.json': {
      ...locales['locale/en.json'],
      components: { ...locales['locale/en.json'].components },
    },
  }
  delete missing['locale/en.json'].components['preset-tower-worker']
  const dropped = checkRowLocaleCoverage(surface, missing, PRESET_LOCALES)
  assert.ok(
    dropped.some(
      (entry) => entry.code === 'row-locale' && /preset-tower-worker/.test(entry.message) && /locale\/en\.json/.test(entry.message),
    ),
    JSON.stringify(dropped),
  )

  // The mandatory flag is a rendering of the component scope, so it cannot drift.
  const flipped = PRESET_LOCALES.map((row) =>
    row.component === 'preset-tower-worker' ? { ...row, mandatory: false } : row,
  )
  assert.ok(checkRowLocaleCoverage(surface, locales, flipped).some((entry) => entry.code === 'row-locale-scope'))

  // A row label that names no shipped component is refused.
  assert.ok(
    checkRowLocaleCoverage(surface, locales, [{ specifier: 'ghost', component: 'preset-ghost' }]).some(
      (entry) => entry.code === 'row-locale-unknown',
    ),
  )
})

test('fixture: a boolean key that disables a forbidden capability fails (#120 check 2)', () => {
  const data = fixture('forbidden-disabler.json')
  const surface = parseComponentSurface(data.surface)
  const errors = checkForbidden(surface, data.live).filter((entry) => entry.level === 'error')
  assert.ok(errors.some((entry) => entry.code === 'forbidden-disabler'))
  assert.ok(errors.some((entry) => entry.code === 'forbidden-disabler' && /tools\.exposeDoctor/.test(entry.message)))

  // A dated decision is the only way the gate accepts a recorded disabler.
  const recorded = parseComponentSurface({
    ...data.surface,
    forbidden: data.surface.forbidden.map((capability) =>
      capability.id === 'health'
        ? {
            ...capability,
            acceptedSwitches: {
              keys: ['tools.exposeDoctor', 'tools.exposeOperational'],
              decision: {
                date: '2026-10-23',
                ref: 'docs/adr/0005-component-surface.md',
                issue: '#122',
                reason: 'recorded debt until #122 deletes the keys',
              },
            },
          }
        : capability,
    ),
  })
  assert.deepEqual(checkForbidden(recorded, data.live).filter((entry) => entry.level === 'error'), [])

  // A new boolean that removes the same capability is still refused.
  const newSwitch = { ...data.live, registry: { tower_doctor: 'exposeDoctorV2' } }
  assert.ok(
    checkForbidden(recorded, newSwitch).some(
      (entry) => entry.code === 'forbidden-disabler' && /tools\.exposeDoctorV2/.test(entry.message),
    ),
  )

  // A component row may not switch a contract key off either.
  const overriding = {
    ...data.live,
    patch: {
      ...data.live.patch,
      rows: [{ ...data.live.patch.rows[0], overrides: ['requireReview'] }],
    },
  }
  assert.ok(checkForbidden(surface, overriding).some((entry) => entry.code === 'forbidden-override'))

  // Nor may a forbidden capability become its own visible row.
  const exposed = {
    ...data.live,
    patch: {
      ...data.live.patch,
      rows: [{ id: 'tower-doctor', scope: 'visible', kind: 'row', group: false, overrides: [] }],
      visible: ['tower-doctor'],
    },
  }
  assert.ok(checkForbidden(surface, exposed).some((entry) => entry.code === 'forbidden-component'))
})

test('fixture: a group row that defaults a forbidden boolean off fails (#120 check 2, row route)', () => {
  const data = fixture('forbidden-row-override.json')
  const surface = parseComponentSurface(data.surface)
  const errors = checkForbidden(surface, data.live).filter((entry) => entry.level === 'error')
  const overrides = errors.filter((entry) => entry.code === 'forbidden-override')
  assert.equal(overrides.length, 1)
  assert.match(overrides[0].message, /tower-bundle/)
  assert.match(overrides[0].message, /tools\.exposeDoctor:false/)
  assert.match(overrides[0].message, /forbidden-to-disable/)

  // A leaf that is not classified forbidden-to-disable is not an override.
  const tuning = {
    ...data.live,
    patch: {
      ...data.live.patch,
      rows: [{ ...data.live.patch.rows[0], overrides: ['exposeBatch'] }],
    },
  }
  assert.deepEqual(checkForbidden(surface, tuning).filter((entry) => entry.level === 'error'), [])
})

test('fixture: a new boolean route to a review or merge tool fails (#120 check 2, allowlist)', () => {
  const data = fixture('forbidden-tool-route.json')
  const surface = parseComponentSurface(data.surface)
  const errors = checkForbidden(surface, data.live).filter((entry) => entry.level === 'error')
  const routed = errors.filter((entry) => entry.code === 'forbidden-tool-gate' && /tower_merge/.test(entry.message))
  // The merge-gate capability lists no tools of its own; the allowlist is what
  // catches the route, so the finding cannot depend on `capability.tools`.
  assert.equal(routed.length, 1)
  assert.match(routed[0].message, /tools\.exposeBatch/)
  assert.match(routed[0].message, /not a recorded gateable tool/)
  assert.ok(!errors.some((entry) => entry.code === 'forbidden-tool-gate' && /tower_batch/.test(entry.message)))

  // Dropping the undeclared route clears the finding.
  const clean = { ...data.live, registry: { tower_batch: 'exposeBatch', tower_doctor: 'exposeDoctor' } }
  assert.deepEqual(checkForbidden(surface, clean).filter((entry) => entry.level === 'error'), [])
})

test('fixture: a component count that moved without a decision fails (#120 check 3)', () => {
  const data = fixture('count-moved.json')
  const live = { components: data.live.length, liveNames: { components: data.live } }
  const findings = validateSurfaceBaselineKey(parseBaseline(data.baseline), 'components', live)
  assert.ok(findings.some((entry) => entry.code === 'stale-baseline'))
  assert.match(findings[0].message, /components grew from the committed baseline 1 to 2/)

  // A decision record naming an ADR authorizes the growth.
  const withDecision = parseBaseline({
    ...data.baseline,
    surfaces: {
      ...data.baseline.surfaces,
      components: {
        seed: 1,
        value: 2,
        decisions: [{ from: 1, to: 2, date: '2026-10-23', adr: 'docs/adr/0005-component-surface.md' }],
      },
    },
  })
  assert.deepEqual(
    validateSurfaceBaselineKey(withDecision, 'components', live, {
      exists: (relative) => relative === 'docs/adr/0005-component-surface.md',
    }),
    [],
  )

  // Editing the value without any decision breaks the chain even when the live
  // count happens to match.
  const moved = parseBaseline({
    ...data.baseline,
    surfaces: {
      ...data.baseline.surfaces,
      components: { seed: 1, value: 2, decisions: [] },
    },
  })
  assert.ok(validateSurfaceBaselineKey(moved, 'components', live).some((entry) => entry.code === 'broken-chain'))
})

test('a baseline without a components entry is refused', () => {
  const baseline = readBaseline(root)
  const withoutComponents = {
    schema: baseline.schema,
    date: baseline.date,
    surfaces: {
      configKeys: baseline.surfaces.configKeys,
      sections: baseline.surfaces.sections,
      tools: baseline.surfaces.tools,
    },
  }
  assert.throws(() => parseBaseline(withoutComponents), /components/)
})

test('integration: a row that owns the review policy fails the gate (#M42, #M66)', async () => {
  const cases = [
    ['mode', 'mode: off', 'review-policy-switch', /review\.mode/],
    // The removed alias is no longer a policy switch: a row that still sets it
    // fails as an unknown row override, which is the physical-removal proof.
    ['alias', 'requireReview: false', 'row-override-unknown', /review\.requireReview/],
  ]
  for (const [label, block, code, message] of cases) {
    const dir = gateRoot({
      'cordis.patch.yml': (text) =>
        text.replace(
          /^(\s*)spawn:\s*$/m,
          (line, indent) => `${indent}review:\n${indent}  ${block}\n${indent}spawn:`,
        ),
    })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false, label)
      assert.ok(
        report.findings.some((entry) => entry.code === code && message.test(entry.message)),
        `${label}: ${JSON.stringify(report.findings, null, 2)}`,
      )
    } finally {
      removeTemp(dir)
    }
  }
})

test('integration: the #133/#135/#136 shapes and a foreign override fail the gate (#138)', async () => {
  const hostConfig = (block) => (text) =>
    text.replace(
      /^(            send:\n              interruptDefault: false\n)/m,
      (match) => `${match}${block}`,
    )
  const cases = [
    ['docs', '            docs:\n              board: false\n'],
    ['archive', '            archive:\n              enabled: false\n'],
    ['tests', '            tests:\n              enabled: false\n'],
  ]
  for (const [label, block] of cases) {
    const dir = gateRoot({ 'cordis.patch.yml': hostConfig(block) })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false)
      assert.ok(
        report.findings.some((entry) => entry.code === 'row-override-unknown'),
        `${label}: ${JSON.stringify(report.findings, null, 2)}`,
      )
    } finally {
      removeTemp(dir)
    }
  }

  const dir = gateRoot({
    'cordis.patch.yml': (text) =>
      text.replace(
        "    - id: tower-board\n      name: 'dsh-tower/board'",
        "    - id: tower-board\n      name: 'dsh-tower/board'\n      config:\n        mode:\n          workspaceLock: true",
      ),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'row-override-foreign' && /tower-board/.test(entry.message)),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a shipped patch outside the policy or a listed patch that is missing fails (#138)', async () => {
  const extra = gateRoot()
  try {
    fs.mkdirSync(path.join(extra, 'packages', 'tower-extra'), { recursive: true })
    fs.writeFileSync(path.join(extra, 'packages', 'tower-extra', 'cordis.patch.yml'), '- insert:\n    - id: tower-extra\n')
    const report = await checkComponents(extra)
    assert.equal(report.ok, false)
    assert.ok(report.findings.some((entry) => entry.code === 'patch-unclassified'))
  } finally {
    removeTemp(extra)
  }

  const missing = gateRoot()
  try {
    fs.rmSync(path.join(missing, 'cordis.patch.yml'))
    const report = await checkComponents(missing)
    assert.equal(report.ok, false)
    assert.ok(report.findings.some((entry) => entry.code === 'patch-missing'))
  } finally {
    removeTemp(missing)
  }
})

test('integration: a new OPERATIONAL_TOOLS route to tower_merge fails the gate', async () => {
  const dir = gateRoot({
    'host/tool-registry.js': (text) =>
      text.replace('new Map()', "new Map([['tower_merge', 'exposeBatch']])"),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'forbidden-tool-gate' && /tower_merge/.test(entry.message)),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

// F11: a reformatted table (trailing comma, one entry per line) or a rewritten
// `Map.set(...)` route must still be imported and checked, or a forbidden switch
// could be added without the gate noticing.
test('F11: an imported route table with a trailing comma and Map.set routes is checked', async () => {
  const dir = gateRoot({
    'host/tool-registry.js': () => read('tests/fixtures/component-surface/registry-routes.txt'),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'forbidden-tool-gate' && /tower_merge/.test(entry.message)),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: an unreadable or exportless registry fails closed (#138)', async () => {
  for (const source of ['', 'export const NOPE = new Map()\n', 'export const OPERATIONAL_TOOLS = []\n']) {
    const dir = gateRoot({ 'host/tool-registry.js': () => source })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false)
      assert.ok(
        report.findings.some((entry) => entry.code === 'registry-unreadable'),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }

  // A missing file is not the legitimate empty table either.
  const dir = gateRoot()
  try {
    fs.rmSync(path.join(dir, 'host/tool-registry.js'))
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(report.findings.some((entry) => entry.code === 'registry-unreadable'))
  } finally {
    removeTemp(dir)
  }
})

test('the root language meta states the tower group off consequence (#132)', () => {
  const surface = realSurface()
  const locales = realLocales()
  assert.deepEqual(checkGroupLabelCoverage(surface, locales), [])
  for (const file of ['locale/en.json', 'locale/zh.json']) {
    const consequence = locales[file].components.tower.disables
    assert.ok(
      locales[file].meta.description.includes(consequence),
      `${file} meta.description carries the off consequence verbatim`,
    )
  }
  const stripped = {
    ...locales,
    'locale/en.json': {
      ...locales['locale/en.json'],
      meta: { ...locales['locale/en.json'].meta, description: 'Mission planning, isolated worktrees.' },
    },
  }
  assert.ok(checkGroupLabelCoverage(surface, stripped).some((entry) => entry.code === 'group-locale'))
})

test('a retired separate-package row needs no meta label and every remaining visible row has a source (#134/#276)', () => {
  const surface = realSurface()
  assert.equal(surface.components.some((component) => component.id === 'tower-ui'), false)
  for (const file of ['ui-bundle/package.json', 'ui-bundle/cordis.patch.yml', 'ui-bundle/locale/en.json', 'ui-bundle/locale/zh.json']) {
    assert.equal(fs.existsSync(path.join(root, file)), false, `${file} is retired`)
  }
  assert.deepEqual(checkRowLabelSources(realMergedPatch(), ROW_LOCALES), [])
  const withoutBoard = ROW_LOCALES.filter((row) => row.component !== 'tower-board')
  assert.ok(
    checkRowLabelSources(realMergedPatch(), withoutBoard).some(
      (entry) => entry.code === 'row-locale-missing' && /tower-board/.test(entry.message),
    ),
  )
})

test('integration: a restored legacy ui-bundle/cordis.patch.yml is unclassified and fails the gate (#276)', async () => {
  const dir = gateRoot()
  try {
    fs.mkdirSync(path.join(dir, 'ui-bundle'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'ui-bundle', 'cordis.patch.yml'),
      '- insert:\n    - id: tower-ui\n      name: \'dsh-tower-ui\'\n',
    )
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'patch-unclassified' && /ui-bundle\/cordis\.patch\.yml/.test(entry.message)),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a group meta description without the off consequence fails the gate (#132)', async () => {
  const dir = gateRoot({
    'locale/en.json': (text) => {
      const data = JSON.parse(text)
      data.meta.description = 'Mission planning, isolated worktrees.'
      return `${JSON.stringify(data, null, 2)}\n`
    },
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'group-locale'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

// #137: the copy gate. Each case tampers one user-facing field on a throwaway
// root, so the shipped copy passes and a leak fails with a greppable code.
const tamperLocale = (text, edit) => {
  const data = JSON.parse(text)
  edit(data)
  return `${JSON.stringify(data, null, 2)}\n`
}

test('integration: config-key syntax in an English off sentence fails the copy gate (#137)', async () => {
  const dir = gateRoot({
    'locale/en.json': (text) =>
      tamperLocale(text, (data) => {
        data.components['tower-tests'].disables += ' With gates.requireTests:true planning is refused.'
      }),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'locale-copy-config-key'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a bare tool id in the Chinese off sentence fails the copy gate (#137)', async () => {
  const dir = gateRoot({
    'locale/zh.json': (text) =>
      tamperLocale(text, (data) => {
        data.components['tower-batch'].disables = '不再注册 tower_batch；任务线、合并与其他能力继续工作。'
      }),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'locale-copy-tool-id'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: an untranslated English noun in Chinese copy fails the copy gate (#137)', async () => {
  const dir = gateRoot({
    'locale/zh.json': (text) =>
      tamperLocale(text, (data) => {
        data.components['tower-batch'].summary = '把 mission 收进一个批次。'
      }),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some(
        (entry) => entry.code === 'locale-copy-untranslated' && /mission/.test(entry.message),
      ),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a glossary term mismatch between zh and en fails the copy gate (#137)', async () => {
  const dir = gateRoot({
    'locale/zh.json': (text) =>
      tamperLocale(text, (data) => {
        data.components.tower.disables = '关闭该行等同于卸载 Tower：不再保留任何工具、预置或技能。'
      }),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some(
        (entry) => entry.code === 'locale-glossary' && /预设/.test(entry.message),
      ),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a hand-written root component label that drifts from the copy gate fails (#137/#276)', async () => {
  const dir = gateRoot({
    'locale/en.json': (text) =>
      tamperLocale(text, (data) => {
        data.components['tower-board'].summary += ' With gates.requireTests:true the board is required.'
      }),
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'locale-copy-config-key'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a missing GLOSSARY.md fails the copy gate (#137)', async () => {
  const dir = gateRoot()
  try {
    fs.rmSync(path.join(dir, 'GLOSSARY.md'))
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'glossary-missing'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

// #F22: the Web client string catalogue and the preset runtime failures are
// copy-gate surfaces too. The shipped pair passes; one planted leak per surface
// must turn the gate red with a surface-specific code.
test('integration: a clean throwaway root passes the copy gate, including the #F22 surfaces', async () => {
  const dir = gateRoot()
  try {
    const report = await checkComponents(dir)
    assert.deepEqual(report.findings.filter((entry) => entry.level === 'error'), [])
  } finally {
    removeTemp(dir)
  }
})

test('integration: a config key or tool id in the client catalogue fails the gate (#F22)', async () => {
  for (const [from, to, code] of [
    ["'card.title': ['Tower', 'Tower']", "'card.title': ['Gates.requireTests is on', 'Tower']", 'client-copy-config-key'],
    ["'tool.batch': ['Batch', '批次']", "'tool.batch': ['Batch', 'tower_batch 批次']", 'client-copy-tool-id'],
  ]) {
    const dir = gateRoot({
      'client.locales.js': (text) => {
        assert.ok(text.includes(from), from)
        return text.replace(from, to)
      },
    })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false, `${to} must fail the gate`)
      assert.ok(
        report.findings.some((entry) => entry.code === code),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }
})

test('integration: glossary drift in the client catalogue fails the gate (#F22)', async () => {
  const dir = gateRoot({
    'client.locales.js': (text) => {
      const from = "'tool.review': ['Review', '审查']"
      assert.ok(text.includes(from), from)
      return text.replace(from, "'tool.review': ['Review', '复核']")
    },
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'client-copy-glossary'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a tool id or config key in a preset failure message fails the gate (#F22)', async () => {
  for (const [planted, code] of [
    ['Run tower_resource, then test evidence is required before merging', 'preset-copy-tool-id'],
    ['gates.requireTests is true, so test evidence is required before merging', 'preset-copy-config-key'],
  ]) {
    const dir = gateRoot({
      'host/presets.js': (text) => {
        const from = 'Test evidence is required before merging'
        assert.ok(text.includes(from), from)
        return text.replace(from, planted)
      },
    })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false, `${planted} must fail the gate`)
      assert.ok(
        report.findings.some((entry) => entry.code === code),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }
})

test('integration: a missing client catalogue or preset module fails the copy gate (#F22)', async () => {
  for (const [relative, code] of [
    ['client.locales.js', 'client-catalog-unreadable'],
    ['host/presets.js', 'preset-copy-unreadable'],
  ]) {
    const dir = gateRoot()
    try {
      fs.rmSync(path.join(dir, relative))
      const report = await checkComponents(dir)
      assert.equal(report.ok, false)
      assert.ok(
        report.findings.some((entry) => entry.code === code),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }
})

// #F69: the spawn-precondition failures are runtime copy too. One planted leak
// per internal-identifier family must turn the gate red with its own code, and
// an inline message outside the copy table must be caught as unparsed.
test('integration: a config key, tool id or row id in a spawn-precondition message fails the gate (#F69)', async () => {
  for (const [planted, code] of [
    ['Cannot spawn: spawn.requireLease is on but no lease is held', 'precheck-copy-config-key'],
    ['Cannot spawn: acquire the lease with tower_resource first', 'precheck-copy-tool-id'],
    ['Cannot spawn: switch the tower-leases row back on in the plugin page', 'precheck-copy-row-id'],
  ]) {
    const dir = gateRoot({
      'app/spawn-prechecks.js': (text) => {
        const from = 'subagents service is unavailable; cannot spawn'
        assert.ok(text.includes(from), from)
        return text.replace(from, planted)
      },
    })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false, `${planted} must fail the gate`)
      assert.ok(
        report.findings.some((entry) => entry.code === code),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }
})

test('integration: a raw preset id in a spawn-precondition message fails the gate (#F69)', async () => {
  const dir = gateRoot({
    'app/spawn-prechecks.js': (text) => {
      const from = 'fillCopy(ERROR_COPY.presetMissing, { preset: presetLabel(preset) })'
      assert.ok(text.includes(from), from)
      return text.replace(from, 'fillCopy(ERROR_COPY.presetMissing, { preset })')
    },
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'precheck-copy-raw-preset'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

test('integration: a spawn-precondition message outside the copy table fails the gate (#F69)', async () => {
  const dir = gateRoot({
    'app/spawn-prechecks.js': (text) => {
      const from =
        "if (!subagents) throw new TowerToolError('spawn-unavailable', fillCopy(ERROR_COPY.spawnUnavailable))"
      assert.ok(text.includes(from), from)
      return text.replace(
        from,
        "if (!subagents) throw new TowerToolError('spawn-unavailable', 'spawn.requireLease is set')",
      )
    },
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false)
    assert.ok(
      report.findings.some((entry) => entry.code === 'precheck-copy-unparsed'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

// #F84: the review-disabled refusal belongs to the role contract now. The gate's
// unused-entry rule is what makes "keep the duplicate in the table so the gate
// stays quiet" impossible: re-adding it without a reader turns the gate red.
test('integration: a re-added review-disabled copy entry with no reader fails the gate (#F84)', async () => {
  const anchor = `  leaseForeignHolder: 'lease "{lease}" is held by "{holder}", not by this tower',`
  const planted =
    "  reviewDisabled: 'review before merging is turned off in this project\\'s plugin configuration, so a reviewer cannot be started and a review cannot be recorded',"
  const dir = gateRoot({
    'app/spawn-prechecks.js': (text) => {
      assert.ok(text.includes(anchor), anchor)
      return text.replace(anchor, `${anchor}\n${planted}`)
    },
  })
  try {
    const report = await checkComponents(dir)
    assert.equal(report.ok, false, 'an unused copy entry must fail the gate')
    assert.ok(
      report.findings.some((entry) => entry.code === 'precheck-copy-unused'),
      JSON.stringify(report.findings, null, 2),
    )
  } finally {
    removeTemp(dir)
  }
})

// #F69: the doctor remedy is the action a reader follows. A tool id, config key
// or row id planted in it must be caught by the action scanner, not excused as
// if it were a diagnostic detail.
test('integration: a tool id or config key in an environment-health remedy fails the gate (#F69)', async () => {
  for (const [planted, code] of [
    ['run tower_recover clear-stale-lock force:true to repair the environment', 'doctor-copy-tool-id'],
    ['set spawn.requireLease and restart DSH to repair the environment', 'doctor-copy-config-key'],
    ['switch the tower-leases row back on in the plugin page and restart DSH', 'doctor-copy-row-id'],
  ]) {
    const dir = gateRoot({
      'host/doctor.js': (text) => {
        const from = 'switch the missing preset row back on in the plugin page and restart DSH'
        assert.ok(text.includes(from), from)
        return text.replace(from, planted)
      },
    })
    try {
      const report = await checkComponents(dir)
      assert.equal(report.ok, false, `${planted} must fail the gate`)
      assert.ok(
        report.findings.some((entry) => entry.code === code),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }
})

test('integration: a missing precheck or doctor module fails the runtime copy gate (#F69)', async () => {
  for (const [relative, code] of [
    ['app/spawn-prechecks.js', 'precheck-copy-unreadable'],
    ['host/doctor.js', 'doctor-copy-unreadable'],
  ]) {
    const dir = gateRoot()
    try {
      fs.rmSync(path.join(dir, relative))
      const report = await checkComponents(dir)
      assert.equal(report.ok, false)
      assert.ok(
        report.findings.some((entry) => entry.code === code),
        JSON.stringify(report.findings, null, 2),
      )
    } finally {
      removeTemp(dir)
    }
  }
})
