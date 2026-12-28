import './helpers/ptc-stub.mjs'
// #347: deterministic tests for the developer-only tool-latency benchmark
// harness. These tests never assert a wall-clock duration and never require a
// particular machine speed: statistics, report rendering, baseline format,
// coverage and the slow-disk self-check are driven by known samples and a fake
// clock. One integration case builds the tiny fixture with real local git and
// pins its deterministic seed commit.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'
import { QUANTILE_METHOD, median, percentile, summarizeSamples } from '../scripts/bench/stats.mjs'
import {
  BASELINE_SCHEMA,
  BASELINE_VERSION,
  ENVELOPE_SAMPLE_FIELD,
  HARNESS_VERSION,
  REPORT_SCHEMA,
  REPORT_VERSION,
  buildReport,
  buildRow,
  classifyResultFlags,
  coverageProblems,
  coverageSummary,
  parseBaseline,
  renderMarkdown,
  serializeBaseline,
  serializeReport,
  toBaseline,
} from '../scripts/bench/report.mjs'
import {
  BASE_SHAPES,
  FIXTURE_DEFINITIONS,
  FIXTURE_IDS,
  FIXTURE_VERSION,
  SLOW_DISK_DELAY_MS,
  SLOW_DISK_SEAM,
  buildFixture,
  createSlowDiskStore,
  distributeCounts,
  evaluateSlowDiskInjection,
  fixtureDefinition,
  removeFixture,
  shapeForFixture,
} from '../scripts/bench/fixtures.mjs'
import { BENCH_CASES, BLOCKING_CASES, NA_INSPECT_VIEWS, NA_TOOLS, runBenchmark } from '../scripts/bench/runner.mjs'
import { benchDeps, createBenchHarness, resetBenchTiming } from '../scripts/bench/harness.mjs'
import { observationSummary } from '../host/tool-observers.js'
import { INSPECT_VIEW_RUNNERS } from '../tools/inspect.js'
import { INSPECT_VIEWS, INTERNAL_ONLY_INSPECT_VIEWS } from '../domain/vocabulary.js'
import { UsageError } from '../scripts/lib/cli.mjs'
import { USAGE, parseCli } from '../scripts/bench-tools.mjs'
import { validateJsonSchema } from './schema-validator.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Load the real shipped build surface (22 tools including the Host-entry
// tower_mode after ADR 0025 removed tower_wait) against a throwaway DSH_HOME so the test never touches the real store.
const DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bench-tools-home-'))
process.env.DSH_HOME = DSH_HOME
const { loadShippedToolSurface } = await import('../scripts/lib/tool-surface.mjs')
const shipped = loadShippedToolSurface()
const REGISTERED_TOOLS = [...shipped.names].sort()
shipped.dispose()
after(() => {
  resetBenchTiming()
  removeTemp(DSH_HOME)
})

function cleanFlags() {
  return { truncated: false, degraded: false, budgetExceeded: false }
}

test('stats: nearest-rank p50/p95/p99 from known measured samples', () => {
  assert.equal(QUANTILE_METHOD, 'nearest-rank')
  assert.equal(percentile([5, 1, 4, 2, 3], 50), 3)
  assert.equal(percentile([5, 1, 4, 2, 3], 95), 5)
  assert.equal(percentile([5, 1, 4, 2, 3], 99), 5)
  // Even count: nearest-rank picks the 2nd of 4 for p50 (the lower median).
  assert.deepEqual(summarizeSamples([10, 20, 30, 40]), { calls: 4, min: 10, p50: 20, p95: 40, p99: 40, max: 40 })
  const hundred = Array.from({ length: 100 }, (_, index) => index + 1)
  assert.deepEqual(summarizeSamples(hundred), { calls: 100, min: 1, p50: 50, p95: 95, p99: 99, max: 100 })
  assert.deepEqual(summarizeSamples([7]), { calls: 1, min: 7, p50: 7, p95: 7, p99: 7, max: 7 })
  // Zero millisecond envelopes are real measured samples and stay in the math.
  assert.deepEqual(summarizeSamples([0, 0, 1]), { calls: 3, min: 0, p50: 0, p95: 1, p99: 1, max: 1 })
  assert.equal(median([9, 1, 5, 3]), 3)
  // summarizeSamples sorts a copy and leaves the measured order intact.
  const samples = [5, 1, 4, 2, 3]
  summarizeSamples(samples)
  assert.deepEqual(samples, [5, 1, 4, 2, 3])
})

test('stats: invalid sample lists and quantiles fail loudly', () => {
  assert.throws(() => summarizeSamples([]), /non-empty array/)
  assert.throws(() => summarizeSamples([1, -1]), /finite non-negative/)
  assert.throws(() => summarizeSamples([1, Number.NaN]), /finite non-negative/)
  assert.throws(() => summarizeSamples([1, Number.POSITIVE_INFINITY]), /finite non-negative/)
  assert.throws(() => percentile([1, 2], 0), /RangeError|in \(0, 100\]/)
  assert.throws(() => percentile([1, 2], 100.1), /in \(0, 100\]/)
  assert.throws(() => percentile([1, 2], Number.NaN), /in \(0, 100\]/)
})

test('result flags classify truncated, degraded and budget-exceeded results', () => {
  assert.deepEqual(classifyResultFlags({}), { truncated: false, degraded: false, budgetExceeded: false })
  assert.deepEqual(classifyResultFlags({ truncated: true, patch: 'x' }), {
    truncated: true,
    degraded: false,
    budgetExceeded: false,
  })
  assert.equal(classifyResultFlags({ testsTruncated: true }).truncated, true)
  assert.equal(classifyResultFlags({ patchTruncated: true }).truncated, true)
  assert.equal(classifyResultFlags({ stateError: '[tower:state-corrupt] bad state' }).degraded, true)
  assert.equal(classifyResultFlags({ degraded: true }).degraded, true)
  assert.equal(classifyResultFlags({ observation: { partial: true } }).degraded, true)
  assert.equal(classifyResultFlags({ status: 'partial', partial: true }).budgetExceeded, true)
  assert.equal(classifyResultFlags({ budgetExceeded: true }).budgetExceeded, true)
  assert.equal(classifyResultFlags({ observation: { partial: false } }).degraded, false)
  assert.equal(classifyResultFlags(null).truncated, false)
})

