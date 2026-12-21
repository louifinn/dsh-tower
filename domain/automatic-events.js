// Automatic event catalog and durable outbox projection (ADR 0025, #357).
//
// The catalog is finite and system-owned: callers never pass a free-form event
// type or an arbitrary recipient. Each emitted event is one row in the optional
// root `events` ledger paired with exactly one durable inbox message (its
// notice) appended in the same state write. Waking the recipient happens only
// after that write commits and the lock is released; this module is pure and
// has no clock, lock, filesystem or Host dependency.
// @ts-check
import { JOB_NOTICE_FROM } from './jobs.js'
import { attemptEndingWording } from './vocabulary.js'
import { PR_FORGE_EVENT_CATALOG, PR_FORGE_EVENT_OPTIONAL_FIELDS, PR_FORGE_EVENT_SOURCE, prAutomaticNotice } from './forge/events.js'

/** Synthetic sender for system notices other than job settlements. */
export const AUTO_EVENT_FROM = 'tower-events'
/** Newest automatic event rows retained in state; notices live in `messages`. */
export const EVENT_HISTORY_LIMIT = 200
/** Maximum characters of an event summary/notice body fact. */
export const EVENT_TEXT_MAX = 300
/** Maximum characters of an event dedupe key. */
export const EVENT_KEY_MAX = 200
/** Bound of the event dedupe-key check; a notice never exceeds this. */
export const EVENT_NOTICE_BODY_MAX = 1200

/**
 * The six closed automatic sources (ADR 0025). Each entry lists the only event
 * types that source may emit; there is no generic any-change or watch type.
 */
export const AUTOMATIC_EVENT_SOURCES = Object.freeze({
  job: Object.freeze(['job.settled']),
  subagent: Object.freeze(['subagent.settled']),
  review: Object.freeze(['review.verdict']),
  mission: Object.freeze(['mission.completed', 'mission.merged', 'mission.blocked', 'mission.abandoned']),
  agent: Object.freeze(['agent.inactive', 'agent.died']),
  human: Object.freeze(['human.answer']),
  // #267/#263 (M326): plan-review verdict and one-shot scheduler attention
  // notices address the tower only. Synchronous plan revisions emit the domain
  // event tower.plan.revised, never a self-notice (ADR 0025: no wake loops);
  // ordinary ticks, readiness changes and queue movement emit nothing.
  planReview: Object.freeze(['plan.review.verdict']),
  scheduler: Object.freeze(['scheduler.attention']),
  forge: PR_FORGE_EVENT_SOURCE,
})

/**
 * The single typed catalog. `relationship` documents how the recipient is
 * derived from state; `sender` is the synthetic notice sender. Keys are the
 * only event type strings accepted anywhere.
 */
export const AUTOMATIC_EVENT_CATALOG = Object.freeze({
  'job.settled': Object.freeze({ source: 'job', relationship: 'submitting owner captured on the job row', sender: JOB_NOTICE_FROM }),
  'subagent.settled': Object.freeze({ source: 'subagent', relationship: 'parent session recorded on the roster row', sender: AUTO_EVENT_FROM }),
  'review.verdict': Object.freeze({ source: 'review', relationship: 'tower (state.towerAgentId)', sender: AUTO_EVENT_FROM }),
  'mission.completed': Object.freeze({ source: 'mission', relationship: 'tower (state.towerAgentId)', sender: AUTO_EVENT_FROM }),
  'mission.merged': Object.freeze({ source: 'mission', relationship: 'mission owner when a valid roster row exists, otherwise tower', sender: AUTO_EVENT_FROM }),
  'mission.blocked': Object.freeze({ source: 'mission', relationship: 'tower (state.towerAgentId)', sender: AUTO_EVENT_FROM }),
  'mission.abandoned': Object.freeze({ source: 'mission', relationship: 'mission owner when a valid roster row exists, otherwise tower', sender: AUTO_EVENT_FROM }),
  'agent.inactive': Object.freeze({ source: 'agent', relationship: 'parent session recorded on the roster row, otherwise tower', sender: AUTO_EVENT_FROM }),
  'agent.died': Object.freeze({ source: 'agent', relationship: 'parent session recorded on the roster row, otherwise tower', sender: AUTO_EVENT_FROM }),
  'human.answer': Object.freeze({ source: 'human', relationship: 'the questioner captured when the question was asked', sender: AUTO_EVENT_FROM }),
  'plan.review.verdict': Object.freeze({ source: 'planReview', relationship: 'tower (state.towerAgentId)', sender: AUTO_EVENT_FROM }),
  'scheduler.attention': Object.freeze({ source: 'scheduler', relationship: 'tower (state.towerAgentId)', sender: AUTO_EVENT_FROM }),
  ...PR_FORGE_EVENT_CATALOG,
})

