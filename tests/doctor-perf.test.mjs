import './helpers/ptc-stub.mjs'
// #348 advisory doctor latency row: missing, malformed, passing and breaching
// recorded runs, bounded output and advisory-only behaviour. No wall-clock
// latency is asserted anywhere; every fixture is a synthetic recorded report.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolveTowerConfig } from '../domain/config/schema.js'
import {
  BENCH_REPORT_SCHEMA,
  BENCH_REPORT_VERSION,
  PERF_DETAIL_MAX_CHARS,
  PERF_LATEST_FILENAME,
  PERF_REPORT_MAX_BYTES,
  PERF_WORST_LIMIT,
  summarizeBenchReport,
} from '../domain/perf.js'
import { PERF_CHECK_ID, perfLatencyCheck } from '../host/doctor-perf.js'
import { runDoctor } from '../host/doctor.js'

const TODAY = '2026-12-17T01:02:03.000Z'
const COMMIT = '0123456789abcdef0123456789abcdef01234567'

function row({ fixture = 'small', tool = 'tower_inspect', view = 'doctor', variant = 'default', p99 }) {
  return {
    fixture,
    tool,
    view,
    variant,
    calls: 5,
    stats: { p50: p99, p95: p99, p99, min: p99, max: p99 },
    samplesMs: Array.from({ length: 5 }, () => p99),
  }
}

function report(rows, { generatedAt = TODAY, commit = COMMIT, dirty = false } = {}) {
  return {
    schema: BENCH_REPORT_SCHEMA,
    version: BENCH_REPORT_VERSION,
    meta: {
      harnessVersion: 1,
      fixtureVersion: 1,
      generatedAt,
      source: { commit, dirty },
      parameters: { repetitions: 5, warmup: 1, slowDiskDelayMs: 10, fixtures: ['small'] },
    },
    fixtures: [],
    rows,
    blocking: [],
    slowDisk: null,
    coverage: {},
  }
}

function tempState(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-doctor-perf-'))
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }))
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  const tower = {
    root: repo,
    commonDir: path.join(repo, '.git'),
    paths: {
      dir,
      state: path.join(dir, 'state.json'),
      lock: path.join(dir, 'state.lock'),
      gitLock: path.join(dir, 'git.lock'),
      activity: path.join(dir, 'activity.jsonl'),
    },
    config: resolveTowerConfig({}),
    async load() {
      throw new Error('not initialized')
    },
  }
  return { repo, dir, tower, reportPath: path.join(dir, PERF_LATEST_FILENAME) }
}

test('missing run: an honest advisory warn naming the path and the command, never a fabricated pass', async (t) => {
  const { dir, tower, reportPath } = tempState(t)
  const rowResult = await perfLatencyCheck(tower, tower.config)
  assert.equal(rowResult.id, PERF_CHECK_ID)
  assert.equal(rowResult.status, 'warn')
  assert.notEqual(rowResult.status, 'fail')
  assert.match(rowResult.detail, /no benchmark result recorded yet/)
  assert.ok(rowResult.detail.includes(reportPath), 'detail names the standard path')
  // #355/F202: runtime advice uses direct node scripts, PowerShell-safe.
  assert.match(
    rowResult.detail,
    /node scripts\/bench-tools\.mjs --json <report> && node scripts\/perf-gate\.mjs --report <report> --record-latest/,
  )
  assert.doesNotMatch(rowResult.detail, /npm run (bench:tools|perf:gate)/, 'advice must not print the PowerShell-breaking npm form')
  assert.match(rowResult.action, /advisory only/)
  assert.ok(!fs.existsSync(reportPath), 'doctor does not create the report or the state directory contents')
  assert.deepEqual(fs.readdirSync(dir), [])
})

