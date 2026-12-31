// Plan auto-review runner and human decision transaction (#267, ADR 0021).
//
// One reviewer round per pending plan revision: claim durably (write-ahead
// `running`), run one fresh independent reviewer outside the state lock, then
// commit the verdict only if the same revision/round is still current. Errors,
// timeouts, malformed output and non-independent reviewer identities all fail
// closed to needs-human. A human `revise` applies its edits through the same
// atomic hot-edit transaction as mission.hotEdit, then re-arms review with the
// human opinion and previous findings bounded by plan.autoReview.maxRounds.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { appendAutomaticEventInState } from '../domain/automatic-events.js'
import { isPlainObject, boundPlanText, PLAN_REVIEW_HISTORY_LIMIT, ensurePlanState, ensureSchedulerState, syncPlanState, planDigest } from '../domain/plan/state.js'
import {
  PLAN_REVIEW_QUESTION_ID,
  PLAN_REVIEW_OPTIONS,
  PLAN_REVIEW_FAILURES,
  planAutoReviewEnabled,
  planReviewLimits,
  planReviewVerdictDraft,
  planReviewHumanRequest,
  exhaustedPlanReviewState,
  buildPlanReviewSnapshot,
  buildPlanReviewPrompt,
  parsePlanReviewVerdict,
  planReviewOutputText,
  planReviewStopReasonFailure,
  reviewerIndependenceError,
} from '../domain/plan/review.js'
import { applyHotEdit } from '../domain/plan/edit.js'
import { appendPlanReviewEvidence } from '../domain/plan/evidence.js'
import { armPlanReview, emitPlanRevised } from './plan-control.js'
import { withPlanActionGate } from './plan-action-gate.js'
import { restoreClosedPlanAuthority } from './plan-cycle.js'
import { sanitizePlanAuditText } from '../domain/plan/audit-text.js'

/**
 * Run one plan-reviewer round if the current revision is pending. Safe to call
 * repeatedly: pending/running/passed/finished states are no-ops (a stale
 * crashed `running` claim fails closed as needs-human after timeout grace).
 * @param {any} tower
 * @param {{ now?: number, timeoutMs?: number, runner?: Function }} [options]
 */
