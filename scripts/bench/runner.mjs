// Benchmark matrix runner for #347.
//
// For each selected fixture the runner builds the deterministic temporary
// repository, registers the real Tower tools with diagnostics.timing enabled and
// drives the registered handlers for every measured row. Each sample is the
// measured durationMs returned in that call's #271 timing envelope. tower_wait
// is sampled in its own blocking list on an already-completed mission so it
// stays bounded and is excluded from the call SLO rows.
import { createStorePort } from '../../adapters/store-fs.js'
import { INSPECT_VIEWS } from '../../domain/vocabulary.js'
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
} from './harness.mjs'
import {
  ENVELOPE_SAMPLE_FIELD,
  buildReport,
  buildRow,
  classifyResultFlags,
  coverageSummary,
} from './report.mjs'
import { QUANTILE_METHOD } from './stats.mjs'

export const DEFAULT_REPETITIONS = 15
export const DEFAULT_WARMUP = 2
/** Control and injected probes the slow-disk self-check takes before timing rows. */
export const SELF_CHECK_PROBES = 3

/**
 * Measured call-SLO rows. Every entry drives the real registered handler with
 * the fixture's repository; tower_inspect has one row per mode mentioned by
 * #347 (each registered view plus the missionId status detail).
 */
export const BENCH_CASES = Object.freeze([
  {
    tool: 'tower_inspect',
    view: 'status',
    variant: 'dashboard',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'status' }),
  },
  {
    tool: 'tower_inspect',
    view: 'status',
    variant: 'mission-detail',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'status', missionId: fixture.missionIds.statusDetail }),
  },
  {
    tool: 'tower_inspect',
    view: 'roster',
    variant: 'default',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'roster' }),
  },
  {
    tool: 'tower_inspect',
    view: 'diff',
    variant: 'patch',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'diff', missionId: fixture.missionIds.diff }),
  },
  {
    tool: 'tower_inspect',
    view: 'preflight',
    variant: 'default',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'preflight', missionId: fixture.missionIds.preflight }),
  },
  {
    tool: 'tower_inspect',
    view: 'findings',
    variant: 'mission',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'findings', missionId: fixture.missionIds.findings }),
  },
  {
    tool: 'tower_inspect',
    view: 'doctor',
    variant: 'default',
    args: (fixture) => ({ repoRoot: fixture.repo, view: 'doctor' }),
  },
  {
    tool: 'tower_finding',
    view: null,
    variant: 'list',
    args: (fixture) => ({ repoRoot: fixture.repo, op: 'list' }),
  },
  {
    tool: 'tower_recover',
    view: null,
    variant: 'status',
    args: (fixture) => ({ repoRoot: fixture.repo, action: 'status' }),
  },
  {
    tool: 'tower_resource',
    view: null,
    variant: 'status',
    args: (fixture) => ({ repoRoot: fixture.repo, action: 'status' }),
  },
  {
    tool: 'tower_batch',
    view: null,
    variant: 'status',
    args: (fixture) => ({ repoRoot: fixture.repo, action: 'status' }),
  },
  {
    tool: 'tower_import',
    view: null,
    variant: 'map-status',
    args: (fixture) => ({ repoRoot: fixture.repo, op: 'map', action: 'status' }),
  },
  // #349: the remaining hot synchronous tools named by the Phase-1 target.
  // Each drives the real mutation path on its deterministic fixture:
  // tower_mission records one mission note, tower_send queues one durable
  // message to the inactive fixture worker, and tower_inbox reads the tower's
  // own inbox (empty before this row; ack writes stay in the real handler).
  {
    tool: 'tower_mission',
    view: null,
    variant: 'note',
    args: (fixture) => ({ repoRoot: fixture.repo, missionId: 'M1', note: 'bench latency sample' }),
  },
  {
    tool: 'tower_send',
    view: null,
    variant: 'queued-worker',
    args: (fixture) => ({
      repoRoot: fixture.repo,
      to: 'bench-worker-1',
      subject: 'bench latency probe',
      body: 'measure tower_send',
    }),
  },
  {
    tool: 'tower_inbox',
    view: null,
    variant: 'tower-read',
    args: (fixture) => ({ repoRoot: fixture.repo, limit: 20 }),
  },
])

/** Intentionally blocking tool sampled separately from the call SLO. */
export const BLOCKING_CASES = Object.freeze([
  {
    tool: 'tower_wait',
    view: null,
    variant: 'completed-mission',
    args: (fixture) => ({
      repoRoot: fixture.repo,
      missionId: fixture.missionIds.completed,
      until: 'completed',
      timeoutMs: 1000,
    }),
  },
])

