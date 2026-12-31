// Plan revision / hot-edit / scheduler control use cases (#263, #267, ADR 0018/0021).
//
// One execution seam for plan mutations: the facade (`host/facade-runtime.js`)
// calls these internal app services; the scheduler and plan-review engine call
// the same functions directly and never go through tower_script. Each mutation
// takes the repository state lock, validates one atomic transaction, persists
// with a single state.revision bump and emits `tower.plan.revised`.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { withPlanActionGate } from './plan-action-gate.js'
import { hydrateClosedPlanForRead, restoreClosedPlanAuthority } from './plan-cycle.js'
import { validateState } from '../domain/state.js'
import { sanitizePlanAuditText } from '../domain/plan/audit-text.js'
import { applyHotEdit } from '../domain/plan/edit.js'
import { appendPlanRevision, canonicalPlanSnapshot } from '../domain/plan/revisions.js'
import { ensurePlanAttemptLedger } from '../domain/plan/attempts.js'
import { ensurePlanEvidenceLedger } from '../domain/plan/evidence.js'
import { isTowerRole } from '../domain/roles.js'
import {
  ensurePlanState,
  ensureSchedulerState,
  syncPlanState,
  planReadView,
  isPlainObject,
  boundPlanText,
  projectPlanReviewForReader,
  projectPlanSchedulerRow,
} from '../domain/plan/state.js'
import {
  planAutoReviewEnabled,
  planReviewLimits,
  planReviewProjection,
  exhaustedPlanReviewState,
} from '../domain/plan/review.js'

/** @param {any} tower @param {Record<string, any>} state */
async function archivedIdsFor(tower, state) {
  try {
    const archive = await tower.archiveIndex()
    if (archive?.ok && Array.isArray(archive.missions)) {
      return archive.missions.map((entry) => entry.id).filter((id) => typeof id === 'string')
    }
  } catch {
    // advisory: archived ids only widen the known dependency/id set
  }
  return []
}

/**
 * Arm (or disarm) plan auto-review for the current revision on a state draft.
 * With auto review off only the inert `off` marker is written (no behaviour
 * change). With it on, the new revision starts `pending` at `round`.
 * @param {Record<string, any>} draft
 * @param {{ now: number, config: any, round?: number, humanOpinion?: string, previousFindings?: string[], previousSuggestions?: string[] }} input
 */
export function armPlanReview(draft, input) {
  const plan = ensurePlanState(draft, input.now)
  if (!planAutoReviewEnabled(input.config)) {
    plan.review = { revision: plan.revision, status: 'off', round: null }
    return plan.review
  }
  const limits = planReviewLimits(input.config)
  const round = Number.isInteger(input.round) && Number(input.round) >= 1 ? Math.min(limits.maxRounds, Number(input.round)) : 1
  /** @type {Record<string, any>} */
  const review = {
    revision: plan.revision,
    status: 'pending',
    round,
    pendingSince: input.now,
    startedAt: null,
    digest: plan.digest,
    reviewerPreset: limits.reviewerPreset,
    reviewerModel: limits.reviewerModel,
  }
  const opinion = typeof input.humanOpinion === 'string' ? sanitizePlanAuditText(input.humanOpinion.trim(), 2000) : ''
  if (opinion.length > 0) review.humanOpinion = opinion
  if (Array.isArray(input.previousFindings) && input.previousFindings.length > 0) review.previousFindings = input.previousFindings.slice(0, 20).map((item) => boundPlanText(String(item), 500))
  if (Array.isArray(input.previousSuggestions) && input.previousSuggestions.length > 0) review.previousSuggestions = input.previousSuggestions.slice(0, 20).map((item) => boundPlanText(String(item), 500))
  plan.review = review
  return plan.review
}

/**
 * Apply a newly created plan revision (`mission.plan`) to the state draft.
 * Called by app/plan.js before persistence. Returns the new plan revision.
 * @param {Record<string, any>} state
 * @param {{ now: number, config: any, actor?: any, created?: any[] }} input
 */
