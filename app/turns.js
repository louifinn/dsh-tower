// #295: the turn ledger. A roster row says what the Tower last wrote about an
// agent, and the attempt ledger says why a child ended; neither can answer
// "which turn produced this commit?". `state.turns` records one entry per
// activation or accepted wake, and completion, death, interruption and
// cancellation close it in the same state write that records the ending, so a
// resumed rework is auditable: a completion binds a mission to a commit and a
// report, a review binds a verdict to a commit, and a turn binds an agent to the
// window it produced them in.
//
// Every mutation below works on the caller's in-memory state document. The
// spawn, wake, interrupt and death writers already hold the state lock and
// persist the whole document once, so opening or closing a turn must never take
// a second lock (that would deadlock or split the ending across two writes).
// `openTurn`/`closeOpenTurn` are the self-contained entry points for callers
// that do not already hold the lock; they take it exactly once.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { isReviewerRole } from '../domain/roles.js'
import { validateState } from '../domain/state.js'
import { TURN_OUTCOMES, TURN_REASONS } from '../domain/state/schema.js'
import { linkPlanAttemptRuntimeInState } from '../domain/plan/attempts.js'
import { restoreClosedPlanAuthorityForNodes } from './plan-cycle.js'

/**
 * Keep the ledger bounded without ever discarding a turn that is still open:
 * only the oldest closed turn is evicted.
 */
export const TURN_HISTORY_LIMIT = 500

/** @typedef {{ id: string, missionId: string, agentId: string, rosterName: string | null, reason: string, openedAt: number, closedAt: number | null, outcome: string | null, tip: string | null, promptedBy: string | null }} TurnRecord */

/** @param {string} message @returns {never} */
function fail(message) {
  throw new TowerToolError('invalid-argument', message)
}

/** @param {unknown} value @returns {string | null} */
function text(value, max = 1000) {
  if (value === null || value === undefined) return null
  const rendered = typeof value === 'string' ? value : String(value)
  return rendered.length > max ? rendered.slice(0, max) : rendered
}

/** @param {unknown} value @param {string} field */
function id(value, field) {
  const rendered = text(value)
  if (!rendered) fail(`a turn requires a non-empty ${field}`)
  return rendered
}

/**
 * The turn collection, created lazily: states written before #295 simply have
 * no `turns` key and must keep loading without a schema-version bump.
 * @param {any} state
 * @returns {any[]}
 */
export function turnsOf(state) {
  if (!Array.isArray(state.turns)) state.turns = []
  return state.turns
}

/** @param {any} turn */
export function isOpenTurn(turn) {
  return !!turn && (turn.closedAt === null || turn.closedAt === undefined)
}

/**
 * The newest open turn for one agent, if any. At most one can exist: semantics
 * refuse a document with two, and `openTurnInState` closes a stale one instead
 * of writing a second.
 * @param {any} state
 * @param {string} agentId
 * @returns {any | null}
 */
export function openTurnFor(state, agentId) {
  const turns = Array.isArray(state?.turns) ? state.turns : []
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (turn?.agentId === agentId && isOpenTurn(turn)) return turn
  }
  return null
}

/**
 * The newest turns for one mission, newest first, copied so a caller can project
 * them without touching the state document. Bounded to keep `tower_inspect
 * status` small.
 * @param {any} state
 * @param {string} missionId
 * @param {number} [limit]
 * @returns {TurnRecord[]}
 */
export function recentTurns(state, missionId, limit = 3) {
  const turns = Array.isArray(state?.turns) ? state.turns : []
  const bounded = Math.max(0, Math.min(50, Number.isFinite(limit) ? Math.trunc(limit) : 3))
  return turns
    .filter((turn) => turn?.missionId === missionId)
    .slice()
    .sort((left, right) => (right.openedAt ?? 0) - (left.openedAt ?? 0) || String(right.id).localeCompare(String(left.id)))
    .slice(0, bounded)
    .map((turn) => ({ ...turn }))
}

/**
 * Evict the oldest closed turns until the ledger fits; an open turn is evidence
 * and is never dropped. Mutates `turns` in place and returns how many went.
 * @param {any[]} turns
 * @returns {number}
 */
export function pruneTurns(turns) {
  let removed = 0
  while (turns.length > TURN_HISTORY_LIMIT) {
    const index = turns.findIndex((turn) => !isOpenTurn(turn))
    if (index < 0) break
    turns.splice(index, 1)
    removed += 1
  }
  return removed
}

