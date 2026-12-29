// tower_complete: worker completion admission (#260 adds optional async).
//
// One ordered pipeline serves both paths (host/repo-code-operations.js):
//   validate state at acceptance (checkCompletion: authorization, cited
//   checks, report size, unread inbox, worktree/commit facts) → background
//   discovery when the tests admission is 'complete' (the recordTestRun receipt
//   is written before the completion attempt when its write starts before
//   cancellation, and stays as evidence if that attempt is refused or later
//   cancelled) → tower.complete, whose own checkCompletion re-validates
//   admission against fresh state before the settlement/write transaction.
// A complete job follows test on turn interrupt and is cancelled with the
// submitting turn: no new discovery command/receipt write starts after an
// abort, an abort before the completion mutation/state write cancels with no
// completion written, and a completion state write that lands settles
// completed with its real result even if the abort arrived during/just after
// that write. The synchronous branch below returns today's exact bytes when no
// abort occurs.
import { completeOutputSchema, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { CompleteInput } from '../domain/contracts/tool-inputs/index.js'
import { jobInputDigest, jobOutcomeForCompleteResult, jobOwnerFromActor } from '../domain/jobs.js'
import { assertNotCancelled, cancelledError, isCancelled } from '../host/tool-deadline.js'
import { prepareCompletion, discoverForCompletion, commitCompletion } from '../host/repo-code-operations.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'
import { duplicateCompletionResult } from '../app/plan-terminals.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, runMissionDiscovery: any, jobs?: any, actorFor?: any }} deps
 */
export function registerCompleteTool(ctx, deps) {
  const { define, runMissionDiscovery } = deps

  define(ctx, {
    name: 'tower_complete',
    description:
      'Worker-only: complete a mission: tasks done/dropped, no blockers, current owner, a commit (survey/sandbox: recorded commit), no unread inbox; artifacts need declared deliverables at tip. checks record evidence; result is survey-only. async:true returns a job handle cancelled with the turn.',
    parameters: CompleteInput,
    aliases: { "missionId": ["id"] },
    roles: ['worker', 'survey'],
    requiresMissionId: true,
    board: true,
    output: output(completeOutputSchema),
    async execute(args, exec, resolvedActor) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const jobs = deps.jobs
      // #260: `async` is optional boolean, default false. Authorization/role
      // already ran in define(); a bad value is invalid-argument before any
      // completion validation side effect or job row.
      if (args.async !== undefined && typeof args.async !== 'boolean') {
        throw new TowerToolError('invalid-argument', 'tower_complete async must be a boolean (true or false)')
      }
      const agentId = String(exec.agent.id)
      const missionId = String(args.missionId)
      const options = { allowStaleSelfReport: true }
      if (args.async === true) {
        // Ordered acceptance phase: validate admission now, before a row. The
        // background runner does discovery and then tower.complete, which
        // re-validates admission itself against fresh state before writing.
        const preparedOptions = await prepareCompletion(tower, args, agentId)
        if (preparedOptions?.planCompletionDuplicate) {
          const duplicate = preparedOptions.planCompletionDuplicate
          return duplicateCompletionResult(duplicate.state, duplicate.mission, duplicate.receipt, duplicate.worker)
        }
        if (!jobs || typeof jobs.accept !== 'function') {
          throw new TowerToolError('tool-internal', 'the durable job runtime is not mounted; tower_complete async is unavailable in this build')
        }
        const startedAt = Date.now()
        if (isCancelled(exec?.signal)) {
          throw cancelledError({ tool: 'tower_complete', phase: 'acceptance', startedAt, reason: exec?.signal?.reason })
        }
        const actor = resolvedActor ?? (typeof deps.actorFor === 'function' ? await deps.actorFor(tower, exec) : null)
        const owner = jobOwnerFromActor(actor, exec)
        if (owner.agentId.length === 0 || owner.agentName.length === 0) {
          throw new TowerToolError('not-authorized', 'tower_complete async requires a captured submitting owner (agent id and roster address)')
        }
        // Canonical substantive input only: the completion fields, excluding
        // async, full and signal through jobInputDigest itself. Absent
        // optional fields are omitted so `undefined` and absence agree.
        const digestInput = { missionId }
        for (const key of ['report', 'result', 'checks', 'files', 'resolves']) {
          if (args[key] !== undefined) digestInput[key] = args[key]
        }
        return jobs.accept({
          tower,
          kind: 'complete',
          missionId,
          agentId: owner.agentId,
          agentName: owner.agentName,
          inputDigest: jobInputDigest(digestInput),
          turnSignal: exec?.signal,
          run: async (fresh, { signal }) => {
            const runStartedAt = Date.now()
            const cancelled = { tool: 'tower_complete', phase: 'discovery', startedAt: runStartedAt }
            // A turn abort before discovery starts stops here: no child or new
            // receipt write runs and the runtime settles cancelled.
            assertNotCancelled(signal, cancelled)
            await discoverForCompletion(fresh, missionId, signal, runMissionDiscovery)
            // The discovery receipt (if one was recorded, including one whose
            // in-flight write landed while the abort raced it) stays evidence
            // in mission.testRuns. An abort observed before tower.complete
            // starts settles cancelled without attempting the completion write;
            // commitCompletion threads the signal into the completion lock and
            // pre-write guards, while a completion write that lands settles
            // completed with the real result.
            assertNotCancelled(signal, { ...cancelled, phase: 'complete' })
            return commitCompletion(fresh, args, agentId, options, signal)
          },
          interpret: (result) => jobOutcomeForCompleteResult(missionId, result),
        })
      }
      // A synchronous call colliding with an active repository-code job for
      // this mission is refused job-active, never queued. With no active job
      // the exact existing synchronous pipeline below runs.
      const preparedOptions = await prepareCompletion(tower, args, agentId)
      // #448/F367-1: an identical repeat of an accepted completion returns the
      // recorded receipt here too, before any discovery or repository work;
      // admission hashes the same payload (including survey `result`) as commit.
      if (preparedOptions?.planCompletionDuplicate) {
        const duplicate = preparedOptions.planCompletionDuplicate
        return duplicateCompletionResult(duplicate.state, duplicate.mission, duplicate.receipt, duplicate.worker)
      }
      if (jobs && typeof jobs.assertSyncAllowed === 'function') {
        await jobs.assertSyncAllowed(tower, 'complete', { missionId, tool: 'tower_complete' })
      }
      await discoverForCompletion(tower, missionId, exec?.signal, runMissionDiscovery)
      return commitCompletion(tower, args, agentId, options, exec?.signal)
    },
  })
}
