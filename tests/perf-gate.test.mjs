import './helpers/ptc-stub.mjs'
// #348 dual performance gate: pure comparison, waiver and CLI contract tests.
// Every evaluation test uses synthetic report/baseline objects and an explicit
// `today`, so no test asserts or depends on wall-clock latency.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  BASELINE_SCHEMA,
  BASELINE_VERSION,
  REPORT_SCHEMA,
  REPORT_VERSION,
  parseBaseline,
  rowKey,
} from '../scripts/bench/report.mjs'
import {
  BREACH_ABSOLUTE,
  BREACH_REGRESSION,
  NOISE_FLOOR_MS,
  WAIVERS_SCHEMA,
  WAIVERS_VERSION,
  evaluatePerfGate,
  formatGateReport,
  isIsoDate,
  readWaiverRecords,
  validateGateThresholds,
  validateWaiver,
} from '../scripts/lib/perf-gate.mjs'
import { UsageError } from '../scripts/lib/cli.mjs'
import { parseCli, recordLatestReport, resolveGateThresholds, todayUtc } from '../scripts/perf-gate.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(repoRoot, 'scripts', 'perf-gate.mjs')
const TODAY = '2026-12-17'
const TIGHT = { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 20 }
const COMMITTED_BASELINE = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts', 'perf-baseline.json'), 'utf8'))
const DEFAULT_PERF = { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200, ciCoarseCeilingMs: 30000, baselineRegressionTolerancePct: 200 }
const TEST_RUNNER = Object.freeze({
  schemaVersion: 1,
  runnerClass: 'test-runner:local:test-image:linux-x64:node24',
  provider: 'local',
  label: 'test-runner',
  os: 'linux',
  platform: 'linux',
  arch: 'x64',
  node: 'v24.9.0',
  nodeMajor: '24',
  image: { id: 'test-image', label: 'test-image', version: '1', source: 'test' },
  cpu: { model: 'Test CPU', count: 4, totalMemoryBytes: 8589934592 },
  load: { oneMinute: 0.5, fiveMinutes: 0.4, fifteenMinutes: 0.3 },
  ci: null,
})

function measuredRow({ fixture = 'small', tool = 'tower_inspect', view = 'doctor', variant = 'default', p99, calls = 5 }) {
  return {
    fixture,
    tool,
    view,
    variant,
    calls,
    stats: { p50: p99, p95: p99, p99, min: p99, max: p99 },
    samplesMs: Array.from({ length: calls }, () => p99),
    flags: { truncated: false, degraded: false, budgetExceeded: false },
    flagCounts: { truncated: 0, degraded: 0, budgetExceeded: 0 },
  }
}

function measurement(rows, overrides = {}) {
  return {
    repetitions: 5,
    warmup: 1,
    slowDiskDelayMs: 10,
    quantileMethod: 'nearest-rank',
    timingEnvelope: 'diagnostics.timing',
    sample: 'durationMs',
    fixtures: [...new Set(rows.map((row) => row.fixture))],
    reference: null,
    ...overrides,
  }
}

function baselineDoc(rows, overrides = {}, runner = TEST_RUNNER) {
  return {
    schema: BASELINE_SCHEMA,
    version: BASELINE_VERSION,
    provenance: {
      harnessVersion: 1,
      fixtureVersion: 1,
      sourceCommit: 'a'.repeat(40),
      sourceDirty: false,
      runnerClass: runner.runnerClass,
      runner,
    },
    measurement: measurement(rows, overrides),
    fixtures: [],
    rows: rows.map((entry) => ({ ...entry, runnerClass: entry.runnerClass ?? runner.runnerClass })),
    blocking: [],
    slowDisk: null,
    coverage: {},
  }
}

function reportDoc(rows, { parameters = measurement(rows), runner, ...meta } = {}) {
  const tagged = rows.find((entry) => typeof entry?.runnerClass === 'string')
  const reportRunner =
    runner ??
    (tagged
      ? { ...TEST_RUNNER, runnerClass: tagged.runnerClass, label: 'from-tagged-rows' }
      : TEST_RUNNER)
  return {
    schema: REPORT_SCHEMA,
    version: REPORT_VERSION,
    meta: {
      harnessVersion: 1,
      fixtureVersion: 1,
      generatedAt: '2026-12-17T01:02:03.000Z',
      source: { commit: 'b'.repeat(40), dirty: false },
      environment: { node: reportRunner.node, platform: reportRunner.platform, arch: reportRunner.arch },
      runner: reportRunner,
      runnerClass: reportRunner.runnerClass,
      parameters,
      ...meta,
    },
    fixtures: [],
    rows: rows.map((entry) => ({ ...entry, runnerClass: entry.runnerClass ?? reportRunner.runnerClass })),
    blocking: [],
    slowDisk: null,
    coverage: {},
  }
}

function waiver(overrides = {}) {
  return {
    id: 'W-2026-001',
    owner: 'tower-maintainer',
    date: '2026-12-01',
    expires: '2026-12-31',
    reason: 'tracked regression with a dated optimization mission',
    scope: { tool: 'tower_inspect', view: 'doctor', fixture: 'small', variant: 'default', breach: BREACH_ABSOLUTE },
    ...overrides,
  }
}

function waiversDoc(...records) {
  return { schema: WAIVERS_SCHEMA, version: WAIVERS_VERSION, waivers: records }
}

test('gate thresholds validate the two CI bounds and ignore nothing silently', () => {
  assert.deepEqual(validateGateThresholds(DEFAULT_PERF), [])
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, ciCoarseCeilingMs: 0 })[0], /ciCoarseCeilingMs/)
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, ciCoarseCeilingMs: 600001 })[0], /ciCoarseCeilingMs/)
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, baselineRegressionTolerancePct: -1 })[0], /baselineRegressionTolerancePct/)
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, baselineRegressionTolerancePct: 1001 })[0], /baselineRegressionTolerancePct/)
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, ciCoarseCeilingMs: 1.5 })[0], /ciCoarseCeilingMs.*integer/)
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, baselineRegressionTolerancePct: 20.5 })[0], /baselineRegressionTolerancePct.*integer/)
  assert.match(validateGateThresholds({ ...DEFAULT_PERF, ciCoarseCeilingMs: '30000' })[0], /ciCoarseCeilingMs/)
  assert.match(validateGateThresholds(null)[0], /object/)
})