/**
 * Open one turn on the caller's state document. `reason` says how the turn
 * began; `promptedBy` is the wake message id when known. A repeated open with
 * the same reason and prompt is idempotent (the open turn is returned
 * unchanged). An open turn with a different prompt means the previous turn ended
 * without a recorded close — a new turn is starting, so it is closed as
 * `interrupted`, the only ending that claims neither completion nor death.
 * @param {any} state
 * @param {{
 *   missionId: string,
 *   agentId: string,
 *   rosterName?: string | null,
 *   reason: string,
 *   tip?: string | null,
 *   promptedBy?: string | null,
 *   at?: number,
 * }} input
 * @param {number} [at]
 * @returns {any} the open turn
 */
export function openTurnInState(state, input, at = Date.now()) {
  const missionId = id(input.missionId, 'missionId')
  const agentId = id(input.agentId, 'agentId')
  const reason = text(input.reason, 40) ?? ''
  if (!TURN_REASONS.includes(reason)) {
    fail(`a turn reason must be one of ${TURN_REASONS.join(', ')}; saw "${String(input.reason)}"`)
  }
  const promptedBy = text(input.promptedBy, 200)
  const rosterName = text(input.rosterName, 200)
  const tip = text(input.tip, 200)
  const turns = turnsOf(state)
  const previous = openTurnFor(state, agentId)
  if (previous && previous.reason === reason && (previous.promptedBy ?? null) === (promptedBy ?? null)) {
    return previous
  }
  if (previous) {
    previous.closedAt = at
    previous.outcome = 'interrupted'
  }
  /** @type {TurnRecord} */
  const turn = {
    id: `turn-${globalThis.crypto.randomUUID()}`,
    missionId,
    agentId,
    rosterName,
    reason,
    openedAt: at,
    closedAt: null,
    outcome: null,
    tip,
    promptedBy,
  }
  turns.push(turn)
  pruneTurns(turns)
  // #445: link a plan attempt's runtime refs to the turn projection when the
  // turn belongs to that durable scheduler attempt (no second ledger effect).
  const planAttempts = Array.isArray(state?.plan?.attemptLog) ? state.plan.attemptLog : []
  for (let index = planAttempts.length - 1; index >= 0; index -= 1) {
    const attempt = planAttempts[index]
    if (!attempt || attempt.state !== 'active' || attempt.missionId !== missionId) continue
    const refs = attempt.runtimeRefs ?? {}
    const byAgent = typeof refs.agentId === 'string' && refs.agentId !== 'unknown' && refs.agentId === agentId
    const byName = typeof rosterName === 'string' && rosterName.length > 0 && refs.rosterName === rosterName
    if (!byAgent && !byName) continue
    /** @type {any} */ (turn).planAttemptId = attempt.attemptId
    // Opening a turn happens only after an accepted activation/wake/resume
    // (post-delivery for wake and in-place resume), so this link records the
    // honest accepted dispatch outcome and the agent/roster identity (#446/R481).
    linkPlanAttemptRuntimeInState(state, {
      planAttemptId: attempt.attemptId,
      turnId: turn.id,
      ...(typeof turn.agentId === 'string' && turn.agentId.length > 0 ? { agentId: turn.agentId } : {}),
      ...(typeof turn.rosterName === 'string' && turn.rosterName.length > 0 ? { rosterName: turn.rosterName } : {}),
      dispatchOutcome: 'accepted',
    })
    break
  }
  return turn
}

/**
 * #461: note on the caller's state document that the open turn's reviewer
 * submitted an accepted verdict. This is evidence only, never an ending: the
 * turn stays open and live until the reviewer's ordinary final report closes it
 * through `endAttemptInState` as `completed`. `acceptedReviewId`/
 * `acceptedReviewAt` are additive optional fields on the schema v5 turn record.
 * Returns the marked turn, or null when this agent has no matching open turn
 * (for example the tower's break-glass review, which has no reviewer turn).
 * @param {any} state
 * @param {{ agentId?: string | null, missionId?: string | null, rosterName?: string | null, reviewId?: string | null, at?: number }} input
 * @returns {any | null}
 */
export function noteAcceptedReviewInState(state, input) {
  const agentId = text(input.agentId, 200)
  if (!agentId) return null
  const reviewId = text(input.reviewId, 200)
  if (!reviewId) return null
  const turn = openTurnFor(state, agentId)
  if (!turn || turn.missionId !== input.missionId) return null
  const rosterName = text(input.rosterName, 200)
  if (rosterName && turn.rosterName && turn.rosterName !== rosterName) return null
  turn.acceptedReviewId = reviewId
  turn.acceptedReviewAt = Number.isFinite(input.at) ? Number(input.at) : Date.now()
  return turn
}

