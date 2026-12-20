// tower_teardown — remove eligible mission worktrees.
// 
// Input: TeardownInput (dryRun, force, exclude, orphans) from contracts.
// Output: removed/kept decisions for every mission.
// Authorization: tower only; live agents always keep their worktree.
// Side effects: removes worktrees/branches, persists activity.
// Failure modes: dirty without force, branch delete failure.
// Pure eligibility decisions live in domain/integration.
// #242: the activity map is not liveness evidence on its own — an unreadable or
// missing catalog keeps a roster row in a live state, so hand teardown every
// observation map and let domain/integration/liveness.js decide.
// See docs/reference/tools.generated.md for the public shape.
// tower_teardown: remove eligible mission worktrees.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TeardownInput } from '../domain/contracts/tool-inputs/index.js'
import { withFull } from '../domain/contracts/tool-inputs/missions.js'
import { teardownSummary } from '../domain/summary.js'
import { observationSummary } from '../host/tool-observers.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, observeActivity: any }} deps
 */
export function registerTeardownTool(ctx, deps) {
  const { define, actorFor, requireTowerActor, observeActivity } = deps
  define(ctx, {
    name: 'tower_teardown',
    description:
      'Remove eligible merged/abandoned mission worktrees. A running agent is always kept; dirty worktrees need force; exclude skips named missions; dry_run previews; opt-in orphan sweep of clean unrecorded checkouts in the root. Due terminal missions are archived under dsh-tower/archive, never deleted.',
    parameters: withFull(TeardownInput),
    aliases: {"dry_run":["dryRun"]},
    // #259/F297-1: dry_run previews decisions only; it never reconciles or rewrites the board.
    board: (args) => args.dry_run !== true,
    readOnly: (args) => args.dry_run === true,
    output: output(SCHEMAS.teardown),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'tear down worktrees')
      // #239: teardown only acts on (or reasons about) missions that still own
      // an artifact — a recorded worktree the removal has not stamped, or a
      // sandbox. Liveness evidence for any other mission can never change a
      // decision (`teardownPrecheck` skips it before asking), so its parent
      // catalog is not read. This is exactly the predicate app/teardown.js uses.
      const state = await tower.load()
      const inPlay = state.missions
        .filter((mission) => (mission?.worktree && !mission.worktreeRemovedAt) || mission?.sandbox)
        .map((mission) => mission.id)
      const observed = await observeActivity(ctx, tower, {
        missions: inPlay,
        signal: exec?.signal,
      })
      const { activity, parentStatus, parentAuthoritative } = observed
      const partial = observationSummary(observed)
      const result = await tower.teardown({
        force: args.force === true,
        exclude: args.exclude,
        orphans: args.orphans === true,
        dryRun: args.dry_run === true,
        activity,
        parentStatus,
        parentAuthoritative,
        signal: exec?.signal,
      })
      // #290: counts plus one decision line per mission; `full:true` returns
      // the decision objects verbatim, including their checkout paths.
      // #239: attach after the summary so teardownSummary keeps its shape.
      const value = args.full === true ? result : teardownSummary(result)
      return partial ? { ...value, observation: partial } : value
    },
  })
}
