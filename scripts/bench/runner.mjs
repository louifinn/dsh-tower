// Benchmark matrix runner for #347.
//
// For each selected fixture the runner builds the deterministic temporary
// repository, registers the real Tower tools with diagnostics.timing enabled and
// drives the registered handlers for every measured row. Each sample is the
// measured durationMs returned in that call's #271 timing envelope. ADR 0025
// removed the 2.x polling wait tool, so the separate blocking list is empty and
// every registered tool measured here belongs to the ordinary call SLO.
import { createStorePort } from '../../adapters/store-fs.js'
import { INSPECT_VIEWS, INTERNAL_ONLY_INSPECT_VIEWS } from '../../domain/vocabulary.js'
import { INSPECT_VIEW_RUNNERS } from '../../tools/inspect.js'
import {
  FIXTURE_IDS,
  FIXTURE_VERSION,
  SLOW_DISK_DELAY_MS,
  SLOW_DISK_SEAM,
  buildFixture,
  createSlowDiskStore,
  evaluateSlowDiskInjection,
  fixtureDefinition,
  removeFixture,
} from './fixtures.mjs'
import {
  benchDeps,
  callRegisteredTool,
  createBenchHarness,
  createSubagentsCatalog,
  readEnvelope,
  resetBenchTiming,
  towerExecFor,
} from './harness.mjs'
import {
  ENVELOPE_SAMPLE_FIELD,
  buildReport,
  buildRow,
  classifyResultFlags,
  coverageSummary,
} from './report.mjs'
import { QUANTILE_METHOD } from './stats.mjs'
import { collectRunnerContext } from './runner-class.mjs'
import { REFERENCE_DELAY_MS, REFERENCE_NOMINAL_MS, REFERENCE_WORKLOAD, measureReference } from './reference.mjs'

export const DEFAULT_REPETITIONS = 15
export const DEFAULT_WARMUP = 2
/** Control and injected probes the slow-disk self-check takes before timing rows. */
export const SELF_CHECK_PROBES = 3

/**
 * Measured call-SLO rows for the 3.0 facade. Every row invokes the real
 * registered tower_script tool and awaits one generated tower.* method through
 * the bounded VM runtime. `view` keeps the read-concern bucket (status, roster,
 * diff, preflight, findings, doctor, and #406 cleanup) so reports can compare
 * which read concern was exercised; these are no longer direct Host tools.
 */
function facadeCase(method, view, variant, args) {
  return Object.freeze({
    tool: 'tower_script',
    method,
    view,
    variant,
    args: (fixture) => ({ code: 'return await tower.' + method + '(' + JSON.stringify(args(fixture)) + ')' }),
  })
}

export const BENCH_CASES = Object.freeze([
  facadeCase('repo.status', 'status', 'dashboard', () => ({})),
  facadeCase('mission.get', 'status', 'mission-detail', (fixture) => ({ missionId: fixture.missionIds.statusDetail })),
  facadeCase('agent.roster', 'roster', 'default', () => ({})),
  facadeCase('mission.diff', 'diff', 'patch', (fixture) => ({ missionId: fixture.missionIds.diff })),
  facadeCase('mission.preflight', 'preflight', 'default', (fixture) => ({ missionId: fixture.missionIds.preflight })),
  facadeCase('mission.findings', 'findings', 'mission', (fixture) => ({ missionId: fixture.missionIds.findings })),
  facadeCase('repo.doctor', 'doctor', 'default', () => ({})),
  facadeCase('repo.cleanup', 'cleanup', 'default', () => ({})),
  facadeCase('finding.list', null, 'list', () => ({})),
  facadeCase('lock.status', null, 'status', () => ({})),
  facadeCase('job.list', null, 'tower-jobs', () => ({})),
  facadeCase('mission.update', null, 'note', () => ({ missionId: 'M1', note: 'bench latency sample' })),
  facadeCase('agent.send', null, 'queued-worker', () => ({ to: 'bench-worker-1', subject: 'bench latency probe', body: 'measure tower.agent.send' })),
  facadeCase('inbox.list', null, 'tower-read', () => ({ limit: 20 })),
])

