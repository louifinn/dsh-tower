// Pure report, coverage, Markdown and committed-baseline helpers for #347.
//
// Nothing in this module performs I/O, reads a clock or measures anything: it
// turns already-measured envelope samples into the JSON report, the Markdown
// rendering and the comparable baseline format #348 can consume later.
import { QUANTILE_METHOD, summarizeSamples } from './stats.mjs'
import { RUNNER_CLASS_VERSION, validateRunnerContext } from './runner-class.mjs'
import { REFERENCE_NOMINAL_MS, isValidReferenceRecord } from './reference.mjs'
import { inspectViewSurface } from '../../domain/facade/input.js'

export const REPORT_SCHEMA = 'dsh-tower.bench-tools.report'
export const REPORT_VERSION = 1
export const BASELINE_SCHEMA = 'dsh-tower.bench-tools.baseline'
// #417: baseline v2 records one coherent runner-class provenance per row and
// refuses mixed-host rows; v1 was a single flat capture with no runner class.
export const BASELINE_VERSION = 2
export const HARNESS_VERSION = 1
export const ENVELOPE_SAMPLE_FIELD =
  'diagnostics.timing envelope durationMs (the #271 envelope exposes requestedAt, completedAt, durationMs; no waitMs or phases fields at this commit)'

const FLAG_NAMES = Object.freeze(['truncated', 'degraded', 'budgetExceeded'])

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Classify one real tool result's degradation signals.
 *  - truncated: a capped payload (diff `truncated`, receipt `testsTruncated`).
 *  - degraded: a degraded fallback result (status `stateError`, explicit
 *    `degraded`, or a partial catalog observation). The real status/roster
 *    partial envelope produced by `observationSummary` is
 *    `{ unfinished: [...], elapsedMs, deadlineMs }` (no `partial` flag), so a
 *    non-empty `observation.unfinished` array marks the result degraded.
 *  - budgetExceeded: preflight answered `status:"partial"` / `partial:true` at
 *    its own budget, or an explicit `budgetExceeded`.
 * @param {any} result
 * @returns {{ truncated: boolean, degraded: boolean, budgetExceeded: boolean }}
 */
export function classifyResultFlags(result) {
  const value = result && typeof result === 'object' ? result : {}
  const truncated = value.truncated === true || value.patchTruncated === true || value.testsTruncated === true
  const unfinished = value.observation?.unfinished
  const degraded =
    value.degraded === true ||
    typeof value.stateError === 'string' ||
    value.observation?.partial === true ||
    (Array.isArray(unfinished) && unfinished.length > 0)
  const budgetExceeded =
    value.budgetExceeded === true ||
    value.budget_exceeded === true ||
    value.partial === true ||
    value.status === 'partial'
  return { truncated, degraded, budgetExceeded }
}

/**
 * Build one measured row from envelope durationMs samples and their result flags.
 * `method` is the real tower_script facade method the row invoked; view rows
 * record it so coverage can prove the measured concern went through one of its
 * production routes (#420).
 * @param {{ fixture: string, tool: string, method?: string, view?: string | null, variant: string, samplesMs: number[], flags: Array<{truncated:boolean,degraded:boolean,budgetExceeded:boolean}> }} input
 */
export function buildRow({ fixture, tool, method, view = null, variant, samplesMs, flags }) {
  const stats = summarizeSamples(samplesMs)
  if (!Array.isArray(flags) || flags.length !== samplesMs.length) {
    throw new TypeError(`row ${fixture}/${tool}/${variant}: every measured sample needs one result flag record`)
  }
  const flagCounts = { truncated: 0, degraded: 0, budgetExceeded: 0 }
  for (const entry of flags) {
    for (const name of FLAG_NAMES) if (entry?.[name] === true) flagCounts[name] += 1
  }
  return {
    fixture,
    tool,
    ...(typeof method === 'string' && method.length > 0 ? { method } : {}),
    view: view ?? null,
    variant,
    calls: stats.calls,
    stats: { p50: stats.p50, p95: stats.p95, p99: stats.p99, min: stats.min, max: stats.max },
    samplesMs: [...samplesMs],
    flags: {
      truncated: flagCounts.truncated > 0,
      degraded: flagCounts.degraded > 0,
      budgetExceeded: flagCounts.budgetExceeded > 0,
    },
    flagCounts,
  }
}

/** Stable identity of one measured row. */
export function rowKey(row) {
  return `${row.fixture}|${row.tool}|${row.view ?? '-'}|${row.variant}`
}

/**
 * Compute coverage completeness problems for a set of measured rows, blocking
 * rows, N/A entries and registered tools/views. Returns [] only when every
 * registered tool is accounted for exactly once and every declared tower
 * read view is accounted for through the production-surface contract (#420):
 *   - a production-reachable declared view needs at least one measured
 *     `tower_script` row for that view, and every such row must record the real
 *     facade `method` that production-routes to the view;
 *   - a declared view is exempt from measurement ONLY through the explicit,
 *     validated internal-only declaration (`internalOnlyViews`), never through
 *     the N/A list; an internal-only view must not carry a public benchmark row;
 *   - `viewNa` may explain only undeclared legacy names (e.g. `plan`), and a
 *     declared view listed there is always a problem.
 * @param {{
 *   registeredTools: string[],
 *   rows: Array<{tool:string, method?:string, fixture?:string, view?:string|null, variant?:string}>,
 *   blockingRows: Array<{tool:string}>,
 *   naTools: Array<{tool:string, reason:string}>,
 *   registeredViews: string[],
 *   viewNa: Array<{view:string, reason:string}>,
 *   internalOnlyViews?: readonly {view:string, reason:string}[],
 *   routedViews?: readonly string[],
 * }} input
 */
