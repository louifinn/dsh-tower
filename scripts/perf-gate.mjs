#!/usr/bin/env node
// #348 dual CI performance gate: coarse absolute ceiling + relative regression
// against the committed baseline in the #347 baseline format (with the #349
// rework F197 absolute noise floor for positive tolerances and the F199
// median-bound rule that ignores a lone tail spike). Never runs the benchmark
// itself and never asserts the precise sync SLO on shared runners.
//
// Usage:
//   node scripts/perf-gate.mjs --report "$RUNNER_TEMP/perf-report.json"
//   node scripts/perf-gate.mjs --report report.json --waiver W-2026-001
//   node scripts/perf-gate.mjs             # reads <state dir>/perf-latest.json
//
// See docs/reference/testing.md ("Dual performance gate (#348)").
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { UsageError, parseArgs, runMain } from './lib/cli.mjs'
import { REPORT_SCHEMA, REPORT_VERSION } from './bench/report.mjs'
import { checkVerdictDeterminism } from './bench/determinism.mjs'
import { resolveTowerConfig } from '../domain/config/schema.js'
import { PERF_LATEST_FILENAME } from '../domain/perf.js'
import { readRepoConfig, repoConfigPath } from '../host/config.js'
import {
  PERF_BASELINE_FILE,
  PERF_WAIVERS_FILE,
  evaluatePerfGate,
  formatGateReport,
} from './lib/perf-gate.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const USAGE = `usage: node scripts/perf-gate.mjs [options]

Dual performance gate for #348, runner-class aware since #417. Compares a #347
benchmark report with the committed baseline capture for the SAME runner class
and the resolved perf config (schema defaults overlaid by the repository layer
<state dir>/config.json when that file exists; an invalid layer fails). A report
from another runner class is an explicit cross-class error: wall-clock timings
from different producers are never compared. Baseline v2 names one coherent
runner provenance (class, OS, runner label/image, CPU/load context when
recorded) per capture and tags every row with that class; a mixed-host splice is
a parse error. Fails (exit 1) on a measured p99 above perf.ciCoarseCeilingMs or
on a baseline regression, unless an explicitly referenced, dated waiver covers
that exact row and breach class. With perf.baselineRegressionTolerancePct > 0 a
row regresses only when it is a sustained slowdown: the measured p99 AND the
measured median p50 must each exceed their own allowance, computed from the
baseline p99 and baseline p50 with the same formula:
allowed = baseline + max(baseline * tolerancePct / 100, 50 ms).
The 50 ms floor guards sub-noise baselines on shared runners, the median bound
means one scheduling hiccup in a five-sample row is reported as a tail spike
instead of failing the gate, and a row's in-job reference sample scales the
allowance explicitly (reported as [runner-load]) when the runner was loaded;
the absolute ceiling is never scaled. Tolerance 0 keeps its strict meaning (any
p99 increase fails, no floor, no load scaling). The gate never reads
perf.syncP99TargetMs and never treats it as a hard shared-runner target.

  --report <path>       full report JSON (default: <state dir>/${PERF_LATEST_FILENAME})
  --reports <paths>     determinism mode: two or more independently measured report
                        files (repeat --reports or comma-separate). Each real file is
                        evaluated by the same gate/baseline/thresholds; the command
                        exits 0 only when every run passes, 1 on a stable failure or
                        a verdict flip, and prints/returns the stable/flipped summary.
                        Cannot be combined with --report or --record-latest.
  --baseline <path>     committed baseline in the #347 baseline v2 format
                        (default: ${PERF_BASELINE_FILE})
  --waiver <id>         reference one waiver record by id; repeatable or comma-separated.
                        Without --waiver no waiver record suppresses anything.
  --waivers <path>      waiver records file (default: ${PERF_WAIVERS_FILE})
  --record-latest       copy a schema/version-valid report to <state dir>/${PERF_LATEST_FILENAME}
                        (the standard per-repository path the doctor reads) for diagnosis:
                        breaching, malformed-row and missing-provenance reports are copied
                        too, and the doctor reports them as honest warnings, never a pass
  --json                print the machine-readable result instead of the summary
  --help                print this text

