// The merge command uses the exact reviewed commit, never a mutable branch name.
// tower_merge — integrate a reviewed mission branch.
// 
// Input: MergeInput (missionId/id, timeoutMs, record, async) from domain contracts.
// Output: merged commit, parents, review evidence, blockers; or, for
//         async:true, the accepted job handle with no `ok` flag.
// Authorization: tower only; the gate is re-evaluated.
// Side effects: git merge, state/activity writes, cleanup on failure; an async
//         call also mints a durable job row and later one tower-jobs inbox notice.
// Failure modes: merge-conflict, merge-hook-failed, merge-shape, job-active.
// The pure intent/shape decisions live in domain/integration; the durable job
// ledger lives in domain/jobs.js + app/jobs.js and the host runner in
// host/job-runtime.js.
// See docs/reference/tools.generated.md for the public shape.
// tower_merge: merge a mission branch into the recorded base.
import { mergeOutputSchema, output } from '../domain/contracts/outputs.js'
import { MergeInput } from '../domain/contracts/tool-inputs/index.js'
import { withFull } from '../domain/contracts/tool-inputs/missions.js'
import { mergeMissionFacts } from '../domain/summary.js'
import { TowerToolError } from '../domain/errors.js'
import { jobInputDigest, jobOwnerFromActor } from '../domain/jobs.js'
import { precheckMergeJob } from '../app/jobs.js'
import { cancelledError, isCancelled } from '../host/tool-deadline.js'
import { observationSummary } from '../host/tool-observers.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * The one merge operation both paths use: the synchronous handler and the
 * background job runner. It owns observation, the same tower.merge pipeline,
 * the #245 git cancellation translation and the #290 `full` projection, so no
 * second gate/intent/merge ordering exists.
 * @param {any} ctx
 * @param {any} tower
 * @param {{ missionId: string, timeoutMs?: any, record?: any, full?: boolean }} args
 * @param {{ signal?: any }} exec
 * @param {number} [startedAt]
 * @param {any} [observe] the injected observeActivity helper
 */
export async function executeMergeOperation(ctx, tower, args, exec, startedAt = Date.now(), observe = null) {
  // #239: the gate decides about this one mission; only its live rows (if any)
  // contribute a parent to read. #245: the catalog read and the merge below
  // both stop when the caller's signal aborts. A background merge passes the
  // runtime's own signal (never the submitting turn's), so a user interrupt
  // does not stop it; the recorded intent and merge.timeoutMs bound it.
  const observed = await observe(ctx, tower, {
    missions: [args.missionId],
    signal: exec?.signal,
  })
  const { activity, parentStatus } = observed
  const partial = observationSummary(observed)
  // #239: a parent the catalog did not answer for is named on the result,
  // so an unreviewed gate is visible as a partial observation, not silent.
  const withObservation = (value) => (partial ? { ...value, observation: partial } : value)
  const result = await tower.merge({
    missionId: args.missionId,
    activity,
    parentStatus,
    timeoutMs: args.timeoutMs,
    record: args.record,
    signal: exec?.signal,
  })
  // #245 R233 F1: the merge app aborted the git child (the merge or its
  // pre-merge hook) and observed what Git holds. This is not a merge
  // failure: the nextAction branches on whether the commit landed, and
  // neither branch says "retry the merge" when that would create a second
  // commit.
  if (result && result.cancelled === true && result.phase === 'git') {
    const landed = result.mergeLanded === true
    throw cancelledError({
      tool: 'tower_merge',
      phase: 'git',
      startedAt,
      details: {
        mergeLanded: landed,
        newTip: result.newTip ?? null,
        branchTip: result.branchTip ?? null,
        baseTip: result.baseTip ?? null,
        ...(result.cleanup ? { cleanup: result.cleanup } : {}),
      },
      message: landed
        ? `tower_merge was cancelled after the merge child had already created commit ${String(result.newTip).slice(0, 7)}; the mission record was not written`
        : 'tower_merge was cancelled while the git child was running; no merge commit exists and the checkout was restored',
      nextAction: landed
        ? 'the merge commit exists in Git: call tower_merge again so it reconciles and records the recorded intent, or verify the commit by hand — do not treat this as a failed merge and do not merge it twice'
        : 'nothing landed and the intent can be retried: re-run tower_merge from a live turn',
    })
  }
  // #290: the commit facts above are already small, so the default result
  // stays byte-identical; `full:true` adds the mission summary and the
  // recorded merge, never the whole mission body.
  if (args.full !== true) return withObservation(result)
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === args.missionId)
  return withObservation(mission ? mergeMissionFacts(result, mission) : result)
}

/**
 * Pre-acceptance input validation for the new async option. It never changes
 * the synchronous path beyond refusing a non-boolean async value; timeoutMs
 * and record are validated for a job before any row exists, with the same
 * invalid-argument rules the synchronous pipeline already uses.
 * @param {any} args
 */
