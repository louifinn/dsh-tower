// Shared repository-code job operations (#260, ADR 0013).
//
// The existing synchronous verify and completion pipelines live here so the
// tools stay thin registrations (the tools/** 200-line ceiling) and the
// synchronous handler and background job runner execute ONE implementation:
//   - prepareVerify / runVerifyChecks: closed whitelist validation, sequential
//     checks with per-check receipts; cancellation stops new commands and new
//     receipt/red-proof writes from starting, while receipts already durably
//     committed (including a write that landed while the abort raced it) stay
//     evidence and never turn a cancelled job into a claimed pass;
//   - prepareCompletion / discoverForCompletion / commitCompletion: ordered
//     checkCompletion → admission discovery → tower.complete, with the signal
//     threaded into the completion lock/pre-write boundaries and into receipt
//     recording (an abort before the completion write cancels; a landed
//     completion write settles completed with its real result).
// No state or adapters are captured at module scope; callers pass the fresh
// Tower, actor and injected runner, exactly as the tool handlers do.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import {
  VERIFY_DEFAULT_TIMEOUT_MS,
  VERIFY_MAX_CHECKS,
  VERIFY_MAX_FILES,
  VERIFY_MAX_TIMEOUT_MS,
  VERIFY_MIN_TIMEOUT_MS,
} from '../domain/contracts/tool-inputs/verify.js'
import { missionBaseCommit, redProofReport } from '../domain/evidence-red.js'
import { isCompleteAdmission } from '../domain/vocabulary.js'
import { asCancelled, assertNotCancelled, cancelledError } from './tool-deadline.js'

export const VERIFY_WHITELIST =
  'tower_verify only runs the fixed read-only whitelist: {kind:"tests", files:["tests/<name>.test.mjs"]}, {kind:"tsc"}, {kind:"shards", batch:1}, or {kind:"red", files:[one tests/<name>.test.mjs]}'
const TEST_FILE = /^tests\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.test\.mjs$/

/**
 * Compact evidence of verify receipts already returned by landed writes, used
 * only in the details of a cancellation observed before the next write.
 * @param {any[]} checks
 */
function checkWriteEvidence(checks) {
  return {
    receipts: checks.map((entry) => ({
      check: entry.check,
      kind: entry.kind,
      status: entry.status,
      ...(typeof entry.runId === 'string' ? { runId: entry.runId } : {}),
      ...(typeof entry.redProofId === 'string' ? { redProofId: entry.redProofId } : {}),
    })),
  }
}

function refuse(message) {
  throw new TowerToolError('invalid-argument', `${message}; ${VERIFY_WHITELIST}`)
}

/** Validate one `tests` file reference and prove it stays inside the worktree. */
function testFile(file, worktreePath) {
  if (typeof file !== 'string' || file !== file.trim() || file.length === 0) refuse('every tests file must be a non-empty relative path')
  if (!TEST_FILE.test(file)) refuse(`"${file}" is not a tests/*.test.mjs path (relative, forward slashes, no shell text)`)
  const segments = file.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) refuse(`"${file}" contains a traversal segment`)
  if (path.posix.normalize(file) !== file) refuse(`"${file}" is not a normalized relative path`)
  const resolved = path.resolve(worktreePath, file)
  if (!resolved.startsWith(worktreePath + path.sep)) refuse(`"${file}" escapes the mission worktree`)
  return file
}

/** Validate the closed check union; returns the normalized check the adapter runs. */
function normalizeCheck(raw, index, worktreePath) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse(`checks[${index}] must be an object`)
  const kind = raw.kind
  if (kind === 'red') {
    if (raw.batch !== undefined) refuse(`checks[${index}]: batch belongs to kind "shards", not "red"`)
    if (!Array.isArray(raw.files) || raw.files.length !== 1) refuse(`checks[${index}]: kind "red" needs exactly one test file`)
    const file = testFile(raw.files[0], worktreePath)
    return { kind, files: [file], label: `red ${file}` }
  }
  if (kind === 'tests') {
    if (raw.batch !== undefined) refuse(`checks[${index}]: batch belongs to kind "shards", not "tests"`)
    if (!Array.isArray(raw.files) || raw.files.length === 0) refuse(`checks[${index}]: kind "tests" needs files`)
    if (raw.files.length > VERIFY_MAX_FILES) refuse(`checks[${index}]: at most ${VERIFY_MAX_FILES} test files`)
    const files = raw.files.map((file) => testFile(file, worktreePath))
    if (new Set(files).size !== files.length) refuse(`checks[${index}]: duplicate test file`)
    return { kind, files, label: files.length === 1 ? `tests ${files[0]}` : `tests ${files.length} files` }
  }
  if (kind === 'tsc') {
    if (raw.files !== undefined || raw.batch !== undefined) refuse(`checks[${index}]: kind "tsc" takes no files or batch`)
    return { kind, label: 'tsc' }
  }
  if (kind === 'shards') {
    if (raw.files !== undefined) refuse(`checks[${index}]: kind "shards" takes no files`)
    const batch = raw.batch ?? 1
    if (!Number.isInteger(batch) || batch < 1 || batch > 100) refuse(`checks[${index}]: batch must be an integer 1-100`)
    return { kind, batch, label: `shards batch ${batch}` }
  }
  refuse(`checks[${index}]: unknown kind ${JSON.stringify(kind)}`)
}

