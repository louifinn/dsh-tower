// tower_spawn support (#56 P3c): placement resolution, pre-flight placement and
// activation, briefing assembly, agent options, and the wait/result settling
// path. Split out of tools/spawn.js; it owns no reads of its own, but it does
// remove the review checkout and the worktree a refused pre-flight created.
import { shapeFor } from '../domain/shapes/index.js'
import { roleBriefingKind, rolePlacement, roleSpawnDiscovery } from '../domain/roles.js'
import { TowerToolError, classifyError } from '../domain/errors.js'
import { canonicalCommonDir } from './spawn-identity.js'
import { DEATH_CAUSE, SPAWN_OUTCOME } from '../domain/vocabulary.js'
import { beginAttempt, deathCauseForError, deathCauseForOutcome, recordDeath } from './attempts.js'
import { workerBriefing, reviewerBriefing } from './briefing.js'
import { buildActivationSpec } from './host-contract.js'
import { cleanupReviewCheckout, removeReviewCheckout } from './reviewCheckout.js'
import { refundRollbackFacts, rollbackSpawnWrites } from './provision.js'
import { describeUncertainChild, isSpawnPreflightPhase } from './spawn-deadline.js'
import { startActivationWithFallback } from './spawn-routing.js'
import { recordActivationRequest } from './activation-request.js'
import { assignmentFromRoutingError } from '../domain/routing/fallback.js'
import { modelAssignmentView } from '../domain/routing/provenance.js'

// The rollback composition lives with the provisioning code it drives; the
// spawn tooling keeps one import site for the pre-flight helpers it uses.
export { refundRollbackFacts, rollbackSpawnWrites }

// #237: the deadline machinery lives in its own module so this file keeps one
// concern; the helpers are re-exported here because that is the path every
// caller and the timeout suite already import.
export { SPAWN_PHASE_PENDING, SPAWN_PREFLIGHT_PHASES, SPAWN_REFUSAL_GRACE_MS, isSpawnPreflightPhase, withSpawnDeadline } from './spawn-deadline.js'

/**
 * #237: the pre-flight bookkeeping one `tower_spawn` call owns — how far a
 * stalled call got, and what the repository queue cost it. It is a closure over
 * one call, not module state, so two concurrent spawns never share a trail.
 *
 * `onPhase` writes one activity line per phase and never one per poll: a phase
 * is entered once, so a caller reading activity.jsonl after a kill can see the
 * last phase the call reached. Transitions that happen before a tower handle
 * exists (opening the repository) are buffered and replayed in order by
 * `attach`, rather than dropped.
 *
 * `onWait`/`onQueue` record what the queue cost. The deadline fires from a timer
 * with no ordering against the queue's own settle report, so the wait start is
 * kept here: a caller refused *because* it was queued is then reported as
 * `queue` with the wait it burned, never as a later phase.
 *
 * @param {{ missionId: string }} input
 */
export function createSpawnPreflightRecorder({ missionId }) {
  /** @type {any} */
  let tower = null
  /** @type {Array<[string, number]>} */
  const trail = []
  const flush = () => {
    if (!tower) return
    while (trail.length > 0) {
      const next = trail.shift()
      if (!next) return
      const [phase, elapsedMs] = next
      tower
        .appendActivity({ at: Date.now(), type: 'spawn', missionId, text: `pre-flight ${phase} after ${elapsedMs}ms` })
        .catch(() => {})
    }
  }
  /**
   * Start replaying buffered phases into this repository's activity log.
   * @param {any} handle
   */
  const attach = (handle) => {
    tower = handle
    flush()
  }
  /**
   * @param {string} phase
   * @param {number} elapsedMs
   */
  const onPhase = (phase, elapsedMs) => {
    if (!isSpawnPreflightPhase(phase)) return
    // The queue wait is reported by the queue itself with its own clock and
    // depth; the phase marker here only names where a stall was detected.
    if (phase !== 'queue') trail.push([phase, elapsedMs])
    flush()
  }
  /** @type {{ queuedAt: number, depth: number } | null} */
  let queueWait = null
  /**
   * Facts only: the activity line is written once, when the wait is over (or
   * refused), so a long queue is one line and not one per poll.
   * @param {{ depth: number, queuedAt: number }} wait
   */
  const onWait = (wait) => {
    queueWait = { queuedAt: wait.queuedAt, depth: wait.depth }
  }
  /**
   * @param {{ waitedMs: number, depth: number }} wait
   */
  const onQueue = (wait) => {
    const queuedAt = Date.now() - Math.max(0, Number(wait.waitedMs) || 0)
    queueWait = { queuedAt, depth: wait.depth }
    if (!tower) return
    tower
      .appendActivity({
        at: Date.now(),
        type: 'spawn',
        missionId,
        text: `pre-flight queued ${wait.waitedMs}ms behind ${wait.depth - 1} other spawn(s)`,
      })
      .catch(() => {})
  }
  /**
   * The facts the deadline attaches to `details` for the phase it expired in.
   * Only the queue owns extra facts; every other phase reports the
   * {phase, elapsedMs} pair the contract promises and nothing more.
   * @param {string} reached
   */
  const details = (reached) => {
    if (reached !== 'queue' || !queueWait) return {}
    return { waitedMs: Math.max(0, Date.now() - queueWait.queuedAt), depth: queueWait.depth }
  }
  return { attach, onPhase, onWait, onQueue, details }
}

