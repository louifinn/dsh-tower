// #417 portable runner-class-aware perf gate and coherent baseline provenance.
// Fully deterministic: runner contexts, reports and baselines are injected
// objects; the real timer reference workload is exercised with a fake clock;
// CLI checks use real temporary Git repositories and never assert wall-clock
// latency. Portable across Linux CI and Windows.
import './helpers/ptc-stub.mjs'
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
  captureFromBaseline,
  parseBaseline,
  serializeBaseline,
  toBaseline,
  withAdditionalCaptures,
} from '../scripts/bench/report.mjs'
import {
  collectRunnerContext,
  nodeMajorOf,
  normalizeArch,
  normalizeImageFamily,
  normalizeOs,
  runnerClassId,
  validateRunnerContext,
} from '../scripts/bench/runner-class.mjs'
import {
  MAX_LOAD_FACTOR,
  REFERENCE_DELAY_MS,
  REFERENCE_NOMINAL_MS,
  REFERENCE_WORKLOAD,
  isValidReferenceRecord,
  loadFactorFor,
  measureReference,
} from '../scripts/bench/reference.mjs'
import {
  assertVerdictDeterminism,
  checkVerdictDeterminism,
} from '../scripts/bench/determinism.mjs'
import {
  BREACH_ABSOLUTE,
  BREACH_REGRESSION,
  NOISE_FLOOR_MS,
  evaluatePerfGate,
  formatGateReport,
} from '../scripts/lib/perf-gate.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const gateScript = path.join(repoRoot, 'scripts', 'perf-gate.mjs')
const COMMITTED = parseBaseline(fs.readFileSync(path.join(repoRoot, 'scripts', 'perf-baseline.json'), 'utf8'))
const TODAY = '2026-12-28'
const DEFAULT_PERF = { ciCoarseCeilingMs: 30000, baselineRegressionTolerancePct: 200 }

function makeRunner(overrides = {}) {
  const base = {
    env: {},
    platform: 'linux',
    arch: 'x64',
    release: '6.8.0',
    node: 'v24.9.0',
    cpus: [{ model: 'Test CPU' }],
    totalmem: 16 * 1024 ** 3,
    loadavg: [0.25, 0.3, 0.35],
  }
  const options = { ...base, ...overrides, env: { ...base.env, ...(overrides.env ?? {}) } }
  return collectRunnerContext(options)
}

const LINUX_CI = makeRunner({
  env: {
    GITHUB_ACTIONS: 'true',
    DSH_PERF_RUNNER_LABEL: 'ubuntu-latest',
    ImageOS: 'ubuntu26',
    ImageVersion: '20261214.36.1',
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    GITHUB_WORKFLOW: 'test',
    GITHUB_JOB: 'perf',
    GITHUB_EVENT_NAME: 'push',
  },
})
const WINDOWS_LOCAL = makeRunner({
  platform: 'win32',
  release: '10.0.26200',
  node: 'v24.22.3',
  cpus: [{ model: '13th Gen Intel(R) Core(TM) i7-13700KF' }],
  totalmem: 32 * 1024 ** 3,
  loadavg: [9, 9, 9],
})
const MACOS_CI = makeRunner({
  env: {
    GITHUB_ACTIONS: 'true',
    DSH_PERF_RUNNER_LABEL: 'macos-latest',
    ImageOS: 'macos-15',
    ImageVersion: '20261201.1.0',
    RUNNER_OS: 'macOS',
  },
  platform: 'darwin',
  release: '24.6.0',
  node: 'v24.9.0',
  loadavg: [0.1, 0.2, 0.3],
})

function row({ fixture = 'small', tool = 'tower_script', view = 'status', variant = 'dashboard', p50 = 40, p99 = 50, calls = 15, referenceMs } = {}) {
  const samples = Array.from({ length: calls }, () => p99)
  const value = {
    fixture,
    tool,
    view,
    variant,
    calls,
    stats: { p50, p95: p99, p99, min: p50, max: p99 },
    samplesMs: samples,
    flags: { truncated: false, degraded: false, budgetExceeded: false },
    flagCounts: { truncated: 0, degraded: 0, budgetExceeded: 0 },
  }
  if (referenceMs !== undefined) value.referenceMs = referenceMs
  return value
}

function measurement(rows, overrides = {}) {
  return {
    repetitions: 15,
    warmup: 2,
    slowDiskDelayMs: 10,
    quantileMethod: 'nearest-rank',
    timingEnvelope: 'diagnostics.timing',
    sample: 'durationMs',
    fixtures: [...new Set(rows.map((entry) => entry.fixture))],
    ...overrides,
  }
}

function baselineDoc(rows, { runner = LINUX_CI, sourceCommit = 'a'.repeat(40), reference = null, extra = {} } = {}) {
  return {
    schema: BASELINE_SCHEMA,
    version: BASELINE_VERSION,
    provenance: {
      harnessVersion: 1,
      fixtureVersion: 1,
      sourceCommit,
      sourceDirty: false,
      runnerClass: runner.runnerClass,
      runner,
    },
    measurement: measurement(rows, { reference }),
    fixtures: [],
    rows: rows.map((entry) => ({ ...entry, runnerClass: entry.runnerClass ?? runner.runnerClass })),
    blocking: [],
    slowDisk: null,
    coverage: {},
    ...extra,
  }
}