function timeoutOf(raw) {
  if (raw === undefined) return VERIFY_DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(raw) || raw < VERIFY_MIN_TIMEOUT_MS || raw > VERIFY_MAX_TIMEOUT_MS) refuse(`timeoutMs must be an integer between ${VERIFY_MIN_TIMEOUT_MS} and ${VERIFY_MAX_TIMEOUT_MS}`)
  return raw
}

/**
 * Validate and normalize the closed whitelist request against the mission
 * worktree. Runs before any job row exists and again inside the background
 * runner on its fresh Tower, so both paths reject identically and no stale
 * call-scoped state is reused.
 * @param {any} tower
 * @param {{ missionId: string, checks: any[], timeoutMs?: any }} args
 */
export async function prepareVerify(tower, args) {
  const timeoutMs = timeoutOf(args.timeoutMs)
  if (!Array.isArray(args.checks) || args.checks.length === 0) refuse('checks must contain at least one check')
  if (args.checks.length > VERIFY_MAX_CHECKS) refuse(`at most ${VERIFY_MAX_CHECKS} checks per call`)
  const context = await tower.missionContext(args.missionId)
  const worktree = context.mission.worktree
  if (!worktree) throw new TowerToolError('invalid-transition', `mission ${args.missionId} has no worktree`)
  // Validate the whole request before anything executes: one bad path must
  // reject the call, not run the other checks first.
  const checks = args.checks.map((raw, index) => normalizeCheck(raw, index, worktree.path))
  await tower.assertWorktree(worktree)
  return { timeoutMs, context, worktree, checks }
}

/**
 * Execute the whitelisted checks sequentially and record every receipt. This is
 * the one verify pipeline: sync passes the caller's signal, the background
 * runner the runtime's signal. A failing/inconclusive check never stops the
 * next one. Cancellation prevents new checks and new receipt/red-proof writes
 * from starting: each post-run write boundary checks the signal immediately
 * before the app's cancellable state-lock write. A receipt or red proof already
 * durably committed (including one whose in-flight write landed while the
 * abort raced it) stays evidence; if it was the final write and the pipeline
 * returns normally the real pass/fail outcome is settled, otherwise the next
 * boundary throws the catalogued `cancelled` error and the job settles
 * cancelled without claiming a passing result.
 * @param {any} tower
 * @param {any} actor
 * @param {{ missionId: string }} args
 * @param {{ timeoutMs: number, context: any, worktree: any, checks: any[] }} plan
 * @param {any} signal
 * @param {any} runVerification injected adapter runner
 */