test('result flags: the real partial catalog observation envelope marks status/roster degraded', () => {
  // Calibration against the real producer: observationSummary returns
  // { unfinished: [{ parent, reason, elapsedMs }], elapsedMs, deadlineMs } (no
  // `partial` flag). status.js and roster.js attach that object as `observation`
  // only when it is non-null; the pre-fix classifier checked the absent flag and
  // reported degraded:false for these real partial observations.
  const unfinished = [
    { parent: 'bench-parent-alpha', reason: 'deadline', elapsedMs: 250 },
    { parent: 'bench-parent-beta', reason: 'timeout', elapsedMs: 251 },
  ]
  const partial = observationSummary({ unfinished, elapsedMs: 250, budgetMs: 500 })
  assert.deepEqual(partial, { unfinished, elapsedMs: 250, deadlineMs: 500 })
  assert.equal(Object.hasOwn(partial, 'partial'), false, 'the real envelope carries no synthetic partial flag')
  assert.equal(Object.hasOwn(partial, 'unfinished'), true)

  const statusResult = { view: 'status', missions: [], counts: {}, observation: partial }
  const rosterResult = { view: 'roster', agents: [], parents: {}, observation: partial }
  for (const result of [statusResult, rosterResult]) {
    assert.deepEqual(classifyResultFlags(result), { truncated: false, degraded: true, budgetExceeded: false })
  }
  // buildRow aggregates the calibrated flag into the report row.
  const row = buildRow({
    fixture: 'small',
    tool: 'tower_inspect',
    view: 'status',
    variant: 'dashboard',
    samplesMs: [1, 2, 3],
    flags: [classifyResultFlags(statusResult), classifyResultFlags({ view: 'status' }), classifyResultFlags(statusResult)],
  })
  assert.equal(row.flags.degraded, true)
  assert.equal(row.flagCounts.degraded, 2)

  // Empty or absent unfinished lists are not degraded. The real producer
  // collapses them to null, so the envelope is omitted from the result.
  assert.equal(observationSummary({ unfinished: [], elapsedMs: 250, budgetMs: 500 }), null)
  assert.equal(observationSummary({ elapsedMs: 250, budgetMs: 500 }), null)
  assert.equal(classifyResultFlags({ view: 'status', missions: [] }).degraded, false)
  assert.equal(classifyResultFlags({ view: 'roster', agents: [], observation: null }).degraded, false)
  assert.equal(classifyResultFlags({ observation: { unfinished: [], elapsedMs: 250, deadlineMs: 500 } }).degraded, false)
  assert.equal(classifyResultFlags({ observation: { elapsedMs: 250, deadlineMs: 500 } }).degraded, false)
  assert.equal(classifyResultFlags({ observation: { unfinished: null, elapsedMs: 250, deadlineMs: 500 } }).degraded, false)
  assert.equal(classifyResultFlags({ observation: { unfinished: 'deadline' } }).degraded, false)
  assert.equal(classifyResultFlags({ observation: { partial: false } }).degraded, false)

  // Existing degradation signals keep working, alone and alongside the real envelope.
  assert.equal(classifyResultFlags({ stateError: '[tower:state-corrupt] bad state' }).degraded, true)
  assert.equal(classifyResultFlags({ degraded: true }).degraded, true)
  assert.equal(classifyResultFlags({ degraded: true, observation: partial }).degraded, true)
  assert.equal(classifyResultFlags({ stateError: 'corrupt', observation: { unfinished: [] } }).degraded, true)
  // The partial observation is degradation, not a preflight budget verdict.
  assert.equal(classifyResultFlags(rosterResult).budgetExceeded, false)
})

test('buildRow keeps measured samples and aggregates any-result flags with counts', () => {
  const row = buildRow({
    fixture: 'small',
    tool: 'tower_inspect',
    view: 'diff',
    variant: 'patch',
    samplesMs: [9, 4, 12, 7],
    flags: [
      { truncated: false, degraded: false, budgetExceeded: false },
      { truncated: true, degraded: false, budgetExceeded: false },
      { truncated: false, degraded: true, budgetExceeded: false },
      { truncated: false, degraded: false, budgetExceeded: true },
    ],
  })
  assert.equal(row.fixture, 'small')
  assert.equal(row.view, 'diff')
  assert.equal(row.calls, 4)
  assert.deepEqual(row.samplesMs, [9, 4, 12, 7], 'raw measured samples are preserved in measured order')
  assert.deepEqual(row.stats, { p50: 7, p95: 12, p99: 12, min: 4, max: 12 })
  assert.deepEqual(row.flags, { truncated: true, degraded: true, budgetExceeded: true })
  assert.deepEqual(row.flagCounts, { truncated: 1, degraded: 1, budgetExceeded: 1 })
  assert.throws(
    () => buildRow({ fixture: 'small', tool: 'tower_finding', variant: 'list', samplesMs: [1, 2], flags: [cleanFlags()] }),
    /one result flag record/,
  )
})

test('fixtures: six exact deterministic shapes with consistent arithmetic', () => {
  assert.deepEqual(FIXTURE_IDS, ['small', 'medium', 'large', 'many-worktree', 'large-diff', 'injected-slow-disk'])
  assert.equal(FIXTURE_DEFINITIONS.length, 6)
  const shapes = Object.fromEntries(FIXTURE_IDS.map((id) => [id, shapeForFixture(fixtureDefinition(id))]))
  for (const id of FIXTURE_IDS) {
    const shape = shapes[id]
    assert.equal(
      shape.activeWorktrees + shape.mergedMissions + shape.completedMissions + shape.plannedMissions,
      shape.missions,
      `${id}: status counts add up to missions`,
    )
    assert.equal(shape.totalTasks, shape.missions * shape.tasksPerMission)
    assert.equal(shape.diff.addedBytes, shape.diff.files * shape.diff.bytesPerFile)
    assert.ok(shape.reviewRounds >= shape.mergedMissions, `${id}: merged reviews fit in review rounds`)
    assert.ok(shape.reviewFindings >= shape.reviewRounds - shape.mergedMissions, `${id}: finding rounds get at least one finding`)
  }
  for (const id of ['small', 'medium', 'large', 'many-worktree', 'large-diff']) {
    assert.equal(shapes[id].injection, undefined, `${id}: only the injected fixture carries an injection`)
  }
  assert.deepEqual(BASE_SHAPES.small, {
    missions: 4,
    tasksPerMission: 2,
    activeWorktrees: 1,
    mergedMissions: 1,
    completedMissions: 1,
    plannedMissions: 1,
    rosterEntries: 2,
    reviewRounds: 3,
    reviewFindings: 2,
    activityLines: 10,
    diff: { files: 1, bytesPerFile: 96 },
  })
  assert.equal(shapes.small.totalTasks, 8)
  assert.equal(shapes.medium.diff.addedBytes, 10 * 1024)
  assert.equal(shapes.large.totalTasks, 480)
  assert.equal(shapes['many-worktree'].activeWorktrees, 20)
  assert.ok(shapes['large-diff'].diff.addedBytes > 64 * 1024, 'large-diff added bytes exceed the 64 KiB patch cap')
  for (const id of ['small', 'medium', 'large', 'many-worktree']) {
    assert.ok(shapes[id].diff.addedBytes < 64 * 1024, `${id}: diff stays under the patch cap`)
  }
  const slow = shapes['injected-slow-disk']
  const medium = shapes.medium
  assert.deepEqual({ ...slow, injection: undefined }, { ...medium, injection: undefined })
  assert.equal(slow.injection.delayMs, SLOW_DISK_DELAY_MS)
  assert.equal(slow.injection.delayMs, 10)
  assert.equal(slow.injection.seam, SLOW_DISK_SEAM)
  assert.match(slow.injection.seam, /StorePort/)
  assert.ok(slow.injection.wrappedMethods.includes('readJson'))
  assert.ok(!slow.injection.wrappedMethods.includes('pathsFor'), 'synchronous pure helpers stay unwrapped')
  assert.equal(shapeForFixture(fixtureDefinition('injected-slow-disk'), { slowDiskDelayMs: 25 }).injection.delayMs, 25)
})

