// #265: the attempt ledger. A child can end in a report, a crash, a kill, a
// pre-flight timeout, a cancellation, a deliberate interrupt, a provider/quota
// failure, or a catalog-confirmed disappearance, and each ending must leave one
// durable record. An abnormal ending also leaves one deduplicated tower
// notification with the cause-specific wording; #333's ordinary `report` ending
// on a healthy terminal row posts none. A `started` record is written before
// activation so a process that dies mid-spawn still leaves the next reader
// something to classify.
// @ts-check
import { classifyError, TowerToolError } from '../domain/errors.js'
import {
  ATTEMPT_ENVIRONMENTS,
  ATTEMPT_STATE,
  DEATH_CAUSE,
  ROSTER_GONE_STATES,
  ROSTER_INACTIVE_STATES,
  ROSTER_STATE,
  UNEXPECTED_DEATH_CAUSES,
  attemptEndingWording,
  isDeathCause,
  isOrdinaryAttemptEnding,
  isRunningActivity,
  isTerminalDeathCause,
} from '../domain/vocabulary.js'
import { clearStale, setRosterState } from '../domain/collab/roster.js'
import { createMessage } from '../domain/collab/messages.js'
import { appendAutomaticEventInState, attemptEndedEvent } from '../domain/automatic-events.js'
import { markBlocked } from '../domain/missions/lifecycle.js'
import { blocker } from '../domain/shapes/blockers.js'
import { validateState } from '../domain/state.js'
import { closeTurnInState, reviewerReportCompletedTurn } from './turns.js'
import { duplicateAttemptTokenError, findAttemptByRequestId, normalizeRequestId, rememberAttemptToken, updateAttemptToken } from './attempt-tokens.js'
import { isPlanBoundInterruptTarget, linkOperationalAttemptToPlan, linkPlanAttemptChild, restoreClosedPlanAuthorityForOpenAttempts, restoreClosedPlanAuthorityForTargets, settleOperationalPlanAttempt } from './plan-attempt-links.js'
import { attachManualPlanOwnershipToOperational, resolveObservedIdleWakeAttemptsInState } from './plan-ownership.js'
/** Keep the ledger bounded without ever discarding an attempt still in flight. */
export const ATTEMPT_HISTORY_LIMIT = 500
/**
 * A `started` attempt with no roster row is only evidence of a dead process
 * after this long. `beginAttempt` writes before `reserveRoster`, so a live spawn
 * legitimately has an attempt and no row for a few milliseconds; resolving that
 * window as a death would race every healthy spawn.
 */
export const ATTEMPT_ORPHAN_GRACE_MS = 60_000
/** `kind` carried by the one tower message an abnormal ending writes. */
export const ATTEMPT_KIND = 'agent-died'
const FIELD_MAX = 200
const OUTCOME_MAX = 1000
/** @param {string} message @returns {never} */
function fail(message) {
  throw new TowerToolError('invalid-argument', message)
}
/** @param {unknown} value @returns {string | null} */
function text(value, max = OUTCOME_MAX) {
  if (value === null || value === undefined) return null
  const rendered = typeof value === 'string' ? value : String(value)
  if (rendered.length === 0) return null
  return rendered.slice(0, max)
}
/** An AbortSignal is the usual `signal` on an activation; store name/code only, never the object. @param {unknown} value @returns {string | null} */
function signalName(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return text(value, FIELD_MAX)
  const reason = /** @type {any} */ (value).reason
  if (typeof reason === 'string') return text(reason, FIELD_MAX)
  if (reason?.name !== undefined) return text(reason.name, FIELD_MAX)
  if (/** @type {any} */ (value).name !== undefined) return text(/** @type {any} */ (value).name, FIELD_MAX)
  return text(String(value), FIELD_MAX)
}

/** @param {any} state */
function attemptsOf(state) {
  if (!Array.isArray(state.attempts)) state.attempts = []
  return state.attempts
}

/**
 * Drop the oldest ENDED records while the ledger is over its cap. A `started`
 * record is never pruned: it is the only evidence that an attempt is in flight.
 * @param {any[]} attempts
 * @param {any} [state] owning state document, so a pruned token-bearing attempt
 *   is first mirrored into the durable `attemptTokens` index (never pruned).
 * @returns {number} how many records were pruned
 */
export function pruneAttempts(attempts, state = null) {
  let overflow = attempts.length - ATTEMPT_HISTORY_LIMIT
  let removed = 0
  for (let index = 0; index < attempts.length && overflow > 0; ) {
    if (attempts[index].state === ATTEMPT_STATE.ended) {
      if (state && attempts[index].requestId) rememberAttemptToken(state, attempts[index])
      attempts.splice(index, 1)
      removed += 1
      overflow -= 1
    } else {
      index += 1
    }
  }
  return removed
}

