// tower_script facade dispatcher (ADR 0026, #358).
//
// Owns the one enforcement path: strict camelCase schema -> role ACL ->
// cwd identity -> actor resolution -> workspace lock -> internal handler ->
// action/refusal result. Default-async methods accept the existing durable job
// layer exactly once; post-accept failures stay on the job/event ledger.
// Internal domain/app services remain directly callable by the scheduler and
// never loop back through this dispatcher.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { FACADE_ACL, FACADE_METHOD_NAMES, FACADE_NAMESPACES, checkFacadeAccess, methodsForRole, FACADE_DEFAULT_ASYNC_METHODS } from '../domain/facade/acl.js'
import { validateFacadeInput, toLegacyArgs } from '../domain/facade/input.js'
import { actionOutcome, refusalOutcome } from '../domain/facade/results.js'
import { validateTowerScriptInput, facadeRuntimeLimits } from '../domain/facade/limits.js'
import { isTowerRole, isReviewerRole, isWorkerRole } from '../domain/vocabulary.js'
import { rosterProjection } from '../domain/collab/spawn.js'
import { createTowerPtcProvider, TOWER_SCRIPT_EXECUTION_INSTRUCTIONS } from '../adapters/ptc-vm.js'
import { recordCheckRun } from '../app/recording.js'
import { listJobs, getJob } from '../app/auto-events.js'
import { componentEnabled } from './capability-registry.js'
import { runRuleSet } from './facade-rule.js'
import { runPlanReviseHumanGate } from './plan-review-human.js'
import { readPlanDag, readSchedulerStatus, hotEditPlan, pauseScheduler, resumeScheduler, requestPlanReview } from '../app/plan-control.js'
import { hydrateClosedPlanForRead } from '../app/plan-cycle.js'
import { assertFacadePlanLifecyclePatch } from '../app/plan-ownership.js'
import { confirmPlanAttemptStopViaHost } from './plan-confirm-stop.js'
import { applyManualOwnershipChoice } from '../app/plan-choices.js'
import { cancelUnlaunchedPlanAttempt } from '../app/plan-unlaunched.js'
import { resolvePlanLegacyNode } from '../app/plan-legacy.js'
import { openPullRequest } from '../app/forge-open.js'
import { prStatus, refreshPullRequest } from '../app/forge-sync.js'
import { landPullRequest } from '../app/forge-merge.js'
import { planAutoReviewEnabled, planReviewGate } from '../domain/plan/review.js'
import { runtimeState, openTower, watchRepo } from './tool-runtime.js'
import { withForegroundWork } from './foreground-work.js'
import { requireMissionParticipant, resolveActor } from './authorization.js'
import { resolveToolRepoRoot, RESOLVED_REPO_ROOT } from './tool-repo.js'
import { inboxNoteFor } from './tool-inbox.js'
import { agentCwd } from './mode-state.js'
import { createCallFrame, withToolFrame, withHandlerFrame } from './tool-observers.js'
import { classifyAndRecordCancellation, guardEntryCancellation } from './tool-cancel-record.js'
import { flushPendingAutomaticWakes } from './auto-event-wake.js'
import { isCancelled } from './tool-deadline.js'

/** Old direct handler names that are resolved from the caller cwd. */
const PRESET_ROLES = Object.freeze({
  'tower-worker': 'worker',
  'tower-reviewer': 'reviewer',
  'tower-survey': 'survey',
  'tower-survey-sandbox': 'survey-sandbox',
})

/** Error codes that are protocol/read failures and therefore throw whole-script. */
// Pre-accept parameter/schema/unknown/ACL failures are thrown by
// dispatchFacadeCall before a handler. Inside an accepted handler, an
// invalid-argument (for example an undeclared check or invalid state
// transition) is an operational refusal value: ok:false, never a job row.
// Authorization, cancellation, repository/state read and internal failures
// still throw whole-script.
const PROTOCOL_REFUSAL_CODES = new Set([
  'not-authorized', 'unknown-method', 'tool-internal', 'cancelled',
  'repo-invalid', 'not-initialized', 'config-invalid', 'config-unknown-key', 'config-write',
  'state-corrupt', 'state-read', 'state-write', 'state-io-failed', 'state-version-unsupported', 'state-migration-failed',
  'host-unsupported', 'workspace-busy',
])