/**
 * Resolve where a spawn runs (#149 W3). A worker gets the shape's provisioning
 * (branch worktree, shared checkout, or detached survey sandbox); a reviewer
 * gets a disposable detached checkout at the recorded branch tip, so the
 * verdict is stamped with a commit instead of a live worktree HEAD.
 * @param {any} tower
 * @param {{ role: string, context: any, missionId: string, name: string, worktreeRoot?: string, includeDirtyBase?: boolean, instructions?: string, towerSummary?: string | null }} input
 */
export async function provisionSpawnPlacement(tower, { role, context, missionId, name, worktreeRoot, includeDirtyBase, instructions, towerSummary = null }) {
  // #149 W4: the role contract decides the placement; the shape supplies the
  // mission provisioning facts it does not own.
  const reviewCheckout = rolePlacement(role) === 'review-checkout'
  const shape = shapeFor(context.mission.kind)
  const provisioned = reviewCheckout
    ? null
    : await tower.provision({ missionId, worktreeRoot, includeDirtyBase: includeDirtyBase !== false })
  const review = reviewCheckout
    ? await tower.provisionReviewCheckout({ missionId, name, worktreeRoot })
    : null
  const mission = review ? review.mission : provisioned.mission
  const worktree = review ? mission.worktree : provisioned.worktree
  const cwd = review ? review.path : (provisioned.cwd ?? worktree.path)
  const branch = worktree?.branch ?? null
  // The briefing must describe the checkout that actually exists: a detached
  // sandbox is recorded only after provision, so use the provisioned mission.
  const briefing = buildSpawnBriefing({
    role,
    towerRoot: tower.root,
    context: /** @type {any} */ ({ ...context, mission }),
    worktree,
    review,
    instructions,
    towerSummary,
  })
  // #237 R3 P1: `created` answers "did this spawn make what it reports as its cwd"
  // — for a reviewer, the detached review checkout, not the borrowed branch
  // worktree. The rollback read it as a claim about both and deleted the reviewed
  // mission's checkout, so the worktree now gets facts of its own.
  const worktreeCreated = review ? false : (provisioned.created === true && Boolean(provisioned.worktree?.path))
  return {
    mission,
    worktree,
    cwd,
    branch,
    review,
    briefing,
    provisioning: review ? 'review-checkout' : (provisioned.provisioning ?? shape.provisioning),
    created: review ? true : provisioned.created,
    worktreeCreated,
    worktreeCreatedAt: worktreeCreated ? (provisioned.worktree?.createdAt ?? null) : null,
    sandbox: provisioned?.sandbox ?? null,
  }
}

/**
 * #237 R2 P1: the refusal this pre-flight ended with, when the abort signal
 * carries one. `withSpawnDeadline` aborts with the exact error the caller sees, so
 * a phase that catches an aborted read can tell "the caller gave up" apart from
 * "the host refused this activation" — and only the former is rolled back.
 * @param {any} signal
 * @returns {any}
 */
export function refusalFromSignal(signal) {
  if (!signal?.aborted) return null
  const reason = signal.reason
  if (!(reason instanceof TowerToolError)) return null
  // #245: a caller-cancelled pre-flight now ends in the catalogued `cancelled`;
  // the deadline keeps `spawn-unavailable`. Both carry the phase and must be
  // rolled back the same way.
  if (reason.code !== 'spawn-unavailable' && reason.code !== 'cancelled') return null
  const details = /** @type {any} */ (reason.details)
  if (!details || typeof details.phase !== 'string') return null
  return reason
}