export function coverageProblems({ registeredTools, rows, blockingRows, naTools, registeredViews, viewNa, internalOnlyViews, routedViews }) {
  const problems = []
  const registered = new Set(registeredTools)
  const measured = new Set(rows.map((row) => row.tool))
  const blocking = new Set(blockingRows.map((row) => row.tool))
  const na = new Map()
  for (const entry of naTools) {
    if (!entry || typeof entry.tool !== 'string' || typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      problems.push(`N/A tool entry needs a tool name and a non-empty reason: ${JSON.stringify(entry)}`)
      continue
    }
    if (na.has(entry.tool)) problems.push(`tool ${entry.tool} has more than one N/A entry`)
    if (measured.has(entry.tool)) problems.push(`tool ${entry.tool} is both measured and listed N/A`)
    if (blocking.has(entry.tool)) problems.push(`tool ${entry.tool} is both blocking-separate and listed N/A`)
    if (!registered.has(entry.tool)) problems.push(`N/A entry names unregistered tool ${entry.tool}`)
    na.set(entry.tool, entry.reason)
  }
  for (const tool of measured) {
    if (!registered.has(tool)) problems.push(`measured tool ${tool} is not registered`)
    if (blocking.has(tool)) problems.push(`tool ${tool} is both measured in the call SLO and reported as blocking-separate`)
  }
  for (const tool of blocking) {
    if (!registered.has(tool)) problems.push(`blocking tool ${tool} is not registered`)
  }
  for (const tool of [...registered].sort()) {
    const count = (measured.has(tool) ? 1 : 0) + (blocking.has(tool) ? 1 : 0) + (na.has(tool) ? 1 : 0)
    if (count === 0) problems.push(`registered tool ${tool} has no measured row and no N/A entry with a reason`)
    if (count > 1) problems.push(`registered tool ${tool} is accounted for ${count} times`)
  }
  if (rows.length === 0) problems.push('no measured rows were recorded')

  const registeredViewSet = new Set(registeredViews)
  const measuredViewRows = rows.filter((row) => row.tool === 'tower_script' && typeof row.view === 'string' && row.view.length > 0)
  const measuredViews = new Set(measuredViewRows.map((row) => row.view))
  const naViews = new Set()
  for (const entry of viewNa) {
    if (!entry || typeof entry.view !== 'string' || entry.view.trim().length === 0 || typeof entry.reason !== 'string' || entry.reason.trim().length === 0) {
      problems.push(`N/A view entry needs a view name and a non-empty reason: ${JSON.stringify(entry)}`)
      continue
    }
    if (naViews.has(entry.view)) problems.push(`view ${entry.view} has more than one N/A entry`)
    if (measuredViews.has(entry.view)) problems.push(`view ${entry.view} is both measured and listed N/A`)
    if (registeredViewSet.has(entry.view)) {
      problems.push(`declared tower_script read concern ${entry.view} is listed N/A; only an explicit validated internal-only declaration may exempt a declared view`)
    }
    naViews.add(entry.view)
  }

  const surface = inspectViewSurface({ views: registeredViews, routedViews, internalOnly: internalOnlyViews })
  problems.push(...surface.problems)
  const routesByView = new Map()
  const internalByView = new Map()
  for (const decision of surface.decisions) {
    if (decision.kind === 'production') routesByView.set(decision.view, decision.routes)
    else if (decision.kind === 'internal') internalByView.set(decision.view, decision.reason)
  }
  for (const row of measuredViewRows) {
    const view = row.view
    if (typeof view !== 'string') continue
    if (!registeredViewSet.has(view)) {
      problems.push(`measured tower_script read concern ${view} is not registered`)
      continue
    }
    if (internalByView.has(view)) {
      problems.push(`measured tower_script read concern ${view} is declared internal-only and must not have a public benchmark row`)
      continue
    }
    const routes = routesByView.get(view)
    // An unreachable/undispatched declared view is already named by surface.problems.
    if (!routes) continue
    if (typeof row.method !== 'string' || row.method.trim().length === 0) {
      problems.push(`measured tower_script read concern ${view} row ${row.variant ?? '?'} must record the facade method it invoked`)
      continue
    }
    if (!routes.some((route) => route.method === row.method)) {
      problems.push(
        `measured tower_script read concern ${view} uses method ${row.method}, which is not a production tower_script route for that view (expected one of ${routes.map((route) => route.method).join(', ')})`,
      )
    }
  }
  for (const decision of surface.decisions) {
    if (decision.kind !== 'production') continue
    if (!measuredViews.has(decision.view)) {
      problems.push(
        `production tower_script read concern ${decision.view} has no measured benchmark route row (expected via ${decision.routes.map((route) => route.method).join(' or ')})`,
      )
    }
  }
  return problems
}

/**
 * Build the coverage block embedded in the report.
 */