test('missing state dir and non-file report path are honest warns', async () => {
  const noDir = await perfLatencyCheck({ paths: {} }, {})
  assert.equal(noDir.status, 'warn')
  assert.match(noDir.detail, /no benchmark result recorded yet/)
  assert.match(noDir.action, /run tower\.repo\.doctor\(\{\}\) inside tower_script for a repository with initialised Tower state/)
  assert.doesNotMatch(noDir.action, /\btower_inspect\b/, 'the missing-state advisory names only the callable 3.0 doctor path')

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-doctor-perf-dir-'))
  try {
    const dir = path.join(repo, 'dsh-tower')
    fs.mkdirSync(path.join(dir, PERF_LATEST_FILENAME), { recursive: true })
    const result = await perfLatencyCheck({ paths: { dir } }, { perf: { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 } })
    assert.equal(result.status, 'warn')
    assert.match(result.detail, /not a regular file/)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('malformed reports are honest warns, never a pass', async (t) => {
  const { tower, reportPath } = tempState(t)
  const cases = [
    ['', /empty \(malformed\)/],
    ['not json at all', /malformed JSON/],
    [JSON.stringify([]), /malformed/],
    [JSON.stringify({ schema: 'other', version: 1, rows: [] }), /schema must be/],
    [JSON.stringify({ schema: BENCH_REPORT_SCHEMA, version: 99, rows: [row({ p99: 10 })] }), /version must be/],
    [JSON.stringify(report([])), /no measured call-SLO rows/],
    [JSON.stringify(report([{ ...row({ p99: 10 }), stats: { p99: 'fast' } }])), /stats\.p99/],
  ]
  for (const [text, pattern] of cases) {
    fs.writeFileSync(reportPath, text)
    const result = await perfLatencyCheck(tower, tower.config)
    assert.equal(result.status, 'warn', text)
    assert.match(result.detail, pattern, text)
    assert.match(result.detail, /no benchmark result recorded yet|malformed/)
    assert.ok(result.detail.length <= PERF_DETAIL_MAX_CHARS)
  }
})

test('an oversized report is rejected by the bounded read cap without parsing it', async (t) => {
  const { tower, reportPath } = tempState(t)
  fs.writeFileSync(reportPath, 'x'.repeat(PERF_REPORT_MAX_BYTES + 1))
  const result = await perfLatencyCheck(tower, tower.config)
  assert.equal(result.status, 'warn')
  assert.match(result.detail, new RegExp(`above the ${PERF_REPORT_MAX_BYTES} B`))
  assert.match(result.detail, /no benchmark result recorded yet/)
  assert.ok(result.detail.length <= PERF_DETAIL_MAX_CHARS)
})

test('passing run: reports recorded tip/time, passing sync target, slowest row, async n/a and the report path', async (t) => {
  const { tower, reportPath } = tempState(t)
  const recorded = report([
    row({ fixture: 'small', tool: 'tower_finding', view: null, variant: 'list', p99: 700 }),
    row({ fixture: 'large', view: 'status', variant: 'dashboard', p99: 950 }),
  ])
  fs.writeFileSync(reportPath, JSON.stringify(recorded))
  const before = fs.readFileSync(reportPath, 'utf8')
  const result = await perfLatencyCheck(tower, tower.config)
  assert.equal(result.id, PERF_CHECK_ID)
  assert.equal(result.status, 'pass')
  assert.match(result.detail, new RegExp(`tip ${COMMIT.slice(0, 12)}`))
  assert.ok(result.detail.includes(TODAY), 'detail includes the recorded time')
  assert.match(result.detail, /sync p99 target 1000ms passes across 2 call-SLO row\(s\)/)
  assert.match(result.detail, /slowest row tower_inspect\[status\] on large \(dashboard\) p99=950ms/)
  assert.match(result.detail, /async acceptance target 200ms not applicable \(no async tool measured\)/)
  assert.ok(result.detail.includes(reportPath), 'detail points at the report file')
  assert.ok(result.detail.length <= PERF_DETAIL_MAX_CHARS)
  assert.equal(result.action, undefined)
  assert.equal(fs.readFileSync(reportPath, 'utf8'), before, 'doctor never rewrites the report')
  assert.deepEqual(fs.readdirSync(path.dirname(reportPath)), [PERF_LATEST_FILENAME], 'doctor writes nothing')
})

test('breaching run: warns naming the bounded worst offenders with measured p99 and target', async (t) => {
  const { tower, reportPath } = tempState(t)
  const recorded = report([
    row({ fixture: 'small', p99: 150 }),
    row({ fixture: 'medium', view: 'preflight', variant: 'default', p99: 1200 }),
    row({ fixture: 'large', p99: 2600 }),
    row({ fixture: 'many-worktree', tool: 'tower_recover', view: null, variant: 'status', p99: 1500 }),
    row({ fixture: 'large-diff', tool: 'tower_finding', view: null, variant: 'list', p99: 1100 }),
    row({ fixture: 'injected-slow-disk', tool: 'tower_batch', view: null, variant: 'status', p99: 1400 }),
  ])
  fs.writeFileSync(reportPath, JSON.stringify(recorded))
  const result = await perfLatencyCheck(tower, tower.config)
  assert.equal(result.status, 'warn')
  assert.notEqual(result.status, 'fail')
  assert.match(result.detail, /sync p99 target 1000ms WARNS: 5 of 6 call-SLO row\(s\) above target/)
  assert.match(result.detail, /tower_inspect\[doctor\] on large \(default\) p99=2600ms \(target 1000ms, \+1600ms\)/)
  assert.match(result.detail, /tower_recover on many-worktree \(status\) p99=1500ms \(target 1000ms, \+500ms\)/)
  assert.match(result.detail, /tower_batch on injected-slow-disk \(status\) p99=1400ms/)
  // Bounded: only the three worst offenders are named; the rest are counted.
  assert.equal((result.detail.match(/\(target 1000ms, \+/g) ?? []).length, PERF_WORST_LIMIT)
  assert.match(result.detail, /\+2 more row\(s\) above target/)
  assert.doesNotMatch(result.detail, /p99=1200ms/)
  assert.ok(result.detail.length <= PERF_DETAIL_MAX_CHARS)
  assert.match(result.detail, /async acceptance target 200ms not applicable/)
  assert.ok(result.detail.includes(reportPath))
  assert.match(result.action, /advisory only/)
  assert.ok(result.action.length <= 400)
})

test('configured perf targets drive the row; it is never hard-coded', async (t) => {
  const { tower, reportPath } = tempState(t)
  fs.writeFileSync(reportPath, JSON.stringify(report([row({ p99: 1800 })])))
  const defaultResult = await perfLatencyCheck(tower, tower.config)
  assert.equal(defaultResult.status, 'warn')
  const raised = await perfLatencyCheck(tower, { perf: { syncP99TargetMs: 2000, asyncAcceptanceP99TargetMs: 250 } })
  assert.equal(raised.status, 'pass')
  assert.match(raised.detail, /sync p99 target 2000ms passes/)
  assert.match(raised.detail, /async acceptance target 250ms not applicable/)
  const lowered = await perfLatencyCheck(tower, { perf: { syncP99TargetMs: 1500, asyncAcceptanceP99TargetMs: 200 } })
  assert.equal(lowered.status, 'warn')
  assert.match(lowered.detail, /target 1500ms WARNS/)
  // A malformed config falls back to the schema defaults.
  const fallback = await perfLatencyCheck(tower, { perf: { syncP99TargetMs: 'fast' } })
  assert.equal(fallback.status, 'warn')
  assert.match(fallback.detail, /target 1000ms WARNS/)
})

test('output stays bounded for a huge record and long paths', async (t) => {
  const { tower, reportPath } = tempState(t)
  const rows = Array.from({ length: 500 }, (_, index) =>
    row({ fixture: `fixture-${'x'.repeat(40)}-${index}`, tool: `tool-${index}`, view: null, variant: 'v', p99: 1000 + index }),
  )
  fs.writeFileSync(reportPath, JSON.stringify(report(rows)))
  const result = await perfLatencyCheck(tower, tower.config)
  assert.equal(result.status, 'warn')
  assert.ok(result.detail.length <= PERF_DETAIL_MAX_CHARS, `detail ${result.detail.length} <= ${PERF_DETAIL_MAX_CHARS}`)
  assert.ok(result.detail.endsWith('…'), 'truncated detail ends with an ellipsis')
})

test('pure summary: synchronous offenders sorted worst-first and async acceptance honestly not applicable', () => {
  const summary = summarizeBenchReport(
    report([row({ fixture: 'a', p99: 500 }), row({ fixture: 'b', p99: 1300 }), row({ fixture: 'c', p99: 800 })]),
    { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 },
  )
  assert.equal(summary.rows, 3)
  assert.equal(summary.sync.status, 'warn')
  assert.equal(summary.sync.offenderCount, 1)
  assert.equal(summary.sync.offenders[0].fixture, 'b')
  assert.equal(summary.sync.offenders[0].p99Ms, 1300)
  assert.equal(summary.sync.worstMs, 1300)
  assert.equal(summary.sourceCommit, COMMIT)
  assert.equal(summary.recordedAt, TODAY)
  assert.deepEqual(summary.async, {
    targetMs: 200,
    status: 'not-applicable',
    reason: 'no asynchronous tool is measured by the benchmark at this commit',
  })
  const passing = summarizeBenchReport(report([row({ p99: 1000 })]), { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 })
  assert.equal(passing.sync.status, 'pass')
  assert.equal(passing.sync.offenderCount, 0)
  assert.throws(() => summarizeBenchReport(null, { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 }), /JSON object/)
  assert.throws(() => summarizeBenchReport(report([row({ p99: 1 })]), { syncP99TargetMs: 0, asyncAcceptanceP99TargetMs: 200 }), /syncP99TargetMs/)
})

test('advisory only: runDoctor includes exactly one perf-latency row and a breach never flips ok', async (t) => {
  const { tower, reportPath } = tempState(t)
  fs.writeFileSync(reportPath, JSON.stringify(report([row({ p99: 5000 })])))
  const reportResult = await runDoctor({
    tower,
    ctx: { get() { return undefined } },
    agent: null,
    surface: { tools: 23 },
  })
  const rows = reportResult.checks.filter((entry) => entry.id === PERF_CHECK_ID)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'warn')
  assert.notEqual(rows[0].status, 'fail')
  assert.match(rows[0].detail, /p99=5000ms/)
  assert.equal(reportResult.ok, !reportResult.checks.some((entry) => entry.status === 'fail'), 'ok is decided by fail rows only')
})

test('#348 R369 F292-1: a report without usable source tip/time provenance is summarized and rendered as a warn, never a pass', async (t) => {
  const { tower, reportPath } = tempState(t)
  const targets = { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 }
  const cases = [
    ['meta is missing', (doc) => delete doc.meta, /meta is missing/],
    ['meta is not an object', (doc) => { doc.meta = null }, /meta is missing/],
    ['generatedAt is missing', (doc) => delete doc.meta.generatedAt, /generatedAt/],
    ['generatedAt is blank', (doc) => { doc.meta.generatedAt = '   ' }, /generatedAt/],
    ['generatedAt is not a date', (doc) => { doc.meta.generatedAt = 'not-a-date' }, /generatedAt/],
    ['generatedAt has no time of day', (doc) => { doc.meta.generatedAt = '2026-12-17' }, /generatedAt/],
    ['generatedAt is a non-string', (doc) => { doc.meta.generatedAt = 42 }, /generatedAt/],
    ['source is missing', (doc) => delete doc.meta.source, /source\.commit/],
    ['commit is missing', (doc) => delete doc.meta.source.commit, /source\.commit/],
    ['commit is blank', (doc) => { doc.meta.source.commit = '  ' }, /source\.commit/],
    ['commit is not a full git sha', (doc) => { doc.meta.source.commit = 'abc1234' }, /source\.commit/],
    ['commit is a non-string', (doc) => { doc.meta.source.commit = 42 }, /source\.commit/],
  ]
  for (const [label, mutate, pattern] of cases) {
    const doc = report([row({ p99: 10 })])
    mutate(doc)
    const summary = summarizeBenchReport(doc, targets)
    assert.equal(summary.provenance.ok, false, `${label}: provenance must be unusable`)
    assert.match(summary.provenance.problems.join('; '), pattern, label)
    assert.equal(summary.sync.status, 'warn', `${label}: under-target rows cannot make an unprovenanced report pass`)
    fs.writeFileSync(reportPath, JSON.stringify(doc))
    const result = await perfLatencyCheck(tower, tower.config)
    assert.equal(result.status, 'warn', label)
    assert.match(result.detail, /lacks usable provenance/, label)
    assert.match(result.detail, /not a passing benchmark/, label)
    assert.match(result.detail, pattern, label)
    assert.doesNotMatch(result.detail, /passes across/, `${label}: must not say the measurements pass`)
    assert.ok(result.detail.includes(reportPath), `${label}: names the report path`)
    assert.ok(result.detail.length <= PERF_DETAIL_MAX_CHARS, `${label}: bounded detail`)
    assert.ok(result.action.length <= 400, `${label}: bounded action`)
    assert.match(result.action, /re-run the #347 harness/, label)
    assert.match(result.action, /advisory only/, label)
  }
})

test('#417: the advisory row surfaces runner-class provenance and treats a malformed runner object as unprovenanced', async (t) => {
  const { tower, reportPath } = tempState(t)
  const runner = {
    runnerClass: 'github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24',
    provider: 'github-actions',
    label: 'ubuntu-latest',
    os: 'linux',
    arch: 'x64',
    node: 'v24.9.0',
    image: { id: 'ubuntu-26', label: 'ubuntu-26.04', version: '20261214.36.1' },
  }
  const doc = report([row({ p99: 100 })])
  doc.meta.runner = runner
  doc.meta.runnerClass = runner.runnerClass
  const summary = summarizeBenchReport(doc, { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 })
  assert.equal(summary.runnerClass, runner.runnerClass)
  assert.deepEqual(summary.runner, runner)
  assert.equal(summary.provenance.runnerClass, runner.runnerClass)
  assert.deepEqual(summary.provenance.runner, runner)
  fs.writeFileSync(reportPath, JSON.stringify(doc))
  const pass = await perfLatencyCheck(tower, tower.config)
  assert.equal(pass.status, 'pass')
  assert.match(pass.detail, /runner class github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24 \(label ubuntu-latest, os linux, image ubuntu-26\)/)
  assert.ok(pass.detail.length <= PERF_DETAIL_MAX_CHARS)

  const malformed = report([row({ p99: 10 })])
  malformed.meta.runner = { runnerClass: '' }
  const badSummary = summarizeBenchReport(malformed, { syncP99TargetMs: 1000, asyncAcceptanceP99TargetMs: 200 })
  assert.equal(badSummary.provenance.ok, false)
  assert.match(badSummary.provenance.problems.join('; '), /meta\.runner\.runnerClass/)
  assert.equal(badSummary.sync.status, 'warn')
  fs.writeFileSync(reportPath, JSON.stringify(malformed))
  const warned = await perfLatencyCheck(tower, tower.config)
  assert.equal(warned.status, 'warn')
  assert.match(warned.detail, /lacks usable provenance/)
  assert.match(warned.detail, /meta\.runner\.runnerClass/)
})