test('fixtures: finding distribution is exact and balanced', () => {
  for (const [total, buckets] of [[2, 2], [12, 5], [72, 22], [1, 3], [0, 4]]) {
    const counts = distributeCounts(total, buckets)
    assert.equal(counts.length, buckets)
    assert.equal(counts.reduce((sum, value) => sum + value, 0), total)
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1)
  }
  assert.throws(() => distributeCounts(1, 0), /positive integer/)
  assert.throws(() => distributeCounts(-1, 2), /non-negative/)
})

test('slow-disk self-check passes for effective measured shim evidence', () => {
  const result = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [
      { durationMs: 150, hits: 5, delayedMs: 52 },
      { durationMs: 165, hits: 5, delayedMs: 58 },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.reason, null)
  assert.equal(result.delayMs, 10)
  assert.equal(result.hits, 10)
  assert.equal(result.minHitsPerProbe, 5)
  assert.equal(result.measuredDelayMs, 110)
  assert.equal(result.nominalDelayMs, 100)
  assert.equal(result.requiredMeasuredDelayMs, 25)
  assert.deepEqual(result.injectedSamples, [
    { durationMs: 150, hits: 5, delayedMs: 52 },
    { durationMs: 165, hits: 5, delayedMs: 58 },
  ])
})

test('slow-disk self-check fails for a no-op or ineffective injection', () => {
  const noOpDelay = evaluateSlowDiskInjection({
    delayMs: 0,
    injected: [{ durationMs: 100, hits: 5, delayedMs: 50 }],
  })
  assert.equal(noOpDelay.ok, false)
  assert.match(noOpDelay.reason, /no-op injection/)

  const neverEngaged = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [{ durationMs: 50, hits: 0, delayedMs: 0 }],
  })
  assert.equal(neverEngaged.ok, false)
  assert.match(neverEngaged.reason, /never engaged/)

  // A shim that only increments a hit counter and returns without waiting.
  const counterOnly = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [{ durationMs: 7, hits: 5, delayedMs: 0 }],
  })
  assert.equal(counterOnly.ok, false)
  assert.match(counterOnly.reason, /injection ineffective: probe 1 measured only 0ms of real in-shim delay/)

  // A shim whose awaited sleep is far shorter than the configured delay.
  const tooShort = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [{ durationMs: 20, hits: 5, delayedMs: 10 }],
  })
  assert.equal(tooShort.ok, false)
  assert.match(tooShort.reason, /below the required 25ms/)

  // Claimed shim wait that the returned measured envelope does not contain.
  const envelopeMiss = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [{ durationMs: 20, hits: 5, delayedMs: 100 }],
  })
  assert.equal(envelopeMiss.ok, false)
  assert.match(envelopeMiss.reason, /does not contain/)

  assert.equal(evaluateSlowDiskInjection({ delayMs: 10, injected: [] }).ok, false)
  assert.equal(evaluateSlowDiskInjection({ delayMs: 10, injected: [{ durationMs: 20, hits: 5, delayedMs: -1 }] }).ok, false)
})

test('slow-disk shim wraps the StorePort seam, measures its wait on a fake clock, and no-ops fail', async () => {
  const base = Object.freeze({
    pathsFor: () => '/repo/.git',
    stateLockToken: () => null,
    volumeOf: (file) => `vol:${file}`,
    readJson: async (file) => ({ file }),
    stat: async (file) => ({ size: file.length }),
    readText: async () => 'text',
  })
  let clock = 0
  const sleeps = []
  const slow = createSlowDiskStore(base, {
    delayMs: 10,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms)
      clock += ms
    },
  })
  // Pure/synchronous helpers stay synchronous and unwrapped.
  assert.equal(slow.store.pathsFor(), '/repo/.git')
  assert.equal(slow.store.stateLockToken(), null)
  assert.equal(slow.store.volumeOf('x'), 'vol:x')
  assert.deepEqual(await slow.store.readJson('state.json'), { file: 'state.json' })
  assert.deepEqual(await slow.store.stat('abcd'), { size: 4 })
  assert.equal(await slow.store.readText(), 'text')
  assert.deepEqual(sleeps, [10, 10, 10])
  assert.equal(slow.counter.hits, 3)
  assert.equal(slow.counter.delayedMs, 30)
  assert.equal(slow.counter.callsByMethod.readJson, 1)
  assert.equal(slow.counter.callsByMethod.stat, 1)
  assert.equal(slow.counter.callsByMethod.readText, 1)
  const effective = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [{ durationMs: 60, hits: 3, delayedMs: 30 }],
  })
  assert.equal(effective.ok, true)

  // Zero-delay shim: counts hits but never waits, exactly a no-op injection.
  const zero = createSlowDiskStore(base, {
    delayMs: 0,
    sleep: async () => {
      throw new Error('zero delay must not sleep')
    },
  })
  await zero.store.readJson('state.json')
  await zero.store.stat('abcd')
  assert.equal(zero.counter.hits, 2)
  assert.equal(zero.counter.delayedMs, 0)
  const zeroCheck = evaluateSlowDiskInjection({
    delayMs: 0,
    injected: [{ durationMs: 5, hits: 2, delayedMs: 0 }],
  })
  assert.equal(zeroCheck.ok, false)
  assert.match(zeroCheck.reason, /no-op injection/)

  // Configured delay but an awaited sleep that returns immediately with no time passing.
  const ineffective = createSlowDiskStore(base, { delayMs: 10, now: () => 0, sleep: async () => {} })
  await ineffective.store.readJson('state.json')
  assert.equal(ineffective.counter.hits, 1)
  assert.equal(ineffective.counter.delayedMs, 0)
  const ineffectiveCheck = evaluateSlowDiskInjection({
    delayMs: 10,
    injected: [{ durationMs: 5, hits: 1, delayedMs: ineffective.counter.delayedMs }],
  })
  assert.equal(ineffectiveCheck.ok, false)
  assert.match(ineffectiveCheck.reason, /injection ineffective/)

  assert.throws(() => createSlowDiskStore(base, { delayMs: -1 }), /finite non-negative/)
  assert.throws(() => createSlowDiskStore(null), /requires a store port/)
})

