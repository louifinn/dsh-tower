// tower_verify: role-owned, whitelist-only read execution with recorded
// evidence (#202, #252).
//
// A preset has no shell, so this tool gives the mission's owning worker and
// its assigned reviewer a closed read-only whitelist in the mission worktree —
// node --test on tests/*.test.mjs files, tsc --noEmit, one shard batch, and
// #342 red: one test run at the tip and at the mission base in a clean
// temporary checkout. Every result is recorded in mission.testRuns with its
// source (by, role, tip); a verified red proof also records mission.redProofs.
// There is no command string and no shell: tools/verify.js validates the closed
// shape before adapters/verify.js spawns an argument array.
import path from 'node:path'
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import {
  VERIFY_DEFAULT_TIMEOUT_MS,
  VERIFY_MAX_CHECKS,
  VERIFY_MAX_FILES,
  VERIFY_MAX_TIMEOUT_MS,
  VERIFY_MIN_TIMEOUT_MS,
  VerifyInput,
} from '../domain/contracts/tool-inputs/verify.js'
import { asCancelled, assertNotCancelled, cancelledError } from '../host/tool-deadline.js'
import { missionBaseCommit, redProofReport } from '../domain/evidence-red.js'
const WHITELIST =
  'tower_verify only runs the fixed read-only whitelist: {kind:"tests", files:["tests/<name>.test.mjs"]}, {kind:"tsc"}, {kind:"shards", batch:1}, or {kind:"red", files:[one tests/<name>.test.mjs]}'
const TEST_FILE = /^tests\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.test\.mjs$/
function refuse(message) { throw new TowerToolError('invalid-argument', `${message}; ${WHITELIST}`) }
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
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireKnownActor: any, requireMissionParticipant: any, runVerification: any }} deps
 */
export function registerVerifyTool(ctx, deps) {
  const { define, actorFor, requireKnownActor, requireMissionParticipant, runVerification } = deps
  define(ctx, {
    name: 'tower_verify',
    description:
      "Run the fixed read-only verification whitelist in the mission worktree and record each check as a test-run receipt. The mission's worker and assigned reviewer may use it: node --test on tests/*.test.mjs, tsc --noEmit, or one shard batch. No shell or arbitrary command; returns a runId.",
    parameters: VerifyInput,
    aliases: { missionId: ['id'] },
    requiresMissionId: true,
    roles: ['worker', 'reviewer'],
    output: output(SCHEMAS.verify),
    async execute(args, exec) {
      const tower = await deps.openTower(args.repoRoot)
      const actor = await actorFor(tower, exec)
      requireKnownActor(actor, 'tower_verify')
      // F104/#252: holding the worker or reviewer role is not enough — the
      // roster row has to record this session on the mission it is asking
      // about. Without this, any assigned worker or reviewer could run (and
      // record receipts on) another mission's worktree.
      requireMissionParticipant(actor, args.missionId, 'verify it')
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
      // #245: the checks are child processes; a cancelled caller kills the one
      // running and records nothing, so a cancelled call never looks like a pass.
      const startedAt = Date.now()
      const cancelled = { tool: 'tower_verify', phase: 'verify', startedAt }
      assertNotCancelled(exec?.signal, cancelled)
      let results
      try {
        results = await runVerification({ worktreePath: worktree.path, checks, timeoutMs, signal: exec?.signal, baseCommit: missionBaseCommit(context.mission), nodeModulesTarget: worktree.nodeModulesLink?.target, repoRoot: tower.root })
      } catch (error) {
        // #245 R233 F2: a child that aborted and escaped its own status array
        // must still surface as `cancelled`, never as an unexpected failure.
        throw asCancelled(error, cancelled)
      }
      assertNotCancelled(exec?.signal, cancelled)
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
      for (const result of results) {
        const stored = await tower.recordTestRun({
          missionId: args.missionId,
          source,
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
          redReceipt = await tower.recordRedProof({ missionId: args.missionId, source, test: result.red.test, baseCommit: result.red.baseCommit, tipCommit: result.red.tipCommit, baseResult: result.red.baseResult, tipResult: result.red.tipResult })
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
    },
  })
}
