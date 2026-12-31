// Scheduler tick and action-outcome services (#263, ADR 0018).
//
// The one execution authority for automatic advancement: a tick claims the
// state lock, reconciles durable execution rows with roster/attempt/Host
// liveness facts, evaluates the pure engine, persists the projection and
// pending intents ahead of acting, then (outside the state lock) runs each
// action through the attached internal runtime (`tower.schedulerRuntime`,
// wired by the Host composition root) or through Tower's internal use cases
// directly. Before each side effect the action is re-claimed and revalidated
// under the state lock; the process-local plan action gate spans claim + side
// effect so in-process edits cannot race it. It never calls tower_script and
// never polls: ticks are triggered by state writes, worker settlement, plan
// revisions, human actions and the Host's bounded fallback timer. Re-running a
// tick on the same revision is idempotent: a pending intent blocks a second
// spawn for the same mission; cold-owner deferrals release the claim and are
// re-proposed on a later live tick under the same action id.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { appendAutomaticEventInState } from '../domain/automatic-events.js'
import { shapeFor } from '../domain/shapes/index.js'
import {
  ensurePlanState,
  ensureSchedulerState,
  syncPlanState,
  isPlainObject,
  boundPlanText,
} from '../domain/plan/state.js'
import { evaluateScheduler, scheduledActionBlocker } from '../domain/plan/scheduler.js'
import { reconcileSchedulerDraft, normalizeLivenessObservation, addSchedulerHold, LIVE_ROSTER } from '../domain/plan/reconcile.js'
import {
  PLAN_RECOVERY_SOURCE_CATALOG,
  normalizeRecoveryObservation,
  planRecoveryObservationTargets,
  recoveryObservationFromLiveness,
} from '../domain/plan/recovery.js'
import { schedulerAttentionDraft } from '../domain/plan/review.js'
import { settlePlanAttemptInState } from '../domain/plan/attempts.js'
import { appendScheduledPlanAttempt } from '../domain/plan/ownership.js'
import {
  appendMergeAuthorizationEvidence,
  evaluateAcceptanceEvidence,
  evaluateReviewEvidence,
} from '../domain/plan/evidence.js'
import { sanitizePlanAuditText } from '../domain/plan/audit-text.js'
import { runPlanReviewRound } from './plan-review.js'
import { withPlanActionGate } from './plan-action-gate.js'
import { archiveClosedPlanCycle, findCommittedCloseArchive, planCycleClosed, restoreClosedPlanAuthority } from './plan-cycle.js'
import { closePlanCycle } from '../domain/plan/cycle.js'
import { isWorkerRole, isReviewerRole } from '../domain/roles.js'

/** Internal scheduler action-failure codes recorded durably (data, never thrown tool codes). */
const SCHEDULER_FAILURES = Object.freeze({ gateError: 'gate-error', mergeGate: 'merge-gate', mergeUnavailable: 'merge-unavailable', actionFailed: 'action-failed' })

/**
 * Evaluate merge gates for completed missions in the draft (async, outside the
 * pure engine) so the projection can name exact blockers. Failures become an
 * explicit gate-error blocker, never a pass.
 * @param {any} tower
 * @param {any[]} missions
 */
async function evaluateGatesForTick(tower, missions) {
  /** @type {Record<string, { ok: boolean, blockers: Array<{ code: string, detail?: string }> }>} */
  const gates = {}
  if (typeof tower.evaluateGate !== 'function') return gates
  for (const mission of missions) {
    if (!mission || mission.status !== 'completed') continue
    let shape
    try {
      shape = shapeFor(mission.kind)
    } catch {
      continue
    }
    if (shape.canMerge === false) continue
    try {
      const result = await tower.evaluateGate({ missionId: mission.id, action: 'merge' })
      const blockers = Array.isArray(result?.blockers) ? result.blockers.map((entry) => ({ code: String(entry.code ?? 'blocker'), detail: typeof entry.detail === 'string' ? entry.detail : undefined })) : []
      gates[mission.id] = { ok: result?.ok === true && blockers.length === 0, blockers }
    } catch (error) {
      gates[mission.id] = { ok: false, blockers: [{ code: SCHEDULER_FAILURES.gateError, detail: String(error?.message ?? error).slice(0, 300) }] }
    }
  }
  return gates
}

