// Durable job ledger model (#259, ADR 0013).
//
// Pure domain constants and transforms shared by the app ledger, the host job
// runtime and the tool contracts. No state lock, persistence, clock or adapter
// lives here: `app/jobs.js` owns the transactions and `host/job-runtime.js`
// owns the background task and plugin boot identity.
// @ts-check
import { createHash } from 'node:crypto'
import { isTowerRole } from './vocabulary.js'
import { GitError, classifyError } from './errors.js'
import { NO_TESTS_RAN_REASON } from './evidence.js'

/** Job kinds admitted by the durable ledger (ADR 0013). */
export const JOB_KINDS = Object.freeze(['merge', 'verify', 'test', 'complete'])
/** Job statuses: one active value and four terminal values. */
export const JOB_STATUSES = Object.freeze(['running', 'completed', 'failed', 'cancelled', 'unknown'])
/** Terminal statuses; first-wins settlement only ever enters one of these. */
export const TERMINAL_JOB_STATUSES = Object.freeze(['completed', 'failed', 'cancelled', 'unknown'])
/** The one status a running row may have. */
export const RUNNING_JOB_STATUS = 'running'
/** Synthetic inbox sender for a settlement notice. */
export const JOB_NOTICE_FROM = 'tower-jobs'
/** Newest terminal/unknown rows retained per repository; running rows are never pruned. */
export const JOB_HISTORY_LIMIT = 100
/** Maximum UTF-8 JSON size of a persisted result or error summary. */
export const JOB_PAYLOAD_MAX_BYTES = 8 * 1024
/** Input keys excluded from the substantive acceptance digest. */
export const JOB_DIGEST_EXCLUDED_KEYS = Object.freeze(['async', 'full', 'signal'])
/** Kinds that run repository code; at most one may be active per mission. */
export const REPO_CODE_JOB_KINDS = Object.freeze(['verify', 'test', 'complete'])
/** Marker appended to a bounded summary/error when its content was truncated. */
export const JOB_TRUNCATION_MARKER = '… [truncated]'

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Canonical JSON for the acceptance digest: object keys sorted recursively,
 * arrays in order, undefined/function values omitted like JSON.stringify.
 * Throws on cyclic input and non-finite numbers are rejected rather than
 * silently written as null, so two different inputs cannot share one digest.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJobJson(value) {
  const seen = new Set()
  /** @param {any} current */
  const normalize = (current) => {
    if (current === null || typeof current === 'string' || typeof current === 'boolean') return current
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new TypeError('job input contains a non-finite number')
      return current
    }
    if (typeof current === 'undefined' || typeof current === 'function' || typeof current === 'symbol' || typeof current === 'bigint') {
      return undefined
    }
    if (typeof current === 'object') {
      if (seen.has(current)) throw new TypeError('job input contains a cycle')
      seen.add(current)
      let normalized
      if (Array.isArray(current)) {
        normalized = current.map((entry) => {
          const item = normalize(entry)
          return item === undefined ? null : item
        })
      } else {
        normalized = {}
        for (const key of Object.keys(current).sort()) {
          const item = normalize(current[key])
          if (item !== undefined) normalized[key] = item
        }
      }
      seen.delete(current)
      return normalized
    }
    throw new TypeError(`job input contains an unsupported value of type ${typeof current}`)
  }
  return JSON.stringify(normalize(value))
}

/**
 * Deterministic sha256 hex over the canonical substantive tool input. Keys
 * named by JOB_DIGEST_EXCLUDED_KEYS never contribute: `async` is the transport
 * flag, `full` only projects the reply, and `signal` is call-scoped
 * cancellation rather than work input. The repository identity is never an
 * input argument: since 3.0.0 the runtime resolves it from the session cwd only
 * and refuses an explicit `repoRoot` before the handler runs (#277).
 * @param {Record<string, any>} input
 * @returns {string}
 */
export function jobInputDigest(input) {
  const substantive = {}
  if (isPlainObject(input)) {
    for (const key of Object.keys(input)) {
      if (JOB_DIGEST_EXCLUDED_KEYS.includes(key)) continue
      substantive[key] = input[key]
    }
  }
  return createHash('sha256').update(canonicalJobJson(substantive), 'utf8').digest('hex')
}

/**
 * The idempotence/single-flight acceptance identity: one kind, one mission and
 * one substantive-input digest. A settled row never owns this key again.
 * @param {{ kind: string, missionId: string, inputDigest: string }} key
 * @returns {string}
 */
export function jobAcceptanceKey({ kind, missionId, inputDigest }) {
  return `${kind}\u0000${missionId}\u0000${inputDigest}`
}

/**
 * Capture the submitting owner for settlement notices. The root session's
 * roster address is always `tower`; a worker/reviewer keeps its roster name.
 * `agentId` is the session id captured from the execution context.
 * @param {any} actor resolved actor from the authorization kernel
 * @param {any} exec tool execution context
 * @returns {{ agentId: string, agentName: string }}
 */
