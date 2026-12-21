// Scheduler tick and action-outcome services (#263, ADR 0018).
//
// The one execution authority for automatic advancement: a tick claims the
// state lock, reconciles durable execution rows with roster/attempt facts,
// evaluates the pure engine, persists the projection and pending intents
// ahead of acting, then (outside the lock) runs each action through the
// attached internal runtime (`tower.schedulerRuntime`, wired by the Host
// composition root) or through Tower's internal use cases directly. It never
// calls tower_script and never polls: ticks are triggered by state writes,
// worker settlement, plan revisions, human actions and the Host's bounded
// fallback timer. Re-running a tick on the same revision is idempotent: a
// pending intent blocks a second spawn for the same mission.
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
import { evaluateScheduler } from '../domain/plan/scheduler.js'
import { reconcileSchedulerDraft } from '../domain/plan/reconcile.js'
import { schedulerAttentionDraft } from '../domain/plan/review.js'
import { runPlanReviewRound } from './plan-review.js'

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
 * One idempotent scheduler tick.
 * @param {any} tower
 * @param {{ now?: number, runtime?: any, executeActions?: boolean, onlyReconcile?: boolean }} [options]
 */
export async function tickScheduler(tower, options = {}) {
  const config = tower.config ?? {}
  if (config.scheduler?.enabled === false) {
    return { skipped: 'scheduler-disabled', actions: [], changed: false, summary: 'scheduler.enabled is false; automatic advancement is off and direct manual paths remain available' }
  }
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  /** @type {any} */
  let phase = null
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!isPlainObject(state.plan)) {
      phase = { skipped: 'no-plan', actions: [], changed: false, summary: 'no plan revision exists; a legacy state is never auto-spawned by an upgrade' }
      return
    }
    const draft = structuredClone(state)
    ensurePlanState(draft, now)
    ensureSchedulerState(draft, now)
    syncPlanState(draft, now)
    const reconciled = reconcileSchedulerDraft(draft, { now, config })
    const gates = options.onlyReconcile === true ? {} : await evaluateGatesForTick(tower, draft.missions)
    const evaluated = evaluateScheduler(draft, { config, now, gates, attention: reconciled.attention })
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
    const changed = reconciled.changed || evaluated.changed || eventRows.length > 0
    if (!changed) {
      phase = { changed: false, actions: [], skipped: 'unchanged', planRevision: draft.plan.revision, stateRevision: draft.revision, summary: 'tick made no change; the same revision never spawns twice' }
      return
    }
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    const lines = [...reconciled.activity, ...evaluated.activity]
    for (const condition of allAttention) {
      if (String(condition.kind).startsWith('plan-review')) continue
      lines.push(`scheduler attention: ${condition.kind}${condition.missionId ? ` ${condition.missionId}` : ''} — ${condition.summary}`)
    }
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
    phase = {
      changed: true,
      actions: evaluated.actions,
      planRevision: draft.plan.revision,
      stateRevision: draft.revision,
      decision: evaluated.decision,
      attention: allAttention.map((condition) => ({ key: condition.key, kind: condition.kind, ...(condition.missionId ? { missionId: condition.missionId } : {}) })),
      summary: evaluated.decision?.summary ?? 'scheduler projection updated',
    }
  })
  if (!phase) return { skipped: 'error', actions: [], changed: false }
  if (phase.skipped === 'no-plan' || phase.actions.length === 0) {
    return { ...phase, executed: [] }
  }
  const shouldExecute = options.executeActions !== false
  const runtime = options.runtime ?? tower.schedulerRuntime ?? null
  /** @type {Array<Record<string, any>>} */
  const executed = []
  if (!shouldExecute) return { ...phase, executed }
  for (const action of phase.actions) {
    try {
      if (action.kind === 'spawn-worker' || action.kind === 'spawn-reviewer') {
        if (!runtime || typeof runtime.spawnScheduledAgent !== 'function') {
          executed.push({ actionId: action.actionId, ok: false, deferred: true, reason: 'no scheduler spawn runtime attached; the durable intent stays pending for a later tick' })
          continue
        }
        const outcome = await runtime.spawnScheduledAgent(tower, action)
        if (outcome?.deferred === true) {
          // No live owner session yet: the durable intent stays pending for the
          // next live turn (never recorded as a failure, never auto-resumed).
          executed.push({ actionId: action.actionId, ok: false, deferred: true, reason: outcome.reason ?? 'deferred' })
          continue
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
  }
  return { ...phase, executed }
}

/**
 * Record an action failure durably: close the pending intent and attempt row,
 * then park the mission or raise one attention condition. Never loops: the
 * scheduler will not re-issue the same action without a human resume/edit.
 * @param {any} tower
 * @param {{ actionId: string, error: any, now?: number }} input
 */
export async function recordSchedulerActionFailure(tower, input) {
  const actionId = typeof input?.actionId === 'string' ? input.actionId : ''
  if (actionId.length === 0) throw new TowerToolError('invalid-argument', 'recordSchedulerActionFailure requires actionId')
  const error = input.error
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : SCHEDULER_FAILURES.actionFailed
  const message = boundPlanText(String(error?.message ?? error ?? 'action failed').replace(/^\[tower:[^\]]+\]\s*/, '').replace(/\s+—\s+next:[\s\S]*$/, ''), 400)
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    if (!isPlainObject(draft.plan)) return { recorded: false, reason: 'no-plan' }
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
      summary = `scheduled reviewer for ${pending.missionId} could not start (${code}: ${message}); the mission stays completed and is not auto-respawned`
    } else if (pending.kind === 'merge') {
      kind = 'merge-failed'
      if (!Array.isArray(scheduler.holds)) scheduler.holds = []
      scheduler.holds.push({ missionId: pending.missionId, kind, reason: `${code}: ${message}`, at: now, planRevision: draft.plan.revision })
      if (scheduler.holds.length > 32) scheduler.holds.splice(0, scheduler.holds.length - 32)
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