/**
 * Obtain one explicit liveness observation for the agents tracked by this
 * draft. The Host runtime owns the actual registry lookup; when no observer is
 * attached or it fails, the observation is unavailable/unreadable (unknown),
 * never treated as proof of life.
 * @param {any} tower
 * @param {any} runtime
 * @param {any} draft
 * @param {number} now
 * @param {any} override
 */
async function observeLiveness(tower, runtime, draft, now, override) {
  if (override !== undefined) return normalizeLivenessObservation(override)
  const observer = runtime && typeof runtime.observeAgentLiveness === 'function' ? runtime.observeAgentLiveness : null
  if (!observer) return { status: 'unavailable', reason: 'liveness-observer-unavailable', checkedAt: now, agents: {} }
  const ids = new Set()
  for (const run of Array.isArray(draft.scheduler?.running) ? draft.scheduler.running : []) {
    if (run && typeof run.agentId === 'string' && run.agentId.length > 0) ids.add(run.agentId)
  }
  for (const row of Array.isArray(draft.roster) ? draft.roster : []) {
    if (!row || typeof row.agentId !== 'string' || row.agentId.length === 0) continue
    if ((isWorkerRole(row.role) || isReviewerRole(row.role)) && LIVE_ROSTER(draft, row)) ids.add(row.agentId)
  }
  // #451: durable active plan attempts are probed by their recorded runtime
  // identity even when a derived roster row is missing/inactive after restart.
  for (const attempt of Array.isArray(draft.plan?.attemptLog) ? draft.plan.attemptLog : []) {
    if (!attempt || attempt.state !== 'active') continue
    const agentId = attempt.runtimeRefs?.agentId
    if (typeof agentId === 'string' && agentId.length > 0 && agentId !== 'unknown') ids.add(agentId)
  }
  try {
    const raw = await observer.call(runtime, tower, [...ids])
    return normalizeLivenessObservation(raw)
  } catch (error) {
    return { status: 'unreadable', reason: boundPlanText(String(error?.message ?? error), 160), checkedAt: now, agents: {} }
  }
}

/**
 * Obtain one fresh recovery observation (#451) for the durable active plan
 * attempts in this draft. The Host runtime owns the bounded catalog read; a
 * missing observer, thrown read, invalid result, unavailable/unreadable
 * registry or an empty/non-authoritative catalog is explicit `unknown`, never
 * a gone/dead/stopped determination.
 * @param {any} tower
 * @param {any} runtime
 * @param {any} draft
 * @param {number} now
 * @param {any} override
 * @param {any} liveness already-normalized registry liveness for the fallback path
 */
async function observeRecovery(tower, runtime, draft, now, override, liveness) {
  if (override !== undefined) return normalizeRecoveryObservation(override)
  const targets = planRecoveryObservationTargets(draft)
  if (runtime && typeof runtime.observePlanRecovery === 'function') {
    try {
      return normalizeRecoveryObservation(await runtime.observePlanRecovery(tower, targets, { now }))
    } catch {
      return normalizeRecoveryObservation({
        source: PLAN_RECOVERY_SOURCE_CATALOG,
        status: 'unreadable',
        reason: 'recovery-observer-threw',
        observedAt: now,
        checkedAt: now,
        attempts: {},
      })
    }
  }
  return recoveryObservationFromLiveness(liveness, targets, { now })
}

/**
 * One idempotent scheduler tick.
 * @param {any} tower
 * @param {{ now?: number, runtime?: any, executeActions?: boolean, onlyReconcile?: boolean, liveness?: any, recoveryObservation?: any }} [options]
 */
