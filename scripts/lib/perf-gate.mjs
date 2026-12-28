// Pure comparison, waiver and rendering logic for the #348 perf gate.
//
// No filesystem, clock, process or benchmark I/O happens here: callers pass
// already-read report/baseline/waiver documents and the resolved perf
// thresholds, so every rule is testable with synthetic objects and no
// wall-clock dependence. The CLI lives in scripts/perf-gate.mjs.
//
// Rework F197 (#349): a relative-only allowance is meaningless for a baseline
// measured at a few milliseconds on a shared runner. When the tolerance is
// greater than zero, a row regresses only when its measured p99 exceeds BOTH
// the relative allowance and an absolute noise floor:
//
//   allowed = baseline + max(baseline * tolerancePct / 100, NOISE_FLOOR_MS)
//
// The floor is a noise guard for sub-noise baselines, not a licence to drift:
// a genuine jump beyond `baseline + NOISE_FLOOR_MS` still breaches even when it
// is inside the percentage tolerance. tolerancePct === 0 keeps its strict
// meaning ("fails on any increase") and does not use the floor; a zero baseline
// with any positive measurement is still an unbounded regression.
//
// Rework F199 (#349, the first CI run of the gate): with five samples a p99 is
// the row maximum, so one scheduling hiccup on a shared runner can be a 13x
// "regression" on a row whose other four samples are unchanged. A regression
// therefore needs a sustained slowdown as well: the row's measured median (p50)
// must also exceed its own allowance, computed with the same formula from the
// baseline p50. A row can still fail on a pure tail spike only through the
// coarse ceiling, and every ignored tail spike is reported by name so the gate
// never hides what it skipped.
import {
  BASELINE_SCHEMA,
  BASELINE_VERSION,
  REPORT_SCHEMA,
  REPORT_VERSION,
  parseBaseline,
  rowKey,
} from '../bench/report.mjs'
import { validateRunnerContext, runnerClassFromEnvironment } from '../bench/runner-class.mjs'
import { REFERENCE_NOMINAL_MS, loadFactorFor } from '../bench/reference.mjs'

export const PERF_BASELINE_FILE = 'scripts/perf-baseline.json'
export const PERF_WAIVERS_FILE = 'scripts/perf-waivers.json'
export const WAIVERS_SCHEMA = 'dsh-tower.perf-waivers'
export const WAIVERS_VERSION = 1
export const BREACH_ABSOLUTE = 'absolute-ceiling'
export const BREACH_REGRESSION = 'baseline-regression'
export const BREACH_CLASSES = Object.freeze([BREACH_ABSOLUTE, BREACH_REGRESSION])
/** Absolute noise floor added to a positive baseline when tolerancePct > 0. */
export const NOISE_FLOOR_MS = 50
export const WAIVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const GIT_COMMIT_SHA = /^[0-9a-f]{40}$/
const WAIVER_KEYS = new Set(['id', 'owner', 'date', 'expires', 'reason', 'scope', 'issue', 'ref'])
const SCOPE_KEYS = new Set(['tool', 'view', 'fixture', 'variant', 'breach'])
const MAX_REASON_CHARS = 2000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** True for a real calendar date written YYYY-MM-DD. */
export function isIsoDate(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Round a percentage to two decimals for human/JSON reporting only. */
function round2(value) {
  return Math.round(value * 100) / 100
}

function hasWildcard(value) {
  return typeof value === 'string' && /[*?]/.test(value)
}

function nonEmpty(value, max = 200) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
}

/** Human label for one measured row: names tool, view (when any), fixture and variant. */
export function describeRow(row) {
  const view = row.view ? `[${row.view}]` : ''
  return `${row.tool}${view} on ${row.fixture} (${row.variant})`
}

/**
 * Validate the two CI-gate thresholds from the resolved `perf` config. The
 * sync SLO target and async acceptance target are deliberately not gate
 * inputs: shared runners are judged by the coarse ceiling plus baseline drift
 * (relative tolerance with the NOISE_FLOOR_MS guard for positive tolerances).
 * @param {any} thresholds
 * @returns {string[]} problems ([] when valid)
 */
export function validateGateThresholds(thresholds) {
  const problems = []
  if (!isPlainObject(thresholds)) return ['perf thresholds must be an object']
  const ceiling = thresholds.ciCoarseCeilingMs
  if (!Number.isInteger(ceiling) || ceiling < 1 || ceiling > 600000) {
    problems.push(`perf.ciCoarseCeilingMs must be an integer in 1..600000 (got ${JSON.stringify(ceiling)})`)
  }
  const tolerance = thresholds.baselineRegressionTolerancePct
  if (!Number.isInteger(tolerance) || tolerance < 0 || tolerance > 1000) {
    problems.push(`perf.baselineRegressionTolerancePct must be an integer in 0..1000 (got ${JSON.stringify(tolerance)})`)
  }
  return problems
}

