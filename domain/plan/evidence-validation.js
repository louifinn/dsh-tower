// Validation vocabulary and structural checks for the #445 plan evidence
// ledger. Split out of evidence.js so the pure append/projection/evaluation
// module stays inside the repository architecture size ceiling. No I/O, clock
// or Host dependency.
// @ts-check
import { planAttemptLog } from './attempts.js'

export const PLAN_EVIDENCE_KINDS = Object.freeze([
  'plan-review', 'review-verdict', 'acceptance', 'evidence-run', 'merge-authorization',
])
export const PLAN_EVIDENCE_TEXT_MAX = 260

const SHA256_HEX = /^[0-9a-f]{64}$/
const PLAN_REVIEW_VERDICTS = Object.freeze(['pass', 'needs-human', 'reject'])
const BASE_KEYS = ['id', 'seq', 'kind', 'at', 'planRevision', 'inputDigest']
const COMMON_OPTIONAL_KEYS = ['dedupeKey']
const KIND_KEYS = Object.freeze({
  'plan-review': new Set([...BASE_KEYS, ...COMMON_OPTIONAL_KEYS, 'verdict', 'reviewId', 'round', 'decidedBy', 'authorizationRef']),
  'review-verdict': new Set([...BASE_KEYS, ...COMMON_OPTIONAL_KEYS, 'missionId', 'attemptId', 'reviewedCommit', 'reviewId', 'status', 'mergeVerdict', 'round', 'reviewerAttemptId']),
  acceptance: new Set([...BASE_KEYS, ...COMMON_OPTIONAL_KEYS, 'missionId', 'attemptId', 'reviewedCommit', 'decision', 'decidedBy']),
  'evidence-run': new Set([...BASE_KEYS, ...COMMON_OPTIONAL_KEYS, 'missionId', 'attemptId', 'reviewedCommit', 'runId', 'runKind', 'ok', 'name', 'producerAttemptId']),
  'merge-authorization': new Set([...BASE_KEYS, ...COMMON_OPTIONAL_KEYS, 'missionId', 'attemptId', 'reviewedCommit', 'source', 'actionId', 'reviewId']),
})

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/** @param {Record<string, any>} value @param {Set<string>} allowed @returns {string | null} */
function unexpectedKey(value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.has(key)) return key
  return null
}

/** @param {any} value @param {number} max @returns {string | null} */
function boundedString(value, max) {
  return isNonEmptyString(value) && value.length <= max ? value : null
}

/**
 * Validate optional plan-attempt binding fields on one review row. A partially
 * malformed binding would silently sort as legacy/unbound, so any present
 * binding must carry the complete exact tuple.
 * @param {Record<string, any>} review
 * @returns {string | null}
 */
export function reviewBindingFieldsError(review) {
  const bindingKeys = ['planRevision', 'inputDigest', 'attemptId', 'reviewerAttemptId', 'reviewerInputDigest']
  if (!bindingKeys.some((key) => review?.[key] !== undefined)) return null
  if (!Number.isInteger(review.planRevision) || review.planRevision < 1) return 'has invalid planRevision binding'
  if (typeof review.inputDigest !== 'string' || !/^[0-9a-f]{64}$/.test(review.inputDigest)) return 'has invalid inputDigest binding'
  if (typeof review.attemptId !== 'string' || review.attemptId.length === 0 || review.attemptId.length > 260) return 'has invalid attemptId binding'
  if (review.reviewerAttemptId !== undefined && (typeof review.reviewerAttemptId !== 'string' || review.reviewerAttemptId.length === 0 || review.reviewerAttemptId.length > 260)) {
    return 'has invalid reviewerAttemptId binding'
  }
  if (review.reviewerInputDigest !== undefined && (typeof review.reviewerInputDigest !== 'string' || !/^[0-9a-f]{64}$/.test(review.reviewerInputDigest))) {
    return 'has invalid reviewerInputDigest binding'
  }
  if (review.reviewerInputDigest !== undefined && review.reviewerAttemptId === undefined) return 'has reviewerInputDigest without reviewerAttemptId'
  return null
}

