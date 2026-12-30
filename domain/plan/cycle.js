// Complete plan-cycle retention and archive continuity (#453).
//
// Pure domain contract for the authoritative cycle payload and its archive
// document. A campaign cycle keeps every accepted revision, attempt, ownership
// action, fence, confirmed-stop record, terminal receipt, evidence link and
// quarantine record in `state.plan` while open. When the existing scheduler
// workflow closes the campaign, the complete payload is copied atomically to
// `archive/plan-cycles/<archiveId>.json` and removed from the hot plan record;
// readers rehydrate it for views and a legal plan extension reloads it before
// appending any new record. No display cap, scheduler projection or legacy
// policy can trim or invent an authoritative record here.
// @ts-check
import { canonicalPlanDigest, planRevisionLogError } from './revisions.js'
import { planAttemptLogError } from './attempts.js'
import { planEvidenceLogError } from './evidence.js'
import { planLegacyResolutionsError } from './legacy.js'

/** Independent archive document version (never a persisted state schema bump). */
export const PLAN_CYCLE_ARCHIVE_VERSION = 1
export const PLAN_CYCLE_STATUSES = Object.freeze(['open', 'closed'])
/** Authoritative plan fields retained for the whole cycle and moved as one payload. */
export const PLAN_CYCLE_AUTHORITY_FIELDS = Object.freeze([
  'revisionLog',
  'attemptLog',
  'attemptSeq',
  'evidenceLog',
  'evidenceSeq',
  'legacyResolutions',
])
const SHA256_HEX = /^[0-9a-f]{64}$/
const ARCHIVE_ID = /^plan-cycle-(\d+)$/
const CYCLE_KEYS = new Set(['seq', 'status', 'openedAt', 'closedAt', 'archiveId', 'archiveDigest', 'reopenedFrom'])
const DOCUMENT_KEYS = new Set(['archiveVersion', 'kind', 'archiveId', 'cycleSeq', 'planRevision', 'closedAt', 'authority', 'authorityDigest'])
const AUTHORITY_KEYS = new Set(['planRevision', ...PLAN_CYCLE_AUTHORITY_FIELDS])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is number} */
function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
/** @param {Record<string, any>} value @param {Set<string>} allowed @returns {string | null} */
function unexpectedKey(value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.has(key)) return key
  return null
}

/** @param {number} seq @returns {string} */
export function planCycleArchiveId(seq) {
  return `plan-cycle-${seq}`
}

/**
 * Whether a plan draft still carries any authoritative cycle payload in the
 * hot state. Legacy records without ledgers return false: absence is explicit.
 * @param {any} plan
 * @returns {boolean}
 */
export function planHasHotAuthority(plan) {
  if (!isPlainObject(plan)) return false
  return PLAN_CYCLE_AUTHORITY_FIELDS.some((field) => plan[field] !== undefined)
}

/**
 * Validate the optional additive `plan.cycle` record. Absence is valid legacy
 * state. A closed cycle is a compact archive pointer: authoritative payload
 * fields must not remain in the hot plan. Fail-closed on every load/write.
 * @param {Record<string, any>} plan
 * @param {string} [where]
 * @returns {string | null}
 */
