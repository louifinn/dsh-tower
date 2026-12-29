// Authoritative plan evidence ledger and attempt/revision binding (#445).
//
// One optional additive `plan.evidenceLog[]` array (with monotonic
// `plan.evidenceSeq`) on existing schema v5 retains the immutable evidence
// metadata for the plan cycle: plan auto-review verdicts, per-node reviewer
// verdicts, artifact human acceptance, evidence/test/check runs and merge
// authorization. Every node record names the exact tuple it examined:
// `(planRevision, inputDigest, attemptId, reviewedCommit)`. Records are
// append-only and never trimmed; the existing bounded/display arrays
// (`plan.reviews`, `state.reviews`, `mission.testRuns`) remain operational
// projections or payload carriers and are not authoritative for binding.
//
// The ledger stores identifiers, digests, states, timestamps and bounded
// actor/source metadata only: never raw prompts, transcripts, tool output
// bodies, reviewer findings text or chain-of-thought. This module is pure
// domain: no clock, lock, I/O or Host dependency.
// @ts-check
import {
  canonicalPlanInputSnapshot,
  planSnapshotDigest,
} from './revisions.js'
import { TowerToolError } from '../errors.js'
import {
  attemptMatchesCurrentPlanNode,
  findPlanAttemptForActor,
  latestWorkerPlanAttempt,
  planAttemptLog,
  planAttemptVisibleToActor,
  planAttemptById,
} from './attempts.js'
import { isReviewExempt, latestReview, reviewsForBranch } from '../integration/review.js'
import { shapeFor } from '../shapes/index.js'
import { isWorkerRole, isReviewerRole } from '../roles.js'
import { evidenceEntries, EVIDENCE_SOURCE } from '../evidence.js'
import {
  PLAN_EVIDENCE_KINDS,
  PLAN_EVIDENCE_TEXT_MAX,
  planEvidenceLogError,
  reviewBindingFieldsError,
} from './evidence-validation.js'
export { PLAN_EVIDENCE_KINDS, PLAN_EVIDENCE_TEXT_MAX, planEvidenceLogError, reviewBindingFieldsError } from './evidence-validation.js'