/** Closed list of automatic event type strings. */
export const AUTOMATIC_EVENT_TYPES = Object.freeze(Object.keys(AUTOMATIC_EVENT_CATALOG))

/** Mission status transitions that emit an automatic event; nothing else does. */
export const AUTOMATIC_MISSION_STATUSES = Object.freeze(['completed', 'merged', 'blocked', 'abandoned'])

/** Roster states that emit `agent.inactive` / `agent.died` when no attempt event covers them. */
export const AUTOMATIC_AGENT_EVENT_STATES = Object.freeze({
  inactive: 'agent.inactive',
  interrupted: 'agent.inactive',
  failed: 'agent.died',
  missing: 'agent.died',
})

/** Allowed persistent event row fields beyond the required envelope. */
export const EVENT_OPTIONAL_FIELDS = Object.freeze([
  'missionId', 'jobId', 'jobKind', 'status', 'agentId', 'agentName', 'rosterName', 'reviewId',
  'round', 'reviewStatus', 'mergeVerdict', 'reviewerName', 'reviewedCommit', 'attemptId', 'cause',
  'code', 'signal', 'resume', 'nextAction', 'detail', 'questionId', 'answer', 'summary',
  // #263/#267 (M326): plan revision, plan-review verdict/round and scheduler attention kind.
  'planRevision', 'round', 'verdict', 'decision',
  ...PR_FORGE_EVENT_OPTIONAL_FIELDS,
])

const CATALOG_KEYS = new Set(Object.keys(AUTOMATIC_EVENT_CATALOG))
const OPTIONAL_KEYS = new Set(EVENT_OPTIONAL_FIELDS)

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether a runtime value is one of the catalog's typed event names.
 * @param {unknown} type
 * @returns {boolean}
 */
export function isAutomaticEventType(type) {
  return typeof type === 'string' && CATALOG_KEYS.has(type)
}

/**
 * Refuse anything outside the closed catalog. A caller can never invent an
 * event type string.
 * @param {unknown} type
 * @returns {string}
 */
export function assertAutomaticEventType(type) {
  if (!isAutomaticEventType(type)) {
    throw new TypeError(`unknown automatic event type "${String(type)}"; allowed: ${AUTOMATIC_EVENT_TYPES.join(', ')}`)
  }
  return /** @type {string} */ (type)
}

/**
 * Bound one factual text (no instructions are added here).
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function boundEventText(value, max = EVENT_TEXT_MAX) {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  const cap = Number.isInteger(max) && max > 0 ? max : EVENT_TEXT_MAX
  if (raw.length <= cap) return raw
  let cut = Math.max(0, cap - 1)
  const last = raw.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return `${raw.slice(0, cut)}…`
}

// ---------------------------------------------------------------------------
// Relationship routing. Recipients are derived from persisted relationships,
// never from a caller-supplied address.
// ---------------------------------------------------------------------------

/**
 * The root tower identity, when state names one.
 * @param {any} state
 * @returns {{ recipient: string, agentId: string } | null}
 */
export function towerRecipient(state) {
  const id = state?.towerAgentId
  if (typeof id !== 'string' || id.trim().length === 0) return null
  return { recipient: 'tower', agentId: id }
}

/**
 * Resolve a named roster owner, validating the roster row (and the recorded
 * agent id when one is supplied). `tower` is the one synthetic address and maps
 * to `state.towerAgentId`.
 * @param {any} state
 * @param {{ name?: unknown, agentId?: unknown }} input
 * @returns {{ recipient: string, agentId: string } | null}
 */
export function rosterRecipient(state, input = {}) {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) return null
  if (name === 'tower') {
    const tower = towerRecipient(state)
    if (!tower) return null
    if (typeof input.agentId === 'string' && input.agentId.length > 0 && input.agentId !== tower.agentId) return null
    return tower
  }
  const row = (Array.isArray(state?.roster) ? state.roster : []).find((entry) => entry?.name === name)
  if (!row || typeof row.agentId !== 'string' || row.agentId.length === 0) return null
  if (typeof input.agentId === 'string' && input.agentId.length > 0 && row.agentId !== input.agentId) return null
  return { recipient: row.name, agentId: row.agentId }
}

/**
 * Resolve a parent session id to its address: the root tower session maps to
 * `tower`; any other parent must be a live-or-recorded roster row's agent id.
 * @param {any} state
 * @param {unknown} parentSessionId
 * @returns {{ recipient: string, agentId: string } | null}
 */
