// tower_spawn: provision and start a worker/reviewer.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { SpawnInput } from '../domain/contracts/tool-inputs/index.js'
import { withFull } from '../domain/contracts/tool-inputs/missions.js'
import { spawnSummary } from '../domain/summary.js'
import { defaultPresetFor, shapeFor } from '../domain/shapes/index.js'
import { DEFAULT_ROLE, ROLES as ROLE_ENUM, SPAWN_OP, SPAWN_OUTCOME, isCompletedStopReason, isSpawnAdmission } from '../domain/vocabulary.js'
import { resolveRoleSpawn, roleSpawnDiscovery } from '../domain/roles.js'
import {
  assertSpawnableMission,
  describeObserveDeadline,
  precheckSpawnServices,
  precheckWorkerOwnership,
  resolveRosterName,
} from '../app/spawn-prechecks.js'
import {
  SPAWN_PHASE_PENDING,
  activateAndRecordSpawn,
  buildAgentOptions,
  createSpawnPreflightRecorder,
  provisionRefusalSafe,
  waitForSpawnResult,
  withSpawnDeadline,
} from '../app/spawn-support.js'

/** @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, [key: string]: any }} deps */
export function registerSpawnTool(ctx, deps) {
  const { define, actorFor, requireTowerActor, enqueueSpawn, observeActivity, spawnBackoffState, recordSpawnThrottle, recordSpawnSuccess, runMissionDiscovery, textOf } = deps
  define(ctx, {
    name: 'tower_spawn',
    description:
      'Spawn a worker, survey, or reviewer (op: spawn, default) or replace a stale live entry (op: takeover). Returns when the agent is recorded; wait=true waits, and its timeout reports timedOut:true without changing the roster row.', parameters: withFull(SpawnInput),
    aliases: { missionId: ['id'] },
    requiresMissionId: true,
    board: true,
    output: output(SCHEMAS.spawn),
    validateArgs(args) {
      const legacy = /** @type {any} */ (args)
      if (legacy.takeover !== undefined) {
        throw new TowerToolError('invalid-argument', 'tower_spawn no longer takes takeover; pass op: "takeover" to replace a live worker entry that is no longer running')
      }
      if (legacy.waitMs !== undefined) {
        throw new TowerToolError('invalid-argument', 'tower_spawn no longer takes waitMs; wait time is bounded by the spawn.maxWaitMs config (default 90000)')
      }
    },
    async execute(args, exec) {
      /** @type {any} */
      let tower = null
      const missionId = /** @type {string} */ (args.missionId)
      // #237: one activity line per phase, never per poll — see the recorder.
      const preflight = createSpawnPreflightRecorder({ missionId })
      // #237: every phase of the pre-flight runs under ONE deadline, and the
      // deadline is retuned to `spawn.preflightTimeoutMs` the moment the
      // repository config resolves. The abort signal is forwarded to the reads
      // that accept one, but the deadline does not depend on cooperation: a read
      // that ignores its signal still cannot hold the caller.
      return withSpawnDeadline({
        signal: exec.signal,
        phase: SPAWN_PHASE_PENDING,
        onPhase: preflight.onPhase,
        // A caller stuck in the queue is reported as `queue`, with the wait and
        // the depth it saw — not as the phase the previous spawn reached.
        details: preflight.details,
        run: async ({ signal, reach, assertLive, retune, markStarted }) => {
          reach('open')
          tower = await deps.openTower(args.repoRoot)
          preflight.attach(tower)
          reach('resolve')
          const actor = await actorFor(tower, exec)
          requireTowerActor(actor, 'spawn tower agents')
          // #215: refuse a checkout that is not state.base before provisioning.
          await tower.assertBaseCheckout('tower_spawn')
          const role = args.role ?? DEFAULT_ROLE
          // Repository config (if any) already overrides the profile config here.
          const config = tower.config
          // #237: the bound the caller configured applies from here on, including
          // the provisioning and activation phases below — not just the reads.
          retune(config.spawn?.preflightTimeoutMs)
          const context = await tower.missionContext(missionId)
          assertSpawnableMission({ role, context, config })
          const shape = shapeFor(context.mission.kind)
          // #148/#149: the shape resolves its preset from config; role resolution (row,
          // model route, placement, briefing) is one contract orthogonal to the facts.
          const shapePreset = defaultPresetFor(context.mission.kind, config, context.mission)
          const roleSpawn = resolveRoleSpawn(role, { config, shape, shapePreset })
          if (!roleSpawn) throw new TowerToolError('invalid-argument', `role must be one of ${ROLE_ENUM.join('|')}`)
          const { preset, model } = roleSpawn
          // #237: the pre-flight awaits the same queue every other spawn awaits, so
          // the queue is part of the bound: a call that cannot get the slot within
          // the deadline fails as `spawn-unavailable` `phase: 'queue'` instead of
          // running its pre-flight late against a state it no longer describes.
          reach('queue')
          const spawned = await enqueueSpawn(tower.root, async () => {
            // #305: the queue's cancellation listener stays armed after the turn
            // starts, so a spawn cancelled in that window can already be reported
            // `cancelled` while this closure runs. These #237 gates are the seam:
            // every phase that reads or writes checks once more, so the abandoned
            // pre-flight stops before its next write instead of running on.
            assertLive('observe')
            // #239: the pre-flight decides about this one mission, so only its
            // live rows can contribute a parent to read. A fresh spawn (no row
            // yet) reads nothing; a takeover reads the one parent it must.
            const observed = await observeActivity(ctx, tower, { missions: [missionId], signal })
            assertLive('observe')
            await tower.reconcileObservedInactive(observed.activity)
            const backoff = spawnBackoffState(tower.root, config.spawn.maxLiveWorkers)
            if (backoff.blockedUntil > Date.now()) {
              const seconds = Math.ceil((backoff.blockedUntil - Date.now()) / 1000)
              throw new TowerToolError('provider-cooldown', `provider cooldown active; retry in ${seconds}s (${backoff.failures} recent failures)`)
            }
            assertLive('roster')
            const view = await tower.rosterView()
            const name = resolveRosterName({ role, missionId, requested: args.name, roster: view.roster })
            const replacing = args.op === SPAWN_OP.takeover
            assertLive('ownership')
            const takeover = await precheckWorkerOwnership({
              role, tower, ctx, view, missionId, takeover: replacing,
              maxLiveWorkers: config.spawn.maxLiveWorkers, budget: backoff.budget, observeActivity, observed, signal,
            })
            assertLive('services')
            const { subagents, provider } = await precheckSpawnServices({
              tower, ctx, config, preset, actor, exec, inspectLeases: deps.inspectLeases,
              // #131: the app layer only needs the row fact; the root owns the registry.
              leaseComponent: deps.leaseComponent,
            })
            // #237 R2 P1: provisioning and discovery are wrapped so a refusal
            // that lands after the checkout exists releases it.
            const { placement, agentOptions } = await provisionRefusalSafe(tower, {
              name, missionId, context, role, args, model, shape, signal, assertLive, reach,
              buildAgentOptions, isSpawnAdmission, runMissionDiscovery,
            })
            return activateAndRecordSpawn({
              tower, subagents, provider, preset, name, exec, briefing: placement.briefing,
              cwd: placement.cwd, branch: placement.branch, review: placement.review,
              mission: placement.mission, role, config, agentOptions, takeover,
              worktree: placement.worktree, sandbox: placement.sandbox,
              provisioning: placement.provisioning, created: placement.created,
              placement, signal, reach, assertLive, markStarted, recordSpawnSuccess, recordSpawnThrottle,
            })
          }, {
            timeoutMs: config.spawn?.preflightTimeoutMs,
            // #245: a cancellation must leave the queue as promptly as the
            // deadline does, so the same bound accepts the caller's signal.
            signal: exec.signal,
            onQueue: preflight.onQueue,
            onWait: preflight.onWait,
          })
          const { report, activation, recordOutcome } = spawned
          const full = args.full === true
          // #290: the default reply is the placement summary plus the roster
          // row; the report-only fields (agent options, maxDepth) are opt-in.
          const receipt = { ...report, activation: { childId: activation?.childId ?? report.agentId } }
          if (args.wait !== true) {
            activation.result
              .then((result) => {
                const state = isCompletedStopReason(result?.stopReason) ? SPAWN_OUTCOME.inactive : SPAWN_OUTCOME.failed
                return recordOutcome(state, result?.diagnostic ?? result?.stopReason ?? null)
              })
              .catch((error) => recordOutcome(SPAWN_OUTCOME.failed, String(error?.message ?? error)))
            return full ? receipt : spawnSummary(report, activation)
          }
          const waited = await waitForSpawnResult({
            activation,
            report,
            recordOutcome,
            maxWaitMs: config.spawn.maxWaitMs ?? 90000,
            requestedWaitMs: undefined,
            textOf,
            // #241: an expired wait is reported, never stored as a roster state.
            // The child may still be running, so the row keeps the state the
            // spawn wrote; the timeout goes to the activity log where the caller
            // and `tower_inspect` can see it.
            onTimeout: async (waitMs) => {
              try {
                await tower.appendActivity({
                  at: Date.now(),
                  type: 'spawn',
                  missionId: report.missionId,
                  text: `${report.name} spawn wait timed out after ${waitMs}ms; the child may still be running and the roster row is unchanged`,
                })
              } catch {
                // The report already carries `timedOut`; failing to append the
                // activity line must not turn a successful spawn into an error.
              }
            },
          })
          return full ? { ...receipt, ...waited } : spawnSummary(waited, activation)
        },
      }).catch((error) => {
        throw describeObserveDeadline(error)
      })
    },
  })
}