/**
 * #237 R2 P1: which signal the activation request carries.
 *
 * The host contract forwards the caller's signal to `startActivation` by
 * identity, and the mock suite asserts that (`spawn.mock.test.mjs`). A caller
 * driving the tool with a real AbortSignal gets one that also aborts when the
 * pre-flight is refused — `AbortSignal.any` keeps that promise without dropping
 * the caller's own cancellation. A duck-typed `{ aborted }` stub cannot be
 * cancelled at all, so it is forwarded untouched and the deadline relies on
 * `assertLive` before every write instead.
 * @param {any} exec
 * @param {any} deadlineSignal
 */
export function activationSignalFor(exec, deadlineSignal) {
  const caller = exec?.signal
  if (!caller) return deadlineSignal
  if (typeof caller.addEventListener !== 'function') return caller
  if (caller === deadlineSignal || typeof AbortSignal.any !== 'function') return caller
  return AbortSignal.any([caller, deadlineSignal])
}

/** #237 R3 P1: dispose of a refused review spawn's checkout, by path and by row. */
async function disposeReviewCheckout(tower, review, { name, missionId }) {
  if (!review) return
  const path = review.path ?? review.checkout ?? null
  if (typeof path === 'string' && path.length > 0) await removeReviewCheckout(tower, path).catch(() => {})
  await cleanupReviewCheckout(tower, { name, missionId }).catch(() => {})
}

/**
 * #237 R2 P1: the write half of the pre-flight — place the checkout, admit the
 * mission's tests — wrapped so a refusal that lands after the checkout exists
 * still releases it. Provisioning used to keep running after the caller was told
 * the spawn failed, and the honest retry then failed with "worktree path already
 * exists".
 *
 * Only a refusal (cancellation or the deadline) rolls back: a real
 * `tests-failed` is the caller's answer and the placement is theirs to keep.
 * @param {any} tower
 * @param {{
 *   name: string, missionId: string, context: any, role: string, args: any,
 *   model: any, shape: any, signal: any, towerSummary?: string | null,
 *   routingPlan?: any,
 *   assertLive: (phase: string) => void, reach: (phase: string) => void,
 *   buildAgentOptions: (model: any) => Record<string, unknown>,
 *   isSpawnAdmission: (admission: any) => boolean,
 *   runMissionDiscovery: (tower: any, mission: any, options?: any) => Promise<any>,
 * }} input
 */
export async function provisionRefusalSafe(tower, input) {
  const { name, missionId, context, role, args, model, shape, signal, assertLive, reach } = input
  assertLive('provision')
  /** @type {any} */
  let placement = null
  try {
    placement = await provisionSpawnPlacement(tower, {
      role,
      context,
      missionId,
      name,
      worktreeRoot: args.worktreeRoot,
      includeDirtyBase: args.includeDirtyBase,
      instructions: args.instructions,
      towerSummary: input.towerSummary ?? null,
    })
    const agentOptions = input.routingPlan ? {} : input.buildAgentOptions(model)
    reach('discovery')
    if (roleSpawnDiscovery(role, shape) && input.isSpawnAdmission(tower.config.tests?.admission)) {
      // #245 R233 F4: discovery runs under the pre-flight signal. Without it a
      // cancelled spawn returned while the discovery child kept running and then
      // recorded a test receipt — a state write after the call was cancelled.
      const discovery = await input.runMissionDiscovery(tower, placement.mission, {
        signal,
        tool: 'tower_spawn',
      })
      if (discovery.configured && discovery.receipt.ok !== true) {
        throw new TowerToolError(
          'tests-failed',
          `test admission failed for ${placement.mission.id}: ${discovery.receipt.error}; no child was started`,
        )
      }
    }
    return { placement, agentOptions }
  } catch (error) {
    const refusal = refusalFromSignal(signal)
    // A placement is the precondition for any write this window can leave behind:
    // a worktree checkout, or a detached survey sandbox (which has no worktree at
    // all). Gating on `worktree.path` would make the sandbox arm unreachable.
    if (!refusal || !placement) throw error
    suppressCancellationForCleanup(tower)
    const missionIdOf = placement.mission?.id ?? missionId
    const rollback = await rollbackSpawnWrites(tower, { missionId: missionIdOf, name, placement })
    refundRollbackFacts(refusal, rollback)
    // #237 R3 P1: the rollback reported the mission worktree as kept (a review
    // spawn only borrows it), so the checkout it really created is disposed of
    // here — by path, because the rollback just released the row.
    await disposeReviewCheckout(tower, placement.review, { name, missionId: missionIdOf })
    // A reservation that could not be released still needs its outcome recorded,
    // exactly like any other pre-activation failure.
    if (rollback.reservation.startsWith('kept')) {
      await tower
        .recordSpawnOutcome({
          missionId: missionIdOf,
          name,
          state: SPAWN_OUTCOME.failed,
          detail: `spawn failed before activation: ${String(refusal.message ?? refusal).slice(0, 300)}`,
        })
        .catch(() => {})
    }
    releaseCancellationForCleanup(tower)
    throw refusal
  }
}