export async function runPlanReviewRound(tower, options = {}) {
  const config = tower.config
  if (!planAutoReviewEnabled(config)) return { ran: false, status: 'off', reason: 'plan.autoReview is disabled' }
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const limits = planReviewLimits(config)
  const requestedTimeout = Number(options.timeoutMs)
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? requestedTimeout : limits.timeoutMs
  /** @type {any} */
  let claim = null

  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!isPlainObject(state.plan) || !Number.isInteger(state.plan.revision) || state.plan.revision < 1) {
      claim = { ran: false, status: 'unreviewed', reason: 'no plan revision exists yet' }
      return
    }
    // #453: a plan-review round appends authoritative verdict evidence. A
    // closed cycle reloads its complete archived authority and reopens under
    // this lock before any review claim/evidence can mutate the plan.
    await restoreClosedPlanAuthority(tower, state, { now })
    ensurePlanState(state, now)
    ensureSchedulerState(state, now)
    syncPlanState(state, now)
    const plan = state.plan
    const review = plan.review
    if (!isPlainObject(review)) {
      armPlanReview(state, { now, config, round: 1 })
      state.revision = (state.revision ?? 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      claim = { ran: false, status: 'pending', armed: true, reason: 'review state was missing and has been armed' }
      return
    }
    if (review.revision !== plan.revision) {
      armPlanReview(state, { now, config, round: 1 })
      state.revision = (state.revision ?? 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      claim = { ran: false, status: 'pending', armed: true, reason: 'review state belonged to an older revision and has been re-armed' }
      return
    }
    if (review.status === 'pending' || (review.status === 'passed' && review.digest !== plan.digest)) {
      const round = review.status === 'passed' ? (Number.isInteger(review.round) ? review.round : 1) + 1 : (Number.isInteger(review.round) ? review.round : 1)
      if (round > limits.maxRounds) {
        // Content drifted (e.g. legacy mission.update) after the final round:
        // fail closed as exhausted.
        plan.review = exhaustedPlanReviewState(review, {
          now,
          revision: plan.revision,
          round: limits.maxRounds,
          digest: plan.digest,
          errorReason: 'rounds-exhausted',
          ...(review.status === 'passed' ? { staleFromDigest: review.digest ?? null } : {}),
          reviewerPreset: limits.reviewerPreset,
          reviewerModel: limits.reviewerModel,
        })
        state.revision = (state.revision ?? 0) + 1
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision}: maxRounds ${limits.maxRounds} exhausted after content drift; parked as needs-human` })
        claim = { ran: false, status: 'exhausted', round: limits.maxRounds }
        return
      }
      plan.review = {
        ...review,
        revision: plan.revision,
        status: 'running',
        round,
        startedAt: now,
        runnerStartedAt: now,
        pendingSince: review.pendingSince ?? now,
        decidedAt: null,
        digest: plan.digest,
        reviewerPreset: limits.reviewerPreset,
        reviewerModel: limits.reviewerModel,
        ...(review.status === 'passed' ? { staleFromDigest: review.digest ?? null, status: 'running' } : {}),
      }
      await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision} round ${round}: reviewer round started (reviewer preset ${limits.reviewerPreset}, model ${limits.reviewerModel || 'default'})` })
      state.revision = (state.revision ?? 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      claim = { ran: true, startedAt: now, round, revision: plan.revision, digest: plan.digest, snapshotState: structuredClone(state), limits, timeoutMs }
      return
    }
    if (review.status === 'running') {
      const elapsed = now - Number(review.startedAt ?? 0)
      if (elapsed < timeoutMs + 5000) {
        claim = { ran: false, status: 'running', busy: true, round: review.round, reason: 'a reviewer round is already running' }
        return
      }
      // Reviewer runner crashed without recording a verdict: fail closed.
      const outcome = await finishRound(tower, { state, held, now, claim: { round: review.round, revision: plan.revision, startedAt: review.startedAt, digest: typeof review.digest === 'string' ? review.digest : plan.digest }, limits, outcome: { ok: false, error: { code: PLAN_REVIEW_FAILURES.timeout, message: `reviewer round did not settle within ${timeoutMs}ms and was presumed dead` } } })
      claim = { ...outcome, ran: false, recovered: true }
      return
    }
    claim = { ran: false, status: review.status, round: review.round ?? null, planRevision: plan.revision }
  })
  if (!claim || claim.ran !== true) return claim
  const { snapshotState, round, revision, limits: roundLimits } = claim
  const raceTimeoutMs = Number.isFinite(claim.timeoutMs) ? Number(claim.timeoutMs) : limits.timeoutMs
  const review = snapshotState.plan.review
  const snapshot = buildPlanReviewSnapshot(snapshotState, { now })
  const prompt = buildPlanReviewPrompt({
    snapshot,
    round,
    humanOpinion: review.humanOpinion ?? '',
    previousFindings: review.previousFindings ?? [],
    previousSuggestions: review.previousSuggestions ?? [],
  })
  /** @type {{ ok: boolean, parsed?: any, reviewer?: any, error?: { code: string, message: string } }} */
  let outcome
  const runner = options.runner ?? tower.planReviewRunner ?? tower.schedulerRuntime?.planReviewRunner
  const authorAgentId = typeof snapshotState.towerAgentId === 'string' ? snapshotState.towerAgentId : null
  if (roundLimits.reviewerPreset === 'tower' || roundLimits.reviewerPreset.trim().length === 0) {
    outcome = { ok: false, error: { code: PLAN_REVIEW_FAILURES.notIndependent, message: `plan.autoReview.reviewerPreset must name a fresh reviewer preset distinct from tower (got "${roundLimits.reviewerPreset}")` } }
  } else if (typeof runner !== 'function') {
    outcome = { ok: false, error: { code: PLAN_REVIEW_FAILURES.unavailable, message: 'no plan-reviewer runner is configured in this composition; fail closed to needs-human' } }
  } else {
    const controller = new AbortController()
    /** @type {any} */
    let timer = null
    try {
      const runnerPromise = Promise.resolve().then(() => runner({
        prompt,
        snapshot,
        reviewerPreset: roundLimits.reviewerPreset,
        reviewerModel: roundLimits.reviewerModel,
        expectedRevision: revision,
        round,
        timeoutMs,
        signal: controller.signal,
        authorAgentId,
        cwd: tower.root,
      }))
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { controller.abort() } catch { /* ignore */ }
          reject(Object.assign(new Error(`plan reviewer timed out after ${raceTimeoutMs}ms`), { code: PLAN_REVIEW_FAILURES.timeout }))
        }, raceTimeoutMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
      })
      const raw = await Promise.race([runnerPromise, timeout])
      // A late rejection from the losing runner must not become unhandled.
      runnerPromise.catch(() => {})
      outcome = normalizeRunnerOutcome(raw, { authorAgentId, preset: roundLimits.reviewerPreset, model: roundLimits.reviewerModel })
    } catch (error) {
      outcome = { ok: false, error: { code: typeof error?.code === 'string' && error.code.startsWith('reviewer-') ? error.code : PLAN_REVIEW_FAILURES.error, message: boundPlanText(String(error?.message ?? error), 500) } }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  const finishedAt = Number.isFinite(options.now) ? Number(options.now) + 1 : Date.now()
  const result = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: finishing a round appends plan-review evidence to the authoritative
    // ledger; reload/reopen archived authority first. A stale result writes
    // nothing and leaves the committed closed state untouched.
    await restoreClosedPlanAuthority(tower, state, { now: finishedAt })
    const current = state.plan?.review
    if (
      !isPlainObject(state.plan) || state.plan.revision !== revision ||
      !isPlainObject(current) || current.status !== 'running' || current.startedAt !== claim.startedAt || current.round !== round
    ) {
      return { stale: true, ran: true, planRevision: isPlainObject(state.plan) ? state.plan.revision : null, reviewStatus: current?.status ?? null }
    }
    // Same revision and round are not enough: a legacy mission.update can
    // change plan-bearing content without bumping plan.revision. Only the exact
    // digest captured with the running claim may commit a verdict.
    const currentDigest = planDigest(state.missions ?? [])
    if (typeof claim.digest !== 'string' || currentDigest !== claim.digest) {
      return discardDriftedVerdict(tower, { state, held, now: finishedAt, claim: { ...claim, round }, limits: roundLimits, currentDigest })
    }
    return finishRound(tower, { state, held, now: finishedAt, claim: { ...claim, round }, limits: roundLimits, outcome })
  })
  if (result.stale === true && result.drift !== true) {
    try {
      await tower.appendActivity({ at: finishedAt, type: 'plan.review', planRevision: result.planRevision, text: `plan review round ${round} for revision ${revision} finished after the revision/round changed; stale verdict discarded, current review is ${result.reviewStatus}` })
    } catch { /* activity is advisory */ }
  }
  return { ran: true, round, ...result }
}