export function jobOwnerFromActor(actor, exec) {
  const rawId = actor?.agentId ?? exec?.agent?.id
  const agentId = rawId === undefined || rawId === null ? '' : String(rawId)
  const agentName = isTowerRole(actor?.role) ? 'tower' : actor?.name === undefined || actor?.name === null ? '' : String(actor.name)
  return { agentId, agentName }
}

/** @param {string} code @returns {string} */
function shortCommit(code) {
  return typeof code === 'string' ? code.slice(0, 7) : ''
}

/**
 * One bounded human summary for a completed result; the full result stays in
 * `result.data` only while it fits the payload budget. Evidence remains in the
 * merge record / mission.testRuns, never copied here as a second ledger.
 * @param {string} missionId
 * @param {Record<string, any>} result
 * @returns {string}
 */
export function jobCompletedSummary(missionId, result) {
  if (typeof result.mergedCommit === 'string' && result.mergedCommit.length > 0) {
    if (result.alreadyMerged === true) return `mission ${missionId} was already merged at ${shortCommit(result.mergedCommit)}`
    return `merged ${missionId} at ${shortCommit(result.mergedCommit)}`
  }
  if (result.alreadyMerged === true) return `mission ${missionId} was already merged`
  return `job completed for ${missionId}`
}

/**
 * Turn one synchronous tool result into the job outcome. An `ok:true` result
 * completes with a bounded summary and data copy; an `ok:false` result (merge
 * blockers, gate refusals, stale-base) is a failed job whose error carries the
 * first blocker code and every blocker's detail. A cancelled marker is a
 * cancelled outcome. Unknown shapes fail closed as `tool-internal`.
 * @param {string} kind
 * @param {string} missionId
 * @param {unknown} result
 * @returns {{ status: 'completed', result: Record<string, any> } | { status: 'failed' | 'cancelled', error: Record<string, any> }}
 */
export function jobOutcomeForResult(kind, missionId, result) {
  if (!isPlainObject(result)) {
    return { status: 'failed', error: boundJobError({ code: 'tool-internal', message: `job ${kind} returned a non-object result for ${missionId}` }) }
  }
  if (result.cancelled === true) {
    return {
      status: 'cancelled',
      error: boundJobError({ code: 'cancelled', message: typeof result.detail === 'string' && result.detail.length > 0 ? result.detail : `${kind} job for ${missionId} was cancelled` }),
    }
  }
  if (result.ok === true) {
    const summary = kind === 'merge' ? jobCompletedSummary(missionId, result) : typeof result.summary === 'string' && result.summary.length > 0 ? result.summary : `job completed for ${missionId}`
    const data = { ...result }
    delete data.ok
    delete data.mission
    delete data.merged
    return {
      status: 'completed',
      result: boundJobResult({ ok: true, summary, data: Object.keys(data).length > 0 ? data : undefined }),
    }
  }
  const blockers = Array.isArray(result.blockers) ? result.blockers.filter(isPlainObject) : []
  if (blockers.length > 0) {
    const first = blockers[0]
    const code = typeof first.code === 'string' && first.code.length > 0 ? first.code : 'tool-internal'
    const message = blockers
      .map((blocker) => (typeof blocker.detail === 'string' && blocker.detail.length > 0 ? `${String(blocker.code ?? 'blocker')}: ${blocker.detail}` : String(blocker.code ?? 'blocker')))
      .join('; ')
    return { status: 'failed', error: boundJobError({ code, message, details: { blockers } }) }
  }
  return { status: 'failed', error: boundJobError({ code: 'tool-internal', message: `${kind} job for ${missionId} did not report ok:true` }) }
}

/**
 * Build one non-passing verification job outcome from the same result the
 * synchronous pipeline returns. A failed, timed-out, errored, unavailable,
 * inconclusive, non-red or otherwise non-passed check never completes the job
 * with ok:true: every non-passed check maps to the catalogued `tests-failed`
 * outcome, whose message and compact details name each check, its status and
 * its recorded runId. The full receipts stay in mission.testRuns.
 * @param {string} missionId
 * @param {any[]} checks
 * @returns {{ status: 'failed', error: Record<string, any> }}
 */
function verifyFailureOutcome(missionId, checks) {
  const bad = checks.filter((entry) => entry.status !== 'passed')
  const described = bad.map((entry) => `${String(entry.check ?? entry.kind ?? 'check')}: ${String(entry.status ?? 'unknown')}`).join('; ')
  const details = {
    checks: bad.map((entry) => ({
      check: typeof entry.check === 'string' ? entry.check : String(entry.check ?? ''),
      kind: typeof entry.kind === 'string' ? entry.kind : '',
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
      ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {}),
      ...(typeof entry.summary === 'string' ? { summary: entry.summary } : {}),
    })),
  }
  return {
    status: 'failed',
    error: boundJobError({
      code: 'tests-failed',
      message: `tower_verify for ${missionId} did not pass every check: ${described || 'the result reported no passed checks'}`,
      details,
    }),
  }
}