export function planCycleStateError(plan, where = '') {
  if (!isPlainObject(plan)) return null
  const cycle = plan.cycle
  if (cycle === undefined) return null
  if (!isPlainObject(cycle)) return `tower state plan.cycle is not an object${where}`
  const extra = unexpectedKey(cycle, CYCLE_KEYS)
  if (extra !== null) return `tower state plan.cycle has unexpected field ${extra}${where}`
  if (!Number.isInteger(cycle.seq) || cycle.seq < 1) return `tower state plan.cycle.seq is not a positive integer${where}`
  if (!PLAN_CYCLE_STATUSES.includes(cycle.status)) return `tower state plan.cycle.status is invalid${where}`
  if (!finiteNonNegative(cycle.openedAt)) return `tower state plan.cycle.openedAt is invalid${where}`
  if (cycle.reopenedFrom !== undefined) {
    if (typeof cycle.reopenedFrom !== 'string' || !ARCHIVE_ID.test(cycle.reopenedFrom)) return `tower state plan.cycle.reopenedFrom is invalid${where}`
  }
  if (cycle.status === 'open') {
    if (cycle.closedAt !== undefined || cycle.archiveId !== undefined || cycle.archiveDigest !== undefined) {
      return `tower state plan.cycle open record must not carry closedAt/archiveId/archiveDigest${where}`
    }
    return null
  }
  // Timestamps come from the injected clock and may legitimately move between
  // synthetic tick values and wall clock in tests; only shape is policy here.
  if (!finiteNonNegative(cycle.closedAt)) return `tower state plan.cycle.closedAt is invalid${where}`
  if (cycle.archiveId !== planCycleArchiveId(cycle.seq)) return `tower state plan.cycle.archiveId must be ${planCycleArchiveId(cycle.seq)}${where}`
  if (typeof cycle.archiveDigest !== 'string' || !SHA256_HEX.test(cycle.archiveDigest)) return `tower state plan.cycle.archiveDigest is not a SHA-256 hex digest${where}`
  for (const field of PLAN_CYCLE_AUTHORITY_FIELDS) {
    if (plan[field] !== undefined) {
      return `tower state plan.${field} is authoritative history of a closed cycle and must be moved to the archived plan cycle, not left in hot state${where}`
    }
  }
  return null
}

/**
 * Complete authoritative payload for one plan record. Present fields are copied
 * verbatim; absent legacy ledgers stay absent (never fabricated as empty).
 * @param {Record<string, any>} plan
 * @returns {Record<string, any>}
 */
export function buildPlanCycleAuthority(plan) {
  const authority = { planRevision: Number.isInteger(plan?.revision) && plan.revision >= 0 ? plan.revision : 0 }
  for (const field of PLAN_CYCLE_AUTHORITY_FIELDS) {
    if (plan?.[field] !== undefined) authority[field] = structuredClone(plan[field])
  }
  return authority
}

/** @param {Record<string, any>} authority @returns {string} */
export function planCycleAuthorityDigest(authority) {
  return canonicalPlanDigest(authority)
}

/**
 * Build the archive document that moves one complete campaign cycle. The
 * document is immutable once committed: `closedAt` is the transition time and
 * the authority digest binds every retained record in order.
 * @param {Record<string, any>} plan
 * @param {{ now: number, cycleSeq?: number }} input
 * @returns {Record<string, any>}
 */
export function buildPlanCycleArchiveDocument(plan, input) {
  const requestedSeq = input?.cycleSeq
  const seq = typeof requestedSeq === 'number' && Number.isInteger(requestedSeq) && requestedSeq >= 1
    ? requestedSeq
    : isPlainObject(plan?.cycle) && Number.isInteger(plan.cycle.seq) && plan.cycle.seq >= 1
      ? plan.cycle.seq
      : 1
  const authority = buildPlanCycleAuthority(plan)
  return {
    archiveVersion: PLAN_CYCLE_ARCHIVE_VERSION,
    kind: 'plan-cycle',
    archiveId: planCycleArchiveId(seq),
    cycleSeq: seq,
    planRevision: authority.planRevision,
    closedAt: finiteNonNegative(input?.now) ? input.now : 0,
    authority,
    authorityDigest: planCycleAuthorityDigest(authority),
  }
}

/**
 * Deep validation of one archived plan-cycle document: exact versioned shape,
 * complete authoritative payload re-validated by the owning plan validators,
 * and digest equality. Never throws.
 * @param {unknown} document
 * @param {string} [where]
 * @returns {string | null}
 */