export async function runVerifyChecks(tower, actor, args, plan, signal, runVerification) {
  const { timeoutMs, context, worktree, checks } = plan
  // #245: the checks are child processes; a cancelled caller kills the one
  // running and this pre-recording phase stops before any receipt write, so a
  // cancelled child can never be recorded as a pass. (#260 F298-2 adds explicit
  // boundaries around every later receipt/red-proof write too.)
  const startedAt = Date.now()
  const cancelled = { tool: 'tower_verify', phase: 'verify', startedAt }
  assertNotCancelled(signal, cancelled)
  let results
  try {
    results = await runVerification({ worktreePath: worktree.path, checks, timeoutMs, signal, baseCommit: missionBaseCommit(context.mission), nodeModulesTarget: worktree.nodeModulesLink?.target, repoRoot: tower.root })
  } catch (error) {
    // #245 R233 F2: a child that aborted and escaped its own status array
    // must still surface as `cancelled`, never as an unexpected failure.
    throw asCancelled(error, cancelled)
  }
  assertNotCancelled(signal, cancelled)
  if (results.some((result) => result.status === 'cancelled')) {
    throw cancelledError({
      ...cancelled,
      details: { checks: results.map((result) => result.check) },
      message: 'tower_verify was cancelled while a check was running; no receipt was recorded',
    })
  }
  const checksOut = []
  // #252/#342: every receipt names who produced it; the owning worker and
  // the assigned reviewer share this bounded runner.
  const source = { by: actor.name, role: actor.role, ...(typeof actor.agentId === 'string' && actor.agentId ? { agentId: actor.agentId } : {}) }
  /**
   * #260/F298-2: stop before starting another receipt/red-proof write when the
   * signal is already aborted. Receipts already returned by a landed write are
   * named in details as evidence; this cancelled job never returns a pass.
   * @param {string} next
   * @param {any[]} [extra] the receipt just recorded in this iteration, not yet in checksOut
   */
  const stopBeforeWrite = (next, extra = []) => {
    if (signal?.aborted === true) {
      const evidence = [...checksOut, ...extra]
      throw cancelledError({
        ...cancelled,
        details: checkWriteEvidence(evidence),
        message: `tower_verify was cancelled before ${next} began; ${evidence.length > 0 ? `${evidence.length} already-recorded receipt(s) remain evidence` : 'no receipt was recorded'}`,
      })
    }
  }
  for (const result of results) {
    // Check immediately before each receipt write; the app recording layer
    // also checks before its lock wait and inside the transaction.
    stopBeforeWrite('the next test-run receipt write')
    const stored = await tower.recordTestRun({
      missionId: args.missionId,
      source,
      ...(signal ? { signal, tool: 'tower_verify', phase: 'record-receipt' } : {}),
      receipt: {
        ok: result.status === 'passed',
        status: result.status,
        name: result.check,
        kind: result.kind,
        command: result.command,
        exitCode: result.exitCode ?? null,
        durationMs: result.durationMs,
        summary: result.summary,
        truncated: result.truncated,
        // #325: per-test names/status parsed from the child's report; a
        // non-test check (tsc) or a run with no parseable points records [].
        tests: Array.isArray(result.tests) ? result.tests : [],
        // The runner's own executed count, when it printed one. Absent when
        // unknown (#320): an unknown count is never recorded as zero.
        ...(Number.isInteger(result.count) ? { count: result.count } : {}),
        ...(result.files ? { files: result.files } : {}),
        ...(result.kind === 'shards' ? { batch: result.batch ?? 1 } : {}),
        ...(result.status === 'passed' ? {} : { error: result.summary }),
        // #279: an inconclusive run is persisted as such: `ok` stays false
        // and the reason travels with the receipt instead of being lost.
        ...(result.status === 'inconclusive' ? { inconclusive: true, reason: result.summary } : {}),
      },
    })
    let redReceipt = null
    if (result.kind === 'red' && result.red?.outcome === 'red' && result.status === 'passed') {
      // The test-run receipt above has landed. If the abort was observed before
      // this red-proof write begins, stop here: the receipt stays evidence and
      // the job settles cancelled rather than claiming a verified pass.
      stopBeforeWrite('the red-proof write', [{ check: result.check, kind: result.kind, status: result.status, runId: stored.id }])
      redReceipt = await tower.recordRedProof({
        missionId: args.missionId,
        source,
        ...(signal ? { signal, tool: 'tower_verify', phase: 'record-red-proof' } : {}),
        test: result.red.test,
        baseCommit: result.red.baseCommit,
        tipCommit: result.red.tipCommit,
        baseResult: result.red.baseResult,
        tipResult: result.red.tipResult,
      })
    }
    const redOut = result.kind === 'red' && result.red
      ? { ...(redReceipt ? { redProofId: redReceipt.id } : {}), redProof: redProofReport({ outcome: result.red.outcome, reason: result.red.reason, test: result.red.test, baseCommit: result.red.baseCommit, tipCommit: result.red.tipCommit, base: result.red.baseResult, tip: result.red.tipResult, receipt: redReceipt }) }
      : {}
    checksOut.push({
      check: result.check,
      kind: result.kind,
      command: result.command,
      status: result.status,
      exitCode: result.exitCode ?? null,
      durationMs: result.durationMs,
      summary: result.summary,
      truncated: result.truncated,
      ...(result.status === 'inconclusive' ? { inconclusive: true, reason: result.summary } : {}),
      runId: stored.id,
      // #252: echo the recorded provenance so the caller can see whose
      // receipt it is and the tip it binds to.
      ...(stored.by ? { by: stored.by } : {}),
      ...(stored.role ? { role: stored.role } : {}),
      ...(stored.tip ? { tip: stored.tip } : {}),
      ...redOut,
    })
  }
  return {
    ok: checksOut.every((entry) => entry.status === 'passed'),
    missionId: args.missionId,
    by: actor.name,
    role: actor.role,
    treeTip: null,
    checks: checksOut,
  }
}

/**
 * Pre-acceptance / pre-completion completion validation. Uses the real
 * completion admission (the same call tower.complete makes again under fresh
 * state), so bad authorization, reports, citations, inbox or worktree facts
 * keep their existing errors and never trigger discovery or a job row.
 * @param {any} tower
 * @param {{ missionId?: any, report: any, result?: any, checks?: any, files?: any, resolves?: any }} args
 * @param {string} agentId
 */