export function registerCreatedPlan(state, input) {
  const config = input.config ?? {}
  const now = input.now
  const plan = ensurePlanState(state, now)
  plan.revision += 1
  syncPlanState(state, now)
  // #444: the initial real plan records revision 1 with its complete canonical
  // snapshot in this same durable transaction, before any worker can be
  // scheduled. An existing legacy plan starts its ledger at its next revision.
  const snapshot = canonicalPlanSnapshot(state)
  const createdIds = new Set((Array.isArray(input.created) ? input.created : []).map((mission) => mission?.id).filter((id) => typeof id === 'string'))
  const plannedNodes = createdIds.size > 0 ? snapshot.nodes.filter((node) => createdIds.has(node.id)) : snapshot.nodes
  appendPlanRevision(state, {
    revision: plan.revision,
    previousRevision: plan.revision - 1,
    operations: [{ op: 'plan', missions: plannedNodes }],
    actor: input.actor,
    at: now,
  })
  // #445: new plan cycles start empty authoritative attempt/evidence ledgers
  // (legacy states omit them and remain readable without invented history).
  ensurePlanAttemptLedger(plan)
  ensurePlanEvidenceLedger(plan)
  const scheduler = ensureSchedulerState(state, now)
  const wf = scheduler.workflow
  if (wf.status === 'idle' || wf.status === 'completed') {
    wf.status = 'active'
    wf.startedAt = wf.startedAt ?? now
    wf.completedAt = null
    wf.campaignRevision = plan.revision
    wf.pausedAt = null
    wf.pauseReason = null
  }
  armPlanReview(state, { now, config, round: 1 })
  plan.digest = plan.digest
  return plan.revision
}

/**
 * Emit the durable plan-revision facts after a plan write committed. Best
 * effort: events describe a fact that is already durable.
 * @param {any} tower
 * @param {Record<string, any>} committed the persisted draft
 * @param {{ planRevision: number, now: number, operations?: string[], summary?: string, source: string }} input
 */
export async function emitPlanRevised(tower, committed, input) {
  try {
    const events = tower.deps?.events
    if (events && typeof events.emit === 'function') {
      events.emit('tower.plan.revised', {
        planRevision: input.planRevision,
        revision: committed.revision,
        source: input.source,
        operations: input.operations ?? [],
        at: input.now,
      })
    }
  } catch {
    // events are an observation channel; the durable state is authoritative
  }
}

/**
 * Merged plan-review observability: durable per-revision record fields plus the
 * computed enabled/stale/waiting projection (doctor/planDag/schedulerStatus).
 * @param {Record<string, any>} state
 * @param {any} config
 */
function planReviewView(state, config) {
  return { ...(isPlainObject(state?.plan?.review) ? state.plan.review : {}), ...planReviewProjection(state, config) }
}

/** @param {any} tower */
function planReadNow(tower) {
  const clock = tower?.deps?.clock
  if (clock && typeof clock.now === 'function') {
    const value = Number(clock.now())
    if (Number.isFinite(value)) return value
  }
  return Date.now()
}

/** @param {any} state @param {any} tower @param {boolean} operator */
function readerReviewView(state, tower, operator) {
  return projectPlanReviewForReader(planReviewView(state, tower.config), operator)
}

/**
 * Pure read: bounded plan DAG, revision, readiness, attempts and review state.
 * #444 adds `planRevisions` metadata and optional `planReplay`; tower/operator
 * callers see full operator metadata, other roles a redacted projection.
 * @param {any} tower
 * @param {Record<string, any>} [input]
 * @param {{ actor?: any }} [options]
 */
export async function readPlanDag(tower, input = {}, options = {}) {
  const state = await tower.load({ persist: false })
  // #453: a closed campaign cycle keeps only a compact archive pointer hot;
  // public reads rehydrate the complete archived authority in memory.
  const readable = await hydrateClosedPlanForRead(tower, state)
  const operator = Object.hasOwn(options, 'actor') ? isTowerRole(options.actor?.role) : true
  const now = planReadNow(tower)
  const view = planReadView(readable, {
    config: tower.config,
    offset: Number.isInteger(input.offset) ? input.offset : 0,
    limit: Number.isInteger(input.limit) ? input.limit : 50,
    includeGraph: input.includeGraph !== false,
    ...(Number.isInteger(input.revision) && input.revision >= 1 ? { revision: input.revision } : {}),
    ...(Number.isInteger(input.revisionOffset) ? { revisionOffset: input.revisionOffset } : {}),
    ...(Number.isInteger(input.revisionLimit) ? { revisionLimit: input.revisionLimit } : {}),
    ...(Number.isInteger(input.attemptOffset) ? { attemptOffset: input.attemptOffset } : {}),
    ...(Number.isInteger(input.attemptLimit) ? { attemptLimit: input.attemptLimit } : {}),
    ...(typeof input.attemptId === 'string' && input.attemptId.length > 0 ? { attemptId: input.attemptId } : {}),
    ...(Number.isInteger(input.evidenceOffset) ? { evidenceOffset: input.evidenceOffset } : {}),
    ...(Number.isInteger(input.evidenceLimit) ? { evidenceLimit: input.evidenceLimit } : {}),
    ...(Number.isInteger(input.auditOffset) ? { auditOffset: input.auditOffset } : {}),
    ...(Number.isInteger(input.auditLimit) ? { auditLimit: input.auditLimit } : {}),
    ...(Number.isInteger(input.actionOffset) ? { actionOffset: input.actionOffset } : {}),
    ...(Number.isInteger(input.actionLimit) ? { actionLimit: input.actionLimit } : {}),
    now,
    operator,
    actor: options.actor ?? null,
  })
  return {
    ...view,
    stateRevision: Number.isInteger(state.revision) ? state.revision : 0,
    pending: Array.isArray(state.scheduler?.pending) ? state.scheduler.pending.slice(0, 20).map((row) => projectPlanSchedulerRow(row, operator)) : [],
    holds: Array.isArray(state.scheduler?.holds) ? state.scheduler.holds.slice(0, 20).map((row) => projectPlanSchedulerRow(row, operator)) : [],
    planReview: readerReviewView(state, tower, operator),
    schedulerReadOnly: false,
  }
}