export function parentRecipient(state, parentSessionId) {
  if (typeof parentSessionId !== 'string' || parentSessionId.length === 0) return null
  const tower = towerRecipient(state)
  if (tower && tower.agentId === parentSessionId) return tower
  const row = (Array.isArray(state?.roster) ? state.roster : []).find((entry) => entry?.agentId === parentSessionId)
  if (!row || typeof row.name !== 'string' || row.name.length === 0) return null
  return { recipient: row.name, agentId: parentSessionId }
}

/**
 * The parent recorded on a roster row, falling back to the tower only when the
 * row carries no parent session at all. A recorded but unknown parent resolves
 * to nobody: no arbitrary recipient is invented.
 * @param {any} state
 * @param {any} row
 * @returns {{ recipient: string, agentId: string } | null}
 */
export function rowParentRecipient(state, row) {
  const parent = typeof row?.parentSessionId === 'string' ? row.parentSessionId : ''
  if (parent.length > 0) return parentRecipient(state, parent)
  return towerRecipient(state)
}

/**
 * Job settlement goes to the submitting owner captured on the job row. The
 * roster row (or synthetic tower identity) must agree with the captured id.
 * @param {any} state
 * @param {any} job
 */
export function jobRecipient(state, job) {
  const name = typeof job?.agentName === 'string' ? job.agentName.trim() : ''
  const agentId = typeof job?.agentId === 'string' && job.agentId.length > 0 ? job.agentId : ''
  if (!name || name === 'all' || agentId.length === 0) return null
  // The job row's captured owner came from the authorization kernel at
  // acceptance. When the roster row still exists it must agree; a retired or
  // archived row must not swallow the durable settlement notice, so the
  // captured address remains valid and the notice is classified by the inbox.
  if (name === 'tower') return { recipient: 'tower', agentId }
  const row = (Array.isArray(state?.roster) ? state.roster : []).find((entry) => entry?.name === name)
  if (row && typeof row.agentId === 'string' && row.agentId.length > 0 && row.agentId !== agentId) {
    return { recipient: name, agentId }
  }
  return { recipient: name, agentId }
}

/**
 * Mission/agent state goes to the relevant tower/worker: the mission owner for
 * merged/abandoned when its roster row exists, otherwise the tower. Terminal
 * target events completed/blocked stay with the tower that supervises them.
 * @param {any} state
 * @param {string} type
 * @param {any} mission
 */
export function missionRecipient(state, type, mission) {
  if ((type === 'mission.merged' || type === 'mission.abandoned') && typeof mission?.owner === 'string' && mission.owner.length > 0) {
    const owner = rosterRecipient(state, { name: mission.owner })
    if (owner) return owner
  }
  return towerRecipient(state)
}

// ---------------------------------------------------------------------------
// Descriptors: pure builders for each source. They return an event draft with
// a stable source-identity dedupe key and a routed recipient.
// ---------------------------------------------------------------------------

/** @param {any} job */
export function jobSettlementSummary(job) {
  if (job.status === 'completed') return boundEventText(job.result?.summary ?? '')
  if (job.status === 'failed' || job.status === 'cancelled') {
    return boundEventText(`${job.error?.code ?? 'error'}: ${job.error?.message ?? ''}`)
  }
  if (job.status === 'unknown') {
    return boundEventText(`the host process that owned this job (pid ${job.host?.pid ?? 'unknown'}) is no longer this live plugin instance; whether the work finished is unknown`)
  }
  return ''
}

/**
 * One job settlement → its submitting owner. Key is the job id, so a duplicate
 * emit, a late producer or reconciliation can never record it twice.
 * @param {any} state
 * @param {any} job
 */
export function jobSettledEvent(state, job) {
  const route = jobRecipient(state, job)
  if (!route) return null
  return {
    type: 'job.settled',
    key: `job:${job.id}:settled`,
    recipient: route.recipient,
    recipientAgentId: route.agentId,
    missionId: job.missionId,
    jobId: job.id,
    jobKind: job.kind,
    status: job.status,
    agentId: job.agentId,
    agentName: job.agentName,
    summary: jobSettlementSummary(job),
  }
}

/**
 * An attempt ending → the parent recorded on the roster row (or tower). An
 * ordinary `report` ending on a healthy inactive row is the subagent
 * settlement; deliberate stops are `agent.inactive`; abnormal endings are
 * `agent.died`. The attempt id is the dedupe identity for every case.
 * @param {any} state
 * @param {any} attempt
 * @param {any} row
 * @param {{ cause: string, nextAction?: string|null, detail?: string|null }} input
 */