/**
 * #265: end the attempt even when the roster outcome write was skipped or threw.
 * `recordDeath` is idempotent by attemptId, so calling it after a
 * successful outcome is a no-op; calling it after a swallowed failure is the
 * guarantee that the child's ending still leaves a durable record.
 *
 * #265 F2: a failed ledger write must not be silent. This runs inside refusal
 * paths, so it never throws and never masks the real error; instead it appends
 * one activity row naming the attempt, the roster row, the cause and the write
 * failure, and attaches `details.ledgerFailure` to the error the caller is
 * already throwing (when there is one).
 * @param {any} tower
 * @param {any} attempt
 * @param {string} cause
 * @param {unknown} message
 * @param {string} lastEvent
 * @param {boolean} [resume]
 * @param {any} [thrown] the error the caller is already throwing, if any
 * @param {string} [agentId] the child this attempt started, when the caller knows it
 * @returns {Promise<null | { attemptId: string, code: string }>}
 */
async function closeAttempt(tower, attempt, cause, message, lastEvent, resume, thrown, agentId) {
  if (!attempt) return null
  const raw = /** @type {any} */ (message)?.message ?? message
  const detail = String(raw ?? '').slice(0, 1000)
  try {
    await recordDeath(tower, {
      attemptId: attempt.attemptId,
      cause,
      message: detail.length > 0 ? detail : undefined,
      lastEvent,
      resume,
      agentId,
    })
    return null
  } catch (error) {
    const code = String(classifyError(error).code ?? 'tool-internal')
    // The ledger write failed, so the activity log is the only place the
    // ending survives. The append itself is best effort: a store that cannot
    // write the state may not be able to append either, and throwing from here
    // would mask the error the caller is about to throw.
    await tower
      .appendActivity({
        at: Date.now(),
        type: 'roster',
        missionId: attempt.missionId,
        text: `attempt ledger write failed for ${attempt.attemptId} (${attempt.rosterName}, ${cause}): ${String(
          /** @type {any} */ (error)?.message ?? error,
        ).slice(0, 300)}`,
      })
      .catch(() => {})
    const failure = { attemptId: String(attempt.attemptId), code }
    if (thrown !== null && thrown !== undefined && (typeof thrown === 'object' || typeof thrown === 'function')) {
      const target = /** @type {any} */ (thrown)
      const current = target.details
      target.details = {
        ...(current && typeof current === 'object' ? current : {}),
        ledgerFailure: failure,
      }
    }
    return failure
  }
}

/**
 * #265 F3: a refusal that lands after `startActivation` must not describe a
 * cancellation the caller never made. The child is real — it was started — but
 * the spawn never recorded it, so the message and the recovery action both say
 * that, and the caller is told to look before reusing the name: a replacement
 * spawned under the same name would collide with a child that may still run.
 * @param {any} refusal
 * @param {any} attempt
 * @param {string} agentId
 */
function describeUnrecordedChild(refusal, attempt, agentId) {
  const fact = `spawn failed after activation ${agentId}: the child was started but not recorded and may still be running`
  const nextAction = `${fact}; check the roster with tower_inspect before spawning a replacement with the same name`
  const message = String(refusal.message ?? refusal)
  // The constructor rendered the catalogue's default nextAction as a trailing
  // " — next: …" sentence; the started-but-unrecorded recovery step replaces it.
  const suffixAt = message.lastIndexOf(' — next: ')
  const head = suffixAt >= 0 ? message.slice(0, suffixAt) : message
  refusal.message = `${head}; ${nextAction}`
  refusal.nextAction = nextAction
  const previous = refusal.details && typeof refusal.details === 'object' ? refusal.details : {}
  const agent = previous.agent && typeof previous.agent === 'object'
    ? { ...previous.agent, agentId }
    : { name: attempt?.rosterName ?? null, agentId }
  refusal.details = {
    ...previous,
    agent,
    attemptId: attempt?.attemptId ?? null,
    nextAction,
  }
}