/** Pure read: compact scheduler status (no graph pages). */
export async function readSchedulerStatus(tower, input = {}, options = {}) {
  const state = await tower.load({ persist: false })
  const readable = await hydrateClosedPlanForRead(tower, state)
  const operator = Object.hasOwn(options, 'actor') ? isTowerRole(options.actor?.role) : true
  const now = planReadNow(tower)
  const view = planReadView(readable, { config: tower.config, offset: 0, limit: 1, includeGraph: false, operator, actor: options.actor ?? null, now })
  return {
    stateRevision: Number.isInteger(state.revision) ? state.revision : 0,
    plan: view.plan,
    scheduler: view.scheduler,
    ready: view.ready,
    blocked: view.blocked,
    running: view.running,
    queue: view.queue,
    needsHuman: view.needsHuman,
    attempts: view.attempts,
    pending: Array.isArray(state.scheduler?.pending) ? state.scheduler.pending.map((row) => projectPlanSchedulerRow(row, operator)) : [],
    holds: Array.isArray(state.scheduler?.holds) ? state.scheduler.holds.map((row) => projectPlanSchedulerRow(row, operator)) : [],
    planReview: readerReviewView(state, tower, operator),
    planAttempts: view.planAttempts,
    planEvidence: view.planEvidence,
    gateBindings: view.gateBindings,
    stopGates: view.stopGates,
    recovery: view.recovery,
    legacyProvenance: view.legacyProvenance,
  }
}

/**
 * One atomic hot-edit transaction with expectedRevision CAS.
 * @param {any} tower
 * @param {{ expectedRevision: number, operations: any[], note?: string, allowMissingScope?: boolean }} input
 * @param {{ reviewRound?: number, humanOpinion?: string, previousFindings?: string[], previousSuggestions?: string[], source?: string, now?: number, actor?: any, role?: string, afterEdit?: (draft: any) => void }} [options]
 */
async function hotEditPlanBody(tower, input, options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: a legal edit is an extension of a closed campaign cycle only after
    // its complete archived authority is reloaded into this locked draft. The
    // archive reader validates the digest/pointer and fails closed; nothing is
    // appended or persisted on refusal.
    await restoreClosedPlanAuthority(tower, state, { now })
    const knownTerminalIds = await archivedIdsFor(tower, state)
    const result = applyHotEdit(state, input, {
      now,
      knownTerminalIds,
      read: { commit: state.baseCommit ?? state.snapshotCommit ?? undefined, dirty: [] },
      actor: options.actor,
      role: options.role,
    })
    const draft = /** @type {Record<string, any>} */ (result.state)
    const plan = ensurePlanState(draft, now)
    const scheduler = ensureSchedulerState(draft, now)
    const wf = scheduler.workflow
    if (wf.status === 'idle' || wf.status === 'completed') {
      wf.status = 'active'
      wf.startedAt = wf.startedAt ?? now
      wf.completedAt = null
      wf.campaignRevision = plan.revision
    }
    const auto = planAutoReviewEnabled(tower.config)
    const keepLoop = options.reviewRound !== undefined && auto
    armPlanReview(draft, {
      now,
      config: tower.config,
      round: keepLoop ? options.reviewRound : 1,
      ...(keepLoop ? {
        humanOpinion: options.humanOpinion,
        previousFindings: options.previousFindings,
        previousSuggestions: options.previousSuggestions,
      } : {}),
    })
    if (typeof options.afterEdit === 'function') options.afterEdit(draft)
    syncPlanState(draft, now)
    if (draft.plan.review && auto) draft.plan.review.digest = draft.plan.digest
    const summary = `plan revision ${plan.revision} recorded: ${result.applied.map((entry) => `${entry.op}${entry.missionId ? ` ${entry.missionId}` : ''}`).join(', ')}`
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await tower.appendActivity({
      at: now,
      type: 'plan.edit',
      planRevision: plan.revision,
      text: `${options.source === 'human-revise' ? 'human revise' : options.source === 'plan-review' ? 'plan review edit' : 'hot edit'} r${plan.revision}: ${result.applied.map((entry) => `${entry.op} ${entry.missionId ?? ''}`.trim()).join(', ')}${input.note ? ` — ${sanitizePlanAuditText(boundPlanText(input.note, 300), 300)}` : ''}`,
    })
    await emitPlanRevised(tower, draft, { planRevision: plan.revision, now, operations: result.applied.map((entry) => entry.op), summary, source: options.source ?? 'hot-edit' })
    const view = planReadView(draft, { config: tower.config, limit: 20 })
    return {
      revision: draft.revision,
      planRevision: plan.revision,
      applied: result.applied,
      plan: {
        revision: view.plan.revision,
        workflow: view.plan.workflow,
        ready: view.ready,
        blocked: view.blocked,
        running: view.running,
        queue: view.queue,
        needsHuman: view.needsHuman,
        planReview: planReviewView(draft, tower.config),
      },
      summary: `${summary}; state revision ${draft.revision}`,
    }
  })
}