export function coverageSummary({ registeredTools, rows, blockingRows, naTools, registeredViews, viewNa, internalOnlyViews, routedViews }) {
  const problems = coverageProblems({ registeredTools, rows, blockingRows, naTools, registeredViews, viewNa, internalOnlyViews, routedViews })
  const measuredTools = [...new Set(rows.map((row) => row.tool))].sort()
  const blockingTools = [...new Set(blockingRows.map((row) => row.tool))].sort()
  const measuredViews = [...new Set(rows.filter((row) => row.tool === 'tower_script' && row.view).map((row) => row.view))].sort()
  const internalOnly = (Array.isArray(internalOnlyViews) ? internalOnlyViews : [])
    .filter((entry) => entry && typeof entry.view === 'string' && typeof entry.reason === 'string')
    .map(({ view, reason }) => ({ view, reason }))
    .sort((a, b) => a.view.localeCompare(b.view))
  return {
    registeredTools: [...new Set(registeredTools)].sort(),
    measuredTools,
    blockingTools,
    na: naTools.map(({ tool, reason }) => ({ tool, reason })).sort((a, b) => a.tool.localeCompare(b.tool)),
    inspectViews: {
      registered: [...new Set(registeredViews)].sort(),
      measured: measuredViews,
      internalOnly,
      na: viewNa.map(({ view, reason }) => ({ view, reason })),
    },
    problems,
  }
}

/**
 * Assemble the full JSON report document from already-measured parts.
 */
export function buildReport({ meta, fixtures, rows, blocking = [], slowDisk = null, coverage }) {
  if (!meta || typeof meta !== 'object') throw new TypeError('report meta is required')
  if (!Array.isArray(fixtures) || !Array.isArray(rows) || !Array.isArray(blocking)) {
    throw new TypeError('report fixtures, rows and blocking must be arrays')
  }
  if (!coverage || typeof coverage !== 'object') throw new TypeError('report coverage is required')
  const runnerClass = meta.runner?.runnerClass ?? (typeof meta.runnerClass === 'string' ? meta.runnerClass : null)
  const stamp = (row) => {
    if (!runnerClass || row === null || typeof row !== 'object') return row
    if (row.runnerClass !== undefined && row.runnerClass !== runnerClass) {
      throw new TypeError(`report row ${rowKey(row)} names runnerClass ${JSON.stringify(row.runnerClass)} but report meta names ${JSON.stringify(runnerClass)}`)
    }
    return row.runnerClass === runnerClass ? row : { ...row, runnerClass }
  }
  return {
    schema: REPORT_SCHEMA,
    version: REPORT_VERSION,
    meta: { harnessVersion: HARNESS_VERSION, fixtureVersion: meta.fixtureVersion ?? null, ...meta },
    fixtures: clone(fixtures),
    rows: clone(rows).map(stamp),
    blocking: clone(blocking).map(stamp),
    slowDisk: slowDisk === null ? null : clone(slowDisk),
    coverage: clone(coverage),
  }
}

function flagLabel(row, name) {
  if (!row.flags?.[name]) return 'no'
  return `yes (${row.flagCounts?.[name] ?? '?'}/${row.calls})`
}

function escapeCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function table(headers, rows) {
  const lines = [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`]
  for (const cells of rows) lines.push(`| ${cells.map(escapeCell).join(' | ')} |`)
  return lines.join('\n')
}

function callTable(rows) {
  return table(
    ['Fixture', 'Tool', 'View', 'Variant', 'Calls', 'p50 ms', 'p95 ms', 'p99 ms', 'min ms', 'max ms', 'truncated', 'degraded', 'budget-exceeded'],
    rows.map((row) => [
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
      flagLabel(row, 'truncated'),
      flagLabel(row, 'degraded'),
      flagLabel(row, 'budgetExceeded'),
    ]),
  )
}

/**
 * Render the JSON report as human-readable Markdown. Every value comes from the
 * report object, so JSON and Markdown cannot disagree.
 * @param {any} report
 * @returns {string}
 */
export function renderMarkdown(report) {
  const lines = []
  lines.push('# Tower tool-latency benchmark (#347)')
  lines.push('')
  lines.push('Developer-only measurement report. Latencies are measured `durationMs` samples from the real registered Tower handlers with `diagnostics.timing` enabled; nothing is estimated or post-processed. No separate blocking wait tool exists in 3.0: blocking waits were removed (ADR 0025), so there are no blocking cases outside the call SLO rows.')
  lines.push('')
  lines.push('## Metadata (not baseline data)')
  lines.push('')
  const meta = report.meta ?? {}
  const params = meta.parameters ?? {}
  const runner = meta.runner ?? null
  const runnerImage = runner?.image ? `${runner.image.id ?? runner.image.label ?? 'recorded'}${runner.image.version ? ` (${runner.image.version})` : ''}` : '—'
  const runnerCpu = runner?.cpu
    ? `${runner.cpu.model ?? 'unknown model'} × ${runner.cpu.count ?? '?'}${runner.cpu.totalMemoryBytes ? `, ${Math.round(runner.cpu.totalMemoryBytes / (1024 * 1024))} MiB` : ''}`
    : '—'
  const runnerLoad = runner?.load
    ? `${runner.load.oneMinute} / ${runner.load.fiveMinutes} / ${runner.load.fifteenMinutes}`
    : '— (not exposed on this OS)'
  const calibration = meta.calibration
  const referenceText = isValidReferenceRecord(calibration)
    ? `${calibration.medianMs} ms median (${calibration.workload}, delay ${calibration.delayMs ?? '—'} ms)`
    : '—'
  lines.push(
    table(
      ['Field', 'Value'],
      [
        ['Generated at', meta.generatedAt ?? '—'],
        ['Report schema', `${report.schema} v${report.version}`],
        ['Harness version', meta.harnessVersion ?? '—'],
        ['Fixture version', meta.fixtureVersion ?? '—'],
        ['Source commit', meta.source?.commit ?? '—'],
        ['Source dirty', meta.source?.dirty === true ? 'yes' : 'no'],
        ['Runner class', runner?.runnerClass ?? meta.runnerClass ?? '— (unprovenanced)'],
        ['Runner provider', runner?.provider ?? '—'],
        ['Runner label', runner?.label ?? '—'],
        ['Runner image', runnerImage],
        ['Runner CPU / memory', runnerCpu],
        ['Runner load average (1/5/15 min)', runnerLoad],
        ['Runner reference sample', referenceText],
        ['Node', runner?.node ?? meta.environment?.node ?? '—'],
        ['Platform', runner?.os ?? meta.environment?.platform ?? '—'],
        ['Arch', runner?.arch ?? meta.environment?.arch ?? '—'],
        ['Fixtures selected', (params.fixtures ?? []).join(', ') || '—'],
        ['Repetitions (measured calls per row)', params.repetitions ?? '—'],
        ['Warm-up calls per row (discarded)', params.warmup ?? '—'],
        ['Slow-disk delay (ms per wrapped I/O)', params.slowDiskDelayMs ?? '—'],
        ['Quantile rule', params.quantileMethod ?? QUANTILE_METHOD],
        ['Timing source', params.timingEnvelope ?? 'diagnostics.timing'],
        ['Sample field', params.sample ?? '—'],
      ],
    ),
  )
  lines.push('')
  lines.push('## Fixtures')
  lines.push('')
  lines.push('### Declared shapes and exact sizes')
  lines.push('')
  lines.push(
    table(
      ['Fixture', 'Missions', 'Tasks/mission', 'Total tasks', 'Active worktrees', 'Merged', 'Completed', 'Planned', 'Roster entries', 'Review rounds', 'Review findings', 'Injected activity lines', 'Diff files', 'Diff bytes/file', 'Diff added bytes', 'Injection delay ms'],
      report.fixtures.map((fixture) => {
        const shape = fixture.shape
        return [
          fixture.id,
          shape.missions,
          shape.tasksPerMission,
          shape.totalTasks,
          shape.activeWorktrees,
          shape.mergedMissions,
          shape.completedMissions,
          shape.plannedMissions,
          shape.rosterEntries,
          shape.reviewRounds,
          shape.reviewFindings,
          shape.activityLines,
          shape.diff.files,
          shape.diff.bytesPerFile,
          shape.diff.addedBytes,
          shape.injection ? shape.injection.delayMs : '—',
        ]
      }),
    ),
  )
  lines.push('')
  lines.push('### Built repositories (actual sizes recorded from the temporary fixture)')
  lines.push('')
  lines.push(
    table(
      ['Fixture', 'state.json bytes', 'Activity bytes', 'Activity lines total', 'Tasks', 'Reviews', 'Stored review findings', 'Roster entries', 'Linked worktrees', 'Base commit', 'Diff branch tip', 'Diff added bytes'],
      report.fixtures.map((fixture) => {
        const actual = fixture.actual
        return [
          fixture.id,
          actual.stateBytes,
          actual.activityBytes,
          actual.activityLinesTotal,
          actual.tasks,
          actual.reviews,
          actual.reviewFindings,
          actual.rosterEntries,
          actual.linkedWorktrees,
          actual.baseCommit,
          actual.diffBranchTip,
          actual.diffAddedBytes,
        ]
      }),
    ),
  )
  lines.push('')
  lines.push('## Call SLO rows')
  lines.push('')
  lines.push(`Quantile rule: **${params.quantileMethod ?? QUANTILE_METHOD}** — sort the measured samples ascending, rank = ceil(q / 100 × n), take the sample at that 1-based rank. Stats are milliseconds as measured by the #271 timing envelope. Flags show whether any measured call in the row returned that condition, with the count over calls.`)
  lines.push('')
  lines.push(report.rows.length > 0 ? callTable(report.rows) : '_No measured rows._')
  lines.push('')
  lines.push('## Blocking tools (excluded from the call SLO)')
  lines.push('')
  lines.push(report.blocking.length > 0
    ? 'Tools that intentionally block are sampled separately and never aggregated into the call SLO rows above.'
    : 'None. ADR 0025 removed the 2.x polling wait tool; no registered tool is intentionally blocking, so this section is empty.')
  lines.push('')
  lines.push(report.blocking.length > 0 ? callTable(report.blocking) : '_No blocking tools._')
  lines.push('')
  lines.push('## Slow-disk injection self-check')
  lines.push('')
  if (report.slowDisk) {
    const check = report.slowDisk
    lines.push(
      table(
        ['Field', 'Value'],
        [
          ['Fixture', check.fixture ?? 'injected-slow-disk'],
          ['Seam', check.seam ?? '—'],
          ['Result', check.ok ? 'PASS' : 'FAIL'],
          ['Reason', check.reason ?? '—'],
          ['Configured delay ms per I/O', check.delayMs],
          ['Wrapped StorePort hits', check.hits],
          ['Minimum hits per injected probe', check.minHitsPerProbe ?? '—'],
          ['Measured in-shim delay ms (all probes)', check.measuredDelayMs ?? '—'],
          ['Nominal delay ms (configured × hits)', check.nominalDelayMs ?? '—'],
          ['Required minimum measured delay ms', check.requiredMeasuredDelayMs ?? '—'],
          ['Probe samples (envelope ms / hits / in-shim ms)', (check.injectedSamples ?? []).map((sample) => `${sample.durationMs} / ${sample.hits} / ${sample.delayedMs}`).join('; ') || '—'],
        ],
      ),
    )
  } else {
    lines.push('_The injected-slow-disk fixture was not selected in this run, so no injection self-check ran._')
  }
  lines.push('')
  lines.push('## Coverage')
  lines.push('')
  const coverage = report.coverage ?? {}
  lines.push(`- Registered tower tools (${(coverage.registeredTools ?? []).length}): ${(coverage.registeredTools ?? []).map((name) => `\`${name}\``).join(', ')}`)
  lines.push(`- Measured in the call SLO (${(coverage.measuredTools ?? []).length}): ${(coverage.measuredTools ?? []).map((name) => `\`${name}\``).join(', ') || '—'}`)
  lines.push(`- Reported separately as intentionally blocking (${(coverage.blockingTools ?? []).length}): ${(coverage.blockingTools ?? []).map((name) => `\`${name}\``).join(', ') || '—'}`)
  if (Array.isArray(coverage.problems) && coverage.problems.length > 0) {
    lines.push(`- Coverage problems: ${coverage.problems.map((problem) => escapeCell(problem)).join('; ')}`)
  }
  lines.push('')
  lines.push('### Tools not measured (N/A)')
  lines.push('')
  lines.push(
    (coverage.na ?? []).length > 0
      ? table(['Tool', 'Reason'], coverage.na.map((entry) => [entry.tool, entry.reason]))
      : '_None._',
  )
  lines.push('')
  lines.push('### tower_script read concerns')
  lines.push('')
  const views = coverage.inspectViews ?? {}
  const internalOnlyViews = views.internalOnly ?? []
  lines.push(`- Registered views (${(views.registered ?? []).length}): ${(views.registered ?? []).map((view) => `\`${view}\``).join(', ') || '—'}`)
  lines.push(`- Measured views (${(views.measured ?? []).length}): ${(views.measured ?? []).map((view) => `\`${view}\``).join(', ') || '—'}`)
  lines.push(`- Internal-only declared views (${internalOnlyViews.length}): ${internalOnlyViews.map((entry) => `\`${entry.view}\` (${entry.reason})`).join('; ') || '—'}`)
  lines.push('')
  lines.push(
    (views.na ?? []).length > 0
      ? table(['View', 'Reason'], views.na.map((entry) => [entry.view, entry.reason]))
      : '_No undeclared view is N/A._',
  )
  lines.push('')
  if (internalOnlyViews.length > 0) {
    lines.push('### Internal-only declared views')
    lines.push('')
    lines.push(table(['View', 'Reason'], internalOnlyViews.map((entry) => [entry.view, entry.reason])))
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

/**
 * Serialize the full report as pretty JSON.
 */
export function serializeReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`
}