function runtimeIdentityPorts() {
  return typeof runtimeState.deps?.vcs?.resolveRepo === 'function' ? { resolveRepo: runtimeState.deps.vcs.resolveRepo } : undefined
}

/** Resolve the cwd repository for an entry-cancellation cancellation row. */
function resolveEntryRepoRoot(tool, args, exec) {
  return resolveToolRepoRoot(tool, args, exec, runtimeIdentityPorts())
}

/**
 * A handler must see cancellation from either its Host turn or tower_script's
 * VM controller (wall-clock timeout, call/output limits or fatal refusal).
 * AbortSignal.any keeps both edges live without changing the turn identity
 * carried separately in `exec.turnSignal` for stable human-answer ids.
 * @param {any} turnSignal
 * @param {any} vmSignal
 * @returns {any}
 */
function handlerCancellationSignal(turnSignal, vmSignal) {
  const signals = []
  if (turnSignal !== null && turnSignal !== undefined) signals.push(turnSignal)
  if (vmSignal !== null && vmSignal !== undefined && vmSignal !== turnSignal) signals.push(vmSignal)
  if (signals.length === 0) return undefined
  if (signals.length === 1) return signals[0]
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(signals)
  const controller = new AbortController()
  const forward = (source) => {
    if (!controller.signal.aborted) controller.abort(source?.reason)
  }
  for (const source of signals) {
    if (source.aborted === true) { forward(source); break }
    if (typeof source.addEventListener === 'function') source.addEventListener('abort', () => forward(source), { once: true })
  }
  return controller.signal
}

/** @param {any} exec */
function presetIdOf(exec) {
  const header = exec?.agent?.session?.header
  return typeof header?.agentPreset === 'string' ? header.agentPreset : null
}

/**
 * Map one resolved Tower actor onto the five facade ACL roles. Survey and
 * survey-sandbox are independent roles with identical initial permissions.
 * @param {any} actor
 * @param {any} exec
 * @returns {string | null}
 */
export function facadeRoleForActor(actor, exec) {
  if (!actor) return null
  if (isTowerRole(actor.role) || actor.access === 'tower') return 'tower'
  if (isReviewerRole(actor.role)) return 'reviewer'
  if (isWorkerRole(actor.role)) {
    const preset = presetIdOf(exec)
    if (preset === 'tower-survey-sandbox') return 'survey-sandbox'
    if (preset === 'tower-survey' || actor.access === 'survey') return 'survey'
    return 'worker'
  }
  const preset = presetIdOf(exec)
  return preset && Object.hasOwn(PRESET_ROLES, preset) ? PRESET_ROLES[/** @type {keyof typeof PRESET_ROLES} */ (preset)] : null
}

/**
 * Resolve the role used to generate this script's tower.* bindings. A missing
 * state or non-Git cwd keeps a main session eligible only for the repo.init
 * bootstrap; every other method still re-checks the actual actor in dispatch.
 * @param {any} ctx
 * @param {any} exec
 * @returns {Promise<string | null>}
 */
export async function resolveScriptRole(ctx, exec) {
  let actor = null
  try {
    const cwd = agentCwd(exec?.agent)
    if (typeof cwd === 'string' && cwd.length > 0) {
      const tower = await openTower(cwd)
      actor = await resolveActor(tower, exec)
    }
  } catch (error) {
    if (error?.code && error.code !== 'not-initialized' && error.code !== 'repo-invalid') {
      // Role discovery is best-effort here; the per-call dispatcher re-checks
      // the actor and never turns a failed read into authority.
    }
  }
  const role = facadeRoleForActor(actor, exec)
  if (role) return role
  const preset = presetIdOf(exec)
  if (preset && Object.hasOwn(PRESET_ROLES, preset)) return PRESET_ROLES[/** @type {keyof typeof PRESET_ROLES} */ (preset)]
  if (actor?.ownerMissing || actor === null) return 'tower'
  return null
}

/**
 * Run one pre-accept / protocol boundary for a single tower.* call. Thrown
 * errors are fatal to the whole script; business refusals are returned as
 * `{ok:false,...}` values by executeFacadeCall.
 * @param {any} ctx
 * @param {{ exec: any, method: string, args: unknown[], signal?: AbortSignal }} input
 */