function reportDoc(rows, { runner = LINUX_CI, reference = null, calibration = null, sourceCommit = 'b'.repeat(40), ...meta } = {}) {
  return {
    schema: REPORT_SCHEMA,
    version: REPORT_VERSION,
    meta: {
      harnessVersion: 1,
      fixtureVersion: 1,
      generatedAt: '2026-12-28T01:02:03.000Z',
      source: { commit: sourceCommit, dirty: false },
      environment: { node: runner.node, platform: runner.platform ?? runner.os, arch: runner.arch },
      runner,
      runnerClass: runner.runnerClass,
      parameters: measurement(rows),
      ...(reference ? { calibration: { workload: REFERENCE_WORKLOAD, delayMs: REFERENCE_DELAY_MS, nominalMs: REFERENCE_NOMINAL_MS, medianMs: reference, samplesMs: [reference, reference] } } : calibration ? { calibration } : {}),
      ...meta,
    },
    fixtures: [],
    rows: rows.map((entry) => ({ ...entry, runnerClass: runner.runnerClass })),
    blocking: [],
    slowDisk: null,
    coverage: {},
  }
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('runner class records OS, runner label/image, CPU/load context and derives a portable class id', () => {
  assert.equal(normalizeOs('win32'), 'windows')
  assert.equal(normalizeOs('darwin'), 'macos')
  assert.equal(normalizeArch('x86_64'), 'x64')
  assert.equal(normalizeArch('aarch64'), 'arm64')
  assert.equal(normalizeImageFamily('Ubuntu-26.04'), 'ubuntu-26')
  assert.equal(normalizeImageFamily('ubuntu26'), 'ubuntu-26')
  assert.equal(normalizeImageFamily('macos-15'), 'macos-15')
  assert.equal(nodeMajorOf('v24.9.0'), '24')
  assert.equal(nodeMajorOf('not-a-version'), null)

  assert.equal(LINUX_CI.runnerClass, 'github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24')
  assert.equal(LINUX_CI.provider, 'github-actions')
  assert.equal(LINUX_CI.label, 'ubuntu-latest')
  assert.equal(LINUX_CI.os, 'linux')
  assert.equal(LINUX_CI.arch, 'x64')
  assert.equal(LINUX_CI.node, 'v24.9.0')
  assert.equal(LINUX_CI.nodeMajor, '24')
  assert.deepEqual(LINUX_CI.image, {
    id: 'ubuntu-26',
    label: 'ubuntu26',
    version: '20261214.36.1',
    source: 'github-actions:ImageOS/ImageVersion',
  })
  assert.deepEqual(LINUX_CI.cpu, { model: 'Test CPU', count: 1, totalMemoryBytes: 16 * 1024 ** 3 })
  assert.deepEqual(LINUX_CI.load, { oneMinute: 0.25, fiveMinutes: 0.3, fifteenMinutes: 0.35 })
  assert.equal(LINUX_CI.ci.provider, 'github-actions')
  assert.equal(LINUX_CI.ci.job, 'perf')
  assert.deepEqual(validateRunnerContext(LINUX_CI), [])

  assert.equal(WINDOWS_LOCAL.runnerClass, 'local:local:windows-10:windows-x64:node24')
  assert.equal(WINDOWS_LOCAL.provider, 'local')
  assert.equal(WINDOWS_LOCAL.os, 'windows')
  assert.equal(WINDOWS_LOCAL.image.id, 'windows-10')
  assert.equal(WINDOWS_LOCAL.load, null, 'Windows exposes no POSIX load average; context stays honestly null')
  assert.equal(WINDOWS_LOCAL.ci, null)
  assert.deepEqual(validateRunnerContext(WINDOWS_LOCAL), [])

  // Different OS, label, image family or Node major is a different class.
  const otherImage = makeRunner({ env: { GITHUB_ACTIONS: 'true', DSH_PERF_RUNNER_LABEL: 'ubuntu-latest', ImageOS: 'ubuntu28', ImageVersion: '20270101.1.0' } })
  assert.notEqual(runnerClassId({ ...LINUX_CI, image: { id: 'ubuntu-28' } }), LINUX_CI.runnerClass)
  assert.equal(otherImage.runnerClass, 'github-actions:ubuntu-latest:ubuntu-28:linux-x64:node24')
  assert.equal(makeRunner({ env: { GITHUB_ACTIONS: 'true', DSH_PERF_RUNNER_LABEL: 'ubuntu-24.04', ImageOS: 'ubuntu26' } }).runnerClass, 'github-actions:ubuntu-24.04:ubuntu-26:linux-x64:node24')
  assert.equal(makeRunner({ env: { GITHUB_ACTIONS: 'true', DSH_PERF_RUNNER_LABEL: 'ubuntu-latest', ImageOS: 'ubuntu26' }, node: 'v26.1.0' }).runnerClass, 'github-actions:ubuntu-latest:ubuntu-26:linux-x64:node26')
  // CPU model and instantaneous load are context, not class identity: a
  // shared fleet allocates heterogeneous machines under one runner label.
  const sameClassOtherCpu = makeRunner({
    env: { GITHUB_ACTIONS: 'true', DSH_PERF_RUNNER_LABEL: 'ubuntu-latest', ImageOS: 'ubuntu26', ImageVersion: '20261214.36.1', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64' },
    cpus: [{ model: 'Other CPU' }, { model: 'Other CPU' }],
    loadavg: [9, 8, 7],
    totalmem: 64 * 1024 ** 3,
  })
  assert.equal(sameClassOtherCpu.runnerClass, LINUX_CI.runnerClass)
  assert.equal(sameClassOtherCpu.cpu.count, 2)
  assert.equal(sameClassOtherCpu.load.oneMinute, 9)
  assert.notEqual(WINDOWS_LOCAL.runnerClass, LINUX_CI.runnerClass)

  assert.ok(validateRunnerContext(null).length > 0)
  assert.ok(validateRunnerContext({ runnerClass: '', os: 'linux', label: 'x' }).some((problem) => /runnerClass/.test(problem)))
  assert.ok(validateRunnerContext({ runnerClass: 'x', os: '', label: 'x' }).some((problem) => /os/.test(problem)))
  assert.ok(validateRunnerContext({ runnerClass: 'x', os: 'linux', label: '' }).some((problem) => /label/.test(problem)))
  assert.ok(validateRunnerContext({ ...LINUX_CI, load: { oneMinute: -1 } }).some((problem) => /load\.oneMinute/.test(problem)))
})

test('baseline v2 tags every row with one runner class and refuses mixed-host provenance', () => {
  const rows = [row({ fixture: 'small', p99: 40, p50: 35, referenceMs: 11 }), row({ fixture: 'large', p99: 80, p50: 70, referenceMs: 12 })]
  const calibration = { workload: REFERENCE_WORKLOAD, delayMs: REFERENCE_DELAY_MS, nominalMs: REFERENCE_NOMINAL_MS, medianMs: 11.5, samplesMs: [11, 12] }
  const baseline = toBaseline(reportDoc(rows, { runner: LINUX_CI, calibration }))
  assert.equal(baseline.schema, BASELINE_SCHEMA)
  assert.equal(baseline.version, BASELINE_VERSION)
  assert.equal(baseline.version, 2)
  assert.equal(baseline.provenance.runnerClass, LINUX_CI.runnerClass)
  assert.deepEqual(baseline.provenance.runner, LINUX_CI)
  assert.equal(baseline.measurement.reference.workload, REFERENCE_WORKLOAD)
  assert.equal(baseline.measurement.reference.observedMedianMs, 11.5)
  assert.equal(baseline.rows.length, 2)
  for (const entry of baseline.rows) {
    assert.equal(entry.runnerClass, LINUX_CI.runnerClass)
    assert.equal(typeof entry.referenceMs, 'number')
  }
  const text = serializeBaseline(reportDoc(rows, { runner: LINUX_CI, calibration }))
  assert.ok(!text.includes('2026-12-28T01:02:03.000Z'), 'volatile generatedAt never enters the baseline')
  const parsed = parseBaseline(text)
  assert.deepEqual(parsed, baseline)

  // A report with no runner provenance cannot produce a committed baseline.
  const bare = reportDoc(rows)
  delete bare.meta.runner
  delete bare.meta.runnerClass
  delete bare.meta.environment
  assert.throws(() => toBaseline(bare), /without runner provenance/)

  assert.throws(
    () => parseBaseline(JSON.stringify({ ...baseline, provenance: (() => { const { runner, ...rest } = baseline.provenance; return rest })() })),
    /provenance\.runner is required/,
  )
  const missing = structuredClone(baseline)
  delete missing.rows[0].runnerClass
  assert.throws(() => parseBaseline(JSON.stringify(missing)), /has no runnerClass provenance.*mixed-host baseline rows cannot be silently committed/)
  const foreign = structuredClone(baseline)
  foreign.rows[1].runnerClass = WINDOWS_LOCAL.runnerClass
  assert.throws(() => parseBaseline(JSON.stringify(foreign)), /names runnerClass .* but the capture provenance names .*mixed-host baseline rows cannot be silently committed/)
  const wrongRedirect = structuredClone(baseline)
  wrongRedirect.provenance.runnerClass = WINDOWS_LOCAL.runnerClass
  assert.throws(() => parseBaseline(JSON.stringify(wrongRedirect)), /disagrees/)
  const badTag = structuredClone(baseline)
  badTag.rows[0].runnerClass = 'some-other-class'
  assert.throws(() => parseBaseline(JSON.stringify(badTag)), /mixed-host/)
})

test('multi-class baseline keeps captures coherent and selects only the same runner class', () => {
  const linuxRows = [row({ fixture: 'small', p99: 40, p50: 35, referenceMs: 10 })]
  const windowsRows = [row({ fixture: 'small', p99: 90, p50: 80, referenceMs: 16 })]
  const macRows = [row({ fixture: 'small', p99: 70, p50: 60, referenceMs: 11 })]
  const linuxBaseline = toBaseline(reportDoc(linuxRows, { runner: LINUX_CI }))
  const windowsCapture = captureFromBaseline(toBaseline(reportDoc(windowsRows, { runner: WINDOWS_LOCAL, sourceCommit: 'c'.repeat(40) })))
  const macCapture = captureFromBaseline(toBaseline(reportDoc(macRows, { runner: MACOS_CI, sourceCommit: 'd'.repeat(40) })))
  const combined = withAdditionalCaptures(linuxBaseline, [windowsCapture, macCapture])
  const parsed = parseBaseline(JSON.stringify(combined))
  assert.equal(parsed.rows.length, 1)
  assert.equal(parsed.provenance.runner.runnerClass, LINUX_CI.runnerClass)
  assert.equal(parsed.additionalCaptures.length, 2)
  assert.ok(parsed.additionalCaptures.every((capture) => capture.runnerClass === capture.provenance.runner.runnerClass))
  assert.throws(() => withAdditionalCaptures(linuxBaseline, [captureFromBaseline(linuxBaseline)]), /duplicate runner class/)

  // A Windows measurement matches the Windows capture (90 ms baseline), not the
  // 40 ms Linux capture. 130 ms is within the Windows 200% allowance, while it
  // would have breached a wrong comparison with the Linux baseline.
  const windowsReport = reportDoc([row({ fixture: 'small', p99: 130, p50: 120, referenceMs: 16 })], { runner: WINDOWS_LOCAL })
  const result = evaluatePerfGate({ report: windowsReport, baseline: combined, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
  assert.equal(result.sameRunnerClass, true)
  assert.equal(result.reportRunnerClass, WINDOWS_LOCAL.runnerClass)
  assert.equal(result.baselineRunnerClass, WINDOWS_LOCAL.runnerClass)
  assert.equal(result.baselineSourceCommit, 'c'.repeat(40))
  assert.deepEqual(result.baselineRunnerClasses, [LINUX_CI.runnerClass, WINDOWS_LOCAL.runnerClass, MACOS_CI.runnerClass])
  assert.equal(result.failures.length, 0)

  // A Linux report uses the Linux capture, not the Windows one.
  const linuxReport = reportDoc([row({ fixture: 'small', p99: 130, p50: 120, referenceMs: 10 })], { runner: LINUX_CI })
  const linuxResult = evaluatePerfGate({ report: linuxReport, baseline: combined, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(linuxResult.baselineRunnerClass, LINUX_CI.runnerClass)
  assert.equal(linuxResult.failures.length, 1, '130 ms vs a 40 ms Linux baseline is a sustained regression')
  assert.equal(linuxResult.failures[0].class, BREACH_REGRESSION)

  // Duplicate capture classes are refused.
  const duplicateCapture = { ...structuredClone(windowsCapture), runnerClass: WINDOWS_LOCAL.runnerClass }
  const dup = structuredClone(combined)
  dup.additionalCaptures.push(duplicateCapture)
  assert.throws(() => parseBaseline(JSON.stringify(dup)), /recorded more than once/)
})

test('cross-class reports are explicit errors; timings from another runner are never compared', () => {
  const baseline = toBaseline(reportDoc([row({ fixture: 'small', p99: 400, p50: 380, referenceMs: 10 })], { runner: LINUX_CI }))
  const foreign = reportDoc([row({ fixture: 'small', p99: 1500, p50: 1500, referenceMs: 16 })], { runner: WINDOWS_LOCAL })
  const result = evaluatePerfGate({ report: foreign, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(result.ok, false)
  assert.equal(result.sameRunnerClass, false)
  assert.equal(result.baselineRunnerClass, null)
  assert.equal(result.failures.length, 0, 'no baseline-regression or absolute comparison is made across classes')
  assert.deepEqual(result.loadAdjustments, [])
  assert.ok(result.errors.some((error) => /report runner class .* does not match any baseline runner class .*cross-class wall-clock timings are not comparable/.test(error)), JSON.stringify(result.errors))
  const text = formatGateReport(result, { baselinePath: 'scripts/perf-baseline.json' })
  assert.match(text, /perf gate: FAIL/)
  assert.match(text, /perf gate: provenance — report runner class local:local:windows-10:windows-x64:node24.*; baseline runner class github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24.*no cross-class comparison applied/)
  assert.match(text, /\[cross-class wall-clock timings are not comparable|does not match any baseline runner class/)
  assert.doesNotMatch(text, /breach \[/)

  // A report without runner provenance cannot be matched either.
  const untagged = reportDoc([row({ fixture: 'small', p99: 400, p50: 380 })], { runner: LINUX_CI })
  delete untagged.meta.runner
  delete untagged.meta.runnerClass
  delete untagged.meta.environment
  for (const entry of untagged.rows) delete entry.runnerClass
  const noClass = evaluatePerfGate({ report: untagged, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(noClass.ok, false)
  assert.ok(noClass.errors.some((error) => /report has no runner-class provenance/.test(error)))

  // A report whose rows disagree with its meta or mix hosts is refused.
  const mixedRows = reportDoc([row({ fixture: 'small' }), row({ fixture: 'large', p99: 60 })], { runner: LINUX_CI })
  mixedRows.rows[1].runnerClass = WINDOWS_LOCAL.runnerClass
  const mixed = evaluatePerfGate({ report: mixedRows, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(mixed.ok, false)
  assert.ok(mixed.errors.some((error) => /report rows mix runner classes/.test(error)))
  const detail = reportDoc([row({ fixture: 'small' })], { runner: LINUX_CI })
  detail.rows[0].runnerClass = WINDOWS_LOCAL.runnerClass
  const mismatch = evaluatePerfGate({ report: detail, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(mismatch.ok, false)
  assert.ok(mismatch.errors.some((error) => /report rows name runner class .* but report meta names/.test(error)))
})

test('an injected sustained regression still fails on Linux CI, Windows and macOS classes', () => {
  for (const runner of [LINUX_CI, WINDOWS_LOCAL, MACOS_CI]) {
    assert.equal(validateRunnerContext(runner).length, 0)
    const baseline = baselineDoc([row({ fixture: 'small', p50: 400, p99: 400, referenceMs: 10 })], { runner })
    const measured = reportDoc([row({ fixture: 'small', p50: 700, p99: 700, referenceMs: 10 })], { runner })
    const result = evaluatePerfGate({ report: measured, baseline, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 30 }, today: TODAY })
    assert.equal(result.ok, false, `${runner.runnerClass}: sustained regression must fail`)
    assert.equal(result.sameRunnerClass, true)
    assert.equal(result.failures.length, 1)
    assert.equal(result.failures[0].class, BREACH_REGRESSION)
    assert.equal(result.failures[0].allowedP99Ms, 520)
    assert.equal(result.failures[0].loadFactor, 1)
    assert.deepEqual(result.loadAdjustments, [])
    const text = formatGateReport(result)
    assert.match(text, /breach \[baseline-regression\] tower_script\[status\] on small \(dashboard\): measured p99=700ms, baseline p99=400ms, tolerance=30%, regression=75%/)
    // A normal in-job reference sample on either side does not hide it.
    const referencedBaseline = baselineDoc([row({ fixture: 'small', p50: 400, p99: 400, referenceMs: 15 })], { runner })
    const referencedReport = reportDoc([row({ fixture: 'small', p50: 700, p99: 700, referenceMs: 15 })], { runner })
    const refResult = evaluatePerfGate({ report: referencedReport, baseline: referencedBaseline, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 30 }, today: TODAY })
    assert.equal(refResult.ok, false, `${runner.runnerClass}: reference sample at baseline load leaves the regression failing`)
    assert.equal(refResult.failures[0].loadFactor, 1)
  }
})

test('explicit in-job reference load scaling explains shared-runner stalls without hiding large regressions', () => {
  assert.equal(REFERENCE_NOMINAL_MS, 10)
  assert.equal(loadFactorFor(10, 10), 1)
  assert.equal(loadFactorFor(9, 10), 1)
  assert.equal(loadFactorFor(12, 10), 1, 'ordinary timer jitter below the documented 25% load threshold stays static')
  assert.equal(loadFactorFor(13, 10), 1.3)
  assert.equal(loadFactorFor(30, 10), 3)
  assert.equal(loadFactorFor(9999, 10), MAX_LOAD_FACTOR)
  assert.equal(loadFactorFor(null, 10), 1)
  assert.equal(loadFactorFor(30, null), 1)

  const baseline = baselineDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 40, p99: 40, referenceMs: 10 })])
  // A loaded runner: reference 30 ms vs 10 ms baseline, row 100 ms (~2.5x).
  // Explicit factor 3 raises the positive-tolerance allowance to 240 ms.
  const loaded = reportDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 100, p99: 100, referenceMs: 30 })])
  const scaled = evaluatePerfGate({ report: loaded, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(scaled.ok, true, JSON.stringify(scaled.failures))
  assert.equal(scaled.loadAdjustments.length, 1)
  assert.equal(scaled.loadAdjustments[0].loadFactor, 3)
  assert.equal(scaled.loadAdjustments[0].baselineReferenceMs, 10)
  assert.equal(scaled.loadAdjustments[0].loadAdjustedBaselineP99Ms, 120)
  assert.match(formatGateReport(scaled), /\[runner-load\] tower_script on large-diff \(note\): in-job reference 30ms vs baseline reference 10ms \(factor 3x\)/)

  // Even on a loaded runner, a genuinely sustained slowdown beyond the scaled
  // allowance still breaches; scaling never disables the median bound.
  const huge = reportDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 500, p99: 500, referenceMs: 30 })])
  const hugeResult = evaluatePerfGate({ report: huge, baseline, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(hugeResult.ok, false)
  assert.equal(hugeResult.failures.length, 1)
  assert.equal(hugeResult.failures[0].class, BREACH_REGRESSION)
  assert.equal(hugeResult.failures[0].loadFactor, 3)
  assert.equal(hugeResult.failures[0].loadAdjustedBaselineP99Ms, 120)
  assert.equal(hugeResult.failures[0].allowedP99Ms, 360)
  const text = formatGateReport(hugeResult)
  assert.match(text, /runner-load factor=3x \(reference 30ms vs baseline 10ms, effective baseline p99=120ms, effective baseline p50=120ms\)/)

  // Absolute ceiling is never scaled by runner load.
  const ceilingReport = reportDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 1500, p99: 1500, referenceMs: 30 })])
  const ceilingResult = evaluatePerfGate({ report: ceilingReport, baseline, thresholds: { ciCoarseCeilingMs: 1000, baselineRegressionTolerancePct: 200 }, today: TODAY })
  assert.equal(ceilingResult.ok, false)
  assert.ok(ceilingResult.failures.some((entry) => entry.class === BREACH_ABSOLUTE && entry.ceilingMs === 1000))
  assert.equal(ceilingResult.failures.find((entry) => entry.class === BREACH_ABSOLUTE).loadFactor, 3, 'reported factor is transparent, ceiling itself stays 1000')

  // Strict tolerance 0 keeps any-increase semantics and never applies a load factor.
  const strict = evaluatePerfGate({ report: loaded, baseline, thresholds: { ciCoarseCeilingMs: 5000, baselineRegressionTolerancePct: 0 }, today: TODAY })
  assert.equal(strict.ok, false)
  assert.equal(strict.failures[0].class, BREACH_REGRESSION)
  assert.equal(strict.failures[0].noiseFloorMs, 0)
  assert.equal(strict.failures[0].loadFactor, 1)
  assert.deepEqual(strict.loadAdjustments, [])

  // A baseline captured before per-row references existed (the Linux CI
  // artifact) falls back to the reference workload's nominal healthy delay.
  const oldCapture = baselineDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 40, p99: 40 })], { runner: LINUX_CI })
  assert.equal(oldCapture.measurement.reference, null)
  const oldRun = reportDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 110, p99: 110, referenceMs: 30 })])
  const oldResult = evaluatePerfGate({ report: oldRun, baseline: oldCapture, thresholds: DEFAULT_PERF, today: TODAY })
  assert.equal(oldResult.ok, true, JSON.stringify(oldResult.failures))
  assert.equal(oldResult.loadAdjustments[0].factor ?? oldResult.loadAdjustments[0].loadFactor, 3)
  assert.equal(oldResult.loadAdjustments[0].baselineReferenceMs, REFERENCE_NOMINAL_MS)

  // Report-side calibration records remain valid measured evidence.
  assert.equal(isValidReferenceRecord({ workload: REFERENCE_WORKLOAD, medianMs: 10 }), true)
  assert.equal(isValidReferenceRecord({ workload: REFERENCE_WORKLOAD, medianMs: 0 }), false)
  assert.equal(isValidReferenceRecord({ medianMs: 10 }), false)
  assert.equal(isValidReferenceRecord(null), false)
})