function requireRowShape(row, where) {
  if (!row || typeof row !== 'object') throw new Error(`${where}: row is not an object`)
  if (typeof row.fixture !== 'string' || typeof row.tool !== 'string' || typeof row.variant !== 'string') {
    throw new Error(`${where}: row needs string fixture, tool and variant`)
  }
  if (!Number.isInteger(row.calls) || row.calls <= 0) throw new Error(`${where}: row calls must be a positive integer`)
  if (!row.stats || typeof row.stats !== 'object' || !['p50', 'p95', 'p99'].every((key) => typeof row.stats[key] === 'number')) {
    throw new Error(`${where}: row needs numeric p50/p95/p99 stats`)
  }
  if (!Array.isArray(row.samplesMs) || row.samplesMs.length !== row.calls) {
    throw new Error(`${where}: row samplesMs must hold exactly one measured sample per call`)
  }
  for (const name of FLAG_NAMES) {
    if (typeof row.flags?.[name] !== 'boolean') throw new Error(`${where}: row flags.${name} must be boolean`)
  }
  if (row.referenceMs !== undefined) {
    if (typeof row.referenceMs !== 'number' || !Number.isFinite(row.referenceMs) || row.referenceMs <= 0) {
      throw new Error(`${where}: row referenceMs must be a finite positive number of milliseconds when present`)
    }
  }
  if (row.runnerClass !== undefined && row.runnerClass !== null && (typeof row.runnerClass !== 'string' || row.runnerClass.trim().length === 0)) {
    throw new Error(`${where}: row runnerClass must be a non-empty string when present`)
  }
}

function validateCaptureRows(rows, runnerClass, where) {
  const seen = new Set()
  for (const [index, row] of rows.entries()) {
    requireRowShape(row, `${where}[${index}]`)
    if (typeof row.runnerClass !== 'string' || row.runnerClass.trim().length === 0) {
      throw new Error(`${where}[${index}] has no runnerClass provenance; mixed-host baseline rows cannot be silently committed`)
    }
    if (row.runnerClass !== runnerClass) {
      throw new Error(
        `${where}[${index}] names runnerClass ${JSON.stringify(row.runnerClass)} but the capture provenance names ${JSON.stringify(runnerClass)}; mixed-host baseline rows cannot be silently committed`,
      )
    }
    const key = rowKey(row)
    if (seen.has(key)) throw new Error(`${where} contains duplicate row ${key}`)
    seen.add(key)
  }
}