export const PLAN_EVIDENCE_FIELD = 'evidenceLog'
export const PLAN_EVIDENCE_SEQ_FIELD = 'evidenceSeq'
export const PLAN_EVIDENCE_DEFAULT_LIMIT = 20
export const PLAN_EVIDENCE_MAX_LIMIT = 100
const SHA256_HEX = /^[0-9a-f]{64}$/
const PLAN_REVIEW_VERDICTS = Object.freeze(['pass', 'needs-human', 'reject'])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/** @param {unknown} value @param {number} max @returns {string} */
function clipText(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Read-only authoritative evidence ledger array (absent means legacy state with
 * no durable evidence ledger yet).
 * @param {any} plan
 * @returns {Array<Record<string, any>>}
 */
export function planEvidenceLog(plan) {
  return isPlainObject(plan) && Array.isArray(plan.evidenceLog) ? plan.evidenceLog : []
}

/** @param {Record<string, any>} plan */
export function ensurePlanEvidenceLedger(plan) {
  if (!isPlainObject(plan)) return
  if (!Array.isArray(plan.evidenceLog)) plan.evidenceLog = []
  if (!Number.isInteger(plan.evidenceSeq) || plan.evidenceSeq < 0) plan.evidenceSeq = plan.evidenceLog.length
}

/**
 * Canonical SHA-256 digest of the plan-bearing input snapshot at the current
 * state (task text/content only; mutable task progress is excluded). Plan-level
 * evidence (auto-review) is bound to this digest and plan revision.
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function currentPlanInputDigest(state) {
  return planSnapshotDigest(canonicalPlanInputSnapshot(state))
}

/**
 * Append one immutable evidence metadata record. Refuses missing/invalid
 * binding fields so a malformed evidence claim can never be recorded; a
 * matching `dedupeKey` returns the existing immutable record unchanged.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} input
 * @returns {Record<string, any>}
 */
export function appendPlanEvidence(state, input) {
  if (!isPlainObject(state?.plan)) throw new TypeError('appendPlanEvidence requires a plan state draft')
  const plan = state.plan
  ensurePlanEvidenceLedger(plan)
  const kind = String(input?.kind ?? '')
  if (!PLAN_EVIDENCE_KINDS.includes(kind)) throw new TypeError(`unknown plan evidence kind ${JSON.stringify(kind)}`)
  if (isNonEmptyString(input.dedupeKey)) {
    const existing = plan.evidenceLog.find((entry) => entry && entry.dedupeKey === input.dedupeKey)
    if (existing) return existing
  }
  if (!Number.isInteger(input.planRevision) || input.planRevision < 1) throw new TypeError('plan evidence requires a positive planRevision')
  if (typeof input.inputDigest !== 'string' || !SHA256_HEX.test(input.inputDigest)) throw new TypeError('plan evidence requires a SHA-256 inputDigest')
  const at = Number.isFinite(input.at) ? Number(input.at) : 0
  const seq = plan.evidenceSeq + 1
  plan.evidenceSeq = seq
  /** @type {Record<string, any>} */
  const record = {
    id: `plan-evidence-${seq}`,
    seq,
    kind,
    at,
    planRevision: input.planRevision,
    inputDigest: input.inputDigest,
  }
  if (kind === 'plan-review') {
    if (!PLAN_REVIEW_VERDICTS.includes(input.verdict)) throw new TypeError('plan-review evidence verdict is invalid')
    if (!['reviewer', 'human'].includes(input.decidedBy)) throw new TypeError('plan-review evidence decidedBy is invalid')
    record.verdict = input.verdict
    record.decidedBy = input.decidedBy
    if (isNonEmptyString(input.reviewId)) record.reviewId = clipText(input.reviewId, 160)
    if (Number.isInteger(input.round) && input.round >= 1) record.round = input.round
    if (isNonEmptyString(input.authorizationRef)) record.authorizationRef = clipText(input.authorizationRef, 240)
  } else {
    if (!isNonEmptyString(input.missionId) || input.missionId.length > 128) throw new TypeError('plan evidence requires missionId')
    if (!isNonEmptyString(input.attemptId) || input.attemptId.length > 260) throw new TypeError('plan evidence requires attemptId')
    if (!isNonEmptyString(input.reviewedCommit) || input.reviewedCommit.length > 80) throw new TypeError('plan evidence requires reviewedCommit')
    record.missionId = input.missionId
    record.attemptId = input.attemptId
    record.reviewedCommit = input.reviewedCommit
    if (kind === 'review-verdict') {
      if (!isNonEmptyString(input.reviewId) || input.reviewId.length > 160) throw new TypeError('review evidence requires reviewId')
      if (!isNonEmptyString(input.status) || input.status.length > 80) throw new TypeError('review evidence requires status')
      if (!isNonEmptyString(input.mergeVerdict) || input.mergeVerdict.length > 80) throw new TypeError('review evidence requires mergeVerdict')
      record.reviewId = input.reviewId
      record.status = input.status
      record.mergeVerdict = input.mergeVerdict
      if (Number.isInteger(input.round) && input.round >= 1) record.round = input.round
      if (isNonEmptyString(input.reviewerAttemptId)) record.reviewerAttemptId = input.reviewerAttemptId
    } else if (kind === 'acceptance') {
      record.decision = 'accepted'
      record.decidedBy = 'human'
    } else if (kind === 'evidence-run') {
      if (!isNonEmptyString(input.runId) || input.runId.length > 160) throw new TypeError('evidence-run requires runId')
      if (!isNonEmptyString(input.runKind) || input.runKind.length > 80) throw new TypeError('evidence-run requires runKind')
      if (typeof input.ok !== 'boolean') throw new TypeError('evidence-run requires ok boolean')
      record.runId = input.runId
      record.runKind = input.runKind
      record.ok = input.ok
      if (isNonEmptyString(input.name)) record.name = clipText(input.name, PLAN_EVIDENCE_TEXT_MAX)
      if (isNonEmptyString(input.producerAttemptId)) record.producerAttemptId = input.producerAttemptId
    } else if (kind === 'merge-authorization') {
      if (!['scheduler', 'manual'].includes(input.source)) throw new TypeError('merge-authorization evidence source is invalid')
      record.source = input.source
      if (isNonEmptyString(input.actionId)) record.actionId = clipText(input.actionId, 200)
      if (isNonEmptyString(input.reviewId)) record.reviewId = clipText(input.reviewId, 160)
    }
  }
  if (isNonEmptyString(input.dedupeKey)) record.dedupeKey = clipText(input.dedupeKey, PLAN_EVIDENCE_TEXT_MAX)
  plan.evidenceLog.push(record)
  return record
}

/**
 * Append one authoritative plan-level auto-review verdict bound to the exact
 * revision and canonical plan snapshot digest the reviewer/human examined.
 * @param {Record<string, any>} state
 * @param {{ at: number, verdict: string, decidedBy: 'reviewer'|'human', reviewId?: string, round?: number, authorizationRef?: string }} input
 */
export function appendPlanReviewEvidence(state, input) {
  const plan = state?.plan
  if (!isPlainObject(plan) || !Number.isInteger(plan.revision) || plan.revision < 1) throw new TypeError('plan review evidence requires a plan revision')
  const inputDigest = currentPlanInputDigest(state)
  const revision = plan.revision
  const reviewId = isNonEmptyString(input.reviewId) ? input.reviewId : undefined
  const reviewRound = typeof input.round === 'number' && Number.isInteger(input.round) && input.round >= 1 ? input.round : undefined
  return appendPlanEvidence(state, {
    kind: 'plan-review',
    at: input.at,
    planRevision: revision,
    inputDigest,
    verdict: input.verdict,
    decidedBy: input.decidedBy,
    ...(reviewId ? { reviewId } : {}),
    ...(reviewRound !== undefined ? { round: reviewRound } : {}),
    ...(isNonEmptyString(input.authorizationRef) ? { authorizationRef: input.authorizationRef } : {}),
    dedupeKey: `plan-review:${revision}:${reviewId ?? 'none'}:${reviewRound ?? 0}:${input.decidedBy}:${input.verdict}`,
  })
}

/**
 * Latest authoritative plan-review evidence record matching a revision and
 * canonical digest, or null. Old passes remain in the ledger as history but do
 * not match a later revision or changed plan input.
 * @param {Record<string, any>} state
 * @param {{ revision?: number, inputDigest?: string }} [target]
 * @returns {Record<string, any> | null}
 */
export function latestPlanReviewEvidence(state, target = {}) {
  const plan = state?.plan
  if (!isPlainObject(plan)) return null
  const revision = target.revision !== undefined ? target.revision : plan.revision
  const inputDigest = target.inputDigest !== undefined ? target.inputDigest : currentPlanInputDigest(state)
  let latest = null
  for (const entry of planEvidenceLog(plan)) {
    if (!entry || entry.kind !== 'plan-review') continue
    if (entry.planRevision !== revision || entry.inputDigest !== inputDigest) continue
    latest = entry
  }
  return latest
}

/**
 * Whether the evidence ledger is authoritative for plan-level auto-review. A
 * legacy plan may have no `evidenceLog` at all; the first unrelated evidence
 * write (a test receipt, acceptance or review-verdict) initializes that array
 * without creating a plan-review record, and must not retroactively invalidate
 * a valid legacy passed marker. Authoritative mode begins only once the ledger
 * actually carries a `plan-review` record; from then on a marker alone never
 * satisfies the gate.
 * @param {any} plan @returns {boolean}
 */
export function hasAuthoritativePlanReviewLedger(plan) {
  return isPlainObject(plan) && planEvidenceLog(plan).some((entry) => entry && entry.kind === 'plan-review')
}

/**
 * Append one immutable reviewer verdict evidence record from the persisted
 * bound review row.
 * @param {Record<string, any>} state @param {Record<string, any>} review
 */
export function appendReviewVerdictEvidence(state, review) {
  return appendPlanEvidence(state, {
    kind: 'review-verdict',
    at: Number.isFinite(review?.at) ? review.at : 0,
    planRevision: review?.planRevision,
    inputDigest: review?.inputDigest,
    missionId: review?.missionId,
    attemptId: review?.attemptId,
    reviewedCommit: review?.reviewedCommit,
    reviewId: review?.id,
    status: review?.status,
    mergeVerdict: review?.mergeVerdict,
    ...(Number.isInteger(review?.round) ? { round: review.round } : {}),
    ...(isNonEmptyString(review?.reviewerAttemptId) ? { reviewerAttemptId: review.reviewerAttemptId } : {}),
    dedupeKey: `review-verdict:${review?.id}`,
  })
}

/**
 * Append one immutable human artifact-acceptance evidence record bound to the
 * worker attempt/revision/digest and accepted tip it examined.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {Record<string, any>} acceptance
 */
export function appendAcceptanceEvidence(state, mission, acceptance) {
  if (!isPlainObject(acceptance) || !isNonEmptyString(acceptance.attemptId)) return null
  return appendPlanEvidence(state, {
    kind: 'acceptance',
    at: Number.isFinite(acceptance.at) ? acceptance.at : 0,
    planRevision: acceptance.planRevision,
    inputDigest: acceptance.inputDigest,
    missionId: mission?.id,
    attemptId: acceptance.attemptId,
    reviewedCommit: acceptance.tip,
    dedupeKey: `acceptance:${mission?.id}:${acceptance.attemptId}:${acceptance.tip}`,
  })
}

/**
 * Append one immutable evidence-run receipt record (discovery, verify, check or
 * red-proof) bound to the attempt that actually ran/examined the committed tip.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {Record<string, any>} receipt @param {{ planRevision: number, inputDigest: string, attemptId: string, producerAttemptId?: string }} binding @param {{ runKind?: string, runId?: string, name?: string, reviewedCommit?: string }} [details]
 */
export function appendEvidenceRunEvidence(state, mission, receipt, binding, details = {}) {
  if (!isPlainObject(binding) || !isNonEmptyString(binding.attemptId)) return null
  const runId = isNonEmptyString(receipt?.id) ? receipt.id : isNonEmptyString(details.runId) ? details.runId : 'unknown'
  const runKind = isNonEmptyString(details.runKind) ? details.runKind : isNonEmptyString(receipt?.kind) ? receipt.kind : 'evidence'
  const commit = isNonEmptyString(details.reviewedCommit)
    ? details.reviewedCommit
    : isNonEmptyString(receipt?.commit)
      ? receipt.commit
      : isNonEmptyString(receipt?.tip)
        ? receipt.tip
        : isNonEmptyString(receipt?.tipCommit) ? receipt.tipCommit : 'unknown'
  return appendPlanEvidence(state, {
    kind: 'evidence-run',
    at: Number.isFinite(receipt?.recordedAt) ? receipt.recordedAt : Number.isFinite(receipt?.at) ? receipt.at : Date.now(),
    planRevision: binding.planRevision,
    inputDigest: binding.inputDigest,
    missionId: mission?.id,
    attemptId: binding.attemptId,
    reviewedCommit: String(commit).slice(0, 80),
    runId: String(runId).slice(0, 160),
    runKind: String(runKind).slice(0, 80),
    ok: receipt?.ok === true,
    ...(isNonEmptyString(details.name ?? receipt?.name) ? { name: details.name ?? receipt.name } : {}),
    ...(isNonEmptyString(binding.producerAttemptId) ? { producerAttemptId: binding.producerAttemptId } : {}),
  })
}

/**
 * Append the immutable merge authorization record for the current worker
 * attempt/tuple and exact reviewed/merged commit. Only a still-current node
 * attempt (its frozen node content equals the live plan input) may authorize a
 * merge; legacy nodes without scheduler attempts keep existing behaviour.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {{ at: number, reviewedCommit?: string, source: 'scheduler'|'manual', actionId?: string, reviewId?: string }} input
 */
export function appendMergeAuthorizationEvidence(state, mission, input) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  if (!worker) return null
  // #448: a fenced attempt can never authorize merge/landing.
  if (worker.state === 'fenced') return null
  if (!attemptMatchesCurrentPlanNode(state, worker)) return null
  const reviewedCommit = isNonEmptyString(input?.reviewedCommit) ? String(input.reviewedCommit).slice(0, 80) : ''
  if (!reviewedCommit || reviewedCommit === 'unknown') return null
  return appendPlanEvidence(state, {
    kind: 'merge-authorization',
    at: Number.isFinite(input?.at) ? Number(input.at) : 0,
    planRevision: worker.planRevision,
    inputDigest: worker.inputDigest,
    missionId: mission.id,
    attemptId: worker.attemptId,
    reviewedCommit,
    source: input.source === 'scheduler' ? 'scheduler' : 'manual',
    ...(isNonEmptyString(input.actionId) ? { actionId: input.actionId } : {}),
    ...(isNonEmptyString(input.reviewId) ? { reviewId: input.reviewId } : {}),
    dedupeKey: `merge-authorization:${worker.attemptId}:${reviewedCommit}`,
  })
}