export function attemptEndedEvent(state, attempt, row, input) {
  const route = rowParentRecipient(state, row)
  if (!route) return null
  const cause = String(input?.cause ?? attempt?.cause ?? 'crash')
  const ordinary = cause === 'report' && row?.state === 'inactive'
  const type = ordinary ? 'subagent.settled' : cause === 'interrupted' || cause === 'cancelled' ? 'agent.inactive' : 'agent.died'
  const rosterName = typeof row?.name === 'string' && row.name.length > 0 ? row.name : String(attempt?.rosterName ?? 'subagent')
  const status = ordinary ? 'report' : cause
  return {
    type,
    key: `attempt:${attempt.attemptId}:ended`,
    recipient: route.recipient,
    recipientAgentId: route.agentId,
    missionId: attempt.missionId,
    agentId: typeof attempt.agentId === 'string' && attempt.agentId.length > 0 ? attempt.agentId : typeof row?.agentId === 'string' ? row.agentId : null,
    rosterName,
    attemptId: attempt.attemptId,
    cause,
    status,
    code: attempt.code ?? null,
    signal: attempt.signal ?? null,
    resume: attempt.resumable === true,
    nextAction: input?.nextAction ?? attempt.remedy ?? null,
    detail: input?.detail ?? null,
    summary: boundEventText(`${rosterName} ${ordinary ? 'settled' : attemptEndingWording(cause)} on ${attempt.missionId} (attempt ${attempt.attemptId})`),
  }
}

/**
 * A newly recorded review round → the tower. Key is the review row id.
 * @param {any} state
 * @param {any} review
 */
export function reviewVerdictEvent(state, review) {
  const route = towerRecipient(state)
  if (!route) return null
  const round = Number.isInteger(review?.round) ? review.round : 1
  return {
    type: 'review.verdict',
    key: `review:${review.id}:verdict`,
    recipient: route.recipient,
    recipientAgentId: route.agentId,
    missionId: review.missionId,
    reviewId: review.id,
    round,
    status: String(review.status ?? ''),
    reviewStatus: String(review.status ?? ''),
    mergeVerdict: String(review.mergeVerdict ?? ''),
    reviewerName: typeof review.reviewer === 'string' ? review.reviewer : null,
    reviewedCommit: typeof review.reviewedCommit === 'string' ? review.reviewedCommit : null,
    summary: boundEventText(`review ${review.id} round ${round} for ${review.missionId}: ${String(review.status ?? '')} / ${String(review.mergeVerdict ?? '')}`),
  }
}

/**
 * A mission entering one of the four key statuses → tower or mission owner, by
 * relationship. `revision` makes each real transition unique while a replayed
 * commit of the same revision keeps the same key.
 * @param {any} state
 * @param {any} mission
 * @param {string} status
 * @param {number} revision
 */
export function missionTransitionEvent(state, mission, status, revision) {
  if (!AUTOMATIC_MISSION_STATUSES.includes(status)) return null
  const type = `mission.${status}`
  const route = missionRecipient(state, type, mission)
  if (!route) return null
  return {
    type,
    key: `mission:${mission.id}:${status}:r${revision}`,
    recipient: route.recipient,
    recipientAgentId: route.agentId,
    missionId: mission.id,
    status,
    agentId: route.agentId,
    agentName: route.recipient,
    summary: boundEventText(`mission ${mission.id} is now ${status}`),
  }
}

/**
 * A roster row entering inactive/interrupted/failed/missing without an attempt
 * event → parent/tower. `revision` keeps repeated later transitions distinct.
 * @param {any} state
 * @param {any} row
 * @param {string} status
 * @param {number} revision
 */
export function agentStateEvent(state, row, status, revision) {
  const type = AUTOMATIC_AGENT_EVENT_STATES[status]
  if (!type) return null
  const route = rowParentRecipient(state, row)
  if (!route) return null
  const name = String(row?.name ?? 'agent')
  return {
    type,
    key: `agent:${String(row?.agentId ?? name)}:${status}:r${revision}`,
    recipient: route.recipient,
    recipientAgentId: route.agentId,
    agentId: typeof row?.agentId === 'string' ? row.agentId : null,
    rosterName: name,
    agentName: name,
    missionId: typeof row?.missionId === 'string' ? row.missionId : null,
    status,
    summary: boundEventText(`agent ${name} is now ${status}${typeof row?.missionId === 'string' ? ` on ${row.missionId}` : ''}`),
  }
}

/**
 * A human answer → only the questioner captured when the question was asked.
 * The key is the question id plus a stable caller-supplied answer id; the
 * legacy sequence/timestamp forms are accepted only for pure descriptors, never
 * as a retrying service identity. @param {any} state
 * @param {{ questionerAgentId: string, questionId: string, answer: string, answerId?: string, answerSeq?: string|number, missionId?: string|null, at?: number }} input
 */