/**
 * Turn a `tower_verify` result (whitelisted checks already run and every
 * receipt recorded) into a durable job outcome (#260). All checks passed means
 * `completed` with ok:true, a bounded summary and the recorded runIds; any
 * non-passed check means `failed` with the catalogued `tests-failed` code. A
 * cancelled marker or a result reporting no checks fails closed.
 * @param {string} missionId
 * @param {unknown} result
 * @returns {{ status: 'completed', result: Record<string, any> } | { status: 'failed' | 'cancelled', error: Record<string, any> }}
 */
export function jobOutcomeForVerifyResult(missionId, result) {
  if (!isPlainObject(result)) {
    return { status: 'failed', error: boundJobError({ code: 'tool-internal', message: `job verify returned a non-object result for ${missionId}` }) }
  }
  if (result.cancelled === true) return jobOutcomeForResult('verify', missionId, result)
  const rawChecks = Array.isArray(result.checks) ? result.checks : []
  const checks = rawChecks.filter(isPlainObject)
  const allPassed = result.ok === true && rawChecks.length > 0 && checks.length === rawChecks.length && checks.every((entry) => entry.status === 'passed')
  if (!allPassed) return verifyFailureOutcome(missionId, checks)
  const runIds = checks.map((entry) => entry.runId).filter((entry) => typeof entry === 'string' && entry.length > 0)
  const summary = `verified ${missionId}: ${checks.length}/${checks.length} checks passed`
  const data = {
    missionId,
    ...(typeof result.by === 'string' ? { by: result.by } : {}),
    ...(typeof result.role === 'string' ? { role: result.role } : {}),
    checks: checks.map((entry) => ({
      check: entry.check,
      kind: entry.kind,
      status: entry.status,
      ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {}),
    })),
  }
  return {
    status: 'completed',
    result: boundJobResult({ ok: true, summary, ...(runIds.length > 0 ? { runIds } : {}), data }),
  }
}

/**
 * Map the concrete `tower_test` result of `runMissionDiscovery` to a job
 * outcome (#260). A configured, conclusive passing discovery completes with
 * ok:true, the recorded receipt id in runIds and compact counts; a command
 * that timed out maps to `tests-timeout`; every other failed, unconfigured or
 * zero-tests/inconclusive result maps to `tests-failed` with bounded diagnostics.
 * A zero-test run can therefore never settle as a pass.
 * @param {string} missionId
 * @param {unknown} result
 * @returns {{ status: 'completed', result: Record<string, any> } | { status: 'failed' | 'cancelled', error: Record<string, any> }}
 */
export function jobOutcomeForTestResult(missionId, result) {
  if (!isPlainObject(result)) {
    return { status: 'failed', error: boundJobError({ code: 'tool-internal', message: `job test returned a non-object result for ${missionId}` }) }
  }
  if (result.cancelled === true) return jobOutcomeForResult('test', missionId, result)
  const receipt = isPlainObject(result.receipt) ? result.receipt : null
  const conclusivePass = result.ok === true && result.configured === true && result.inconclusive !== true && receipt?.ok === true && receipt?.inconclusive !== true
  if (conclusivePass) {
    const testsCount = Array.isArray(result.tests) ? result.tests.length : Array.isArray(receipt?.tests) ? receipt.tests.length : Number.isInteger(receipt?.count) ? receipt.count : 0
    const receiptId = typeof receipt?.id === 'string' && receipt.id.length > 0 ? receipt.id : null
    const summary = `test discovery passed for ${missionId}: ${testsCount} test(s)${receiptId ? `, receipt ${receiptId}` : ''}`
    const data = {
      configured: true,
      treeTip: result.treeTip ?? receipt?.treeTip ?? null,
      testsCount,
      ...(receiptId ? { receiptId } : {}),
    }
    return {
      status: 'completed',
      result: boundJobResult({ ok: true, summary, ...(receiptId ? { runIds: [receiptId] } : {}), data }),
    }
  }
  const commands = Array.isArray(result.commands) ? result.commands.filter(isPlainObject) : []
  const receiptCommands = receipt && Array.isArray(receipt.commands) ? receipt.commands.filter(isPlainObject) : []
  const timedOut = [...commands, ...receiptCommands].some((entry) => typeof entry.error === 'string' && /timed out after \d+ms/i.test(entry.error)) || /timed out after \d+ms/i.test(typeof result.error === 'string' ? result.error : '')
  const inconclusive = result.inconclusive === true || receipt?.inconclusive === true
  const rawError = typeof result.error === 'string' && result.error.length > 0
    ? result.error
    : typeof receipt?.error === 'string' && receipt.error.length > 0
      ? receipt.error
      : inconclusive
        ? String(result.reason ?? receipt?.reason ?? 'no tests ran')
        : result.configured === false
          ? 'test discovery is not available at execution time'
          : 'test discovery did not report a passing receipt'
  const code = timedOut ? 'tests-timeout' : 'tests-failed'
  const details = {
    configured: result.configured === true,
    ...(inconclusive ? { inconclusive: true, reason: String(result.reason ?? receipt?.reason ?? NO_TESTS_RAN_REASON) } : {}),
    ...(receipt ? { receiptId: receipt.id ?? null } : {}),
    commands: (commands.length > 0 ? commands : receiptCommands).map((entry) => ({
      id: entry.id,
      ok: entry.ok === true,
      exitCode: entry.exitCode ?? null,
      error: entry.error ?? null,
      ...(entry.inconclusive === true ? { inconclusive: true } : {}),
    })),
  }
  return {
    status: 'failed',
    error: boundJobError({
      code,
      message: timedOut
        ? `test discovery for ${missionId} exceeded its time budget: ${rawError}`
        : `test discovery for ${missionId} failed: ${rawError}`,
      details,
    }),
  }
}

