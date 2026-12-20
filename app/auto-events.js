// Automatic event use cases (ADR 0025, #357): durable outbox at state commits,
// post-commit best-effort wakes, wake markers, bounded reads and human answers.
//
// App code owns the state lock, load and write only. Event text, routing,
// dedupe and notices are pure domain projections in domain/automatic-events.js;
// the Host-owned wake handoff lives in host/auto-event-wake.js and runs only
// after the state lock and durable write have finished. A wake failure never
// touches the committed event, notice or state row.
// @ts-check
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import {
  AUTOMATIC_AGENT_EVENT_STATES,
  AUTOMATIC_MISSION_STATUSES,
  appendAutomaticEventInState,
  automaticEventHighWater,
  agentStateEvent,
  humanAnswerEvent,
  missionTransitionEvent,
  reviewVerdictEvent,
} from '../domain/automatic-events.js'
import { normalizeJobListQuery, listJobsFromState, getJobFromState, canListJobs } from '../domain/job-views.js'
import { canListEvents, listEventsFromState, normalizeEventListQuery } from '../domain/event-views.js'

/** @param {string} message @returns {never} */
function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * Capture the pre-mutation baseline of one loaded state document. The
 * mutation paths call Tower.load() and then write the same document, so the
 * snapshot is the persisted "before" picture that writeState diffs against.
 * @param {any} state
 */
export function captureAutomaticSnapshot(state) {
  /** @type {Map<string, string>} */
  const missions = new Map()
  for (const mission of Array.isArray(state?.missions) ? state.missions : []) {
    if (mission && typeof mission.id === 'string') missions.set(mission.id, String(mission.status ?? ''))
  }
  /** @type {Set<string>} */
  const reviews = new Set()
  for (const review of Array.isArray(state?.reviews) ? state.reviews : []) {
    if (review && typeof review.id === 'string') reviews.add(review.id)
  }
  /** @type {Map<string, string>} */
  const roster = new Map()
  for (const row of Array.isArray(state?.roster) ? state.roster : []) {
    if (row && typeof row.name === 'string') roster.set(row.name, String(row.state ?? ''))
  }
  return { eventSeq: automaticEventHighWater(state), missions, reviews, roster }
}

/**
 * Append every automatic event caused by a state draft, before the caller's
 * store write. Called from the single persistence gateway
 * (app/merge-write.js writeStateWithClosures). Only these transitions emit:
 * mission completed/merged/blocked/abandoned, a new review verdict row, and
 * roster rows entering inactive/interrupted/failed/missing without an attempt
 * event already appended in this same draft. Ordinary edits, notes, tasks,
 * scope changes, pause, planned/active transitions, archive sweeps and events
 * outside the closed catalog add nothing.
 * @param {any} tower
 * @param {Record<string, any>} state mutated draft, already revision-bumped
 * @param {{ now?: number }} [options]
 * @returns {Array<Record<string, any>>} newly appended event rows
 */
export function applyAutomaticStateEvents(tower, state, options = {}) {
  const snapshot = tower?.loadedSnapshot
  if (!snapshot) return []
  const now = Number.isFinite(options.now) ? Number(options.now) : Number.isFinite(state.updatedAt) ? state.updatedAt : Date.now()
  const revision = Number.isInteger(state.revision) ? state.revision : 0
  /** @type {Array<Record<string, any>>} */
  const appended = []
  /** @param {Record<string, any> | null} draft */
  const emit = (draft) => {
    if (!draft) return
    try {
      const result = appendAutomaticEventInState(state, draft, now)
      if (result.created) appended.push(result.event)
    } catch {
      // Automatic delivery is derived from a state change that is already
      // being persisted; a malformed optional route must never fail or roll
      // back the underlying business transition.
    }
  }
  for (const mission of Array.isArray(state.missions) ? state.missions : []) {
    const previous = snapshot.missions.get(mission.id)
    if (previous === undefined || previous === mission.status || !AUTOMATIC_MISSION_STATUSES.includes(mission.status)) continue
    emit(missionTransitionEvent(state, mission, mission.status, revision))
  }
  for (const review of Array.isArray(state.reviews) ? state.reviews : []) {
    if (!review || typeof review.id !== 'string' || snapshot.reviews.has(review.id)) continue
    emit(reviewVerdictEvent(state, review))
  }
  const fresh = (Array.isArray(state.events) ? state.events : []).filter((event) => event?.seq > snapshot.eventSeq)
  for (const row of Array.isArray(state.roster) ? state.roster : []) {
    const previous = snapshot.roster.get(row.name)
    if (!previous || previous === row.state) continue
    if (!Object.prototype.hasOwnProperty.call(AUTOMATIC_AGENT_EVENT_STATES, row.state)) continue
    if (fresh.some((event) => (event.agentId === row.agentId || event.rosterName === row.name) && (String(event.type).startsWith('agent.') || event.type === 'subagent.settled'))) continue
    emit(agentStateEvent(state, row, row.state, revision))
  }
  return appended
}