export function humanAnswerEvent(state, input) {
  const questioner = rosterRecipient(state, { name: rosterNameForAgent(state, input?.questionerAgentId), agentId: input?.questionerAgentId })
  if (!questioner) return null
  const questionId = boundEventText(input?.questionId ?? '', 120) || 'question'
  const answer = boundEventText(input?.answer ?? '', EVENT_TEXT_MAX)
  const stable = typeof input?.answerId === 'string' && input.answerId.trim().length > 0 ? input.answerId.trim() : null
  const seqPart = stable ?? (input?.answerSeq === undefined || input?.answerSeq === null ? String(input?.at ?? '') : String(input.answerSeq))
  return {
    type: 'human.answer',
    key: `human:${questionId}:${questioner.recipient}:${seqPart}`,
    recipient: questioner.recipient,
    recipientAgentId: questioner.agentId,
    ...(typeof input?.missionId === 'string' && input.missionId.length > 0 ? { missionId: input.missionId } : {}),
    questionId,
    answer,
    summary: boundEventText(`human answered ${questionId}: ${answer}`),
  }
}

/**
 * The roster name for a questioner's session id (tower root or roster row).
 * @param {any} state
 * @param {unknown} agentId
 * @returns {string | null}
 */
export function rosterNameForAgent(state, agentId) {
  if (typeof agentId !== 'string' || agentId.length === 0) return null
  if (state?.towerAgentId === agentId) return 'tower'
  const row = (Array.isArray(state?.roster) ? state.roster : []).find((entry) => entry?.agentId === agentId)
  return typeof row?.name === 'string' ? row.name : null
}

// ---------------------------------------------------------------------------
// Notice text. Compact, factual, and free of instructions.
// ---------------------------------------------------------------------------

/**
 * Build the message-store input for one event. Job settlements keep the
 * established `tower-jobs` template; attempt endings keep the established
 * death/ending wording; every other event is a generic factual notice.
 * @param {Record<string, any>} draft
 * @returns {{ from: string, to: string, subject: string, body: string, scope?: string }}
 */
export function automaticEventNotice(draft) {
  const type = assertAutomaticEventType(draft.type)
  const to = draft.recipient
  if (typeof to !== 'string' || to.length === 0) throw new TypeError('automatic event requires a derived recipient')
  const entry = /** @type {Record<string, any>} */ (AUTOMATIC_EVENT_CATALOG)[type]
  if (type === 'job.settled') {
    const detail = boundEventText(draft.summary ?? '', EVENT_TEXT_MAX)
    const lines = [
      `${draft.jobId} (${draft.jobKind} for ${draft.missionId}) settled as ${draft.status}.`,
      ...(detail ? [detail] : []),
      `This is the durable settlement notice from ${JOB_NOTICE_FROM}; read it with tower_inbox.`,
    ]
    return { from: JOB_NOTICE_FROM, to, subject: `${draft.jobId} ${draft.status}: ${draft.jobKind} ${draft.missionId}`, body: boundEventBody(lines.join('\n')) }
  }
  if (type === 'agent.died' || type === 'agent.inactive' || type === 'subagent.settled') {
    const from = draft.attemptId && (type !== 'subagent.settled' || draft.cause)
      ? String(draft.rosterName ?? 'tower-events')
      : entry.sender
    if (draft.attemptId) {
      const cause = String(draft.cause ?? draft.status ?? '')
      if (type === 'subagent.settled') {
        const lines = [
          `${draft.rosterName} settled for mission ${draft.missionId} (attempt ${draft.attemptId}, ending: ${cause}).`,
        ]
        return { from: entry.sender, to, subject: `${draft.rosterName} settled: ${cause}`, body: boundEventBody(lines.join('\n')) }
      }
      const lines = [
        `attempt ${draft.attemptId} for ${draft.rosterName} on ${draft.missionId} ended: ${cause}${draft.signal ? ` (${draft.signal})` : ''}.`,
        draft.detail ? `detail: ${draft.detail}` : null,
        `resume: ${draft.resume === true ? 'possible' : 'not possible'}`,
        `next: ${draft.nextAction ?? ''}`,
      ].filter(Boolean)
      return { from, to, subject: `${draft.rosterName} ${attemptEndingWording(cause)}`, body: boundEventBody(lines.join('\n')) }
    }
    return {
      from: entry.sender,
      to,
      subject: `${type.startsWith('agent.') ? 'agent' : 'subagent'} ${draft.rosterName ?? draft.agentName ?? draft.agentId ?? ''} ${type.split('.')[1]}${draft.missionId ? `: ${draft.missionId}` : ''}`.trim(),
      body: boundEventBody(draft.summary ?? `${draft.rosterName ?? 'agent'} is now ${draft.status ?? type.split('.')[1]}`),
    }
  }
  if (type === 'review.verdict') {
    const commit = typeof draft.reviewedCommit === 'string' && draft.reviewedCommit.length > 0 ? ` at ${draft.reviewedCommit.slice(0, 12)}` : ''
    return {
      from: entry.sender,
      to,
      subject: `review verdict ${draft.reviewId}: ${draft.missionId} ${draft.status}/${draft.mergeVerdict}`,
      body: boundEventBody([
        `Review ${draft.reviewId} round ${draft.round ?? 1} for mission ${draft.missionId} was recorded as ${draft.status} / ${draft.mergeVerdict}${commit}.`,
        draft.reviewerName ? `Reviewer: ${draft.reviewerName}.` : null,
      ].filter(Boolean).join('\n')),
    }
  }
  if (type.startsWith('mission.')) {
    const status = type.slice('mission.'.length)
    return {
      from: entry.sender,
      to,
      subject: `mission ${draft.missionId} ${status}`,
      body: boundEventBody(`Mission ${draft.missionId} is now ${status}.`),
    }
  }
  if (type === 'plan.review.verdict') {
    return {
      from: entry.sender,
      to,
      subject: `plan review r${draft.planRevision ?? '?'} round ${draft.round ?? 1}: ${draft.verdict ?? draft.status ?? 'verdict'}`,
      body: boundEventBody(`${boundEventText(draft.summary ?? `plan review verdict ${draft.verdict ?? draft.status ?? ''} on revision ${draft.planRevision ?? '?'}`, EVENT_TEXT_MAX)}. Read the durable review record with tower.mission.planDag inside tower_script.`),
    }
  }
  if (type === 'scheduler.attention') {
    return {
      from: entry.sender,
      to,
      subject: `scheduler attention: ${draft.status ?? 'needs-human'}${typeof draft.missionId === 'string' ? ` on ${draft.missionId}` : ''}`,
      body: boundEventBody(`${boundEventText(draft.summary ?? 'the scheduler needs a human decision', EVENT_TEXT_MAX)}. Read authoritative state with tower.mission.planDag inside tower_script; no automatic retry will start.`),
    }
  }
  if (type.startsWith('tower.mission.pr-')) return prAutomaticNotice(draft, type, entry, boundEventBody)
  if (type === 'human.answer') {
    const answer = boundEventText(draft.answer ?? '', EVENT_TEXT_MAX)
    return {
      from: entry.sender,
      to,
      subject: `human answer: ${draft.questionId ?? 'question'}`,
      body: boundEventBody(`Human answer for ${draft.questionId ?? 'question'}: ${answer}`),
      ...(typeof draft.missionId === 'string' && draft.missionId ? { scope: draft.missionId } : {}),
    }
  }
  throw new TypeError(`no notice template for automatic event ${type}`)
}