function readGateRow(row, where) {
  if (!isPlainObject(row)) throw new TypeError(`${where} must be an object`)
  for (const field of ['fixture', 'tool', 'variant']) {
    if (!nonEmpty(row[field])) throw new TypeError(`${where}.${field} must be a non-empty string`)
  }
  if (row.view !== null && row.view !== undefined && !nonEmpty(row.view)) {
    throw new TypeError(`${where}.view must be a non-empty string or null`)
  }
  if (!Number.isInteger(row.calls) || row.calls <= 0) {
    throw new TypeError(`${where}.calls must be a positive integer`)
  }
  const p99 = row.stats?.p99
  if (typeof p99 !== 'number' || !Number.isFinite(p99) || p99 < 0) {
    throw new TypeError(`${where}.stats.p99 must be a finite non-negative number of milliseconds`)
  }
  const p50 = row.stats?.p50
  if (p50 !== undefined && (typeof p50 !== 'number' || !Number.isFinite(p50) || p50 < 0)) {
    throw new TypeError(`${where}.stats.p50 must be a finite non-negative number of milliseconds when present`)
  }
  if (row.referenceMs !== undefined) {
    if (typeof row.referenceMs !== 'number' || !Number.isFinite(row.referenceMs) || row.referenceMs <= 0) {
      throw new TypeError(`${where}.referenceMs must be a finite positive number of milliseconds when present`)
    }
  }
  if (row.runnerClass !== undefined && row.runnerClass !== null && !nonEmpty(row.runnerClass, 240)) {
    throw new TypeError(`${where}.runnerClass must be a non-empty string when present`)
  }
  return {
    key: rowKey(row),
    fixture: row.fixture,
    tool: row.tool,
    view: row.view ?? null,
    variant: row.variant,
    calls: row.calls,
    // A legacy row without p50 keeps working: its median is then its p99, so the
    // two-bound rule below degenerates to the p99-only rule it replaced.
    p50Ms: p50 ?? p99,
    p99Ms: p99,
    referenceMs: row.referenceMs ?? null,
    runnerClass: row.runnerClass ?? null,
  }
}

function readReportRunner(report, errors) {
  const meta = isPlainObject(report) ? report.meta : null
  if (!isPlainObject(meta)) return { runnerClass: null, runner: null }
  if (meta.runner !== undefined && meta.runner !== null) {
    const problems = validateRunnerContext(meta.runner)
    if (problems.length > 0) {
      for (const problem of problems) errors.push(`report meta.runner: ${problem}`)
      return { runnerClass: null, runner: null }
    }
    if (meta.runnerClass !== undefined && meta.runnerClass !== meta.runner.runnerClass) {
      errors.push(`report meta.runnerClass ${JSON.stringify(meta.runnerClass)} disagrees with meta.runner.runnerClass ${JSON.stringify(meta.runner.runnerClass)}`)
    }
    return { runnerClass: meta.runner.runnerClass, runner: meta.runner }
  }
  if (typeof meta.runnerClass === 'string' && meta.runnerClass.trim().length > 0) {
    const runner = {
      runnerClass: meta.runnerClass.trim(),
      os: meta.environment?.platform ?? meta.environment?.os ?? 'unknown',
      label: typeof meta.runnerLabel === 'string' && meta.runnerLabel.trim() ? meta.runnerLabel.trim() : 'unlabelled',
    }
    return { runnerClass: runner.runnerClass, runner }
  }
  const derived = runnerClassFromEnvironment(meta.environment)
  if (derived) {
    return {
      runnerClass: derived,
      runner: {
        runnerClass: derived,
        os: meta.environment.platform ?? meta.environment.os ?? 'unknown',
        label: 'unlabelled',
        node: meta.environment.node ?? undefined,
        arch: meta.environment.arch ?? undefined,
      },
    }
  }
  return { runnerClass: null, runner: null }
}

function indexRows(rows, where, errors) {
  const map = new Map()
  rows.forEach((raw, index) => {
    let row
    try {
      row = readGateRow(raw, `${where}[${index}]`)
    } catch (error) {
      errors.push(String(error?.message ?? error))
      return
    }
    if (map.has(row.key)) {
      errors.push(`${where} contains duplicate row ${describeRow(row)}`)
      return
    }
    map.set(row.key, row)
  })
  return map
}

/**
 * Validate a waivers document ({schema, version, waivers: []}) or a raw array
 * of records. Returns records plus any document-level problems.
 * @param {any} source
 */
export function readWaiverRecords(source) {
  if (source === null || source === undefined) return { records: [], problems: [] }
  if (Array.isArray(source)) return { records: source, problems: [] }
  if (!isPlainObject(source)) return { records: [], problems: ['waivers document must be a JSON object'] }
  const problems = []
  if (source.schema !== WAIVERS_SCHEMA) {
    problems.push(`waivers schema must be ${WAIVERS_SCHEMA} (got ${JSON.stringify(source.schema)})`)
  }
  if (source.version !== WAIVERS_VERSION) {
    problems.push(`waivers version must be ${WAIVERS_VERSION} (got ${JSON.stringify(source.version)})`)
  }
  if (!Array.isArray(source.waivers)) {
    problems.push('waivers document needs a "waivers" array')
    return { records: [], problems }
  }
  return { records: source.waivers, problems }
}

/**
 * Validate one waiver record. A glib "ignore everything" record is rejected
 * here: every scope field is a literal name (never empty, never containing a
 * wildcard), the breach is one of the two known classes, the grant is dated
 * and time-boxed, and an owner and reason are required.
 * @param {any} entry
 * @returns {{ id: string | null, problems: string[], waiver: any | null }}
 */