export async function tickScheduler(tower, options = {}) {
  const config = tower.config ?? {}
  if (config.scheduler?.enabled === false) {
    return { skipped: 'scheduler-disabled', actions: [], changed: false, summary: 'scheduler.enabled is false; automatic advancement is off and direct manual paths remain available' }
  }
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const runtime = options.runtime ?? tower.schedulerRuntime ?? null
  /** @type {any} */
  let phase = null
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!isPlainObject(state.plan)) {
      phase = { skipped: 'no-plan', actions: [], changed: false, summary: 'no plan revision exists; a legacy state is never auto-spawned by an upgrade' }
      return
    }
    // #453: a closed cycle keeps only the compact archive pointer hot. The
    // authority lives in the verified archive and is reloaded by the legal
    // extension/mutation paths; automatic reconciliation never reads or writes
    // the stripped hot plan. A closed tick is a strict no-op.
    if (planCycleClosed(state)) {
      phase = { skipped: 'plan-cycle-closed', actions: [], changed: false, planRevision: state.plan.revision, stateRevision: state.revision, summary: 'plan campaign cycle is closed and archived; automatic scheduling resumes only after a legal extension reopens it' }
      return
    }
    // #453 crash recovery: the closing phase persisted the reconciled hot
    // authority BEFORE writing the archive. If the archive then committed and
    // the process died before the compact state write, the committed hot
    // snapshot is provably the archive's exact authority: adopt the validated
    // document and compact now instead of re-running observation reconciliation
    // that would derive different timestamps. No record is added, dropped or
    // rewritten; the archive bytes are never touched.
    const committedClose = await findCommittedCloseArchive(tower, state)
    if (committedClose) {
      const recovered = structuredClone(state)
      closePlanCycle(recovered.plan, {
        document: committedClose.document,
        openedAt: isPlainObject(recovered.plan.cycle) && Number.isFinite(recovered.plan.cycle.openedAt)
          ? recovered.plan.cycle.openedAt
          : Number.isFinite(recovered.scheduler?.workflow?.startedAt)
            ? recovered.scheduler.workflow.startedAt
            : now,
      })
      recovered.revision = (Number.isInteger(recovered.revision) ? recovered.revision : 0) + 1
      recovered.updatedAt = now
      validateState(recovered, tower.paths.state)
      await tower.writeState(recovered, held)
      phase = {
        changed: true,
        actions: [],
        planRevision: recovered.plan.revision,
        stateRevision: recovered.revision,
        planCycleArchive: { archived: true, archiveId: committedClose.document.archiveId, replay: true, adopted: true },
        decision: isPlainObject(state.scheduler?.lastDecision) ? structuredClone(state.scheduler.lastDecision) : null,
        attention: [],
        summary: 'adopted the committed plan cycle archive and compacted hot authority after restart',
      }
      return
    }
    const explicitMerge = (Array.isArray(state.jobs) ? state.jobs : []).find((job) => job && job.kind === 'merge' && job.status === 'running')
    if (explicitMerge) {
      phase = { skipped: 'merge-job-running', actions: [], changed: false, planRevision: state.plan.revision, stateRevision: state.revision, summary: `explicit merge job ${String(explicitMerge.id ?? '')} is in flight; automatic scheduler waits for its settlement` }
      return
    }
    const draft = structuredClone(state)
    ensurePlanState(draft, now)
    ensureSchedulerState(draft, now)
    syncPlanState(draft, now)
    const liveness = await observeLiveness(tower, runtime, draft, now, options.liveness)
    const recoveryObservation = await observeRecovery(tower, runtime, draft, now, options.recoveryObservation, liveness)
    const reconciled = reconcileSchedulerDraft(draft, { now, config, liveness, recoveryObservation })
    const gates = options.onlyReconcile === true ? {} : await evaluateGatesForTick(tower, draft.missions)
    const evaluated = evaluateScheduler(draft, { config, now, gates, attention: reconciled.attention, liveness })
    // evaluateScheduler returns the newly emitted conditions (reconcile ones
    // already included), so emit exactly one notice per condition.
    const allAttention = evaluated.attention
    /** @type {Record<string, any>[]} */
    const eventRows = []
    for (const condition of allAttention) {
      try {
        const descriptor = schedulerAttentionDraft(draft, {
          key: condition.key,
          kind: condition.kind,
          missionId: condition.missionId,
          revision: draft.plan.revision,
          summary: condition.summary,
        })
        if (descriptor) {
          const appended = appendAutomaticEventInState(draft, descriptor, now)
          if (appended.created) eventRows.push(appended.event)
        }
      } catch {
        // Automatic notices are projected from already-durable conditions.
      }
    }
    // #453: the existing campaign lifecycle closes the cycle when the workflow
    // reaches `completed`. Reconciliation authority writes (settlement and
    // recovery timestamps) are first committed to state.json while authority
    // is still hot; the complete authoritative ledger is then archived from
    // that committed snapshot and only the compact pointer remains hot.
    // Archive failure leaves complete authority hot; a committed archive whose
    // compact write crashed is adopted on retry without re-deriving history.
    const planCycleArchive = await archiveClosedPlanCycle(tower, draft, { now, committedState: state, held })
    // The workflow lifecycle transition itself is a durable change even when
    // the tick changes no scheduler projection (for example the final node was
    // merged by another path). This also persists `completed` with complete hot
    // authority when the archive write fails, so a later tick can retry.
    const workflowBefore = isPlainObject(state.scheduler?.workflow) ? state.scheduler.workflow : null
    const workflowAfter = isPlainObject(draft.scheduler?.workflow) ? draft.scheduler.workflow : null
    const workflowChanged = JSON.stringify(workflowBefore) !== JSON.stringify(workflowAfter)
    const changed = reconciled.changed || evaluated.changed || eventRows.length > 0 || workflowChanged || planCycleArchive.archived === true || planCycleArchive.phaseCommitted === true
    if (!changed) {
      phase = { changed: false, actions: [], skipped: 'unchanged', planRevision: draft.plan.revision, stateRevision: draft.revision, summary: 'tick made no change; the same revision never spawns twice', ...(planCycleArchive.error ? { planCycleArchiveError: planCycleArchive.error } : {}) }
      return
    }
    const lines = [...reconciled.activity, ...evaluated.activity]
    for (const condition of allAttention) {
      if (String(condition.kind).startsWith('plan-review')) continue
      lines.push(`scheduler attention: ${condition.kind}${condition.missionId ? ` ${condition.missionId}` : ''} — ${condition.summary}`)
    }
    const appendTickActivity = async () => {
      if (lines.length > 0 || evaluated.changed) {
        const text = lines.length > 0 ? lines.join('; ') : `scheduler tick: ${evaluated.decision?.summary ?? 'projection updated'}`
        await tower.appendActivity({
          at: now,
          type: 'scheduler',
          planRevision: draft.plan.revision,
          text: boundPlanText(text, 1000),
          ...(eventRows.length > 0 ? { eventIds: eventRows.map((row) => row.id) } : {}),
        })
      }
    }
    if (planCycleArchive.phaseCommitted === true && planCycleArchive.archived !== true) {
      // The reconciled pre-close phase already persisted this exact draft;
      // only the archive write failed. Do not write the same revision twice.
      await appendTickActivity()
      phase = {
        changed: true,
        actions: evaluated.actions,
        planRevision: draft.plan.revision,
        stateRevision: draft.revision,
        ...(planCycleArchive.error ? { planCycleArchiveError: planCycleArchive.error } : {}),
        decision: evaluated.decision,
        attention: allAttention.map((condition) => ({ key: condition.key, kind: condition.kind, ...(condition.missionId ? { missionId: condition.missionId } : {}) })),
        summary: evaluated.decision?.summary ?? 'scheduler projection updated',
      }
      return
    }
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await appendTickActivity()
    phase = {
      changed: true,
      actions: evaluated.actions,
      planRevision: draft.plan.revision,
      stateRevision: draft.revision,
      ...(planCycleArchive.archived ? { planCycleArchive: { archived: true, archiveId: planCycleArchive.archiveId, replay: planCycleArchive.replay === true, ...(planCycleArchive.promoted === true ? { promoted: true } : {}), ...(planCycleArchive.phaseCommitted === true ? { phaseCommitted: true } : {}) } } : {}),
      ...(planCycleArchive.error ? { planCycleArchiveError: planCycleArchive.error } : {}),
      decision: evaluated.decision,
      attention: allAttention.map((condition) => ({ key: condition.key, kind: condition.kind, ...(condition.missionId ? { missionId: condition.missionId } : {}) })),
      summary: evaluated.decision?.summary ?? 'scheduler projection updated',
    }
  })
  if (!phase) return { skipped: 'error', actions: [], changed: false }
  if (phase.skipped === 'no-plan' || phase.actions.length === 0) {
    return { ...phase, executed: [] }
  }
  if (options.executeActions === false) return { ...phase, executed: [] }
  const executed = await executeScheduledActions(tower, phase.actions, { now, runtime })
  return { ...phase, executed }
}