/**
 * Binding tuple for a new human acceptance record on a plan node, or null on
 * legacy/non-plan missions with no scheduler worker attempt.
 * @param {Record<string, any>} state @param {Record<string, any>} mission
 */
export function acceptanceBindingForState(state, mission) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  if (!worker) return null
  if (worker.state === 'fenced') {
    throw new TowerToolError('invalid-transition', `worker attempt ${worker.attemptId} on ${mission?.id} is fenced; human acceptance cannot be bound to fenced work`, { details: { reason: 'plan-attempt-fenced', attemptId: worker.attemptId, submission: 'acceptance' } })
  }
  return { planRevision: worker.planRevision, inputDigest: worker.inputDigest, attemptId: worker.attemptId }
}

/**
 * #445: verify that a scheduler reviewer attempt's frozen review.subject is a
 * retained worker attempt tuple and still equals the node's current worker
 * attempt/revision/digest. Reviewer verdicts and reviewer-produced evidence
 * derive their subject from this frozen tuple; an unknown subject or a stale
 * subject (a predecessor worker attempt) fails closed and can never be attached
 * to a successor attempt.
 * @param {any} plan @param {Record<string, any>} mission @param {Record<string, any>} reviewerAttempt @param {Record<string, any> | null | undefined} worker
 * @returns {string | null}
 */