export function validateWaiver(entry) {
  const problems = []
  if (!isPlainObject(entry)) return { id: null, problems: ['record is not an object'], waiver: null }
  const id = typeof entry.id === 'string' ? entry.id : null
  for (const key of Object.keys(entry)) {
    if (!WAIVER_KEYS.has(key)) problems.push(`unknown field ${JSON.stringify(key)}`)
  }
  if (!nonEmpty(entry.id, 80) || !WAIVER_ID_PATTERN.test(entry.id)) {
    problems.push('id must be a non-empty name matching [A-Za-z0-9][A-Za-z0-9._:-]{0,79}')
  } else if (hasWildcard(entry.id)) {
    problems.push('id must not contain a wildcard')
  }
  if (!nonEmpty(entry.owner, 120) || hasWildcard(entry.owner)) {
    problems.push('owner must be a non-empty literal name (no wildcard)')
  }
  if (!isIsoDate(entry.date)) {
    problems.push('date must be a real calendar date written YYYY-MM-DD')
  }
  if (!isIsoDate(entry.expires)) {
    problems.push('expires must be a real calendar date written YYYY-MM-DD')
  } else if (isIsoDate(entry.date) && entry.expires < entry.date) {
    problems.push(`expires ${entry.expires} is before the grant date ${entry.date}`)
  }
  if (!nonEmpty(entry.reason, MAX_REASON_CHARS)) {
    problems.push('reason must be a non-empty string')
  }
  const scope = entry.scope
  if (!isPlainObject(scope)) {
    problems.push('scope must be an object naming tool, view, fixture, variant and breach')
  } else {
    for (const key of Object.keys(scope)) {
      if (!SCOPE_KEYS.has(key)) problems.push(`scope has unknown field ${JSON.stringify(key)}`)
    }
    for (const field of ['tool', 'fixture', 'variant']) {
      if (!Object.hasOwn(scope, field)) problems.push(`scope.${field} is required`)
      else if (!nonEmpty(scope[field], 120)) problems.push(`scope.${field} must be a non-empty literal name`)
      else if (hasWildcard(scope[field])) problems.push(`scope.${field} must not contain a wildcard`)
    }
    if (!Object.hasOwn(scope, 'view')) {
      problems.push('scope.view is required (use null for a tool without a view)')
    } else if (scope.view !== null && !nonEmpty(scope.view, 120)) {
      problems.push('scope.view must be a non-empty literal name or null')
    } else if (hasWildcard(scope.view)) {
      problems.push('scope.view must not contain a wildcard')
    }
    if (!Object.hasOwn(scope, 'breach')) {
      problems.push('scope.breach is required')
    } else if (!BREACH_CLASSES.includes(scope.breach)) {
      problems.push(`scope.breach must be one of ${BREACH_CLASSES.join(', ')} (got ${JSON.stringify(scope.breach)})`)
    }
  }
  if (problems.length > 0) return { id, problems, waiver: null }
  return {
    id: entry.id,
    problems: [],
    waiver: {
      id: entry.id,
      owner: entry.owner,
      date: entry.date,
      expires: entry.expires,
      reason: entry.reason,
      issue: typeof entry.issue === 'string' ? entry.issue : null,
      ref: typeof entry.ref === 'string' ? entry.ref : null,
      scope: {
        tool: scope.tool,
        view: scope.view,
        fixture: scope.fixture,
        variant: scope.variant,
        breach: scope.breach,
      },
    },
  }
}

function waiverMatches(waiver, breach) {
  return (
    waiver.scope.tool === breach.tool &&
    waiver.scope.view === breach.view &&
    waiver.scope.fixture === breach.fixture &&
    waiver.scope.variant === breach.variant &&
    waiver.scope.breach === breach.class
  )
}

function parseBaselineInput(baseline, errors) {
  if (typeof baseline === 'string') {
    try {
      return parseBaseline(baseline)
    } catch (error) {
      errors.push(String(error?.message ?? error))
      return null
    }
  }
  if (!isPlainObject(baseline)) {
    errors.push('baseline must be a JSON object')
    return null
  }
  // Objects take the same committed-format validation as files, so a baseline
  // missing provenance/measurement/rows/blocking/coverage or carrying volatile
  // timestamp data is an explicit error here too, not only for JSON text input.
  let text
  try {
    text = JSON.stringify(baseline)
  } catch (error) {
    errors.push(`baseline could not be serialized: ${error?.message ?? error}`)
    return null
  }
  try {
    return parseBaseline(text)
  } catch (error) {
    errors.push(String(error?.message ?? error))
    return null
  }
}

/**
 * Evaluate the dual perf gate.
 *
 * @param {{
 *   report: any,
 *   baseline: any,
 *   thresholds: { ciCoarseCeilingMs: number, baselineRegressionTolerancePct: number },
 *   waivers?: any,
 *   waiverIds?: string[],
 *   today: string,
 * }} input
 */