/**
 * Execute actions returned by one tick phase: each action is first revalidated
 * and claimed under the state lock; only a still-valid action reaches the
 * internal runtime. Exposed for deterministic race tests and the single tick
 * authority above.
 * @param {any} tower
 * @param {Array<Record<string, any>>} actions
 * @param {{ now?: number, runtime?: any }} [options]
 */
export async function executeScheduledActions(tower, actions, options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const runtime = options.runtime ?? tower.schedulerRuntime ?? null
  /** @type {Array<Record<string, any>>} */
  const executed = []
  for (const action of Array.isArray(actions) ? actions : []) {
    // Hold the repository action gate across claim + side effect + outcome
    // write. In-process plan/scheduler mutations acquire the same gate, so a
    // concurrent edit either commits before the claim (stale action cancelled
    // with no runtime call) or waits until the side effect finishes.
    await withPlanActionGate(tower, async () => {
      try {
        const claim = await claimScheduledAction(tower, action, { now })
        if (claim.ok !== true) {
          executed.push({ actionId: action.actionId, ok: false, stale: true, superseded: true, reason: claim.reason ?? 'precondition-no-longer-holds' })
          return
        }
        if (action.kind === 'spawn-worker' || action.kind === 'spawn-reviewer') {
          if (!runtime || typeof runtime.spawnScheduledAgent !== 'function') {
            await releaseScheduledActionClaim(tower, action.actionId, now)
            executed.push({ actionId: action.actionId, ok: false, deferred: true, reason: 'no scheduler spawn runtime attached; the durable intent stays pending for a later tick' })
            return
          }
          const outcome = await runtime.spawnScheduledAgent(tower, {
            ...action,
            // F364-5: a legacy/unbound reviewer launch (no durable worker
            // attempt to examine) mints no plan attempt, so it also carries no
            // fabricated attemptId; the existing action id stays its token.
            ...(typeof claim.attemptId === 'string' ? { attemptId: claim.attemptId } : {}),
            planRevision: claim.planRevision,
            ...(claim.inputDigest ? { inputDigest: claim.inputDigest } : {}),
            ...(claim.inputSnapshot ? { inputSnapshot: claim.inputSnapshot } : {}),
          })
          if (outcome?.deferred === true) {
            // No live owner session yet: release the claim and keep the durable
            // intent pending for the next live tick (never a failure/crash).
            await releaseScheduledActionClaim(tower, action.actionId, now)
            executed.push({ actionId: action.actionId, ok: false, deferred: true, reason: outcome.reason ?? 'deferred' })
            return
          }
          executed.push({ actionId: action.actionId, ok: outcome?.ok !== false, ...(outcome?.ok === false ? { error: outcome.error ?? 'spawn refused' } : {}) })
          if (outcome?.ok === false) await recordSchedulerActionFailure(tower, { actionId: action.actionId, error: outcome.error ?? new Error('spawn refused'), now })
        } else if (action.kind === 'merge') {
          let outcome
          if (runtime && typeof runtime.mergeScheduledAction === 'function') outcome = await runtime.mergeScheduledAction(tower, action)
          else if (typeof tower.merge === 'function') {
            const result = await tower.merge({ missionId: action.missionId })
            outcome = result && result.ok === false ? { ok: false, error: { code: SCHEDULER_FAILURES.mergeGate, message: Array.isArray(result.blockers) && result.blockers.length > 0 ? result.blockers.map((entry) => `${entry.code}: ${entry.detail ?? ''}`).join('; ') : String(result.error ?? result.message ?? 'merge refused') } } : { ok: true, result }
          } else outcome = { ok: false, error: { code: SCHEDULER_FAILURES.mergeUnavailable, message: 'no merge service is available' } }
          executed.push({ actionId: action.actionId, ok: outcome?.ok !== false, ...(outcome?.ok === false ? { error: outcome.error } : {}) })
          if (outcome?.ok === false) await recordSchedulerActionFailure(tower, { actionId: action.actionId, error: outcome.error ?? new Error('merge refused'), now })
        }
      } catch (error) {
        executed.push({ actionId: action.actionId, ok: false, error: String(error?.message ?? error) })
        await recordSchedulerActionFailure(tower, { actionId: action.actionId, error, now })
      }
    })
  }
  return executed
}