/**
 * Intentionally blocking tools sampled separately from the call SLO. Empty in
 * 3.0.0: ADR 0025 removed the only blocking wait face and no tool sleeps/polls.
 */
export const BLOCKING_CASES = Object.freeze([])

export const BLOCKING_REASON =
  'no intentionally blocking tool exists in 3.0.0: ADR 0025 removed the polling wait tool; the separate blocking list is empty and excluded from the call SLO rows'

/** Registered tools deliberately not measured, each with an explicit reason. */
export const NA_TOOLS = Object.freeze([
  {
    tool: 'tower_mode',
    reason: 'public Host-entry session mode affordance registered directly by index.js; its read/write is session ownership plumbing, outside the tower_script handler matrix',
  },
  {
    tool: 'tower_reload',
    reason: 'optional dev-only HMR plugin reload through the Host hmr bridge; unavailable without HMR and not a Tower data path',
  },
])

/**
 * Legacy #347 names that are NOT declared `INSPECT_VIEWS` at this commit. This
 * N/A table may only explain names outside the declared catalog: coverage
 * rejects any declared view listed here, even with a reason. The ONLY exemption
 * for a declared view is the validated `INTERNAL_ONLY_INSPECT_VIEWS`
 * declaration consumed through the production-surface contract (#420).
 */
export const NA_INSPECT_VIEWS = Object.freeze([
  {
    view: 'plan',
    reason: 'not a declared INSPECT_VIEWS member at this commit; legacy #347 named a plan read concern, while domain/vocabulary.js declares status, roster, diff, preflight, findings, doctor and cleanup (none internal-only)',
  },
])

/** The reference call the slow-disk self-check compares with and without the shim. */
export const SLOW_DISK_REFERENCE_CASE = BENCH_CASES[0]

function positiveInteger(value, name, { allowZero = false } = {}) {
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new TypeError(`${name} must be ${allowZero ? 'a non-negative' : 'a positive'} integer (got ${JSON.stringify(value)})`)
  }
  return value
}

function normalizeOptions(options = {}) {
  const fixtures = options.fixtures ?? [...FIXTURE_IDS]
  if (!Array.isArray(fixtures) || fixtures.length === 0) throw new TypeError('fixtures must be a non-empty array of fixture ids')
  const seen = new Set()
  for (const id of fixtures) {
    fixtureDefinition(id)
    if (seen.has(id)) throw new TypeError(`fixture ${id} was selected more than once`)
    seen.add(id)
  }
  const repetitions = positiveInteger(options.repetitions ?? DEFAULT_REPETITIONS, 'repetitions')
  const warmup = positiveInteger(options.warmup ?? DEFAULT_WARMUP, 'warmup', { allowZero: true })
  const slowDiskDelayMs = options.slowDiskDelayMs ?? SLOW_DISK_DELAY_MS
  if (typeof slowDiskDelayMs !== 'number' || !Number.isFinite(slowDiskDelayMs) || slowDiskDelayMs < 0) {
    throw new TypeError(`slowDiskDelayMs must be a finite non-negative number (got ${JSON.stringify(slowDiskDelayMs)})`)
  }
  const selfCheckProbes = positiveInteger(options.selfCheckProbes ?? SELF_CHECK_PROBES, 'selfCheckProbes')
  const onHarnessCreated = options.onHarnessCreated
  if (onHarnessCreated !== undefined && typeof onHarnessCreated !== 'function') {
    throw new TypeError('onHarnessCreated must be a function when provided')
  }
  return { fixtures, repetitions, warmup, slowDiskDelayMs, selfCheckProbes, onHarnessCreated }
}

