// #264 Phase 1: caller-supplied `tower_spawn.attemptId` idempotency tokens.
//
// The token is stored as `AttemptRecord.requestId`, distinct from Tower's
// generated `attempt-<uuid>` attemptId, and mirrored into the durable
// `state.attemptTokens` index. One token can be used by at most one attempt
// across every mission and roster name; the first durable attempt write
// consumes it. The ordinary attempt ledger prunes ended rows beyond
// ATTEMPT_HISTORY_LIMIT (500), so the tiny token index is never pruned: it keeps
// {requestId, attemptId, missionId, rosterName, environment, context, agentId,
// state} for every consumed token even after the owning attempt row leaves
// state.attempts. Refusals before that write consume nothing.
// #264 Phase 2: a context:"tower" token row also carries summarySource and
// summaryChars (provenance only; the bounded summary body is never stored here).
import { TowerToolError } from '../domain/errors.js'
import { ATTEMPT_TOKEN_MAX, ATTEMPT_TOKEN_RE } from '../domain/vocabulary.js'

/**
 * @param {unknown} requestId
 * @returns {string | null} the normalized token, or null when absent/empty
 */
export function normalizeRequestId(requestId) {
  if (requestId === undefined || requestId === null) return null
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > ATTEMPT_TOKEN_MAX || !ATTEMPT_TOKEN_RE.test(requestId)) {
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn attemptId must be 1-${ATTEMPT_TOKEN_MAX} safe characters ([A-Za-z0-9._:-], starting alphanumeric); saw ${JSON.stringify(requestId).slice(0, 80)}`,
      {
        nextAction: 'pass a bounded ASCII token such as "recover-1", or omit attemptId',
        details: { reason: 'invalid-attempt-token', field: 'attemptId' },
      },
    )
  }
  return requestId
}

/**
 * The attempt that already owns this caller token, if any: the live ledger row
 * first (for current provenance), otherwise the durable consumed-token index
 * that survives attempt-ledger pruning.
 * @param {any} state
 * @param {unknown} requestId
 * @returns {any | null}
 */
export function findAttemptByRequestId(state, requestId) {
  if (typeof requestId !== 'string' || requestId.length === 0) return null
  const recorded = (Array.isArray(state?.attempts) ? state.attempts : []).find((attempt) => attempt?.requestId === requestId)
  if (recorded) return recorded
  return (Array.isArray(state?.attemptTokens) ? state.attemptTokens : []).find((row) => row?.requestId === requestId) ?? null
}

/**
 * Remember a consumed token and its owning attempt in the durable index. Never
 * pruned by attempt-ledger pruning; idempotent by attempt id (a later update
 * refreshes agentId/state for duplicate-error details without duplicating rows).
 * @param {any} state
 * @param {any} attempt
 * @returns {any | null}
 */
export function rememberAttemptToken(state, attempt) {
  if (!state || typeof attempt?.requestId !== 'string' || attempt.requestId.length === 0) return null
  if (!Array.isArray(state.attemptTokens)) state.attemptTokens = []
  let row = state.attemptTokens.find((entry) => entry?.attemptId === attempt.attemptId)
  if (!row) {
    row = { requestId: attempt.requestId, attemptId: attempt.attemptId }
    state.attemptTokens.push(row)
  }
  row.missionId = attempt.missionId
  row.rosterName = attempt.rosterName
  row.environment = attempt.environment ?? null
  row.context = attempt.context ?? null
  // #264 Phase 2: bounded-summary provenance travels with the durable token row
  // (source + character length only; never the summary body).
  if (attempt.summarySource === 'tower') {
    row.summarySource = attempt.summarySource
    row.summaryChars = attempt.summaryChars ?? null
  }
  row.agentId = attempt.agentId ?? null
  row.state = attempt.state ?? 'started'
  return row
}

/**
 * Refresh the durable token-index snapshot after an attempt mutation.
 * @param {any} state
 * @param {any} attempt
 * @returns {any | null}
 */
export function updateAttemptToken(state, attempt) {
  return rememberAttemptToken(state, attempt)
}

/**
 * Deterministic refusal for a duplicate idempotency token, naming the attempt
 * that owns it and the way to start a new attempt instead.
 * @param {any} existing
 * @param {any} requested
 * @returns {TowerToolError}
 */
export function duplicateAttemptTokenError(existing, requested = {}) {
  const token = String(existing?.requestId ?? requested?.requestId ?? '')
  const mismatch = []
  for (const field of ['missionId', 'rosterName', 'environment', 'context']) {
    const asked = requested?.[field]
    if (asked !== undefined && asked !== null && existing?.[field] !== undefined && existing?.[field] !== null && existing[field] !== asked) {
      mismatch.push(`${field} ${String(asked)} != ${String(existing[field])}`)
    }
  }
  const detail = mismatch.length > 0 ? ` (request differs: ${mismatch.join('; ')})` : ''
  const nextAction =
    `token "${token}" already started attempt ${existing?.attemptId ?? 'unknown'} for ${existing?.missionId ?? '?'}/${existing?.rosterName ?? '?'}; one token can start only one worker. ` +
    'Retry with a new token or omit attemptId to start a new attempt, or inspect the existing attempt with tower_inspect view:"status".'
  return new TowerToolError(
    'invalid-transition',
    `tower_spawn attemptId "${token}" was already used by attempt ${existing?.attemptId ?? 'unknown'} (${existing?.state ?? 'unknown'})${detail}; duplicate request refused without starting or activating a worker`,
    {
      nextAction,
      details: {
        reason: 'duplicate-attempt-token',
        requestId: token,
        attemptId: existing?.attemptId ?? null,
        existing: {
          missionId: existing?.missionId ?? null,
          rosterName: existing?.rosterName ?? null,
          environment: existing?.environment ?? null,
          context: existing?.context ?? null,
          ...(existing?.summarySource === 'tower'
            ? { summarySource: existing.summarySource, summaryChars: existing.summaryChars ?? null }
            : {}),
          state: existing?.state ?? null,
          agentId: existing?.agentId ?? null,
        },
        mismatch,
        resumable: true,
        remedy: nextAction,
      },
    },
  )
}