/** @param {string} body */
function boundEventBody(body) {
  const text = String(body ?? '')
  return text.length <= EVENT_NOTICE_BODY_MAX ? text : `${text.slice(0, EVENT_NOTICE_BODY_MAX - 1)}…`
}

// ---------------------------------------------------------------------------
// Durable outbox append + retention.
// ---------------------------------------------------------------------------

/**
 * Append one event and its single durable notice into the caller's state draft
 * (the caller owns the lock and the state write). Duplicate emits with the same
 * dedupe key are no-ops returning the existing row. Event types outside the
 * closed catalog are refused before anything is mutated.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} draft
 * @param {number} now
 * @returns {{ event: Record<string, any>, notice: Record<string, any>, created: boolean }}
 */
export function appendAutomaticEventInState(state, draft, now) {
  if (!isPlainObject(state)) throw new TypeError('automatic event requires a state draft')
  if (!isPlainObject(draft)) throw new TypeError('automatic event requires a descriptor')
  const type = assertAutomaticEventType(draft.type)
  const key = typeof draft.key === 'string' ? draft.key : ''
  if (key.trim().length === 0 || key.length > EVENT_KEY_MAX) {
    throw new TypeError(`automatic event ${type} requires a dedupe key of 1-${EVENT_KEY_MAX} characters`)
  }
  if (typeof draft.recipient !== 'string' || draft.recipient.trim().length === 0) {
    throw new TypeError(`automatic event ${type} requires a derived recipient`)
  }
  if (draft.recipientAgentId !== null && draft.recipientAgentId !== undefined && (typeof draft.recipientAgentId !== 'string' || draft.recipientAgentId.length === 0)) {
    throw new TypeError(`automatic event ${type} has an invalid recipientAgentId`)
  }
  if (!Number.isFinite(now)) throw new TypeError('automatic event requires a finite timestamp')
  const existing = (Array.isArray(state.events) ? state.events : []).find((event) => event?.key === key)
  if (existing) {
    const notice = (Array.isArray(state.messages) ? state.messages : []).find((message) => message?.id === existing.noticeId)
    return { event: existing, notice: notice ?? null, created: false }
  }
  const noticeInput = automaticEventNotice({ ...draft, type })
  const message = appendStateMessageSafe(state, noticeInput, now)
  const seq = (Number.isInteger(state.eventSeq) && state.eventSeq >= 0 ? state.eventSeq : 0) + 1
  state.eventSeq = seq
  /** @type {Record<string, any>} */
  const event = {
    id: `evt-${seq}`,
    seq,
    type,
    key,
    at: now,
    recipient: draft.recipient,
    recipientAgentId: draft.recipientAgentId ?? null,
    noticeId: message.id,
    wake: null,
  }
  for (const field of EVENT_OPTIONAL_FIELDS) {
    const value = draft[field]
    if (value === undefined) continue
    if (value === null) {
      // Only optional metadata with a null-tolerant reader is kept; nulls are
      // omitted so the persisted row stays compact.
      continue
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) event[field] = value
      continue
    }
    if (typeof value === 'boolean') {
      event[field] = value
      continue
    }
    if (typeof value === 'string') {
      const max = field === 'summary' || field === 'answer' || field === 'detail' || field === 'nextAction' || field === 'reviewedCommit' ? EVENT_TEXT_MAX : 200
      event[field] = value.length <= max ? value : value.slice(0, max)
    }
  }
  if (!Array.isArray(state.events)) state.events = []
  state.events.push(event)
  // Decorate the notice with its event identity. These fields are optional and
  // additive on the message schema.
  message.eventId = event.id
  message.eventType = type
  pruneAutomaticEvents(state)
  return { event, notice: message, created: true }
}