export function evaluatePerfGate({ report, baseline, thresholds, waivers = null, waiverIds = [], today }) {
  const errors = []
  if (!isIsoDate(today)) errors.push(`today must be a real calendar date written YYYY-MM-DD (got ${JSON.stringify(today)})`)
  errors.push(...validateGateThresholds(thresholds))
  const requestedIds = []
  if (!Array.isArray(waiverIds)) {
    errors.push('waiverIds must be an array of referenced waiver ids')
  } else {
    for (const raw of waiverIds) {
      const id = typeof raw === 'string' ? raw.trim() : ''
      if (!id) {
        errors.push('a referenced waiver id is empty')
        continue
      }
      if (hasWildcard(id)) {
        errors.push(`waiver id ${JSON.stringify(id)} contains a wildcard; waivers must name an exact record`)
        continue
      }
      if (!requestedIds.includes(id)) requestedIds.push(id)
    }
  }
  const thresholdOk = validateGateThresholds(thresholds).length === 0

  // --- report ---------------------------------------------------------------
  let reportRows = new Map()
  if (!isPlainObject(report)) {
    errors.push('report must be a JSON object')
  } else {
    if (report.schema !== REPORT_SCHEMA) {
      errors.push(`report schema must be ${REPORT_SCHEMA} (got ${JSON.stringify(report.schema)})`)
    }
    if (report.version !== REPORT_VERSION) {
      errors.push(`report version must be ${REPORT_VERSION} (got ${JSON.stringify(report.version)})`)
    }
    if (!Array.isArray(report.rows) || report.rows.length === 0) {
      errors.push('report has no measured call-SLO rows')
    } else {
      reportRows = indexRows(report.rows, 'report rows', errors)
    }
    if (report.blocking !== undefined && !Array.isArray(report.blocking)) {
      errors.push('report blocking must be an array when present')
    }
    if (!isPlainObject(report.meta)) {
      errors.push('report meta must be an object with the harness measurement parameters')
      errors.push('report meta.generatedAt is missing or not a usable ISO-8601 date-time')
      errors.push('report meta.source.commit is missing or not a full 40-character git commit')
    } else {
      if (!isPlainObject(report.meta.parameters)) {
        errors.push('report meta.parameters must be an object describing the measurement configuration')
      }
      // R369 F292-1: a gate verdict is only meaningful for a report that says
      // which committed tip produced it and when. Missing or unparseable
      // provenance is an explicit error, never a pass.
      const stamp = typeof report.meta.generatedAt === 'string' ? report.meta.generatedAt.trim() : ''
      if (!ISO_DATE_TIME.test(stamp) || !Number.isFinite(Date.parse(stamp))) {
        errors.push('report meta.generatedAt is missing or not a usable ISO-8601 date-time')
      }
      const source = isPlainObject(report.meta.source) ? report.meta.source : null
      const commit = source && typeof source.commit === 'string' ? source.commit : ''
      if (!GIT_COMMIT_SHA.test(commit)) {
        errors.push('report meta.source.commit is missing or not a full 40-character git commit')
      }
    }
  }

  // --- report runner provenance --------------------------------------------
  const reportRunnerInfo = readReportRunner(isPlainObject(report) ? report : null, errors)
  let reportRunnerClass = reportRunnerInfo.runnerClass
  let reportRunner = reportRunnerInfo.runner
  if (isPlainObject(report) && Array.isArray(report.rows)) {
    const rowClasses = new Set(
      report.rows
        .filter((row) => isPlainObject(row) && typeof row.runnerClass === 'string' && row.runnerClass.trim().length > 0)
        .map((row) => row.runnerClass),
    )
    if (rowClasses.size > 1) {
      errors.push(`report rows mix runner classes (${[...rowClasses].sort().join(', ')}); mixed-host rows cannot be compared as one measurement`)
    } else if (rowClasses.size === 1) {
      const [rowClass] = rowClasses
      if (reportRunnerClass === null) {
        reportRunnerClass = rowClass
        reportRunner = {
          runnerClass: rowClass,
          os: report?.meta?.environment?.platform ?? report?.meta?.environment?.os ?? 'unknown',
          label: 'unlabelled-from-rows',
        }
      } else if (reportRunnerClass !== rowClass) {
        errors.push(
          `report rows name runner class ${JSON.stringify(rowClass)} but report meta names ${JSON.stringify(reportRunnerClass)}; mixed-host rows cannot be compared as one measurement`,
        )
      }
    }
  }

  // --- baseline -------------------------------------------------------------
  const parsedBaseline = parseBaselineInput(baseline, errors)
  let baselineRows = new Map()
  let matchedCapture = null
  const baselineCaptures = []
  if (parsedBaseline) {
    const topClass = parsedBaseline.provenance.runner.runnerClass
    baselineCaptures.push({
      runnerClass: topClass,
      provenance: parsedBaseline.provenance,
      measurement: parsedBaseline.measurement,
      rows: parsedBaseline.rows,
    })
    for (const capture of parsedBaseline.additionalCaptures ?? []) {
      baselineCaptures.push({
        runnerClass: capture.provenance.runner.runnerClass,
        provenance: capture.provenance,
        measurement: capture.measurement,
        rows: capture.rows,
      })
    }
    if (!Array.isArray(parsedBaseline.rows) || parsedBaseline.rows.length === 0) {
      errors.push('baseline has no recorded call-SLO rows')
    } else if (reportRunnerClass === null) {
      errors.push(
        `report has no runner-class provenance (meta.runner.runnerClass is required); cannot compare it with baseline runner class ${JSON.stringify(topClass)} — cross-class wall-clock timings are not comparable`,
      )
    } else {
      matchedCapture = baselineCaptures.find((capture) => capture.runnerClass === reportRunnerClass) ?? null
      if (!matchedCapture) {
        errors.push(
          `report runner class ${JSON.stringify(reportRunnerClass)} does not match any baseline runner class (${baselineCaptures.map((capture) => capture.runnerClass).join(', ')}); cross-class wall-clock timings are not comparable — run the benchmark on a recorded runner class or recapture the baseline on this runner class`,
        )
      } else {
        baselineRows = indexRows(matchedCapture.rows, 'baseline rows', errors)
      }
    }
    // A p99 is only comparable across the same measurement configuration of
    // the MATCHED runner-class capture (#417/R467). An additional capture
    // carries its own measurement block and must not be validated against the
    // primary capture's parameters.
    const reportParams = isPlainObject(report?.meta?.parameters) ? report.meta.parameters : null
    const baselineParams = matchedCapture && isPlainObject(matchedCapture.measurement) ? matchedCapture.measurement : null
    if (reportParams && baselineParams) {
      const captureLabel = `runner class ${JSON.stringify(matchedCapture.runnerClass)}`
      for (const field of ['repetitions', 'warmup', 'slowDiskDelayMs']) {
        const measured = reportParams[field]
        const recorded = baselineParams[field]
        if (typeof measured !== 'number' || !Number.isFinite(measured)) {
          errors.push(`report meta.parameters.${field} must be a finite number (got ${JSON.stringify(measured)})`)
        } else if (typeof recorded !== 'number' || !Number.isFinite(recorded)) {
          errors.push(`baseline measurement.${field} must be a finite number for ${captureLabel} (got ${JSON.stringify(recorded)})`)
        } else if (measured !== recorded) {
          errors.push(
            `report measurement ${field}=${JSON.stringify(measured)} differs from the baseline measurement ${field}=${JSON.stringify(recorded)} for ${captureLabel}; run the benchmark with the baseline configuration`,
          )
        }
      }
      const reportFixtures = reportParams.fixtures
      const baselineFixtures = baselineParams.fixtures
      if (!Array.isArray(reportFixtures) || !reportFixtures.every((entry) => typeof entry === 'string')) {
        errors.push('report meta.parameters.fixtures must be an array of fixture names')
      } else if (!Array.isArray(baselineFixtures) || !baselineFixtures.every((entry) => typeof entry === 'string')) {
        errors.push(`baseline measurement.fixtures must be an array of fixture names for ${captureLabel}`)
      } else {
        const left = [...reportFixtures].sort().join(',')
        const right = [...baselineFixtures].sort().join(',')
        if (left !== right) errors.push(`report fixtures (${left}) differ from the baseline fixtures (${right}) for ${captureLabel}`)
      }
    }
  }

  // --- row-set parity -------------------------------------------------------
  if (reportRows.size > 0 && baselineRows.size > 0) {
    for (const [key, row] of baselineRows) {
      if (!reportRows.has(key)) errors.push(`report is missing baseline row ${describeRow(row)}`)
    }
    for (const [key, row] of reportRows) {
      if (!baselineRows.has(key)) errors.push(`report row ${describeRow(row)} is not in the baseline`)
    }
  }

  // --- referenced waivers ---------------------------------------------------
  const activeWaivers = []
  let ignoredUnreferenced = 0
  if (requestedIds.length > 0) {
    const { records, problems } = readWaiverRecords(waivers)
    for (const problem of problems) errors.push(`waivers: ${problem}`)
    if (problems.length === 0) {
      const byId = new Map()
      for (const record of records) {
        const rawId = isPlainObject(record) && typeof record.id === 'string' ? record.id : null
        if (!rawId) continue
        const list = byId.get(rawId) ?? []
        list.push(record)
        byId.set(rawId, list)
      }
      const referenced = new Set(requestedIds)
      ignoredUnreferenced = records.filter((record) => !(isPlainObject(record) && referenced.has(record.id))).length
      for (const id of requestedIds) {
        const matches = byId.get(id) ?? []
        if (matches.length === 0) {
          errors.push(`waiver "${id}" was referenced but no record with that id exists`)
          continue
        }
        if (matches.length > 1) {
          errors.push(`waiver "${id}" is defined more than once; waivers must be unique by id`)
          continue
        }
        const checked = validateWaiver(matches[0])
        if (checked.problems.length > 0 || !checked.waiver) {
          errors.push(`waiver "${id}" is malformed: ${checked.problems.join('; ')}`)
          continue
        }
        if (isIsoDate(today) && checked.waiver.expires < today) {
          errors.push(`waiver "${id}" expired on ${checked.waiver.expires} (today ${today}); it suppresses nothing`)
          continue
        }
        activeWaivers.push(checked.waiver)
      }
    }
  } else if (waivers !== null && waivers !== undefined) {
    ignoredUnreferenced = readWaiverRecords(waivers).records.length
  }

  // --- compare common rows --------------------------------------------------
  const allBreaches = []
  const tailSpikes = []
  const loadAdjustments = []
  if (thresholdOk) {
    const ceiling = thresholds.ciCoarseCeilingMs
    const tolerance = thresholds.baselineRegressionTolerancePct
    const baselineReferenceDefault = (() => {
      const observed = parsedBaseline?.measurement?.reference?.observedMedianMs
      if (typeof observed === 'number' && Number.isFinite(observed) && observed > 0) return observed
      // #417: baseline rows captured before per-row reference samples existed
      // use the timer workload's nominal healthy delay. Legacy synthetic
      // baselines without a real report never carry report reference samples,
      // so the fallback is inert for them.
      return REFERENCE_NOMINAL_MS
    })()
    for (const [key, row] of reportRows) {
      const base = baselineRows.get(key)
      if (!base) continue
      // #417: same-class only. A row's in-job reference sample scales the
      // positive-tolerance baseline allowance by the observed runner load.
      // The absolute ceiling is never scaled, and strict tolerance 0 never
      // scales either. The scale is reported in every affected row/result.
      const reportReferenceMs = row.referenceMs
      const baselineReferenceMs =
        typeof base.referenceMs === 'number' && Number.isFinite(base.referenceMs) && base.referenceMs > 0
          ? base.referenceMs
          : baselineReferenceDefault
      const loadFactor =
        tolerance > 0 && typeof reportReferenceMs === 'number' && reportReferenceMs > 0
          ? loadFactorFor(reportReferenceMs, baselineReferenceMs)
          : 1
      const effectiveBaselineP99Ms = base.p99Ms * loadFactor
      const effectiveBaselineP50Ms = base.p50Ms * loadFactor
      if (loadFactor > 1) {
        loadAdjustments.push({
          key,
          fixture: row.fixture,
          tool: row.tool,
          view: row.view,
          variant: row.variant,
          referenceMs: reportReferenceMs,
          baselineReferenceMs,
          loadFactor,
          baselineP99Ms: base.p99Ms,
          loadAdjustedBaselineP99Ms: round2(effectiveBaselineP99Ms),
          baselineP50Ms: base.p50Ms,
          loadAdjustedBaselineP50Ms: round2(effectiveBaselineP50Ms),
        })
      }
      const common = {
        key,
        fixture: row.fixture,
        tool: row.tool,
        view: row.view,
        variant: row.variant,
        measuredP99Ms: row.p99Ms,
        baselineP99Ms: base.p99Ms,
        measuredP50Ms: row.p50Ms,
        baselineP50Ms: base.p50Ms,
        loadFactor,
        referenceMs: typeof reportReferenceMs === 'number' ? reportReferenceMs : null,
        baselineReferenceMs,
        loadAdjustedBaselineP99Ms: round2(effectiveBaselineP99Ms),
        loadAdjustedBaselineP50Ms: round2(effectiveBaselineP50Ms),
      }
      if (row.p99Ms > ceiling) {
        allBreaches.push({
          class: BREACH_ABSOLUTE,
          ...common,
          ceilingMs: ceiling,
        })
      }
      let regresses = false
      let regressionPct = 0
      let regressionUnbounded = false
      let allowedP99Ms = base.p99Ms
      let allowedP50Ms = base.p50Ms
      let noiseFloorMs = 0
      const allowanceOf = (effectiveBaselineValue) => {
        if (effectiveBaselineValue === 0) return 0
        if (tolerance === 0) return effectiveBaselineValue
        return effectiveBaselineValue + Math.max((effectiveBaselineValue * tolerance) / 100, NOISE_FLOOR_MS)
      }
      const exceedsAllowance = (measured, effectiveBaselineValue) => {
        if (effectiveBaselineValue === 0) return measured > 0
        if (tolerance === 0) return measured > effectiveBaselineValue
        // Rework F197: allowed = baseline + max(baseline * tolerance% , floor).
        // Relative branch is cross-multiplied so an exact percentage boundary
        // is not turned into a breach by floating-point rounding; the floor
        // branch compares millisecond deltas against NOISE_FLOOR_MS.
        const exceedsRelative = (measured - effectiveBaselineValue) * 100 > tolerance * effectiveBaselineValue
        const exceedsFloor = measured - effectiveBaselineValue > NOISE_FLOOR_MS
        // allowed = baseline + max(relativeAllowance, floor): a breach requires
        // exceeding the larger allowance, so both bounds must be exceeded.
        return exceedsRelative && exceedsFloor
      }
      if (base.p99Ms > 0) {
        const rawPct = ((row.p99Ms - base.p99Ms) / base.p99Ms) * 100
        regressionPct = round2(rawPct)
        allowedP99Ms = round2(allowanceOf(effectiveBaselineP99Ms))
        allowedP50Ms = round2(allowanceOf(effectiveBaselineP50Ms))
        if (tolerance === 0) {
          // Strict mode: any increase fails; the noise floor and load scaling never apply.
          regresses = row.p99Ms > base.p99Ms
        } else {
          noiseFloorMs = NOISE_FLOOR_MS
          // Rework F199: a five-sample p99 is the row maximum, so a lone shared-
          // runner hiccup is not a regression unless the median moved too.
          const tailRegresses = exceedsAllowance(row.p99Ms, effectiveBaselineP99Ms)
          const medianRegresses = exceedsAllowance(row.p50Ms, effectiveBaselineP50Ms)
          regresses = tailRegresses && medianRegresses
          if (tailRegresses && !medianRegresses) {
            tailSpikes.push({
              ...common,
              allowedP99Ms,
              allowedP50Ms,
            })
          }
        }
      } else if (row.p99Ms > 0) {
        regresses = true
        regressionUnbounded = true
        regressionPct = null
        allowedP99Ms = 0
        allowedP50Ms = 0
      }
      if (regresses) {
        allBreaches.push({
          class: BREACH_REGRESSION,
          ...common,
          tolerancePct: tolerance,
          noiseFloorMs,
          allowedP99Ms,
          allowedP50Ms,
          regressionPct,
          regressionUnbounded,
        })
      }
    }
  }
  const waived = []
  const failures = []
  for (const breach of allBreaches) {
    const waiver = activeWaivers.find((candidate) => waiverMatches(candidate, breach))
    if (waiver) {
      waived.push({
        ...breach,
        waiverId: waiver.id,
        waiverOwner: waiver.owner,
        waiverExpires: waiver.expires,
      })
    } else {
      failures.push(breach)
    }
  }

  let worstRow = null
  for (const row of reportRows.values()) {
    if (!worstRow || row.p99Ms > worstRow.p99Ms) worstRow = row
  }
  const matchedProvenance = matchedCapture?.provenance ?? parsedBaseline?.provenance ?? null
  const result = {
    ok: errors.length === 0 && failures.length === 0,
    errors,
    failures,
    waived,
    tailSpikes,
    loadAdjustments,
    rowsChecked: reportRows.size,
    thresholds: thresholdOk
      ? {
          ciCoarseCeilingMs: thresholds.ciCoarseCeilingMs,
          baselineRegressionTolerancePct: thresholds.baselineRegressionTolerancePct,
        }
      : null,
    today: typeof today === 'string' ? today : null,
    reportRunnerClass: reportRunnerClass ?? null,
    reportRunner: reportRunner ?? null,
    baselineRunnerClass: matchedCapture?.runnerClass ?? null,
    baselineRunner: matchedProvenance?.runner ?? null,
    baselineRunnerClasses: baselineCaptures.map((capture) => capture.runnerClass),
    baselineProvenance: matchedProvenance
      ? {
          runnerClass: matchedProvenance.runner?.runnerClass ?? null,
          sourceCommit: matchedProvenance.sourceCommit ?? null,
          sourceDirty: matchedProvenance.sourceDirty ?? null,
          runner: matchedProvenance.runner ?? null,
        }
      : null,
    sameRunnerClass: Boolean(matchedCapture && reportRunnerClass && matchedCapture.runnerClass === reportRunnerClass),
    baselineSourceCommit: matchedProvenance?.sourceCommit ?? null,
    baselineMeasurement: matchedCapture?.measurement ?? null,
    reportRecordedAt: typeof report?.meta?.generatedAt === 'string' ? report.meta.generatedAt : null,
    referencedWaivers: requestedIds,
    activeWaivers: activeWaivers.map((waiver) => ({ id: waiver.id, owner: waiver.owner, expires: waiver.expires })),
    ignoredUnreferencedWaivers: ignoredUnreferenced,
    worstMeasuredP99Ms: worstRow?.p99Ms ?? null,
  }
  return result
}