/** @param {any} attempt */
function isOpenAttempt(attempt) {
  return attempt?.state === ATTEMPT_STATE.started
}

/** @param {any[]} attempts */
function newest(attempts) {
  return attempts.reduce((latest, attempt) =>
    Number(attempt.startedAt ?? 0) >= Number(latest.startedAt ?? 0) ? attempt : latest,
  )
}

/**
 * @param {any} state
 * @param {{ attemptId?: string, missionId?: string, rosterName?: string, agentId?: string | null }} identity
 * @returns {any | null} the newest matching record, open or ended
 */
export function findAttempt(state, identity = {}) {
  const attempts = Array.isArray(state.attempts) ? state.attempts : []
  if (identity.attemptId !== undefined) {
    return attempts.find((attempt) => attempt.attemptId === identity.attemptId) ?? null
  }
  if (typeof identity.missionId !== 'string' || typeof identity.rosterName !== 'string') return null
  let candidates = attempts.filter(
    (attempt) => attempt.missionId === identity.missionId && attempt.rosterName === identity.rosterName,
  )
  if (candidates.length === 0) return null
  if (typeof identity.agentId === 'string') {
    const withAgent = candidates.filter((attempt) => attempt.agentId === identity.agentId)
    if (withAgent.length > 0) candidates = withAgent
  }
  const open = candidates.filter(isOpenAttempt)
  return open.length > 0 ? newest(open) : newest(candidates)
}

/**
 * #319: write the interrupt request before the tool waits on anything. The
 * activity log is lock-free, so this row exists even when the catalog read or
 * the state write later outlives the declared budget. It is evidence only: it
 * is never latched in state, so an interrupt that lands needs no clearing write
 * and a retry costs exactly one more row.
 * @param {any} tower
 * @param {{ to?: string | null | undefined, agentId?: string | null | undefined, name?: string | null | undefined, missionId?: string | null | undefined, reason?: string | null | undefined, actor?: string | null | undefined, at?: number | undefined }} input
 * @returns {Promise<any>} the row as appended
 */
export async function recordInterruptRequest(tower, input = {}) {
  const agentId = text(input.agentId, FIELD_MAX)
  const name = text(input.name, FIELD_MAX) ?? text(input.to, FIELD_MAX)
  const target = name ?? agentId ?? 'unknown agent'
  const planBound = await isPlanBoundInterruptTarget(tower, input)
  const reason = planBound ? 'plan attempt stop recorded in the durable ownership audit' : text(input.reason, OUTCOME_MAX)
  /** @type {any} */
  const row = {
    at: Number.isFinite(input.at) ? Number(input.at) : Date.now(),
    type: 'interrupt.requested',
    agentId,
    name,
    actor: planBound ? null : text(input.actor, FIELD_MAX),
    reason,
    text: `interrupt requested for ${target}${reason ? `: ${text(reason, FIELD_MAX)}` : ''}`,
  }
  const missionId = text(input.missionId, FIELD_MAX)
  if (missionId) row.missionId = missionId
  const addressed = text(input.to, FIELD_MAX)
  if (addressed && addressed !== name) row.to = addressed
  await tower.appendActivity(row)
  return row
}

/**
 * #319: make a catalog-gone row mean it. `tower.markRetired` is the adopt
 * path's one sanctioned retirement writer (retireEntries + stampRevision), so a
 * gone verdict reuses it instead of inventing a second state path. Only a row
 * that is still `active` is rewritten: every other state already records why
 * the agent is not running, and a repeat call stays idempotent.
 * @param {any} tower
 * @param {any} entry
 * @returns {Promise<{ retired: boolean, entry: any }>}
 */
export async function retireGoneEntry(tower, entry) {
  if (!entry || entry.state !== ROSTER_STATE.active || !entry.agentId) {
    return { retired: false, entry: entry ?? null }
  }
  const { retired } = await tower.markRetired([entry.agentId])
  if (!Array.isArray(retired) || !retired.includes(entry.agentId)) return { retired: false, entry }
  const state = await tower.load()
  const updated = (state.roster ?? []).find((row) => row.agentId === entry.agentId) ?? null
  return { retired: true, entry: updated ?? entry }
}

/**
 * Append a `started` attempt record to the caller's state document (#264:
 * shared by beginAttempt and the reuse claim so both enforce the one-token
 * guarantee while holding one state lock). Throws duplicateAttemptTokenError
 * before mutating anything when the token is already owned.
 * @param {any} state
 * @param {any} input
 * @param {number} now
 * @returns {any}
 */