/** @param {Record<string, any>} state @param {any} input @param {number} now */
function appendStateMessageSafe(state, input, now) {
  if (!Array.isArray(state.messages)) state.messages = []
  const seq = (state.messageSeq ?? 0) + 1
  state.messageSeq = seq
  const message = {
    id: `msg-${seq}`,
    seq,
    from: input.from,
    to: input.to,
    subject: input.subject,
    body: input.body,
    scope: input.scope ?? null,
    consentRef: input.consentRef ?? null,
    at: now,
    readBy: [],
    delivery: [],
  }
  state.messages.push(message)
  return message
}

/**
 * Drop the oldest event rows over the retention cap. Notices remain in the
 * inbox ledger; only the compact event index is bounded.
 * @param {Record<string, any>} state
 * @param {number} [limit]
 * @returns {string[]} pruned event ids
 */
export function pruneAutomaticEvents(state, limit = EVENT_HISTORY_LIMIT) {
  if (!Array.isArray(state?.events)) return []
  const cap = Number.isInteger(limit) && limit >= 0 ? limit : EVENT_HISTORY_LIMIT
  if (state.events.length <= cap) return []
  const ordered = [...state.events].sort((a, b) => Number(a?.seq ?? 0) - Number(b?.seq ?? 0))
  const drop = new Set(ordered.slice(0, state.events.length - cap).map((event) => event?.id))
  state.events = state.events.filter((event) => !drop.has(event?.id))
  return [...drop]
}

/**
 * Largest event sequence in a persisted state document (0 for legacy states).
 * @param {any} state
 * @returns {number}
 */
export function automaticEventHighWater(state) {
  if (!Array.isArray(state?.events)) return Number.isInteger(state?.eventSeq) ? state.eventSeq : 0
  let max = Number.isInteger(state?.eventSeq) ? state.eventSeq : 0
  for (const event of state.events) {
    if (Number.isInteger(event?.seq) && event.seq > max) max = event.seq
  }
  return max
}

/**
 * Semantic validation for the optional `events` ledger and its paired notices.
 * Legacy documents without `events` are valid. Returns null when valid, else
 * the state-corrupt diagnostic.
 * @param {Record<string, any>} state
 * @param {string} [where]
 * @returns {string | null}
 */