export async function dispatchFacadeCall(ctx, { exec, method, args, signal }) {
  const row = FACADE_ACL[/** @type {keyof typeof FACADE_ACL} */ (method)]
  if (!row) {
    const access = checkFacadeAccess(method, null, componentEnabled)
    throw new TowerToolError('unknown-method', /** @type {any} */ (access).message)
  }
  if (!Array.isArray(args) || args.length > 1) {
    throw new TowerToolError('invalid-argument', `${method} takes exactly one plain object argument; received ${Array.isArray(args) ? args.length : typeof args} positional arguments`)
  }
  const input = validateFacadeInput(method, args.length === 0 ? undefined : args[0])
  return executeFacadeCall(ctx, { row, method, input, exec, signal })
}

/**
 * @param {any} ctx
 * @param {{ row: any, method: string, input: Record<string, any>, exec: any, signal?: AbortSignal }} options
 */
async function executeFacadeCall(ctx, { row, method, input, exec, signal }) {
  const oldName = row.resolveAs
  const legacy = toLegacyArgs(method, input)
  if (FACADE_DEFAULT_ASYNC_METHODS.includes(method)) {
    // Only the four adjudicated methods default async. async:false is the
    // synchronous fast path; any other method never accepts the key (schema).
    legacy.async = input.async === false ? false : true
  }
  const callFrame = createCallFrame(method)
  const callExec = {
    ...exec,
    signal: handlerCancellationSignal(exec?.signal, signal),
    // Stable turn identity for human-answer deduping: the VM controller signal
    // is cancellation plumbing and must not make a retried interaction look new.
    turnSignal: exec?.signal ?? null,
    arguments: legacy,
  }
  let validatedRepoRoot = null
  try {
    return await withToolFrame(callFrame, async () => {
      // #245 entry guard for facade methods: a turn already gone (or a VM
      // controller already aborted) is refused before repository work or any
      // handler side effect, and records one phase:'entry' cancellation row.
      await guardEntryCancellation({ tool: method, args: legacy, exec: callExec, resolveRoot: resolveEntryRepoRoot, open: openTower })
      const repoRoot = await resolveToolRepoRoot(oldName, legacy, exec, runtimeIdentityPorts())
      validatedRepoRoot = typeof repoRoot === 'string' ? repoRoot : null
      if (validatedRepoRoot !== null) /** @type {any} */ (legacy)[RESOLVED_REPO_ROOT] = validatedRepoRoot
      const tower = validatedRepoRoot !== null ? await openTower(validatedRepoRoot) : null
      let actor = null
      if (tower) {
        try {
          actor = await resolveActor(tower, exec)
        } catch (error) {
          if (error?.code !== 'not-initialized') throw error
          actor = { name: 'unknown', role: 'unknown', access: 'unknown', agentId: exec?.agent?.id !== undefined ? String(exec.agent.id) : null, missionId: null, owner: null, ownerMissing: true }
        }
      }
      let actualRole = facadeRoleForActor(actor, exec)
      if (!actualRole && actor?.ownerMissing === true && method === 'repo.init') actualRole = 'tower'
      const access = checkFacadeAccess(method, actualRole, componentEnabled)
      if (!access.ok) throw new TowerToolError(access.code, access.message)
      if (method === 'agent.send' && input.preempt === true && !isTowerRole(actor?.role)) {
        throw new TowerToolError('not-authorized', 'agent.send preempt:true is tower-only; it preempts the recipient in-flight turn so the message takes effect and never stops the agent')
      }
      if (runtimeState.workspaceHook && validatedRepoRoot !== null) {
        await runtimeState.workspaceHook.ensure(validatedRepoRoot, callExec, oldName)
      }
      return await withHandlerFrame(callFrame, callExec, async () => {
        const jobs = /** @type {any} */ (runtimeState).jobsRuntime
        const rawDefinition = runtimeState.facadeHandlers.get(oldName)
        // Effective read-only semantics match define(): the ACL read class OR
        // the internal definition's per-call predicate (mission.plan dryRun,
        // repo.teardown dryRun, mission.rebase externalTip, lock status, ...).
        const declaredReadOnly = typeof rawDefinition?.readOnly === 'function'
          ? rawDefinition.readOnly(legacy) === true
          : rawDefinition?.readOnly === true
        const readsOnly = row.access === 'read' || declaredReadOnly
        const skipReconcile = rawDefinition?.skipReconcile === true
        // #418/#470: every genuinely mutating facade call (including an async
        // job's acceptance) holds the repo's shared foreground section and
        // cleanup foreground section until its handler, wake flush and
        // board/arm work settle. The scheduler drain, roster watchdog and
        // cleanup rounds therefore never commit a competing revision beside the
        // shipped tower_script provisioning/merge path. Reads/dry-runs and
        // skipReconcile self-repairs stay outside.
        return await withForegroundWork(tower, readsOnly ? null : runtimeState.cleanupRuntime, !readsOnly, async () => {
        if (!readsOnly && !skipReconcile && typeof jobs?.reconcileAuthorizedMutation === 'function' && !isCancelled(callExec.signal) && tower) {
          await jobs.reconcileAuthorizedMutation(tower, { tool: method })
        }
        let raw
        try {
          try {
            raw = await runFacadeExecutor(ctx, { row, method, oldName, input, legacy, exec: callExec, actor, tower, repoRoot: validatedRepoRoot })
          } catch (error) {
            if (error instanceof TowerToolError && !readsOnly && !PROTOCOL_REFUSAL_CODES.has(error.code)) {
              return refusalOutcome(error)
            }
            throw error
          }
        } finally {
          // A read-only/dry-run call and a skipReconcile self-repair never flush
          // automatic wakes or settle jobs. Ordinary mutating handlers flush
          // after their commit and lock release.
          if (!readsOnly && !skipReconcile) {
            try {
              await flushPendingAutomaticWakes(ctx, tower, { disposed: jobs?.disposed === true })
            } catch {
              // best effort: a wake failure never changes the call result
            }
          }
        }
        if (readsOnly) return raw
        const refreshBoard = typeof rawDefinition?.board === 'function' ? rawDefinition.board(legacy, raw) === true : rawDefinition?.board === true
        if (refreshBoard && validatedRepoRoot !== null) {
          try {
            const opened = await openTower(validatedRepoRoot)
            await opened.writeBoard()
          } catch {
            // board output is best effort
          }
        }
        const outcome = actionOutcome(method, raw)
        // R450/F340-1 (#408): arm the one initial cleanup round only after this
        // genuinely mutating call passed access/auth/validation, completed its
        // handler successfully (not a business refusal) and is not a read or
        // dry-run. Reads returned at `readsOnly` above; protocol/authorization
        // refusals threw or returned refusalOutcome before reaching here.
        if (outcome.ok === true) {
          try { runtimeState.cleanupRuntime?.armInitial?.(tower) } catch { /* scheduling is advisory */ }
        }
        return outcome
        })
      })
    })
  } catch (error) {
    throw await classifyAndRecordCancellation(error, { tool: method, args: legacy, exec, repoRoot: validatedRepoRoot, open: openTower })
  } finally {
    if (typeof validatedRepoRoot === 'string') {
      try { watchRepo(validatedRepoRoot) } catch { /* advisory */ }
    }
  }
}