test('reference workload is measured with an injectable fake clock and never asserts wall time', async () => {
  let now = 0
  const seen = []
  const measured = await measureReference({
    samples: 4,
    delayMs: 10,
    now: () => now,
    sleep: async (ms) => {
      seen.push(ms)
      now += ms + (seen.length === 3 ? 25 : 1)
    },
  })
  assert.equal(measured.workload, REFERENCE_WORKLOAD)
  assert.equal(measured.delayMs, 10)
  assert.deepEqual(seen, [10, 10, 10, 10])
  assert.deepEqual(measured.samplesMs, [11, 11, 35, 11])
  assert.equal(measured.medianMs, 11)
  assert.equal(isValidReferenceRecord(measured), true)
  // The real default reference workload also returns a positive measured record
  // without any assertion on its exact wall duration.
  const real = await measureReference({ samples: 1 })
  assert.equal(isValidReferenceRecord(real), true)
  assert.equal(real.workload, REFERENCE_WORKLOAD)
  assert.ok(real.medianMs > 0)
})

test('determinism check: repeated noisy calibration runs keep one verdict and flips are detected', () => {
  const baseline = baselineDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 30, p99: 30, referenceMs: 10 })], { runner: LINUX_CI })
  // Four calibration runs on the same commit: healthy timings at different
  // runner loads. The reference sample scales each allowance explicitly, so
  // every run passes deterministically even though absolute p50/p99 vary >3x.
  const stableRuns = [
    { p50: 30, p99: 30, referenceMs: 10 },
    { p50: 32, p99: 34, referenceMs: 11 },
    { p50: 90, p99: 100, referenceMs: 30 },
    { p50: 150, p99: 170, referenceMs: 50 },
  ].map((values) => reportDoc([row({ fixture: 'large-diff', view: null, variant: 'note', ...values })], { runner: LINUX_CI }))
  const stableResults = stableRuns.map((report) => evaluatePerfGate({ report, baseline, thresholds: DEFAULT_PERF, today: TODAY }))
  assert.ok(stableResults.every((result) => result.ok), JSON.stringify(stableResults.map((result) => result.failures)))
  const stable = checkVerdictDeterminism(stableResults, { expectedVerdict: true })
  assert.equal(stable.ok, true)
  assert.equal(stable.stable, true)
  assert.deepEqual(stable.uniqueVerdicts, [true])
  assert.equal(stable.runs, 4)
  assert.deepEqual(assertVerdictDeterminism(stableResults, { expectedVerdict: true }), stable)

  // An injected sustained regression fails on every repeated run.
  const failingReports = [10, 11, 30, 50].map((referenceMs) =>
    reportDoc([row({ fixture: 'large-diff', view: null, variant: 'note', p50: 500, p99: 500, referenceMs })], { runner: LINUX_CI }),
  )
  const failingResults = failingReports.map((report) => evaluatePerfGate({ report, baseline, thresholds: DEFAULT_PERF, today: TODAY }))
  assert.ok(failingResults.every((result) => !result.ok))
  assert.ok(failingResults.every((result) => result.failures.length === 1 && result.failures[0].class === BREACH_REGRESSION))
  const failingDeterminism = checkVerdictDeterminism(failingResults, { expectedVerdict: false })
  assert.equal(failingDeterminism.ok, true)
  assert.deepEqual(failingDeterminism.uniqueVerdicts, [false])

  // If one run flips without code changes, the determinism check fails and
  // names the differing run instead of letting the green run hide the flake.
  const flipped = [stableResults[0], failingResults[0], stableResults[2]]
  const flip = checkVerdictDeterminism(flipped, { expectedVerdict: true })
  assert.equal(flip.ok, false)
  assert.equal(flip.stable, false)
  assert.deepEqual(flip.flips, [{ run: 1, expected: true, actual: false }])
  assert.match(flip.error, /verdict flipped.*PASS \/ FAIL \/ PASS/)
  assert.throws(() => assertVerdictDeterminism(flipped, { expectedVerdict: true }), /verdict flipped/)
  assert.equal(checkVerdictDeterminism([stableResults[0]]).ok, false)
  const wrongExpectation = checkVerdictDeterminism(stableResults, { expectedVerdict: false })
  assert.equal(wrongExpectation.ok, false)
  assert.match(wrongExpectation.error, /all runs agreed on PASS but the expected verdict was FAIL/)
})

