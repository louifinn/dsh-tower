// #348 advisory doctor row: the latest recorded benchmark run.
//
// Read-only and bounded: the row reads at most PERF_REPORT_MAX_BYTES from the
// standard per-repository path <state dir>/perf-latest.json, never takes the
// state lock, never writes anything and never returns `fail`, so it cannot
// change the doctor's `ok`. Absence or a malformed file is reported honestly
// as a warning ("no benchmark result recorded yet"), never as a pass. A
// parseable report whose `meta` lacks a usable source commit or ISO-8601
// generatedAt is also an honest warning: its measurements are unverified, so
// the row never says they pass (R369 F292-1).
import path from 'node:path'
import { fsp } from '../adapters/store-fs.js'
import { resolveTowerConfig } from '../domain/config/schema.js'
import {
  PERF_DETAIL_MAX_CHARS,
  PERF_LATEST_FILENAME,
  PERF_REPORT_MAX_BYTES,
  clipPerfDetail,
  perfRowLabel,
  summarizeBenchReport,
} from '../domain/perf.js'

export const PERF_CHECK_ID = 'perf-latency'
const ACTION_MAX_CHARS = 400

function advisoryRow(status, detail, action) {
  return {
    id: PERF_CHECK_ID,
    status,
    detail: clipPerfDetail(detail, PERF_DETAIL_MAX_CHARS),
    ...(action ? { action: clipPerfDetail(action, ACTION_MAX_CHARS) } : {}),
  }
}

function resolvedTargets(config) {
  const defaults = resolveTowerConfig({}).perf
  const perf = config?.perf && typeof config.perf === 'object' ? config.perf : {}
  const target = (key) =>
    typeof perf[key] === 'number' && Number.isFinite(perf[key]) && perf[key] > 0 ? perf[key] : defaults[key]
  return {
    syncP99TargetMs: target('syncP99TargetMs'),
    asyncAcceptanceP99TargetMs: target('asyncAcceptanceP99TargetMs'),
  }
}

function describeOffender(row) {
  return `${perfRowLabel(row)} p99=${row.p99Ms}ms (target ${row.targetMs}ms, +${row.overMs}ms)`
}

/**
 * Build the advisory `perf-latency` doctor row from a recorded report file.
 * Exported for tests; `runDoctor` calls it once per run.
 * @param {any} tower
 * @param {{ perf?: any }} [config]
 */