function validateAsyncMergeInput(args) {
  if (args.timeoutMs !== undefined && args.timeoutMs !== null) {
    const ms = Number(args.timeoutMs)
    if (!Number.isInteger(ms) || ms < 1000) {
      throw new TowerToolError('invalid-argument', 'timeoutMs must be an integer of at least 1000 milliseconds')
    }
  }
  if (args.record !== undefined) {
    const record = args.record
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new TowerToolError('invalid-argument', 'tower_merge record must be an object with reason and optional commits')
    }
    if (typeof record.reason !== 'string' || record.reason.length === 0) {
      throw new TowerToolError('invalid-argument', 'tower_merge record.reason must be a non-empty string')
    }
    if (record.commits !== undefined && (!Array.isArray(record.commits) || record.commits.some((entry) => typeof entry !== 'string' || entry.length < 4))) {
      throw new TowerToolError('invalid-argument', 'tower_merge record.commits must be an array of commit strings')
    }
  }
}

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, observeActivity: any, jobs: any }} deps
 */
export function registerMergeTool(ctx, deps) {
  // openTower is injected by the composition root (#69).
  const { define, actorFor, requireTowerActor, observeActivity } = deps
  define(ctx, {
    name: 'tower_merge',
    description:
      'Merge a mission branch into the base with --no-ff after the gate passes, or reconcile an already-landed merge. Pass record:{reason,commits} when the work shipped but no clean review covers the tip. Tower-only. async:true returns a job handle; its outcome arrives as one tower-jobs inbox notice.',
    parameters: withFull(MergeInput),
    aliases: {"missionId":["id"],"timeoutMs":["timeout_ms"]},
    requiresMissionId: true,
    board: true,
    output: output(mergeOutputSchema),
    async execute(args, exec, _resolved) {
      // #285 N353.2: the cancellation error computes details.elapsedMs from
      // this start, so a git-phase cancellation records real elapsed time.
      const startedAt = Date.now()
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const jobs = deps.jobs
      // The runtime already authorized and passed the actor; resolving again
      // through the injected actorFor keeps direct embedders/tests unchanged.
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'merge missions')
      // #259: `async` is optional boolean, default false. A bad value is an
      // invalid-argument before any row exists and before any merge work.
      if (args.async !== undefined && typeof args.async !== 'boolean') {
        throw new TowerToolError('invalid-argument', 'tower_merge async must be a boolean (true or false)')
      }
      if (args.async === true) {
        validateAsyncMergeInput(args)
        if (!jobs || typeof jobs.accept !== 'function') {
          throw new TowerToolError('tool-internal', 'the durable job runtime is not mounted; tower_merge async is unavailable in this build')
        }
        // Validation before acceptance keeps the existing errors (invalid
        // transition, mission missing, no worktree) and creates no job row.
        const pre = await precheckMergeJob(tower, args.missionId)
        if (pre.earlyResult) return pre.earlyResult
        if (isCancelled(exec?.signal)) {
          throw cancelledError({ tool: 'tower_merge', phase: 'acceptance', startedAt, reason: exec?.signal?.reason })
        }
        const owner = jobOwnerFromActor(actor, exec)
        if (owner.agentId.length === 0 || owner.agentName.length === 0) {
          throw new TowerToolError('not-authorized', 'tower_merge async requires a captured submitting owner (agent id and roster address)')
        }
        // Digest the canonical substantive fields, not transport aliases the
        // runtime mirrored onto the handler args: `{id}` and `{missionId}` are
        // the same request, as are `timeout_ms` and `timeoutMs`. async, full and
        // signal are excluded by jobInputDigest itself (repository identity is
        // never an input argument; a repoRoot key is refused before the handler).
        const digestInput = { missionId: args.missionId }
        if (args.timeoutMs !== undefined && args.timeoutMs !== null) digestInput.timeoutMs = Number(args.timeoutMs)
        if (args.record !== undefined) digestInput.record = args.record
        return jobs.accept({
          tower,
          kind: 'merge',
          missionId: args.missionId,
          agentId: owner.agentId,
          agentName: owner.agentName,
          inputDigest: jobInputDigest(digestInput),
          run: (fresh, { signal }) => executeMergeOperation(ctx, fresh, args, { signal }, Date.now(), observeActivity),
        })
      }
      // A synchronous call colliding with an active merge job is refused
      // rather than queued or duplicated. No active job means the exact
      // existing synchronous path below, result bytes untouched.
      if (jobs && typeof jobs.assertSyncAllowed === 'function') {
        await jobs.assertSyncAllowed(tower, 'merge', { missionId: args.missionId, tool: 'tower_merge' })
      }
      return executeMergeOperation(ctx, tower, args, exec, startedAt, observeActivity)
    },
  })
}