function reviewerSubjectProblem(plan, mission, reviewerAttempt, worker) {
  const label = String(reviewerAttempt?.attemptId ?? 'unknown')
  const subject = reviewerAttempt?.inputSnapshot?.review?.subject
  if (!isPlainObject(subject)) return `reviewer attempt ${label} has no frozen review subject`
  if (!isNonEmptyString(subject.attemptId) || subject.attemptId === 'unknown') {
    return `reviewer attempt ${label} has an unknown frozen subject worker attempt; it cannot bind a verdict or evidence to any worker attempt`
  }
  if (!Number.isInteger(subject.planRevision) || subject.planRevision < 1) return `reviewer attempt ${label} has an invalid frozen subject plan revision`
  if (typeof subject.inputDigest !== 'string' || !SHA256_HEX.test(subject.inputDigest)) return `reviewer attempt ${label} has an invalid frozen subject input digest`
  const subjectWorker = planAttemptById(plan, subject.attemptId)
  if (!subjectWorker || subjectWorker.missionId !== mission?.id || !isWorkerRole(subjectWorker.role)) {
    return `reviewer attempt ${label} froze subject worker attempt ${subject.attemptId} which is not a retained worker attempt for mission ${String(mission?.id)}`
  }
  if (subjectWorker.planRevision !== subject.planRevision || subjectWorker.inputDigest !== subject.inputDigest) {
    return `reviewer attempt ${label} froze a subject tuple that does not match retained worker attempt ${subjectWorker.attemptId}`
  }
  if (!worker) {
    return `reviewer attempt ${label} examined worker attempt ${subjectWorker.attemptId}, but mission ${String(mission?.id)} has no current worker attempt`
  }
  if (subjectWorker.attemptId !== worker.attemptId || subject.planRevision !== worker.planRevision || subject.inputDigest !== worker.inputDigest) {
    return `reviewer attempt ${label} examined worker attempt ${subjectWorker.attemptId} at plan revision ${subjectWorker.planRevision} (digest ${subjectWorker.inputDigest.slice(0, 12)}), not the current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision} (digest ${worker.inputDigest.slice(0, 12)}); the old reviewer cannot bind a verdict or evidence to a successor attempt`
  }
  return null
}

/**
 * Binding for one reviewer verdict submission. A scheduler reviewer attempt
 * derives its subject tuple from its own frozen `review.subject` and fails
 * closed when that subject is unknown or is not the current worker
 * attempt/revision/digest. A non-scheduler caller (tower break-glass or manual
 * reviewer with no durable reviewer attempt) binds to the current worker
 * attempt as before; legacy nodes without any worker attempt stay unbound.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {any} caller roster row
 */
export function reviewSubmissionBinding(state, mission, caller) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  const reviewerAttempt = findPlanAttemptForActor(state?.plan, mission.id, caller, { role: 'reviewer' })
  if (reviewerAttempt) {
    // #448: stale subject/attempt errors keep their existing precedence; a
    // fenced reviewer or a fenced worker subject can never bind a new verdict,
    // and an already-terminal reviewer attempt is arbitrated before binding.
    const problem = reviewerSubjectProblem(state?.plan, mission, reviewerAttempt, worker)
    if (problem) throw new TowerToolError('invalid-transition', problem)
    if (reviewerAttempt.state === 'fenced') {
      throw new TowerToolError('invalid-transition', `reviewer attempt ${reviewerAttempt.attemptId} is fenced; its verdict is late output and cannot bind review or evidence for ${mission.id}`, { details: { reason: 'plan-attempt-fenced', attemptId: reviewerAttempt.attemptId, submission: 'review-verdict' } })
    }
    if (worker?.state === 'fenced') {
      throw new TowerToolError('invalid-transition', `worker attempt ${worker.attemptId} on ${mission.id} is fenced; a review verdict about fenced work is refused and cannot bind review or evidence`, { details: { reason: 'plan-attempt-fenced', attemptId: worker.attemptId, submission: 'review-verdict' } })
    }
    if (reviewerAttempt.state === 'terminal') {
      throw new TowerToolError('invalid-transition', `reviewer attempt ${reviewerAttempt.attemptId} already recorded terminal outcome ${String(reviewerAttempt.terminalOutcome)}; a second verdict cannot bind review or evidence for ${mission.id}`, { details: { reason: 'plan-attempt-terminal', attemptId: reviewerAttempt.attemptId, submission: 'review-verdict' } })
    }
    return {
      planRevision: /** @type {Record<string, any>} */ (worker).planRevision,
      inputDigest: /** @type {Record<string, any>} */ (worker).inputDigest,
      attemptId: /** @type {Record<string, any>} */ (worker).attemptId,
      reviewerAttemptId: reviewerAttempt.attemptId,
      reviewerInputDigest: reviewerAttempt.inputDigest,
    }
  }
  if (!worker) return null
  return {
    planRevision: worker.planRevision,
    inputDigest: worker.inputDigest,
    attemptId: worker.attemptId,
  }
}