/**
 * Release an unexecuted deferred claim so the durable intent can be retried by
 * a later live tick. Writes no failure/death and does not consume grace as a
 * crash: `deferredAt` is the timestamp of the most recent cold-owner deferral.
 * @param {any} tower
 * @param {string} actionId
 * @param {number} now
 */
async function releaseScheduledActionClaim(tower, actionId, now) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const pending = Array.isArray(state.scheduler?.pending) ? state.scheduler.pending.find((entry) => entry && entry.actionId === actionId) : null
    if (!pending) return false
    delete pending.claimedAt
    pending.deferredAt = now
    const attempt = Array.isArray(state.scheduler.attempts) ? state.scheduler.attempts.find((entry) => entry && entry.attemptId === actionId) : null
    if (attempt) delete attempt.claimedAt
    const run = Array.isArray(state.scheduler.running) ? state.scheduler.running.find((entry) => entry && (entry.actionId === actionId || entry.attemptId === actionId)) : null
    if (run) delete run.claimedAt
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return true
  })
}

/**
 * Revalidate and claim one scheduled action under the state lock immediately
 * before its side effect. On success the intent is marked `claimedAt`; on a
 * stale precondition the pending intent is cancelled with no retry and no
 * spawn/review/merge call is made. The caller must not execute on `ok:false`.
 * @param {any} tower
 * @param {Record<string, any>} action
 * @param {{ now?: number }} [options]
 */
