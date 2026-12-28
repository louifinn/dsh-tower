import './helpers/ptc-stub.mjs'
// #348 perf config section: typed defaults, bounds/out-of-range rejection,
// component-surface classification and generated-reference coverage.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Config, configSurface, resolveTowerConfig } from '../domain/config/schema.js'
import { parseComponentSurface } from '../domain/components.js'
import { readRepoConfig } from '../host/config.js'
import { configReferenceRows } from '../scripts/generate-config-reference.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_PERF = Object.freeze({
  syncP99TargetMs: 1000,
  asyncAcceptanceP99TargetMs: 200,
  ciCoarseCeilingMs: 30000,
  baselineRegressionTolerancePct: 200,
})
const BOUNDS = {
  syncP99TargetMs: { min: 1, max: 600000 },
  asyncAcceptanceP99TargetMs: { min: 1, max: 600000 },
  ciCoarseCeilingMs: { min: 1, max: 600000 },
  baselineRegressionTolerancePct: { min: 0, max: 1000 },
}

test('perf defaults are materialized by resolveTowerConfig and are a fixed point', () => {
  const resolved = resolveTowerConfig({})
  assert.deepEqual(resolved.perf, DEFAULT_PERF)
  assert.deepEqual(resolveTowerConfig(resolved).perf, DEFAULT_PERF)
  assert.deepEqual(resolveTowerConfig({ perf: {} }).perf, DEFAULT_PERF)
  assert.equal(resolved.perf.syncP99TargetMs, 1000, 'sync SLO target default is 1000 ms')
  assert.equal(resolved.perf.asyncAcceptanceP99TargetMs, 200, 'async acceptance SLO target default is 200 ms')
  // #417 committed baseline v2: the primary capture is the coherent 84-row
  // Linux CI measurement (GitHub-hosted ubuntu-latest, ubuntu-26, linux-x64,
  // Node 24, source 7e321da, --reps 15 --warmup 2, worst p99 276 ms on
  // many-worktree cleanup). A separate coherent local Windows capture lives in
  // additionalCaptures; rows of different hosts are never mixed in one capture.
  // The 30,000 ms coarse ceiling is about 108x the 276 ms primary worst row.
  // Earlier mixed-host/Windows/M323 history is not the primary baseline.
  const baseline = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'perf-baseline.json'), 'utf8'))
  assert.equal(baseline.version, 2)
  assert.equal(baseline.rows.length, 84)
  assert.match(baseline.provenance.sourceCommit, /^7e321da/)
  assert.equal(baseline.provenance.sourceDirty, false)
  assert.equal(baseline.provenance.runnerClass, 'github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24')
  assert.equal(baseline.provenance.runner.provider, 'github-actions')
  assert.equal(baseline.provenance.runner.os, 'linux')
  assert.equal(baseline.provenance.runner.label, 'ubuntu-latest')
  assert.equal(baseline.provenance.runner.image.id, 'ubuntu-26')
  assert.ok(baseline.rows.every((row) => row.runnerClass === baseline.provenance.runnerClass), 'every primary row names the same runner class')
  assert.equal(baseline.measurement.repetitions, 15)
  assert.equal(baseline.measurement.warmup, 2)
  assert.ok(baseline.rows.every((row) => row.tool === 'tower_script'))
  assert.ok(baseline.rows.some((row) => row.view === 'cleanup' && row.variant === 'default'), 'committed baseline includes the measured cleanup read concern')
  assert.equal(baseline.rows.filter((row) => row.view === 'cleanup').length, 6, 'one measured repo.cleanup row per fixture')
  const worst = Math.max(...baseline.rows.map((row) => row.stats.p99))
  assert.equal(worst, 276, 'primary Linux CI baseline worst p99 is the measured 276 ms')
  assert.ok(resolved.perf.ciCoarseCeilingMs > worst * 100, 'default CI coarse ceiling sits about 108x above the committed primary baseline worst p99 276 ms')
  assert.ok(resolved.perf.ciCoarseCeilingMs <= 600000)
  assert.ok(resolved.perf.baselineRegressionTolerancePct >= 100, 'default regression tolerance leaves shared-runner noise headroom')
  assert.ok(Array.isArray(baseline.additionalCaptures) && baseline.additionalCaptures.length >= 1)
  for (const capture of baseline.additionalCaptures) {
    assert.equal(capture.runnerClass, capture.provenance.runner.runnerClass)
    assert.notEqual(capture.runnerClass, baseline.provenance.runnerClass)
    assert.equal(capture.rows.length, 84)
    assert.ok(capture.rows.every((row) => row.runnerClass === capture.runnerClass), 'each additional capture stays coherent on its own runner class')
    assert.equal(capture.provenance.sourceDirty, false)
  }
})