function formatRunnerProvenance(runner, fallbackClass) {
  if (!isPlainObject(runner)) return fallbackClass ? `runner class ${fallbackClass}` : 'unprovenanced'
  const details = []
  if (runner.label) details.push(`label ${runner.label}`)
  if (runner.image?.id) details.push(`image ${runner.image.id}${runner.image.version ? `@${runner.image.version}` : ''}`)
  if (runner.node) details.push(`node ${runner.node}`)
  if (runner.cpu?.model) details.push(`cpu ${runner.cpu.model} ×${runner.cpu.count ?? '?'}`)
  if (isPlainObject(runner.load)) details.push(`load ${runner.load.oneMinute}/${runner.load.fiveMinutes}/${runner.load.fifteenMinutes}`)
  return `runner class ${runner.runnerClass ?? fallbackClass}${details.length ? ` (${details.join(', ')})` : ''}`
}

function formatBreachNumbers(breach) {
  if (breach.class === BREACH_ABSOLUTE) {
    return `measured p99=${breach.measuredP99Ms}ms, ceiling=${breach.ceilingMs}ms, baseline p99=${breach.baselineP99Ms}ms`
  }
  const regression = breach.regressionUnbounded ? 'unbounded (baseline p99=0ms)' : `${breach.regressionPct}%`
  const loadNote =
    typeof breach.loadFactor === 'number' && breach.loadFactor > 1
      ? `, runner-load factor=${breach.loadFactor}x (reference ${breach.referenceMs}ms vs baseline ${breach.baselineReferenceMs}ms, effective baseline p99=${breach.loadAdjustedBaselineP99Ms}ms, effective baseline p50=${breach.loadAdjustedBaselineP50Ms}ms)`
      : ''
  const bounds =
    breach.regressionUnbounded
      ? ''
      : `, noise floor=${breach.noiseFloorMs}ms, allowed p99=${breach.allowedP99Ms}ms, measured p50=${breach.measuredP50Ms}ms, baseline p50=${breach.baselineP50Ms}ms, allowed p50=${breach.allowedP50Ms}ms${loadNote}`
  return `measured p99=${breach.measuredP99Ms}ms, baseline p99=${breach.baselineP99Ms}ms, tolerance=${breach.tolerancePct}%, regression=${regression}${bounds}`
}