function resolveReportRunner(report) {
  const meta = isPlainObject(report?.meta) ? report.meta : null
  if (!meta) return { runner: null, runnerClass: null, problems: [] }
  if (meta.runner !== undefined && meta.runner !== null) {
    const problems = validateRunnerContext(meta.runner)
    if (problems.length > 0) return { runner: null, runnerClass: null, problems: problems.map((problem) => `report meta.runner: ${problem}`) }
    if (meta.runnerClass !== undefined && meta.runnerClass !== meta.runner.runnerClass) {
      return {
        runner: meta.runner,
        runnerClass: meta.runner.runnerClass,
        problems: [`report meta.runnerClass ${JSON.stringify(meta.runnerClass)} disagrees with meta.runner.runnerClass ${JSON.stringify(meta.runner.runnerClass)}`],
      }
    }
    return { runner: meta.runner, runnerClass: meta.runner.runnerClass, problems: [] }
  }
  if (typeof meta.runnerClass === 'string' && meta.runnerClass.trim().length > 0) {
    const minimal = { runnerClass: meta.runnerClass.trim(), os: meta.environment?.platform ?? 'unknown', label: meta.runnerLabel ?? 'unlabelled' }
    return { runner: minimal, runnerClass: minimal.runnerClass, problems: [] }
  }
  return { runner: null, runnerClass: null, problems: [] }
}

function measurementFromReport(report) {
  const meta = report.meta
  const params = meta.parameters
  const calibration = isValidReferenceRecord(meta.calibration)
    ? {
        workload: meta.calibration.workload,
        delayMs: meta.calibration.delayMs ?? null,
        nominalMs: REFERENCE_NOMINAL_MS,
        medianMs: meta.calibration.medianMs,
        observedMedianMs: meta.calibration.medianMs,
        samplesMs: Array.isArray(meta.calibration.samplesMs) ? [...meta.calibration.samplesMs] : null,
      }
    : null
  return {
    repetitions: params.repetitions ?? null,
    warmup: params.warmup ?? null,
    slowDiskDelayMs: params.slowDiskDelayMs ?? null,
    quantileMethod: params.quantileMethod ?? QUANTILE_METHOD,
    timingEnvelope: params.timingEnvelope ?? 'diagnostics.timing',
    sample: params.sample ?? ENVELOPE_SAMPLE_FIELD,
    fixtures: [...(params.fixtures ?? [])],
    reference: calibration,
  }
}

function provenanceFromReport(report, runner) {
  return {
    harnessVersion: report.meta.harnessVersion ?? null,
    fixtureVersion: report.meta.fixtureVersion ?? null,
    sourceCommit: report.meta.source?.commit ?? null,
    sourceDirty: report.meta.source?.dirty === true,
    runnerClass: runner.runnerClass,
    runner: clone(runner),
  }
}

function taggedRows(report, runnerClass, where) {
  return clone(report.rows).map((row, index) => {
    if (row.runnerClass !== undefined && row.runnerClass !== runnerClass) {
      throw new Error(
        `cannot build a baseline: ${where}[${index}] names runnerClass ${JSON.stringify(row.runnerClass)} but the report runner is ${JSON.stringify(runnerClass)}; mixed-host rows cannot be committed`,
      )
    }
    return { ...row, runnerClass }
  })
}

/**
 * Build one coherent baseline capture from a full report. Volatile timestamps
 * (generatedAt) stay in the report only. Runner provenance (class, label,
 * image, CPU/load context) and the reference calibration are committed
 * because a wall-clock baseline is only meaningful for its runner class.
 * @param {any} report
 */
export function toBaseline(report) {
  if (!report || report.schema !== REPORT_SCHEMA || report.version !== REPORT_VERSION) {
    throw new Error(`cannot build a baseline from an unknown report (expected ${REPORT_SCHEMA} v${REPORT_VERSION})`)
  }
  if (!Array.isArray(report.fixtures) || !Array.isArray(report.rows) || !Array.isArray(report.blocking)) {
    throw new Error('cannot build a baseline: report fixtures, rows and blocking must be arrays')
  }
  for (const [index, row] of report.rows.entries()) requireRowShape(row, `rows[${index}]`)
  for (const [index, row] of report.blocking.entries()) requireRowShape(row, `blocking[${index}]`)
  if (!report.meta || typeof report.meta !== 'object' || !report.meta.parameters) {
    throw new Error('cannot build a baseline: report meta.parameters is required')
  }
  const resolved = resolveReportRunner(report)
  if (resolved.problems.length > 0) throw new Error(`cannot build a baseline: ${resolved.problems.join('; ')}`)
  if (!resolved.runner) {
    throw new Error('cannot build a baseline without runner provenance: report meta.runner is required so a wall-clock baseline names its measurement environment')
  }
  const runnerClass = resolved.runnerClass
  const baseline = {
    schema: BASELINE_SCHEMA,
    version: BASELINE_VERSION,
    provenance: provenanceFromReport(report, resolved.runner),
    measurement: measurementFromReport(report),
    fixtures: clone(report.fixtures),
    rows: taggedRows(report, runnerClass, 'report rows'),
    blocking: [],
    slowDisk: report.slowDisk == null ? null : clone(report.slowDisk),
    coverage: clone(report.coverage),
  }
  if (report.blocking.length > 0) baseline.blocking = taggedRows({ rows: report.blocking }, runnerClass, 'report blocking')
  return baseline
}