export function automaticEventLedgerError(state, where = '') {
  if (!isPlainObject(state)) return `tower state is not an object${where}`
  // The exploratory 2.x watch registry was rejected by ADR 0025. Its fields
  // must never appear in 3.0 state.
  if (state.watches !== undefined || state.watchSeq !== undefined) {
    return `tower state carries a removed wait registry (watches/watchSeq); ADR 0025 has no watch state${where}`
  }
  const { events, eventSeq } = state
  if (eventSeq !== undefined && (!Number.isInteger(eventSeq) || eventSeq < 0)) {
    return `tower state eventSeq is not a non-negative integer${where}`
  }
  if (events === undefined) return null
  if (!Array.isArray(events)) return `tower state events is not an array${where}`
  if (events.length > 0 && eventSeq === undefined) return `tower state events requires eventSeq${where}`
  const ids = new Set()
  const keys = new Set()
  const notices = new Set()
  let maxSeq = 0
  for (const event of events) {
    if (!isPlainObject(event)) return `invalid automatic event entry${where}`
    if (typeof event.id !== 'string' || !/^evt-[1-9]\d*$/.test(event.id)) return `automatic event has invalid id ${String(event.id)}${where}`
    if (ids.has(event.id)) return `duplicate automatic event id ${event.id}${where}`
    ids.add(event.id)
    const seq = Number(event.id.slice(4))
    if (event.seq !== seq) return `automatic event ${event.id} has a mismatched seq${where}`
    if (seq > maxSeq) maxSeq = seq
    if (!isAutomaticEventType(event.type)) return `automatic event ${event.id} has unknown type ${String(event.type)}${where}`
    if (typeof event.key !== 'string' || event.key.trim().length === 0 || event.key.length > EVENT_KEY_MAX) {
      return `automatic event ${event.id} has an invalid dedupe key${where}`
    }
    if (keys.has(event.key)) return `duplicate automatic event dedupe key ${event.key}${where}`
    keys.add(event.key)
    if (typeof event.recipient !== 'string' || event.recipient.trim().length === 0) return `automatic event ${event.id} has no recipient${where}`
    if (event.recipientAgentId !== null && (typeof event.recipientAgentId !== 'string' || event.recipientAgentId.length === 0)) {
      return `automatic event ${event.id} has invalid recipientAgentId${where}`
    }
    if (typeof event.at !== 'number' || !Number.isFinite(event.at)) return `automatic event ${event.id} has invalid at${where}`
    if (typeof event.noticeId !== 'string' || event.noticeId.length === 0) return `automatic event ${event.id} has no noticeId${where}`
    if (notices.has(event.noticeId)) return `automatic events share one notice ${event.noticeId}${where}`
    notices.add(event.noticeId)
    const message = (Array.isArray(state.messages) ? state.messages : []).find((entry) => entry?.id === event.noticeId)
    if (!message) return `automatic event ${event.id} names missing notice ${event.noticeId}${where}`
    if (message.to !== event.recipient) return `automatic event ${event.id} notice ${event.noticeId} is not addressed to its recipient${where}`
    if (message.eventId !== event.id || message.eventType !== event.type) {
      return `automatic event ${event.id} and notice ${event.noticeId} disagree about their event identity${where}`
    }
    if (event.wake !== null && event.wake !== undefined) {
      const wake = event.wake
      if (!isPlainObject(wake) || typeof wake.attempted !== 'boolean' || !['followup', 'steer', 'injected', 'skipped'].includes(wake.delivery)) {
        return `automatic event ${event.id} has an invalid wake record${where}`
      }
      if (typeof wake.at !== 'number' || !Number.isFinite(wake.at)) return `automatic event ${event.id} wake has invalid at${where}`
      if (wake.reason !== undefined && (typeof wake.reason !== 'string' || wake.reason.length === 0)) return `automatic event ${event.id} wake has invalid reason${where}`
    }
    for (const field of EVENT_OPTIONAL_FIELDS) {
      const value = event[field]
      if (value === undefined) continue
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return `automatic event ${event.id} has invalid ${field}${where}`
      }
      if (typeof value === 'string' && value.length > EVENT_NOTICE_BODY_MAX) return `automatic event ${event.id} ${field} exceeds its bound${where}`
    }
    for (const field of Object.keys(event)) {
      if (!OPTIONAL_KEYS.has(field) && !['id', 'seq', 'type', 'key', 'at', 'recipient', 'recipientAgentId', 'noticeId', 'wake'].includes(field)) {
        return `automatic event ${event.id} has unknown field ${field}${where}`
      }
    }
  }
  if (maxSeq > 0 && (eventSeq === undefined || eventSeq < maxSeq)) {
    return `tower state eventSeq ${String(eventSeq)} is below the newest event id evt-${maxSeq}${where}`
  }
  // Message-side tamper checks: an event-decorated notice must point back to a
  // real event of the same type, and a direct notice may not carry an event id
  // that disagrees with the ledger.
  const byId = new Map(events.map((event) => [event.id, event]))
  for (const message of Array.isArray(state.messages) ? state.messages : []) {
    if (message?.eventId === undefined && message?.eventType === undefined) continue
    if (typeof message.eventId !== 'string' || !/^evt-[1-9]\d*$/.test(message.eventId)) return `message ${String(message.id)} has an invalid eventId${where}`
    if (!isAutomaticEventType(message.eventType)) return `message ${String(message.id)} has an invalid eventType${where}`
    const event = byId.get(message.eventId)
    if (event && (event.noticeId !== message.id || event.type !== message.eventType || event.recipient !== message.to)) {
      return `message ${String(message.id)} disagrees with automatic event ${event.id}${where}`
    }
  }
  return null
}
