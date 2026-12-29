// Mission ids are assigned monotonically by the domain planner.
// tower_plan — create missions and assign M1.. ids.
// 
// Input: PlanInput from domain contracts (missions, scope, deps).
// Output: created mission summaries and board state.
// Authorization: tower only; presets are validated first.
// Side effects: persists state and optional board file.
// It never creates worktrees; spawn/provision do that later.
// Failure modes: invalid scope, cyclic deps, preset missing.
// Pure normalization and DAG policy live in domain/missions.
// See docs/reference/tools.generated.md for the public shape.
// tower_plan: create missions.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { PlanInput } from '../domain/contracts/tool-inputs/index.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, assertPresetsAvailable: any }} deps
 */
export function registerPlanTool(ctx, deps) {
  // #70: preset validation is injected by the composition root, so this tool
  // never imports host/ or adapters/ directly.
  // openTower is injected by the composition root (#69).
  const { define, actorFor, requireTowerActor, assertPresetsAvailable } = deps
  define(ctx, {
    name: 'tower_plan',
    description:
      'Plan missions M1..: title (printable Unicode, max 120 chars), scope globs, tasks, deps, kind build|survey|artifact. Artifact missions declare artifacts deliverables and land on a human acceptance. Serializes overlapping build scopes, rejects cycles, warns on stale survey deps.',
    parameters: PlanInput,
    // #259/F297-1: dry_run previews only; it is not a mutation and must not reconcile or refresh the board.
    board: (args) => args.dry_run !== true,
    readOnly: (args) => args.dry_run === true,
    output: output(SCHEMAS.plan),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'plan missions')
      await assertPresetsAvailable(ctx, tower.config)
      // #217: a dry run validates the plan (scope, keys, deps, overlaps) but
      // creates nothing; forward the flag instead of dropping it.
      return tower.plan({
        missions: args.missions,
        ...(args.dry_run === true ? { dry_run: true } : {}),
      }, actor)
    },
  })
}