/**
 * Turn a successful `tower_complete` result into the durable job outcome
 * (#260). Completion refusals are thrown by the existing pipeline and become
 * the underlying catalogued error through `jobOutcomeForError`; a result that
 * is not the completion shape fails closed. The result is bounded with the
 * shared 8 KiB truncation marker rule.
 * @param {string} missionId
 * @param {unknown} result
 * @returns {{ status: 'completed', result: Record<string, any> } | { status: 'failed' | 'cancelled', error: Record<string, any> }}
 */
export function jobOutcomeForCompleteResult(missionId, result) {
  if (!isPlainObject(result)) {
    return { status: 'failed', error: boundJobError({ code: 'tool-internal', message: `job complete returned a non-object result for ${missionId}` }) }
  }
  if (result.cancelled === true) return jobOutcomeForResult('complete', missionId, result)
  if (!isPlainObject(result.mission) || !Number.isInteger(result.commits)) {
    return { status: 'failed', error: boundJobError({ code: 'tool-internal', message: `job complete for ${missionId} did not return a completion result` }) }
  }
  const warnings = Array.isArray(result.warnings) ? result.warnings : []
  const commits = result.commits
  const summary = `completed ${missionId} (${commits} commit${commits === 1 ? '' : 's'}${warnings.length > 0 ? `, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''})`
  const missionStatus = typeof result.mission.status === 'string' ? result.mission.status : 'completed'
  // A compact projection of the completed mission travels with the real
  // commit/unread facts; the full mission and evidence stay in state/testRuns.
  const mission = {
    id: typeof result.mission.id === 'string' && result.mission.id.length > 0 ? result.mission.id : missionId,
    status: missionStatus,
    ...(typeof result.mission.kind === 'string' ? { kind: result.mission.kind } : {}),
    ...(typeof result.mission.owner === 'string' ? { owner: result.mission.owner } : {}),
  }
  const data = {
    missionId,
    mission,
    status: missionStatus,
    commits,
    unread: Number.isInteger(result.unread) ? result.unread : 0,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(isPlainObject(result.resolves) ? { resolves: result.resolves } : {}),
  }
  return { status: 'completed', result: boundJobResult({ ok: true, summary, data }) }
}

/**
 * Normalize a thrown background error to a bounded persisted error. The
 * underlying catalogued code is kept; cancellation stays `cancelled`.
 * @param {any} error
 * @returns {{ status: 'failed' | 'cancelled', error: Record<string, any> }}
 */
export function jobOutcomeForError(error) {
  const isGitError = error instanceof GitError || error?.name === 'GitError'
  // A Git adapter failure carries an errno in .code and must be classified to
  // the catalogued git-failed/git-timeout/cancelled code; a structured tool
  // error already carries its catalogued code and message; any other thrown
  // value with a string code keeps that underlying code, never a bare errno.
  const classified = isGitError ? classifyError(error) : null
  const rawCode = classified?.code ?? (typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'tool-internal')
  const cancelled = rawCode === 'cancelled' || rawCode === 'ABORT_ERR' || error?.name === 'AbortError' || error?.cancelled === true
  const code = cancelled ? 'cancelled' : rawCode
  const message = String(error?.message ?? classified?.message ?? error ?? `${code}`)
  const rawDetails = error?.details !== undefined && error?.details !== null ? error.details : classified?.details
  const details = rawDetails !== undefined && rawDetails !== null ? rawDetails : undefined
  return { status: cancelled ? 'cancelled' : 'failed', error: boundJobError({ code, message, ...(details !== undefined ? { details } : {}) }) }
}

/**
 * Request a bounded error payload. Oversize errors are truncated
 * deterministically with JOB_TRUNCATION_MARKER; details are dropped whole
 * before the code and marker-bearing message are allowed to exceed the cap.
 * @param {{ code?: unknown, message?: unknown, details?: unknown }} error
 * @param {number} [maxBytes]
 * @returns {any}
 */
export function boundJobError(error, maxBytes = JOB_PAYLOAD_MAX_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : JOB_PAYLOAD_MAX_BYTES
  const codeRaw = typeof error?.code === 'string' && error.code.length > 0 ? error.code : 'tool-internal'
  const messageRaw = typeof error?.message === 'string' ? error.message : String(error?.message ?? '')
  const hasDetails = error?.details !== undefined
  const full = { code: codeRaw, message: messageRaw, ...(hasDetails ? { details: error?.details } : {}) }
  if (jsonBytes(full) <= limit) return full
  const marker = JOB_TRUNCATION_MARKER
  const withDetails = { code: codeRaw, message: clipText(messageRaw, limit, marker, true), ...(hasDetails ? { details: error?.details } : {}) }
  if (jsonBytes(withDetails) <= limit) return withDetails
  const noDetails = { code: codeRaw, message: clipText(messageRaw, limit, marker, true) }
  if (jsonBytes(noDetails) <= limit) return noDetails
  return fitTextField({ code: codeRaw }, 'message', messageRaw, marker, limit)
}

/**
 * Request a bounded completed result payload. The full result is kept byte for
 * byte when it fits; otherwise data is dropped before runIds, and the summary
 * carries a truncation marker. Deterministic for the same input and cap.
 * @param {{ ok: boolean, summary: string, runIds?: any, data?: any }} result
 * @param {number} [maxBytes]
 * @returns {any}
 */
export function boundJobResult(result, maxBytes = JOB_PAYLOAD_MAX_BYTES) {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : JOB_PAYLOAD_MAX_BYTES
  const ok = result?.ok === true
  const summary = typeof result?.summary === 'string' ? result.summary : String(result?.summary ?? '')
  const runIds = Array.isArray(result?.runIds) ? result.runIds.filter((entry) => typeof entry === 'string') : undefined
  const hasData = result?.data !== undefined
  const marker = JOB_TRUNCATION_MARKER
  const full = { ok, summary, ...(runIds !== undefined ? { runIds } : {}), ...(hasData ? { data: result?.data } : {}) }
  if (jsonBytes(full) <= limit) return full
  const clipped = clipText(summary, Math.min(1024, limit), marker, false)
  if (hasData) {
    const withData = { ok, summary: clipped, ...(runIds !== undefined ? { runIds } : {}), data: result?.data }
    if (jsonBytes(withData) <= limit) return withData
  }
  const summaryOnlyRuns = { ok, summary: clipText(summary, Math.min(1024, limit), hasData ? '… [truncated: data omitted]' : marker, true), ...(runIds !== undefined ? { runIds } : {}) }
  if (jsonBytes(summaryOnlyRuns) <= limit) return summaryOnlyRuns
  const textOnly = { ok, summary: clipText(summary, Math.min(1024, limit), hasData ? '… [truncated: data omitted]' : marker, true) }
  if (jsonBytes(textOnly) <= limit) return textOnly
  return fitTextField({ ok }, 'summary', summary, hasData ? '… [truncated: data omitted]' : marker, limit)
}

/**
 * Final fit for an object carrying one bounded text field. Shrinks the field
 * budget until the JSON fits; the envelope overhead alone is tiny relative to
 * the 8 KiB default.
 * @param {Record<string, any>} base
 * @param {string} field
 * @param {string} text
 * @param {string} marker
 * @param {number} limit
 * @returns {Record<string, any>}
 */
function fitTextField(base, field, text, marker, limit) {
  const overhead = jsonBytes({ ...base, [field]: '' })
  let budget = Math.max(0, limit - overhead)
  let clipped = clipText(text, budget, marker, true)
  let candidate = { ...base, [field]: clipped }
  let guard = 0
  while (jsonBytes(candidate) > limit && budget > 0 && guard < 8) {
    const over = jsonBytes(candidate) - limit
    budget = Math.max(0, budget - over - 1)
    clipped = clipText(text, budget, marker, true)
    candidate = { ...base, [field]: clipped }
    guard += 1
  }
  if (jsonBytes(candidate) <= limit) return candidate
  // Pathological cap smaller than the object envelope: keep as much marker as fits.
  return { ...base, [field]: String(marker).slice(0, Math.max(0, budget)) }
}

/**
 * UTF-8 byte length of the JSON representation; a non-serializable value is
 * reported as Infinity so callers treat it as unbounded.
 * @param {unknown} value
 */
function jsonBytes(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : Infinity
  } catch {
    return Infinity
  }
}

/** @param {string} text */
function utf8Length(text) {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Clip text to at most maxBytes UTF-8 bytes. With forceMarker the marker is
 * always present (unless the cap cannot even hold it); without it the text is
 * returned unchanged when it already fits.
 * @param {string} text
 * @param {number} maxBytes
 * @param {string} marker
 * @param {boolean} forceMarker
 */
function clipText(text, maxBytes, marker, forceMarker) {
  const input = typeof text === 'string' ? text : String(text ?? '')
  if (!forceMarker && utf8Length(input) <= maxBytes) return input
  if (utf8Length(marker) >= maxBytes) return sliceUtf8(marker, maxBytes)
  let output = ''
  let used = 0
  const room = maxBytes - utf8Length(marker)
  for (const char of input) {
    const bytes = utf8Length(char)
    if (used + bytes > room) break
    output += char
    used += bytes
  }
  return output + marker
}

/**
 * @param {string} text
 * @param {number} maxBytes
 */
function sliceUtf8(text, maxBytes) {
  let output = ''
  let used = 0
  for (const char of text) {
    const bytes = utf8Length(char)
    if (used + bytes > maxBytes) break
    output += char
    used += bytes
  }
  return output
}

/**
 * Mint one running row from the next sequence number. Pure: the caller passes
 * the clock time and the current plugin host identity.
 * @param {{ seq: number, kind: string, missionId: string, agentId: string, agentName: string, inputDigest: string, host: { pid: number, boot: string }, now: number }} input
 */
export function createJobRow({ seq, kind, missionId, agentId, agentName, inputDigest, host, now }) {
  return {
    id: `job-${seq}`,
    kind,
    status: RUNNING_JOB_STATUS,
    missionId,
    agentId,
    agentName,
    inputDigest,
    requestedAt: now,
    startedAt: now,
    settledAt: null,
    host: { pid: host.pid, boot: host.boot },
    result: null,
    error: null,
    noticeId: null,
    notifiedAt: null,
    attempts: [{ attempt: 1, status: RUNNING_JOB_STATUS, startedAt: now, settledAt: null, host: { pid: host.pid, boot: host.boot } }],
  }
}

/**
 * The public accepted handle. It deliberately has no `ok` flag: the work is
 * running and its outcome is delivered by the durable inbox notice.
 * @param {Record<string, any>} job
 * @param {{ deduplicated?: boolean }} [options]
 */
export function jobAcceptedResponse(job, options = {}) {
  const nextAction = `${job.id} (${job.kind} ${job.missionId}) is running; keep working — its outcome arrives as one durable inbox notice from ${JOB_NOTICE_FROM} (read it with tower_inbox). Every terminal settlement (completed, failed, cancelled or unknown) also makes one best-effort attempt to wake the captured submitting owner through the live agents registry: idle gets followup (a new turn); any other live status gets steer (in the current turn, never a second concurrent turn); absent or cold is notice-only. There is no inject path and no retry.`
  return {
    accepted: true,
    job: { id: job.id, kind: job.kind, status: job.status, missionId: job.missionId, requestedAt: job.requestedAt },
    ...(options.deduplicated === true ? { deduplicated: true } : {}),
    nextAction,
  }
}

/**
 * Build the durable settlement notice as the message-store input. The body is
 * a notification of facts (job, status, mission, summary or error), never a
 * copy of evidence. The store assigns the message id and timestamps.
 * @param {Record<string, any>} job
 * @param {{ summary?: string }} [options]
 */
export function jobNotice(job, options = {}) {
  const subject = `${job.id} ${job.status}: ${job.kind} ${job.missionId}`
  let detail = ''
  if (job.status === 'completed') detail = options.summary ?? job.result?.summary ?? ''
  else if (job.status === 'failed' || job.status === 'cancelled') detail = `${job.error?.code ?? 'error'}: ${job.error?.message ?? ''}`
  else if (job.status === 'unknown') detail = `the host process that owned this job (pid ${job.host?.pid ?? 'unknown'}) is no longer this live plugin instance; whether the work finished is unknown. The job row is terminal — re-run the work as a new call to start a new job.`
  const lines = [
    `${job.id} (${job.kind} for ${job.missionId}) settled as ${job.status}.`,
    ...(detail ? [detail] : []),
    `This is the durable settlement notice from ${JOB_NOTICE_FROM}; read it with tower_inbox.`,
  ]
  return { from: JOB_NOTICE_FROM, to: job.agentName, subject, body: lines.join('\n') }
}

/**
 * Drop the oldest terminal/unknown rows over the retention cap. Running rows
 * are always kept, so the document can hold up to limit + live jobs. Newest is
 * decided by the numeric job sequence (ids are monotonic and never reused).
 * @param {Record<string, any>} state mutated in place
 * @param {number} [limit]
 * @returns {string[]} pruned job ids
 */
export function pruneJobs(state, limit = JOB_HISTORY_LIMIT) {
  if (!Array.isArray(state?.jobs)) return []
  const terminal = state.jobs.filter((job) => job && job.status !== RUNNING_JOB_STATUS)
  if (terminal.length <= limit) return []
  const ordered = [...terminal].sort((a, b) => jobSequence(a) - jobSequence(b))
  const drop = new Set(ordered.slice(0, terminal.length - limit).map((job) => job.id))
  state.jobs = state.jobs.filter((job) => !drop.has(job.id))
  return [...drop]
}

/** Numeric suffix of a `job-<n>` id; 0 for anything else. @param {any} job */
export function jobSequence(job) {
  const match = /^job-(\d+)$/.exec(typeof job?.id === 'string' ? job.id : '')
  return match ? Number(match[1]) : 0
}

/**
 * Whether a stored running host is this live plugin instance: its pid must be
 * provably alive and its boot id must equal the current instance boot. A dead
 * pid or a different boot (new DSH process or HMR reload) is not trusted.
 * @param {{ pid?: any, boot?: any }} host
 * @param {{ pid: number, boot: string }} current
 * @param {(pid: number) => boolean | null} isAlive
 */
export function jobHostTrusted(host, current, isAlive) {
  if (!isPlainObject(host) || !Number.isInteger(host.pid) || typeof host.boot !== 'string') return false
  if (host.boot !== current?.boot) return false
  let alive = null
  try {
    alive = isAlive(host.pid)
  } catch {
    alive = false
  }
  return alive === true
}

/**
 * Validate the optional jobs/jobSeq ledger semantically. Returns null when
 * valid, otherwise the state-corrupt diagnostic. A legacy document without
 * `jobs` is always valid; no migration or schema bump is involved.
 * @param {Record<string, any>} state
 * @param {string} [where]
 * @returns {string | null}
 */
export function jobLedgerError(state, where = '') {
  if (!isPlainObject(state)) return `tower state is not an object${where}`
  const { jobs, jobSeq } = state
  if (jobSeq !== undefined && (!Number.isInteger(jobSeq) || jobSeq < 0)) {
    return `tower state jobSeq is not a non-negative integer${where}`
  }
  if (jobs === undefined) return null
  if (!Array.isArray(jobs)) return `tower state jobs is not an array${where}`
  if (jobs.length > 0 && jobSeq === undefined) return `tower state jobs requires jobSeq${where}`
  const ids = new Set()
  let maxId = 0
  let runningMerge = null
  /** @type {Map<string, any>} */
  const runningRepoCode = new Map()
  for (const job of jobs) {
    if (!isPlainObject(job)) return `invalid job entry${where}`
    const id = job.id
    if (typeof id !== 'string' || !/^job-[1-9]\d*$/.test(id)) return `job has invalid id ${String(id)}${where}`
    if (ids.has(id)) return `duplicate job id ${id}${where}`
    ids.add(id)
    const seq = Number(id.slice(4))
    if (seq > maxId) maxId = seq
    if (!JOB_KINDS.includes(job.kind)) return `job ${id} has unknown kind ${String(job.kind)}${where}`
    if (!JOB_STATUSES.includes(job.status)) return `job ${id} has unknown status ${String(job.status)}${where}`
    for (const field of ['missionId', 'agentId', 'agentName']) {
      if (typeof job[field] !== 'string' || job[field].trim().length === 0) return `job ${id} has invalid ${field}${where}`
    }
    if (typeof job.inputDigest !== 'string' || !/^[0-9a-f]{64}$/.test(job.inputDigest)) {
      return `job ${id} has invalid inputDigest${where}`
    }
    for (const field of ['requestedAt', 'startedAt']) {
      if (typeof job[field] !== 'number' || !Number.isFinite(job[field])) return `job ${id} has invalid ${field}${where}`
    }
    if (job.startedAt < job.requestedAt) return `job ${id} started before it was requested${where}`
    if (!isPlainObject(job.host) || !Number.isInteger(job.host.pid) || job.host.pid <= 0 || typeof job.host.boot !== 'string' || job.host.boot.length === 0) {
      return `job ${id} has an invalid host identity${where}`
    }
    if (job.attempts !== undefined) {
      if (!Array.isArray(job.attempts) || job.attempts.length === 0) return `job ${id} has invalid attempts${where}`
      for (const attempt of job.attempts) {
        if (!isPlainObject(attempt) || !Number.isInteger(attempt.attempt) || attempt.attempt < 1) return `job ${id} has an invalid attempt row${where}`
        if (typeof attempt.startedAt !== 'number' || !Number.isFinite(attempt.startedAt)) return `job ${id} attempt has invalid startedAt${where}`
        if (typeof attempt.status !== 'string' || !JOB_STATUSES.includes(attempt.status)) return `job ${id} attempt has invalid status${where}`
        if (attempt.settledAt !== null && (typeof attempt.settledAt !== 'number' || !Number.isFinite(attempt.settledAt))) return `job ${id} attempt has invalid settledAt${where}`
      }
    }
    const running = job.status === RUNNING_JOB_STATUS
    if (running) {
      if (job.settledAt !== null) return `running job ${id} records settledAt${where}`
      if (job.result !== null) return `running job ${id} records a result${where}`
      if (job.error !== null) return `running job ${id} records an error${where}`
      if (job.noticeId !== null) return `running job ${id} records a noticeId${where}`
      if (job.notifiedAt !== null) return `running job ${id} records notifiedAt${where}`
    } else {
      if (typeof job.settledAt !== 'number' || !Number.isFinite(job.settledAt)) return `job ${id} is ${job.status} without settledAt${where}`
      if (job.settledAt < job.startedAt) return `job ${id} settled before it started${where}`
      if (job.noticeId !== null && (typeof job.noticeId !== 'string' || job.noticeId.length === 0)) return `job ${id} has invalid noticeId${where}`
      if (job.notifiedAt !== null && (typeof job.notifiedAt !== 'number' || !Number.isFinite(job.notifiedAt))) return `job ${id} has invalid notifiedAt${where}`
      if (job.status === 'completed') {
        const problem = jobResultError(job.result, id, where)
        if (problem) return problem
        if (job.result?.ok !== true) return `completed job ${id} has a result that is not ok${where}`
        if (job.error !== null) return `completed job ${id} records an error${where}`
      } else if (job.status === 'failed' || job.status === 'cancelled') {
        const problem = jobErrorShapeError(job.error, id, where)
        if (problem) return problem
        if (job.result !== null) return `${job.status} job ${id} records a result${where}`
      } else {
        if (job.result !== null) return `unknown job ${id} records a result${where}`
        if (job.error !== null) return `unknown job ${id} records an error${where}`
      }
    }
    if (running && job.kind === 'merge') {
      if (runningMerge !== null) return `jobs ${runningMerge} and ${id} are both running merge jobs; at most one merge per repository may be active${where}`
      runningMerge = id
    }
    if (running && REPO_CODE_JOB_KINDS.includes(job.kind)) {
      const held = runningRepoCode.get(job.missionId)
      if (held !== undefined) return `jobs ${held} and ${id} are both running repository-code jobs for mission ${job.missionId}; at most one may be active${where}`
      runningRepoCode.set(job.missionId, id)
    }
  }
  if (maxId > 0 && (jobSeq === undefined || jobSeq < maxId)) {
    return `tower state jobSeq ${String(jobSeq)} is below the newest job id job-${maxId}${where}`
  }
  return null
}

/**
 * @param {any} result
 * @param {string} id
 * @param {string} where
 * @returns {string | null}
 */
function jobResultError(result, id, where) {
  if (!isPlainObject(result)) return `job ${id} has no valid result object${where}`
  for (const key of Object.keys(result)) {
    if (!['ok', 'summary', 'runIds', 'data'].includes(key)) return `job ${id} result has unknown field ${key}${where}`
  }
  if (typeof result.ok !== 'boolean') return `job ${id} result has invalid ok${where}`
  if (typeof result.summary !== 'string' || result.summary.trim().length === 0) return `job ${id} result has invalid summary${where}`
  if (result.runIds !== undefined && (!Array.isArray(result.runIds) || result.runIds.some((entry) => typeof entry !== 'string' || entry.length === 0))) {
    return `job ${id} result has invalid runIds${where}`
  }
  if (payloadBytes(result) > JOB_PAYLOAD_MAX_BYTES) return `job ${id} result exceeds ${JOB_PAYLOAD_MAX_BYTES} bytes${where}`
  return null
}

/**
 * @param {any} error
 * @param {string} id
 * @param {string} where
 * @returns {string | null}
 */
function jobErrorShapeError(error, id, where) {
  if (!isPlainObject(error)) return `job ${id} has no valid error object${where}`
  for (const key of Object.keys(error)) {
    if (!['code', 'message', 'details'].includes(key)) return `job ${id} error has unknown field ${key}${where}`
  }
  if (typeof error.code !== 'string' || error.code.trim().length === 0) return `job ${id} error has invalid code${where}`
  if (typeof error.message !== 'string') return `job ${id} error has invalid message${where}`
  if (payloadBytes(error) > JOB_PAYLOAD_MAX_BYTES) return `job ${id} error exceeds ${JOB_PAYLOAD_MAX_BYTES} bytes${where}`
  return null
}

/** @param {unknown} value */
function payloadBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    return Infinity
  }
}