export function beginAttemptInState(state, input, now = Date.now()) {
  const missionId = text(input.missionId, FIELD_MAX)
  const rosterName = text(input.rosterName, FIELD_MAX)
  if (!missionId) fail('beginAttempt requires a missionId')
  if (!rosterName) fail('beginAttempt requires a rosterName')
  const requestId = normalizeRequestId(input.requestId)
  if (requestId !== null) {
    const existing = findAttemptByRequestId(state, requestId)
    if (existing) throw duplicateAttemptTokenError(existing, input)
  }
  const environment = input.environment === undefined || input.environment === null ? null : String(input.environment)
  if (environment !== null && !ATTEMPT_ENVIRONMENTS.includes(environment)) fail(`unknown attempt environment ${environment}`)
  const attempts = attemptsOf(state)
  /** @type {Record<string, any>} */
  const record = {
    attemptId: `attempt-${globalThis.crypto.randomUUID()}`,
    missionId,
    rosterName,
    agentId: text(input.agentId, FIELD_MAX),
    startedAt: now,
    endedAt: null,
    state: ATTEMPT_STATE.started,
    cause: null,
    code: null,
    signal: null,
    message: null,
    lastEvent: text(input.lastEvent, FIELD_MAX) ?? 'activation requested',
    checkpointId: text(input.checkpointId, FIELD_MAX),
  }
  if (requestId !== null) record.requestId = requestId
  if (environment !== null) record.environment = environment
  const context = text(input.context, FIELD_MAX)
  if (context !== null) record.context = context
  // #264 Phase 2: context:"tower" records the bounded summary's source and
  // length; the summary body is never copied into the attempt ledger.
  if (typeof input.summarySource === 'string' && input.summarySource.length > 0) record.summarySource = text(input.summarySource, FIELD_MAX)
  if (Number.isInteger(input.summaryChars)) record.summaryChars = input.summaryChars
  const resumeOf = text(input.resumeOf, FIELD_MAX)
  if (resumeOf !== null) record.resumeOf = resumeOf
  if (input.priorCause !== undefined && input.priorCause !== null) record.priorCause = text(input.priorCause, FIELD_MAX)
  if (typeof input.priorResumable === 'boolean') record.priorResumable = input.priorResumable
  if (input.startTip !== undefined && input.startTip !== null) record.startTip = text(input.startTip, FIELD_MAX)
  if (input.lastTip !== undefined && input.lastTip !== null) record.lastTip = text(input.lastTip, FIELD_MAX)
  // #445: link a scheduler launch's operational attempt to its durable plan attempt.
  const linkedPlanAttempt = requestId !== null ? linkOperationalAttemptToPlan(state, record) : null
  if (linkedPlanAttempt) record.planAttemptId = linkedPlanAttempt.attemptId
  attempts.push(record)
  if (requestId !== null) rememberAttemptToken(state, record)
  pruneAttempts(attempts, state)
  return record
}

/**
 * Record the `started` row for one attempt. This write happens before the
 * reservation and before `startActivation`, so even a process that dies during
 * either window leaves a record the next reader can classify.
 * @param {any} tower
 * @param {{ missionId: string, rosterName: string, agentId?: string | null, lastEvent?: string, checkpointId?: string | null, requestId?: string | null, environment?: string | null, context?: string | null, summarySource?: string | null, summaryChars?: number | null, resumeOf?: string | null, priorCause?: string | null, priorResumable?: boolean | null, startTip?: string | null, lastTip?: string | null, planRole?: string, planActor?: any, planRef?: string, planReason?: string, planSource?: string }} input
 * @returns {Promise<any>}
 */
export async function beginAttempt(tower, input) {
  if (!text(input.missionId, FIELD_MAX)) fail('beginAttempt requires a missionId')
  if (!text(input.rosterName, FIELD_MAX)) fail('beginAttempt requires a rosterName')
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now()
    await restoreClosedPlanAuthorityForTargets(tower, state, { now }, { missionId: input.missionId }) // #453/R499: node membership only; no planActor/requestId link
    const record = beginAttemptInState(state, input, now)
    attachManualPlanOwnershipToOperational(state, record, input, tower.config, now)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    // #264 Phase 2: name tower summary provenance on the start line (source and
    // length only). Fresh/worker attempts keep their existing environment text.
    const summaryNote = record.summarySource === 'tower'
      ? `, context "tower", summarySource "tower", summaryChars ${record.summaryChars}`
      : ''
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: record.missionId,
      text: `attempt ${record.attemptId} started: ${record.rosterName}${record.environment ? ` (environment ${record.environment}${summaryNote})` : summaryNote ? ` (${summaryNote.slice(2)})` : ''}`,
    })
    return record
  })
}
/**
 * Attach the child id to the open attempt from inside a caller's existing lock
 * (recordSpawn already holds one; a second lock would deadlock).
 * @param {any} state
 * @param {{ missionId: string, rosterName: string, agentId: string, checkpointId?: string | null, startTip?: string | null, lastTip?: string | null }} input
 * @returns {any | null}
 */
