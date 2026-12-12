// Concept budget (#84): the live surface equals the committed baseline, the
// generated references carry the same count line, and the brake fails for a
// seeded growth without an ADR or a matching deletion.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'

import { configSurface, resolveTowerConfig } from '../domain/config/schema.js'
import { RecoverInput } from '../domain/contracts/tool-inputs/ops.js'
import {
  RECOVERY_ACTION,
  RECOVERY_CONFIRM,
  RECOVERY_CONFIRM_WORKSPACE_LOCK,
} from '../domain/vocabulary.js'
import {
  parseBaseline,
  surfaceLine,
  validateBaseline,
  validateClassification,
  validateDescriptionBudget,
} from '../domain/surface.js'
import { readBaseline } from '../scripts/lib/surface.mjs'
import { liveSurface } from '../scripts/surface-baseline.mjs'
import {
  definedToolCount,
  definedToolNames,
  recordToolRegistration,
  __testResetToolSurface,
} from '../host/tool-registry.js'
import { runDoctor } from '../host/doctor.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * The tool names docs:check derives from source, reproduced so the test pins
 * the same definition of "documented surface" the docs gate uses.
 */
function documentedToolNames() {
  const modules = fs
    .readdirSync(path.join(root, 'tools'))
    .filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(root, 'tools', name), 'utf8'))
    .join('\n')
  const source =
    fs.readFileSync(path.join(root, 'tools', 'index.js'), 'utf8') +
    modules +
    fs.readFileSync(path.join(root, 'host', 'tool-registry.js'), 'utf8') +
    fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  return [...new Set([...source.matchAll(/name: '(tower_[a-z_]+)'/g)].map((match) => match[1]))]
    .filter((name) => name !== 'tower-control')
    .sort()
}

function baselineFor(values, decisions = {}, seeds = {}) {
  return parseBaseline({
    schema: 1,
    date: '2026-10-23',
    surfaces: {
      configKeys: {
        seed: seeds.configKeys ?? values.configKeys ?? 1,
        value: values.configKeys ?? 1,
        decisions: decisions.configKeys ?? [],
      },
      sections: {
        seed: seeds.sections ?? values.sections ?? 1,
        value: values.sections ?? 1,
        decisions: decisions.sections ?? [],
      },
      tools: {
        seed: seeds.tools ?? values.tools ?? 1,
        value: values.tools ?? 1,
        decisions: decisions.tools ?? [],
      },
      components: {
        seed: seeds.components ?? values.components ?? 1,
        value: values.components ?? 1,
        decisions: decisions.components ?? [],
      },
    },
  })
}

function currentFor(values, names = {}) {
  return {
    configKeys: values.configKeys,
    sections: values.sections,
    tools: values.tools,
    components: values.components ?? 1,
    liveNames: {
      configKeys: names.configKeys ?? [],
      sections: names.sections ?? [],
      tools: names.tools ?? [],
      components: names.components ?? [],
    },
  }
}