test('CLI: cross-class reports and mixed-host baselines fail closed in a real temporary Git repository', (t) => {
  const repo = tempDir(t, 'tower-perf-runner-class-')
  const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8' })
  assert.equal(init.status, 0, init.stderr)
  const run = (args) => spawnSync(process.execPath, [gateScript, ...args], { cwd: repo, encoding: 'utf8' })

  const baseline = toBaseline(reportDoc([row({ fixture: 'small', p50: 40, p99: 40, referenceMs: 10 })], { runner: LINUX_CI }))
  const baselinePath = path.join(repo, 'baseline.json')
  fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2))

  const foreignPath = path.join(repo, 'windows-report.json')
  fs.writeFileSync(foreignPath, JSON.stringify(reportDoc([row({ fixture: 'small', p50: 40, p99: 40, referenceMs: 16 })], { runner: WINDOWS_LOCAL })))
  const cross = run(['--report', foreignPath, '--baseline', baselinePath])
  assert.equal(cross.status, 1, cross.stdout + cross.stderr)
  assert.match(cross.stdout, /^perf gate: FAIL/m)
  assert.match(cross.stdout, /perf gate: provenance — report runner class local:local:windows-10:windows-x64:node24.*; baseline runner class github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24.*no cross-class comparison applied/)
  assert.match(cross.stdout, /perf gate: error — report runner class .* does not match any baseline runner class/)
  assert.doesNotMatch(cross.stdout, /breach \[baseline-regression\]/)

  // Splice a Windows row into the Linux baseline: committed mixed-host rows
  // are rejected as an explicit parse error, not compared silently.
  const windowsRow = { ...row({ fixture: 'small', p50: 16, p99: 16 }), runnerClass: WINDOWS_LOCAL.runnerClass }
  const spliced = structuredClone(baseline)
  spliced.rows[0] = windowsRow
  const splicedPath = path.join(repo, 'spliced-baseline.json')
  fs.writeFileSync(splicedPath, JSON.stringify(spliced))
  const mixed = run(['--report', foreignPath, '--baseline', splicedPath])
  assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr)
  assert.match(mixed.stdout, /perf gate: error — baseline rows\[0\] names runnerClass .*mixed-host baseline rows cannot be silently committed/)

  // Same-class regression fails with numbers; same-class healthy run passes.
  const regressedPath = path.join(repo, 'linux-regressed.json')
  fs.writeFileSync(regressedPath, JSON.stringify(reportDoc([row({ fixture: 'small', p50: 200, p99: 250, referenceMs: 10 })], { runner: LINUX_CI })))
  const regressed = run(['--report', regressedPath, '--baseline', baselinePath])
  assert.equal(regressed.status, 1, regressed.stdout + regressed.stderr)
  assert.match(regressed.stdout, /breach \[baseline-regression\] tower_script\[status\] on small \(dashboard\): measured p99=250ms, baseline p99=40ms/)
  assert.match(regressed.stdout, /same-class comparison/)
  const healthyPath = path.join(repo, 'linux-healthy.json')
  fs.writeFileSync(healthyPath, JSON.stringify(reportDoc([row({ fixture: 'small', p50: 40, p99: 40, referenceMs: 10 })], { runner: LINUX_CI })))
  const healthy = run(['--report', healthyPath, '--baseline', baselinePath, '--json'])
  assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr)
  const parsed = JSON.parse(healthy.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.sameRunnerClass, true)
  assert.equal(parsed.reportRunnerClass, LINUX_CI.runnerClass)
  assert.equal(parsed.baselineRunnerClass, LINUX_CI.runnerClass)
})