/**
 * Binding for a new evidence/test/check receipt. A worker actor binds to its
 * own durable attempt; a reviewer actor binds to the worker attempt frozen in
 * its review subject (with the reviewer recorded as producer); the tower or an
 * unbound actor binds to the node's latest worker attempt.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {any} actor
 * @returns {{ planRevision: number, inputDigest: string, attemptId: string, producerAttemptId?: string } | null}
 */
export function evidenceRunBindingForState(state, mission, actor) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  if (!worker) return null
  const actingActor = isPlainObject(actor)
    ? { ...actor, ...(isNonEmptyString(actor.name) ? {} : isNonEmptyString(actor.by) ? { name: actor.by } : {}) }
    : actor
  const acting = findPlanAttemptForActor(state?.plan, mission.id, actingActor)
  // #448: fenced/terminal attempts cannot add authoritative evidence. Reviewer
  // subject errors keep precedence for stale reviewers; fenced work stays
  // dirty until #449 confirmed-stop recovery, never repaired by late receipts.
  // #448: only fenced or replaced (stale) attempts are refused here. A current
  // worker that already completed may still record its own post-completion
  // evidence run (existing #445 visibility behaviour); it can never bind to a
  // successor or to fenced work.
  const replaced = (attempt) => attempt.state === 'terminal' && planAttemptLog(state?.plan).some((entry) => entry && entry.missionId === attempt.missionId && entry.role === attempt.role && entry.seq > attempt.seq)
  if (isWorkerRole(acting?.role)) {
    if (acting.state === 'fenced') throw new TowerToolError('invalid-transition', `worker attempt ${acting.attemptId} on ${mission.id} is fenced; late evidence is refused and cannot change authoritative evidence or the worktree gate`, { details: { reason: 'plan-attempt-fenced', attemptId: acting.attemptId, submission: 'evidence' } })
    if (replaced(acting)) throw new TowerToolError('invalid-transition', `worker attempt ${acting.attemptId} on ${mission.id} was replaced by a newer attempt; stale evidence is refused and cannot change authoritative evidence`, { details: { reason: 'plan-attempt-stale', attemptId: acting.attemptId, submission: 'evidence' } })
    return { planRevision: acting.planRevision, inputDigest: acting.inputDigest, attemptId: acting.attemptId }
  }
  if (isReviewerRole(acting?.role)) {
    const problem = reviewerSubjectProblem(state?.plan, mission, acting, worker)
    if (problem) throw new TowerToolError('invalid-transition', problem)
    if (acting.state === 'fenced' || worker?.state === 'fenced') {
      const target = acting.state === 'fenced' ? acting : worker
      throw new TowerToolError('invalid-transition', `attempt ${target?.attemptId} on ${mission.id} is fenced; late reviewer evidence is refused and cannot change authoritative evidence`, { details: { reason: 'plan-attempt-fenced', attemptId: target?.attemptId, submission: 'evidence' } })
    }
    if (replaced(acting)) throw new TowerToolError('invalid-transition', `reviewer attempt ${acting.attemptId} on ${mission.id} was replaced by a newer attempt; stale evidence is refused and cannot change authoritative evidence`, { details: { reason: 'plan-attempt-stale', attemptId: acting.attemptId, submission: 'evidence' } })
    return {
      planRevision: worker.planRevision,
      inputDigest: worker.inputDigest,
      attemptId: worker.attemptId,
      producerAttemptId: acting.attemptId,
    }
  }
  if (worker.state === 'fenced') {
    throw new TowerToolError('invalid-transition', `worker attempt ${worker.attemptId} on ${mission.id} is fenced; no authoritative evidence can be attached while its mutation rights are revoked`, { details: { reason: 'plan-attempt-fenced', attemptId: worker.attemptId, submission: 'evidence' } })
  }
  return { planRevision: worker.planRevision, inputDigest: worker.inputDigest, attemptId: worker.attemptId }
}

/**
 * Evaluate the latest reviewer verdict against the node's current worker
 * attempt. `legacy` preserves non-scheduler/manual plan behaviour; once a
 * durable scheduler worker attempt exists, only a clean/appropriate verdict
 * bound to that exact attempt/revision/digest and recorded in the authoritative
 * evidence ledger applies. The older verdict stays readable in history.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {string|null|undefined} branch
 * @returns {Record<string, any>}
 */