export const BLOCKING_REASON =
  'intentionally blocking tool: tower_wait polls until its condition is met or timeoutMs expires; sampled separately on an already-completed mission and excluded from the call SLO rows'

/** Registered tools deliberately not measured, each with an explicit reason. */
export const NA_TOOLS = Object.freeze([
  {
    tool: 'tower_complete',
    reason: 'worker-only completion mutation: writes completion state, turns and report, and can run discovery gates',
  },
  {
    tool: 'tower_init',
    reason: 'bootstrap mutation that creates and claims Tower state; used to seed every fixture but excluded from measured rows',
  },
  {
    tool: 'tower_interrupt',
    reason: 'mutates roster/attempt records and interrupts a live subagent through the Host subagents service',
  },
  {
    tool: 'tower_merge',
    reason: 'tower-only git merge mutation with gate evaluation; changes repository state and Tower state',
  },
  {
    tool: 'tower_mode',
    reason: 'registered directly by the Host entry (index.js) as the session mode tool, not through registerTowerTools; session mode plumbing outside the handler matrix',
  },
  {
    tool: 'tower_plan',
    reason: 'state mutation that plans missions, validates scopes and writes the board',
  },
  {
    tool: 'tower_rebase',
    reason: 'git rebase mutation of a mission branch inside its worktree',
  },
  {
    tool: 'tower_reload',
    reason: 'dev-only HMR plugin reload through the Host hmr bridge; unavailable without HMR and not a Tower data path',
  },
  {
    tool: 'tower_review',
    reason: 'reviewer-only verdict mutation that records review rounds and structured findings',
  },
  {
    tool: 'tower_spawn',
    reason: 'starts a real subagent through the Host subagents service; external process, worktree and state mutation',
  },
  {
    tool: 'tower_teardown',
    reason: 'removes mission worktrees and archives terminal mission records; destructive git/state mutation',
  },
  {
    tool: 'tower_test',
    reason: 'executes repository-controlled test discovery commands and records test-run receipts',
  },
  {
    tool: 'tower_verify',
    reason: 'executes verification subprocesses (node --test, tsc, one shard batch) and records receipts',
  },
])

/** Views named by #347 that are not registered at this commit, with a reason. */
export const NA_INSPECT_VIEWS = Object.freeze([
  {
    view: 'plan',
    reason: 'not a registered tower_inspect view at this commit; INSPECT_VIEWS in domain/vocabulary.js registers only status, roster, diff, preflight, findings and doctor',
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
  for (let index = 0; index < warmup; index += 1) {
    const warm = await callRegisteredTool(harness.tools, benchCase.tool, args)
    readEnvelope(warm, `${label} warm-up ${index + 1}`)
  }
  const samplesMs = []
  const flags = []
  for (let index = 0; index < repetitions; index += 1) {
    const result = await callRegisteredTool(harness.tools, benchCase.tool, args)
    if (benchCase.tool === 'tower_wait' && result?.status !== 'reached') {
      throw new Error(`${label}: expected tower_wait to return reached on the completed fixture mission (got ${JSON.stringify(result?.status)})`)
    }
    const envelope = readEnvelope(result, `${label} measured call ${index + 1}`)
    samplesMs.push(envelope.durationMs)
    flags.push(classifyResultFlags(result))
  }
  return buildRow({
    fixture: fixture.id,
    tool: benchCase.tool,
    view: benchCase.view,
    variant: benchCase.variant,
    samplesMs,
    flags,
  })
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
  // tower_mode is registered directly by the Host entry (index.js), outside
  // registerTowerTools; it is part of the shipped build surface and is listed
  // explicitly as N/A so coverage is complete for all 23 tools.
  const allRegisteredTools = [...new Set([...registeredTools, 'tower_mode'])].sort()
  const coverage = coverageSummary({
    registeredTools: allRegisteredTools,
    rows,
    blockingRows,
    naTools: NA_TOOLS,
    registeredViews: INSPECT_VIEWS,
    viewNa: NA_INSPECT_VIEWS,
  })
  failures.push(...coverage.problems)
  const report = buildReport({
    meta: {
      fixtureVersion: FIXTURE_VERSION,
      generatedAt: new Date().toISOString(),
      harness: 'scripts/bench-tools.mjs',
      source: { commit: source.commit ?? null, dirty: source.dirty === true },
      environment: { node: process.version, platform: process.platform, arch: process.arch },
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
