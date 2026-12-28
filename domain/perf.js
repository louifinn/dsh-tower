// Pure latency-report helpers for #348 (perf config, doctor latency row, CI gate).
//
// Nothing here reads a clock, touches the filesystem or measures anything: the
// #347 harness is the measurement oracle and writes the report, and this module
// only describes how to read a recorded report honestly. The gate's comparison
// logic lives in `scripts/lib/perf-gate.mjs`; the doctor row that consumes this
// summary lives in `host/doctor-perf.js`.

export const BENCH_REPORT_SCHEMA = 'dsh-tower.bench-tools.report'
export const BENCH_REPORT_VERSION = 1

/** File name of the latest recorded full report inside the Tower state directory. */
export const PERF_LATEST_FILENAME = 'perf-latest.json'

// The doctor never parses an unbounded file: the full report carries every raw
// sample, so a 512 KiB cap comfortably covers the six-fixture matrix (even at
// the default 15 repetitions) while refusing an accidental or hostile blob.
export const PERF_REPORT_MAX_BYTES = 512 * 1024

// Bounded advisory output: at most this many worst offenders are named with
// their measured p99, and the whole detail string stays within this many chars.
export const PERF_WORST_LIMIT = 3
export const PERF_DETAIL_MAX_CHARS = 600
const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate one measured call-SLO row as far as the latency report needs it.
 * @param {any} row
 * @param {string} where
 * @returns {{ fixture: string, tool: string, view: string | null, variant: string, calls: number, p99Ms: number }}
 */
function readRow(row, where) {
  if (!isPlainObject(row)) throw new TypeError(`${where} must be an object`)
  for (const field of ['fixture', 'tool', 'variant']) {
    if (typeof row[field] !== 'string' || row[field].trim().length === 0) {
      throw new TypeError(`${where}.${field} must be a non-empty string`)
    }
  }
  if (row.view !== null && row.view !== undefined && (typeof row.view !== 'string' || row.view.trim().length === 0)) {
    throw new TypeError(`${where}.view must be a non-empty string or null`)
  }
  if (!Number.isInteger(row.calls) || row.calls <= 0) {
    throw new TypeError(`${where}.calls must be a positive integer`)
  }
  const p99 = row.stats?.p99
  if (typeof p99 !== 'number' || !Number.isFinite(p99) || p99 < 0) {
    throw new TypeError(`${where}.stats.p99 must be a finite non-negative number of milliseconds`)
  }
  return {
    fixture: row.fixture,
    tool: row.tool,
    view: row.view ?? null,
    variant: row.variant,
    calls: row.calls,
    p99Ms: p99,
  }
}

/** Stable human label for one measured row. */
export function perfRowLabel(row) {
  const view = row.view ? `[${row.view}]` : ''
  return `${row.tool}${view} on ${row.fixture} (${row.variant})`
}

/**
 * Summarize the latest recorded #347 benchmark report against the SLO targets.
 *
 * The synchronous call SLO target is advisory here: every call-SLO row whose
 * measured p99 is above it is listed as an offender (`warn`), otherwise the
 * measurements pass. A report only earns that passing status when it also has
 * usable provenance: a full 40-character git commit in `meta.source.commit`
 * (what the #347 harness records from `git rev-parse HEAD`, or null when it
 * cannot read one) and an ISO-8601 date-time in `meta.generatedAt`. A report
 * missing `meta` or either provenance value is never a pass, even when every
 * measured row is under target: its `sync.status` is `warn` and `provenance`
 * names what is missing (R369 F292-1). The async acceptance target is reported
 * as not applicable because the #347 harness records synchronous call-SLO rows
 * only and measures no asynchronous tool (including after 2.13.0 added opt-in
 * async tools); it is never fabricated into a pass. Throws
 * a descriptive TypeError when the document is not a valid report, so callers
 * can report a malformed file honestly instead of guessing.
 *
 * @param {any} report
 * @param {{ syncP99TargetMs: number, asyncAcceptanceP99TargetMs: number }} targets
 */
