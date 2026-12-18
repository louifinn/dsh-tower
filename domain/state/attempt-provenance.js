// #264 Phase 1: state-semantic validators for additive attempt provenance and
// roster context fields. Kept out of domain/state/semantics.js so that file
// stays inside the 800-line architecture ceiling; pure domain code only.
import {
  ATTEMPT_ENVIRONMENTS,
  ATTEMPT_TOKEN_MAX,
  ATTEMPT_TOKEN_RE,
  CHECKPOINT_SOURCES,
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
 * Validate additive provenance on every attempt record (open or ended). Absent
 * or null fields stay valid for legacy rows.
 * @param {any[]} attempts
 * @param {string} where
 * @returns {string | null}
 */
export function attemptProvenanceProblem(attempts, where = '') {
  for (const attempt of attempts) {
    const id = attempt.attemptId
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
 * #264 Phase 1: provenance fields a spawn/resume records on a roster row. They
 * are additive/optional; present values must stay typed so inspect and the
 * resume predicate read facts, not accidents. `resumeClaim` is the short-lived
 * pre-delivery claim written while `subagents.sendMessage` is in flight.
 * @param {Record<string, any>} entry
 * @param {string} where
 * @returns {string | null}
 */
export function rosterContextProblem(entry, where = '') {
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