/**
 * @param {any} ctx
 * @param {{ row: any, method: string, oldName: string, input: any, legacy: any, exec: any, actor: any, tower: any, repoRoot: string | null }} call
 */
async function runFacadeExecutor(ctx, call) {
  const { row, method, oldName, input, legacy, exec, actor, tower, repoRoot } = call
  if (method === 'job.list') return listJobs(tower, actor, input)
  if (method === 'job.get') return getJob(tower, actor, input.jobId)
  if (method === 'rule.set') return runRuleSet(ctx, { exec, tower, actor, input })
  // M326 (#263/#267): plan DAG / scheduler / plan auto-review. ACL already
  // enforced tower-only for every mutation and a fresh tower actor binding;
  // these call the shared internal app services, never tower_script.
  // #444: plan reads keep their role projection; hot edits record the actor/role.
  if (method === 'mission.planDag') return readPlanDag(tower, input, { actor })
  if (method === 'mission.schedulerStatus') return readSchedulerStatus(tower, input, { actor })
  if (method === 'mission.hotEdit') return hotEditPlan(tower, input, { actor })
  if (method === 'mission.pauseScheduler') return pauseScheduler(tower, input)
  if (method === 'mission.resumeScheduler') return resumeScheduler(tower, input)
  if (method === 'mission.requestPlanReview') return requestPlanReview(tower, input)
  if (method === 'mission.revisePlan') return runPlanReviseHumanGate(ctx, { exec, tower, actor, input })
  // #449: confirmed stop is recorded only from a fresh Host catalog
  // observation through the injected subagents service and Tower clock.
  if (method === 'agent.confirmStop') return confirmPlanAttemptStopViaHost(ctx, tower, actor, { attemptId: input.attemptId, signal: call.exec?.signal })
  // #450: explicit operator failure choices / release controls over held manual
  // plan ownership. One state-lock transaction each; never a Host launch.
  if (method === 'agent.returnForRetry' || method === 'agent.releaseWithoutRetry' || method === 'agent.releaseOwnership') {
    const action = method === 'agent.returnForRetry' ? 'return-for-retry' : method === 'agent.releaseWithoutRetry' ? 'release-without-retry' : 'release-ownership'
    return applyManualOwnershipChoice(tower, { attemptId: input.attemptId, action, reason: input.reason, ...(input.callRef !== undefined ? { callRef: input.callRef } : {}), actor })
  }
  // #451 F370-1: explicit tower-only cancellation of a proven never-launched
  // scheduler claim. Never calls the Host and never mints a replacement.
  if (method === 'agent.cancelUnlaunchedAttempt') {
    return cancelUnlaunchedPlanAttempt(tower, { attemptId: input.attemptId, reason: input.reason, ...(input.callRef !== undefined ? { callRef: input.callRef } : {}), actor })
  }
  // #452: explicit tower-only resolution of an unresolved legacy active-unowned
  // plan node. Never calls the Host and never mints an attempt, owner or stop.
  if (method === 'agent.resolveLegacy') {
    return resolvePlanLegacyNode(tower, { missionId: input.missionId, outcome: input.outcome, reason: input.reason, ...(input.callRef !== undefined ? { callRef: input.callRef } : {}), actor })
  }
  // M327 (#266, ADR 0020): Tower-owned forge PR landing is reachable only
  // through these tower_script resource methods (or mission.merge in PR mode).
  // landing.status is a pure state read; the three actions are synchronous
  // compile-time idempotent commands, not default-async jobs.
  if (method === 'landing.status') return prStatus(tower, input)
  if (method === 'landing.open') return openPullRequest(tower, input)
  if (method === 'landing.sync') return refreshPullRequest(tower, input)
  if (method === 'landing.land') return landPullRequest(tower, input)
  // M326 (#267, ADR 0021): with plan auto-review enabled, direct manual spawn/
  // takeover/merge paths share the same revision-bound plan-review gate as the
  // scheduler. A pending/needs-human/exhausted/rejected/stale review under the
  // current plan revision refuses before any job acceptance or side effect.
  // M327: landing.land is a second merge entry and shares the same plan-review gate.
  if ((method === 'agent.spawn' || method === 'agent.takeover' || method === 'mission.merge' || method === 'landing.land') && tower && planAutoReviewEnabled(tower.config)) {
    // #453: plan-review gate reads authoritative plan-review evidence; a
    // closed cycle rehydrates its complete archived history in memory.
    const planState = await hydrateClosedPlanForRead(tower, await tower.load({ persist: false }))
    const gate = planReviewGate(planState, tower.config)
    if (!gate.ok) {
      throw new TowerToolError('plan-review-blocked', `plan revision ${gate.revision} auto-review is ${gate.status}; ${method === 'mission.merge' ? 'merging' : 'spawning'} under this revision is blocked until the review passes (mission.planDag shows the state; human resolution is mission.revisePlan)`, { details: { status: gate.status, revision: gate.revision, reason: gate.reason ?? null } })
    }
  }
  if (method === 'verify.record') return recordVerifiedCheck(tower, actor, input)
  if (tower && (method === 'mission.update' || method === 'mission.updateMany')) await assertFacadePlanLifecyclePatch(tower, method, legacy)
  if (method === 'mission.diff') {
    // #F104 participant boundary restored on the production facade path: the
    // generic handler call below bypasses authorize()'s inspectViewAccess.
    requireMissionParticipant(actor, legacy.missionId, 'inspect a mission branch')
  }
  if (method === 'agent.transcript') return readActivityTranscript(tower, actor, repoRoot, input, exec)
  const definition = runtimeState.facadeHandlers.get(oldName)
  if (!definition || typeof definition.execute !== 'function') {
    throw new TowerToolError('tool-internal', `${method} has no internal handler mounted in this composition (expected ${oldName})`)
  }
  return definition.execute(legacy, exec, actor)
}