export function planCycleArchiveError(document, where = '') {
  if (!isPlainObject(document)) return `tower plan cycle archive document is not an object${where}`
  const extra = unexpectedKey(document, DOCUMENT_KEYS)
  if (extra !== null) return `tower plan cycle archive has unexpected field ${extra}${where}`
  if (document.archiveVersion !== PLAN_CYCLE_ARCHIVE_VERSION) return `tower plan cycle archive has unsupported archiveVersion ${JSON.stringify(document.archiveVersion)}${where}`
  if (document.kind !== 'plan-cycle') return `tower plan cycle archive kind must be plan-cycle${where}`
  if (!Number.isInteger(document.cycleSeq) || document.cycleSeq < 1) return `tower plan cycle archive cycleSeq is invalid${where}`
  if (document.archiveId !== planCycleArchiveId(document.cycleSeq)) return `tower plan cycle archive archiveId is invalid${where}`
  if (!Number.isInteger(document.planRevision) || document.planRevision < 0) return `tower plan cycle archive planRevision is invalid${where}`
  if (!finiteNonNegative(document.closedAt)) return `tower plan cycle archive closedAt is invalid${where}`
  if (!isPlainObject(document.authority)) return `tower plan cycle archive authority is not an object${where}`
  const authority = document.authority
  const extraAuthority = unexpectedKey(authority, AUTHORITY_KEYS)
  if (extraAuthority !== null) return `tower plan cycle archive authority has unexpected field ${extraAuthority}${where}`
  if (authority.planRevision !== document.planRevision) return `tower plan cycle archive authority.planRevision does not match planRevision${where}`
  const label = `tower plan cycle archive authority${where}`
  const planLike = { revision: authority.planRevision }
  for (const field of PLAN_CYCLE_AUTHORITY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(authority, field)) planLike[field] = authority[field]
  }
  const revisionProblem = planRevisionLogError(planLike, label)
  if (revisionProblem) return revisionProblem
  const attemptProblem = planAttemptLogError(planLike, label)
  if (attemptProblem) return attemptProblem
  const evidenceProblem = planEvidenceLogError(planLike, label)
  if (evidenceProblem) return evidenceProblem
  const legacyProblem = planLegacyResolutionsError(planLike, label)
  if (legacyProblem) return legacyProblem
  if (typeof document.authorityDigest !== 'string' || !SHA256_HEX.test(document.authorityDigest)) return `tower plan cycle archive authorityDigest is not a SHA-256 hex digest${where}`
  if (planCycleAuthorityDigest(authority) !== document.authorityDigest) return `tower plan cycle archive authorityDigest does not match its complete authority payload${where}`
  return null
}

/**
 * Remove authoritative payload fields from the hot plan after archive commit.
 * Mutates the caller's draft under the state lock; returns the same plan.
 * @param {Record<string, any>} plan
 * @returns {Record<string, any>}
 */
export function stripPlanCycleAuthority(plan) {
  for (const field of PLAN_CYCLE_AUTHORITY_FIELDS) delete plan[field]
  return plan
}

/**
 * Mark a closed plan cycle record as compact: authority has left hot state and
 * the archive document is the sole copy until a legal extension reloads it.
 * `reopenedFrom` names the immutable prior archive when a close promotes hot
 * authority that legally diverged from an already committed archive after a
 * crash (recovery of a committed close + later mutation).
 * @param {Record<string, any>} plan
 * @param {{ document: Record<string, any>, openedAt: number, reopenedFrom?: string }} input
 */
export function closePlanCycle(plan, input) {
  const prior = isPlainObject(plan.cycle) ? plan.cycle : null
  stripPlanCycleAuthority(plan)
  const reopenedFrom = typeof input.reopenedFrom === 'string' && ARCHIVE_ID.test(input.reopenedFrom) && input.reopenedFrom !== input.document.archiveId
    ? input.reopenedFrom
    : typeof prior?.reopenedFrom === 'string' && prior.reopenedFrom !== input.document.archiveId
      ? prior.reopenedFrom
      : undefined
  plan.cycle = {
    seq: input.document.cycleSeq,
    status: 'closed',
    openedAt: finiteNonNegative(prior?.openedAt) ? prior.openedAt : input.openedAt,
    closedAt: input.document.closedAt,
    archiveId: input.document.archiveId,
    archiveDigest: input.document.authorityDigest,
    ...(reopenedFrom !== undefined ? { reopenedFrom } : {}),
  }
  return plan
}

/**
 * Rehydrate a closed plan's complete authoritative payload from its validated
 * archive document. Returns a new plan object; never mutates the input and
 * never fabricates fields absent from the archive (legacy policy).
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} document
 * @returns {Record<string, any>}
 */