export function evaluateReviewEvidence(state, mission, branch) {
  const rows = /** @type {any[]} */ (reviewsForBranch(state?.reviews ?? [], branch ?? null))
  const rawLatest = /** @type {Record<string, any> | null} */ (latestReview(rows))
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  if (!worker) {
    return { mode: 'legacy', applicable: true, coversCurrentInput: true, review: rawLatest, rawLatest, problem: null, ledgerRecord: null, worker: null }
  }
  const coversCurrentInput = attemptMatchesCurrentPlanNode(state, worker)
  const records = planEvidenceLog(state?.plan).filter((entry) => entry && entry.kind === 'review-verdict'
    && entry.missionId === mission.id
    && entry.attemptId === worker.attemptId
    && entry.planRevision === worker.planRevision
    && entry.inputDigest === worker.inputDigest)
  const tail = records.length > 0 ? records[records.length - 1] : null
  if (!tail) {
    let problem = null
    if (rawLatest) {
      const bound = rawLatest.attemptId !== undefined || rawLatest.planRevision !== undefined || rawLatest.inputDigest !== undefined
      problem = bound
        ? `latest review ${rawLatest.id} is bound to attempt ${String(rawLatest.attemptId ?? 'unknown')} at plan revision ${String(rawLatest.planRevision ?? 'unknown')} (digest ${String(rawLatest.inputDigest ?? 'unknown').slice(0, 12)}), not the current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision} (digest ${worker.inputDigest.slice(0, 12)}); the new attempt must earn its own review`
        : `latest review ${rawLatest.id} has no plan attempt binding (legacy/unknown-provenance) and cannot satisfy current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision} (digest ${worker.inputDigest.slice(0, 12)})`
    }
    return { mode: 'bound', applicable: false, coversCurrentInput, review: null, rawLatest, problem, ledgerRecord: null, worker }
  }
  const row = /** @type {Record<string, any> | null} */ (rows.find((entry) => entry && entry.id === tail.reviewId) ?? null)
  if (!row) {
    return {
      mode: 'bound', applicable: false, coversCurrentInput, review: null, rawLatest, ledgerRecord: tail, worker,
      problem: `authoritative review evidence ${tail.id} (${tail.reviewId}) for worker attempt ${worker.attemptId} has no retained review row; refusing to inherit ambiguous evidence`,
    }
  }
  // #445: a verdict produced by a durable reviewer attempt is valid only for
  // the subject frozen on that attempt. Re-verify the producer here so even a
  // tampered/misbound ledger record can never inherit a successor attempt.
  let producerProblem = null
  if (tail.reviewerAttemptId !== undefined) {
    const producerAttempt = planAttemptById(state.plan, tail.reviewerAttemptId)
    if (!producerAttempt || !isReviewerRole(producerAttempt.role)) {
      producerProblem = `reviewer attempt ${tail.reviewerAttemptId} is not a retained reviewer attempt`
    } else {
      producerProblem = reviewerSubjectProblem(state.plan, mission, producerAttempt, worker)
      if (producerProblem === null && row.reviewerAttemptId !== tail.reviewerAttemptId) {
        producerProblem = `authoritative review evidence ${tail.id} names producer attempt ${tail.reviewerAttemptId}, but its review row names ${String(row.reviewerAttemptId ?? 'none')}`
      }
      if (producerProblem === null && row.reviewerInputDigest !== undefined && row.reviewerInputDigest !== producerAttempt.inputDigest) {
        producerProblem = `authoritative review evidence ${tail.id} names producer attempt ${tail.reviewerAttemptId}, but its review row carries a different reviewer input digest`
      }
    }
  } else if (row.reviewerAttemptId !== undefined) {
    producerProblem = `authoritative review evidence ${tail.id} has no producer attempt, but its review row names reviewer attempt ${row.reviewerAttemptId}`
  }
  const consistent = producerProblem === null
    && row.missionId === mission.id
    && row.attemptId === worker.attemptId
    && row.planRevision === worker.planRevision
    && row.inputDigest === worker.inputDigest
    && row.reviewedCommit === tail.reviewedCommit
    && row.status === tail.status
    && row.mergeVerdict === tail.mergeVerdict
  if (!consistent) {
    return {
      mode: 'bound', applicable: false, coversCurrentInput, review: null, rawLatest, ledgerRecord: tail, worker,
      problem: producerProblem
        ? `authoritative review evidence ${tail.id} (${tail.reviewId}) for worker attempt ${worker.attemptId} has an unverified producer: ${producerProblem}; refusing to inherit ambiguous evidence`
        : `authoritative review evidence ${tail.id} (${tail.reviewId}) for worker attempt ${worker.attemptId} is inconsistent with its review row; refusing to inherit ambiguous evidence`,
    }
  }
  return { mode: 'bound', applicable: true, coversCurrentInput, review: row, rawLatest, problem: null, ledgerRecord: tail, worker }
}

/**
 * Evidence-only revalidation for a pending spawn-reviewer or merge intent.
 * Returns a stable scheduler blocker reason (existing vocabulary) or null when
 * the bound evidence still allows the action. Legacy/unregistered plan nodes
 * with no durable scheduler worker attempt keep the historical latest-review
 * admission rules.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {'spawn-reviewer'|'merge'} kind @param {any} config
 * @returns {string | null}
 */
export function boundSchedulerActionBlocker(state, mission, kind, config) {
  const branch = mission?.worktree?.branch ?? null
  const evidence = evaluateReviewEvidence(state, mission, branch)
  if (kind === 'spawn-reviewer') {
    if (evidence.mode !== 'bound') return latestReview(reviewsForBranch(state?.reviews ?? [], branch) ?? []) ? 'review-already-recorded' : null
    if (!evidence.coversCurrentInput) return 'plan-input-changed'
    if (evidence.applicable && evidence.review) return 'review-already-recorded'
    return null
  }
  if (kind === 'merge') {
    if (shapeFor(mission.kind).fields.acceptance) {
      const acceptance = evaluateAcceptanceEvidence(state, mission)
      if (acceptance.mode === 'bound' && !acceptance.applicable) return 'acceptance-stale'
    }
    if (!isReviewExempt(/** @type {any} */ (mission), config)) {
      if (evidence.mode === 'bound') {
        if (!evidence.coversCurrentInput) return 'plan-input-changed'
        const latest = evidence.applicable ? evidence.review : null
        if (!latest || latest.status !== 'clean' || latest.mergeVerdict === 'hold') return 'review-not-clean'
      } else {
        const latest = latestReview(reviewsForBranch(state?.reviews ?? [], branch) ?? [])
        if (!latest || latest.status !== 'clean' || latest.mergeVerdict === 'hold') return 'review-not-clean'
      }
    }
    return null
  }
  return null
}

