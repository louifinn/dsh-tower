// #264 Phase 1: state-semantic validators for additive attempt provenance and
// roster context fields. Kept out of domain/state/semantics.js so that file
// stays inside the 800-line architecture ceiling; pure domain code only.
import {
  ATTEMPT_ENVIRONMENTS,
  ATTEMPT_STATES,
  ATTEMPT_TOKEN_MAX,
  ATTEMPT_TOKEN_RE,
  CHECKPOINT_SOURCES,
  TOWER_SUMMARY_MAX_CHARS,
  TOWER_SUMMARY_SOURCE,
  isDeathCause,
} from '../vocabulary.js'
import { isFullSha } from '../missions/checkpoints.js'

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * #264 Phase 2: validate additive bounded-summary provenance on an attempt,
 * roster row or durable token record. Both fields are optional together: when
 * present `summarySource` is `tower` only with `context:"tower"`, and
 * `summaryChars` is the character count of the bounded summary.
 * @param {Record<string, any>} record
 * @param {string} label
 * @param {string} where
 * @returns {string | null}
 */
function summaryProvenanceProblem(record, label, where) {
  const hasSource = record.summarySource !== undefined && record.summarySource !== null
  const hasChars = record.summaryChars !== undefined && record.summaryChars !== null
  if (!hasSource && !hasChars) return null
  if (hasSource && record.summarySource !== TOWER_SUMMARY_SOURCE) {
    return `${label} has unknown summarySource ${String(record.summarySource)}${where}`
  }
  if (hasSource && record.context !== TOWER_SUMMARY_SOURCE) {
    return `${label} has summarySource without context "tower"${where}`
  }
  if (!hasSource) return `${label} has summaryChars without summarySource${where}`
  if (!hasChars || !Number.isInteger(record.summaryChars) || record.summaryChars < 1 || record.summaryChars > TOWER_SUMMARY_MAX_CHARS) {
    return `${label} has invalid summaryChars${where}`
  }
  return null
}

/**
 * Validate additive provenance on every attempt record (open or ended). Absent
 * or null fields stay valid for legacy rows.
 * @param {any[]} attempts
 * @param {string} where
 * @returns {string | null}
 */
export function attemptProvenanceProblem(attempts, where = '') {
  for (const attempt of attempts) {
    const id = attempt.attemptId
    const summaryProblem = summaryProvenanceProblem(attempt, `attempt ${id}`, where)
    if (summaryProblem !== null) return summaryProblem
    if (attempt.environment !== undefined && attempt.environment !== null) {
      if (typeof attempt.environment !== 'string' || !ATTEMPT_ENVIRONMENTS.includes(attempt.environment)) {
        return `attempt ${id} has unknown environment ${String(attempt.environment)}${where}`
      }
    }
    if (attempt.requestId !== undefined && attempt.requestId !== null) {
      if (
        typeof attempt.requestId !== 'string' ||
        attempt.requestId.length > ATTEMPT_TOKEN_MAX ||
        !ATTEMPT_TOKEN_RE.test(attempt.requestId)
      ) {
        return `attempt ${id} has invalid requestId${where}`
      }
    }
    // #451 F370-5: durable Host activation-request intent written BEFORE any
    // startActivation call. Absent/null means no recorded intent; any present
    // value must be a bounded finite non-negative timestamp (fail closed).
    if (attempt.activationRequestedAt !== undefined && attempt.activationRequestedAt !== null) {
      if (
        typeof attempt.activationRequestedAt !== 'number' ||
        !Number.isFinite(attempt.activationRequestedAt) ||
        attempt.activationRequestedAt < 0
      ) {
        return `attempt ${id} has invalid activationRequestedAt${where}`
      }
    }
    for (const field of ['context', 'resumeOf']) {
      const value = attempt[field]
      if (value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length === 0)) {
        return `attempt ${id} has invalid ${field}${where}`
      }
    }
    for (const field of ['startTip', 'lastTip']) {
      if (attempt[field] !== undefined && attempt[field] !== null && !isFullSha(attempt[field])) {
        return `attempt ${id} has invalid ${field}${where}`
      }
    }
    if (attempt.priorCause !== undefined && attempt.priorCause !== null && !isDeathCause(attempt.priorCause)) {
      return `attempt ${id} has unknown priorCause ${String(attempt.priorCause)}${where}`
    }
    if (
      attempt.priorResumable !== undefined &&
      attempt.priorResumable !== null &&
      typeof attempt.priorResumable !== 'boolean'
    ) {
      return `attempt ${id} has invalid priorResumable${where}`
    }
  }
  return null
}