/** Serialize a report as the committed-format baseline JSON text. */
export function serializeBaseline(report) {
  return `${JSON.stringify(toBaseline(report), null, 2)}\n`
}

/**
 * Extract one capture block from a baseline document, for a multi-class
 * baseline whose additionalCaptures array stores other runner classes.
 * @param {any} baseline
 */
export function captureFromBaseline(baseline) {
  if (!isPlainObject(baseline) || baseline.schema !== BASELINE_SCHEMA || baseline.version !== BASELINE_VERSION) {
    throw new Error(`cannot extract a capture from a baseline that is not ${BASELINE_SCHEMA} v${BASELINE_VERSION}`)
  }
  if (!isPlainObject(baseline.provenance) || !isPlainObject(baseline.provenance.runner)) {
    throw new Error('cannot extract a capture from a baseline without runner provenance')
  }
  return {
    runnerClass: baseline.provenance.runner.runnerClass,
    provenance: clone(baseline.provenance),
    measurement: clone(baseline.measurement),
    fixtures: clone(baseline.fixtures),
    rows: clone(baseline.rows),
    blocking: clone(baseline.blocking),
    slowDisk: baseline.slowDisk == null ? null : clone(baseline.slowDisk),
    coverage: clone(baseline.coverage),
  }
}

/**
 * Combine the primary baseline with additional captures from other runner
 * classes. Each capture is coherent on its own class; mixing rows within one
 * capture is rejected by parseBaseline/toBaseline.
 * @param {any} primary
 * @param {any[]} captures
 */
export function withAdditionalCaptures(primary, captures) {
  if (!Array.isArray(captures) || captures.length === 0) return primary
  const classes = new Set([primary?.provenance?.runner?.runnerClass])
  for (const capture of captures) {
    const cls = capture?.runnerClass ?? capture?.provenance?.runner?.runnerClass
    if (!cls || classes.has(cls)) throw new Error(`additional baseline capture has a missing or duplicate runner class ${JSON.stringify(cls)}`)
    classes.add(cls)
  }
  return { ...primary, additionalCaptures: captures.map((capture) => clone(capture)) }
}

function validateCaptureProvenance(capture, where) {
  const provenance = capture?.provenance
  if (!isPlainObject(provenance)) throw new Error(`${where}: provenance must be an object`)
  if (!isPlainObject(provenance.runner)) {
    throw new Error(`${where}: provenance.runner is required so every baseline row names one coherent measurement environment`)
  }
  const problems = validateRunnerContext(provenance.runner)
  if (problems.length > 0) throw new Error(`${where}: provenance.runner is invalid: ${problems.join('; ')}`)
  const runnerClass = provenance.runner.runnerClass
  if (provenance.runnerClass !== undefined && provenance.runnerClass !== runnerClass) {
    throw new Error(`${where}: provenance.runnerClass ${JSON.stringify(provenance.runnerClass)} disagrees with provenance.runner.runnerClass ${JSON.stringify(runnerClass)}`)
  }
  if (capture.runnerClass !== undefined && capture.runnerClass !== runnerClass) {
    throw new Error(`${where}: runnerClass ${JSON.stringify(capture.runnerClass)} disagrees with provenance.runner.runnerClass ${JSON.stringify(runnerClass)}`)
  }
  return runnerClass
}

/**
 * Validate the measurement block of one capture (#417/R467). Every capture,
 * including each additional runner-class capture, must carry its own complete
 * measurement configuration so the gate can validate a report against the
 * matched class instead of the primary capture's configuration. The reference
 * must be present and either null (a capture predating per-row references) or
 * a valid measured reference record.
 * @param {any} measurement
 * @param {string} where
 */
function validateBaselineMeasurement(measurement, where) {
  if (!isPlainObject(measurement)) throw new Error(`${where} must be an object`)
  const count = (field, min) => {
    const value = measurement[field]
    if (!Number.isInteger(value) || value < min) {
      throw new Error(`${where}.${field} must be ${min === 0 ? 'a non-negative' : 'a positive'} integer (got ${JSON.stringify(value)})`)
    }
  }
  count('repetitions', 1)
  count('warmup', 0)
  const slowDiskDelayMs = measurement.slowDiskDelayMs
  if (typeof slowDiskDelayMs !== 'number' || !Number.isFinite(slowDiskDelayMs) || slowDiskDelayMs < 0) {
    throw new Error(`${where}.slowDiskDelayMs must be a finite non-negative number (got ${JSON.stringify(slowDiskDelayMs)})`)
  }
  for (const field of ['quantileMethod', 'timingEnvelope', 'sample']) {
    if (typeof measurement[field] !== 'string' || measurement[field].trim().length === 0) {
      throw new Error(`${where}.${field} must be a non-empty string`)
    }
  }
  if (!Array.isArray(measurement.fixtures) || measurement.fixtures.length === 0) {
    throw new Error(`${where}.fixtures must be a non-empty array of fixture names`)
  }
  const seen = new Set()
  for (const fixture of measurement.fixtures) {
    if (typeof fixture !== 'string' || fixture.trim().length === 0) {
      throw new Error(`${where}.fixtures must contain only non-empty fixture names`)
    }
    if (seen.has(fixture)) throw new Error(`${where}.fixtures lists fixture ${JSON.stringify(fixture)} more than once`)
    seen.add(fixture)
  }
  if (!Object.hasOwn(measurement, 'reference')) {
    throw new Error(`${where}.reference is required (a measured reference record or null)`)
  }
  if (measurement.reference !== null && !isValidReferenceRecord(measurement.reference)) {
    throw new Error(`${where}.reference must be a measured reference record ({ workload, medianMs, ... }) or null`)
  }
}

