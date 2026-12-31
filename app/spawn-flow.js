// #264: in-queue spawn dispatch (fresh, takeover or worker context), extracted
// from tools/spawn.js to keep the thin-tool cap and 800-line app ceiling.
import { TowerToolError } from '../domain/errors.js'
import { SPAWN_ENVIRONMENT, SPAWN_OP } from '../domain/vocabulary.js'
import { spawnWithWorkerContext } from './spawn-context.js'
import { assertAttemptTokenAvailable, resolveWorkerContextTarget } from './spawn-environment.js'
import { precheckSpawnServices, precheckWorkerOwnership, resolveRosterName } from './spawn-prechecks.js'
import { activateAndRecordSpawn, buildAgentOptions, provisionRefusalSafe } from './spawn-support.js'
import { assertSchedulerPlanDispatch, preflightManualPlanAttempt, takeoverPlanOwnership } from './plan-ownership.js'
import { defaultPresetFor, shapeFor } from '../domain/shapes/index.js'
import { resolveRoleSpawn } from '../domain/roles.js'

/**
 * Merge two bounded catalog observations (same-mission live rows plus the
 * targeted stopped worker's parent): both halves are read-only, and a parent
 * covered by either read keeps its authoritative status and activity map.
 * @param {any} base
 * @param {any} extra
 */
function mergeObserved(base, extra) {
  const first = base ?? {}
  const second = extra ?? {}
  const unfinished = [...(first.unfinished ?? []), ...(second.unfinished ?? [])]
  const parents = (Number(first.parents) || 0) + (Number(second.parents) || 0)
  return {
    ...first,
    ...second,
    activity: { ...(first.activity ?? {}), ...(second.activity ?? {}) },
    parentStatus: { ...(first.parentStatus ?? {}), ...(second.parentStatus ?? {}) },
    parentAuthoritative: { ...(first.parentAuthoritative ?? {}), ...(second.parentAuthoritative ?? {}) },
    catalog: { ...(first.catalog ?? {}), ...(second.catalog ?? {}) },
    unfinished,
    parents,
    timedOut: (Number(first.timedOut) || 0) + (Number(second.timedOut) || 0),
    elapsedMs: (Number(first.elapsedMs) || 0) + (Number(second.elapsedMs) || 0),
  }
}

/**
 * @param {any} input
 */