/**
 * #237: the mutation half of a spawn — reserve the roster row, start the child,
 * record it — kept beside the placement it depends on so `tools/spawn.js` stays
 * a registration and not an orchestration. The failure path is part of the
 * contract here because it is what keeps a half-started spawn honest: the child
 * is interrupted when one already started, and a pre-flight that was refused
 * before any child existed has its writes rolled back so a retry starts clean.
 *
 * @param {{
 *   tower: any, subagents: any, provider: string, preset: string, name: string,
 *   exec: any, briefing: string, cwd: string, branch: string | null, review: any,
 *   mission: any, role: string, config: any, agentOptions?: Record<string, unknown>,
 *   routingPlan?: any, readModelPolicy?: (() => any) | null,
 *   takeover: any, worktree: any, sandbox: any, provisioning: any, created: any,
 *   placement?: any, signal?: any,
 *   reach: (phase: string) => void, assertLive: (phase: string) => void,
 *   markStarted?: (agent: { name: string, agentId: string }) => void,
 *   recordSpawnSuccess: (root: string, maxLiveWorkers: any) => void,
 *   recordSpawnThrottle: (root: string, maxLiveWorkers: any) => void,
 *   attemptFields?: { requestId?: string | null, context?: string | null, environment?: string | null, checkpointId?: string | null, resumeOf?: string | null, priorCause?: string | null, priorResumable?: boolean | null, summarySource?: string | null, summaryChars?: number | null },
 *   actor?: any, ownershipReason?: string | null, ownershipRef?: string | null, schedulerPlanDispatch?: boolean, worktreeOverride?: any,
 *   onAbort?: (facts: { agentId: string | null, entry: any, attempt: any }) => Promise<any> | any,
 * }} input
 */