export function attachAttemptChild(state, input) {
  const attempt = findAttempt(state, {
    missionId: input.missionId,
    rosterName: input.rosterName,
    agentId: input.agentId,
  })
  if (!attempt || !isOpenAttempt(attempt)) return null
  attempt.agentId = input.agentId
  linkPlanAttemptChild(state, attempt, input)
  if (input.checkpointId !== undefined) attempt.checkpointId = text(input.checkpointId, FIELD_MAX)
  if (typeof input.startTip === 'string' && input.startTip.length > 0) {
    attempt.startTip = text(input.startTip, FIELD_MAX)
    if (!attempt.lastTip) attempt.lastTip = attempt.startTip
  }
  if (typeof input.lastTip === 'string' && input.lastTip.length > 0) attempt.lastTip = text(input.lastTip, FIELD_MAX)
  attempt.lastEvent = 'child activated'
  updateAttemptToken(state, attempt)
  return attempt
}

/**
 * Close one attempt: the ending, the roster transition, and the one tower
 * message are all mutated on the caller's state document, so every caller can
 * write them in a single store write.
 * @param {any} state
 * @param {any} attempt
 * @param {any} input
 * @param {number} now
 */
export function endAttemptInState(state, attempt, input, now = Date.now()) {
  const cause = input.cause
  if (!isTerminalDeathCause(cause)) {
    fail(`refusing to end attempt ${attempt.attemptId} with non-terminal death cause "${String(cause)}"`)
  }
  attempt.endedAt = now
  // #265: the death record shape is fixed here, not inferred by each reader.
  // `at` is the ending timestamp (the same value as `endedAt`, kept as the
  // record's own field), `resumable`/`remedy` repeat what the notification says,
  // and `partialOutputRef` is the only durable pointer to output a dead child
  // left behind. They are additive optional fields, so schema v5 does not move.
  attempt.at = now
  attempt.state = ATTEMPT_STATE.ended
  attempt.cause = cause
  attempt.code = text(input.code, FIELD_MAX)
  attempt.signal = signalName(input.signal)
  attempt.message = text(input.message)
  const resumable =
    input.resumable === undefined
      ? input.resume === undefined
        ? cause !== DEATH_CAUSE.report
        : input.resume === true
      : input.resumable === true
  attempt.resumable = resumable
  attempt.remedy = text(input.remedy, OUTCOME_MAX) ?? nextActionFor(cause, attempt, resumable)
  attempt.partialOutputRef = text(input.partialOutputRef, FIELD_MAX)
  if (input.lastEvent !== undefined) attempt.lastEvent = text(input.lastEvent, FIELD_MAX)
  if (input.checkpointId !== undefined) attempt.checkpointId = text(input.checkpointId, FIELD_MAX)
  if (typeof input.lastTip === 'string' && input.lastTip.length > 0) attempt.lastTip = text(input.lastTip, FIELD_MAX)

  const roster = Array.isArray(state.roster) ? state.roster : []
  const row =
    roster.find((entry) => attempt.agentId !== null && entry.agentId === attempt.agentId) ??
    roster.find((entry) => entry.missionId === attempt.missionId && entry.name === attempt.rosterName) ??
    null
  if (row) transitionRosterForDeath(row, cause, input, now)

  // ADR 0025 (#357): every terminal attempt ending is one automatic event with
  // one durable notice. An ordinary `report` ending on a healthy inactive row
  // is the subagent settlement (`subagent.settled`, routed to the parent); a
  // deliberate stop is `agent.inactive`; any other ending is `agent.died`.
  // Abnormal endings keep the established death-notification fields (#333).
  let message = null
  try {
    const draft = attemptEndedEvent(state, attempt, row, {
      cause,
      nextAction: text(input.nextAction, OUTCOME_MAX) ?? undefined,
      detail: text(input.detail ?? input.message) ?? null,
    })
    if (draft) {
      const emitted = appendAutomaticEventInState(state, draft, now)
      message = emitted.notice
      if (draft.type !== 'subagent.settled' && message) {
        Object.assign(message, {
          kind: ATTEMPT_KIND,
          attemptId: attempt.attemptId,
          missionId: attempt.missionId,
          cause,
          code: attempt.code,
          signal: attempt.signal,
          resume: attempt.resumable === true,
          nextAction: text(input.nextAction, OUTCOME_MAX) ?? attempt.remedy ?? nextActionFor(cause, attempt, attempt.resumable === true),
        })
      }
    }
  } catch {
    // The attempt ledger transition stays authoritative. Fall back to the
    // legacy abnormal notice only when the outbox could not append at all.
    message = isOrdinaryAttemptEnding(cause, row?.state) ? null : appendDeathMessage(state, attempt, input, now)
  }
  // #295: the attempt ending and the turn ending are one mutation, so the
  // roster row, the attempt and the turn cannot disagree about the ending.
  // `closeTurnInState` is idempotent: a completion that already closed the turn
  // wins, and a later death sweep is a no-op; no recorded recordSpawn means no turn.
  if (attempt.agentId) {
    // #461: accepted reviewer verdict + ordinary report closes the turn completed.
    const outcome = cause === DEATH_CAUSE.interrupted ? 'interrupted' : cause === DEATH_CAUSE.cancelled ? 'cancelled'
      : cause === DEATH_CAUSE.report && reviewerReportCompletedTurn(state, attempt, row, now) ? 'completed' : 'died'
    closeTurnInState(state, { agentId: attempt.agentId, missionId: attempt.missionId, outcome, at: now })
  }
  updateAttemptToken(state, attempt)
  settleOperationalPlanAttempt(state, attempt, input, now)
  return { attempt, message, roster: row }
}