/** @param {any} record @param {string} label @returns {string | null} */
function evidenceRecordError(record, label) {
  if (!isPlainObject(record)) return `${label} is not an object`
  if (!isNonEmptyString(record.kind) || !PLAN_EVIDENCE_KINDS.includes(record.kind)) return `${label}.kind is invalid`
  const allowed = /** @type {Record<string, Set<string>>} */ (KIND_KEYS)[record.kind]
  const extra = unexpectedKey(record, allowed)
  if (extra !== null) return `${label} has unexpected field ${extra}`
  if (record.id !== `plan-evidence-${record.seq}`) return `${label}.id does not match its monotonic sequence`
  if (!Number.isInteger(record.seq) || record.seq < 1) return `${label}.seq is not a positive integer`
  if (typeof record.at !== 'number' || !Number.isFinite(record.at) || record.at < 0) return `${label}.at is invalid`
  if (!Number.isInteger(record.planRevision) || record.planRevision < 1) return `${label}.planRevision is invalid`
  if (typeof record.inputDigest !== 'string' || !SHA256_HEX.test(record.inputDigest)) return `${label}.inputDigest is not a SHA-256 hex digest`
  if (record.dedupeKey !== undefined && boundedString(record.dedupeKey, PLAN_EVIDENCE_TEXT_MAX) === null) return `${label}.dedupeKey is not bounded`
  if (record.kind === 'plan-review') {
    if (!PLAN_REVIEW_VERDICTS.includes(record.verdict)) return `${label}.verdict is invalid`
    if (!['reviewer', 'human'].includes(record.decidedBy)) return `${label}.decidedBy is invalid`
    if (record.reviewId !== undefined && boundedString(record.reviewId, 160) === null) return `${label}.reviewId is invalid`
    if (record.round !== undefined && (!Number.isInteger(record.round) || record.round < 1)) return `${label}.round is invalid`
    if (record.authorizationRef !== undefined && boundedString(record.authorizationRef, 240) === null) return `${label}.authorizationRef is invalid`
    return null
  }
  if (boundedString(record.missionId, 128) === null) return `${label}.missionId is invalid`
  if (boundedString(record.attemptId, 260) === null) return `${label}.attemptId is invalid`
  if (boundedString(record.reviewedCommit, 80) === null) return `${label}.reviewedCommit is invalid`
  if (record.kind === 'review-verdict') {
    if (boundedString(record.reviewId, 160) === null) return `${label}.reviewId is invalid`
    if (boundedString(record.status, 80) === null) return `${label}.status is invalid`
    if (boundedString(record.mergeVerdict, 80) === null) return `${label}.mergeVerdict is invalid`
    if (record.round !== undefined && (!Number.isInteger(record.round) || record.round < 1)) return `${label}.round is invalid`
    if (record.reviewerAttemptId !== undefined && boundedString(record.reviewerAttemptId, 260) === null) return `${label}.reviewerAttemptId is invalid`
    return null
  }
  if (record.kind === 'acceptance') {
    if (record.decision !== 'accepted' || record.decidedBy !== 'human') return `${label} acceptance decision must be human accepted`
    return null
  }
  if (record.kind === 'evidence-run') {
    if (boundedString(record.runId, 160) === null) return `${label}.runId is invalid`
    if (boundedString(record.runKind, 80) === null) return `${label}.runKind is invalid`
    if (typeof record.ok !== 'boolean') return `${label}.ok is not a boolean`
    if (record.name !== undefined && boundedString(record.name, PLAN_EVIDENCE_TEXT_MAX) === null) return `${label}.name is invalid`
    if (record.producerAttemptId !== undefined && boundedString(record.producerAttemptId, 260) === null) return `${label}.producerAttemptId is invalid`
    return null
  }
  if (record.kind === 'merge-authorization') {
    if (!['scheduler', 'manual'].includes(record.source)) return `${label}.source is invalid`
    if (record.actionId !== undefined && boundedString(record.actionId, 200) === null) return `${label}.actionId is invalid`
    if (record.reviewId !== undefined && boundedString(record.reviewId, 160) === null) return `${label}.reviewId is invalid`
    return null
  }
  return `${label}.kind is unsupported`
}

/**
 * Deep validation for the optional authoritative evidence ledger: contiguous
 * monotonic sequence matching `plan.evidenceSeq`, immutable metadata shape, and
 * references to retained attempt ids so a corrupt/unknown field can never bypass
 * a gate. Never trimmed by display caps.
 * @param {Record<string, any>} plan
 * @param {string} [where]
 * @returns {string | null}
 */
export function planEvidenceLogError(plan, where = '') {
  if (!isPlainObject(plan)) return null
  const log = plan.evidenceLog
  const seq = plan.evidenceSeq
  if (log === undefined) {
    if (seq !== undefined) return `tower state plan.evidenceSeq requires a plan.evidenceLog array${where}`
    return null
  }
  if (!Array.isArray(log)) return `tower state plan.evidenceLog is not an array${where}`
  if (!Number.isInteger(seq) || seq < 0) return `tower state plan.evidenceSeq is not a non-negative integer${where}`
  if (seq !== log.length) return `tower state plan.evidenceSeq is ${seq} but ${log.length} immutable evidence record(s) are retained; counters never decrement${where}`
  const attemptIds = new Set(planAttemptLog(plan).map((attempt) => attempt?.attemptId).filter((id) => isNonEmptyString(id)))
  const ids = new Set()
  for (let index = 0; index < log.length; index += 1) {
    const record = log[index]
    const label = `tower state plan.evidenceLog[${index}]`
    const problem = evidenceRecordError(record, label)
    if (problem) return `${problem}${where}`
    if (record.seq !== index + 1) return `${label}.seq must be the monotonic append sequence ${index + 1}${where}`
    if (ids.has(record.id)) return `${label} repeats evidence id ${record.id}${where}`
    ids.add(record.id)
    if (record.kind !== 'plan-review') {
      if (attemptIds.size === 0 || !attemptIds.has(record.attemptId)) return `${label} references attempt ${record.attemptId} which is not retained in plan.attemptLog${where}`
      const producer = record.reviewerAttemptId ?? record.producerAttemptId
      if (producer !== undefined && !attemptIds.has(producer)) return `${label} references producer attempt ${producer} which is not retained in plan.attemptLog${where}`
    }
  }
  return null
}
