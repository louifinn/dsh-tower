// tower_verify: role-owned, whitelist-only read execution with recorded
// evidence (#202, #252, #260).
//
// A preset has no shell, so this tool gives the mission's owning worker and
// its assigned reviewer a closed read-only whitelist in the mission worktree —
// node --test on tests/*.test.mjs files, tsc --noEmit, one shard batch, and
// #342 red: one test run at the tip and at the mission base in a clean
// temporary checkout. Each result whose receipt write begins before
// cancellation is recorded in mission.testRuns with its source (by, role, tip);
// a verified red proof also records mission.redProofs. Cancellation stops new
// writes from starting; receipts/red proofs already durably committed remain
// evidence and a cancelled job never claims a pass.
// There is no command string and no shell: the shared verifier validates the
// closed shape before adapters/verify.js spawns an argument array.
//
// #260 (ADR 0013): `async:true` accepts a durable job row after the same
// authorization and validation, then runs this exact pipeline in the background
// with a fresh Tower and its own cancellation signal. A verify job is cancelled
// with the submitting turn; sync output bytes stay unchanged. The pipeline
// lives in host/repo-code-operations.js so tools stay thin (architecture size).
import { verifyOutputSchema, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { VerifyInput } from '../domain/contracts/tool-inputs/verify.js'
import { jobInputDigest, jobOutcomeForVerifyResult, jobOwnerFromActor } from '../domain/jobs.js'
import { isCancelled, cancelledError } from '../host/tool-deadline.js'
import { prepareVerify, runVerifyChecks } from '../host/repo-code-operations.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireKnownActor: any, requireMissionParticipant: any, runVerification: any, jobs?: any }} deps
 */
export function registerVerifyTool(ctx, deps) {
  const { define, actorFor, requireKnownActor, requireMissionParticipant, runVerification } = deps

  define(ctx, {
    name: 'tower_verify',
    description:
      "Run the fixed read-only verification whitelist in the mission worktree and record each check as a test-run receipt. The worker or assigned reviewer may run node --test on tests/*.test.mjs, tsc --noEmit, or one shard batch. No shell; returns a runId. async:true job handle; cancelled with the turn.",
    parameters: VerifyInput,
    aliases: { missionId: ['id'] },
    requiresMissionId: true,
    roles: ['worker', 'reviewer'],
    output: output(verifyOutputSchema),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const jobs = deps.jobs
      const actor = await actorFor(tower, exec)
      requireKnownActor(actor, 'tower_verify')
      // F104/#252: holding the worker or reviewer role is not enough — the
      // roster row has to record this session on the mission it is asking
      // about. Without this, any assigned worker or reviewer could run (and
      // record receipts on) another mission's worktree.
      requireMissionParticipant(actor, args.missionId, 'verify it')
      // #260: `async` is optional boolean, default false. A bad value is
      // invalid-argument before any job row exists.
      if (args.async !== undefined && typeof args.async !== 'boolean') {
        throw new TowerToolError('invalid-argument', 'tower_verify async must be a boolean (true or false)')
      }
      const plan = await prepareVerify(tower, args)
      if (args.async === true) {
        if (!jobs || typeof jobs.accept !== 'function') {
          throw new TowerToolError('tool-internal', 'the durable job runtime is not mounted; tower_verify async is unavailable in this build')
        }
        const startedAt = Date.now()
        if (isCancelled(exec?.signal)) {
          throw cancelledError({ tool: 'tower_verify', phase: 'acceptance', startedAt, reason: exec?.signal?.reason })
        }
        const owner = jobOwnerFromActor(actor, exec)
        if (owner.agentId.length === 0 || owner.agentName.length === 0) {
          throw new TowerToolError('not-authorized', 'tower_verify async requires a captured submitting owner (agent id and roster address)')
        }
        // Canonical substantive input only: missionId (alias id resolved),
        // checks and an explicitly supplied timeoutMs. async and signal are
        // excluded by jobInputDigest itself.
        const digestInput = { missionId: args.missionId, checks: args.checks }
        if (args.timeoutMs !== undefined && args.timeoutMs !== null) digestInput.timeoutMs = args.timeoutMs
        return jobs.accept({
          tower,
          kind: 'verify',
          missionId: args.missionId,
          agentId: owner.agentId,
          agentName: owner.agentName,
          inputDigest: jobInputDigest(digestInput),
          turnSignal: exec?.signal,
          run: async (fresh, { signal }) => {
            const freshPlan = await prepareVerify(fresh, args)
            return runVerifyChecks(fresh, actor, args, freshPlan, signal, runVerification)
          },
          interpret: (result) => jobOutcomeForVerifyResult(args.missionId, result),
        })
      }
      // A synchronous call colliding with an active repository-code job for
      // this mission is refused rather than queued or duplicated. Validation
      // above ran first, so invalid input keeps its existing error; with no
      // active job the exact existing synchronous path below runs.
      if (jobs && typeof jobs.assertSyncAllowed === 'function') {
        await jobs.assertSyncAllowed(tower, 'verify', { missionId: args.missionId, tool: 'tower_verify' })
      }
      return runVerifyChecks(tower, actor, args, plan, exec?.signal, runVerification)
    },
  })
}