<state dir> is <git-common-dir>/dsh-tower (the same directory as state.json and
activity.jsonl). Waiver records name an exact tool, view, fixture, variant and
breach class, plus owner, grant date, expiry date and reason; wildcards,
blanket waivers, expired or malformed records and unreferenced records never
suppress a breach.`

function usageFailure(message) {
  const error = new UsageError(message)
  error.showUsage = true
  return error
}

function normalizePath(value, flag) {
  const text = String(value ?? '').trim()
  if (!text) throw usageFailure(`${flag} needs a non-empty path`)
  return text
}

function normalizeWaiverIds(value) {
  const ids = String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  if (ids.length === 0) throw usageFailure('--waiver needs at least one non-empty waiver id')
  for (const id of ids) {
    if (/[*?]/.test(id)) throw usageFailure(`--waiver ${JSON.stringify(id)}: wildcard or blanket waiver ids are not allowed`)
  }
  return ids
}

/**
 * Parse CLI arguments after the script name. Supports `--flag value`,
 * `--flag=value` and repeated/comma-separated `--waiver`.
 * @param {string[]} argv
 */
export function parseCli(argv = []) {
  const expanded = []
  for (const arg of argv) {
    if (typeof arg !== 'string') {
      expanded.push(arg)
      continue
    }
    const match = /^(--(?:report|reports|baseline|waiver|waivers))=(.*)$/s.exec(arg)
    if (match) expanded.push(match[1], match[2])
    else expanded.push(arg)
  }
  const waiverIds = []
  const reports = []
  const values = expanded.slice()
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (values[index] !== '--waiver') continue
    if (index + 1 >= values.length || values[index + 1].startsWith('--')) {
      throw usageFailure('--waiver needs a value')
    }
    const parsed = normalizeWaiverIds(values[index + 1])
    waiverIds.unshift(...parsed)
    values.splice(index, 2)
  }
  for (let index = values.length - 1; index >= 0; index -= 1) {
    if (values[index] !== '--reports') continue
    if (index + 1 >= values.length || values[index + 1].startsWith('--')) {
      throw usageFailure('--reports needs a value')
    }
    const paths = String(values[index + 1] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
    if (paths.length === 0) throw usageFailure('--reports needs at least two non-empty report paths')
    reports.unshift(...paths)
    values.splice(index, 2)
  }
  const parsed = parseArgs(values, {
    flags: { '--help': 'help', '-h': 'help', '--json': 'json', '--record-latest': 'recordLatest' },
    values: {
      '--report': { key: 'report', parse: (value) => normalizePath(value, '--report') },
      '--baseline': { key: 'baseline', parse: (value) => normalizePath(value, '--baseline') },
      '--waivers': { key: 'waivers', parse: (value) => normalizePath(value, '--waivers') },
    },
  })
  if (reports.length > 0) {
    if (reports.length < 2) {
      throw usageFailure('--reports needs at least two independently measured report files for a determinism check')
    }
    if (new Set(reports).size !== reports.length) {
      throw usageFailure('--reports must name distinct independently measured report files')
    }
    if (parsed.report !== undefined) throw usageFailure('--reports cannot be combined with --report')
    if (parsed.recordLatest === true) throw usageFailure('--record-latest cannot be combined with --reports')
  }
  const deduped = [...new Set(waiverIds)]
  return {
    help: parsed.help === true,
    json: parsed.json === true,
    recordLatest: parsed.recordLatest === true,
    report: parsed.report ?? null,
    reports,
    baseline: parsed.baseline ?? null,
    waivers: parsed.waivers ?? null,
    waiverIds: deduped,
  }
}

/** The per-repository Tower state directory (<git-common-dir>/dsh-tower). */
export function gitStateDir(cwd = process.cwd()) {
  const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim()
  if (!out) throw new Error('git rev-parse --git-common-dir returned nothing')
  return path.join(path.resolve(cwd, out), 'dsh-tower')
}

/** Standard latest-report path inside a Tower state directory. */
export function latestReportPath(stateDir) {
  return path.join(stateDir, PERF_LATEST_FILENAME)
}

/**
 * Resolve the gate thresholds the same way Tower resolves any repository
 * tuning: code defaults from the schema, overlaid by the repository layer at
 * `<state dir>/config.json` when that file exists. A tuning key written there
 * by the operator is what the gate enforces; an invalid repository layer is
 * rejected by `readRepoConfig` (never silently replaced by defaults).
 * @param {string} stateDir `<git-common-dir>/dsh-tower`
 */
export async function resolveGateThresholds(stateDir) {
  const defaults = resolveTowerConfig({}).perf
  if (typeof stateDir !== 'string' || stateDir.length === 0) {
    return { thresholds: defaults, configPath: null, repoConfigPresent: false }
  }
  const layer = await readRepoConfig(path.dirname(stateDir))
  if (!layer.present) {
    return { thresholds: defaults, configPath: layer.path, repoConfigPresent: false }
  }
  return {
    thresholds: resolveTowerConfig(layer.config).perf,
    configPath: layer.path,
    repoConfigPresent: true,
  }
}

/** Today's UTC date, the day an expiry is compared against. */
export function todayUtc(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

/**
 * Write a report with the expected schema and version to the standard latest
 * path, creating the state directory when needed. Exported so the write path is
 * testable without git. Row and provenance validity are the doctor's job: a
 * breaching run, malformed rows or missing/unusable provenance are copied for
 * diagnosis, and the doctor reports them as honest warnings, never a pass
 * (R369 F292-1). Reports that are not JSON objects with this schema/version are
 * refused here.
 */
export function recordLatestReport(reportPath, options = {}) {
  const text = options.text ?? fs.readFileSync(reportPath, 'utf8')
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || parsed.schema !== REPORT_SCHEMA || parsed.version !== REPORT_VERSION) {
    throw new Error(`refusing to record a report that is not ${REPORT_SCHEMA} v${REPORT_VERSION}`)
  }
  const stateDir = options.stateDir ?? gitStateDir(options.cwd ?? process.cwd())
  const target = latestReportPath(stateDir)
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(target, text.endsWith('\n') ? text : `${text}\n`, 'utf8')
  return target
}

function readText(file, label) {
  try {
    return { text: fs.readFileSync(file, 'utf8'), error: null }
  } catch (error) {
    return { text: null, error: `${label} ${file} could not be read: ${error?.code ?? 'error'} ${error?.message ?? error}` }
  }
}

function readReportFile(reportPath) {
  const read = readText(reportPath, 'report')
  if (read.error) return { report: null, text: null, errors: [read.error] }
  try {
    return { report: JSON.parse(read.text), text: read.text, errors: [] }
  } catch (error) {
    return { report: null, text: read.text, errors: [`report ${reportPath} is not valid JSON: ${error?.message ?? error}`] }
  }
}

function evaluateReport({ report, baselineRead, thresholds, waiversDoc, cli, commonErrors, waiverErrorIsRelevant, waiversError, reportErrors, today }) {
  const result = evaluatePerfGate({
    report,
    baseline: baselineRead.error ? null : baselineRead.text,
    thresholds,
    waivers: waiversDoc,
    waiverIds: cli.waiverIds,
    today,
  })
  result.errors = [...reportErrors, ...commonErrors, ...result.errors]
  if (waiverErrorIsRelevant) result.errors.push(waiversError)
  result.ok = result.errors.length === 0 && result.failures.length === 0
  return result
}

async function run() {
  const cli = parseCli(process.argv.slice(2))
  if (cli.help) {
    console.log(USAGE)
    return 0
  }
  const cwd = process.cwd()
  const baselinePath = cli.baseline ? path.resolve(cwd, cli.baseline) : path.join(ROOT, PERF_BASELINE_FILE)
  const waiversPath = cli.waivers ? path.resolve(cwd, cli.waivers) : path.join(ROOT, PERF_WAIVERS_FILE)
  const determinismMode = cli.reports.length > 0
  const resolvedReports = cli.reports.map((entry) => path.resolve(cwd, entry))
  if (determinismMode && new Set(resolvedReports).size !== resolvedReports.length) {
    throw usageFailure('--reports must resolve to distinct independently measured report files')
  }
  let reportPath = cli.report ? path.resolve(cwd, cli.report) : null
  let stateDir = null
  let stateDirError = null
  try {
    stateDir = gitStateDir(cwd)
  } catch (error) {
    stateDirError = error
  }
  if (!determinismMode && reportPath === null) {
    if (stateDirError !== null) {
      console.error(`perf gate: cannot locate the standard latest report path (${stateDirError?.message ?? stateDirError}); pass --report <path>`)
      return 1
    }
    reportPath = latestReportPath(stateDir)
  }

  const commonErrors = []
  const baselineRead = readText(baselinePath, 'baseline')
  if (baselineRead.error) commonErrors.push(baselineRead.error)

  let waiversDoc = null
  let waiversError = null
  if (fs.existsSync(waiversPath)) {
    const waiversRead = readText(waiversPath, 'waivers')
    if (waiversRead.error) waiversError = waiversRead.error
    else {
      try {
        waiversDoc = JSON.parse(waiversRead.text)
      } catch (error) {
        waiversError = `waivers ${waiversPath} is not valid JSON: ${error?.message ?? error}`
      }
    }
  } else if (cli.waivers !== null) {
    waiversError = `waivers ${waiversPath} does not exist`
  }
  const waiverErrorIsRelevant = waiversError !== null && (cli.waiverIds.length > 0 || cli.waivers !== null)
  if (waiversError !== null && !waiverErrorIsRelevant) {
    console.error(`perf gate: note — ${waiversError}; no waiver id was referenced, so it suppressed nothing`)
  }

  // Thresholds come from the resolved perf config: schema defaults overlaid by
  // the repository config file in the standard state directory, when present.
  let thresholds = resolveTowerConfig({}).perf
  let configPath = stateDir === null ? null : repoConfigPath(path.dirname(stateDir))
  if (stateDir !== null) {
    try {
      thresholds = (await resolveGateThresholds(stateDir)).thresholds
    } catch (error) {
      commonErrors.push(`repository config at ${configPath} cannot provide perf thresholds: ${error?.message ?? error}`)
    }
  }
  const today = todayUtc()

  if (determinismMode) {
    // #417/R467: evaluate real, independently produced report files with the
    // production gate and publish a stable/flipped determinism summary. This
    // catches a flaky measurement whose verdict changes without code changes;
    // it never re-labels one report as several runs and does not run the bench.
    const runs = []
    for (const pathEntry of resolvedReports) {
      const reportRead = readReportFile(pathEntry)
      const result = evaluateReport({
        report: reportRead.report,
        baselineRead,
        thresholds,
        waiversDoc,
        cli,
        commonErrors,
        waiverErrorIsRelevant,
        waiversError,
        reportErrors: reportRead.errors,
        today,
      })
      runs.push({ reportPath: pathEntry, result })
    }
    const determinism = checkVerdictDeterminism(runs.map((entry) => entry.result))
    const stable = determinism.stable
    const verdicts = determinism.verdicts
    const outcome = !stable ? 'flipped' : verdicts[0] ? 'stable-pass' : 'stable-fail'
    const ok = stable && verdicts[0] === true
    const summary = {
      ok,
      stable,
      outcome,
      flipped: !stable,
      verdicts,
      determinism,
      reportPaths: resolvedReports,
      baselinePath,
      waiversPath,
      configPath,
      waiverIds: cli.waiverIds,
      runs: runs.map((entry, index) => ({
        run: index + 1,
        reportPath: entry.reportPath,
        ok: entry.result.ok,
        verdict: entry.result.ok ? 'PASS' : 'FAIL',
        runnerClass: entry.result.reportRunnerClass,
        baselineRunnerClass: entry.result.baselineRunnerClass,
        baselineSourceCommit: entry.result.baselineSourceCommit,
        rowsChecked: entry.result.rowsChecked,
        worstMeasuredP99Ms: entry.result.worstMeasuredP99Ms,
        errors: entry.result.errors,
        failures: entry.result.failures,
        waived: entry.result.waived,
        tailSpikeCount: entry.result.tailSpikes.length,
        loadAdjustments: entry.result.loadAdjustments,
      })),
    }
    if (cli.json) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      const lines = []
      const verdictText = verdicts.map((pass) => (pass ? 'PASS' : 'FAIL')).join(' / ')
      if (stable && verdicts[0]) {
        lines.push(`perf gate: determinism PASS — ${runs.length} independent report(s) all PASS (stable-pass); verdicts ${verdictText}`)
      } else if (stable) {
        lines.push(`perf gate: determinism FAIL — ${runs.length} independent report(s) all FAIL (stable-fail, not a verdict flip); verdicts ${verdictText}`)
      } else {
        lines.push(`perf gate: determinism FAIL — verdict flipped across ${runs.length} independently measured report(s) without code changes: ${verdictText}`)
      }
      for (const flip of determinism.flips) {
        const actualPath = runs[flip.run]?.reportPath ?? 'unknown'
        lines.push(`perf gate: determinism flip — run ${flip.run + 1} ${actualPath} returned ${flip.actual ? 'PASS' : 'FAIL'} while run 1 ${runs[0].reportPath} returned ${flip.expected ? 'PASS' : 'FAIL'}`)
      }
      for (const [index, entry] of runs.entries()) {
        const runner = entry.result.reportRunnerClass ? ` on runner class ${entry.result.reportRunnerClass}` : ''
        lines.push(`perf gate: determinism run ${index + 1} — ${entry.result.ok ? 'PASS' : 'FAIL'}${runner} (${entry.result.rowsChecked} rows checked, ${entry.result.failures.length} breach(es), ${entry.result.errors.length} error(s)): ${entry.reportPath}`)
      }
      for (const [index, entry] of runs.entries()) {
        for (const error of entry.result.errors) lines.push(`perf gate: determinism run ${index + 1} error — ${error}`)
        for (const failure of entry.result.failures) lines.push(`perf gate: determinism run ${index + 1} breach [${failure.class}] ${failure.tool}${failure.view ? `[${failure.view}]` : ''} on ${failure.fixture} (${failure.variant}): measured p99=${failure.measuredP99Ms}ms, baseline p99=${failure.baselineP99Ms}ms`)
      }
      process.stdout.write(`${lines.join('\n')}\n`)
    }
    return ok ? 0 : 1
  }

  const reportRead = readReportFile(reportPath)
  const result = evaluateReport({
    report: reportRead.report,
    baselineRead,
    thresholds,
    waiversDoc,
    cli,
    commonErrors,
    waiverErrorIsRelevant,
    waiversError,
    reportErrors: reportRead.errors,
    today,
  })

  let recordedLatest = null
  if (cli.recordLatest && reportRead.report !== null && reportRead.report?.schema === REPORT_SCHEMA && reportRead.report?.version === REPORT_VERSION) {
    try {
      recordedLatest = recordLatestReport(reportPath, { text: reportRead.text, cwd })
    } catch (error) {
      result.errors.push(`could not record the latest report: ${error?.message ?? error}`)
      result.ok = false
    }
  }

  if (cli.json) {
    console.log(
      JSON.stringify(
        {
          ...result,
          reportPath,
          baselinePath,
          waiversPath,
          configPath,
          waiverIds: cli.waiverIds,
          recordedLatest,
        },
        null,
        2,
      ),
    )
  } else {
    const text = formatGateReport(result, { reportPath, baselinePath })
    const recordedLine = recordedLatest ? `perf gate: recorded latest report at ${recordedLatest}\n` : ''
    process.stdout.write(`${text}${recordedLine}`)
  }
  return result.ok ? 0 : 1
}

await runMain(import.meta.url, run, { errorPrefix: 'perf gate', usage: USAGE })