test('coverage: every live facade tool and every tower_script read concern is accounted for', () => {
  assert.equal(REGISTERED_TOOLS.length, 3)
  const harness = createBenchHarness(benchDeps(), { timing: false })
  let live
  try {
    live = [...new Set([...harness.registeredTools, 'tower_mode'])].sort()
  } finally {
    harness.dispose()
  }
  assert.deepEqual(live, REGISTERED_TOOLS, 'the shipped surface oracle and the harness registration agree')

  const rows = BENCH_CASES.map((benchCase) => ({ fixture: 'small', tool: benchCase.tool, method: benchCase.method, view: benchCase.view, variant: benchCase.variant }))
  const blockingRows = BLOCKING_CASES.map((benchCase) => ({ fixture: 'small', tool: benchCase.tool, method: benchCase.method, view: benchCase.view, variant: benchCase.variant }))
  const input = {
    registeredTools: REGISTERED_TOOLS,
    rows,
    blockingRows,
    naTools: NA_TOOLS,
    registeredViews: INSPECT_VIEWS,
    viewNa: NA_INSPECT_VIEWS,
    internalOnlyViews: INTERNAL_ONLY_INSPECT_VIEWS,
    routedViews: Object.keys(INSPECT_VIEW_RUNNERS),
  }
  assert.deepEqual(coverageProblems(input), [])
  const coverage = coverageSummary(input)
  assert.deepEqual(coverage.problems, [])
  assert.deepEqual(coverage.registeredTools, REGISTERED_TOOLS)
  // M323: all measured rows invoke the real tower_script facade; actions and reads are facade methods.
  assert.deepEqual(coverage.measuredTools, ['tower_script'])
  assert.ok(BENCH_CASES.some((benchCase) => benchCase.method === 'mission.update'), 'mutation row measures tower.mission.update')
  assert.ok(BENCH_CASES.some((benchCase) => benchCase.method === 'agent.send'), 'queued send row measures tower.agent.send')
  assert.ok(BENCH_CASES.some((benchCase) => benchCase.method === 'inbox.list'), 'inbox read row measures tower.inbox.list')
  assert.deepEqual(coverage.blockingTools, [], 'ADR 0025 removed the only blocking wait tool; no blocking rows remain')
  assert.equal(REGISTERED_TOOLS.includes('tower_wait'), false, 'the removed wait tool is not a registered tool')
  assert.ok(BENCH_CASES.some((benchCase) => benchCase.method === 'inbox.list'), 'the pure inbox read is measured through the facade in the ordinary call SLO')
  assert.deepEqual(coverage.inspectViews.registered, [...INSPECT_VIEWS].sort())
  assert.deepEqual(coverage.inspectViews.measured, [...INSPECT_VIEWS].sort())
  assert.equal(coverage.inspectViews.registered.length, 7)
  assert.deepEqual(coverage.inspectViews.internalOnly, [], 'every declared view is public today; no internal-only exemption is used')
  assert.deepEqual(coverage.inspectViews.na.map((entry) => entry.view), ['plan'])
  assert.equal(INSPECT_VIEWS.some((view) => NA_INSPECT_VIEWS.some((entry) => entry.view === view)), false, 'N/A rows explain only undeclared legacy names, never a declared view')
  assert.deepEqual(Object.keys(INSPECT_VIEW_RUNNERS).sort(), [...INSPECT_VIEWS].sort(), 'the internal inspect handler routes exactly the declared catalog')
  // #406 adds the seventh registered read concern, cleanup, through the real
  // repo.cleanup facade method; it is measured like every other registered view.
  assert.ok(INSPECT_VIEWS.includes('cleanup'))
  assert.deepEqual([...INSPECT_VIEWS].sort(), ['cleanup', 'diff', 'doctor', 'findings', 'preflight', 'roster', 'status'])
  assert.ok(
    BENCH_CASES.some((benchCase) => benchCase.method === 'repo.cleanup' && benchCase.view === 'cleanup' && benchCase.variant === 'default'),
    'repo.cleanup is a measured facade call-SLO row under the cleanup read concern',
  )
  assert.equal(BENCH_CASES.length, 14, '14 measured tower_script rows per fixture: 13 prior rows plus repo.cleanup')
  assert.equal(coverage.na.length, 2)
  assert.ok(coverage.na.every((entry) => entry.reason.trim().length > 0))
  assert.ok(BENCH_CASES.every((benchCase) => benchCase.tool !== 'tower_wait'))
  assert.deepEqual(BLOCKING_CASES, [], 'no intentionally blocking tool exists after ADR 0025')

  // Mutation 1: drop the tower_script rows — the missing facade tool is named.
  const missingTool = coverageProblems({ ...input, rows: rows.filter((row) => row.tool !== 'tower_script') })
  assert.ok(missingTool.includes('registered tool tower_script has no measured row and no N/A entry with a reason'))
  // Mutation 2: a measured row for an unregistered tool.
  const unknownTool = coverageProblems({ ...input, rows: [...rows, { fixture: 'small', tool: 'tower_ghost', view: null, variant: 'x' }] })
  assert.ok(unknownTool.includes('measured tool tower_ghost is not registered'))
  // Mutation 3: N/A entry without a reason.
  const reasonless = coverageProblems({ ...input, naTools: [...NA_TOOLS, { tool: 'tower_script', reason: ' ' }], rows: rows.filter((row) => row.tool !== 'tower_script') })
  assert.ok(reasonless.some((problem) => /needs a tool name and a non-empty reason/.test(problem)))
  // Mutation 4: drop the diff concern row — the production contract names the
  // view and the missing public route row.
  const missingView = coverageProblems({ ...input, rows: rows.filter((row) => row.view !== 'diff') })
  assert.ok(missingView.includes('production tower_script read concern diff has no measured benchmark route row (expected via mission.diff)'))
  // Mutation 5: call a declared view N/A instead of measuring it. A reason can
  // never exempt a declared view; only the validated internal-only declaration can.
  const naRegisteredView = coverageProblems({
    ...input,
    rows: rows.filter((row) => row.view !== 'diff'),
    viewNa: [...NA_INSPECT_VIEWS, { view: 'diff', reason: 'skipped' }],
  })
  assert.ok(naRegisteredView.includes('declared tower_script read concern diff is listed N/A; only an explicit validated internal-only declaration may exempt a declared view'))
  assert.ok(naRegisteredView.includes('production tower_script read concern diff has no measured benchmark route row (expected via mission.diff)'))
  // Mutation 6: one tool mistakenly listed in the call SLO as well as blocking.
  const waitInSlo = coverageProblems({
    ...input,
    rows: [...rows, { fixture: 'small', tool: 'tower_script', view: null, variant: 'completed-mission' }],
    blockingRows: [{ fixture: 'small', tool: 'tower_script', view: null, variant: 'blocking' }],
  })
  assert.ok(waitInSlo.includes('tool tower_script is both measured in the call SLO and reported as blocking-separate'))
  // #420 mutation 7: omit the declared cleanup view's only row — coverage fails
  // naming the production route rather than silently shrinking the catalog.
  const missingCleanupRow = coverageProblems({ ...input, rows: rows.filter((row) => row.view !== 'cleanup') })
  assert.ok(missingCleanupRow.includes('production tower_script read concern cleanup has no measured benchmark route row (expected via repo.cleanup)'))
  // Mutation 8: declare a new view with neither a production route nor an
  // internal-only rationale — coverage cannot pass by ignoring it.
  const omittedDeclaredView = coverageProblems({ ...input, registeredViews: [...INSPECT_VIEWS, 'ghost'] })
  assert.ok(omittedDeclaredView.includes('declared inspect view ghost is not reachable from any model-facing tower_script method and is not declared internal-only with a rationale'))
  assert.equal(omittedDeclaredView.length, 1, 'only the omitted declared view is named')
  // Mutation 9: the facade ACL still translates cleanup but the real inspect
  // handler no longer routes it — coverage fails instead of accepting the row.
  const unroutedCleanup = coverageProblems({
    ...input,
    routedViews: Object.keys(INSPECT_VIEW_RUNNERS).filter((view) => view !== 'cleanup'),
  })
  assert.ok(unroutedCleanup.includes('declared inspect view cleanup is mapped by tower_script method(s) repo.cleanup but the inspect handler does not route it; add an inspect handler or declare it internal-only with a rationale'))
  // Mutation 10: a row labeled with a declared view must have invoked a real
  // production facade route for that view, and must name the method it invoked.
  const wrongCleanupMethod = coverageProblems({
    ...input,
    rows: rows.map((row) => row.view === 'cleanup' ? { ...row, method: 'repo.doctor' } : row),
  })
  assert.ok(wrongCleanupMethod.includes('measured tower_script read concern cleanup uses method repo.doctor, which is not a production tower_script route for that view (expected one of repo.cleanup)'))
  const methodlessCleanupRow = coverageProblems({
    ...input,
    rows: rows.map((row) => {
      if (row.view !== 'cleanup') return row
      const { method: _method, ...rest } = row
      return rest
    }),
  })
  assert.ok(methodlessCleanupRow.includes('measured tower_script read concern cleanup row default must record the facade method it invoked'))
  // The escape hatch is real but narrow: a valid internal-only declaration for
  // an otherwise unreachable declared view needs no row and passes; invalid or
  // reachable declarations fail closed.
  const internalProbe = {
    ...input,
    registeredViews: [...INSPECT_VIEWS, 'internal-probe'],
    internalOnlyViews: [{ view: 'internal-probe', reason: 'kept private for an internal diagnostics only projection' }],
  }
  assert.deepEqual(coverageProblems(internalProbe), [])
  const internalProbeCoverage = coverageSummary(internalProbe)
  assert.deepEqual(internalProbeCoverage.inspectViews.internalOnly, [{ view: 'internal-probe', reason: 'kept private for an internal diagnostics only projection' }])
  const reasonlessInternalOnly = coverageProblems({
    ...internalProbe,
    internalOnlyViews: [{ view: 'internal-probe', reason: '   ' }],
  })
  assert.ok(reasonlessInternalOnly.includes('internal-only inspect view internal-probe needs a non-empty rationale'))
  const unknownInternalOnly = coverageProblems({
    ...input,
    internalOnlyViews: [{ view: 'ghost', reason: 'not declared' }],
  })
  assert.ok(unknownInternalOnly.includes('internal-only inspect view ghost is not a declared inspect view'))
  const reachableListedInternal = coverageProblems({
    ...input,
    internalOnlyViews: [{ view: 'cleanup', reason: 'pretending cleanup is private' }],
  })
  assert.ok(reachableListedInternal.includes('inspect view cleanup is listed internal-only but is production-reachable via repo.cleanup; remove it from the internal-only declaration'))
})

