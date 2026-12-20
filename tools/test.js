// tower_test: run declared worktree test discovery (#121, #260).
//
// Sync and async share one operation: the same mission/worktree/role checks,
// the same `runMissionDiscovery` pipeline with the `tower-tests` component
// switch, the same "zero tests is inconclusive, never a pass" rule and the
// same recorded receipt. `async:true` mints a durable job only after the
// pre-acceptance validation and component/config inspection succeed, then runs
// that operation on a fresh Tower with the runtime's cancellation signal. A
// tower_test job is cancelled with the submitting turn: an abort stops new
// commands and prevents a receipt write that has not begun; a receipt write
// already in flight that lands is returned as real evidence (and, being the
// final write, settles the actual pass/fail outcome), while an abort observed
// earlier settles cancelled with no passing result.
import { testOutputSchema, output } from '../domain/contracts/outputs.js'
import { NO_TESTS_RAN_REASON, withoutUndefined } from '../domain/evidence.js'
import { TowerToolError } from '../domain/errors.js'
import { TestInput } from '../domain/contracts/tool-inputs/index.js'
import { jobInputDigest, jobOutcomeForTestResult, jobOwnerFromActor } from '../domain/jobs.js'
import { isReviewerRole, isWorkerRole } from '../domain/vocabulary.js'
import { inspectMissionDiscovery } from '../host/mission-discovery.js'
import { cancelledError, isCancelled } from '../host/tool-deadline.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * Project one `runMissionDiscovery` answer into the existing synchronous
 * tower_test payload shape (#136/#149/#236/#279). Shared by the sync handler
 * and the background job runner so the result bytes cannot drift between them.
 * @param {any} discovery
 */
function discoveryResult(discovery) {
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
}

/**
 * @param {any} ctx
 * @param {{
 *   define: import('../types/index.js').DefineTool,
 *   openTower: any,
 *   actorFor: any,
 *   requireKnownActor: any,
 *   runMissionDiscovery: any,
 *   jobs?: any,
 * }} deps
 */
export function registerTestTool(ctx, deps) {
  const { define, actorFor, requireKnownActor, runMissionDiscovery } = deps

  /**
   * The one tower_test pipeline both paths use: the injected discovery
   * runner (component switch included) and the payload projection above.
   * @param {any} tower
   * @param {any} mission
   * @param {{ signal?: any, tool?: string }} options
   */
  async function runTestOperation(tower, mission, options) {
    const discovery = await runMissionDiscovery(tower, mission, options)
    return discoveryResult(discovery)
  }

  define(ctx, {
    name: 'tower_test',
    description:
      "Run the mission worktree's declared tower.testDiscovery (package.json) and record the receipt. Returns ok:false with diagnostics when discovery fails or runs zero tests; never changes mission status. Use tower_complete for admission checks. async:true returns a job handle cancelled with the turn.",
    parameters: TestInput,
    aliases: { missionId: ['id'] },
    requiresMissionId: true,
    output: output(testOutputSchema),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const jobs = deps.jobs
      const actor = await actorFor(tower, exec)
      requireKnownActor(actor, 'tower_test')
      const context = await tower.missionContext(args.missionId)
      if (!context.mission.worktree) throw new TowerToolError('invalid-transition', `mission ${args.missionId} has no worktree`)
      if (isReviewerRole(actor.role)) throw new TowerToolError('not-authorized', 'reviewers may not run test discovery')
      if (isWorkerRole(actor.role) && context.mission.owner && context.mission.owner !== actor.name) {
        throw new TowerToolError('not-authorized', `worker ${actor.name} does not own mission ${args.missionId}`)
      }
      // #260: `async` is optional boolean, default false. Bad auth above ran
      // first; a bad value is invalid-argument and mints no job row.
      if (args.async !== undefined && typeof args.async !== 'boolean') {
        throw new TowerToolError('invalid-argument', 'tower_test async must be a boolean (true or false)')
      }
      await tower.assertWorktree(context.mission.worktree)
      if (args.async === true) {
        if (!jobs || typeof jobs.accept !== 'function') {
          throw new TowerToolError('tool-internal', 'the durable job runtime is not mounted; tower_test async is unavailable in this build')
        }
        // Component and declared-config validation before any row. A disabled
        // tower-tests switch (or an unconfigured package) returns the same
        // synchronous refusal and creates no job.
        const inspected = await inspectMissionDiscovery(tower, context.mission)
        if (inspected.unavailable) return discoveryResult(inspected.unavailable)
        const startedAt = Date.now()
        if (isCancelled(exec?.signal)) {
          throw cancelledError({ tool: 'tower_test', phase: 'acceptance', startedAt, reason: exec?.signal?.reason })
        }
        const owner = jobOwnerFromActor(actor, exec)
        if (owner.agentId.length === 0 || owner.agentName.length === 0) {
          throw new TowerToolError('not-authorized', 'tower_test async requires a captured submitting owner (agent id and roster address)')
        }
        return jobs.accept({
          tower,
          kind: 'test',
          missionId: args.missionId,
          agentId: owner.agentId,
          agentName: owner.agentName,
          inputDigest: jobInputDigest({ missionId: args.missionId }),
          turnSignal: exec?.signal,
          run: async (fresh, { signal }) => {
            const freshContext = await fresh.missionContext(args.missionId)
            if (!freshContext.mission.worktree) throw new TowerToolError('invalid-transition', `mission ${args.missionId} has no worktree`)
            await fresh.assertWorktree(freshContext.mission.worktree)
            return runTestOperation(fresh, freshContext.mission, { signal, tool: 'tower_test' })
          },
          interpret: (result) => jobOutcomeForTestResult(args.missionId, result),
        })
      }
      // A synchronous call colliding with an active verify/test/complete job
      // for this mission is refused job-active, never queued. With no active
      // job the exact existing synchronous pipeline below runs.
      if (jobs && typeof jobs.assertSyncAllowed === 'function') {
        await jobs.assertSyncAllowed(tower, 'test', { missionId: args.missionId, tool: 'tower_test' })
      }
      return runTestOperation(tower, context.mission, { signal: exec?.signal, tool: 'tower_test' })
    },
  })
}