/**
 * Discard a verdict whose claimed plan digest no longer matches the current
 * plan content (same plan revision, legacy write drift). Never records a pass
 * or stamps the post-drift digest on a verdict: consumes the bounded round and
 * either re-arms a fresh pending round for the new digest or parks exhausted
 * as needs-human when maxRounds is reached.
 * @param {any} tower
 * @param {{ state: any, held: any, now: number, claim: any, limits: any, currentDigest: string }} input
 */
async function discardDriftedVerdict(tower, { state, held, now, claim, limits, currentDigest }) {
  const plan = ensurePlanState(state, now)
  const review = isPlainObject(plan.review) ? plan.review : null
  if (!review) return { stale: true, drift: true, ran: true, planRevision: plan.revision, reviewStatus: null }
  syncPlanState(state, now)
  const round = Number.isInteger(claim.round) ? claim.round : Number(review.round ?? 1)
  const maxRounds = Number.isInteger(limits?.maxRounds) ? limits.maxRounds : 3
  const exhausted = round >= maxRounds
  if (exhausted) {
    plan.review = exhaustedPlanReviewState(review, {
      now,
      revision: plan.revision,
      round,
      digest: currentDigest,
      errorReason: 'plan-content-drift',
      reviewerPreset: limits.reviewerPreset,
      reviewerModel: limits.reviewerModel,
    })
  } else {
    plan.review = {
      ...review,
      revision: plan.revision,
      status: 'pending',
      round: round + 1,
      startedAt: null,
      runnerStartedAt: null,
      pendingSince: now,
      decidedAt: null,
      digest: currentDigest,
      reviewerPreset: limits.reviewerPreset,
      reviewerModel: limits.reviewerModel,
      errorReason: 'plan-content-drift-discarded',
    }
  }
  let eventRow = null
  if (exhausted) {
    try {
      const draftEvent = planReviewVerdictDraft(state, { reviewId: `pr-r${plan.revision}-round${round}-drift`, revision: plan.revision, round, verdict: 'needs-human', decision: 'drift-exhausted', summary: `plan revision ${plan.revision} round ${round}: plan content drifted while reviewer was running (same revision); verdict discarded and maxRounds exhausted` })
      if (draftEvent) eventRow = appendAutomaticEventInState(state, draftEvent, now).event
    } catch { /* notice projection is best effort; exhausted state is durable */ }
  }
  state.revision = (state.revision ?? 0) + 1
  state.updatedAt = now
  validateState(state, tower.paths.state)
  await tower.writeState(state, held)
  await tower.appendActivity({
    at: now,
    type: 'plan.review',
    planRevision: plan.revision,
    text: `plan review r${plan.revision} round ${round}: plan content drifted while reviewer was running (same plan revision); verdict discarded, ${exhausted ? `maxRounds ${maxRounds} exhausted and parked as needs-human` : `re-armed pending round ${round + 1} for the new digest`}`,
    ...(eventRow ? { eventId: eventRow.id } : {}),
  })
  return {
    stale: true,
    drift: true,
    discarded: true,
    ran: true,
    status: plan.review.status,
    reviewStatus: plan.review.status,
    planRevision: plan.revision,
    round: plan.review.round,
    discardedRound: round,
    digest: currentDigest,
    previousDigest: claim.digest ?? null,
    revision: state.revision,
    ...(exhausted ? { errorReason: 'plan-content-drift' } : {}),
  }
}

/**
 * Normalize one runner outcome to `{ok, parsed?, reviewer?, error?}`.
 * @param {any} raw
 * @param {{ authorAgentId: string | null, preset: string, model: string }} context
 */