test('harness: ctx.effect disposers are retained and run exactly once by idempotent dispose', () => {
  const harness = createBenchHarness(benchDeps(), { timing: false })
  try {
    // registerTowerTools installs the real watchdog interval through ctx.effect;
    // its clearInterval disposer must be retained, not discarded.
    assert.ok(harness.disposers.length >= 1, 'the real watchdog ctx.effect disposer is recorded')
    const recordedBefore = harness.disposers.length

    let cleared = 0
    const returned = harness.ctx.effect(() => () => {
      cleared += 1
    })
    assert.equal(typeof returned, 'function')
    assert.equal(harness.disposers.length, recordedBefore + 1)
    assert.equal(harness.disposers.at(-1), returned, 'the effect disposer itself is retained')
    assert.equal(cleared, 0, 'registering an effect does not run its disposer')

    // A non-function effect return is not recorded and hands back a safe no-op.
    const noop = harness.ctx.effect(() => 41)
    assert.equal(typeof noop, 'function')
    assert.equal(harness.disposers.length, recordedBefore + 1)
    assert.doesNotThrow(() => noop())
    assert.equal(cleared, 0)

    harness.dispose()
    assert.equal(cleared, 1, 'dispose invokes the recorded disposer exactly once')

    // Repeated dispose is safe/non-throwing and never reruns a disposer.
    assert.doesNotThrow(() => harness.dispose())
    assert.doesNotThrow(() => harness.dispose())
    assert.equal(cleared, 1)
  } finally {
    harness.dispose()
  }
})

test('harness: dispose cancels the real watchdog interval registered at registration', () => {
  const realClearInterval = globalThis.clearInterval
  const realSetInterval = globalThis.setInterval
  const created = []
  const cleared = []
  globalThis.setInterval = (...args) => {
    const handle = realSetInterval(...args)
    created.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle) => {
    cleared.push(handle)
    return realClearInterval(handle)
  }
  let harness
  try {
    harness = createBenchHarness(benchDeps(), { timing: false })
    assert.equal(created.length, 1, 'tower registration created exactly one watchdog interval')
    assert.equal(cleared.length, 0)
    harness.dispose()
    assert.deepEqual(cleared, created, 'dispose clears the real watchdog interval exactly once')
    harness.dispose()
    assert.equal(cleared.length, 1, 'repeated dispose does not clear it again')
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    if (harness) harness.dispose()
    for (const handle of created) realClearInterval(handle)
  }
})

test('runner: disposes each fixture harness after normal measurement and still cleans the fixture', async () => {
  const seen = []
  const disposedEffects = []
  const started = []
  const { failures } = await runBenchmark({
    fixtures: ['small'],
    repetitions: 1,
    warmup: 0,
    onHarnessCreated: (harness, { fixture }) => {
      started.push({ harness, fixture })
      // Simulate an additional interval-like effect owned by the fixture run:
      // only the runner calling harness.dispose() can invoke this disposer.
      harness.ctx.effect(() => () => {
        disposedEffects.push(fixture.id)
      })
      seen.push(harness)
    },
  })
  assert.deepEqual(failures, [])
  assert.equal(started.length, 1)
  assert.equal(seen.length, 1)
  assert.ok(seen[0].disposers.length >= 2, 'watchdog disposer plus the injected effect disposer are recorded')
  assert.deepEqual(disposedEffects, ['small'], 'runner disposed the harness after measuring the fixture')
  assert.equal(fs.existsSync(started[0].fixture.root), false, 'temporary fixture was removed')
  // Disposal is idempotent for the runner's normal return path too.
  assert.doesNotThrow(() => seen[0].dispose())
  assert.deepEqual(disposedEffects, ['small'])
})

test('runner: disposes the harness when a fixture throws after harness creation and still cleans the fixture', async () => {
  const seen = []
  const disposedEffects = []
  await assert.rejects(
    runBenchmark({
      fixtures: ['small'],
      repetitions: 1,
      warmup: 0,
      onHarnessCreated: (harness, { fixture }) => {
        seen.push({ harness, fixture })
        harness.ctx.effect(() => () => {
          disposedEffects.push(fixture.id)
        })
        throw new Error('injected failure after harness creation')
      },
    }),
    /injected failure after harness creation/,
  )
  assert.equal(seen.length, 1)
  assert.ok(seen[0].harness.disposers.length >= 2)
  assert.deepEqual(disposedEffects, ['small'], 'error path still disposed the harness')
  assert.equal(fs.existsSync(seen[0].fixture.root), false, 'error path still removed the temporary fixture')
  assert.doesNotThrow(() => seen[0].harness.dispose())
  assert.deepEqual(disposedEffects, ['small'])
  // Nothing keeps the timing switch or an uncancelled interval alive after the throw.
  resetBenchTiming()
})