/**
 * #264 Phase 1 / F304-1: validate the durable consumed-token index that keeps
 * a spent `tower_spawn.attemptId` refused after its owning attempt row is
 * pruned from the 500-record ledger. Tokens and attempt ids are unique; each
 * row keeps the minimal ownership snapshot plus optional agentId/state.
 * @param {unknown} rows
 * @param {string} where
 * @returns {string | null}
 */
export function attemptTokenIndexProblem(rows, where = '') {
  if (!Array.isArray(rows)) return `tower state attemptTokens is not an array${where}`
  const tokens = new Set()
  const attemptIds = new Set()
  for (const row of rows) {
    if (!isPlainObject(row)) return `invalid attempt token index entry${where}`
    const summaryProblem = summaryProvenanceProblem(row, `attempt token index ${String(row.requestId)}`, where)
    if (summaryProblem !== null) return summaryProblem
    if (
      typeof row.requestId !== 'string' ||
      row.requestId.length === 0 ||
      row.requestId.length > ATTEMPT_TOKEN_MAX ||
      !ATTEMPT_TOKEN_RE.test(row.requestId)
    ) {
      return `invalid attempt token index requestId${where}`
    }
    if (tokens.has(row.requestId)) return `duplicate consumed attempt token ${row.requestId}${where}`
    tokens.add(row.requestId)
    if (typeof row.attemptId !== 'string' || row.attemptId.length === 0) {
      return `attempt token index ${row.requestId} has no attemptId${where}`
    }
    if (attemptIds.has(row.attemptId)) return `duplicate attempt token index attemptId ${row.attemptId}${where}`
    attemptIds.add(row.attemptId)
    for (const field of ['missionId', 'rosterName']) {
      if (typeof row[field] !== 'string' || row[field].length === 0) {
        return `attempt token index ${row.requestId} has invalid ${field}${where}`
      }
    }
    if (row.environment !== undefined && row.environment !== null) {
      if (typeof row.environment !== 'string' || !ATTEMPT_ENVIRONMENTS.includes(row.environment)) {
        return `attempt token index ${row.requestId} has unknown environment${where}`
      }
    }
    for (const field of ['context', 'agentId']) {
      if (row[field] !== undefined && row[field] !== null && typeof row[field] !== 'string') {
        return `attempt token index ${row.requestId} has invalid ${field}${where}`
      }
    }
    if (row.state !== undefined && row.state !== null && !ATTEMPT_STATES.includes(row.state)) {
      return `attempt token index ${row.requestId} has unknown state ${String(row.state)}${where}`
    }
  }
  return null
}

/**
 * #264 Phase 1: provenance fields a spawn/resume records on a roster row. They
 * are additive/optional; present values must stay typed so inspect and the
 * resume predicate read facts, not accidents. `resumeClaim` is the short-lived
 * pre-delivery claim written while `subagents.sendMessage` is in flight.
 * @param {Record<string, any>} entry
 * @param {string} where
 * @returns {string | null}
 */
export function rosterContextProblem(entry, where = '') {
  const summaryProblem = summaryProvenanceProblem(entry, `roster entry ${entry.name}`, where)
  if (summaryProblem !== null) return summaryProblem
  if (entry.environment !== undefined && entry.environment !== null) {
    if (typeof entry.environment !== 'string' || !ATTEMPT_ENVIRONMENTS.includes(entry.environment)) {
      return `roster entry ${entry.name} has unknown environment ${String(entry.environment)}${where}`
    }
  }
  for (const field of [
    'context',
    'lastAttemptId',
    'resumeOf',
    'checkpointId',
    'previousOutcome',
    'previousFailureReason',
    'priorCause',
    'priorAttemptId',
  ]) {
    const value = entry[field]
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return `roster entry ${entry.name} has invalid ${field}${where}`
    }
  }
  if (entry.previousResumable !== undefined && entry.previousResumable !== null && typeof entry.previousResumable !== 'boolean') {
    return `roster entry ${entry.name} has invalid previousResumable${where}`
  }
  if (entry.checkpointSource !== undefined && entry.checkpointSource !== null && !CHECKPOINT_SOURCES.includes(entry.checkpointSource)) {
    return `roster entry ${entry.name} has invalid checkpointSource${where}`
  }
  if (entry.resumeClaim !== undefined && entry.resumeClaim !== null) {
    const claim = entry.resumeClaim
    if (
      !isPlainObject(claim) ||
      typeof claim.attemptId !== 'string' ||
      claim.attemptId.length === 0 ||
      typeof claim.at !== 'number' ||
      !Number.isFinite(claim.at)
    ) {
      return `roster entry ${entry.name} has an invalid resumeClaim${where}`
    }
  }
  return null
}