test('committed baseline is coherent per runner class: 84 tagged rows per capture, no mixed hosts', () => {
  assert.equal(COMMITTED.schema, BASELINE_SCHEMA)
  assert.equal(COMMITTED.version, 2)
  const primary = COMMITTED.provenance.runner
  assert.equal(primary.runnerClass, 'github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24')
  assert.equal(primary.provider, 'github-actions')
  assert.equal(primary.label, 'ubuntu-latest')
  assert.equal(primary.os, 'linux')
  assert.equal(primary.arch, 'x64')
  assert.equal(primary.nodeMajor, '24')
  assert.equal(primary.image.id, 'ubuntu-26')
  assert.equal(primary.image.version, '20261214.36.1')
  assert.equal(COMMITTED.provenance.sourceCommit, '7e321da12787474b661bfe645cb2c3aab4c04579')
  assert.equal(COMMITTED.provenance.sourceDirty, false)
  assert.equal(COMMITTED.rows.length, 84)
  assert.ok(COMMITTED.rows.every((entry) => entry.runnerClass === primary.runnerClass))
  assert.ok(COMMITTED.rows.every((entry) => entry.tool === 'tower_script'))
  assert.equal(COMMITTED.rows.filter((entry) => entry.view === 'cleanup').length, 6)
  const primaryWorst = Math.max(...COMMITTED.rows.map((entry) => entry.stats.p99))
  assert.equal(primaryWorst, 276)
  assert.ok(DEFAULT_PERF.ciCoarseCeilingMs >= primaryWorst * 100)

  // Additional captures are explicitly separated by runner class; every row
  // in each capture belongs to that capture's environment.
  assert.ok(Array.isArray(COMMITTED.additionalCaptures) && COMMITTED.additionalCaptures.length >= 1, 'a Windows local runner-class capture accompanies the Linux CI baseline')
  for (const capture of COMMITTED.additionalCaptures) {
    const runner = capture.provenance.runner
    assert.deepEqual(validateRunnerContext(runner), [])
    assert.equal(capture.runnerClass, runner.runnerClass)
    assert.equal(capture.rows.length, 84)
    assert.ok(capture.rows.every((entry) => entry.runnerClass === runner.runnerClass))
    assert.ok(capture.provenance.sourceCommit.match(/^[0-9a-f]{40}$/))
    assert.equal(capture.provenance.sourceDirty, false)
    assert.ok(capture.rows.every((entry) => typeof entry.referenceMs === 'number' && entry.referenceMs > 0), 'fresh captures record per-row in-job reference samples')
  }
  const windows = COMMITTED.additionalCaptures.find((capture) => capture.runnerClass === 'local:local:windows-10:windows-x64:node24')
  assert.ok(windows, 'Windows local runner-class capture is present')
  assert.equal(windows.provenance.runner.os, 'windows')
  assert.equal(windows.provenance.runner.provider, 'local')
  assert.equal(windows.provenance.runner.image.id, 'windows-10')
  assert.ok(windows.provenance.runner.cpu.model.length > 0)
  assert.equal(windows.provenance.runner.cpu.count > 0, true)
  assert.equal(windows.provenance.runner.load, null)
  assert.equal(windows.slowDisk.ok, true)
  assert.equal(windows.slowDisk.hits, 33)

  // The committed file round-trips through the strict parser and fails when a
  // row is spliced from the other host's capture.
  const text = fs.readFileSync(path.join(repoRoot, 'scripts', 'perf-baseline.json'), 'utf8')
  assert.deepEqual(parseBaseline(text), COMMITTED)
  const spliced = structuredClone(COMMITTED)
  spliced.rows[0] = structuredClone(windows.rows[0])
  assert.throws(() => parseBaseline(JSON.stringify(spliced)), /mixed-host baseline rows cannot be silently committed/)
})