test('every perf key is typed, bounded, described and appears in the generated config rows', () => {
  const schema = Config.dict.perf
  assert.ok(schema, 'Config has a perf section')
  assert.deepEqual(Object.keys(schema.dict), Object.keys(DEFAULT_PERF))
  const rows = configReferenceRows()
  for (const [key, bounds] of Object.entries(BOUNDS)) {
    const child = schema.dict[key]
    assert.ok(child.meta.description.length > 20, `${key} has a description`)
    assert.equal(child.meta.default ?? child.default ?? DEFAULT_PERF[key], DEFAULT_PERF[key], `${key} schema default`)
    const row = rows.find((entry) => entry.key === `perf.${key}`)
    assert.ok(row, `generated config rows include perf.${key}`)
    assert.equal(row.value, JSON.stringify(DEFAULT_PERF[key]))
    assert.ok(row.description.length > 20)
    for (const value of [bounds.min, bounds.max, Math.min(bounds.max, Math.max(bounds.min, DEFAULT_PERF[key] === bounds.min ? bounds.min + 1 : DEFAULT_PERF[key]))]) {
      const resolved = resolveTowerConfig({ perf: { [key]: value } })
      assert.equal(resolved.perf[key], value, `perf.${key}=${value} is accepted`)
    }
  }
})

test('perf values outside their bounds or of the wrong type are rejected as config-invalid', () => {
  const invalid = {
    syncP99TargetMs: [0, -1, 600001, 1.5, '1000', null, true, Number.NaN],
    asyncAcceptanceP99TargetMs: [0, -5, 600001, 2.5, '200', null],
    ciCoarseCeilingMs: [0, -1, 600001, 10.5, '30000', null],
    baselineRegressionTolerancePct: [-1, 1001, 1.5, '200', null],
  }
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      assert.throws(
        () => resolveTowerConfig({ perf: { [key]: value } }),
        (error) => error?.code === 'config-invalid',
        `perf.${key}=${String(value)} must be rejected`,
      )
    }
  }
  assert.throws(() => resolveTowerConfig({ perf: { unknownKey: 1 } }), /config-unknown-key.*perf\.unknownKey/)
  assert.throws(() => resolveTowerConfig({ perf: { syncP99TargetMs: 1000, extra: true } }), /perf\.extra/)
  // The section itself is strict too: schemastery would otherwise turn a null
  // or non-object section into its `{}` default without complaint.
  for (const perf of [null, 'fast', 7, true, []]) {
    assert.throws(
      () => resolveTowerConfig({ perf }),
      (error) => error?.code === 'config-invalid',
      `perf=${JSON.stringify(perf)} must be rejected as config-invalid`,
    )
  }
})

test('repository config layer strictly validates perf values and carries tuning overrides through resolution', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-perf-repo-'))
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const dir = path.join(repo, 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'config.json')
  const invalid = {
    syncP99TargetMs: [0, -1, 600001, 1.5, '1000', null, true],
    asyncAcceptanceP99TargetMs: [0, 600001, 2.5, '200', null],
    ciCoarseCeilingMs: [0, 600001, 10.5, '30000', null],
    baselineRegressionTolerancePct: [-1, 1001, 1.5, '200', null],
  }
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      fs.writeFileSync(file, JSON.stringify({ perf: { [key]: value } }))
      await assert.rejects(
        () => readRepoConfig(repo),
        (error) => error?.code === 'config-invalid' && /perf\./.test(String(error?.message)),
        `repo config perf.${key}=${JSON.stringify(value)} must be rejected as config-invalid`,
      )
    }
  }
  for (const perf of [null, 'fast', []]) {
    fs.writeFileSync(file, JSON.stringify({ perf }))
    await assert.rejects(() => readRepoConfig(repo), (error) => error?.code === 'config-invalid', `repo config perf=${JSON.stringify(perf)}`)
  }
  fs.writeFileSync(
    file,
    JSON.stringify({ perf: { syncP99TargetMs: 1500, ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 25 } }),
  )
  const layer = await readRepoConfig(repo)
  assert.equal(layer.present, true)
  assert.equal(layer.path, file)
  assert.deepEqual(resolveTowerConfig(layer.config).perf, {
    syncP99TargetMs: 1500,
    asyncAcceptanceP99TargetMs: 200,
    ciCoarseCeilingMs: 5000,
    baselineRegressionTolerancePct: 25,
  })
})