/**
 * verify.record ownership/assignment gate (closes old unrestricted
 * record_check outside tower/owning worker/assigned reviewer):
 * - tower role: allowed, subject to state checks;
 * - worker role: must own the mission (roster missionId and mission.owner);
 * - reviewer role: must have a reviewer roster row assigned to the mission.
 * A survey/sandbox actor has no verify.record binding at all; this is defense
 * in depth, not the ACL boundary.
 * @param {any} tower
 * @param {any} actor
 * @param {{ missionId: string, name: string, ok: boolean, commit?: string, detail?: string }} input
 */
async function recordVerifiedCheck(tower, actor, input) {
  if (!isTowerRole(actor?.role)) {
    const state = await tower.load({ persist: false })
    const mission = Array.isArray(state.missions) ? state.missions.find((entry) => entry && entry.id === input.missionId) : null
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${input.missionId}"`)
    const roster = rosterProjection(state).roster
    let authorized = false
    if (isWorkerRole(actor?.role) && actor.access !== 'survey') {
      authorized = actor.missionId === input.missionId && typeof mission.owner === 'string' && mission.owner === actor.name
      if (!authorized) {
        throw new TowerToolError('not-authorized', `verify.record is limited to the tower, the mission's owning worker or its assigned reviewer; ${actor.name} is not the owner of ${input.missionId}`)
      }
    } else if (isReviewerRole(actor?.role)) {
      const reviewerRow = roster.find((entry) => entry && entry.missionId === input.missionId && isReviewerRole(entry.role) && entry.name === actor.name)
      authorized = Boolean(reviewerRow) && (typeof actor.agentId !== 'string' || typeof reviewerRow.agentId !== 'string' || reviewerRow.agentId === actor.agentId)
      if (!authorized) {
        throw new TowerToolError('not-authorized', `verify.record is limited to the tower, the mission's owning worker or its assigned reviewer; reviewer ${actor.name} is not assigned to ${input.missionId}`)
      }
    } else {
      throw new TowerToolError('not-authorized', 'verify.record is limited to the tower, the owning worker or the assigned reviewer')
    }
  }
  const record = { name: input.name, ok: input.ok }
  if (input.commit !== undefined) record.commit = input.commit
  if (input.detail !== undefined) record.detail = input.detail
  const recorded = await recordCheckRun(tower, { missionId: input.missionId, record })
  return {
    message: `recorded outside check "${recorded.checkRun.name}" ${recorded.checkRun.ok ? 'passed' : 'failed'} at ${String(recorded.checkRun.commit).slice(0, 12)} for ${input.missionId}`,
    revision: recorded.revision,
    mission: recorded.mission,
    checkRun: recorded.checkRun,
    resolution: recorded.resolution ?? null,
  }
}