function syntheticFixture(id) {
  const shape = shapeForFixture(fixtureDefinition(id))
  return {
    id,
    shape,
    actual: {
      stateBytes: 1000 + shape.missions,
      activityBytes: 500 + shape.activityLines,
      activityLinesTotal: shape.activityLines + 6,
      missions: shape.missions,
      tasks: shape.totalTasks,
      reviews: shape.reviewRounds,
      reviewFindings: shape.reviewFindings,
      rosterEntries: shape.rosterEntries,
      linkedWorktrees: shape.activeWorktrees,
      baseCommit: id === 'small' ? '1'.repeat(40) : '2'.repeat(40),
      diffBranchTip: id === 'small' ? '3'.repeat(40) : '4'.repeat(40),
      diffAddedBytes: shape.diff.addedBytes,
    },
  }
}

function syntheticReport() {
  const fixtures = ['small', 'injected-slow-disk'].map(syntheticFixture)
  const rows = []
  for (const [fixtureIndex, fixture] of fixtures.entries()) {
    for (const [caseIndex, benchCase] of BENCH_CASES.entries()) {
      const samples = [4 + fixtureIndex + caseIndex, 5 + fixtureIndex + caseIndex, 6 + fixtureIndex + caseIndex, 100 + caseIndex]
      const flags = samples.map(() => cleanFlags())
      if (benchCase.view === 'diff') flags[0] = { truncated: true, degraded: false, budgetExceeded: false }
      rows.push(
        buildRow({
          fixture: fixture.id,
          tool: benchCase.tool,
          method: benchCase.method,
          view: benchCase.view,
          variant: benchCase.variant,
          samplesMs: samples,
          flags,
        }),
      )
    }
  }
  const blocking = []
  const coverage = coverageSummary({
    registeredTools: REGISTERED_TOOLS,
    rows,
    blockingRows: blocking,
    naTools: NA_TOOLS,
    registeredViews: INSPECT_VIEWS,
    viewNa: NA_INSPECT_VIEWS,
    internalOnlyViews: INTERNAL_ONLY_INSPECT_VIEWS,
    routedViews: Object.keys(INSPECT_VIEW_RUNNERS),
  })
  assert.deepEqual(coverage.problems, [])
  const slowDisk = {
    fixture: 'injected-slow-disk',
    seam: SLOW_DISK_SEAM,
    ...evaluateSlowDiskInjection({
      delayMs: 10,
      injected: [
        { durationMs: 150, hits: 5, delayedMs: 60 },
        { durationMs: 160, hits: 5, delayedMs: 62 },
      ],
    }),
  }
  assert.equal(slowDisk.ok, true)
  const runner = {
    schemaVersion: 1,
    runnerClass: 'test-runner:local:test-image:test-os-test-arch:node24',
    provider: 'local',
    label: 'test-runner',
    os: 'test-os',
    platform: 'test-os',
    arch: 'test-arch',
    node: 'v-test-node',
    nodeMajor: '24',
    image: { id: 'test-image', label: 'test-image', version: '1', source: 'test' },
    cpu: { model: 'Test CPU', count: 4, totalMemoryBytes: 8589934592 },
    load: null,
    ci: null,
  }
  return buildReport({
    meta: {
      fixtureVersion: FIXTURE_VERSION,
      generatedAt: '2026-01-02T03:04:05.678Z',
      harness: 'scripts/bench-tools.mjs',
      source: { commit: 'c'.repeat(40), dirty: false },
      environment: { node: 'v-test-node', platform: 'test-os', arch: 'test-arch' },
      runner,
      runnerClass: runner.runnerClass,
      calibration: {
        workload: 'node-timer-median',
        delayMs: 10,
        nominalMs: 10,
        samplesMs: [10, 11],
        medianMs: 10.5,
        maxMs: 11,
      },
      parameters: {
        fixtures: ['small', 'injected-slow-disk'],
        repetitions: 4,
        warmup: 1,
        slowDiskDelayMs: 10,
        quantileMethod: QUANTILE_METHOD,
        timingEnvelope: 'diagnostics.timing',
        sample: ENVELOPE_SAMPLE_FIELD,
      },
    },
    fixtures,
    rows,
    blocking,
    slowDisk,
    coverage,
  })
}