export async function perfLatencyCheck(tower, config = {}) {
  const targets = resolvedTargets(config)
  const stateDir = tower?.paths?.dir
  if (typeof stateDir !== 'string' || stateDir.length === 0) {
    return advisoryRow(
      'warn',
      `no benchmark result recorded yet: the Tower state directory is unavailable, so ${PERF_LATEST_FILENAME} cannot be located`,
      'advisory only: run tower.repo.doctor({}) inside tower_script for a repository with initialised Tower state; this row never gates health',
    )
  }
  const reportPath = path.join(stateDir, PERF_LATEST_FILENAME)
  // #355/F202: direct node invocations are PowerShell-safe; `npm run ... -- --flag`
  // breaks there because PowerShell drops the `--` separator.
  const recordCommand = `node scripts/bench-tools.mjs --json <report> && node scripts/perf-gate.mjs --report <report> --record-latest`
  let stat
  try {
    stat = await fsp.stat(reportPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return advisoryRow(
        'warn',
        `no benchmark result recorded yet at ${reportPath}; produce one with: ${recordCommand}`,
        'advisory only: this row never gates health; the #347 harness measures the real registered tools and the gate records the latest report for doctor',
      )
    }
    return advisoryRow(
      'warn',
      `no benchmark result recorded yet: ${reportPath} could not be inspected (${error?.code ?? 'error'})`,
      'advisory only: check the permissions of the Tower state directory; this row never gates health',
    )
  }
  if (!stat.isFile()) {
    return advisoryRow(
      'warn',
      `no benchmark result recorded yet: ${reportPath} is not a regular file`,
      'advisory only: remove or repair the unexpected entry at the latest-report path; this row never gates health',
    )
  }
  if (stat.size === 0) {
    return advisoryRow(
      'warn',
      `latest benchmark report at ${reportPath} is empty (malformed); no benchmark result recorded yet`,
      `advisory only: re-run the benchmark and record it: ${recordCommand}`,
    )
  }
  if (stat.size > PERF_REPORT_MAX_BYTES) {
    return advisoryRow(
      'warn',
      `latest benchmark report at ${reportPath} is ${stat.size} B, above the ${PERF_REPORT_MAX_BYTES} B advisory read cap; no benchmark result recorded yet`,
      'advisory only: the doctor parses at most one bounded report (512 KiB); re-record a full-matrix report at the standard path; this row never gates health',
    )
  }
  let text
  try {
    const handle = await fsp.open(reportPath, 'r')
    try {
      const buffer = Buffer.allocUnsafe(PERF_REPORT_MAX_BYTES + 1)
      const { bytesRead } = await handle.read(buffer, 0, PERF_REPORT_MAX_BYTES + 1, 0)
      if (bytesRead > PERF_REPORT_MAX_BYTES) {
        return advisoryRow(
          'warn',
          `latest benchmark report at ${reportPath} exceeds the ${PERF_REPORT_MAX_BYTES} B advisory read cap while reading; no benchmark result recorded yet`,
          'advisory only: the doctor parses at most one bounded report (512 KiB); re-record a full-matrix report at the standard path; this row never gates health',
        )
      }
      text = buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch (error) {
    return advisoryRow(
      'warn',
      `latest benchmark report at ${reportPath} could not be read (${error?.code ?? 'error'}); no benchmark result recorded yet`,
      'advisory only: check the permissions of the Tower state directory; this row never gates health',
    )
  }
  let report
  try {
    report = JSON.parse(text)
  } catch (error) {
    return advisoryRow(
      'warn',
      `latest benchmark report at ${reportPath} is malformed JSON (${String(error?.message ?? error).slice(0, 120)}); no benchmark result recorded yet`,
      `advisory only: re-run the benchmark and record it: ${recordCommand}`,
    )
  }
  let summary
  try {
    summary = summarizeBenchReport(report, targets)
  } catch (error) {
    return advisoryRow(
      'warn',
      `latest benchmark report at ${reportPath} is malformed (${String(error?.message ?? error).slice(0, 160)}); no benchmark result recorded yet`,
      `advisory only: re-run the benchmark and record it: ${recordCommand}`,
    )
  }
  const commit = summary.sourceCommit
    ? `${summary.sourceCommit.slice(0, 12)}${summary.sourceDirty === true ? ' (dirty)' : ''}`
    : 'unknown tip'
  const recorded = summary.recordedAt ?? 'unknown time'
  const runnerLabel = summary.runnerClass
    ? `, runner class ${summary.runnerClass}${summary.runner?.label ? ` (label ${summary.runner.label}, os ${summary.runner.os ?? 'unknown'}${summary.runner.image?.id ? `, image ${summary.runner.image.id}` : ''})` : ''}`
    : ''
  const provenanceLine = `latest recorded benchmark run: tip ${commit}, recorded at ${recorded}${runnerLabel}`
  const asyncNote = `async acceptance target ${summary.async.targetMs}ms not applicable (no async tool measured)`
  if (summary.sync.status === 'pass') {
    const worst = summary.sync.worstRow
    const slowest = worst ? `; slowest row ${perfRowLabel(worst)} p99=${worst.p99Ms}ms` : ''
    return advisoryRow(
      'pass',
      `${provenanceLine}; sync p99 target ${summary.sync.targetMs}ms passes across ${summary.rows} call-SLO row(s)${slowest}; ${asyncNote}; report ${reportPath}`,
    )
  }
  if (!summary.provenance.ok) {
    const missing = summary.provenance.problems.join('; ')
    return advisoryRow(
      'warn',
      `latest benchmark report at ${reportPath} lacks usable provenance (${missing}); its recorded measurements are unverified and are not a passing benchmark; report ${reportPath}`,
      `advisory only: re-run the #347 harness on a committed tree so meta records a full git commit and an ISO-8601 generatedAt, then record the report: ${recordCommand}; this row never gates health`,
    )
  }
  const listed = summary.sync.offenders.map(describeOffender).join('; ')
  const more = summary.sync.offenderCount > summary.sync.offenders.length
    ? `; +${summary.sync.offenderCount - summary.sync.offenders.length} more row(s) above target`
    : ''
  return advisoryRow(
    'warn',
    `${provenanceLine}; sync p99 target ${summary.sync.targetMs}ms WARNS: ${summary.sync.offenderCount} of ${summary.rows} call-SLO row(s) above target — ${listed}${more}; ${asyncNote}; report ${reportPath}`,
    `advisory only: inspect the recorded benchmark report at ${reportPath}; optimize the named offenders or tune perf.syncP99TargetMs only if the target is wrong; this row never gates health`,
  )
}

export { PERF_DETAIL_MAX_CHARS }