export async function prepareCompletion(tower, args, agentId) {
  const missionId = String(args.missionId)
  // #F73: a worker that calls this tool is alive. If the watchdog marked its
  // row stale (empty/partial catalog or a single missed sweep), its own row
  // may still complete: the completion transaction revives the row and closes
  // it as `inactive` inside the same state lock, so a concurrent sweep can
  // never observe it as an active-but-unobserved row. Every other terminal
  // state still refuses before any repository-controlled work runs.
  const options = { allowStaleSelfReport: true }
  // Validate authorization/state and every cited check (runId and redProofId;
  // normalizeChecks/normalizeCompletionChecks are pure) before executing
  // repository-controlled test code or writing a test receipt. Passing checks
  // here keeps an invalid citation from triggering completion-time discovery
  // before tower.complete validates it (F285-1).
  // F367-1: `result` is part of the completion request digest. Admission must
  // hash the same substantive payload the commit path hashes, or an identical
  // repeat of an accepted survey completion with `result` reads as a conflict.
  const prepared = await tower.checkCompletion(
    { missionId, agentId, report: args.report, result: args.result, checks: args.checks, files: args.files, resolves: args.resolves },
    options,
  )
  // #448: an identical repeat of an accepted plan-attempt completion returns
  // the recorded receipt immediately, without discovery, a job row or evidence.
  return prepared?.duplicate === true ? { ...options, planCompletionDuplicate: prepared } : options
}

/**
 * Completion-time discovery. #136: the `tower-tests` component row is the only
 * switch; admission decides when discovery runs, not whether it may run.
 * `runMissionDiscovery` receives the signal and records its receipt only when
 * that write starts before the abort: no receipt is written when cancellation
 * is observed first, while a receipt transaction already in flight that lands
 * remains evidence in mission.testRuns. A configured failed receipt throws the
 * existing `tests-failed` refusal. Sync passes the caller's signal; the
 * background job passes the runtime's linked cancellation signal into the
 * receipt write's lock wait and pre-write boundary.
 * @param {any} tower
 * @param {string} missionId
 * @param {any} signal
 * @param {any} runMissionDiscovery injected discovery pipeline
 */
export async function discoverForCompletion(tower, missionId, signal, runMissionDiscovery) {
  const context = await tower.missionContext(missionId)
  const testsConfig = /** @type {any} */ (tower.config.tests ?? {})
  if (isCompleteAdmission(testsConfig.admission)) {
    const discovery = await runMissionDiscovery(tower, { id: missionId, worktree: context.mission.worktree }, { signal, tool: 'tower_complete' })
    if (discovery.configured && discovery.receipt.ok !== true) {
      throw new TowerToolError('tests-failed', `test discovery failed for ${missionId}: ${discovery.receipt.error}`)
    }
  }
}

/**
 * Commit the completion through the existing two-phase tower.complete write
 * path, which re-runs checkCompletion inside the settlement preparation and
 * validates the state revision under the state lock. Any refusal throws the
 * underlying catalogued error, which becomes the job's failed error while the
 * already-recorded discovery receipt remains evidence in mission.testRuns.
 *
 * #260/F298-1: the caller's turn/job signal travels as `options.signal` into
 * app/checkCompletion.js. Cancellation is honored while waiting for the state
 * lock and at explicit boundaries before the completion mutation/state write,
 * so an abort there throws catalogued `cancelled` and writes no completion.
 * Once the completion transaction has landed, tower.complete returns its real
 * result regardless of a concurrently aborted signal: the job must settle
 * completed with that result and a completed notice, never cancelled.
 * @param {any} tower
 * @param {{ missionId?: any, report: any, result?: any, checks?: any, files?: any, resolves?: any }} args
 * @param {string} agentId
 * @param {{ allowStaleSelfReport?: boolean, signal?: any }} options
 * @param {any} [signal] explicit turn/job signal (sync and background both pass it)
 */
export async function commitCompletion(tower, args, agentId, options, signal) {
  const missionId = String(args.missionId)
  const checks = [...(Array.isArray(args.checks) ? args.checks : [])]
  // #260/F298-1: thread the signal into the app pipeline only when present, so
  // a direct embedder without one keeps the historical call shape byte-for-byte.
  const completeOptions = signal ? { ...options, signal } : options
  // #149 W4: the receipt already lives in mission.testRuns and is read by
  // domain/evidence.js. Copying a `tests` projection into the completion
  // report would be a second evidence shape, so it is not done here.
  return tower.complete(
    {
      missionId,
      agentId,
      report: args.report,
      result: args.result,
      checks,
      files: args.files,
      resolves: args.resolves,
    },
    completeOptions,
  )
}
