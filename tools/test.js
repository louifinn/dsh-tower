// tower_test: run declared worktree test discovery.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { NO_TESTS_RAN_REASON, withoutUndefined } from '../domain/evidence.js'
import { TowerToolError } from '../domain/errors.js'
import { TestInput } from '../domain/contracts/tool-inputs/index.js'
import { isReviewerRole, isWorkerRole } from '../domain/vocabulary.js'

/**
 * @param {any} ctx
 * @param {{
 *   define: import('../types/index.js').DefineTool,
 *   openTower: any,
 *   actorFor: any,
 *   requireKnownActor: any,
 *   runMissionDiscovery: any,
 * }} deps
 */
export function registerTestTool(ctx, deps) {
  const { define, actorFor, requireKnownActor, runMissionDiscovery } = deps
  define(ctx, {
    name: 'tower_test',
    description:
      'Run the mission worktree\'s declared tower.testDiscovery (package.json) and record the receipt. Returns ok:false with diagnostics when discovery fails; does not change mission status. Use tower_complete for automatic admission checks.',
    parameters: TestInput,
    aliases: { missionId: ['id'] },
    requiresMissionId: true,
    output: output(SCHEMAS.test),
    async execute(args, exec) {
      const tower = await deps.openTower(args.repoRoot)
      const actor = await actorFor(tower, exec)
      requireKnownActor(actor, 'tower_test')
      const context = await tower.missionContext(args.missionId)
      if (!context.mission.worktree) throw new TowerToolError('invalid-transition', `mission ${args.missionId} has no worktree`)
      if (isReviewerRole(actor.role)) throw new TowerToolError('not-authorized', 'reviewers may not run test discovery')
      if (isWorkerRole(actor.role) && context.mission.owner && context.mission.owner !== actor.name) {
        throw new TowerToolError('not-authorized', `worker ${actor.name} does not own mission ${args.missionId}`)
      }
      await tower.assertWorktree(context.mission.worktree)
      const discovery = await runMissionDiscovery(tower, context.mission, { signal: exec?.signal, tool: 'tower_test' })
      if (!discovery.configured) {
        // #136: the `tower-tests` row is the switch. When the row is off, say so
        // and say how to turn it back on; never report the repository as
        // "not configured" for a component cause.
        const error = discovery.disabledBy
          ? `test discovery is unavailable: ${discovery.reason ?? `disabled by component ${discovery.disabledBy}`}; enable the ${discovery.disabledBy} component in the plugin page and restart DSH`
          : discovery.error ?? 'tower.testDiscovery is not configured in the worktree package.json'
        return { ok: false, configured: false, error, tests: [], commands: [] }
      }
      const receipt = discovery.receipt
      // #149 W4: the receipt is returned as recorded; there is no derived
      // `checks` copy. Completion/batch read it through domain/evidence.js.
      //
      // #236: the tool layer owns losslessness. The DSH Host snapshots every
      // successful tool value before validating its declared schema, and a key
      // holding `undefined` is not a JSON value, so the whole call fails with
      // `tool "tower_test" returned invalid output: value is not lossless JSON`
      // even after `recordTestRun` recorded the receipt. (Schema validation does
      // not catch it: it skips a declared property whose value is `undefined`.)
      // Build the payload as JSON data — an absent optional field is omitted —
      // and project the recorded receipt through the same normaliser so no
      // nested field can cross the boundary either. The receipt on disk keeps
      // its recorded shape: a passing receipt's `error: null` is evidence, and
      // `withoutUndefined` preserves recorded nulls.
      const recorded = withoutUndefined(receipt, 'receipt')
      /** @type {Record<string, any>} */
      const result = {
        ok: recorded.ok === true,
        configured: true,
        treeTip: recorded.treeTip ?? null,
        tests: recorded.tests ?? [],
        commands: recorded.commands ?? [],
        receipt: recorded,
      }
      // A failed receipt carries its reason; a passing one has nothing to report,
      // so the optional top-level key is absent — never `undefined`, never `null`.
      if (recorded.error !== undefined && recorded.error !== null) result.error = recorded.error
      // #279: a run that executed no test is inconclusive, not a pass. The
      // verdict travels with the payload so a caller cannot read `ok: true`
      // out of an empty run.
      if (recorded.inconclusive === true) {
        result.inconclusive = true
        result.reason = recorded.reason ?? result.error ?? NO_TESTS_RAN_REASON
      }
      return result
    },
  })
}