function normalizeRunnerOutcome(raw, context) {
  if (isPlainObject(raw) && raw.ok === false) {
    const error = isPlainObject(raw.error) ? raw.error : { code: PLAN_REVIEW_FAILURES.error, message: String(raw.error ?? raw.message ?? 'reviewer failed') }
    return { ok: false, error: { code: String(error.code ?? 'reviewer-error'), message: boundPlanText(String(error.message ?? ''), 500) } }
  }
  // Defense in depth for a runner seam that hands over a raw SubagentResult:
  // stopReason is classified before any output text is read. The Host runtime
  // already applies the same rule before returning an ok outcome.
  if (isPlainObject(raw) && Object.hasOwn(raw, 'stopReason')) {
    const failure = planReviewStopReasonFailure(raw.stopReason, raw.diagnostic)
    if (failure) return { ok: false, error: failure }
  }
  const reviewerSource = isPlainObject(raw) && isPlainObject(raw.reviewer) ? raw.reviewer : raw
  const route = normalizeReviewerRoute(reviewerSource?.route ?? reviewerSource?.reviewerRoute)
  const reviewer = {
    agentId: typeof reviewerSource?.agentId === 'string' ? reviewerSource.agentId : typeof reviewerSource?.childId === 'string' ? reviewerSource.childId : '',
    name: typeof reviewerSource?.name === 'string' && reviewerSource.name.trim().length > 0 ? reviewerSource.name.trim() : 'plan-reviewer',
    preset: typeof reviewerSource?.preset === 'string' && reviewerSource.preset.trim().length > 0 ? reviewerSource.preset.trim() : context.preset,
    model: typeof reviewerSource?.model === 'string' && reviewerSource.model.length > 0 ? reviewerSource.model : (route?.model ?? context.model) || 'inherit',
    ...(route ? { route } : {}),
    ...(typeof reviewerSource?.modelAlias === 'string' && reviewerSource.modelAlias.length > 0 ? { modelAlias: reviewerSource.modelAlias } : {}),
  }
  const independence = reviewerIndependenceError({ reviewer, authorAgentId: context.authorAgentId })
  if (independence) {
    return { ok: false, error: { code: independence, message: 'plan reviewer identity is not an independent fresh child agent; self-review is impossible and this round fails closed to needs-human' } }
  }
  // DSH 0.4 removed `SubagentResult.structured`: a legacy `structured` field is
  // deliberately ignored. The only verdict sources are explicit verdict values
  // on direct runner seams and the reviewer's final text output.
  /** @type {unknown} */
  let rawVerdict = raw
  if (typeof raw === 'string') {
    rawVerdict = raw
  } else if (isPlainObject(raw)) {
    if (typeof raw.verdict === 'string') rawVerdict = raw
    else if (Object.hasOwn(raw, 'verdict') && raw.verdict !== undefined) rawVerdict = raw.verdict
    else if (Object.hasOwn(raw, 'output') || isPlainObject(raw.reviewer) || raw.ok === true) {
      // Host-shaped outcome without an explicit direct-seam verdict: the only
      // possible verdict source is the reviewer's final text output. A missing
      // output (including a legacy structured-only result) fails closed.
      const extracted = planReviewOutputText(raw.output)
      if (!extracted.ok) {
        return { ok: false, error: { code: PLAN_REVIEW_FAILURES.invalidVerdict, message: `reviewer output was not a valid verdict: ${extracted.reason}` }, reviewer }
      }
      rawVerdict = extracted.text
    }
  }
  const parsed = parsePlanReviewVerdict(rawVerdict)
  if (!parsed.ok) return { ok: false, error: { code: PLAN_REVIEW_FAILURES.invalidVerdict, message: `reviewer output was not a valid verdict: ${parsed.reason}` }, reviewer }
  return { ok: true, parsed: parsed.verdict, reviewer }
}

/**
 * Normalize an actual resolved reviewer route `{provider, model, reasoningEffort?}`.
 * @param {any} value
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | null}
 */