test('report: JSON structure, Markdown rendering and flags stay consistent', () => {
  const report = syntheticReport()
  assert.equal(report.schema, REPORT_SCHEMA)
  assert.equal(report.version, REPORT_VERSION)
  assert.equal(report.meta.harnessVersion, HARNESS_VERSION)
  assert.equal(report.rows.length, 2 * BENCH_CASES.length)
  assert.equal(report.blocking.length, 0)
  assert.deepEqual(JSON.parse(serializeReport(report)), report)
  assert.equal(report.slowDisk.ok, true)

  const markdown = renderMarkdown(report)
  assert.match(markdown, /^# Tower tool-latency benchmark \(#347\)/)
  assert.match(markdown, /## Metadata \(not baseline data\)/)
  assert.ok(markdown.includes('2026-01-02T03:04:05.678Z'))
  assert.ok(markdown.includes('nearest-rank'))
  assert.ok(markdown.includes(REPORT_SCHEMA))
  assert.ok(markdown.includes(ENVELOPE_SAMPLE_FIELD))
  // Fixture shapes and recorded built sizes are rendered from the report.
  for (const fixture of report.fixtures) {
    const shape = fixture.shape
    const actual = fixture.actual
    assert.ok(markdown.includes(`| ${fixture.id} | ${shape.missions} | ${shape.tasksPerMission} | ${shape.totalTasks} |`))
    assert.ok(markdown.includes(`| ${fixture.id} | ${actual.stateBytes} | ${actual.activityBytes} | ${actual.activityLinesTotal} |`))
    assert.ok(markdown.includes(actual.baseCommit))
    assert.ok(markdown.includes(actual.diffBranchTip))
  }
  // Every measured row appears in the call SLO table with the same JSON numbers.
  for (const row of report.rows) {
    const flag = (name) => (row.flags[name] ? `yes (${row.flagCounts[name]}/${row.calls})` : 'no')
    const line = `| ${[
      row.fixture,
      row.tool,
      row.view ?? '—',
      row.variant,
      row.calls,
      row.stats.p50,
      row.stats.p95,
      row.stats.p99,
      row.stats.min,
      row.stats.max,
      flag('truncated'),
      flag('degraded'),
      flag('budgetExceeded'),
    ].join(' | ')} |`
    assert.ok(markdown.includes(line), `Markdown is missing measured row: ${line}`)
  }
  const diffRow = report.rows.find((row) => row.fixture === 'small' && row.view === 'diff')
  assert.equal(diffRow.flags.truncated, true)
  assert.equal(diffRow.flagCounts.truncated, 1)
  assert.ok(markdown.includes('| small | tower_script | diff | patch | 4 |'), 'diff concern row exists in Markdown under the real facade tool')
  assert.ok(markdown.includes('yes (1/4)'), 'truncated flag renders with its count')
  assert.equal(classifyResultFlags({ partial: true, status: 'partial' }).budgetExceeded, true)

  // ADR 0025 removed the only blocking wait tool: the separate section exists, names no tool and stays outside the call SLO.
  const blockingAt = markdown.indexOf('## Blocking tools (excluded from the call SLO)')
  assert.ok(blockingAt > 0)
  const beforeBlocking = markdown.slice(0, blockingAt)
  const afterBlocking = markdown.slice(blockingAt)
  assert.ok(!beforeBlocking.includes('| tower_wait |'), 'the removed wait tool is never in the call SLO table')
  assert.ok(markdown.includes('_No blocking tools._'))
  assert.equal(report.blocking.length, 0)
  assert.equal(JSON.stringify(report).includes('tower_wait'), false)
  // Slow-disk self-check and coverage are rendered from the same JSON.
  assert.ok(markdown.includes('| Result | PASS |'))
  assert.ok(markdown.includes('| Measured in-shim delay ms (all probes) | 122 |'))
  assert.ok(markdown.includes('| Nominal delay ms (configured × hits) | 100 |'))
  assert.ok(markdown.includes('### Tools not measured (N/A)'))
  assert.ok(markdown.includes('### tower_script read concerns'))
  for (const entry of report.coverage.na) assert.ok(markdown.includes(`| ${entry.tool} | ${entry.reason} |`))
  for (const entry of report.coverage.inspectViews.na) assert.ok(markdown.includes(`| ${entry.view} | ${entry.reason} |`))
  for (const view of INSPECT_VIEWS) assert.ok(afterBlocking.includes(`\`${view}\``))
})

test('baseline: committed format keeps coherent runner provenance, strips volatile timestamps and round-trips through parseBaseline', () => {
  const report = syntheticReport()
  const baseline = toBaseline(report)
  assert.equal(baseline.schema, BASELINE_SCHEMA)
  assert.equal(baseline.version, BASELINE_VERSION)
  assert.equal(baseline.version, 2)
  assert.equal(BASELINE_SCHEMA, 'dsh-tower.bench-tools.baseline')
  assert.equal(REPORT_SCHEMA, 'dsh-tower.bench-tools.report')
  assert.deepEqual(Object.keys(baseline), ['schema', 'version', 'provenance', 'measurement', 'fixtures', 'rows', 'blocking', 'slowDisk', 'coverage'])
  assert.deepEqual(baseline.provenance, {
    harnessVersion: HARNESS_VERSION,
    fixtureVersion: FIXTURE_VERSION,
    sourceCommit: 'c'.repeat(40),
    sourceDirty: false,
    runnerClass: report.meta.runner.runnerClass,
    runner: report.meta.runner,
  })
  assert.equal(baseline.measurement.repetitions, 4)
  assert.equal(baseline.measurement.warmup, 1)
  assert.equal(baseline.measurement.slowDiskDelayMs, 10)
  assert.equal(baseline.measurement.quantileMethod, QUANTILE_METHOD)
  assert.equal(baseline.measurement.timingEnvelope, 'diagnostics.timing')
  assert.deepEqual(baseline.measurement.fixtures, ['small', 'injected-slow-disk'])
  assert.deepEqual(baseline.measurement.reference, {
    workload: 'node-timer-median',
    delayMs: 10,
    nominalMs: 10,
    medianMs: 10.5,
    observedMedianMs: 10.5,
    samplesMs: [10, 11],
  })
  assert.deepEqual(baseline.rows, report.rows)
  assert.equal(baseline.rows.every((row) => row.runnerClass === report.meta.runner.runnerClass), true)
  assert.deepEqual(baseline.blocking, report.blocking)
  assert.deepEqual(baseline.fixtures, report.fixtures)
  assert.deepEqual(baseline.slowDisk, report.slowDisk)
  assert.deepEqual(baseline.coverage, report.coverage)

  const text = serializeBaseline(report)
  assert.ok(text.endsWith('\n'))
  // Volatile timestamp and the raw report environment stay out; #417 keeps the
  // runner-class provenance (OS, label, image, CPU/load context) and reference.
  assert.ok(!text.includes(report.meta.generatedAt))
  const keys = new Set()
  const walk = (value) => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (value && typeof value === 'object') {
      for (const [key, entry] of Object.entries(value)) {
        keys.add(key)
        walk(entry)
      }
    }
  }
  walk(baseline)
  for (const forbidden of ['generatedAt', 'environment', 'harness']) {
    assert.ok(!keys.has(forbidden), `baseline must not carry ${forbidden}`)
  }
  assert.equal(keys.has('runnerClass'), true)
  assert.equal(keys.has('runner'), true)
  assert.equal(keys.has('referenceMs'), false)
  const parsed = parseBaseline(text)
  assert.deepEqual(parsed, baseline)
  assert.deepEqual(parseBaseline(serializeBaseline(report)), baseline)
  // Independent parse of the plain serialized report still exposes the metadata.
  assert.equal(JSON.parse(serializeReport(report)).meta.generatedAt, '2026-01-02T03:04:05.678Z')

  assert.throws(() => parseBaseline('{not json'), /not valid JSON/)
  assert.throws(() => parseBaseline(JSON.stringify({ ...baseline, schema: 'other' })), /baseline schema must be/)
  assert.throws(() => parseBaseline(JSON.stringify({ ...baseline, version: 99 })), /baseline version must be/)
  const missingRows = { ...baseline }
  delete missingRows.rows
  assert.throws(() => parseBaseline(JSON.stringify(missingRows)), /missing rows/)
  const badRow = structuredClone(baseline)
  badRow.rows[0].calls = 0
  assert.throws(() => parseBaseline(JSON.stringify(badRow)), /calls must be a positive integer/)
  const badSamples = structuredClone(baseline)
  badSamples.rows[0].samplesMs = []
  assert.throws(() => parseBaseline(JSON.stringify(badSamples)), /one measured sample per call/)
  assert.throws(() => parseBaseline(JSON.stringify({ ...baseline, generatedAt: 'x' })), /must not carry volatile generatedAt/)
  assert.throws(() => toBaseline({ schema: 'other', version: 1 }), /unknown report/)
  const noRunner = structuredClone(report)
  delete noRunner.meta.runner
  delete noRunner.meta.runnerClass
  assert.throws(() => toBaseline(noRunner), /without runner provenance/)
})

test('CLI: flags parse deterministically and invalid usage is refused', () => {
  const defaults = parseCli([])
  assert.deepEqual(defaults, {
    help: false,
    json: null,
    md: null,
    baseline: null,
    fixtures: [...FIXTURE_IDS],
    repetitions: 15,
    warmup: 2,
    slowDiskDelayMs: 10,
  })
  const parsed = parseCli([
    '--json=out/report.json',
    '--md', 'out/report.md',
    '--baseline', 'out/baseline.json',
    '--fixtures', 'small,large-diff',
    '--reps', '3',
    '--warmup', '0',
    '--slow-disk-ms', '25',
  ])
  assert.deepEqual(parsed, {
    help: false,
    json: 'out/report.json',
    md: 'out/report.md',
    baseline: 'out/baseline.json',
    fixtures: ['small', 'large-diff'],
    repetitions: 3,
    warmup: 0,
    slowDiskDelayMs: 25,
  })
  assert.equal(parseCli(['--help']).help, true)
  assert.equal(parseCli(['-h']).help, true)
  assert.throws(() => parseCli(['--unknown']), UsageError)
  assert.throws(() => parseCli(['--reps', '0']), /positive integer/)
  assert.throws(() => parseCli(['--warmup', '-1']), /non-negative integer/)
  assert.throws(() => parseCli(['--reps', '1.5']), /positive integer/)
  assert.throws(() => parseCli(['--slow-disk-ms', 'fast']), /non-negative integer/)
  assert.throws(() => parseCli(['--fixtures', 'tiny']), /unknown fixture "tiny"/)
  assert.throws(() => parseCli(['--fixtures', 'small,small']), /listed more than once/)
  assert.throws(() => parseCli(['--fixtures', '']), /must list at least one/)
  assert.throws(() => parseCli(['--json', 'same.out', '--md', 'same.out']), /same output file/)
  assert.throws(() => parseCli(['--md']), /--md needs a value/)
  assert.match(USAGE, /--json <path>/)
  assert.match(USAGE, /--baseline <path>/)
  assert.match(USAGE, /Developer-only, opt-in/)
  assert.equal(typeof runBenchmark, 'function')
})

test('packaging: the harness is developer-only, outside npm test/check and the shipped tarball', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['bench:tools'], 'node scripts/bench-tools.mjs')
  assert.ok(pkg.files.includes('!scripts/bench-tools.mjs'))
  assert.ok(pkg.files.includes('!scripts/bench/**'))
  const manifest = fs.readFileSync(path.join(ROOT, 'scripts', 'pack-manifest.txt'), 'utf8').split('\n').filter(Boolean)
  assert.ok(!manifest.includes('scripts/bench-tools.mjs'), 'bench entry is not in the shipped pack manifest')
  assert.ok(manifest.every((file) => !file.startsWith('scripts/bench/')), 'bench helpers are not in the shipped pack manifest')
  // No normal gate chain invokes the benchmark. `perf:gate` compares a produced
  // report and never runs the harness itself; the only CI consumer is the
  // separate #348 `perf` job, never a canonical leg.
  for (const [name, command] of Object.entries(pkg.scripts)) {
    if (name === 'bench:tools') continue
    assert.ok(!command.includes('bench:tools') && !command.includes('bench-tools'), `script ${name} must not invoke the benchmark`)
  }
  for (const gate of ['test', 'check', 'release:prepublish', 'release:check', 'test:shards', 'test:stress']) {
    assert.equal(typeof pkg.scripts[gate], 'string')
    assert.ok(!pkg.scripts[gate].includes('bench'), `${gate} must not reference the benchmark`)
  }
  assert.equal(pkg.scripts['perf:gate'], 'node scripts/perf-gate.mjs')
  assert.equal(typeof pkg.files.find((entry) => entry === '!scripts/perf-gate.mjs'), 'string')
  const workflows = path.join(ROOT, '.github', 'workflows')
  if (fs.existsSync(workflows)) {
    for (const file of fs.readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
      const text = fs.readFileSync(path.join(workflows, file), 'utf8')
      if (file === 'test.yml') {
        assert.equal((text.match(/npm run bench:tools --/g) ?? []).length, 2, 'only the separate perf job invokes the benchmark (bounded + scheduled precision)')
        assert.match(text, /^  perf:\n/m, 'the benchmark lives in the separate perf job')
        const canonicalStart = text.indexOf('\n  canonical:\n')
        const mountStart = text.indexOf('\n  mount:\n')
        assert.ok(canonicalStart >= 0 && mountStart > canonicalStart)
        const canonical = text.slice(canonicalStart, mountStart)
        assert.ok(!canonical.includes('bench:tools') && !canonical.includes('perf:gate'), 'the canonical legs never run the benchmark or perf gate')
        const perfStart = text.indexOf('\n  perf:\n')
        const afterPerf = text.indexOf('\n  live:\n')
        assert.ok(perfStart >= 0 && afterPerf > perfStart)
        const perfJob = text.slice(perfStart, afterPerf)
        assert.ok(perfJob.includes('npm run bench:tools --') && perfJob.includes('npm run perf:gate --'))
      } else {
        assert.ok(!text.includes('bench:tools') && !text.includes('bench-tools'), `${file} must not invoke the benchmark`)
      }
    }
  }
})