/**
 * A death is the authoritative ending, so a live/reserved row must stop saying
 * it is live. A row that already carries a terminal state keeps it (`report` and
 * `interrupted` are written by the outcome/interrupt writers before this runs).
 * @param {any} row
 * @param {string} cause
 * @param {any} input
 * @param {number} now
 */
function transitionRosterForDeath(row, cause, input, now) {
  if (row.state !== ROSTER_STATE.reserved && row.state !== ROSTER_STATE.active) return
  const target =
    cause === DEATH_CAUSE.interrupted
      ? ROSTER_STATE.interrupted
      : cause === DEATH_CAUSE.report
        ? ROSTER_STATE.inactive
        : ROSTER_STATE.failed
  setRosterState(row, target, 'recordAttemptDeath')
  row.outcome = text(input.detail ?? input.message ?? cause)
  row.outcomeAt = now
  if (target === ROSTER_STATE.failed) row.failureReason = row.outcome
  else delete row.failureReason
  clearStale(row)
}

/** @param {string} cause @param {any} attempt @param {boolean} resume */
function nextActionFor(cause, attempt, resume) {
  switch (cause) {
    case DEATH_CAUSE.report:
      return `review the report and settle mission ${attempt.missionId}`
    case DEATH_CAUSE.interrupted:
      return 'the row is interrupted; start a new turn with tower_send({wake:true}) or spawn a replacement after reviewing the worktree'
    case DEATH_CAUSE.timeout:
      return 'the pre-flight deadline expired before the child was recorded; spawn a replacement when the provider is responsive'
    case DEATH_CAUSE.cancelled:
      return attempt.agentId
        ? `the child ${attempt.agentId} was cancelled; inspect its worktree before spawning a replacement`
        : 'the caller cancelled before activation returned; spawn a replacement when ready'
    case DEATH_CAUSE.quota:
    case DEATH_CAUSE.provider:
      return 'wait for the provider to recover, then spawn a replacement; the worktree is kept'
    case DEATH_CAUSE.crash:
      return 'inspect the activity log and worktree, then spawn a replacement; the child is gone'
    default:
      return resume
        ? 'the attempt can be resumed by spawning a replacement'
        : 'inspect the mission and decide whether a replacement is needed'
  }
}

/**
 * #265: a death must not leave its mission `active` with no live agent. This is
 * the pure half of the reconciliation the watchdog already performs for an
 * authoritative observation, reused by the direct death writers so a spawn
 * failure or an explicit `recordDeath` moves the mission in the same state write
 * as the ending. Only unexpected deaths (crash/timeout/quota/provider) block:
 * `report` is the ordinary ending, `cancelled`/`interrupted` are deliberate
 * stops the tower asked for. A mission with another live roster row is untouched.
 *
 * The blocker text is the same `worker-died` wording the sweep writes, so a
 * later sweep sees an already-blocked mission and does not duplicate it, and the
 * advertised remedy (record a replacement) clears it in `recordSpawn`.
 * @param {any} state
 * @param {any} attempt
 * @param {number} [now]
 * @returns {{ mission: any, blocker: string, text: string } | null}
 */