test('passing report: under the coarse ceiling and within relative tolerance exits ok', () => {
  const rows = [
    measuredRow({ fixture: 'small', p99: 900 }),
    measuredRow({ fixture: 'large', tool: 'tower_recover', view: null, variant: 'status', p99: 300 }),
  ]
  const report = reportDoc(rows)
  const baseline = baselineDoc(rows.map((row) => ({ ...row, stats: { ...row.stats, p99: 800 } })))
  const result = evaluatePerfGate({ report, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(result.ok, true)
  assert.deepEqual(result.errors, [])
  assert.deepEqual(result.failures, [])
  assert.deepEqual(result.waived, [])
  assert.equal(result.rowsChecked, 2)
  assert.equal(result.worstMeasuredP99Ms, 900)
  const text = formatGateReport(result, { baselinePath: 'scripts/perf-baseline.json' })
  assert.match(text, /perf gate: PASS — 2 rows checked/)
  assert.match(text, /ceiling 30000ms, baseline-regression tolerance 200%/)
  assert.match(text, /slowest measured p99 900ms/)
  assert.doesNotMatch(text, /perf gate: breach/)
  assert.doesNotMatch(text, /perf gate: error/)
})

test('absolute ceiling breach names tool, view, fixture, measured p99, ceiling and baseline', () => {
  const baseline = baselineDoc([measuredRow({ p99: 900 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const result = evaluatePerfGate({ report, baseline, thresholds: { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 200 }, today: TODAY })
  assert.equal(result.ok, false)
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].class, BREACH_ABSOLUTE)
  assert.equal(result.failures[0].measuredP99Ms, 1500)
  assert.equal(result.failures[0].ceilingMs, 1000)
  assert.equal(result.failures[0].baselineP99Ms, 900)
  const text = formatGateReport(result)
  assert.match(text, /perf gate: FAIL/)
  assert.match(text, /breach \[absolute-ceiling\] tower_inspect\[doctor\] on small \(default\): measured p99=1500ms, ceiling=1000ms, baseline p99=900ms/)
})

test('relative regression breach names measured p99, baseline p99, tolerance and computed regression', () => {
  const baseline = baselineDoc([measuredRow({ p99: 400 })])
  const report = reportDoc([measuredRow({ p99: 700 })])
  const result = evaluatePerfGate({ report, baseline, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 30 }, today: TODAY })
  assert.equal(result.ok, false)
  assert.equal(result.failures.length, 1)
  const breach = result.failures[0]
  assert.equal(breach.class, BREACH_REGRESSION)
  assert.equal(breach.measuredP99Ms, 700)
  assert.equal(breach.baselineP99Ms, 400)
  assert.equal(breach.tolerancePct, 30)
  assert.equal(breach.regressionPct, 75)
  const text = formatGateReport(result)
  assert.match(text, /breach \[baseline-regression\] tower_inspect\[doctor\] on small \(default\)/)
  assert.match(text, /measured p99=700ms, baseline p99=400ms, tolerance=30%, regression=75%/)
})

test('a row can breach both classes; the gate reports both', () => {
  const baseline = baselineDoc([measuredRow({ p99: 400 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const result = evaluatePerfGate({ report, baseline, thresholds: TIGHT, today: TODAY })
  assert.equal(result.ok, false)
  assert.deepEqual(result.failures.map((breach) => breach.class).sort(), [BREACH_ABSOLUTE, BREACH_REGRESSION])
})

test('boundaries: p99 equal to the ceiling passes, exact tolerance passes above the floor, any increase fails at 0%', () => {
  const rowsAt = (baselineP99, measuredP99) => ({
    baseline: baselineDoc([measuredRow({ p99: baselineP99 })]),
    report: reportDoc([measuredRow({ p99: measuredP99 })]),
  })
  // 400 -> 520 is exactly +30% (relative allowance 120 ms, above the 50 ms floor).
  let pair = rowsAt(400, 520)
  assert.equal(evaluatePerfGate({ ...pair, thresholds: { ciCoarseCeilingMs: 520, baselineRegressionTolerancePct: 30 }, today: TODAY }).ok, true)
  pair = rowsAt(400, 521)
  const over = evaluatePerfGate({ ...pair, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 30 }, today: TODAY })
  assert.equal(over.ok, false)
  assert.equal(over.failures[0].class, BREACH_REGRESSION)
  assert.equal(over.failures[0].tolerancePct, 30)
  assert.equal(over.failures[0].noiseFloorMs, NOISE_FLOOR_MS)
  assert.equal(over.failures[0].allowedP99Ms, 520)
  // tolerance 0 is strict: any increase breaches and the noise floor is inactive.
  pair = rowsAt(100, 101)
  const strict = evaluatePerfGate({ ...pair, thresholds: { ciCoarseCeilingMs: 130, baselineRegressionTolerancePct: 0 }, today: TODAY })
  assert.equal(strict.ok, false)
  assert.equal(strict.failures[0].noiseFloorMs, 0)
  assert.equal(strict.failures[0].allowedP99Ms, 100)
  pair = rowsAt(100, 100)
  assert.equal(evaluatePerfGate({ ...pair, thresholds: { ciCoarseCeilingMs: 130, baselineRegressionTolerancePct: 0 }, today: TODAY }).ok, true)
})

test('F197: a single-digit-ms shared-runner hiccup inside the absolute noise floor is not a regression', () => {
  // Observed on the lead's independent clean run: tower_finding on many-worktree
  // measured 18 ms against a 4 ms baseline at the default 200% tolerance.
  const baseline = baselineDoc([measuredRow({ fixture: 'many-worktree', tool: 'tower_finding', view: 'list', variant: 'default', p99: 4 })])
  const report = reportDoc([measuredRow({ fixture: 'many-worktree', tool: 'tower_finding', view: 'list', variant: 'default', p99: 18 })])
  assert.equal(NOISE_FLOOR_MS, 50)
  const result = evaluatePerfGate({ report, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(result.ok, true, `4 -> 18 ms must pass: ${JSON.stringify(result.failures)}`)
  assert.deepEqual(result.failures, [])
  const text = formatGateReport(result)
  assert.match(text, /baseline-regression tolerance 200%, baseline noise floor 50ms/)
})

test('F197: exact noise-floor boundary passes and one millisecond beyond breaches', () => {
  const rowsAt = (baselineP99, measuredP99) => ({
    baseline: baselineDoc([measuredRow({ p99: baselineP99 })]),
    report: reportDoc([measuredRow({ p99: measuredP99 })]),
  })
  // baseline 4 ms at default 200%: allowed = 4 + max(8, 50) = 54 ms.
  const atFloor = evaluatePerfGate({ ...rowsAt(4, 54), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(atFloor.ok, true, '4 -> 54 ms sits exactly on the floor boundary and passes')
  assert.deepEqual(atFloor.failures, [])
  const beyond = evaluatePerfGate({ ...rowsAt(4, 55), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(beyond.ok, false, '4 -> 55 ms is one ms beyond the noise floor and breaches')
  assert.equal(beyond.failures.length, 1)
  const breach = beyond.failures[0]
  assert.equal(breach.class, BREACH_REGRESSION)
  assert.equal(breach.measuredP99Ms, 55)
  assert.equal(breach.baselineP99Ms, 4)
  assert.equal(breach.tolerancePct, 200)
  assert.equal(breach.noiseFloorMs, 50)
  assert.equal(breach.allowedP99Ms, 54)
  assert.equal(breach.regressionPct, 1275)
  const text = formatGateReport(beyond)
  assert.match(text, /measured p99=55ms, baseline p99=4ms, tolerance=200%, regression=1275%, noise floor=50ms, allowed p99=54ms/)
  // At tolerance 0 the same tiny row is strict again: 5 ms breaches.
  const strict = evaluatePerfGate({ ...rowsAt(4, 5), thresholds: { ...DEFAULT_PERF, baselineRegressionTolerancePct: 0 }, today: TODAY })
  assert.equal(strict.ok, false)
  assert.equal(strict.failures[0].noiseFloorMs, 0)
  assert.equal(strict.failures[0].allowedP99Ms, 4)
})

test('F199: a lone tail spike with a steady median is reported and never fails as a regression', () => {
  // Observed in the first CI run of the gate (ubuntu-latest, --reps 5): one
  // scheduling hiccup made tower_mission/small measure [5,5,362,5,5] against a
  // 28 ms baseline, i.e. the p99 (the row maximum) was 13x while the median was
  // faster than the baseline.
  const baseline = baselineDoc([measuredRow({ fixture: 'small', tool: 'tower_mission', view: null, variant: 'note', p99: 28 })])
  baseline.rows[0].stats = { p50: 5, p95: 28, p99: 28, min: 5, max: 28 }
  baseline.rows[0].samplesMs = [5, 5, 5, 5, 28]
  const spiky = measuredRow({ fixture: 'small', tool: 'tower_mission', view: null, variant: 'note', p99: 362 })
  spiky.stats = { p50: 5, p95: 362, p99: 362, min: 5, max: 362 }
  spiky.samplesMs = [5, 5, 362, 5, 5]
  const result = evaluatePerfGate({ report: reportDoc([spiky]), baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.deepEqual(result.failures, [], `a lone tail spike must not fail: ${JSON.stringify(result.failures)}`)
  assert.equal(result.ok, true)
  assert.equal(result.tailSpikes.length, 1)
  const spike = result.tailSpikes[0]
  assert.equal(spike.key, rowKey(spiky))
  // allowed = baseline + max(baseline * 200%, 50 ms): 28 -> 84 and 5 -> 55.
  assert.equal(spike.allowedP99Ms, 84)
  assert.equal(spike.allowedP50Ms, 55)
  const text = formatGateReport(result)
  assert.match(text, /1 tail spike\(s\) ignored because the median stayed within its allowance/)
  assert.match(text, /\[tail-spike\] tower_mission on small \(note\): measured p99=362ms exceeds allowed p99=84ms, but measured p50=5ms stays within allowed p50=55ms/)
})

test('F199: a sustained slowdown that moves the median as well still fails as a regression', () => {
  const baseline = baselineDoc([measuredRow({ fixture: 'small', tool: 'tower_mission', view: null, variant: 'note', p99: 28 })])
  const slow = measuredRow({ fixture: 'small', tool: 'tower_mission', view: null, variant: 'note', p99: 400 })
  slow.stats = { p50: 300, p95: 400, p99: 400, min: 280, max: 400 }
  slow.samplesMs = [280, 300, 300, 400, 400]
  const result = evaluatePerfGate({ report: reportDoc([slow]), baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(result.ok, false)
  assert.deepEqual(result.tailSpikes, [])
  assert.equal(result.failures.length, 1)
  const breach = result.failures[0]
  assert.equal(breach.class, BREACH_REGRESSION)
  assert.equal(breach.allowedP99Ms, 84)
  assert.equal(breach.allowedP50Ms, 84)
  const text = formatGateReport(result)
  assert.match(text, /measured p50=300ms, baseline p50=28ms, allowed p50=84ms/)
})

test('F197: a genuine jump beyond the noise floor still breaches at a positive tolerance; zero baseline and the ceiling still breach', () => {
  const rowsAt = (baselineP99, measuredP99) => ({
    baseline: baselineDoc([measuredRow({ p99: baselineP99 })]),
    report: reportDoc([measuredRow({ p99: measuredP99 })]),
  })
  // A large baseline keeps its relative allowance; the floor never widens it.
  const largeAtBoundary = evaluatePerfGate({ ...rowsAt(400, 1200), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(largeAtBoundary.ok, true, '400 -> 1200 is exactly +200% and passes')
  const large = evaluatePerfGate({ ...rowsAt(400, 1201), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(large.ok, false)
  assert.equal(large.failures[0].allowedP99Ms, 1200)
  assert.equal(large.failures[0].noiseFloorMs, 50)
  // A small baseline with a genuine 310 ms jump far beyond the floor breaches:
  // the relative bound (10 + 20 ms) is exceeded and the 50 ms floor too.
  const jump = evaluatePerfGate({ ...rowsAt(10, 320), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(jump.ok, false)
  assert.equal(jump.failures[0].allowedP99Ms, 60)
  // But a jump within the noise floor passes even though it exceeds +200%.
  assert.equal(evaluatePerfGate({ ...rowsAt(10, 60), thresholds: DEFAULT_PERF, today: TODAY }).ok, true)
  // Zero baseline stays an unbounded regression even at default tolerance.
  const zero = evaluatePerfGate({ ...rowsAt(0, 5), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(zero.ok, false)
  assert.equal(zero.failures[0].regressionUnbounded, true)
  // Coarse ceiling is unchanged and independent of the floor: a 40 ms row is
  // well inside tolerance/floor yet breaches a configured 30 ms ceiling.
  const ceiling = evaluatePerfGate({
    ...rowsAt(20, 40),
    thresholds: { ciCoarseCeilingMs: 30, baselineRegressionTolerancePct: 200 },
    today: TODAY,
  })
  assert.equal(ceiling.ok, false)
  assert.deepEqual(ceiling.failures.map((entry) => entry.class), [BREACH_ABSOLUTE])
})

test('zero baseline p99: any positive measurement is an unbounded relative regression', () => {
  const baseline = baselineDoc([measuredRow({ p99: 0 })])
  const report = reportDoc([measuredRow({ p99: 5 })])
  const result = evaluatePerfGate({ report, baseline, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 100 }, today: TODAY })
  assert.equal(result.ok, false)
  const breach = result.failures.find((entry) => entry.class === BREACH_REGRESSION)
  assert.equal(breach.regressionUnbounded, true)
  assert.equal(breach.regressionPct, null)
  assert.match(formatGateReport(result), /regression=unbounded \(baseline p99=0ms\)/)
  const zeroReport = reportDoc([measuredRow({ p99: 0 })])
  assert.equal(evaluatePerfGate({ report: zeroReport, baseline, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 0 }, today: TODAY }).ok, true)
})

test('referenced waiver suppresses only the exact row and breach class it names', () => {
  const baseline = baselineDoc([measuredRow({ p99: 400 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const result = evaluatePerfGate({
    report,
    baseline,
    thresholds: TIGHT,
    waivers: waiversDoc(waiver()),
    waiverIds: [waiver().id],
    today: TODAY,
  })
  assert.equal(result.ok, false, 'the unwaived baseline-regression breach still fails')
  assert.equal(result.waived.length, 1)
  assert.equal(result.waived[0].class, BREACH_ABSOLUTE)
  assert.equal(result.waived[0].waiverId, 'W-2026-001')
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].class, BREACH_REGRESSION)
  const text = formatGateReport(result)
  assert.match(text, /waived by W-2026-001 \(owner tower-maintainer, expires 2026-12-31\) \[absolute-ceiling\]/)
  assert.match(text, /breach \[baseline-regression\]/)
})

test('referencing waivers for every breached class makes the gate pass with waived entries', () => {
  const baseline = baselineDoc([measuredRow({ p99: 400 }), measuredRow({ fixture: 'large', p99: 1000 })])
  const report = reportDoc([measuredRow({ p99: 1500 }), measuredRow({ fixture: 'large', p99: 1000 })])
  const result = evaluatePerfGate({
    report,
    baseline,
    thresholds: TIGHT,
    waivers: waiversDoc(
      waiver(),
      waiver({ id: 'W-2026-002', scope: { ...waiver().scope, breach: BREACH_REGRESSION } }),
    ),
    waiverIds: ['W-2026-001', 'W-2026-002'],
    today: TODAY,
  })
  assert.equal(result.ok, true)
  assert.equal(result.failures.length, 0)
  assert.equal(result.waived.length, 2)
  assert.match(formatGateReport(result), /PASS .*2 breach\(es\) waived by referenced waivers/)
})

test('waiver scope is exact: another fixture, tool, view, variant or class is not suppressed', () => {
  const baseline = baselineDoc([measuredRow({ p99: 900 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const variants = [
    { fixture: 'large' },
    { tool: 'tower_recover', view: null },
    { view: 'status' },
    { variant: 'dashboard' },
    { breach: BREACH_REGRESSION },
  ]
  for (const change of variants) {
    const record = waiver({ scope: { ...waiver().scope, ...change } })
    const result = evaluatePerfGate({
      report,
      baseline,
      thresholds: { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 200 },
      waivers: waiversDoc(record),
      waiverIds: [record.id],
      today: TODAY,
    })
    assert.equal(result.ok, false, `scope change ${JSON.stringify(change)} must not suppress`)
    assert.equal(result.waived.length, 0)
    assert.equal(result.failures.length, 1)
  }
})

test('unreferenced waiver records never suppress a breach', () => {
  const baseline = baselineDoc([measuredRow({ p99: 400 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const result = evaluatePerfGate({
    report,
    baseline,
    thresholds: TIGHT,
    waivers: waiversDoc(waiver({ scope: { ...waiver().scope, breach: BREACH_REGRESSION } })),
    waiverIds: [],
    today: TODAY,
  })
  assert.equal(result.ok, false)
  assert.equal(result.waived.length, 0)
  assert.equal(result.failures.length, 2)
  assert.equal(result.ignoredUnreferencedWaivers, 1)
})

test('unknown referenced waiver is an explicit error and suppresses nothing', () => {
  const baseline = baselineDoc([measuredRow({ p99: 900 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const result = evaluatePerfGate({
    report,
    baseline,
    thresholds: { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 200 },
    waivers: waiversDoc(waiver()),
    waiverIds: ['W-DOES-NOT-EXIST'],
    today: TODAY,
  })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => /W-DOES-NOT-EXIST.*no record/.test(error)), JSON.stringify(result.errors))
  assert.equal(result.waived.length, 0)
  assert.equal(result.failures.length, 1)
})

test('blanket, wildcard, empty and incomplete waivers are rejected as malformed', () => {
  const badRecords = [
    waiver({ scope: { ...waiver().scope, tool: '*' } }),
    waiver({ scope: { ...waiver().scope, fixture: '*' } }),
    waiver({ scope: { ...waiver().scope, view: '*' } }),
    waiver({ scope: { ...waiver().scope, variant: 'def*' } }),
    waiver({ scope: { ...waiver().scope, breach: 'all' } }),
    waiver({ scope: { ...waiver().scope, breach: '*' } }),
    waiver({ scope: { ...waiver().scope, tool: '' } }),
    waiver({ scope: { ...waiver().scope, view: '' } }),
    waiver({ scope: { tool: 'tower_inspect', view: 'doctor', fixture: 'small', variant: 'default' } }),
    waiver({ id: '*' }),
    waiver({ owner: '' }),
    waiver({ owner: '*' }),
    waiver({ date: '' }),
    waiver({ date: '2026-13-40' }),
    waiver({ expires: '' }),
    waiver({ expires: '2026-11-01' }),
    waiver({ reason: '   ' }),
    waiver({ scope: null }),
    waiver({ scope: { ...waiver().scope, all: true } }),
    waiver({ all: true }),
  ]
  for (const record of badRecords) {
    const checked = validateWaiver(record)
    assert.equal(checked.problems.length > 0, true, `expected rejection: ${JSON.stringify(record)}`)
    assert.equal(checked.waiver, null)
  }
  const baseline = baselineDoc([measuredRow({ p99: 900 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const result = evaluatePerfGate({
    report,
    baseline,
    thresholds: { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 200 },
    waivers: waiversDoc(waiver({ scope: { ...waiver().scope, tool: '*' } })),
    waiverIds: ['W-2026-001'],
    today: TODAY,
  })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => /waiver "W-2026-001" is malformed/.test(error)))
  assert.equal(result.waived.length, 0)
  assert.equal(result.failures.length, 1)
})

test('expired waiver suppresses nothing; the expiry day itself is still valid', () => {
  const baseline = baselineDoc([measuredRow({ p99: 900 })])
  const report = reportDoc([measuredRow({ p99: 1500 })])
  const thresholds = { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 200 }
  const expired = evaluatePerfGate({ report, baseline, thresholds, waivers: waiversDoc(waiver()), waiverIds: ['W-2026-001'], today: '2027-01-01' })
  assert.equal(expired.ok, false)
  assert.ok(expired.errors.some((error) => /expired on 2026-12-31/.test(error)), JSON.stringify(expired.errors))
  assert.equal(expired.waived.length, 0)
  assert.equal(expired.failures.length, 1)
  const lastDay = evaluatePerfGate({ report, baseline, thresholds, waivers: waiversDoc(waiver()), waiverIds: ['W-2026-001'], today: '2026-12-31' })
  assert.equal(lastDay.ok, true)
  assert.equal(lastDay.waived.length, 1)
})

test('unknown or malformed waiver documents fail explicitly when referenced', () => {
  const records = readWaiverRecords({ schema: 'other', version: 99, waivers: 'nope' })
  assert.equal(records.problems.length, 3)
  assert.deepEqual(readWaiverRecords(null), { records: [], problems: [] })
  const result = evaluatePerfGate({
    report: reportDoc([measuredRow({ p99: 100 })]),
    baseline: baselineDoc([measuredRow({ p99: 100 })]),
    thresholds: DEFAULT_PERF,
    waivers: { schema: 'other', version: 1, waivers: [] },
    waiverIds: ['W-1'],
    today: TODAY,
  })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((error) => /waivers schema must be/.test(error)))
  assert.ok(isIsoDate('2024-02-29'))
  assert.equal(isIsoDate('2025-02-29'), false)
})

test('malformed or missing report and baseline are explicit errors, never a pass', () => {
  const goodRows = [measuredRow({ p99: 500 })]
  const goodReport = reportDoc(goodRows)
  const goodBaseline = baselineDoc(goodRows)
  const cases = [
    { report: null, baseline: goodBaseline, pattern: /report must be a JSON object/ },
    { report: [], baseline: goodBaseline, pattern: /report must be a JSON object/ },
    { report: { ...goodReport, schema: 'other' }, baseline: goodBaseline, pattern: /report schema must be/ },
    { report: { ...goodReport, version: 2 }, baseline: goodBaseline, pattern: /report version must be/ },
    { report: { ...goodReport, rows: [] }, baseline: goodBaseline, pattern: /no measured call-SLO rows/ },
    { report: { ...goodReport, rows: [{ ...goodRows[0], stats: { p99: 'fast' } }] }, baseline: goodBaseline, pattern: /stats\.p99/ },
    { report: { ...goodReport, rows: [{ ...goodRows[0], calls: 0 }] }, baseline: goodBaseline, pattern: /calls must be a positive integer/ },
    { report: { ...goodReport, meta: null }, baseline: goodBaseline, pattern: /report meta must be an object/ },
    { report: { ...goodReport, meta: { ...goodReport.meta, parameters: null } }, baseline: goodBaseline, pattern: /report meta\.parameters must be an object/ },
    { report: goodReport, baseline: null, pattern: /baseline must be a JSON object/ },
    { report: goodReport, baseline: '{not json', pattern: /baseline is not valid JSON/ },
    { report: goodReport, baseline: { ...goodBaseline, schema: 'other' }, pattern: /baseline schema must be/ },
    { report: goodReport, baseline: { ...goodBaseline, version: 7 }, pattern: /baseline version must be/ },
    { report: goodReport, baseline: { ...goodBaseline, rows: [] }, pattern: /baseline has no recorded call-SLO rows/ },
    { report: goodReport, baseline: (() => { const { provenance, ...rest } = goodBaseline; return rest })(), pattern: /baseline is missing provenance/ },
    { report: goodReport, baseline: { ...goodBaseline, generatedAt: '2026-12-17T00:00:00Z' }, pattern: /volatile generatedAt/ },
    { report: goodReport, baseline: baselineDoc([{ ...goodRows[0], stats: { ...goodRows[0].stats, p99: -1 } }]), pattern: /baseline rows\[0\]\.stats\.p99/ },
  ]
  for (const entry of cases) {
    const result = evaluatePerfGate({ report: entry.report, baseline: entry.baseline, thresholds: DEFAULT_PERF, today: TODAY })
    assert.equal(result.ok, false, JSON.stringify(entry.pattern))
    assert.ok(result.errors.some((error) => entry.pattern.test(error)), `${entry.pattern} in ${JSON.stringify(result.errors)}`)
  }
  // The real parseBaseline path validates schema/version/rows from JSON text.
  assert.throws(() => parseBaseline('{not json'), /baseline is not valid JSON/)
  const asText = evaluatePerfGate({ report: goodReport, baseline: JSON.stringify(goodBaseline), thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(asText.ok, true)
})

test('mismatched rows, missing rows, extra rows, duplicates and measurement drift are explicit errors', () => {
  const rowA = measuredRow({ fixture: 'small', p99: 500 })
  const rowB = measuredRow({ fixture: 'large', p99: 500 })
  const baseline = baselineDoc([rowA, rowB])
  const missing = evaluatePerfGate({ report: reportDoc([rowA]), baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((error) => /report is missing baseline row tower_inspect\[doctor\] on large/.test(error)), JSON.stringify(missing.errors))
  const extra = evaluatePerfGate({ report: reportDoc([rowA, rowB, measuredRow({ fixture: 'new', p99: 1 })]), baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(extra.ok, false)
  assert.ok(extra.errors.some((error) => /report row tower_inspect\[doctor\] on new \(default\) is not in the baseline/.test(error)))
  const duplicate = evaluatePerfGate({ report: reportDoc([rowA, rowA, rowB]), baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(duplicate.ok, false)
  assert.ok(duplicate.errors.some((error) => /duplicate row/.test(error)))
  const drifted = evaluatePerfGate({
    report: reportDoc([rowA, rowB], { parameters: measurement([rowA, rowB], { repetitions: 15, warmup: 2 }) }),
    baseline,
    thresholds: DEFAULT_PERF,
    today: TODAY,
  })
  assert.equal(drifted.ok, false)
  assert.ok(drifted.errors.some((error) => /report measurement repetitions=15 differs from the baseline measurement repetitions=5/.test(error)))
  assert.ok(drifted.errors.some((error) => /report measurement warmup=2 differs/.test(error)))
  const wrongTools = evaluatePerfGate({
    report: reportDoc([measuredRow({ tool: 'tower_recover', view: null, p99: 500 })]),
    baseline: baselineDoc([measuredRow({ tool: 'tower_inspect', view: null, p99: 500 })]),
    thresholds: DEFAULT_PERF,
    today: TODAY,
  })
  assert.equal(wrongTools.ok, false)
  assert.ok(wrongTools.errors.some((error) => /is not in the baseline/.test(error)))
})

test('CLI parsing: defaults, explicit paths, repeated/comma waiver ids and wildcard refusal', () => {
  assert.deepEqual(parseCli([]), {
    help: false,
    json: false,
    recordLatest: false,
    report: null,
    reports: [],
    baseline: null,
    waivers: null,
    waiverIds: [],
  })
  assert.deepEqual(
    parseCli(['--report', 'r.json', '--baseline=b.json', '--waivers', 'w.json', '--waiver', 'W-1,W-2', '--waiver=W-3', '--json', '--record-latest']),
    {
      help: false,
      json: true,
      recordLatest: true,
      report: 'r.json',
      reports: [],
      baseline: 'b.json',
      waivers: 'w.json',
      waiverIds: ['W-1', 'W-2', 'W-3'],
    },
  )
  assert.deepEqual(parseCli(['--reports', 'first.json', '--reports=second.json,third.json', '--json']), {
    help: false,
    json: true,
    recordLatest: false,
    report: null,
    reports: ['first.json', 'second.json', 'third.json'],
    baseline: null,
    waivers: null,
    waiverIds: [],
  })
  assert.equal(parseCli(['--help']).help, true)
  assert.throws(() => parseCli(['--unknown']), UsageError)
  assert.throws(() => parseCli(['--report']), UsageError)
  assert.throws(() => parseCli(['--waiver', '*']), /wildcard/)
  assert.throws(() => parseCli(['--waiver', 'W-*']), /wildcard/)
  assert.throws(() => parseCli(['--waiver', '']), /non-empty/)
  assert.throws(() => parseCli(['--waiver']), /needs a value/)
  assert.throws(() => parseCli(['--reports']), /needs a value/)
  assert.throws(() => parseCli(['--reports', 'only.json']), /at least two independently measured report files/)
  assert.throws(() => parseCli(['--reports', 'same.json,same.json']), /distinct independently measured report files/)
  assert.throws(() => parseCli(['--report', 'one.json', '--reports', 'a.json,b.json']), /cannot be combined with --report/)
  assert.throws(() => parseCli(['--reports', 'a.json,b.json', '--record-latest']), /cannot be combined with --reports/)
})

test('committed baseline is in the #347 baseline format and matches the documented measurement configuration', () => {
  const parsed = parseBaseline(fs.readFileSync(path.join(repoRoot, 'scripts', 'perf-baseline.json'), 'utf8'))
  assert.equal(parsed.schema, BASELINE_SCHEMA)
  assert.equal(parsed.version, BASELINE_VERSION)
  assert.match(parsed.provenance.sourceCommit, /^[0-9a-f]{40}$/)
  assert.equal(parsed.provenance.sourceDirty, false)
  assert.equal(parsed.measurement.repetitions, 15)
  assert.equal(parsed.measurement.warmup, 2)
  assert.deepEqual(parsed.measurement.fixtures, ['small', 'medium', 'large', 'many-worktree', 'large-diff', 'injected-slow-disk'])
  // #406/R446 facade baseline: 14 real tower_script rows per fixture (including repo.cleanup) x 6 fixtures = 84 committed rows.
  assert.equal(parsed.rows.length, 84)
  assert.equal(parsed.rows.filter((row) => row.view === 'cleanup').length, 6, 'one measured cleanup read row per fixture')
  assert.ok(parsed.rows.every((row) => row.tool === 'tower_script'), 'committed rows measure the live facade, not removed tools')
  const worst = Math.max(...parsed.rows.map((row) => row.stats.p99))
  assert.ok(worst > 0)
  assert.ok(worst <= DEFAULT_PERF.ciCoarseCeilingMs, `baseline worst p99 ${worst}ms stays under the default coarse ceiling`)
  assert.ok(DEFAULT_PERF.ciCoarseCeilingMs >= worst * 2, 'the default coarse ceiling leaves at least 2x headroom over the measured baseline worst row')
})

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runGate(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
}

test('CLI: committed baseline round-trip passes; a breach fails with numbers; waivers are opt-in; wildcards exit 2', (t) => {
  assert.match(todayUtc(new Date('2026-12-17T23:59:59Z')), /^2026-12-17$/)
  const dir = tempDir(t, 'tower-perf-gate-')
  const baselinePath = path.join(repoRoot, 'scripts', 'perf-baseline.json')
  const rows = COMMITTED_BASELINE.rows.map((row) => JSON.parse(JSON.stringify(row)))
  const report = reportDoc(rows, { parameters: COMMITTED_BASELINE.measurement })
  const passPath = path.join(dir, 'pass.json')
  fs.writeFileSync(passPath, JSON.stringify(report))
  const pass = runGate(['--report', passPath, '--baseline', baselinePath])
  assert.equal(pass.status, 0, pass.stderr)
  assert.match(pass.stdout, /^perf gate: PASS — 84 rows checked/m)
  const jsonPass = runGate(['--report', passPath, '--baseline', baselinePath, '--json'])
  assert.equal(jsonPass.status, 0, jsonPass.stderr)
  const parsedPass = JSON.parse(jsonPass.stdout)
  assert.equal(parsedPass.ok, true)
  assert.equal(parsedPass.rowsChecked, 84)

  // Breach the first row in both classes: measured 60000 ms against the
  // committed baseline p99, ceiling default 30000 and tolerance default 200%.
  const target = rows[0]
  const originalP99 = target.stats.p99
  target.stats.p99 = 60000
  target.stats.p95 = 60000
  target.stats.p50 = 60000
  target.stats.min = 60000
  target.stats.max = 60000
  target.samplesMs = target.samplesMs.map(() => 60000)
  target.calls = target.samplesMs.length
  const breachPath = path.join(dir, 'breach.json')
  fs.writeFileSync(breachPath, JSON.stringify(report))
  const breach = runGate(['--report', breachPath, '--baseline', baselinePath])
  assert.equal(breach.status, 1)
  assert.match(breach.stdout, /^perf gate: FAIL/m)
  assert.match(breach.stdout, /breach \[absolute-ceiling\] .*measured p99=60000ms, ceiling=30000ms, baseline p99=\d+ms/)
  assert.match(breach.stdout, /breach \[baseline-regression\] .*measured p99=60000ms, baseline p99=\d+ms, tolerance=200%, regression=\d+/)
  assert.match(breach.stdout, /measured p50=60000ms, baseline p50=\d+ms, allowed p50=\d+ms/)

  const view = target.view
  const scope = { tool: target.tool, view, fixture: target.fixture, variant: target.variant, breach: BREACH_ABSOLUTE }
  const waiverPath = path.join(dir, 'waivers.json')
  const writeWaivers = (...records) => fs.writeFileSync(waiverPath, JSON.stringify(waiversDoc(...records)))
  writeWaivers(
    waiver({ id: 'W-TEST-ABS', scope, expires: '2999-12-31' }),
    waiver({ id: 'W-TEST-REL', scope: { ...scope, breach: BREACH_REGRESSION }, expires: '2999-12-31' }),
  )
  // Unreferenced records never suppress.
  const unreferenced = runGate(['--report', breachPath, '--baseline', baselinePath, '--waivers', waiverPath])
  assert.equal(unreferenced.status, 1)
  assert.doesNotMatch(unreferenced.stdout, /waived by/)
  // Referencing only the absolute waiver leaves the relative breach failing.
  const partial = runGate(['--report', breachPath, '--baseline', baselinePath, '--waivers', waiverPath, '--waiver', 'W-TEST-ABS'])
  assert.equal(partial.status, 1)
  assert.match(partial.stdout, /waived by W-TEST-ABS/)
  assert.match(partial.stdout, /perf gate: breach \[baseline-regression\]/)
  assert.doesNotMatch(partial.stdout, /perf gate: breach \[absolute-ceiling\]/)
  // Referencing both exact waivers passes.
  const waived = runGate(['--report', breachPath, '--baseline', baselinePath, '--waivers', waiverPath, '--waiver', 'W-TEST-ABS,W-TEST-REL'])
  assert.equal(waived.status, 0, waived.stdout + waived.stderr)
  assert.match(waived.stdout, /^perf gate: PASS/m)
  assert.match(waived.stdout, /2 breach\(es\) waived by referenced waivers/)
  // Unknown id fails and suppresses nothing.
  const unknown = runGate(['--report', passPath, '--baseline', baselinePath, '--waivers', waiverPath, '--waiver', 'W-NOPE'])
  assert.equal(unknown.status, 1)
  assert.match(unknown.stdout, /waiver "W-NOPE" was referenced but no record/)
  // Wildcard ids are a usage error (exit 2).
  const wildcard = runGate(['--report', passPath, '--baseline', baselinePath, '--waiver', '*'])
  assert.equal(wildcard.status, 2)
  assert.match(wildcard.stderr, /wildcard or blanket waiver ids are not allowed/)
  // Missing report and missing baseline are explicit failures, never passes.
  const missingReport = runGate(['--report', path.join(dir, 'nope.json'), '--baseline', baselinePath])
  assert.equal(missingReport.status, 1)
  assert.match(missingReport.stdout, /perf gate: error — report .*could not be read/)
  const missingBaseline = runGate(['--report', passPath, '--baseline', path.join(dir, 'nope.json')])
  assert.equal(missingBaseline.status, 1)
  assert.match(missingBaseline.stdout, /perf gate: error — baseline .*could not be read/)
  assert.ok(originalP99 > 0)
  assert.equal(target.stats.p99, 60000)
  // A malformed report file is an explicit error naming the file.
  const malformedPath = path.join(dir, 'malformed.json')
  fs.writeFileSync(malformedPath, '{"schema": "other", "version": 1, "rows": []}')
  const malformed = runGate(['--report', malformedPath, '--baseline', baselinePath, '--json'])
  assert.equal(malformed.status, 1)
  const parsedMalformed = JSON.parse(malformed.stdout)
  assert.equal(parsedMalformed.ok, false)
  assert.ok(parsedMalformed.errors.length >= 2)
})

test('gate thresholds resolve from schema defaults overlaid by the repository config layer', async (t) => {
  const repo = tempDir(t, 'tower-perf-thresholds-')
  const stateDir = path.join(repo, '.git', 'dsh-tower')
  const absent = await resolveGateThresholds(stateDir)
  assert.deepEqual(absent.thresholds, DEFAULT_PERF)
  assert.equal(absent.repoConfigPresent, false)
  assert.equal(absent.configPath, path.join(stateDir, 'config.json'))
  fs.mkdirSync(stateDir, { recursive: true })
  const configPath = path.join(stateDir, 'config.json')
  fs.writeFileSync(configPath, JSON.stringify({ perf: { ciCoarseCeilingMs: 6000, baselineRegressionTolerancePct: 25 } }))
  const tuned = await resolveGateThresholds(stateDir)
  assert.equal(tuned.repoConfigPresent, true)
  assert.equal(tuned.configPath, configPath)
  assert.deepEqual(tuned.thresholds, { ...DEFAULT_PERF, ciCoarseCeilingMs: 6000, baselineRegressionTolerancePct: 25 })
  for (const perf of [{ ciCoarseCeilingMs: null }, { baselineRegressionTolerancePct: 1001 }, { syncP99TargetMs: 0 }, { syncP99TargetMs: 1.5 }, null]) {
    fs.writeFileSync(configPath, JSON.stringify({ perf }))
    await assert.rejects(
      () => resolveGateThresholds(stateDir),
      (error) => error?.code === 'config-invalid',
      `invalid repo perf layer ${JSON.stringify(perf)} must be rejected, never silently defaulted`,
    )
  }
})

test('CLI: repository perf tuning is enforced and an invalid repository layer fails explicitly', (t) => {
  const repo = tempDir(t, 'tower-perf-cli-tuning-')
  const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  const stateDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(stateDir, { recursive: true })
  const configPath = path.join(stateDir, 'config.json')
  const baseRow = measuredRow({ p99: 400 })
  const readRow = measuredRow({ p99: 700 })
  const baselinePath = path.join(repo, 'baseline.json')
  const reportPath = path.join(repo, 'report.json')
  fs.writeFileSync(baselinePath, JSON.stringify(baselineDoc([baseRow])))
  fs.writeFileSync(reportPath, JSON.stringify(reportDoc([readRow])))
  // Defaults: 700 ms is far below 30000 ms and inside the 200% baseline tolerance.
  fs.writeFileSync(configPath, JSON.stringify({}))
  const defaults = runGate(['--report', reportPath, '--baseline', baselinePath], repo)
  assert.equal(defaults.status, 0, defaults.stdout + defaults.stderr)
  // Repository config lowers both gate thresholds: 700 vs 400 is a 75% regression over 20%.
  fs.writeFileSync(configPath, JSON.stringify({ perf: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 20 } }))
  const tuned = runGate(['--report', reportPath, '--baseline', baselinePath, '--json'], repo)
  assert.equal(tuned.status, 1, tuned.stdout + tuned.stderr)
  const parsed = JSON.parse(tuned.stdout)
  assert.equal(parsed.ok, false)
  assert.deepEqual(parsed.thresholds, { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 20 })
  assert.equal(parsed.configPath, configPath)
  assert.equal(parsed.failures.length, 1)
  assert.equal(parsed.failures[0].class, BREACH_REGRESSION)
  assert.equal(parsed.failures[0].regressionPct, 75)
  // The effective ceiling is tuned too: 400 -> 700 is under the 20% tolerance if raised,
  // but above a 500 ms ceiling. Use a second repository with the default tolerance.
  const tightRepo = tempDir(t, 'tower-perf-cli-ceiling-')
  const initTight = spawnSync('git', ['init', '--quiet'], { cwd: tightRepo, encoding: 'utf8' })
  assert.equal(initTight.status, 0, initTight.stderr)
  fs.mkdirSync(path.join(tightRepo, '.git', 'dsh-tower'), { recursive: true })
  fs.writeFileSync(
    path.join(tightRepo, '.git', 'dsh-tower', 'config.json'),
    JSON.stringify({ perf: { ciCoarseCeilingMs: 500 } }),
  )
  const ceiling = runGate(['--report', reportPath, '--baseline', baselinePath], tightRepo)
  assert.equal(ceiling.status, 1, ceiling.stdout + ceiling.stderr)
  assert.match(ceiling.stdout, /breach \[absolute-ceiling\] .*measured p99=700ms, ceiling=500ms, baseline p99=400ms/)
  // A null or malformed repository tuning layer is an explicit error, never a silent fallback to defaults.
  fs.writeFileSync(configPath, JSON.stringify({ perf: { baselineRegressionTolerancePct: null } }))
  const invalid = runGate(['--report', reportPath, '--baseline', baselinePath], repo)
  assert.equal(invalid.status, 1)
  assert.match(invalid.stdout, /repository config at .*config\.json cannot provide perf thresholds/)
  assert.match(invalid.stdout, /config-invalid/)
  assert.doesNotMatch(invalid.stdout, /perf gate: PASS/)
})

test('recording the latest report writes the standard per-state-directory file', (t) => {
  const dir = tempDir(t, 'tower-perf-latest-')
  const reportPath = path.join(dir, 'report.json')
  const rows = COMMITTED_BASELINE.rows
  fs.writeFileSync(reportPath, JSON.stringify(reportDoc(rows, { parameters: COMMITTED_BASELINE.measurement })))
  const stateDir = path.join(dir, 'dsh-tower')
  const target = recordLatestReport(reportPath, { stateDir })
  assert.equal(target, path.join(stateDir, 'perf-latest.json'))
  const written = JSON.parse(fs.readFileSync(target, 'utf8'))
  assert.equal(written.schema, REPORT_SCHEMA)
  assert.equal(written.rows.length, 84)
  fs.writeFileSync(reportPath, '{"schema":"other","version":1}')
  assert.throws(() => recordLatestReport(reportPath, { stateDir }), /refusing to record/)
})

test('#348 R369 F292-1: the gate refuses a report without usable source tip/time provenance', () => {
  const baseline = baselineDoc([measuredRow({ p99: 10 })])
  const fresh = () => reportDoc([measuredRow({ p99: 10 })])
  const cases = [
    ['meta is missing', (doc) => delete doc.meta, /meta must be an object/],
    ['meta is not an object', (doc) => { doc.meta = null }, /meta must be an object/],
    ['generatedAt is missing', (doc) => delete doc.meta.generatedAt, /meta\.generatedAt/],
    ['generatedAt is blank', (doc) => { doc.meta.generatedAt = '  ' }, /meta\.generatedAt/],
    ['generatedAt is not a date', (doc) => { doc.meta.generatedAt = 'not-a-date' }, /meta\.generatedAt/],
    ['generatedAt is a date without time', (doc) => { doc.meta.generatedAt = '2026-12-17' }, /meta\.generatedAt/],
    ['source is missing', (doc) => delete doc.meta.source, /meta\.source\.commit/],
    ['commit is missing', (doc) => delete doc.meta.source.commit, /meta\.source\.commit/],
    ['commit is too short', (doc) => { doc.meta.source.commit = 'abc1234' }, /meta\.source\.commit/],
    ['commit is not a string', (doc) => { doc.meta.source.commit = 42 }, /meta\.source\.commit/],
  ]
  const good = evaluatePerfGate({
    report: fresh(),
    baseline,
    thresholds: DEFAULT_PERF,
    waivers: null,
    waiverIds: [],
    today: TODAY,
  })
  assert.equal(good.ok, true, 'the control report with usable provenance passes')
  for (const [label, mutate, pattern] of cases) {
    const doc = fresh()
    mutate(doc)
    const result = evaluatePerfGate({
      report: doc,
      baseline,
      thresholds: DEFAULT_PERF,
      waivers: null,
      waiverIds: [],
      today: TODAY,
    })
    assert.equal(result.ok, false, `${label}: never a passing gate verdict`)
    assert.ok(result.errors.some((message) => pattern.test(message)), `${label}: ${result.errors.join(' | ')}`)
  }
})

test('#348 R369 F292-1: --record-latest still copies a schema/version-valid report without provenance for diagnosis; the gate verdict does not pass', (t) => {
  const dir = tempDir(t, 'tower-perf-provenance-')
  const reportPath = path.join(dir, 'report.json')
  const doc = reportDoc([measuredRow({ p99: 10 })])
  delete doc.meta
  fs.writeFileSync(reportPath, JSON.stringify(doc))
  const target = recordLatestReport(reportPath, { stateDir: path.join(dir, 'dsh-tower') })
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), doc, 'copied verbatim so the doctor can warn about it')
  const result = evaluatePerfGate({
    report: JSON.parse(fs.readFileSync(target, 'utf8')),
    baseline: baselineDoc([measuredRow({ p99: 10 })]),
    thresholds: DEFAULT_PERF,
    waivers: null,
    waiverIds: [],
    today: TODAY,
  })
  assert.equal(result.ok, false)
  assert.ok(result.errors.some((message) => /meta must be an object/.test(message)))
})