function normalizeReviewerRoute(value) {
  if (!isPlainObject(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  return { provider: provider.slice(0, 160), model: model.slice(0, 240), ...(effort ? { reasoningEffort: effort.slice(0, 80) } : {}) }
}

/**
 * Commit one reviewer round outcome into the locked state draft.
 * @param {any} tower
 * @param {{ state: any, held: any, now: number, claim: any, limits: any, outcome: any }} input
 */
async function finishRound(tower, { state, held, now, claim, limits, outcome }) {
  // Defensive second gate: no caller may stamp a verdict onto drifted content.
  const liveDigest = planDigest(state.missions ?? [])
  if (typeof claim.digest === 'string' && liveDigest !== claim.digest) {
    return discardDriftedVerdict(tower, { state, held, now, claim, limits, currentDigest: liveDigest })
  }
  const plan = state.plan
  const review = plan.review
  const revision = plan.revision
  const round = claim.round
  const reviewId = `pr-${(Number.isInteger(plan.reviewSeq) ? plan.reviewSeq : 0) + 1}`
  const resolvedRoute = outcome.ok && isPlainObject(outcome.reviewer.route) ? outcome.reviewer.route : null
  /** @type {Record<string, any>} */
  const entry = {
    id: reviewId,
    revision,
    round,
    reviewer: outcome.ok ? outcome.reviewer.name : 'reviewer-error',
    ...(outcome.ok ? { reviewerAgentId: outcome.reviewer.agentId, preset: outcome.reviewer.preset } : {}),
    model: outcome.ok ? outcome.reviewer.model : limits.reviewerModel || 'inherit',
    ...(resolvedRoute ? { reviewerRoute: resolvedRoute } : {}),
    ...(outcome.ok && outcome.reviewer.modelAlias ? { modelAlias: outcome.reviewer.modelAlias } : {}),
    verdict: outcome.ok ? outcome.parsed.verdict : 'needs-human',
    findings: outcome.ok ? outcome.parsed.findings : [{
      title: `Reviewer round failed: ${outcome.error.code}`,
      summary: outcome.error.message,
      severity: 'high',
      blocking: true,
    }],
    suggestions: outcome.ok ? outcome.parsed.suggestions : [
      'A reviewer error, timeout, malformed verdict or non-independent identity fails closed to needs-human: inspect the reviewer setup or apply human plan edits with an opinion via mission.revisePlan; a reviewer failure never auto-passes',
    ],
    risks: outcome.ok ? outcome.parsed.risks : [],
    questions: outcome.ok ? outcome.parsed.questions : [],
    at: now,
    digest: plan.digest,
    ...(outcome.ok ? {} : { error: { code: outcome.error.code, message: outcome.error.message } }),
  }
  const reviews = Array.isArray(plan.reviews) ? plan.reviews : (plan.reviews = [])
  reviews.push(entry)
  if (reviews.length > PLAN_REVIEW_HISTORY_LIMIT) reviews.splice(0, reviews.length - PLAN_REVIEW_HISTORY_LIMIT)
  plan.reviewSeq = (Number.isInteger(plan.reviewSeq) ? plan.reviewSeq : 0) + 1
  const passed = outcome.ok && outcome.parsed.verdict === 'pass'
  if (passed) {
    plan.review = {
      revision,
      status: 'passed',
      round,
      startedAt: claim.startedAt ?? review?.startedAt ?? now,
      decidedAt: now,
      digest: plan.digest,
      reviewId,
      passedBy: 'reviewer',
      ...(resolvedRoute ? { reviewerRoute: resolvedRoute } : {}),
    }
  } else {
    plan.review = {
      revision,
      status: 'needs-human',
      round,
      startedAt: claim.startedAt ?? review?.startedAt ?? now,
      decidedAt: now,
      digest: plan.digest,
      reviewId,
      ...(resolvedRoute ? { reviewerRoute: resolvedRoute } : {}),
      questionId: PLAN_REVIEW_QUESTION_ID,
      humanRequest: planReviewHumanRequest({ revision, round, now }),
      ...(outcome.ok ? {} : { error: { code: outcome.error.code, message: outcome.error.message } }),
    }
  }
  let eventRow = null
  try {
    const summary = passed
      ? `plan revision ${revision} round ${round}: reviewer passed (${entry.reviewer})`
      : `plan revision ${revision} round ${round}: needs-human (${outcome.ok ? 'reviewer verdict' : outcome.error.code}) — ${entry.findings[0]?.title ?? 'needs human decision'}`
    const draftEvent = planReviewVerdictDraft(state, { reviewId, revision, round, verdict: passed ? 'pass' : 'needs-human', summary })
    if (draftEvent) eventRow = appendAutomaticEventInState(state, draftEvent, now).event
  } catch { /* notice projection is best effort; review row is durable */ }
  // #445: append the immutable verdict evidence bound to this exact revision
  // and canonical plan snapshot digest in the same durable transaction. The
  // bounded plan.reviews row remains its display projection; old verdicts keep
  // their own historical binding.
  appendPlanReviewEvidence(state, {
    at: now,
    verdict: passed ? 'pass' : 'needs-human',
    decidedBy: 'reviewer',
    reviewId,
    round,
  })
  state.revision = (state.revision ?? 0) + 1
  state.updatedAt = now
  validateState(state, tower.paths.state)
  await tower.writeState(state, held)
  await tower.appendActivity({
    at: now,
    type: 'plan.review',
    planRevision: revision,
    text: passed
      ? `plan review r${revision} round ${round}: pass by ${entry.reviewer}${entry.model ? ` (${entry.model}${resolvedRoute ? ` via ${resolvedRoute.provider}` : ''})` : ''}`
      : `plan review r${revision} round ${round}: needs-human${outcome.ok ? '' : ` (${outcome.error.code})`} — human pass/revise/reject requested`,
    ...(eventRow ? { eventId: eventRow.id } : {}),
  })
  try {
    const events = tower.deps?.events
    if (events && typeof events.emit === 'function') {
      events.emit('tower.plan.reviewed', { planRevision: revision, round, reviewId, verdict: passed ? 'pass' : 'needs-human', ...(resolvedRoute ? { reviewerRoute: resolvedRoute } : {}), revision: state.revision, at: now })
    }
  } catch { /* optional observation channel */ }
  return {
    status: plan.review.status,
    planRevision: revision,
    round,
    reviewId,
    review: entry,
    revision: state.revision,
    summary: passed ? `plan revision ${revision} round ${round} passed` : `plan revision ${revision} round ${round} needs human: ${entry.findings[0]?.title ?? 'reviewer needs human decision'}`,
  }
}

/**
 * Record one explicit human pass/revise/reject decision on a needs-human plan
 * review. `pass` stores an audited override carrying authorizationRef; `revise`
 * applies its edits through the atomic hot-edit transaction and re-arms review
 * with the opinion + previous findings; `reject` leaves the plan unspawned.
 * The Host human-gate method collects the decision through userQuestions and
 * supplies authorizationRef; nothing here trusts unverified model consent.
 * @param {any} tower
 * @param {{ expectedRevision?: number, decision: 'pass'|'revise'|'reject', opinion?: string, edits?: any[], authorizationRef?: string }} input
 * @param {{ now?: number, actor?: any }} [options]
 */
async function resolveHumanPlanDecisionBody(tower, input, options = {}) {
  const config = tower.config
  if (!planAutoReviewEnabled(config)) {
    throw new TowerToolError('plan-review-blocked', 'plan.autoReview is disabled (default off): there is no plan review to decide')
  }
  if (!isPlainObject(input) || !['pass', 'revise', 'reject'].includes(input.decision)) {
    throw new TowerToolError('invalid-argument', 'revisePlan requires decision: pass, revise or reject')
  }
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  const limits = planReviewLimits(config)
  const explicitOpinion = typeof input.opinion === 'string' ? sanitizePlanAuditText(input.opinion.trim().slice(0, 2000), 2000) : ''
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!isPlainObject(state.plan) || !Number.isInteger(state.plan.revision) || state.plan.revision < 1) {
      throw new TowerToolError('plan-review-blocked', 'no plan revision exists to decide')
    }
    // #453: a human pass/reject appends plan-review evidence and a human revise
    // appends a new revision. A closed cycle reloads and reopens its complete
    // archived authority under this lock before any decision record is written.
    await restoreClosedPlanAuthority(tower, state, { now })
    const plan = state.plan
    // A detached dialog's Revise selection has no structured edits but its
    // free-text opinion is durable on review.humanOpinion; an explicit
    // mission.revisePlan without a new opinion carries that recorded opinion
    // into the next reviewer prompt instead of dropping it.
    const recordedOpinion = isPlainObject(plan.review) && typeof plan.review.humanOpinion === 'string' ? sanitizePlanAuditText(plan.review.humanOpinion.trim().slice(0, 2000), 2000) : ''
    const opinion = explicitOpinion || recordedOpinion
    if (input.expectedRevision !== undefined && input.expectedRevision !== plan.revision) {
      throw new TowerToolError('plan-revision-conflict', `plan revision is ${plan.revision}, but expectedRevision was ${String(input.expectedRevision)}; re-read mission.planDag before deciding`, { details: { expectedRevision: input.expectedRevision, currentRevision: plan.revision } })
    }
    const review = plan.review
    if (!isPlainObject(review) || review.revision !== plan.revision) {
      throw new TowerToolError('plan-review-blocked', `plan revision ${plan.revision} has no current review request to decide (review is ${review?.status ?? 'missing'})`)
    }
    if (review.status !== 'needs-human' && review.status !== 'exhausted') {
      throw new TowerToolError('plan-review-blocked', `plan revision ${plan.revision} is not waiting for a human decision (status ${review.status})`)
    }
    const round = Number.isInteger(review.round) ? review.round : 1
    const decision = input.decision
    /** Emit the process-local reviewed fact only after a committed human verdict. */
    const emitHumanReviewed = (verdict, _round, reviewId) => {
      try {
        const events = tower.deps?.events
        if (events && typeof events.emit === 'function') {
          events.emit('tower.plan.reviewed', { planRevision: plan.revision, round, reviewId, verdict, decision: verdict === 'pass' ? 'human-pass' : 'human-reject', revision: state.revision, at: now })
        }
      } catch { /* optional observation channel */ }
    }
    const attachHuman = (draft, targetRevision, targetRound, human) => {
      const rows = Array.isArray(draft.plan.reviews) ? draft.plan.reviews : []
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i]
        if (row && row.revision === targetRevision && row.round === targetRound) {
          row.human = human
          return row
        }
      }
      const row = {
        id: `pr-${(Number.isInteger(draft.plan.reviewSeq) ? draft.plan.reviewSeq : 0) + 1}`,
        revision: targetRevision,
        round: targetRound,
        reviewer: 'human',
        model: null,
        verdict: 'needs-human',
        findings: [],
        suggestions: [],
        risks: [],
        questions: [],
        at: human.at,
        digest: draft.plan.digest,
        human,
      }
      draft.plan.reviews.push(row)
      draft.plan.reviewSeq = (Number.isInteger(draft.plan.reviewSeq) ? draft.plan.reviewSeq : 0) + 1
      if (draft.plan.reviews.length > PLAN_REVIEW_HISTORY_LIMIT) draft.plan.reviews.splice(0, draft.plan.reviews.length - PLAN_REVIEW_HISTORY_LIMIT)
      return row
    }
    const pruneReviewHistory = (draft) => {
      if (Array.isArray(draft.plan?.reviews) && draft.plan.reviews.length > PLAN_REVIEW_HISTORY_LIMIT) {
        draft.plan.reviews.splice(0, draft.plan.reviews.length - PLAN_REVIEW_HISTORY_LIMIT)
      }
    }
    if (decision === 'pass') {
      const authorizationRef = typeof input.authorizationRef === 'string' ? input.authorizationRef.trim() : ''
      if (authorizationRef.length === 0) {
        throw new TowerToolError('approval-unavailable', 'a human plan pass requires an audited authorizationRef collected through the human question channel; it is never auto-recorded')
      }
      const human = { decision: 'pass', opinion, by: 'human', at: now, authorizationRef: boundPlanText(authorizationRef, 200) }
      attachHuman(state, plan.revision, round, human)
      pruneReviewHistory(state)
      const reviewId = review.reviewId ?? `pr-${plan.reviewSeq}`
      plan.review = {
        ...review,
        status: 'passed',
        decidedAt: now,
        passedBy: 'human',
        humanOverride: { at: now, opinion, authorizationRef: human.authorizationRef },
        ...(isPlainObject(review.humanRequest) ? { humanRequest: { ...review.humanRequest, status: 'answered', answeredAt: now, decision: 'pass', authorizationRef: human.authorizationRef } } : {}),
      }
      let eventRow = null
      try {
        const draftEvent = planReviewVerdictDraft(state, { reviewId, revision: plan.revision, round, verdict: 'pass', decision: 'human-pass', summary: `plan revision ${plan.revision} round ${round}: human pass override recorded (authorization ${human.authorizationRef})` })
        if (draftEvent) eventRow = appendAutomaticEventInState(state, draftEvent, now).event
      } catch { /* best effort */ }
      // #445: audited human pass is authoritative evidence for this exact
      // revision and canonical plan snapshot digest, separate from its display row.
      appendPlanReviewEvidence(state, {
        at: now,
        verdict: 'pass',
        decidedBy: 'human',
        reviewId,
        round,
        authorizationRef: human.authorizationRef,
      })
      state.revision = (state.revision ?? 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision} round ${round}: human PASS override (authorization ${human.authorizationRef})${opinion ? ` — ${boundPlanText(opinion, 300)}` : ''}`, ...(eventRow ? { eventId: eventRow.id } : {}) })
      emitHumanReviewed('pass', round, reviewId)
      return { decision: 'pass', planRevision: plan.revision, round, reviewStatus: 'passed', humanPass: true, authorizationRef: human.authorizationRef, revision: state.revision, summary: `human pass recorded for plan revision ${plan.revision} round ${round}; execution is unblocked` }
    }
    if (decision === 'reject') {
      const human = { decision: 'reject', opinion, by: 'human', at: now, ...(typeof input.authorizationRef === 'string' && input.authorizationRef.trim() ? { authorizationRef: boundPlanText(input.authorizationRef.trim(), 200) } : {}) }
      attachHuman(state, plan.revision, round, human)
      pruneReviewHistory(state)
      const reviewId = review.reviewId ?? `pr-${plan.reviewSeq}`
      plan.review = {
        ...review,
        status: 'rejected',
        decidedAt: now,
        ...(isPlainObject(review.humanRequest) ? { humanRequest: { ...review.humanRequest, status: 'answered', answeredAt: now, decision: 'reject' } } : {}),
      }
      let eventRow = null
      try {
        const draftEvent = planReviewVerdictDraft(state, { reviewId, revision: plan.revision, round, verdict: 'rejected', decision: 'human-reject', summary: `plan revision ${plan.revision} round ${round}: human rejected the plan; it stays unspawned` })
        if (draftEvent) eventRow = appendAutomaticEventInState(state, draftEvent, now).event
      } catch { /* best effort */ }
      appendPlanReviewEvidence(state, {
        at: now,
        verdict: 'reject',
        decidedBy: 'human',
        reviewId,
        round,
        ...(typeof human.authorizationRef === 'string' ? { authorizationRef: human.authorizationRef } : {}),
      })
      state.revision = (state.revision ?? 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision} round ${round}: human REJECT${opinion ? ` — ${boundPlanText(opinion, 300)}` : ''}; plan stays unspawned`, ...(eventRow ? { eventId: eventRow.id } : {}) })
      emitHumanReviewed('rejected', round, reviewId)
      return { decision: 'reject', planRevision: plan.revision, round, reviewStatus: 'rejected', revision: state.revision, summary: `human rejected plan revision ${plan.revision}; no mission will spawn` }
    }
    // decision === 'revise': apply edits through the same atomic hot-edit
    // transaction, then re-run review with the human opinion + prior findings.
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      throw new TowerToolError('invalid-argument', 'revisePlan decision "revise" requires a non-empty edits array of hotEdge operations applied through the hot-edit transaction; pass or reject without edits')
    }
    if (round >= limits.maxRounds) {
      // Round exhaustion parks the plan as needs-human with a fresh durable
      // open human request (shared exhaustion transition); never loops/passes.
      plan.review = exhaustedPlanReviewState(review, {
        now,
        revision: plan.revision,
        round,
        digest: plan.digest,
        errorReason: 'rounds-exhausted',
        reviewerPreset: limits.reviewerPreset,
        reviewerModel: limits.reviewerModel,
      })
      state.revision = (state.revision ?? 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({ at: now, type: 'plan.review', planRevision: plan.revision, text: `plan review r${plan.revision} round ${round}: maxRounds ${limits.maxRounds} exhausted; revise refused, plan parked as needs-human` })
      return { ok: false, error: `plan review for revision ${plan.revision} exhausted maxRounds=${limits.maxRounds}; the plan is parked as needs-human — decide pass or reject (or start a fresh plan edit)`, code: 'plan-review-blocked', status: 'exhausted', planRevision: plan.revision, round, reviewStatus: 'exhausted', revision: state.revision }
    }
    let knownTerminalIds = []
    try {
      const archive = await tower.archiveIndex()
      if (archive?.ok && Array.isArray(archive.missions)) knownTerminalIds = archive.missions.map((entry) => entry.id).filter((id) => typeof id === 'string')
    } catch { /* advisory */ }
    const previousRow = (Array.isArray(plan.reviews) ? plan.reviews : []).filter((row) => row && row.revision === plan.revision && row.round === round).pop()
    const previousFindings = (previousRow?.findings ?? []).map((finding) => typeof finding === 'string' ? finding : `${finding.title}: ${finding.summary}`)
    const previousSuggestions = Array.isArray(previousRow?.suggestions) ? previousRow.suggestions : []
    const editInput = { expectedRevision: plan.revision, operations: input.edits, ...(opinion ? { note: `human revise: ${opinion}` } : {}) }
    // #444: human revise is an accepted plan edit through this same transaction,
    // so it appends one immutable record with the acting tower operator identity.
    const edited = applyHotEdit(state, editInput, { now, knownTerminalIds, read: { commit: state.baseCommit ?? state.snapshotCommit ?? undefined, dirty: [] }, actor: options.actor })
    const draft = /** @type {Record<string, any>} */ (edited.state)
    // The previous revision's round records the human revise decision.
    const human = { decision: 'revise', opinion, by: 'human', at: now, ...(typeof input.authorizationRef === 'string' && input.authorizationRef.trim() ? { authorizationRef: boundPlanText(input.authorizationRef.trim(), 200) } : {}) }
    for (let i = draft.plan.reviews.length - 1; i >= 0; i -= 1) {
      const row = draft.plan.reviews[i]
      if (row && row.revision === plan.revision && row.round === round) {
        row.human = human
        break
      }
    }
    const nextRevision = draft.plan.revision
    const nextRound = round + 1
    draft.plan.review = armPlanReview(draft, { now, config, round: nextRound, humanOpinion: opinion, previousFindings, previousSuggestions })
    const scheduler = draft.scheduler
    if (isPlainObject(scheduler?.workflow) && (scheduler.workflow.status === 'idle' || scheduler.workflow.status === 'completed')) {
      scheduler.workflow.status = 'active'
      scheduler.workflow.startedAt = scheduler.workflow.startedAt ?? now
      scheduler.workflow.completedAt = null
      scheduler.workflow.campaignRevision = nextRevision
    }
    draft.revision = (draft.revision ?? 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    await tower.appendActivity({ at: now, type: 'plan.review', planRevision: nextRevision, text: `plan review human revise r${plan.revision} round ${round} -> r${nextRevision} round ${nextRound}: ${edited.applied.map((entry) => `${entry.op} ${entry.missionId ?? ''}`.trim()).join(', ')}${opinion ? ` — opinion: ${boundPlanText(opinion, 300)}` : ''}; review re-armed with previous findings` })
    await emitPlanRevised(tower, draft, { planRevision: nextRevision, now, operations: edited.applied.map((entry) => entry.op), summary: `human revise: revision ${nextRevision}`, source: 'human-revise' })
    return {
      decision: 'revise',
      previousRevision: plan.revision,
      planRevision: nextRevision,
      round: nextRound,
      applied: edited.applied,
      reviewStatus: 'pending',
      revision: draft.revision,
      summary: `human revise applied ${edited.applied.length} edit(s) as plan revision ${nextRevision}; review re-armed at round ${nextRound}`,
    }
  })
}

/**
 * Record one explicit human pass/revise/reject decision, serialized with
 * in-process scheduled side effects so a claimed merge/spawn cannot overtake a
 * concurrent human gate change.
 * @param {any} tower
 * @param {{ expectedRevision?: number, decision: 'pass'|'revise'|'reject', opinion?: string, edits?: any[], authorizationRef?: string }} input
 * @param {{ now?: number, actor?: any }} [options]
 */
export async function resolveHumanPlanDecision(tower, input, options = {}) {
  return withPlanActionGate(tower, () => resolveHumanPlanDecisionBody(tower, input, options))
}

export { PLAN_REVIEW_QUESTION_ID, PLAN_REVIEW_OPTIONS }