test('perf keys are classified optional-config in the component surface and counted in the baseline', () => {
  const surface = parseComponentSurface(fs.readFileSync(path.join(root, 'scripts', 'component-surface.json'), 'utf8'))
  const keys = configSurface().keys
  for (const key of Object.keys(DEFAULT_PERF)) {
    const name = `perf.${key}`
    assert.ok(keys.includes(name), `configSurface lists ${name}`)
    const entries = surface.keys.filter((entry) => entry.name === name)
    assert.equal(entries.length, 1, `${name} is classified exactly once`)
    assert.equal(entries[0].class, 'optional-config', `${name} is tuning, not a capability`)
    // parseComponentSurface normalizes an absent exemption to `null`; a
    // natural-number tuning knob is not a boolean or recorded behaviour knob,
    // so it carries no tuning exemption (checkKeyClassifications rejects one).
    assert.equal(entries[0].exemption, null, `${name} is a natural-number tuning knob and needs no boolean exemption`)
    assert.ok(entries[0].note.length > 20)
  }
  assert.ok(surface.keys.every((entry) => !/^perf\.(nope|all)/.test(entry.name)))
  assert.ok(configSurface().sections.includes('perf'))
  // #276 adds ui.enabled after the perf decisions; M326 adds the two scheduler/plan tuning sections; M327 adds the forge/landing sections; #406 adds the five nested worktrees.autoCleanup booleans: live 83 keys / 24 sections.
  assert.equal(configSurface().count, 83)
  assert.equal(configSurface().sections.length, 24)
  const baseline = JSON.parse(fs.readFileSync(path.join(root, 'scripts', 'surface-baseline.json'), 'utf8'))
  assert.equal(baseline.surfaces.configKeys.value, 83)
  assert.equal(baseline.surfaces.sections.value, 24)
  assert.equal(baseline.surfaces.tools.value, 3)
  const perfKeyDecision = baseline.surfaces.configKeys.decisions.find((decision) => decision.adr === 'docs/adr/0017-latency-slos-and-perf-gate.md')
  assert.deepEqual({ from: perfKeyDecision.from, to: perfKeyDecision.to }, { from: 63, to: 67 })
  assert.match(perfKeyDecision.date, /^\d{4}-\d{2}-\d{2}$/)
  const perfSectionDecision = baseline.surfaces.sections.decisions.find((decision) => decision.adr === 'docs/adr/0017-latency-slos-and-perf-gate.md')
  assert.deepEqual({ from: perfSectionDecision.from, to: perfSectionDecision.to }, { from: 18, to: 19 })
  // M327 (#266, ADR 0020) appends the forge/landing decision after M326's scheduler decision.
  const m326Keys = baseline.surfaces.configKeys.decisions.find((decision) => decision.adr === 'docs/adr/0018-autonomous-mission-dag-scheduler.md')
  assert.deepEqual({ from: m326Keys.from, to: m326Keys.to }, { from: 70, to: 74 })
  assert.equal(m326Keys.date, '2026-12-21')
  const m327Keys = baseline.surfaces.configKeys.decisions.find((decision) => decision.adr === 'docs/adr/0020-tower-owned-forge-and-pr-landing.md')
  assert.deepEqual({ from: m327Keys.from, to: m327Keys.to }, { from: 74, to: 78 })
  assert.equal(m327Keys.date, '2026-12-21')
  // #406 (M338) appends the five worktrees.autoCleanup boolean keys after M327: 78 -> 83 keys, sections unchanged at 24.
  const lastKeys = baseline.surfaces.configKeys.decisions.at(-1)
  assert.deepEqual({ from: lastKeys.from, to: lastKeys.to }, { from: 78, to: 83 })
  assert.equal(lastKeys.adr, 'docs/adr/0005-component-surface.md')
  assert.equal(lastKeys.date, '2026-12-25')
  assert.match(lastKeys.note, /#406/)
  assert.match(lastKeys.note, /worktrees\.autoCleanup/)
  assert.equal(baseline.surfaces.sections.value, 24)
  assert.equal(baseline.surfaces.sections.decisions.at(-1).to, 24)
  const m326Sections = baseline.surfaces.sections.decisions.find((decision) => decision.adr === 'docs/adr/0018-autonomous-mission-dag-scheduler.md')
  assert.deepEqual({ from: m326Sections.from, to: m326Sections.to }, { from: 20, to: 22 })
  const lastSections = baseline.surfaces.sections.decisions.at(-1)
  assert.deepEqual({ from: lastSections.from, to: lastSections.to }, { from: 22, to: 24 })
  assert.equal(lastSections.adr, 'docs/adr/0020-tower-owned-forge-and-pr-landing.md')
  assert.equal(lastSections.date, '2026-12-21')
})

test('generated config and component references list the perf keys and defaults', () => {
  const generatedConfig = fs.readFileSync(path.join(root, 'docs/reference/config.generated.md'), 'utf8')
  for (const [key, value] of Object.entries(DEFAULT_PERF)) {
    assert.ok(generatedConfig.includes(`| \`perf.${key}\` | \`${value}\` |`), `config.generated.md lists perf.${key}=${value}`)
  }
  const generatedComponents = fs.readFileSync(path.join(root, 'docs/reference/component-surface.md'), 'utf8')
  for (const key of Object.keys(DEFAULT_PERF)) {
    assert.ok(generatedComponents.includes(`| \`perf.${key}\` | \`optional-config\` |`), `component-surface.md lists perf.${key}`)
  }
})