export async function claimScheduledAction(tower, action, options = {}) {
  const now = Number.isFinite(options?.now) ? Number(options.now) : Date.now()
  const actionId = typeof action?.actionId === 'string' ? action.actionId : ''
  /** @type {any} */
  let result = null
  /** @type {string|null} */
  let staleText = null
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: a pending claim/rollback may append a scheduled plan attempt or
    // settle one. A closed cycle reloads its complete archived authority under
    // the state lock first; a pure refusal writes nothing and leaves the
    // compact closed pointer on disk untouched.
    await restoreClosedPlanAuthority(tower, state, { now })
    const pending = Array.isArray(state.scheduler?.pending) ? state.scheduler.pending.find((entry) => entry && entry.actionId === actionId) : null
    const blocker = scheduledActionBlocker(state, action, tower.config ?? {})
    if (blocker) {
      if (!pending) {
        result = { ok: false, stale: true, reason: blocker, actionId, changed: false }
        return
      }
      if (pending.claimedAt === undefined) {
        state.scheduler.pending = state.scheduler.pending.filter((entry) => entry && entry.actionId !== actionId)
        const attempt = Array.isArray(state.scheduler.attempts) ? state.scheduler.attempts.find((entry) => entry && entry.attemptId === actionId) : null
        if (attempt && (attempt.state === 'pending' || attempt.state === 'started')) {
          attempt.state = 'cancelled'
          attempt.endedAt = now
          attempt.cause = 'superseded'
          attempt.detail = boundPlanText(blocker, 300)
        }
        state.scheduler.running = (Array.isArray(state.scheduler.running) ? state.scheduler.running : []).filter((run) => run && run.actionId !== actionId && run.attemptId !== actionId)
        // #445: a deferred/claimed durable attempt that is superseded before
        // any side effect becomes terminal cancelled exactly once; no Host call
        // occurs for it and its frozen input remains historical.
        settlePlanAttemptInState(state, {
          actionId,
          missionId: pending.missionId,
          ...(pending.role ? { role: pending.role } : {}),
          outcome: 'cancelled',
          at: now,
          detail: `superseded before side effect: ${blocker}`,
        })
        state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        staleText = `scheduler action ${actionId} for ${pending.missionId} superseded before side effect: ${blocker}; no retry`
        result = { ok: false, stale: true, reason: blocker, actionId, missionId: pending.missionId, superseded: true, revision: state.revision }
        return
      }
      result = { ok: false, stale: true, reason: blocker === 'already-claimed' ? 'already-claimed' : blocker, actionId, changed: false }
      return
    }
    if (!pending) {
      result = { ok: false, stale: true, reason: 'pending-intent-missing', actionId, changed: false }
      return
    }
    // #445: write-ahead durable attempt for every scheduler-launched worker,
    // reviewer or survey execution in the SAME state transaction as the claim,
    // strictly before any runtime/Host side effect. Re-claiming the same launch
    // reuses the existing attempt id instead of minting a second one. A
    // reviewer launch is only recorded when the node already has a durable
    // scheduler worker attempt to examine; a legacy/manual-completed node with
    // none stays on the legacy unbound review path and mints no reviewer
    // attempt (appendScheduledPlanAttempt returns no attempt for it).
    let planAttempt = null
    if (pending.kind === 'spawn-worker' || pending.kind === 'spawn-reviewer') {
      planAttempt = appendScheduledPlanAttempt(state, {
        actionId,
        missionId: pending.missionId,
        role: pending.role,
        requestedAt: pending.createdAt,
      }, now).attempt
    } else if (pending.kind === 'merge') {
      // #445: authorization evidence recorded before the merge side effect,
      // bound to the reviewed/merged commit and current worker attempt tuple.
      const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === pending.missionId)
      if (mission) {
        const evidence = evaluateReviewEvidence(state, mission, mission.worktree?.branch ?? null)
        let reviewedCommit = evidence.applicable && evidence.coversCurrentInput && evidence.review ? evidence.review.reviewedCommit : null
        let reviewId = reviewedCommit && evidence.review ? evidence.review.id : undefined
        if (!reviewedCommit && shapeFor(mission.kind).fields.acceptance) {
          const acceptance = evaluateAcceptanceEvidence(state, mission)
          if (acceptance.mode === 'bound' && acceptance.applicable && acceptance.acceptance) {
            reviewedCommit = acceptance.acceptance.tip
            reviewId = undefined
          }
        }
        if (reviewedCommit && typeof reviewedCommit === 'string' && reviewedCommit.length > 0) {
          appendMergeAuthorizationEvidence(state, mission, {
            at: now,
            reviewedCommit,
            source: 'scheduler',
            actionId,
            ...(reviewId ? { reviewId } : {}),
          })
        }
      }
    }
    pending.claimedAt = now
    const attempt = Array.isArray(state.scheduler.attempts) ? state.scheduler.attempts.find((entry) => entry && entry.attemptId === actionId) : null
    if (attempt) {
      attempt.claimedAt = now
      if (planAttempt) attempt.planAttemptId = planAttempt.attemptId
    }
    const run = Array.isArray(state.scheduler.running) ? state.scheduler.running.find((entry) => entry && (entry.actionId === actionId || entry.attemptId === actionId)) : null
    if (run) {
      run.claimedAt = now
      if (planAttempt) run.planAttemptId = planAttempt.attemptId
    }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    result = {
      ok: true,
      actionId,
      missionId: pending.missionId,
      kind: pending.kind,
      claimedAt: now,
      revision: state.revision,
      planRevision: planAttempt ? planAttempt.planRevision : pending.planRevision,
      ...(planAttempt ? { attemptId: planAttempt.attemptId, inputDigest: planAttempt.inputDigest, inputSnapshot: planAttempt.inputSnapshot } : {}),
    }
  })
  if (staleText) {
    try {
      await tower.appendActivity({ at: now, type: 'scheduler', planRevision: action?.planRevision ?? 0, text: boundPlanText(staleText, 600) })
    } catch { /* activity is advisory */ }
  }
  return result
}