export async function activateAndRecordSpawn(input) {
  const {
    tower, subagents, provider, preset, name, exec, briefing, cwd, branch, review,
    mission, role, config, agentOptions = {}, routingPlan = null, readModelPolicy = null, takeover, worktree, sandbox,
    provisioning, created, reach, assertLive, signal, placement,
    markStarted, recordSpawnSuccess, recordSpawnThrottle, actor = null, ownershipReason = null,
    attemptFields = null, worktreeOverride = null, onAbort = null, schedulerPlanDispatch = false, ownershipRef = null,
  } = input
  // #447: an internal scheduler dispatch launches the scheduler-owned (or since
  // transferred, manual-owned) durable attempt its claim already committed; it
  // must never register a second manual attempt.
  const planActor = schedulerPlanDispatch === true ? null : (actor ?? { name: 'tower', role: 'tower' })
  let completed = false
  const maxLiveWorkers = config.spawn.maxLiveWorkers
  const maxDepth = config.spawn.maxDepth ?? 1
  const expectedCommonDir = await canonicalCommonDir(tower)
  let activation = null
  let modelAssignment = null
  let agentId = null
  let entry = null
  /** @type {any} */
  let reserved = null
  /** @type {any} */
  let attempt = null
  /** @type {Record<string, any> | null} */
  let planOwnership = null
  let activationIntent = null, preservedUncertainChild = false
  try {
    // #237 R2 P1: the reservation and the activation are writes, so they start
    // by re-checking that the pre-flight is still live. A deadline that expires
    // mid-way now stops the sequence here instead of provisioning and reserving
    // for a caller who was already told the spawn failed.
    assertLive('reserve')
    // #265: the attempt ledger row is written BEFORE the reservation and the
    // activation. If this process dies in either window, the next reader has a
    // started record to classify instead of a row with no cause (or no row).
    attempt = await beginAttempt(tower, {
      missionId: mission.id,
      rosterName: name,
      lastEvent: 'activation requested',
      planRole: role,
      ...(planActor ? { planActor } : {}),
      planSource: attemptFields?.context && attemptFields.context !== 'fresh' ? 'warm-resume' : 'manual-spawn',
      ...(typeof ownershipReason === 'string' && ownershipReason.trim().length > 0 ? { planReason: ownershipReason } : {}),
      ...(typeof ownershipRef === 'string' && ownershipRef.trim().length > 0 ? { planRef: ownershipRef.trim() } : {}),
      ...(attemptFields ?? {}),
    })
    reserved = await tower.reserveRoster({
      missionId: mission.id,
      name,
      role,
      parentSessionId: String(exec.agent.id),
      cwd,
      branch,
      expectedCommonDir,
      reviewCommit: review?.commit,
      reviewCheckout: review?.path,
      ...(worktreeOverride ? { worktree: worktreeOverride } : {}),
    })
    assertLive('activate')
    // #451 F370-5: durable Host activation intent BEFORE either branch calls startActivation.
    activationIntent = await recordActivationRequest(tower, { attemptId: attempt?.attemptId ?? '', missionId: mission.id, rosterName: name })
    if (routingPlan) {
      // ADR 0027: only this pre-start activation call may advance through the
      // planned direct fallback candidates. Once it returns, the child is
      // started and is never switched.
      const started = await startActivationWithFallback({
        subagents, provider, label: name, name, exec, signal: activationSignalFor(exec, signal),
        baseRequest: { cwd, agentPreset: preset, prompt: [{ type: 'text', text: briefing }], parent: exec.agent, maxDepth },
        plan: routingPlan, readPolicy: readModelPolicy,
      })
      activation = started.activation
      modelAssignment = started.assignment
    } else {
      // Flat on DSH 0.2.2-rc.3, nested on rc.1/rc.2; the adapter selects the shape.
      activation = await subagents.startActivation(buildActivationSpec(subagents, {
        provider, label: name,
        request: {
          cwd, agentPreset: preset, prompt: [{ type: 'text', text: briefing }],
          parent: exec.agent, maxDepth,
          ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
        },
        signal: activationSignalFor(exec, signal),
      }))
    }
    agentId = String(activation.childId)
    // #245/F134: the deadline may now fire in `record`; from this point the
    // refusal must report the started child, by name and id.
    markStarted?.({ name, agentId })
    assertLive('record')
    entry = await tower.recordSpawn({
      missionId: mission.id,
      name,
      role,
      agentId,
      parentSessionId: String(exec.agent.id),
      cwd,
      branch,
      expectedCommonDir,
      reviewCommit: review?.commit,
      reviewCheckout: review?.path,
      takeover,
      ...(modelAssignment ? { modelAssignment } : {}),
      ...(worktreeOverride ? { worktree: worktreeOverride, baseCommit: worktreeOverride.baseCommit } : {}),
      ...(attempt ? { attemptId: attempt.attemptId } : {}),
      ...(attemptFields ?? {}),
    })
    recordSpawnSuccess(tower.root, maxLiveWorkers)
    completed = true
    if (attempt?.planAttemptId) {
      try {
        const snapshot = await tower.load({ persist: false })
        const log = Array.isArray(snapshot?.plan?.attemptLog) ? snapshot.plan.attemptLog : []
        const planAttempt = log.find((entry) => entry && entry.attemptId === attempt.planAttemptId)
        const lastAction = planAttempt?.ownershipHistory?.at(-1) ?? null
        if (planAttempt && lastAction) planOwnership = { planOwner: planAttempt.owner, planRevision: planAttempt.planRevision, inputDigest: planAttempt.inputDigest, planOwnershipAction: lastAction.action, ownershipAction: structuredClone(lastAction), ...(lastAction.previousOwner ? { previousOwner: lastAction.previousOwner } : {}) }
      } catch { /* additive read projection only; spawn already committed */ }
    }
  } catch (error) {
    const failedAssignment = assignmentFromRoutingError(error) ?? modelAssignment
    if (classifyError(error).retryable === true) {
      recordSpawnThrottle(tower.root, maxLiveWorkers)
    }
    // The child may already be running: stop it and fail the reserved entry.
    if (agentId) {
      try {
        await Promise.resolve(subagents.interrupt(agentId, { kind: 'ancestor', agent: exec.agent }))
      } catch {
        // best effort; the error below is the actionable one
      }
    }
    // #237 R2 P1: a refusal must not leave state that contradicts it. Before
    // activation nothing was started, so the writes are undone (a `reserved` row
    // and a worktree for a worker that never existed would turn the honest retry
    // into `a live worker already owns this mission` or `worktree path already
    // exists`). After activation the child is real: the failed row is the honest
    // record (F57), and the facts say the artifacts were kept rather than
    // pretending the pre-flight wrote nothing.
    const refusal = refusalFromSignal(signal)
    if (refusal) suppressCancellationForCleanup(tower)
    if (refusal && agentId) {
      // #237 R4 P2: the sandbox fact is a bare path string for a detached
      // survey, so the shape test below reported `none` for a sandbox the worker
      // was actually given. Normalise the one thing both shapes agree on.
      const sandboxPath = typeof sandbox === 'string' ? sandbox : (sandbox?.path ?? sandbox?.id ?? null)
      refundRollbackFacts(refusal, {
        reservation: `kept: the child ${agentId} was started before the refusal, and its roster row records the failure`,
        worktree: worktree?.path ? `kept: the worker was given ${worktree.path}` : 'none',
        sandbox: sandboxPath ? `kept: the worker was given the survey sandbox${typeof sandbox === 'string' ? ` at ${sandbox}` : ''}` : 'none',
        ...(review?.path ? { reviewCheckout: `kept: the reviewer was given ${review.path}` } : {}),
      })
      await tower
        .recordSpawnOutcome({
          missionId: mission.id,
          name,
          state: SPAWN_OUTCOME.failed,
          // #265 F3: the child was started, so this refusal is not a
          // cancellation. The roster still records that the spawn failed, but
          // the attempt stays open: nobody observed the child die, and the next
          // authoritative observation classifies it (report/crash/interrupted).
          leaveAttemptOpen: true,
          ...(failedAssignment ? { modelAssignment: failedAssignment } : {}),
          detail: `spawn failed after activation ${agentId} and could not be recorded: ${String(
            refusal.message ?? refusal,
          ).slice(0, 240)}`,
        })
        .catch(() => {})
      const startedButUnrecorded = `spawn failed after activation ${agentId}; the child may still be running`
      await closeAttempt(
        tower,
        attempt,
        DEATH_CAUSE.unknown,
        startedButUnrecorded,
        'refused after activation',
        true,
        refusal,
        agentId,
      )
      describeUnrecordedChild(refusal, attempt, agentId)
      if (review) {
        await disposeReviewCheckout(tower, review, { name, missionId: mission.id })
      }
      releaseCancellationForCleanup(tower)
      throw refusal
    }
    // #451 R494: after Host activation intent a child may exist. Release the
    // reservation, keep artifacts and park the marked attempt as unknown.
    const uncertainChild = activationIntent?.activationRequestedAt != null && !agentId
    if (refusal) {
      if (uncertainChild) preservedUncertainChild = true
      const rollback = await rollbackSpawnWrites(tower, {
        missionId: mission.id,
        name,
        reservationId: reserved?.reservationId,
        attemptId: attempt?.attemptId,
        preserveArtifacts: uncertainChild,
        reviewCheckout: review?.path ?? review?.checkout ?? null,
        placement: placement ?? { created, worktree, sandbox, provisioning, worktreeCreated: false, worktreeCreatedAt: null },
      })
      refundRollbackFacts(refusal, rollback)
      if (uncertainChild) {
        await closeAttempt(tower, attempt, DEATH_CAUSE.unknown,
          `activation was requested but the spawn failed before a child id was recorded; the child may exist: ${String(error?.message ?? error)}`,
          'failed after activation request; outcome unknown', false, error)
        describeUncertainChild(refusal, attempt)
      } else {
        await closeAttempt(tower, attempt, DEATH_CAUSE.cancelled, refusal, 'refused before activation returned', false, refusal)
      }
      if (!uncertainChild) await disposeReviewCheckout(tower, review, { name, missionId: mission.id })
      releaseCancellationForCleanup(tower)
      throw refusal
    }
    const cause = deathCauseForError(error)
    await tower
      .recordSpawnOutcome({
        missionId: mission.id,
        name,
        state: SPAWN_OUTCOME.failed,
        cause,
        attemptId: attempt?.attemptId,
        ...(failedAssignment ? { modelAssignment: failedAssignment } : {}),
        detail: `spawn failed${agentId ? ` after activation ${agentId}` : ' before activation'}: ${String(error?.message ?? error).slice(0, 300)}`,
      })
      .catch(() => {})
    // The outcome write is best effort; the death record is not. When the row
    // was already gone (or the write above threw) this fallback closes the
    // attempt under its own lock.
    await closeAttempt(
      tower,
      attempt,
      cause,
      error,
      agentId ? 'activation failed after the child started' : 'activation failed before the child started',
      undefined,
      error,
    )
    // A failed review spawn must not leak its detached evidence checkout.
    await disposeReviewCheckout(tower, review, { name, missionId: mission.id })
    throw error
  } finally {
    if (!completed && !preservedUncertainChild && typeof onAbort === 'function') {
      await Promise.resolve(onAbort({ agentId, entry, attempt })).catch(() => {})
    }
  }
  const recordOutcome = (state, detail) => {
    const cause = deathCauseForOutcome({ state, detail })
    return tower
      .recordSpawnOutcome({
        missionId: mission.id,
        name,
        state,
        detail,
        attemptId: attempt?.attemptId,
        cause,
      })
      .catch(async () => {
        // #265: the delayed outcome is best effort, but the attempt may not end
        // silently. This fallback is the guarantee the swallowed error lacks.
        await closeAttempt(tower, attempt, cause, detail, 'outcome write failed')
      })
  }

  const summarySource = attempt?.summarySource ?? attemptFields?.summarySource ?? null
  const summaryChars = summarySource ? (attempt?.summaryChars ?? attemptFields?.summaryChars ?? null) : null
  const actualAgentOptions = modelAssignment && !modelAssignment.inherited ? buildAgentOptions(modelAssignment) : agentOptions
  const report = {
    name,
    agentId,
    role,
    missionId: mission.id,
    preset,
    provider,
    maxDepth,
    ...(Object.keys(actualAgentOptions).length > 0 ? { agentOptions: actualAgentOptions } : {}),
    ...(modelAssignment ? { modelAssignment: modelAssignmentView(modelAssignment) } : {}),
    worktree: worktree ? { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit } : null,
    nodeModulesLink: reserved?.nodeModulesLink ?? null,
    sandbox,
    review: review ? { commit: review.commit, checkout: review.path } : null,
    provisioning,
    created,
    briefingChars: briefing.length,
    takeover,
    rosterEntry: entry,
    planAttemptId: attempt?.planAttemptId ?? null,
    ...(planOwnership ?? {}),
    attemptId: attempt?.attemptId ?? null,
    environment: attempt?.environment ?? attemptFields?.environment ?? null,
    context: attempt?.context ?? attemptFields?.context ?? null,
    // #264 Phase 2: only a bounded-summary start carries summary provenance;
    // fresh and worker-context reports keep their historical fields unchanged.
    ...(summarySource ? { summarySource, summaryChars } : {}),
    checkpointId: attempt?.checkpointId ?? attemptFields?.checkpointId ?? null,
    requestId: attempt?.requestId ?? attemptFields?.requestId ?? null,
    resumeOf: attempt?.resumeOf ?? attemptFields?.resumeOf ?? null,
    priorCause: attempt?.priorCause ?? attemptFields?.priorCause ?? null,
    priorResumable: attempt?.priorResumable ?? attemptFields?.priorResumable ?? null,
    previousOutcome: entry?.previousOutcome ?? null,
  }

  return { report, activation, recordOutcome }
}