export async function dispatchSpawnInQueue(input) {
  const {
    tower, ctx, config, context, missionId, role, shape, args, request, preset, routingPlan, readModelPolicy, actor, exec,
    observed, backoff, signal, reach, assertLive, markStarted, recordSpawnSuccess, recordSpawnThrottle,
    observeActivity, inspectLeases, leaseComponent, runMissionDiscovery, isSpawnAdmission,
  } = input
  assertLive('roster')
  const view = await tower.rosterView()
  const replacing = args.op === SPAWN_OP.takeover
  // #264: deterministic duplicate-token refusal before any pre-flight write;
  // the state lock inside beginAttempt is the final concurrent guard.
  await assertAttemptTokenAvailable(tower, request.requestId, {
    missionId,
    // #264 Phase 2: context:"tower" is a new cold start, never a reused environment.
    environment: request.mode === 'worker' ? request.environment : 'fresh',
    context: request.contextLabel,
    ...(request.summarySource ? { summarySource: request.summarySource, summaryChars: request.summaryChars } : {}),
  })
  // #447: an internal scheduler dispatch carries the Host runtime's private
  // action marker on exec; it must reuse the durable attempt its claim already
  // committed and must never be treated as a competing manual acquisition.
  const schedulerActionId = typeof exec?.schedulerActionId === 'string' && exec.schedulerActionId.length > 0 ? exec.schedulerActionId : ''
  const schedulerPlanDispatch = await assertSchedulerPlanDispatch(tower, {
    schedulerActionId,
    requestId: request.requestId,
    missionId,
    role,
  })
  if (replacing) {
    // #447: agent.takeover is the explicit ownership-transfer verb on plan
    // nodes. A live scheduler-owned attempt is transferred in place here (no
    // provisioning, reservation, Host activation, stop or new attempt id).
    // Unstarted/non-plan targets fall through to the existing paths.
    const planTakeover = await takeoverPlanOwnership(tower, {
      missionId,
      role,
      actor,
      ...(typeof args.callRef === 'string' ? { callRef: args.callRef } : {}),
      ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      config,
    })
    if (planTakeover.kind === 'transferred') {
      const { attempt, action } = planTakeover
      const snapshot = await tower.load({ persist: false })
      const missionNow = (Array.isArray(snapshot.missions) ? snapshot.missions : []).find((entry) => entry && entry.id === missionId) ?? context.mission
      const row = (Array.isArray(snapshot.roster) ? snapshot.roster : []).filter((entry) => entry && entry.missionId === missionId && entry.role === attempt.role).at(-1) ?? null
      const shapeNow = shapeFor(missionNow.kind)
      const shapePreset = defaultPresetFor(missionNow.kind, config, missionNow)
      const roleSpawn = resolveRoleSpawn(attempt.role, { config, shape: shapeNow, shapePreset })
      const refs = attempt.runtimeRefs ?? {}
      const report = {
        name: row?.name ?? (typeof refs.rosterName === 'string' && refs.rosterName !== 'unknown' ? refs.rosterName : 'unknown'),
        agentId: row?.agentId ?? (typeof refs.agentId === 'string' && refs.agentId !== 'unknown' ? refs.agentId : 'unknown'),
        role: attempt.role,
        missionId,
        preset: roleSpawn?.preset ?? 'tower-worker',
        provider: 'host',
        maxDepth: config.spawn?.maxDepth ?? 1,
        worktree: missionNow.worktree ?? null,
        nodeModulesLink: null,
        sandbox: null,
        review: null,
        provisioning: 'existing',
        created: false,
        briefingChars: 0,
        takeover: true, // output flag only: the legacy takeover:true input field is removed and rejected
        transferred: true,
        planOwnershipAction: 'transfer',
        planOwner: attempt.owner,
        previousOwner: action.previousOwner,
        planAttemptId: attempt.attemptId,
        planRevision: attempt.planRevision,
        inputDigest: attempt.inputDigest,
        ownershipAction: structuredClone(action),
        attemptId: typeof refs.operationalAttemptId === 'string' && refs.operationalAttemptId !== 'unknown' ? refs.operationalAttemptId : null,
        requestId: typeof refs.requestToken === 'string' && refs.requestToken !== 'unknown' ? refs.requestToken : null,
        rosterEntry: row,
        environment: null,
        context: null,
        previousOutcome: null,
      }
      return { report, activation: null, recordOutcome: null, resumed: true }
    }
  }
  if (request.mode === 'worker') {
    const targetRow = resolveWorkerContextTarget({ roster: view.roster, missionId, request })
    // #264: the spawn-wide observation covers only non-terminal mission rows.
    // The stopped target is terminal, so its parent catalog must be read too
    // before Tower can prove the stop state authoritatively.
    let observation = observed
    const parent = typeof targetRow.parentSessionId === 'string' ? targetRow.parentSessionId : ''
    if (parent.length > 0 && !(observation?.parentStatus && Object.prototype.hasOwnProperty.call(observation.parentStatus, parent))) {
      const extra = await observeActivity(ctx, tower, { parents: [parent], signal })
      observation = mergeObserved(observation, extra)
    }
    assertLive('ownership')
    await precheckWorkerOwnership({
      role, tower, ctx, view, missionId, takeover: false,
      maxLiveWorkers: config.spawn.maxLiveWorkers, budget: backoff.budget, observeActivity, observed: observation, signal,
    })
    assertLive('services')
    const { subagents, provider } = await precheckSpawnServices({
      tower, ctx, config, preset, actor, exec, inspectLeases, leaseComponent,
    })
    return spawnWithWorkerContext({
      tower, ctx, config, context, mission: context.mission, role, shape, args, request, view, actor,
      observed: observation, exec, signal, subagents, provider, preset, routingPlan, readModelPolicy, reach, assertLive, markStarted,
      recordSpawnSuccess, recordSpawnThrottle, runMissionDiscovery, isSpawnAdmission,
    })
  }
  const name = resolveRosterName({ role, missionId, requested: args.name, roster: view.roster })
  assertLive('ownership')
  const takeover = await precheckWorkerOwnership({
    role, tower, ctx, view, missionId, takeover: replacing,
    maxLiveWorkers: config.spawn.maxLiveWorkers, budget: backoff.budget, observeActivity, observed, signal,
  })
  assertLive('services')
  const { subagents, provider } = await precheckSpawnServices({
    tower, ctx, config, preset, actor, exec, inspectLeases,
    // #131: the app layer only needs the row fact; the root owns the registry.
    leaseComponent,
  })
  // #446: ineligible, unauthorized, legacy-unowned or over-budget manual
  // plan execution is refused before provisioning, reservation or Host launch.
  // #447: the scheduler's own claimed launch already owns its durable attempt.
  if (!schedulerPlanDispatch) {
    await preflightManualPlanAttempt(tower, {
      missionId,
      role,
      actor,
      config,
      ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
    })
  }
  // #237 R2 P1: provisioning and discovery are wrapped so a refusal that
  // lands after the checkout exists releases it.
  // #264 Phase 2: context:"tower" rides this fresh cold-start path only to carry
  // a bounded Tower-authored summary into the briefing; it never touches the
  // worker-context reuse/sendMessage path above.
  const towerSummary = request.mode === 'tower' ? args.instructions : null
  const { placement, agentOptions } = await provisionRefusalSafe(tower, {
    name, missionId, context, role, args, model: null, shape, signal, assertLive, reach,
    buildAgentOptions, isSpawnAdmission, runMissionDiscovery, towerSummary, routingPlan,
  })
  return activateAndRecordSpawn({
    tower, subagents, provider, preset, name, exec, briefing: placement.briefing,
    cwd: placement.cwd, branch: placement.branch, review: placement.review,
    mission: placement.mission, role, config, agentOptions, routingPlan, readModelPolicy, takeover,
    worktree: placement.worktree, sandbox: placement.sandbox,
    provisioning: placement.provisioning, created: placement.created,
    placement, signal, reach, assertLive, markStarted, recordSpawnSuccess, recordSpawnThrottle,
    actor, ownershipReason: typeof args.reason === 'string' ? args.reason : null,
    ownershipRef: typeof args.callRef === 'string' ? args.callRef : null,
    schedulerPlanDispatch,
    // #264: fresh is still the default branch and the historical spawn; it
    // just carries optional provenance + idempotency on the ledger. A tower
    // summary start adds its source/length (never the summary text).
    attemptFields: {
      requestId: request.requestId,
      context: request.contextLabel,
      environment: SPAWN_ENVIRONMENT.fresh,
      ...(request.mode === 'tower' ? { summarySource: request.summarySource, summaryChars: request.summaryChars } : {}),
    },
  })
}