export function restorePlanCycleAuthority(plan, document) {
  if (!isPlainObject(plan) || !isPlainObject(document)) throw new TypeError('restorePlanCycleAuthority requires plan and archive document')
  if (document.planRevision !== plan.revision) throw new TypeError(`archived plan cycle revision ${document.planRevision} does not match plan revision ${plan.revision}`)
  const next = { ...structuredClone(plan) }
  for (const field of PLAN_CYCLE_AUTHORITY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(document.authority, field)) next[field] = structuredClone(document.authority[field])
    else delete next[field]
  }
  return next
}

/**
 * Reopen a closed cycle after archived authority was restored into the draft.
 * The cycle sequence advances and the prior archive stays immutable.
 * @param {Record<string, any>} plan
 * @param {{ now: number }} input
 * @returns {Record<string, any>}
 */
export function reopenPlanCycle(plan, input) {
  const prior = isPlainObject(plan?.cycle) && plan.cycle.status === 'closed' ? plan.cycle : null
  if (!prior) return plan
  return {
    ...plan,
    cycle: {
      seq: prior.seq + 1,
      status: 'open',
      openedAt: finiteNonNegative(input?.now) ? input.now : 0,
      reopenedFrom: prior.archiveId,
    },
  }
}

/**
 * Pure authoritative completeness verifier for one plan record (hydrated or
 * hot open). It inspects only the immutable ledgers and their monotonic
 * pointers, never scheduler/state display projections or paging arguments.
 * Legacy absence is reported explicitly and is never treated as complete.
 * @param {any} plan
 * @returns {{ complete: boolean, legacy: { revisions: boolean, attempts: boolean, evidence: boolean }, revisions: { retained: number, currentRevision: number, complete: boolean }, attempts: { retained: number, attemptSeq: number, complete: boolean }, evidence: { retained: number, evidenceSeq: number, complete: boolean }, quarantine: { records: number, attemptsWithQuarantine: number, complete: boolean } }}
 */
export function planAuthorityCompleteness(plan) {
  const revisions = Array.isArray(plan?.revisionLog) ? plan.revisionLog : []
  const attempts = Array.isArray(plan?.attemptLog) ? plan.attemptLog : []
  const evidence = Array.isArray(plan?.evidenceLog) ? plan.evidenceLog : []
  const currentRevision = Number.isInteger(plan?.revision) && plan.revision > 0 ? plan.revision : 0
  const attemptSeq = Number.isInteger(plan?.attemptSeq) && plan.attemptSeq >= 0 ? plan.attemptSeq : 0
  const evidenceSeq = Number.isInteger(plan?.evidenceSeq) && plan.evidenceSeq >= 0 ? plan.evidenceSeq : 0
  const revisionsComplete = currentRevision === 0
    ? revisions.length === 0
    : revisions.length === currentRevision && revisions[0]?.revision === 1 && revisions[currentRevision - 1]?.revision === currentRevision
  const attemptsComplete = attempts.length === attemptSeq && attempts.every((attempt, index) => attempt?.seq === index + 1)
  const evidenceComplete = evidence.length === evidenceSeq && evidence.every((record, index) => record?.seq === index + 1)
  let quarantineRecords = 0
  let attemptsWithQuarantine = 0
  for (const attempt of attempts) {
    const list = Array.isArray(attempt?.quarantine) ? attempt.quarantine : []
    if (list.length > 0) attemptsWithQuarantine += 1
    quarantineRecords += list.length
  }
  const legacy = {
    revisions: plan?.revisionLog === undefined,
    attempts: plan?.attemptLog === undefined,
    evidence: plan?.evidenceLog === undefined,
  }
  const legacyAbsent = legacy.revisions || legacy.attempts || legacy.evidence
  return {
    // Explicit legacy absence is never reported as a complete authority even
    // when it has zero records (for example an old rc.4 plan at revision 0).
    complete: !legacyAbsent && revisionsComplete && attemptsComplete && evidenceComplete,
    legacy,
    revisions: { retained: revisions.length, currentRevision, complete: revisionsComplete },
    attempts: { retained: attempts.length, attemptSeq, complete: attemptsComplete },
    evidence: { retained: evidence.length, evidenceSeq, complete: evidenceComplete },
    quarantine: { records: quarantineRecords, attemptsWithQuarantine, complete: true },
  }
}