/**
 * Pause the one scheduler workflow. In-flight workers are not killed; only
 * automatic advancement stops until mission.resumeScheduler.
 * @param {any} tower
 * @param {{ reason?: string }} [input]
 */
async function pauseSchedulerBody(tower, input = {}) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    ensurePlanState(draft, now)
    const scheduler = ensureSchedulerState(draft, now)
    const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? sanitizePlanAuditText(boundPlanText(input.reason.trim(), 300), 300) : 'paused by tower'
    const already = scheduler.workflow.status === 'paused'
    scheduler.workflow.status = 'paused'
    scheduler.workflow.pausedAt = scheduler.workflow.pausedAt ?? now
    scheduler.workflow.pauseReason = reason
    scheduler.updatedAt = now
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await tower.appendActivity({ at: now, type: 'scheduler', text: `scheduler ${already ? 'already paused' : 'paused'}: ${reason} (plan revision ${draft.plan.revision})` })
    return { paused: true, alreadyPaused: already, planRevision: draft.plan.revision, workflow: scheduler.workflow, revision: draft.revision, summary: `scheduler paused at plan revision ${draft.plan.revision}` }
  })
}

/**
 * Resume the scheduler workflow. Paused or blocked missions stay paused and
 * still need an explicit hot-edit resume; this only re-enables advancement.
 * @param {any} tower
 * @param {{ note?: string }} [input]
 */
async function resumeSchedulerBody(tower, input = {}) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    ensurePlanState(draft, now)
    const scheduler = ensureSchedulerState(draft, now)
    const wf = scheduler.workflow
    const wasPaused = wf.status === 'paused'
    if (wasPaused || wf.status === 'idle') {
      wf.status = 'active'
      wf.startedAt = wf.startedAt ?? now
      wf.pausedAt = null
      wf.pauseReason = null
      wf.campaignRevision = wf.campaignRevision ?? draft.plan.revision
    }
    scheduler.updatedAt = now
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await tower.appendActivity({ at: now, type: 'scheduler', text: `scheduler resumed (plan revision ${draft.plan.revision})${typeof input.note === 'string' && input.note.trim() ? `: ${sanitizePlanAuditText(boundPlanText(input.note.trim(), 300), 300)}` : ''}` })
    return { resumed: wasPaused, planRevision: draft.plan.revision, workflow: wf, revision: draft.revision, summary: `scheduler active at plan revision ${draft.plan.revision}` }
  })
}

/**
 * Explicitly (re)arm auto-review for the current plan revision. Idempotent
 * while pending/running/passed; never overrides a human decision (needs-human
 * / exhausted / rejected need mission.revisePlan).
 * @param {any} tower
 * @param {{ expectedRevision?: number }} [input]
 */