test('fixtures: the small fixture builds a deterministic local repository matching its declared sizes', async () => {
  const definition = fixtureDefinition('small')
  const fixture = await buildFixture(definition)
  let harness = null
  try {
    const shape = shapeForFixture(definition)
    const actual = fixture.actual
    assert.deepEqual(fixture.shape, shape)
    assert.equal(actual.missions, shape.missions)
    assert.equal(actual.tasks, shape.totalTasks)
    assert.equal(actual.reviews, shape.reviewRounds)
    assert.equal(actual.reviewFindings, shape.reviewFindings)
    assert.equal(actual.rosterEntries, shape.rosterEntries)
    assert.equal(actual.linkedWorktrees, shape.activeWorktrees)
    assert.equal(actual.diffAddedBytes, shape.diff.addedBytes)
    assert.ok(actual.stateBytes > 0)
    assert.ok(actual.activityBytes > 0)
    assert.ok(actual.activityLinesTotal >= shape.activityLines)
    // Fixed git config, fixed author/committer dates and fixed file content make
    // the seed commit reproducible across runs and machines.
    assert.equal(actual.baseCommit, 'b80161c8d5836f43edce19df962f93b8fdec6c40')
    assert.match(actual.diffBranchTip, /^[0-9a-f]{40}$/)
    // The real handler can load and project the patched state.
    harness = createBenchHarness(benchDeps(), { timing: false })
    resetBenchTiming()
    const status = await harness.tools.get('tower_inspect').execute({ view: 'status' }, { agent: { id: 'tower-bench', session: { header: { cwd: fixture.repo } } } })
    assert.equal(status.stateError, undefined)
    assert.equal(status.missions.length, shape.missions)
    assert.equal(status.counts.active, shape.activeWorktrees)
    assert.equal(status.counts.merged, shape.mergedMissions)
    assert.equal(status.counts.completed, shape.completedMissions)
    assert.equal(status.counts.planned, shape.plannedMissions)
    assert.ok(status.missions.some((mission) => mission.id === fixture.missionIds.diff))
    // The response still matches its declared output contract.
    const tool = harness.tools.get('tower_inspect')
    assert.deepEqual(validateJsonSchema(tool.output.schema, status), [])
  } finally {
    harness?.dispose()
    removeFixture(fixture)
  }
})