export function reconcileMissionOnDeath(state, attempt, now = Date.now()) {
  if (!attempt || !UNEXPECTED_DEATH_CAUSES.includes(attempt.cause)) return null
  const mission = (state.missions ?? []).find((entry) => entry.id === attempt.missionId)
  if (!mission || mission.status !== 'active') return null
  const replacementLive = (state.roster ?? []).some(
    (row) =>
      row.missionId === mission.id &&
      row.name !== attempt.rosterName &&
      !ROSTER_INACTIVE_STATES.includes(row.state) &&
      row.state !== ROSTER_STATE.reserved,
  )
  if (replacementLive) return null
  const detail = `attempt ${attempt.attemptId} for ${attempt.rosterName} on ${mission.id} ended: ${attempt.cause}; spawn a replacement with tower_spawn (the replacement clears this blocker), or clear it with tower_mission({id:"${mission.id}",clear_blockers:true})`
  const record = blocker('worker-died', detail)
  markBlocked(mission, `${record.code}: ${record.detail}`, now)
  return {
    mission,
    blocker: `${record.code}: ${record.detail}`,
    text: `${mission.id} blocked: ${record.code} — ${detail}`,
  }
}

/** @param {any} state @param {any} attempt @param {any} input @param {number} now */
function appendDeathMessage(state, attempt, input, now) {
  if (!Array.isArray(state.messages)) state.messages = []
  const cause = attempt.cause
  // The record and the message cannot disagree: `endAttemptInState` already
  // fixed both values on the attempt, and an explicit input only overrides the
  // message when the caller brings a more specific action.
  const resume = attempt.resumable === true
  const nextAction = text(input.nextAction, OUTCOME_MAX) ?? attempt.remedy ?? nextActionFor(cause, attempt, resume)
  const detail = text(input.detail ?? input.message)
  const seq = (state.messageSeq ?? 0) + 1
  state.messageSeq = seq
  const body = [
    `attempt ${attempt.attemptId} for ${attempt.rosterName} on ${attempt.missionId} ended: ${cause}${
      attempt.signal ? ` (${attempt.signal})` : ''
    }.`,
    detail ? `detail: ${detail}` : null,
    `resume: ${resume ? 'possible' : 'not possible'}`,
    `next: ${nextAction}`,
  ]
    .filter(Boolean)
    .join('\n')
  const message = createMessage(
    {
      from: attempt.rosterName,
      to: 'tower',
      subject: `${attempt.rosterName} ${attemptEndingWording(cause)}`,
      body,
      scope: attempt.missionId,
    },
    seq,
    now,
  )
  Object.assign(message, {
    kind: ATTEMPT_KIND,
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    cause,
    code: attempt.code,
    signal: attempt.signal,
    resume,
    nextAction,
  })
  state.messages.push(message)
  return message
}

/**
 * The one writer for an attempt ending. Under a single state lock it closes the
 * attempt, transitions the roster row, and writes exactly one activity row. An
 * abnormal ending also appends exactly one `agent-died` tower message (#333: an
 * ordinary `report` ending on a healthy terminal row is recorded without one).
 * Idempotent by attemptId: a repeat call is a no-op that reports
 * `duplicate: true`.
 *
 * `cause: 'unknown'` is not an ending — it records the observation in
 * `lastEvent` and leaves the attempt open for the next authoritative sweep.
 *
 * `message: null` means "this call wrote no new notification": the duplicate,
 * unknown-cause, and ordinary-`report` branches return it while the attempt
 * still carries the first abnormal-ending `message` (or none). It never means
 * "no message was ever sent".
 * @param {any} tower
 * @param {any} input
 */