/**
 * agent.transcript: one bounded Tower activity transcript for a roster agent.
 * This is deliberately NOT a model conversation log read: Tower records
 * bounded activity entries and the existing roster view exposes the same tail.
 * @param {any} tower
 * @param {any} actor
 * @param {string | null} repoRoot
 * @param {{ agent: string, limit?: number }} input
 * @param {any} exec
 */
async function readActivityTranscript(tower, actor, repoRoot, input, exec) {
  const inspect = runtimeState.facadeHandlers.get('tower_inspect')
  if (!inspect || typeof inspect.execute !== 'function') throw new TowerToolError('tool-internal', 'agent.transcript requires the internal read view')
  const limit = input.limit === undefined ? 20 : Math.min(50, input.limit)
  const args = { view: 'roster', agent: input.agent, tail: limit, compact: true }
  if (typeof repoRoot === 'string') args[RESOLVED_REPO_ROOT] = repoRoot
  const result = await inspect.execute(args, exec, actor)
  return {
    agent: input.agent,
    revision: result?.revision ?? null,
    entries: Array.isArray(result?.activity) ? result.activity : [],
    count: Array.isArray(result?.activity) ? result.activity.length : 0,
    bounded: true,
    source: 'tower activity log',
    note: 'bounded Tower activity only; model conversation logs are never exposed',
  }
}