/**
 * Bind a new evidence/test/check receipt to the attempt that actually ran it.
 * Returns a problem string when a passing receipt exists but is bound to
 * another attempt/revision or the node input changed since its attempt.
 * @param {Record<string, any>} state @param {Record<string, any>} mission @param {Record<string, any>} receipt
 * @returns {string | null}
 */
export function evidenceReceiptBindingProblem(state, mission, receipt) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  if (!worker) return null
  const bound = receipt?.planRevision === worker.planRevision && receipt?.inputDigest === worker.inputDigest && receipt?.attemptId === worker.attemptId
  if (!bound) {
    const hasBinding = receipt?.planRevision !== undefined || receipt?.inputDigest !== undefined || receipt?.attemptId !== undefined
    if (hasBinding) {
      return `passing receipt ${String(receipt?.id ?? 'unknown')} is bound to attempt ${String(receipt?.attemptId ?? 'unknown')} at plan revision ${String(receipt?.planRevision ?? 'unknown')} (digest ${String(receipt?.inputDigest ?? 'unknown').slice(0, 12)}), not current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision} (digest ${worker.inputDigest.slice(0, 12)}); rerun evidence for the new attempt`
    }
    return `passing receipt ${String(receipt?.id ?? 'unknown')} has no plan attempt binding (legacy/unknown-provenance) and cannot satisfy current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision} (digest ${worker.inputDigest.slice(0, 12)})`
  }
  if (!attemptMatchesCurrentPlanNode(state, worker)) {
    return `plan input for ${mission.id} changed since worker attempt ${worker.attemptId} (plan revision ${worker.planRevision}, digest ${worker.inputDigest.slice(0, 12)}); old evidence runs cover only the frozen attempt and the new input must earn its own`
  }
  return null
}

/** @param {Record<string, any>} state @param {Record<string, any>} mission @param {Record<string, any>} receipt */
export function evidenceReceiptApplies(state, mission, receipt) {
  return evidenceReceiptBindingProblem(state, mission, receipt) === null
}

/**
 * Evaluate an artifact mission's human acceptance record against its current
 * worker attempt. Legacy/manual plan nodes keep existing behaviour (the domain
 * gate still enforces the human record and tip binding).
 * @param {Record<string, any>} state @param {Record<string, any>} mission
 * @returns {Record<string, any>}
 */
export function evaluateAcceptanceEvidence(state, mission) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id)
  if (!worker) return { mode: 'legacy', applicable: true, coversCurrentInput: true, acceptance: mission?.acceptance ?? null, problem: null, worker: null }
  const acceptance = mission?.acceptance ?? null
  if (!acceptance) return { mode: 'bound', applicable: false, coversCurrentInput: attemptMatchesCurrentPlanNode(state, worker), acceptance: null, missing: true, problem: null, worker }
  const covers = attemptMatchesCurrentPlanNode(state, worker)
  const bound = acceptance.planRevision === worker.planRevision && acceptance.inputDigest === worker.inputDigest && acceptance.attemptId === worker.attemptId
  if (!bound) {
    const hasBinding = acceptance.planRevision !== undefined || acceptance.inputDigest !== undefined || acceptance.attemptId !== undefined
    const problem = hasBinding
      ? `human acceptance ${String(acceptance.tip ?? '').slice(0, 12)} is bound to attempt ${String(acceptance.attemptId ?? 'unknown')} at plan revision ${String(acceptance.planRevision ?? 'unknown')} (digest ${String(acceptance.inputDigest ?? 'unknown').slice(0, 12)}), not current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision} (digest ${worker.inputDigest.slice(0, 12)}); the new attempt needs its own human acceptance`
      : `human acceptance ${String(acceptance.tip ?? '').slice(0, 12)} has no plan attempt binding (legacy/unknown-provenance) and cannot satisfy current worker attempt ${worker.attemptId} at plan revision ${worker.planRevision}`
    return { mode: 'bound', applicable: false, coversCurrentInput: covers, acceptance, problem, worker }
  }
  if (!covers) {
    return {
      mode: 'bound', applicable: false, coversCurrentInput: false, acceptance, worker,
      problem: `plan input for ${mission.id} changed since worker attempt ${worker.attemptId} (plan revision ${worker.planRevision}, digest ${worker.inputDigest.slice(0, 12)}); the earlier human acceptance covers only the frozen attempt`,
    }
  }
  return { mode: 'bound', applicable: true, coversCurrentInput: true, acceptance, problem: null, worker }
}