/**
 * Record an action failure durably: close the pending intent and attempt row,
 * then park the mission or raise one attention condition. Reviewer spawn
 * failures write a durable mission hold blocking reviewer respawn and merge
 * until an explicit human/tower resume or edit; workers are paused and merges
 * held. Never loops: the scheduler will not re-issue the same action without a
 * human resume/edit.
 * @param {any} tower
 * @param {{ actionId: string, error: any, now?: number }} input
 */
export async function recordSchedulerActionFailure(tower, input) {
  const actionId = typeof input?.actionId === 'string' ? input.actionId : ''
  if (actionId.length === 0) throw new TowerToolError('invalid-argument', 'recordSchedulerActionFailure requires actionId')
  const error = input.error
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : SCHEDULER_FAILURES.actionFailed
  const message = sanitizePlanAuditText(boundPlanText(String(error?.message ?? error ?? 'action failed').replace(/^\[tower:[^\]]+\]\s*/, '').replace(/\s+—\s+next:[\s\S]*$/, ''), 400), 400)
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    if (!isPlainObject(draft.plan)) return { recorded: false, reason: 'no-plan' }
    // #453: failure settlement appends to the authoritative attempt ledger, so
    // a closed cycle reloads its archived authority under this lock first.
    await restoreClosedPlanAuthority(tower, draft, { now })
    const scheduler = ensureSchedulerState(draft, now)
    const pending = scheduler.pending.find((entry) => entry.actionId === actionId)
    if (!pending) return { recorded: false, reason: 'unknown-or-settled-action', actionId }
    scheduler.pending = scheduler.pending.filter((entry) => entry.actionId !== actionId)
    // The placeholder run created with the intent ends with this failure; a
    // later tick must not reconcile it a second time as an unobserved death.
    scheduler.running = (Array.isArray(scheduler.running) ? scheduler.running : []).filter((run) => run && run.actionId !== actionId && run.attemptId !== actionId)
    const attempt = Array.isArray(scheduler.attempts) ? scheduler.attempts.find((entry) => entry.attemptId === actionId) : null
    if (attempt) {
      attempt.state = pending.kind === 'merge' ? 'failed' : 'failed'
      attempt.endedAt = now
      attempt.cause = code
      attempt.detail = message
    }
    // #445: retain the attempt id and frozen revision on failure; the first
    // terminal write wins and a later reconcile sees an already-terminal record.
    settlePlanAttemptInState(draft, {
      actionId,
      missionId: pending.missionId,
      ...(pending.role ? { role: pending.role } : {}),
      outcome: 'failed',
      at: now,
      detail: message,
      code,
      dispatchOutcome: 'failed',
    })
    const mission = draft.missions.find((entry) => entry.id === pending.missionId)
    let kind = 'action-failed'
    let summary = `${pending.kind} for ${pending.missionId} failed (${code}): ${message}`
    if (pending.kind === 'spawn-worker') {
      kind = 'spawn-failed'
      if (mission && mission.status === 'planned') {
        mission.status = 'paused'
        mission.pauseCause = 'failure'
        mission.updatedAt = now
      }
      summary = `scheduled worker for ${mission?.id ?? pending.missionId} could not start (${code}: ${message}); the node is paused and needs human resume — no silent retry`
    } else if (pending.kind === 'spawn-reviewer') {
      kind = 'reviewer-spawn-failed'
      const hold = addSchedulerHold(scheduler, { missionId: pending.missionId, kind, reason: `${code}: ${message}`, at: now, planRevision: draft.plan.revision, digest: draft.plan.digest, missionUpdatedAt: mission?.updatedAt })
      summary = `scheduled reviewer for ${pending.missionId} could not start (${code}: ${message}); reviewer respawn and merge are held until an explicit human/tower resume or edit`
      void hold
    } else if (pending.kind === 'merge') {
      kind = 'merge-failed'
      addSchedulerHold(scheduler, { missionId: pending.missionId, kind, reason: `${code}: ${message}`, at: now, planRevision: draft.plan.revision, digest: draft.plan.digest, missionUpdatedAt: mission?.updatedAt })
      summary = `scheduled merge for ${pending.missionId} was refused (${code}: ${message}); the gate was not bypassed and the mission is held for human action`
    }
    const key = `${kind}:${pending.missionId}:${actionId}`
    if (!Array.isArray(scheduler.needsHuman)) scheduler.needsHuman = []
    if (!Array.isArray(scheduler.attentionKeys)) scheduler.attentionKeys = []
    if (!scheduler.needsHuman.some((entry) => entry.key === key)) {
      scheduler.needsHuman.push({ id: `nh-${scheduler.needsHuman.length + 1}-${kind}`, key, kind, missionId: pending.missionId, reason: summary, at: now, planRevision: draft.plan.revision, resolved: false })
      if (scheduler.needsHuman.length > 50) scheduler.needsHuman.splice(0, scheduler.needsHuman.length - 50)
    }
    let eventRow = null
    if (!scheduler.attentionKeys.includes(key)) {
      scheduler.attentionKeys.push(key)
      if (scheduler.attentionKeys.length > 100) scheduler.attentionKeys.splice(0, scheduler.attentionKeys.length - 100)
      try {
        const descriptor = schedulerAttentionDraft(draft, { key, kind, missionId: pending.missionId, revision: draft.plan.revision, summary })
        if (descriptor) {
          const appended = appendAutomaticEventInState(draft, descriptor, now)
          if (appended.created) eventRow = appended.event
        }
      } catch { /* notice projection is best effort */ }
    }
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await tower.appendActivity({ at: now, type: 'scheduler', planRevision: draft.plan.revision, text: `scheduler ${kind}: ${summary}`, ...(eventRow ? { eventId: eventRow.id } : {}) })
    return { recorded: true, actionId, kind, missionId: pending.missionId, summary, revision: draft.revision }
  })
}

/**
 * Resolve the plan-review loop after a new revision was written: run one
 * reviewer round when pending, or resume after a human revise armed a new
 * round. Exposed for the Host runtime loop and deterministic tests.
 * @param {any} tower
 * @param {{ now?: number, timeoutMs?: number, runner?: Function }} [options]
 */
export async function advancePlanReview(tower, options = {}) {
  return runPlanReviewRound(tower, options)
}
