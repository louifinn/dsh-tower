// The merge command uses the exact reviewed commit, never a mutable branch name.
// tower_merge — integrate a reviewed mission branch.
// 
// Input: MergeInput (missionId/id, timeoutMs, record) from domain contracts.
// Output: merged commit, parents, review evidence, blockers.
// Authorization: tower only; the gate is re-evaluated.
// Side effects: git merge, state/activity writes, cleanup on failure.
// Failure modes: merge-conflict, merge-hook-failed, merge-shape.
// The pure intent/shape decisions live in domain/integration.
// See docs/reference/tools.generated.md for the public shape.
// tower_merge: merge a mission branch into the recorded base.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { MergeInput } from '../domain/contracts/tool-inputs/index.js'
import { withFull } from '../domain/contracts/tool-inputs/missions.js'
import { mergeMissionFacts } from '../domain/summary.js'
import { cancelledError } from '../host/tool-deadline.js'
import { observationSummary } from '../host/tool-observers.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, observeActivity: any }} deps
 */
export function registerMergeTool(ctx, deps) {
  // openTower is injected by the composition root (#69).
  const { define, actorFor, requireTowerActor, observeActivity } = deps
  define(ctx, {
    name: 'tower_merge',
    description:
      'Merge a mission branch into the base with --no-ff after the gate passes, or reconcile an already-landed merge. Pass record:{reason,commits} when the work shipped but no clean review covers the tip. Tower-only.',
    parameters: withFull(MergeInput),
    aliases: {"missionId":["id"],"timeoutMs":["timeout_ms"]},
    requiresMissionId: true,
    board: true,
    output: output(SCHEMAS.merge),
    async execute(args, exec) {
      // #285 N353.2: the cancellation error built below computes details.elapsedMs
      // from this start, so a git-phase cancellation records real elapsed time
      // instead of the ~0ms between observing the cancelled child and throwing.
      const startedAt = Date.now()
      const tower = await deps.openTower(args.repoRoot)
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'merge missions')
      // #239: the gate decides about this one mission; only its live rows (if
      // any) contribute a parent to read. #245: the catalog read and the merge
      // below both stop when the caller's signal aborts.
      const observed = await observeActivity(ctx, tower, {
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
    },
  })
}