/** @param {Record<string, any>} state @param {Record<string, any>} mission @param {string|null|undefined} branch @param {string|null|undefined} branchTip @param {{ reviewRequired?: boolean, testsRequired?: boolean }} [flags] */
export function boundGateState(state, mission, branch, branchTip, flags = {}) {
  const worker = latestWorkerPlanAttempt(state?.plan, mission?.id) ?? null
  if (!worker) return { mode: 'legacy' }
  const review = evaluateReviewEvidence(state, mission, branch)
  const covers = attemptMatchesCurrentPlanNode(state, worker)
  const reviewApplies = review.mode === 'legacy' ? true : review.applicable && review.coversCurrentInput
  const reviewProblem = review.mode === 'legacy'
    ? null
    : !review.applicable
      ? review.problem
      : !review.coversCurrentInput
        ? `plan input for ${mission.id} changed since worker attempt ${worker.attemptId} (plan revision ${worker.planRevision}, digest ${worker.inputDigest.slice(0, 12)}); old evidence does not cover the changed node`
        : null
  const reviewState = {
    applicable: reviewApplies,
    ...(reviewApplies && review.review ? { reviewId: review.review.id, status: review.review.status, mergeVerdict: review.review.mergeVerdict, reviewedCommit: review.review.reviewedCommit } : {}),
    ...(!reviewApplies && reviewProblem ? { problem: reviewProblem } : {}),
    ...(!reviewApplies && review.rawLatest ? { historicalReviewId: review.rawLatest.id } : {}),
    ...(flags.reviewRequired === false ? { required: false } : {}),
  }
  let acceptanceState = { mode: 'not-applicable' }
  if (shapeFor(mission.kind).fields.acceptance) {
    const acceptance = evaluateAcceptanceEvidence(state, mission)
    if (acceptance.mode === 'legacy') acceptanceState = { mode: 'legacy', applicable: true }
    else if (acceptance.missing) acceptanceState = { mode: 'bound', applicable: false, missing: true }
    else acceptanceState = { mode: 'bound', applicable: acceptance.applicable, ...(acceptance.applicable ? { tip: acceptance.acceptance.tip } : acceptance.problem ? { problem: acceptance.problem } : {}) }
  }
  const discovery = evidenceEntries(shapeFor(mission.kind).evidence, /** @type {any} */ (mission)).find((entry) => entry.source === EVIDENCE_SOURCE.DISCOVERY) ?? null
  let evidenceState = { applicable: false, mode: 'missing' }
  if (discovery) {
    const receipt = discovery.entry
    const problem = evidenceReceiptBindingProblem(state, mission, receipt)
    evidenceState = discovery.ok === true && problem === null
      ? { applicable: true, mode: 'bound', runId: typeof receipt.id === 'string' ? receipt.id : null }
      : { applicable: false, mode: discovery.ok === true ? 'stale' : 'failing', ...(problem ? { problem } : {}), runId: typeof receipt.id === 'string' ? receipt.id : null }
  }
  if (flags.testsRequired === false) evidenceState.required = false
  const auth = planEvidenceLog(state?.plan).filter((record) => record && record.kind === 'merge-authorization' && record.missionId === mission.id && record.attemptId === worker.attemptId && record.planRevision === worker.planRevision && record.inputDigest === worker.inputDigest).slice(-1)[0] ?? null
  return {
    mode: 'bound',
    attemptId: worker.attemptId,
    planRevision: worker.planRevision,
    inputDigest: worker.inputDigest,
    attemptCurrent: covers,
    review: reviewState,
    acceptance: acceptanceState,
    evidence: evidenceState,
    mergeAuthorization: auth ? { evidenceId: auth.id, reviewedCommit: auth.reviewedCommit, source: auth.source, at: auth.at } : null,
  }
}

/** @param {Record<string, any>} record @param {{ operator?: boolean }} [options] @returns {Record<string, any>} */
export function projectPlanEvidenceMetadata(record, options = {}) {
  const operator = options.operator !== false
  const copy = structuredClone(record)
  // The dedupe key is an internal idempotency aid, never part of the read contract.
  delete copy.dedupeKey
  if (!operator) {
    delete copy.reviewerAttemptId
    delete copy.producerAttemptId
    delete copy.source
    delete copy.actionId
    delete copy.authorizationRef
  }
  return copy
}

/**
 * Bounded authoritative evidence metadata page, role-filtered for non-operators
 * (which see only records for their own attempt, never another producer's
 * identity/narrative). Paging never trims the retained ledger. Callers may
 * omit entry bodies (`includeEntries:false`) to keep a combined read inside the
 * Host output budget; total/evidenceSeq/omitted still expose that retained
 * evidence exists and an explicit page (evidenceOffset/evidenceLimit) reads it.
 * @param {any} plan
 * @param {{ offset?: number, limit?: number, operator?: boolean, actor?: any, includeEntries?: boolean }} [options]
 */
export function planEvidencePage(plan, options = {}) {
  const operator = options.operator !== false
  const log = planEvidenceLog(plan)
  let visible = log
  if (!operator) {
    const ownIds = new Set(planAttemptLog(plan).filter((attempt) => planAttemptVisibleToActor(attempt, options.actor)).map((attempt) => attempt.attemptId))
    visible = log.filter((entry) => entry && (
      // Worker-owned records key attemptId to the worker attempt; records a
      // reviewer produced key attemptId to the worker subject they examined and
      // put the producing reviewer in reviewerAttemptId/producerAttemptId. A
      // non-operator sees a record only through its own attempt id in either
      // position, never every record of the worker subject or operator data.
      (typeof entry.attemptId === 'string' && ownIds.has(entry.attemptId))
      || (typeof entry.reviewerAttemptId === 'string' && ownIds.has(entry.reviewerAttemptId))
      || (typeof entry.producerAttemptId === 'string' && ownIds.has(entry.producerAttemptId))
    ))
  }
  const total = visible.length
  if (options.includeEntries === false) {
    return {
      total,
      offset: 0,
      limit: 0,
      entries: [],
      truncated: total > 0,
      nextOffset: total > 0 ? 0 : null,
      omitted: total > 0,
      evidenceSeq: Number.isInteger(plan?.evidenceSeq) ? plan.evidenceSeq : 0,
      scope: operator ? 'operator' : 'own-attempts',
    }
  }
  const rawOffset = Number(options.offset)
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  const rawLimit = Number(options.limit)
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(PLAN_EVIDENCE_MAX_LIMIT, rawLimit) : PLAN_EVIDENCE_DEFAULT_LIMIT
  const entries = visible.slice(offset, offset + limit).map((entry) => projectPlanEvidenceMetadata(entry, { operator }))
  const nextOffset = offset + entries.length < total ? offset + entries.length : null
  return {
    total,
    offset,
    limit,
    entries,
    truncated: offset + entries.length < total,
    nextOffset,
    omitted: false,
    evidenceSeq: Number.isInteger(plan?.evidenceSeq) ? plan.evidenceSeq : 0,
    scope: operator ? 'operator' : 'own-attempts',
  }
}