async function measureCase(harness, benchCase, fixture, repetitions, warmup) {
  const label = `${fixture.id}/${benchCase.tool}${benchCase.view ? `[${benchCase.view}]` : ''}/${benchCase.variant}`
  const args = benchCase.args(fixture)
  const exec = towerExecFor(fixture.repo)
  for (let index = 0; index < warmup; index += 1) {
    const warm = await callRegisteredTool(harness.tools, benchCase.tool, args, exec)
    readEnvelope(warm, `${label} warm-up ${index + 1}`)
  }
  // #417 in-job reference sample: a tiny timer workload measured around the
  // row, independent of Tower code. The gate uses it only to distinguish a
  // loaded runner from a sustained code regression, and reports any scaling.
  const referenceBefore = await measureReference()
  const samplesMs = []
  const flags = []
  for (let index = 0; index < repetitions; index += 1) {
    const result = await callRegisteredTool(harness.tools, benchCase.tool, args, exec)
    const envelope = readEnvelope(result, `${label} measured call ${index + 1}`)
    samplesMs.push(envelope.durationMs)
    flags.push(classifyResultFlags(result))
  }
  const referenceAfter = await measureReference()
  const row = buildRow({
    fixture: fixture.id,
    tool: benchCase.tool,
    method: benchCase.method,
    view: benchCase.view,
    variant: benchCase.variant,
    samplesMs,
    flags,
  })
  return { ...row, referenceMs: Math.max(referenceBefore.medianMs, referenceAfter.medianMs) }
}

/**
 * Run the benchmark matrix and return { report, failures }. The temporary
 * fixtures are always cleaned up before returning or throwing. `failures` is a
 * list of human-readable harness failures (coverage gaps, failed slow-disk
 * self-check, cleanup failures); the CLI maps a non-empty list to exit code 1.
 * @param {{
 *   fixtures?: string[],
 *   repetitions?: number,
 *   warmup?: number,
 *   slowDiskDelayMs?: number,
 *   selfCheckProbes?: number,
 *   source?: { commit: string | null, dirty?: boolean | null },
 *   onHarnessCreated?: (harness: any, context: { fixture: any, definition: any }) => void,
 * }} [options] `onHarnessCreated` is an optional observation seam for tests; it
 *   runs after the per-fixture harness is registered and before any probe or
 *   measured call, so a throwing hook exercises the disposal error path.
 */