test('the live surface equals the committed baseline and is fully classified', () => {
  const current = liveSurface()
  const baseline = readBaseline(root)
  assert.equal(current.configKeys, baseline.surfaces.configKeys.value)
  assert.equal(current.sections, baseline.surfaces.sections.value)
  assert.equal(current.tools, baseline.surfaces.tools.value)
  assert.equal(current.components, baseline.surfaces.components.value)
  assert.equal(current.configKeys, configSurface().count)
  // #120/#121/#133/#134/#135: the component surface is every visible row in
  // every shipped cordis.patch.yml (root + ui-bundle).
  assert.equal(current.components, 13)
  assert.deepEqual(current.liveNames.components, [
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
    'tower-ui',
  ])

  const classification = fs.readFileSync(path.join(root, 'docs', 'reference', 'surface-budget.md'), 'utf8')
  const result = validateClassification(classification, current.liveNames, { baselineDate: baseline.date })
  assert.deepEqual(result.findings, [])

  for (const file of ['config.generated.md', 'tools.generated.md']) {
    const generated = fs.readFileSync(path.join(root, 'docs', 'reference', file), 'utf8')
    const line = surfaceLine({
      configKeys: baseline.surfaces.configKeys.value,
      sections: baseline.surfaces.sections.value,
      tools: baseline.surfaces.tools.value,
    })
    assert.ok(generated.includes(`> Surface: ${line} · baseline ${baseline.date}.`), `${file} carries the generated count line`)
  }

  // #163: no advertised description may exceed the 300-character budget.
  assert.deepEqual(validateDescriptionBudget(current.descriptions), [])
  assert.equal(current.descriptions.length, 23)
  // #118: the count covers the full registered surface, including the two tools
  // index.js registers directly, and agrees with the count docs:check derives.
  assert.equal(current.tools, 23)
  assert.ok(current.liveNames.tools.includes('tower_mode'))
  assert.ok(current.liveNames.tools.includes('tower_mode'))
  assert.deepEqual(current.liveNames.tools, documentedToolNames())

  // #163: per-profile counts and advertised input-schema bytes are baselined.
  // The tower profile is the default mounted surface (mode/control included,
  // optional capability rows excluded); worker/reviewer come from their presets'
  // allow-lists. #202 adds tower_verify to the reviewer allow-list.
  // #286/#239 re-measured the tower profile on 2026-12-02: InitInput now
  // advertises the adopt operator action (+657 bytes). #301 adds tower_inspect's
  // optional `plan` boolean (+170 bytes) to every profile that mounts it.
  assert.deepEqual(current.profiles, {
    tower: { tools: 15, inputBytes: 26395 },
    worker: { tools: 6, inputBytes: 16753 },
    reviewer: { tools: 6, inputBytes: 7864 },
  })
  // #163 Phase 1+2 shrank the advertised schemas and Phase 3 folded the five
  // read-only views into tower_inspect. Each change is a dated decision, so the
  // committed value is the chain's tail, not the seed. #201 added tower_wait,
  // the 22nd tool and the 15th mounted in the tower profile; #202 adds
  // tower_verify to the reviewer profile only. #219 adds the single-form widen
  // object to MissionInput, which is the only cause of that step. #221 adds the
  // review note channel: tower_review's optional `notes` array (reviewer profile)
  // and tower_mission's optional `fold_notes` boolean (every profile that mounts
  // tower_mission).
  assert.equal(baseline.profiles.tower.tools.value, 15)
  assert.equal(baseline.profiles.worker.tools.value, 6)
  assert.equal(baseline.profiles.reviewer.tools.value, 6)
  for (const [profile, bytes] of [['tower', 26395], ['worker', 16753], ['reviewer', 7864]]) {
    const entry = baseline.profiles[profile].inputBytes
    assert.equal(entry.value, bytes, `${profile} inputBytes value`)
    assert.ok(entry.decisions.length > 0, `${profile} contraction has a dated decision`)
    assert.equal(entry.decisions.at(-1).to, bytes, `${profile} decision chain ends at the value`)
    assert.match(entry.decisions.at(-1).date, /^\d{4}-\d{2}-\d{2}$/)
  }
  assert.equal(current.profiles.tower.tools, baseline.profiles.tower.tools.value)
  assert.equal(current.profiles.tower.inputBytes, baseline.profiles.tower.inputBytes.value)
  assert.equal(current.profiles.worker.tools, baseline.profiles.worker.tools.value)
  assert.equal(current.profiles.reviewer.tools, baseline.profiles.reviewer.tools.value)
  // F87/M120 follow-up: the advertised recover contract described only
  // clear-stale-lock after clear-workspace-lock joined the enum, so a caller
  // holding a workspace lock was told the wrong literal. Every clearing action
  // must be named with its own confirmation, in both fields.
  const recoverInput = RecoverInput.properties
  for (const [action, literal] of [
    [RECOVERY_ACTION.clearStaleLock, RECOVERY_CONFIRM],
    [RECOVERY_ACTION.clearWorkspaceLock, RECOVERY_CONFIRM_WORKSPACE_LOCK],
  ]) {
    assert.ok(recoverInput.confirm.description.includes(action), `confirm describes ${action}`)
    assert.ok(recoverInput.confirm.description.includes(literal), `confirm names ${literal}`)
    assert.ok(recoverInput.force.description.includes(action), `force describes ${action}`)
  }
  const generatedTools = fs.readFileSync(path.join(root, 'docs', 'reference', 'tools.generated.md'), 'utf8')
  for (const name of current.liveNames.tools) {
    assert.ok(generatedTools.includes(`| \`${name}\` |`), `tools.generated.md lists ${name}`)
  }

  // #118 fixture: a tool registered directly (outside define()) is counted once
  // the Host entry records it through the same recorder.
  __testResetToolSurface()
  try {
    recordToolRegistration('tower_fixture_direct')
    assert.equal(definedToolCount(), 1)
    assert.deepEqual(definedToolNames(), ['tower_fixture_direct'])
  } finally {
    __testResetToolSurface()
  }
})