/**
 * Build the tower_script tool definition body. Shared by registration and
 * tests; `execute` validates the strict input and runs the isolated PTC VM.
 * @param {any} ctx
 */
export function createTowerScriptDefinition(ctx) {
  const provider = createTowerPtcProvider()
  return {
    name: 'tower_script',
    description:
      "Run isolated JavaScript against generated async tower.* methods — Tower's sole orchestration entry. Reads return objects; actions return {ok,output,fields,detached?}. Four methods default async. No Node, fetch, sleep or poll. Details: docs/reference/tower-script.generated.md.",
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', maxLength: 12000, description: 'Async JavaScript body with top-level await, return or inspect(...). Max 12000 characters and 500 lines.' },
        timeoutMs: { type: 'integer', minimum: 1, maximum: 120000, description: 'Execution budget in milliseconds (default 60000, maximum 120000).' },
      },
      required: ['code'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          output: { type: 'string' },
          error: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              message: { type: 'string' },
              code: { type: 'string' },
            },
            required: ['kind', 'message'],
            additionalProperties: true,
          },
        },
        required: ['ok', 'output'],
        additionalProperties: true,
      },
      render: (_args, value) => [{ type: 'text', text: value && typeof value.output === 'string' ? value.output : JSON.stringify(value) }],
    },
    async execute(input, exec) {
      const parsed = validateTowerScriptInput(input)
      // #245 entry guard before role resolution or starting the VM: a turn
      // already gone must not execute code or reach a handler.
      await guardEntryCancellation({ tool: 'tower_script', args: parsed, exec, resolveRoot: resolveEntryRepoRoot, open: openTower })
      const role = await resolveScriptRole(ctx, exec)
      const allowedMethods = methodsForRole(role, componentEnabled)
      let inboxTouched = false
      const spec = provider.resolve({
        program: parsed.code,
        timeoutMs: parsed.timeoutMs,
        cwd: agentCwd(exec?.agent) ?? process.cwd(),
        signal: exec?.signal,
        discardCompletion: true,
        facade: {
          limits: facadeRuntimeLimits(),
          allowedMethods,
          knownMethods: FACADE_METHOD_NAMES,
          namespaces: FACADE_NAMESPACES,
          dispatch: (method, args, signal) => {
            if (method === 'inbox.list' || method === 'inbox.ack') inboxTouched = true
            return dispatchFacadeCall(ctx, { exec, method, args, signal })
          },
        },
      })
      const result = await provider.run(spec)
      const logs = Array.isArray(result.output) ? result.output.filter((block) => block && block.type === 'text').map((block) => block.text).join('') : ''
      if (result.error) {
        if (result.error.fatal === true) {
          const clean = String(result.error.message ?? '').replace(/^\[tower:[a-z-]+\]\s*/, '')
          throw new TowerToolError(result.error.code ?? 'tool-internal', clean)
        }
        const separator = logs.length === 0 || logs.endsWith('\n') ? '' : '\n'
        return {
          ok: false,
          output: `${logs}${separator}${result.error.kind}: ${result.error.message}`,
          error: { kind: result.error.kind, message: result.error.message },
        }
      }
      const success = { ok: true, output: logs }
      // ADR 0015 child inbox note: tower_script is the only child-facing tool
      // and is registered directly, so attach the same bounded read-only note
      // define()'s wrapper provides. Tower callers pay no read; scripts that
      // already touched inbox.* advertise their own mail view and are skipped.
      if (!inboxTouched && !isTowerRole(role)) {
        try {
          const cwd = agentCwd(exec?.agent)
          if (typeof cwd === 'string' && cwd.length > 0) {
            const tower = await openTower(cwd)
            const actor = await resolveActor(tower, exec)
            if (actor && !isTowerRole(actor.role) && typeof actor.name === 'string' && actor.name.length > 0) {
              const state = await tower.load({ persist: false })
              const note = inboxNoteFor(state, actor.name)
              if (note !== null) Object.defineProperty(success, 'inbox', { value: note, enumerable: true, configurable: true, writable: true })
            }
          }
        } catch {
          // Optional metadata: failure to read mail never changes a successful script result.
        }
      }
      return success
    },
  }
}
