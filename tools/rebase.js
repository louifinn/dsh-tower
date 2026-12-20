// A clean rebase may waive re-review by binding the old reviewed tip.
// tower_rebase — rebase a mission branch onto the base.
// 
// Input: RebaseInput (missionId/id) from domain contracts.
// Output: old/new tips, base tip, review-waiver decision.
// Authorization: tower only; ownership and cleanliness are checked.
// Side effects: git rebase, abort/cleanup, state/activity writes.
// Failure modes: conflict, stale-base, tip-moved, dirty worktree.
// Pure intent/waiver decisions live in domain/integration.
// See docs/reference/tools.generated.md for the public shape.
// tower_rebase: rebase a mission branch inside its worktree.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { RebaseInput } from '../domain/contracts/tool-inputs/index.js'
import { TowerToolError } from '../domain/errors.js'
import { observationSummary } from '../host/tool-observers.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * The optional modes (#311). At most one per call: `externalTip` inspects,
 * `adoptTip` re-records, `continue` finishes a recorded conflict and `abort`
 * abandons it — asking for two at once has no single meaning.
 * @type {readonly string[]}
 */
const REBASE_MODES = Object.freeze(['externalTip', 'adoptTip', 'continue', 'abort'])

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, observeActivity: any }} deps
 */
export function registerRebaseTool(ctx, deps) {
  // openTower is injected by the composition root (#69).
  const { define, actorFor, requireTowerActor, observeActivity } = deps
  define(ctx, {
    name: 'tower_rebase',
    description:
      'Rebase a mission branch onto the current base tip in its own worktree. Refuses while a worker runs or the worktree is dirty. A clean rebase waives re-review; a conflict aborts and blocks the mission; a branch already in the base returns alreadyMerged.',
    parameters: RebaseInput,
    aliases: {"missionId":["id"]},
    requiresMissionId: true,
    // #259/F297-1: externalTip is explicitly a read-only inspection; it never reconciles or rewrites the board.
    board: (args) => args.externalTip !== true,
    readOnly: (args) => args.externalTip === true,
    output: output(SCHEMAS.rebase),
    validateArgs(args) {
      const modes = REBASE_MODES.filter((flag) => args[flag] === true)
      if (modes.length > 1) {
        throw new TowerToolError(
          'invalid-argument',
          `tower_rebase modes are mutually exclusive; got ${modes.join(', ')}; pass at most one of ${REBASE_MODES.join(', ')}`,
        )
      }
    },
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'rebase missions')
      // #239: rebase decides about this one mission; only its live rows (if
      // any) contribute a parent to read. #245: both the read and the git wait
      // stop when the caller's signal aborts.
      const observed = await observeActivity(ctx, tower, {
        missions: [args.missionId],
        signal: exec?.signal,
      })
      const { activity } = observed
      const result = await tower.rebase({
        missionId: args.missionId,
        externalTip: args.externalTip === true,
        adoptTip: args.adoptTip === true,
        continue: args.continue === true,
        abort: args.abort === true,
        activity,
        signal: exec?.signal,
      })
      // #239: name the parents the catalog did not answer for; the waiver stays
      // exactly what the complete rows proved.
      const partial = observationSummary(observed)
      return partial ? { ...result, observation: partial } : result
    },
  })
}