/**
 * @param {any} model
 * @returns {Record<string, unknown>}
 */
export function buildAgentOptions(model) {
  /** @type {Record<string, unknown>} */
  const agentOptions = {}
  for (const key of ['provider', 'model', 'reasoningEffort', 'maxTokens']) {
    if (model && model[key] !== undefined && model[key] !== null && model[key] !== '') agentOptions[key] = model[key]
  }
  return agentOptions
}

/**
 * @param {{ role: string, towerRoot: string, context: any, worktree: any, review?: any, instructions: string | undefined, towerSummary?: string | null }} input
 */
export function buildSpawnBriefing({ role, towerRoot, context, worktree, review = null, instructions, towerSummary = null }) {
  // Only a shape that owns a worktree gets the git checkout projection; a survey
  // reads the shared checkout and must not see a worktree record it does not own.
  const shape = shapeFor(context.mission.kind)
  const mission = shape.fields.worktree
    ? { ...context.mission, worktree: { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit } }
    : { ...context.mission }
  const briefing = {
    repoRoot: towerRoot,
    base: context.base,
    mission,
    deps: context.deps,
    worktree: worktree ?? null,
    review,
    instructions,
    towerSummary,
    reviews: context.reviews,
    findings: context.findings,
    completionReport: context.completionReport,
  }
  return roleBriefingKind(role) === 'reviewer' ? reviewerBriefing(briefing) : workerBriefing(briefing)
}

// ADR 0025 (#357): the blocking spawn wait helper was removed. Spawn records
// the activation and returns; the activation result is observed by the tool's
// detached outcome handler, which records the roster/attempt ending and emits
// the automatic settlement event with one best-effort wake after commit.

/**
 * Release the disarm installed by {@link suppressCancellationForCleanup}: the
 * rollback tail is the only thing that needs it, so every refusal exit clears it
 * and the next call starts with cancellation armed again.
 * @param {any} tower
 */
function releaseCancellationForCleanup(tower) {
  if (tower?.paths && typeof tower.paths === 'object') delete tower.paths.cancellationSuppressed
}

/**
 * #245 R234 P2-3: the rollback must release locks the caller already abandoned,
 * so cancellation is disarmed for the rest of *this* call. The flag rides the
 * Tower paths record because the lock waits read it without a port hop; what
 * contains it is the refusal exits above, which always delete it, plus the
 * per-call Tower instance (app/tower.js pathsFor returns a fresh record), so a
 * later call can never inherit the suppression.
 * @param {any} tower
 */
function suppressCancellationForCleanup(tower) {
  if (tower?.paths && typeof tower.paths === 'object') tower.paths.cancellationSuppressed = true
}