export function summarizeBenchReport(report, targets) {
  if (!isPlainObject(report)) throw new TypeError('benchmark report must be a JSON object')
  if (report.schema !== BENCH_REPORT_SCHEMA) {
    throw new TypeError(`benchmark report schema must be ${BENCH_REPORT_SCHEMA} (got ${JSON.stringify(report.schema)})`)
  }
  if (report.version !== BENCH_REPORT_VERSION) {
    throw new TypeError(`benchmark report version must be ${BENCH_REPORT_VERSION} (got ${JSON.stringify(report.version)})`)
  }
  if (!Array.isArray(report.rows) || report.rows.length === 0) {
    throw new TypeError('benchmark report has no measured call-SLO rows')
  }
  for (const [name, value] of [
    ['syncP99TargetMs', targets?.syncP99TargetMs],
    ['asyncAcceptanceP99TargetMs', targets?.asyncAcceptanceP99TargetMs],
  ]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new TypeError(`perf target ${name} must be a positive finite number of milliseconds`)
    }
  }
  const rows = report.rows.map((row, index) => readRow(row, `report rows[${index}]`))
  const sorted = [...rows].sort(
    (left, right) =>
      right.p99Ms - left.p99Ms ||
      left.tool.localeCompare(right.tool) ||
      left.fixture.localeCompare(right.fixture) ||
      left.variant.localeCompare(right.variant),
  )
  const worstRow = sorted[0] ?? null
  const syncTarget = targets.syncP99TargetMs
  const offenders = sorted
    .filter((row) => row.p99Ms > syncTarget)
    .map((row) => ({ ...row, targetMs: syncTarget, overMs: row.p99Ms - syncTarget }))
  const provenanceProblems = []
  const meta = isPlainObject(report.meta) ? report.meta : null
  let recordedAt = null
  let sourceCommit = null
  let runnerClass = null
  let runner = null
  if (!meta) {
    provenanceProblems.push('meta is missing')
  } else {
    const stamp = typeof meta.generatedAt === 'string' ? meta.generatedAt.trim() : ''
    if (ISO_DATE_TIME.test(stamp) && Number.isFinite(Date.parse(stamp))) recordedAt = stamp
    else provenanceProblems.push('meta.generatedAt is missing or not a usable ISO-8601 date-time')
    const source = isPlainObject(meta.source) ? meta.source : null
    const commit = source && typeof source.commit === 'string' ? source.commit : ''
    if (GIT_COMMIT_SHA.test(commit)) sourceCommit = commit
    else provenanceProblems.push('meta.source.commit is missing or not a full 40-character git commit')
    if (meta.runner !== undefined && meta.runner !== null) {
      if (!isPlainObject(meta.runner) || typeof meta.runner.runnerClass !== 'string' || meta.runner.runnerClass.trim().length === 0) {
        provenanceProblems.push('meta.runner.runnerClass is missing or not a usable runner-class name')
      } else {
        runner = meta.runner
        runnerClass = meta.runner.runnerClass.trim()
      }
    } else if (typeof meta.runnerClass === 'string' && meta.runnerClass.trim().length > 0) {
      runnerClass = meta.runnerClass.trim()
    }
  }
  const sourceDirty = meta && typeof meta.source?.dirty === 'boolean' ? meta.source.dirty : null
  const provenance = {
    ok: provenanceProblems.length === 0,
    sourceCommit,
    sourceDirty,
    recordedAt,
    runnerClass,
    runner,
    problems: provenanceProblems,
  }
  return {
    rows: rows.length,
    recordedAt,
    sourceCommit,
    sourceDirty,
    runnerClass,
    runner,
    provenance,
    sync: {
      targetMs: syncTarget,
      status: provenance.ok && offenders.length === 0 ? 'pass' : 'warn',
      worstMs: worstRow?.p99Ms ?? null,
      worstRow: worstRow ? { ...worstRow } : null,
      offenders: offenders.slice(0, PERF_WORST_LIMIT),
      offenderCount: offenders.length,
    },
    async: {
      targetMs: targets.asyncAcceptanceP99TargetMs,
      status: 'not-applicable',
      reason: 'no asynchronous tool is measured by the benchmark at this commit',
    },
  }
}

/**
 * Clip a detail string to the bounded advisory length, ending with an ellipsis
 * so a reader can tell truncation happened.
 * @param {string} text
 * @param {number} [limit]
 */
export function clipPerfDetail(text, limit = PERF_DETAIL_MAX_CHARS) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, Math.max(0, limit - 1))}…`
}