/**
 * #461: whether an ordinary `report` ending is the successful close of a
 * reviewer turn. The accepted verdict is recorded while the turn is still live;
 * `app/review.js` marks that open turn with `acceptedReviewId` in the same state
 * write as the accepted review, so only the real ending closes it. A document
 * without the marker (older rows or directly seeded state) falls back to the
 * accepted review ledger: a reviewer-role row for this mission and roster name
 * recorded inside the open turn's window. A prior turn's verdict can never
 * complete a later woken turn, and workers have no accepted review.
 * @param {any} state
 * @param {any} attempt
 * @param {any} row
 * @param {number} now
 * @returns {boolean}
 */
export function reviewerReportCompletedTurn(state, attempt, row, now) {
  const turn = openTurnFor(state, attempt.agentId)
  if (!turn || turn.missionId !== attempt.missionId) return false
  if (typeof turn.acceptedReviewId === 'string' && turn.acceptedReviewId.length > 0) return true
  if (!isReviewerRole(row?.role)) return false
  const rosterName = text(turn.rosterName ?? attempt.rosterName, 200)
  if (!rosterName) return false
  const openedAt = Number(turn.openedAt)
  if (!Number.isFinite(openedAt)) return false
  const reviews = Array.isArray(state.reviews) ? state.reviews : []
  return reviews.some(
    (review) =>
      review &&
      review.missionId === attempt.missionId &&
      review.reviewerRole === 'reviewer' &&
      review.reviewer === rosterName &&
      Number.isFinite(review.at) &&
      review.at >= openedAt &&
      review.at <= now,
  )
}

/**
 * Close the newest open turn for one agent (or, when no live agent id is known,
 * for the mission/roster-name pair) on the caller's state document. It is
 * idempotent: a turn that is already closed is left untouched and `null` is
 * returned, so completion and a later death sweep can both ask without writing
 * a second ending.
 * @param {any} state
 * @param {{
 *   agentId?: string | null,
 *   missionId?: string | null,
 *   rosterName?: string | null,
 *   outcome: string,
 *   tip?: string | null,
 *   at?: number,
 * }} input
 * @param {number} [at]
 * @returns {any | null} the closed turn
 */
export function closeTurnInState(state, input, at = Date.now()) {
  const outcome = text(input.outcome, 40) ?? ''
  if (!TURN_OUTCOMES.includes(outcome)) {
    fail(`a turn outcome must be one of ${TURN_OUTCOMES.join(', ')}; saw "${String(input.outcome)}"`)
  }
  const turns = Array.isArray(state?.turns) ? state.turns : []
  const agentId = text(input.agentId, 200)
  const missionId = text(input.missionId, 200)
  const rosterName = text(input.rosterName, 200)
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]
    if (!isOpenTurn(turn)) continue
    if (agentId && turn.agentId !== agentId) continue
    if (missionId && turn.missionId !== missionId) continue
    if (!agentId && rosterName && turn.rosterName !== rosterName) continue
    if (!agentId && !rosterName) continue
    turn.closedAt = at
    turn.outcome = outcome
    if (input.tip !== undefined) turn.tip = text(input.tip, 200)
    return turn
  }
  return null
}

/**
 * Open (or idempotently return) a turn under the state lock. For callers that do
 * not already hold it; a caller inside `withStateLock` must use
 * `openTurnInState` and persist the same document.
 * @param {any} tower
 * @param {any} input
 * @returns {Promise<any>}
 */
export async function openTurn(tower, input) {
  return tower.withStateLock(async (/** @type {any} */ _paths, /** @type {any} */ held) => {
    const state = await tower.load()
    const at = Number.isFinite(input.at) ? input.at : Date.now()
    // #453: opening a turn may link an archived active plan attempt's runtime
    // identity. Reload/reopen closed authority for plan-bearing missions first;
    // non-plan turns leave a closed cycle compact.
    await restoreClosedPlanAuthorityForNodes(tower, state, { now: at }, input.missionId)
    const turn = openTurnInState(state, input, at)
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return turn
  })
}

/**
 * Close an open turn under the state lock. Idempotent, so a repeated ending
 * writes nothing and returns `null`; a caller that already holds the lock must
 * use `closeTurnInState` instead.
 * @param {any} tower
 * @param {any} input
 * @returns {Promise<any | null>}
 */
export async function closeOpenTurn(tower, input) {
  return tower.withStateLock(async (/** @type {any} */ _paths, /** @type {any} */ held) => {
    const state = await tower.load()
    const at = Number.isFinite(input.at) ? input.at : Date.now()
    const turn = closeTurnInState(state, input, at)
    if (!turn) return null
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return turn
  })
}