/**
 * Parse and validate committed-format baseline JSON text. Throws a descriptive
 * error for non-JSON, a foreign schema/version, a malformed row, missing runner
 * provenance or rows whose runner class disagrees with the capture (a
 * mixed-host splice cannot be committed silently).
 * @param {string} text
 */
export function parseBaseline(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`baseline is not valid JSON: ${error?.message ?? error}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('baseline must be a JSON object')
  if (parsed.schema !== BASELINE_SCHEMA) {
    throw new Error(`baseline schema must be ${BASELINE_SCHEMA} (got ${JSON.stringify(parsed.schema)})`)
  }
  if (parsed.version !== BASELINE_VERSION) {
    throw new Error(`baseline version must be ${BASELINE_VERSION} (got ${JSON.stringify(parsed.version)})`)
  }
  for (const key of ['provenance', 'measurement', 'fixtures', 'rows', 'blocking', 'coverage']) {
    if (!Object.hasOwn(parsed, key)) throw new Error(`baseline is missing ${key}`)
  }
  if (!Array.isArray(parsed.fixtures) || !Array.isArray(parsed.rows) || !Array.isArray(parsed.blocking)) {
    throw new Error('baseline fixtures, rows and blocking must be arrays')
  }
  if (parsed.rows.length === 0) throw new Error('baseline has no recorded call-SLO rows')
  if (isPlainObject(parsed.measurement) && Object.hasOwn(parsed.measurement, 'generatedAt')) {
    throw new Error('baseline must not carry volatile generatedAt data')
  }
  validateBaselineMeasurement(parsed.measurement, 'baseline measurement')
  if (!parsed.coverage || typeof parsed.coverage !== 'object') throw new Error('baseline coverage must be an object')
  const runnerClass = validateCaptureProvenance(parsed, 'baseline')
  validateCaptureRows(parsed.rows, runnerClass, 'baseline rows')
  for (const [index, row] of parsed.blocking.entries()) {
    requireRowShape(row, `baseline blocking[${index}]`)
    if (typeof row.runnerClass !== 'string' || row.runnerClass !== runnerClass) {
      throw new Error(`baseline blocking[${index}] has runnerClass ${JSON.stringify(row.runnerClass)} that disagrees with capture provenance ${JSON.stringify(runnerClass)}; mixed-host baseline rows cannot be silently committed`)
    }
  }
  if (Object.hasOwn(parsed, 'generatedAt') || Object.hasOwn(parsed.provenance, 'generatedAt')) {
    throw new Error('baseline must not carry volatile generatedAt data')
  }
  if (Object.hasOwn(parsed, 'additionalCaptures')) {
    if (!Array.isArray(parsed.additionalCaptures)) throw new Error('baseline additionalCaptures must be an array when present')
    const classes = new Set([runnerClass])
    parsed.additionalCaptures.forEach((capture, index) => {
      const where = `baseline additionalCaptures[${index}]`
      if (!isPlainObject(capture)) throw new Error(`${where} must be an object`)
      for (const key of ['provenance', 'measurement', 'fixtures', 'rows', 'blocking', 'coverage']) {
        if (!Object.hasOwn(capture, key)) throw new Error(`${where} is missing ${key}`)
      }
      const captureClass = validateCaptureProvenance(capture, where)
      if (classes.has(captureClass)) throw new Error(`${where}: runner class ${JSON.stringify(captureClass)} is recorded more than once`)
      classes.add(captureClass)
      validateBaselineMeasurement(capture.measurement, `${where}.measurement`)
      if (!Array.isArray(capture.fixtures) || !Array.isArray(capture.rows) || !Array.isArray(capture.blocking)) {
        throw new Error(`${where}: fixtures, rows and blocking must be arrays`)
      }
      if (!isPlainObject(capture.coverage)) throw new Error(`${where}: coverage must be an object`)
      if (capture.rows.length === 0) throw new Error(`${where}: rows must not be empty`)
      validateCaptureRows(capture.rows, captureClass, `${where}.rows`)
      for (const [rowIndex, row] of capture.blocking.entries()) {
        requireRowShape(row, `${where}.blocking[${rowIndex}]`)
        if (row.runnerClass !== captureClass) {
          throw new Error(`${where}.blocking[${rowIndex}] runnerClass disagrees with capture provenance ${JSON.stringify(captureClass)}; mixed-host baseline rows cannot be silently committed`)
        }
      }
      if (Object.hasOwn(capture, 'generatedAt') || Object.hasOwn(capture.measurement, 'generatedAt') || Object.hasOwn(capture.provenance, 'generatedAt')) {
        throw new Error(`${where} must not carry volatile generatedAt data`)
      }
    })
  }
  return parsed
}