/**
 * Queue the event rows committed by the last state write on the Tower
 * instance that performed it. Host/tool wrappers drain this list after the
 * lock is released; a background runner drains it explicitly.
 * @param {any} tower
 * @param {Record<string, any>} state committed draft
 */
export function queueCommittedAutomaticEvents(tower, state) {
  if (!tower || typeof tower !== 'object') return []
  const snapshot = tower.loadedSnapshot
  if (!snapshot) return []
  const events = (Array.isArray(state.events) ? state.events : []).filter((event) => event?.seq > snapshot.eventSeq)
  if (events.length > 0) {
    if (!Array.isArray(tower.pendingAutoEvents)) tower.pendingAutoEvents = []
    const known = new Set(tower.pendingAutoEvents.map((event) => event.id))
    for (const event of events.slice().sort((a, b) => a.seq - b.seq)) {
      if (!known.has(event.id)) {
        tower.pendingAutoEvents.push(event)
        known.add(event.id)
      }
    }
  }
  tower.loadedSnapshot = captureAutomaticSnapshot(state)
  return events
}

/**
 * Record one actual wake attempt on its event row (and the paired job row's
 * `notifiedAt` when the event is a settlement) in one short state transaction
 * after the wake handoff returned. Only `event.wake` and `job.notifiedAt`
 * change: status, result, error, noticeId, messages and eventSeq stay as the
 * terminal transaction wrote them. A repeated call is a no-op; a missing event
 * is refused without a write. The event row itself is the proof this live
 * instance committed the settlement: no boot id is accepted or checked here,
 * so a reconciled `unknown` event (whose job records the dead original host's
 * boot) can still record its one live attempt. Never retries the wake.
 * @param {any} tower
 * @param {{ eventId: string, wake: { attempted?: boolean, delivery?: string, reason?: string }, at: number }} input
 */
export async function markAutomaticEventWake(tower, input) {
  const { eventId } = input ?? {}
  if (typeof eventId !== 'string' || eventId.trim().length === 0) fail('markAutomaticEventWake requires an eventId')
  const at = Number(input?.at)
  if (!Number.isFinite(at)) fail('markAutomaticEventWake requires a finite at timestamp')
  const wake = input?.wake
  if (!wake || typeof wake !== 'object') fail('markAutomaticEventWake requires a wake result')
  const delivery = typeof wake.delivery === 'string' && wake.delivery.length > 0 ? wake.delivery : 'skipped'
  const recorded = {
    attempted: wake.attempted === true,
    delivery,
    ...(typeof wake.reason === 'string' && wake.reason.length > 0 ? { reason: wake.reason.slice(0, 120) } : {}),
    at,
  }
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const event = (Array.isArray(state.events) ? state.events : []).find((entry) => entry?.id === eventId)
    if (!event) return { recorded: false, reason: 'missing' }
    if (event.wake !== null && event.wake !== undefined) return { recorded: false, reason: 'already-recorded' }
    event.wake = recorded
    if (recorded.attempted && typeof event.jobId === 'string' && event.jobId.length > 0) {
      const job = (Array.isArray(state.jobs) ? state.jobs : []).find((entry) => entry?.id === event.jobId)
      // The event row is the proof this live instance committed the settlement
      // (including a reconciled unknown row whose recorded original host boot
      // belongs to a dead instance); it records the one actual attempt here.
      if (job && job.notifiedAt === null) job.notifiedAt = at
    }
    state.revision += 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { recorded: true, event: { ...event, wake: { ...recorded } } }
  })
}

/**
 * Pure read: bounded job.list for M323's facade (and tests). The actor comes
 * from the authorization kernel; tower sees every job, other known roles only
 * jobs they submitted. No state is written.
 * @param {any} tower
 * @param {any} actor
 * @param {any} [query]
 */
export async function listJobs(tower, actor, query = {}) {
  if (!canListJobs(actor)) fail('job.list requires the tower or a registered roster agent', 'not-authorized')
  const normalized = normalizeJobListQuery(query, { fail })
  const state = await tower.load({ persist: false })
  return listJobsFromState(state, actor, normalized)
}