export async function recordAttemptDeath(tower, input = {}) {
  if (!isDeathCause(input.cause)) {
    fail(`recordAttemptDeath requires a death cause from the vocabulary, saw "${String(input.cause)}"`)
  }
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const attempt = findAttempt(state, input)
    if (!attempt) return { recorded: false, reason: 'unknown-attempt', attempt: null, message: null }
    // #265 R246 F1: the refusal after activation knows the child id, but the
    // failing `recordSpawn` never attached it, so the running-child guard had no
    // id to look up. Persist it here: it is the difference between "a child we
    // know about may still be running" and a bare `failed` row.
    if (!attempt.agentId) {
      const agentId = text(input.agentId, FIELD_MAX)
      if (agentId) attempt.agentId = agentId
    }
    const now = Date.now()
    await restoreClosedPlanAuthorityForTargets(tower, state, { now }, { missionId: attempt.missionId, planAttemptId: attempt.planAttemptId }) // #453/R499: node or durable planAttemptId only; no requestId link
    if (!isOpenAttempt(attempt)) {
      // Idempotency by attemptId: the record is already closed, so no second
      // message and no second activity row may be written.
      return { recorded: false, duplicate: true, attempt, message: null }
    }
    if (causeIsUnknown(input)) {
      if (input.lastEvent !== undefined) attempt.lastEvent = text(input.lastEvent, FIELD_MAX)
      if (input.checkpointId !== undefined) attempt.checkpointId = text(input.checkpointId, FIELD_MAX)
      attempt.message = text(input.message) ?? attempt.message
      updateAttemptToken(state, attempt)
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'roster',
        missionId: attempt.missionId,
        text: `attempt ${attempt.attemptId} for ${attempt.rosterName} unclassified ending: ${text(
          input.detail ?? input.message,
        )}`,
      })
      return { recorded: false, pending: true, attempt, message: null }
    }
    const ended = endAttemptInState(state, attempt, input, now)
    // #265: the mission movement is part of the same write. A direct death (a
    // spawn failure, a fallback close after a swallowed outcome write) used to
    // leave the mission `active` with no worker; the sweep then only fixed it on
    // its next authoritative pass, if that ever ran.
    const reconciled = reconcileMissionOnDeath(state, attempt, now)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'roster',
      missionId: attempt.missionId,
      text: `${attempt.rosterName} ${attemptEndingWording(attempt.cause)}${
        attempt.signal ? ` (${attempt.signal})` : ''
      } — attempt ${attempt.attemptId}`,
    })
    if (reconciled) {
      await tower.appendActivity({ at: now, type: 'roster', missionId: attempt.missionId, text: reconciled.text })
    }
    return {
      recorded: true,
      attempt: ended.attempt,
      message: ended.message,
      roster: ended.roster,
      mission: reconciled?.mission ?? null,
    }
  })
}

/**
 * The single public death writer, named for the contract (#265): one durable
 * record, one deduplicated notification, one mission/roster transition. Kept as
 * an alias of {@link recordAttemptDeath} so existing callers do not move.
 */
export const recordDeath = recordAttemptDeath

/** @param {any} input */
function causeIsUnknown(input) {
  return input.cause === DEATH_CAUSE.unknown
}

/**
 * Resolve open attempts from an authoritative observation. Called inside a
 * sweep lock after the roster states are settled, so an attempt is only
 * classified once the roster says the row is gone or idle. Non-authoritative
 * catalogs resolve nothing (the #241/F73 lesson: absence of evidence is not a
 * death), and `unknown` remains open until one of these endings is observed.
 * @param {any} state
 * @param {{ activity?: Record<string, string>, authoritative?: boolean, now?: number, detail?: string, wakePlanAuthority?: any }} input
 * @returns {{ attempt: any, message: any | null, roster: any | null }[]}
 */
export function resolveObservedAttempts(state, input = {}) {
  if (input.authoritative !== true) return []
  const now = Number(input.now ?? Date.now())
  const roster = Array.isArray(state.roster) ? state.roster : []
  const resolved = []
  for (const attempt of Array.isArray(state.attempts) ? state.attempts : []) {
    if (!isOpenAttempt(attempt)) continue
    // #451 R495: a marked identity-less row may have launched; never reap it as an orphan.
    if (!attempt.agentId && attempt.activationRequestedAt != null) continue
    const row =
      roster.find((entry) => attempt.agentId !== null && entry.agentId === attempt.agentId) ??
      roster.find((entry) => entry.missionId === attempt.missionId && entry.name === attempt.rosterName) ??
      null
    if (!row) {
      // A live spawn has an attempt before it has a row (beginAttempt runs
      // before reserveRoster). Only a record old enough that no live writer
      // could still be between those two writes counts as an orphan.
      const age = now - Number(attempt.startedAt ?? now)
      if (age < ATTEMPT_ORPHAN_GRACE_MS) continue
    }
    // #265 F3 follow-up: a `failed` row that Tower wrote itself is bookkeeping,
    // not a death observation. The post-activation refusal path leaves the row
    // failed while the child may still be running, so evidence of life has to
    // outrank the tower's own bookkeeping (#287).
    const catalogActivity = attempt.agentId === null ? undefined : input.activity?.[attempt.agentId]
    if (isRunningActivity(catalogActivity)) continue
    const cause = disappearanceCause(row)
    if (!cause) continue
    const observed = row ? `roster row ${row.state}` : 'no roster row'
    // #265: a disappearance only an authoritative catalog can prove is
    // `catalog-confirmed`. It stays a `crash` (the closed vocabulary has no
    // separate cause; renaming it would churn every reader and test) and the
    // confirmation travels as `code` on the record and its notification.
    const catalogConfirmed = !row || row.state === ROSTER_STATE.failed || ROSTER_GONE_STATES.includes(row.state)
    const ended = endAttemptInState(
      state,
      attempt,
      {
        cause,
        code: catalogConfirmed && cause === DEATH_CAUSE.crash ? 'catalog-confirmed' : undefined,
        detail: input.detail ?? `authoritative observation found ${observed}`,
        lastEvent: `authoritative observation: ${observed}`,
      },
      now,
    )
    resolved.push(ended)
  }
  resolved.push(...resolveObservedIdleWakeAttemptsInState(state, input, now, input.wakePlanAuthority ?? state?.plan)); return resolved // #423 idle manual wake closure; wakePlanAuthority is read-only archived authority for terminal-only turn closure
}