function formatBreach(prefix, breach) {
  return `${prefix} [${breach.class}] ${describeRow(breach)}: ${formatBreachNumbers(breach)}`
}

/**
 * Render the concise human-readable gate summary. Every number comes from the
 * evaluation result, so JSON and text output cannot disagree.
 * @param {ReturnType<typeof evaluatePerfGate>} result
 * @param {{ reportPath?: string | null, baselinePath?: string | null }} [paths]
 */
export function formatGateReport(result, paths = {}) {
  const lines = []
  const rowWord = result.rowsChecked === 1 ? 'row' : 'rows'
  const where = paths.baselinePath ? ` against ${paths.baselinePath}` : ''
  const tailSpikes = Array.isArray(result.tailSpikes) ? result.tailSpikes : []
  const tailNote = tailSpikes.length > 0
    ? `; ${tailSpikes.length} tail spike(s) ignored because the median stayed within its allowance`
    : ''
  const loadAdjustments = Array.isArray(result.loadAdjustments) ? result.loadAdjustments : []
  const loadNote = loadAdjustments.length > 0
    ? `; ${loadAdjustments.length} row(s) explicitly scaled by the in-job reference sample`
    : ''
  const runnerNote = result.reportRunnerClass && result.sameRunnerClass ? ` on runner class ${result.reportRunnerClass}` : ''
  if (result.ok) {
    const waivedNote = result.waived.length > 0 ? `; ${result.waived.length} breach(es) waived by referenced waivers` : ''
    const floorNote = result.thresholds && result.thresholds.baselineRegressionTolerancePct > 0
      ? `, baseline noise floor ${NOISE_FLOOR_MS}ms`
      : ''
    const thresholdNote = result.thresholds
      ? `; ceiling ${result.thresholds.ciCoarseCeilingMs}ms, baseline-regression tolerance ${result.thresholds.baselineRegressionTolerancePct}%${floorNote}`
      : ''
    lines.push(
      `perf gate: PASS — ${result.rowsChecked} ${rowWord} checked${where}${runnerNote}${thresholdNote}; 0 failing breach(es)${waivedNote}${tailNote}${loadNote}; slowest measured p99 ${result.worstMeasuredP99Ms}ms; report recorded ${result.reportRecordedAt ?? 'at an unknown time'}`,
    )
  } else {
    lines.push(
      `perf gate: FAIL — ${result.rowsChecked} ${rowWord} checked${where}${runnerNote}; ${result.failures.length} failing breach(es), ${result.waived.length} waived, ${result.errors.length} error(s)${tailNote}${loadNote}`,
    )
  }
  // Surface the provenance of both sides even on success, so a reader can see
  // which runner class was compared and what image/CPU/load it was measured on.
  if (result.reportRunner || result.baselineRunner || result.reportRunnerClass || result.baselineRunnerClass) {
    const reportSide = result.reportRunner || result.reportRunnerClass
      ? formatRunnerProvenance(result.reportRunner, result.reportRunnerClass)
      : 'unprovenanced'
    const baselineSide = result.baselineRunner || result.baselineRunnerClass
      ? formatRunnerProvenance(result.baselineRunner, result.baselineRunnerClass)
      : 'unprovenanced'
    const classes = Array.isArray(result.baselineRunnerClasses) && result.baselineRunnerClasses.length > 1
      ? ` [captured classes: ${result.baselineRunnerClasses.join(', ')}]`
      : ''
    const relation = result.sameRunnerClass ? 'same-class comparison' : 'no cross-class comparison applied'
    lines.push(`perf gate: provenance — report ${reportSide}; baseline ${baselineSide}${classes}; ${relation}`)
  }
  for (const error of result.errors) lines.push(`perf gate: error — ${error}`)
  for (const breach of result.failures) lines.push(formatBreach('perf gate: breach', breach))
  for (const breach of result.waived) {
    lines.push(
      formatBreach(`perf gate: waived by ${breach.waiverId} (owner ${breach.waiverOwner}, expires ${breach.waiverExpires})`, breach),
    )
  }
  for (const spike of tailSpikes) {
    lines.push(
      `perf gate: note — [tail-spike] ${describeRow(spike)}: measured p99=${spike.measuredP99Ms}ms exceeds allowed p99=${spike.allowedP99Ms}ms, but measured p50=${spike.measuredP50Ms}ms stays within allowed p50=${spike.allowedP50Ms}ms, so the row is not a sustained regression`,
    )
  }
  for (const adjustment of loadAdjustments) {
    lines.push(
      `perf gate: note — [runner-load] ${describeRow(adjustment)}: in-job reference ${adjustment.referenceMs}ms vs baseline reference ${adjustment.baselineReferenceMs}ms (factor ${adjustment.loadFactor}x); positive-tolerance allowances scaled explicitly to effective baseline p99=${adjustment.loadAdjustedBaselineP99Ms}ms and p50=${adjustment.loadAdjustedBaselineP50Ms}ms; absolute ceiling unchanged`,
    )
  }
  return `${lines.join('\n')}\n`
}