test('the tower_inspect doctor view prints the surface counts plus the baseline date', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-surface-doctor-'))
  try {
    const dir = path.join(repo, '.git', 'dsh-tower')
    fs.mkdirSync(dir, { recursive: true })
    const current = liveSurface()
    const tower = {
      root: repo,
      commonDir: path.join(repo, '.git'),
      paths: {
        state: path.join(dir, 'state.json'),
        dir,
        lock: path.join(dir, 'state.lock'),
        gitLock: path.join(dir, 'git.lock'),
      },
      config: resolveTowerConfig({}),
      async load() {
        throw new Error('not initialized')
      },
    }
    const report = await runDoctor({
      tower,
      ctx: { get() { return undefined } },
      agent: null,
      surface: { tools: current.tools },
    })
    const check = report.checks.find((entry) => entry.id === 'surface')
    assert.equal(check.status, 'pass')
    assert.match(check.detail, new RegExp(`^${surfaceLine(current).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    assert.equal(report.surface.line, surfaceLine(current))
    assert.equal(report.surface.configKeys, current.configKeys)
    assert.equal(report.surface.sections, current.sections)
    assert.equal(report.surface.tools, current.tools)
    assert.equal(report.surface.baselineDate, readBaseline(root).date)
    // #118: the doctor line, the generated reference and docs:check agree.
    // #162: the Ralph-stance policy adds the 58th config key; #218 adds
    // spawn.nodeModules as the 59th; #237 adds spawn.preflightTimeoutMs as the
    // 60th; #224 adds lockHolds.maxBytes and lockHolds.retention as the 61st and
    // 62nd, and the lockHolds section as the 17th; #271 adds diagnostics.timing
    // as the 63rd key and the diagnostics section as the 18th.
    assert.equal(report.surface.line, surfaceLine({ configKeys: 63, sections: 18, tools: 23 }))
    assert.equal(current.tools, 23)
    assert.equal(current.tools, documentedToolNames().length)
    const generatedTools = fs.readFileSync(path.join(root, 'docs', 'reference', 'tools.generated.md'), 'utf8')
    assert.ok(generatedTools.includes(`> Surface: ${surfaceLine(current)} · baseline ${readBaseline(root).date}.`))
  } finally {
    removeTemp(repo)
  }
})

test('a baseline that matches the live counts and decision chain passes', () => {
  const baseline = baselineFor({ configKeys: 2 }, {
    configKeys: [{ from: 1, to: 2, date: '2026-10-23', adr: 'docs/adr/0004-surface-budget.md' }],
  }, { configKeys: 1 })
  const findings = validateBaseline(baseline, currentFor({ configKeys: 2, sections: 1, tools: 1 }), {
    exists: (relative) => relative === 'docs/adr/0004-surface-budget.md',
  })
  assert.deepEqual(findings, [])

  // #118: a measurement correction with a reason, a date and a resolving
  // reference authorizes the 27 -> 29 step it names (and only that step).
  const corrected = baselineFor({ configKeys: 2, sections: 1, tools: 29 }, {
    tools: [{
      from: 27,
      to: 29,
      date: '2026-10-23',
      correction: {
        reason: 'the 2.3.0 measurement recorded only the define() path; the shipped surface was always 29',
        date: '2026-10-23',
        ref: 'docs/adr/0004-surface-budget.md',
      },
    }],
  }, { configKeys: 2, tools: 27 })
  assert.deepEqual(
    validateBaseline(corrected, currentFor({ configKeys: 2, sections: 1, tools: 29 }), {
      exists: (relative) => relative === 'docs/adr/0004-surface-budget.md',
    }),
    [],
  )
})

test('growth that is not recorded in the baseline fails', () => {
  const baseline = baselineFor({ configKeys: 1 })
  const findings = validateBaseline(baseline, currentFor({ configKeys: 2, sections: 1, tools: 1 }))
  assert.ok(findings.some((finding) => finding.code === 'stale-baseline'))
  assert.match(findings[0].message, /configKeys grew from the committed baseline 1 to 2/)
})

test('a decision that grows without an existing ADR fails', () => {
  const baseline = baselineFor({ configKeys: 2 }, {
    configKeys: [{ from: 1, to: 2, date: '2026-10-23', adr: 'docs/adr/9999-missing.md' }],
  }, { configKeys: 1 })
  const findings = validateBaseline(baseline, currentFor({ configKeys: 2, sections: 1, tools: 1 }), {
    exists: () => false,
  })
  assert.ok(findings.some((finding) => finding.code === 'growth-without-evidence'))

  // #118: an incomplete correction is not evidence. A reason and a resolving
  // reference are what separate a measurement correction from silent growth.
  const noReason = baselineFor({ configKeys: 2 }, {
    configKeys: [{ from: 1, to: 2, date: '2026-10-23', correction: { date: '2026-10-23' } }],
  }, { configKeys: 1 })
  const noReasonFindings = validateBaseline(noReason, currentFor({ configKeys: 2, sections: 1, tools: 1 }), {
    exists: () => false,
  })
  assert.ok(noReasonFindings.some((finding) => finding.code === 'correction-invalid'))
  assert.ok(noReasonFindings.some((finding) => finding.code === 'growth-without-evidence'))

  const missingRef = baselineFor({ configKeys: 2 }, {
    configKeys: [{
      from: 1,
      to: 2,
      date: '2026-10-23',
      correction: { reason: 'a correction that points nowhere', date: '2026-10-23', ref: 'docs/adr/9999-missing.md' },
    }],
  }, { configKeys: 1 })
  const missingRefFindings = validateBaseline(missingRef, currentFor({ configKeys: 2, sections: 1, tools: 1 }), {
    exists: () => false,
  })
  assert.ok(missingRefFindings.some((finding) => finding.code === 'correction-invalid'))
})

test('a matching deletion that is really gone authorizes growth; one still live does not', () => {
  const baseline = baselineFor({ configKeys: 2 }, {
    configKeys: [{ from: 1, to: 2, date: '2026-10-23', deletions: ['legacy.key'] }],
  }, { configKeys: 1 })
  const gone = validateBaseline(baseline, currentFor({ configKeys: 2, sections: 1, tools: 1 }, { configKeys: ['new.key'] }))
  assert.deepEqual(gone, [])

  const live = validateBaseline(baseline, currentFor({ configKeys: 2, sections: 1, tools: 1 }, { configKeys: ['legacy.key'] }))
  assert.ok(live.some((finding) => finding.code === 'growth-without-evidence'))
  assert.match(live.find((finding) => finding.code === 'growth-without-evidence').message, /still in the live surface/)
})

test('config keys are two-way: a shrink needs a decision, while sections and tools stay cheap', () => {
  // #138: removing a switch is a capability decision, so the config-key count may
  // not ratchet down silently.
  const shrink = baselineFor({ configKeys: 1 }, {}, { configKeys: 2 })
  const shrinkFindings = validateBaseline(shrink, currentFor({ configKeys: 1, sections: 1, tools: 1 }))
  assert.ok(shrinkFindings.some((finding) => finding.code === 'broken-chain'))
  assert.match(shrinkFindings[0].message, /every count change needs a decision record/)

  // A dated decision reaches the lower count.
  const recorded = baselineFor(
    { configKeys: 1 },
    { configKeys: [{ from: 2, to: 1, date: '2026-11-03', adr: 'docs/adr/0005-component-surface.md' }] },
    { configKeys: 2 },
  )
  assert.deepEqual(
    validateBaseline(recorded, currentFor({ configKeys: 1, sections: 1, tools: 1 }), {
      exists: (relative) => relative === 'docs/adr/0005-component-surface.md',
    }),
    [],
  )

  // Sections keep the ADR 0004 cheap-shrink rule.
  const sections = baselineFor({ sections: 1 }, {}, { sections: 2 })
  assert.deepEqual(validateBaseline(sections, currentFor({ configKeys: 1, sections: 1, tools: 1 })), [])
})

test('a two-way decision must be dated, not just reach the new count (#138)', () => {
  // ADR 0005 and the reference page say a two-way change needs a *dated*
  // decision. A bare from/to record must therefore fail even when its chain
  // reaches the committed value: otherwise a config-key removal passes the gate
  // with an undated note.
  const undatedShrink = baselineFor(
    { configKeys: 52 },
    { configKeys: [{ from: 53, to: 52 }] },
    { configKeys: 53 },
  )
  const shrinkFindings = validateBaseline(undatedShrink, currentFor({ configKeys: 52, sections: 1, tools: 1 }))
  const shrinkDates = shrinkFindings.filter(
    (finding) => finding.code === 'broken-chain' && /\.date is required/.test(finding.message),
  )
  assert.equal(shrinkDates.length, 1, JSON.stringify(shrinkFindings))
  assert.match(shrinkDates[0].message, /configKeys\.decisions\[0\]\.date is required/)

  // The same applies to growth whose only evidence is a matching deletion: the
  // deletion proves the count moved, the date says when the decision was made.
  const undatedGrowth = baselineFor(
    { configKeys: 65 },
    { configKeys: [{ from: 64, to: 65, deletions: ['gone.key'] }] },
    { configKeys: 64 },
  )
  const growthFindings = validateBaseline(
    undatedGrowth,
    currentFor({ configKeys: 65, sections: 1, tools: 1 }, { configKeys: ['new.key'] }),
  )
  assert.equal(growthFindings.length, 1, JSON.stringify(growthFindings))
  assert.equal(growthFindings[0].code, 'broken-chain')
  assert.match(growthFindings[0].message, /\.date is required/)

  // A present-but-malformed date is still refused.
  const malformed = baselineFor(
    { configKeys: 52 },
    { configKeys: [{ from: 53, to: 52, date: '11/03/2026' }] },
    { configKeys: 53 },
  )
  const malformedFindings = validateBaseline(malformed, currentFor({ configKeys: 52, sections: 1, tools: 1 }))
  assert.ok(malformedFindings.some((finding) => finding.code === 'broken-chain' && /not YYYY-MM-DD/.test(finding.message)))

  // The dated form of both decisions passes, so the brake is on the date, not on
  // the direction of the change.
  const datedShrink = baselineFor(
    { configKeys: 52 },
    { configKeys: [{ from: 53, to: 52, date: '2026-11-03' }] },
    { configKeys: 53 },
  )
  assert.deepEqual(validateBaseline(datedShrink, currentFor({ configKeys: 52, sections: 1, tools: 1 })), [])
  const datedGrowth = baselineFor(
    { configKeys: 65 },
    { configKeys: [{ from: 64, to: 65, date: '2026-11-03', deletions: ['gone.key'] }] },
    { configKeys: 64 },
  )
  assert.deepEqual(
    validateBaseline(datedGrowth, currentFor({ configKeys: 65, sections: 1, tools: 1 }, { configKeys: ['new.key'] })),
    [],
  )
})

test('a value that does not match its decision chain fails, so edits need a record', () => {
  const baseline = baselineFor({ tools: 5 }, { tools: [{ from: 4, to: 4 }] })
  const findings = validateBaseline(baseline, currentFor({ configKeys: 1, sections: 1, tools: 5 }))
  assert.ok(findings.some((finding) => finding.code === 'broken-chain'))
})

test('classification: a missing key, a duplicate and a niche without removal note all fail', () => {
  const text = `# Surface budget

Decision date: 2026-10-23

## Config keys

| Key | Class | Note |
|---|---|---|
| \`a\` | core | one |
| \`a\` | core | duplicate |
| \`b\` | niche | added for a workflow |

## Tools

| Tool | Class | Note |
|---|---|---|
| \`tower_a\` | core | one |
`
  const result = validateClassification(text, { configKeys: ['a', 'b', 'c'], sections: [], tools: ['tower_a', 'tower_b'] })
  const codes = result.findings.map((finding) => finding.code)
  assert.ok(codes.includes('classification-duplicate'))
  assert.ok(codes.includes('classification-missing'))
  assert.ok(codes.includes('niche-removal-note'))
})

test('per-profile counts are two-way: every change needs a dated decision (#163)', () => {
  const liveProfiles = {
    tower: { tools: 23, inputBytes: 17008 },
    worker: { tools: 8, inputBytes: 8159 },
    reviewer: { tools: 7, inputBytes: 5871 },
  }
  const baselineWith = (profiles) => {
    const baseline = baselineFor({ configKeys: 1, sections: 1, tools: 1 })
    baseline.profiles = profiles
    return baseline
  }
  const entry = (seed, value, decisions = []) => ({ seed, value, decisions })

  // Growth needs a dated decision. An undated from/to record is a broken chain
  // and growth without evidence, exactly like the two-way whole-build surfaces.
  const undated = baselineWith({
    tower: {
      tools: entry(23, 24, [{ from: 23, to: 24 }]),
      inputBytes: entry(17008, 17008),
    },
    worker: { tools: entry(8, 8), inputBytes: entry(8159, 8159) },
    reviewer: { tools: entry(7, 7), inputBytes: entry(5871, 5871) },
  })
  const undatedFindings = validateBaseline(undated, { ...currentFor({ configKeys: 1, sections: 1, tools: 1 }), profiles: liveProfiles })
  assert.ok(undatedFindings.some((finding) => finding.code === 'broken-chain'))
  assert.ok(undatedFindings.some((finding) => finding.code === 'growth-without-evidence'))

  // A dated decision reaches the new count and passes.
  const dated = baselineWith({
    tower: {
      tools: entry(23, 24, [{ from: 23, to: 24, date: '2026-11-12' }]),
      inputBytes: entry(17008, 17008),
    },
    worker: { tools: entry(8, 8), inputBytes: entry(8159, 8159) },
    reviewer: { tools: entry(7, 7), inputBytes: entry(5871, 5871) },
  })
  assert.deepEqual(
    validateBaseline(dated, {
      ...currentFor({ configKeys: 1, sections: 1, tools: 1 }),
      profiles: { ...liveProfiles, tower: { tools: 24, inputBytes: 17008 } },
    }),
    [],
  )

  // A shrink is a consolidation decision too, so it needs its own dated record.
  const shrink = baselineWith({
    tower: {
      tools: entry(23, 22),
      inputBytes: entry(17008, 16000),
    },
    worker: { tools: entry(8, 8), inputBytes: entry(8159, 8159) },
    reviewer: { tools: entry(7, 7), inputBytes: entry(5871, 5871) },
  })
  const shrinkFindings = validateBaseline(shrink, {
    ...currentFor({ configKeys: 1, sections: 1, tools: 1 }),
    profiles: { ...liveProfiles, tower: { tools: 22, inputBytes: 16000 } },
  })
  const shrinkChains = shrinkFindings.filter((finding) => finding.code === 'broken-chain')
  assert.equal(shrinkChains.length, 2, JSON.stringify(shrinkFindings))
  assert.ok(shrinkChains.every((finding) => /every count change needs a dated decision record/.test(finding.message)))

  // A real baseline without profiles is refused when the live measurement has
  // them: the gate cannot quietly stop measuring what #163 added.
  const missing = validateBaseline(baselineFor({ configKeys: 1, sections: 1, tools: 1 }), {
    ...currentFor({ configKeys: 1, sections: 1, tools: 1 }),
    profiles: liveProfiles,
  })
  assert.ok(missing.some((finding) => finding.code === 'profiles-missing'))
})

test('classification: a niche entry with a removal note satisfies the mechanism', () => {
  const text = `# Surface budget

Decision date: 2026-10-23

## Config keys

| Key | Class | Note |
|---|---|---|
| \`a\` | core | one |
| \`b\` | niche | one workflow. Removal note: fold into a in the next minor. |

## Tools

| Tool | Class | Note |
|---|---|---|
| \`tower_a\` | optional | one |
`
  const result = validateClassification(text, { configKeys: ['a', 'b'], sections: [], tools: ['tower_a'] })
  assert.deepEqual(result.findings, [])
})

// #163: advertised descriptions are a per-request cost, so the budget is a gate.
test('a description over the 300-character budget is a gate finding (#163)', () => {
  const findings = validateDescriptionBudget([
    { name: 'tower_exact', length: 300 },
    { name: 'tower_long', length: 301 },
  ])
  assert.equal(findings.length, 1)
  assert.equal(findings[0].code, 'description-budget')
  assert.match(findings[0].message, /tower_long advertises a 301-char description; the budget is 300/)
})