/**
 * @param {any} row
 * @returns {string | null} the cause the roster state proves, if any
 */
function disappearanceCause(row) {
  // A catalog-confirmed disappearance is the opposite of a cancellation: the
  // caller did not cancel, the child vanished without telling anyone. `cancelled`
  // is therefore reachable only from the cancel/refusal paths
  // (`deathCauseForError`, `deathCauseForOutcome` detail keywords).
  if (!row) return DEATH_CAUSE.crash
  switch (row.state) {
    case ROSTER_STATE.inactive:
      return DEATH_CAUSE.report
    case ROSTER_STATE.interrupted:
      return DEATH_CAUSE.interrupted
    case ROSTER_STATE.failed:
      return DEATH_CAUSE.crash
    default:
      // reserved/active rows are still owned: a catalog miss is not yet a death.
      return ROSTER_GONE_STATES.includes(row.state) ? DEATH_CAUSE.crash : null
  }
}

/**
 * Public wrapper for an authoritative reconciliation pass outside the sweep
 * (the sweep calls the pure resolver inside its own lock instead).
 * @param {any} tower
 * @param {{ activity?: Record<string, string>, authoritative?: boolean, detail?: string }} input
 */
export async function reconcileAttempts(tower, input = {}) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now(); await restoreClosedPlanAuthorityForOpenAttempts(tower, state, { now }) // #453
    const resolved = resolveObservedAttempts(state, { ...input, now })
    if (resolved.length === 0) return { resolved: [], messages: [] }
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    for (const item of resolved) {
      await tower.appendActivity({
        at: now,
        type: 'watchdog',
        missionId: item.attempt.missionId,
        text: `${item.attempt.rosterName} ${attemptEndingWording(item.attempt.cause)} (attempt ${item.attempt.attemptId})`,
      })
    }
    return {
      resolved: resolved.map((item) => item.attempt.attemptId),
      messages: resolved.map((item) => item.message).filter(Boolean),
    }
  })
}

/**
 * Classify an activation error into a death cause. `unknown` is deliberately
 * never returned here: an error we can inspect always lands on a concrete cause.
 * @param {any} error
 * @returns {string}
 */
export function deathCauseForError(error) {
  const classified = classifyError(error)
  const code = String(classified.code ?? '')
  const message = `${code} ${String(error?.message ?? error ?? '')}`.toLowerCase()
  if (code === 'cancelled' || /abort|cancel/.test(message)) return DEATH_CAUSE.cancelled
  if (code === 'spawn-unavailable' || /timeout|timed out|deadline/.test(message)) return DEATH_CAUSE.timeout
  if (/quota|rate.?limit|429|insufficient[_-]?quota/.test(message)) return DEATH_CAUSE.quota
  if (
    code === 'provider-cooldown' ||
    code === 'provider-missing' ||
    /provider|503|502|overloaded|model unavailable/.test(message)
  ) {
    return DEATH_CAUSE.provider
  }
  return DEATH_CAUSE.crash
}

/**
 * Classify a recorded spawn outcome. A completed child reported back; every
 * other ending inherits the reason its detail names.
 * @param {{ state?: string, detail?: string | null }} input
 * @returns {string}
 */
export function deathCauseForOutcome(input = {}) {
  const state = String(input.state ?? '')
  if (state === 'inactive' || state === 'completed') return DEATH_CAUSE.report
  const detail = String(input.detail ?? '').toLowerCase()
  if (/cancel|abort/.test(detail)) return DEATH_CAUSE.cancelled
  if (/timeout|timed out|deadline/.test(detail)) return DEATH_CAUSE.timeout
  if (/quota|rate.?limit|429|insufficient[_-]?quota/.test(detail)) return DEATH_CAUSE.quota
  if (/provider|503|502|overloaded|model unavailable/.test(detail)) return DEATH_CAUSE.provider
  return DEATH_CAUSE.crash
}