async function requestPlanReviewBody(tower, input = {}) {
  const now = Date.now()
  if (!planAutoReviewEnabled(tower.config)) {
    throw new TowerToolError('plan-review-blocked', 'plan.autoReview is disabled (default off): no plan review is armed or run; enable plan.autoReview in configuration first')
  }
  return tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    if (!isPlainObject(draft.plan) || !Number.isInteger(draft.plan.revision) || draft.plan.revision < 1) {
      throw new TowerToolError('plan-review-blocked', 'no plan revision exists to review yet; record a plan with mission.plan or mission.hotEdit first')
    }
    // #453: review projection validates the pass against authoritative
    // plan-review evidence; reload/reopen a closed cycle's archived authority.
    await restoreClosedPlanAuthority(tower, draft, { now })
    const plan = ensurePlanState(draft, now)
    if (input.expectedRevision !== undefined) {
      if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== plan.revision) {
        throw new TowerToolError('plan-revision-conflict', `plan revision is ${plan.revision}, but expectedRevision was ${String(input.expectedRevision)}`, { details: { expectedRevision: input.expectedRevision, currentRevision: plan.revision } })
      }
    }
    const projection = planReviewProjection(draft, tower.config)
    if (projection.status === 'passed') return { planRevision: plan.revision, status: 'passed', round: projection.round, alreadyPassed: true, revision: draft.revision, summary: `plan revision ${plan.revision} already has a valid review pass` }
    if (projection.status === 'pending' || projection.status === 'running') return { planRevision: plan.revision, status: projection.status, round: projection.round, alreadyRequested: true, revision: draft.revision, summary: `plan revision ${plan.revision} review is already ${projection.status}` }
    if (['needs-human', 'exhausted', 'rejected'].includes(projection.status)) {
      throw new TowerToolError('plan-review-blocked', `plan revision ${plan.revision} review is ${projection.status}; resolve it with mission.revisePlan (human pass/revise/reject) instead of requesting another round`, { details: { status: projection.status, revision: plan.revision, round: projection.round } })
    }
    const limits = planReviewLimits(tower.config)
    const previous = isPlainObject(plan.review) ? plan.review : {}
    const round = (Number.isInteger(previous.round) ? previous.round : 0) + 1
    const staleByDigest = projection.status === 'stale' && previous.status === 'passed'
    if (round > limits.maxRounds) {
      plan.review = exhaustedPlanReviewState(previous, {
        now,
        revision: plan.revision,
        round: Number.isInteger(previous.round) ? previous.round : limits.maxRounds,
        digest: plan.digest,
        errorReason: 'rounds-exhausted',
        reviewerPreset: limits.reviewerPreset,
        reviewerModel: limits.reviewerModel,
      })
      draft.revision = (draft.revision ?? 0) + 1
      draft.updatedAt = now
      validateState(draft, tower.paths.state)
      await tower.writeState(draft, held)
      await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision}: round limit ${limits.maxRounds} exhausted; parked as needs-human` })
      throw new TowerToolError('plan-review-blocked', `plan review for revision ${plan.revision} exhausted maxRounds=${limits.maxRounds}; it is parked as needs-human`, { details: { status: 'exhausted', revision: plan.revision, round: plan.review.round } })
    }
    plan.review = {
      ...previous,
      revision: plan.revision,
      status: 'pending',
      round,
      pendingSince: now,
      startedAt: null,
      digest: plan.digest,
      reviewerPreset: limits.reviewerPreset,
      reviewerModel: limits.reviewerModel,
      ...(staleByDigest ? { staleFromDigest: previous.digest ?? null } : {}),
    }
    if (staleByDigest) plan.review.humanOpinion = previous.humanOpinion ?? ''
    draft.revision = (draft.revision ?? 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision} round ${round} requested${staleByDigest ? ' (stale pass invalidated by plan content change)' : ''}` })
    return { planRevision: plan.revision, status: 'pending', round, requested: true, revision: draft.revision, summary: `plan review pending for revision ${plan.revision} round ${round}` }
  })
}

/** One atomic hot edit, serialized with in-process scheduled side effects (R424 F326-3). */
export async function hotEditPlan(tower, input, options = {}) {
  return withPlanActionGate(tower, () => hotEditPlanBody(tower, input, options))
}

/** Pause automatic scheduling, serialized with in-process scheduled side effects. */
export async function pauseScheduler(tower, input = {}) {
  return withPlanActionGate(tower, () => pauseSchedulerBody(tower, input))
}

/** Resume automatic scheduling, serialized with in-process scheduled side effects. */
export async function resumeScheduler(tower, input = {}) {
  return withPlanActionGate(tower, () => resumeSchedulerBody(tower, input))
}

/** Explicitly arm a pending/stale plan review, serialized with scheduled side effects. */
export async function requestPlanReview(tower, input = {}) {
  return withPlanActionGate(tower, () => requestPlanReviewBody(tower, input))
}