/**
 * Pure read: complete bounded job record for the tower or the submitting job
 * owner only. Unknown ids and unauthorized reads fail closed.
 * @param {any} tower
 * @param {any} actor
 * @param {string} jobId
 */
export async function getJob(tower, actor, jobId) {
  if (typeof jobId !== 'string' || jobId.trim().length === 0) fail('job.get requires a non-empty jobId')
  if (!actor) fail('job.get requires the tower or the job owner', 'not-authorized')
  const state = await tower.load({ persist: false })
  const result = getJobFromState(state, jobId.trim(), actor)
  if (!result.found) fail(`unknown job "${jobId.trim()}"`, 'invalid-argument')
  if (!result.authorized) fail(`not-authorized: ${jobId.trim()} belongs to another owner; only the tower or its submitting owner may read it`, 'not-authorized')
  return result.job
}

/**
 * Pure read: bounded cursor-paginated automatic event list. tower sees all
 * retained events; any other actor only its own addressed rows.
 * @param {any} tower
 * @param {any} actor
 * @param {any} [query]
 */
export async function listEvents(tower, actor, query = {}) {
  if (!canListEvents(actor)) fail('event.list requires the tower or a registered roster agent', 'not-authorized')
  const normalized = normalizeEventListQuery(query)
  const state = await tower.load({ persist: false })
  return { ...listEventsFromState(state, actor, normalized), revision: Number.isInteger(state.revision) ? state.revision : null }
}

/**
 * Record one human answer as its automatic event and durable notice addressed
 * only to the questioner captured when the question was asked. The caller
 * cannot choose an arbitrary recipient: the questioner's session id is
 * resolved against state.towerAgentId or the roster.
 *
 * `answerId` is required and is the caller's stable idempotency key for this
 * one answer occurrence (normally derived once from the question interaction,
 * not from the state revision or clock). Repeating the call with the same
 * answer id after a commit or ambiguous write returns the original
 * `{ event, notice, created:false }` without another event, notice or wake;
 * a different occurrence carries a different id. `options.now` supplies the
 * commit timestamp only.
 *
 * Signature: `(tower, input, options)` — there is no ctx parameter. The event
 * and notice commit atomically under one short state lock; after that commit
 * the new event is queued on `tower.pendingAutoEvents` for the Host wrapper's
 * single best-effort wake drain after the lock is released. Host question
 * paths call `host/human-answer-events.js`, which invokes that drain; this
 * service itself does not invoke the agents seam or deliver a wake.
 * @param {any} tower
 * @param {{ questionerAgentId: string, questionId: string, answer: string, answerId: string, missionId?: string | null }} input
 * @param {{ now?: number }} [options]
 * @returns {Promise<{ event: Record<string, any>, notice: Record<string, any> | null, created: boolean }>}
 */
export async function recordHumanAnswer(tower, input, options = {}) {
  const questionerAgentId = typeof input?.questionerAgentId === 'string' ? input.questionerAgentId.trim() : ''
  if (questionerAgentId.length === 0) fail('a human answer requires the questioner session id')
  const questionId = typeof input?.questionId === 'string' ? input.questionId.trim() : ''
  if (questionId.length === 0) fail('a human answer requires a questionId')
  const answer = typeof input?.answer === 'string' ? input.answer.trim() : ''
  if (answer.length === 0) fail('a human answer requires a non-empty answer')
  const answerId = typeof input?.answerId === 'string' ? input.answerId.trim() : ''
  if (answerId.length === 0 || answerId.length > 120) fail('a human answer requires a stable answerId of 1-120 characters')
  const outcome = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
    const draft = humanAnswerEvent(state, {
      questionerAgentId,
      questionId,
      answer,
      missionId: typeof input.missionId === 'string' ? input.missionId : null,
      at: now,
      answerId,
    })
    if (!draft) fail(`the questioner ${questionerAgentId} is not the tower or a recorded roster agent`, 'not-authorized')
    const result = appendAutomaticEventInState(state, draft, now)
    if (!result.created) return { event: result.event, notice: result.notice, created: false }
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { event: result.event, notice: result.notice, created: true }
  })
  if (outcome.created) {
    // The real Tower already queued the committed row in writeStateWithClosures;
    // memory doubles used by embedders/tests have no snapshot hook, so queue it
    // on the instance explicitly (dedupe by event id). A duplicate (created
    // false) never queues or wakes again.
    if (!Array.isArray(tower.pendingAutoEvents)) tower.pendingAutoEvents = []
    if (!tower.pendingAutoEvents.some((event) => event.id === outcome.event.id)) tower.pendingAutoEvents.push(outcome.event)
  }
  return outcome
}