export async function runBenchmark(options = {}) {
  const settings = normalizeOptions(options)
  const source = options.source ?? { commit: null, dirty: null }
  const built = []
  const rows = []
  const blockingRows = []
  const fixtureReports = []
  const failures = []
  let slowDisk = null
  let registeredTools = null
  try {
    for (const id of settings.fixtures) {
      const definition = fixtureDefinition(id)
      const fixture = await buildFixture(definition, { slowDiskDelayMs: settings.slowDiskDelayMs })
      built.push(fixture)
      fixtureReports.push({ id: fixture.id, shape: fixture.shape, actual: fixture.actual })
      resetBenchTiming()
      const subagents = createSubagentsCatalog(fixture.rosterCatalog)
      let harness = null
      try {
        let slow = null
        if (definition.injected) {
          // Wrap the real StorePort with the explicit slow-I/O delay and register
          // the real Tower tools against that dependency set.
          slow = createSlowDiskStore(createStorePort(), { delayMs: settings.slowDiskDelayMs })
          harness = createBenchHarness(benchDeps({ store: slow.store }), { timing: true, subagents })
        } else {
          harness = createBenchHarness(benchDeps(), { timing: true, subagents })
        }
        if (!registeredTools) registeredTools = [...harness.registeredTools]
        if (settings.onHarnessCreated) settings.onHarnessCreated(harness, { fixture, definition })
        if (definition.injected) {
          const injectedSamples = []
          for (let index = 0; index < settings.selfCheckProbes; index += 1) {
            const hitsBefore = slow.counter.hits
            const delayedBefore = slow.counter.delayedMs
            const result = await callRegisteredTool(
              harness.tools,
              SLOW_DISK_REFERENCE_CASE.tool,
              SLOW_DISK_REFERENCE_CASE.args(fixture),
              towerExecFor(fixture.repo),
            )
            const envelope = readEnvelope(result, `${fixture.id} slow-disk self-check probe ${index + 1}`)
            injectedSamples.push({
              durationMs: envelope.durationMs,
              hits: slow.counter.hits - hitsBefore,
              delayedMs: slow.counter.delayedMs - delayedBefore,
            })
          }
          slowDisk = {
            fixture: fixture.id,
            seam: SLOW_DISK_SEAM,
            ...evaluateSlowDiskInjection({
              delayMs: settings.slowDiskDelayMs,
              injected: injectedSamples,
            }),
          }
          if (!slowDisk.ok) failures.push(`slow-disk injection self-check failed: ${slowDisk.reason}`)
        }
        for (const benchCase of BENCH_CASES) {
          rows.push(
            await measureCase(harness, benchCase, fixture, settings.repetitions, settings.warmup),
          )
        }
        for (const blockingCase of BLOCKING_CASES) {
          blockingRows.push(
            await measureCase(harness, blockingCase, fixture, settings.repetitions, settings.warmup),
          )
        }
      } finally {
        // Dispose this fixture's harness before moving on (or unwinding): the
        // real watchdog interval registered through ctx.effect must not keep
        // ticking against the fixture repo or the slow-disk shim while another
        // fixture is measured. A disposal failure is recorded rather than
        // thrown so it cannot mask an original error or skip fixture cleanup.
        if (harness) {
          try {
            harness.dispose()
          } catch (error) {
            failures.push(`could not dispose benchmark harness for fixture ${fixture.id}: ${error?.message ?? error}`)
          }
        }
      }
    }
  } finally {
    resetBenchTiming()
    for (const fixture of built) {
      try {
        removeFixture(fixture)
      } catch (error) {
        failures.push(`could not remove temporary fixture ${fixture.id}: ${error?.message ?? error}`)
      }
    }
  }

  if (!registeredTools) throw new Error('benchmark registered no Tower tools')
  // The live build surface is tower_script + tower_mode (+ optional direct
  // tower_reload). harness.registeredTools reports only that production
  // facade surface even though fixture construction uses bridged internal commands.
  const allRegisteredTools = [...new Set([...registeredTools, 'tower_mode'])].sort()
  const coverage = coverageSummary({
    registeredTools: allRegisteredTools,
    rows,
    blockingRows,
    naTools: NA_TOOLS,
    registeredViews: INSPECT_VIEWS,
    viewNa: NA_INSPECT_VIEWS,
    internalOnlyViews: INTERNAL_ONLY_INSPECT_VIEWS,
    routedViews: Object.keys(INSPECT_VIEW_RUNNERS),
  })
  failures.push(...coverage.problems)
  const runnerContext = collectRunnerContext()
  const rowReferences = rows.map((row) => row.referenceMs).filter((value) => typeof value === 'number' && Number.isFinite(value))
  const sortedReferences = [...rowReferences].sort((left, right) => left - right)
  const referenceMedian = sortedReferences.length === 0
    ? null
    : sortedReferences.length % 2 === 0
      ? (sortedReferences[sortedReferences.length / 2 - 1] + sortedReferences[sortedReferences.length / 2]) / 2
      : sortedReferences[Math.floor(sortedReferences.length / 2)]
  const report = buildReport({
    meta: {
      fixtureVersion: FIXTURE_VERSION,
      generatedAt: new Date().toISOString(),
      harness: 'scripts/bench-tools.mjs',
      source: { commit: source.commit ?? null, dirty: source.dirty === true },
      environment: { node: runnerContext.node, platform: runnerContext.platform, arch: runnerContext.arch },
      runner: runnerContext,
      runnerClass: runnerContext.runnerClass,
      calibration: {
        workload: REFERENCE_WORKLOAD,
        delayMs: REFERENCE_DELAY_MS,
        nominalMs: REFERENCE_NOMINAL_MS,
        samplesMs: rowReferences,
        medianMs: referenceMedian,
        maxMs: rowReferences.length === 0 ? null : Math.max(...rowReferences),
      },
      parameters: {
        fixtures: settings.fixtures,
        repetitions: settings.repetitions,
        warmup: settings.warmup,
        slowDiskDelayMs: settings.slowDiskDelayMs,
        quantileMethod: QUANTILE_METHOD,
        timingEnvelope: 'diagnostics.timing',
        sample: ENVELOPE_SAMPLE_FIELD,
      },
    },
    fixtures: fixtureReports,
    rows,
    blocking: blockingRows,
    slowDisk,
    coverage,
  })
  return { report, failures }
}
