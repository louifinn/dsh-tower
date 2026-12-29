// Confirmed stop and safe attempt replacement (#449, ADR 0032 §6/§8).
//
// A fenced attempt is authority-revoked but not automatically dead. This pure
// module accepts ONE kind of proof: a fresh, authoritative Host subagent-catalog
// observation that is bound to the existing attempt's runtime identity and
// explicitly reports the child `inactive`. Timeouts, cancellation callback
// returns/errors, roster or catalog absence, unreadable catalogs, restarts and
// the fence itself never satisfy it. Confirmation appends immutable evidence to
// the fenced attempt; it never unfences, terminalizes or completes it.
//
// Callers own the state lock, persistence and Host I/O. The Host adapter reads
// the catalog through the existing injected `subagents` service and stamps the
// observation with Tower's injected clock port.
// @ts-check
import { TowerToolError } from '../errors.js'
import { isTowerRole } from '../roles.js'
import { ROSTER_INACTIVE_STATES } from '../roster.js'
import { setRosterState } from '../collab/roster.js'
import { ROSTER_STATE } from '../vocabulary.js'

export const CONFIRMED_STOP_SOURCE = 'host.subagent-catalog.listDescendants'
export const CONFIRMED_STOP_ACTION = 'confirmed-stop'
export const CONFIRMED_STOP_EVIDENCE = 'catalog-activity-inactive'
export const CONFIRMED_STOP_OUTCOMES = Object.freeze(['stopped', 'cannot-write'])
/** The observation must be made at/after the fence and recorded while still fresh. */
export const CONFIRMED_STOP_MAX_AGE_MS = 30_000
/** The one catalog reading that explicitly proves the child is no longer live. */
export const CONFIRMED_STOP_ACTIVITY = 'inactive'
export const CONFIRMED_STOP_AWAITED = 'fresh authoritative Host subagent-catalog evidence bound to this attempt identity (agent/roster/parent session) explicitly reporting the child inactive/stopped; timeout, callback return/error, roster/catalog absence, unreadable catalog, restart and fence alone are not proof'

const REF_MAX = 260
const ACTOR_MAX = 120
const IDENTITY_KEYS = new Set(['agentId', 'rosterName', 'parentSessionId', 'sessionId'])
const RECORD_KEYS = new Set(['action', 'attemptId', 'missionId', 'source', 'ref', 'observedAt', 'recordedAt', 'outcome', 'evidence', 'identity', 'actor', 'role'])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}
/** @param {unknown} value @returns {boolean} */
function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
/** @param {unknown} value @returns {boolean} */
function knownRef(value) {
  return nonEmpty(value) && value !== 'unknown'
}
/** @param {Record<string, any>} value @param {Set<string>} allowed @returns {string | null} */
function unexpectedKey(value, allowed) {
  for (const key of Object.keys(value)) if (!allowed.has(key)) return key
  return null
}

/**
 * Whether a durable attempt carries valid confirmed-stop evidence. State
 * validation enforces the record shape; this is the semantic gate used by
 * replacement, capacity and read projections.
 * @param {Record<string, any> | null | undefined} attempt
 * @returns {boolean}
 */
export function planAttemptHasConfirmedStop(attempt) {
  return isPlainObject(attempt) && attempt.state === 'fenced' && isPlainObject(attempt.confirmedStop)
}

/**
 * Durable wake-authority refusal for one Host agent/session identity (#449,
 * R487 F368-1). Automatic-event wakes call this on fresh durable state before
 * any Host `followup`/`steer`: a fenced plan attempt is permanently
 * non-runnable, so its bound identity must never be woken again — not while
 * the stop is unconfirmed and not after confirmed stop or a newer replacement.
 * `inactive` in the Host catalog is only idle/resumable, not permanent
 * containment.
 *
 * The authoritative binding is the durable `plan.attemptLog[]` itself: every
 * fenced attempt in the retained history is considered (including a
 * historical confirmed-stopped attempt superseded by a replacement), and the
 * identity is bound when its durable `runtimeRefs.agentId` or
 * `runtimeRefs.sessionId` equals the recipient, or when a roster row durably
 * stamped with that fenced attempt id carries the recipient agent id. Roster
 * state/status and catalog activity are never consulted, so an idle, active,
 * missing or freshly replaced roster projection cannot re-enable a fenced
 * identity. Returns null when no fenced attempt is bound to the identity;
 * otherwise a bounded refusal fact record (never raw prompts/output).
 * @param {Record<string, any>} state durable Tower state (fresh load)
 * @param {unknown} agentId Host agent/session id addressed by the event
 * @returns {{ reason: 'plan-attempt-fenced', attemptId: string, missionId: string, role: string, stopStatus: 'terminating-unconfirmed' | 'confirmed-stopped', confirmedStop: boolean } | null}
 */
export function planWakeAuthorityRefusal(state, agentId) {
  const id = typeof agentId === 'string' ? agentId : ''
  if (!nonEmpty(id) || id === 'unknown') return null
  const log = Array.isArray(state?.plan?.attemptLog) ? state.plan.attemptLog : []
  const rows = Array.isArray(state?.roster) ? state.roster : []
  for (const attempt of log) {
    if (!isPlainObject(attempt) || attempt.state !== 'fenced') continue
    const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
    const byAgent = knownRef(refs.agentId) && refs.agentId === id
    const bySession = knownRef(refs.sessionId) && refs.sessionId === id
    const byStampedRow = rows.some((row) => isPlainObject(row) && row.agentId === id && row.planAttemptId === attempt.attemptId)
    if (!byAgent && !bySession && !byStampedRow) continue
    const confirmed = planAttemptHasConfirmedStop(attempt)
    return {
      reason: 'plan-attempt-fenced',
      attemptId: String(attempt.attemptId ?? ''),
      missionId: String(attempt.missionId ?? ''),
      role: String(attempt.role ?? ''),
      stopStatus: confirmed ? 'confirmed-stopped' : 'terminating-unconfirmed',
      confirmedStop: confirmed,
    }
  }
  return null
}

/**
 * Role/actor-neutral derivation of the operator surface facts for one fenced
 * attempt. `draining` and `confirmedStopped` are evidence overlays: the durable
 * authority state stays `fenced` and never becomes `terminal`/`completed`.
 * @param {Record<string, any> | null | undefined} attempt
 */
export function planAttemptStopFacts(attempt) {
  if (!isPlainObject(attempt) || attempt.state !== 'fenced') return null
  const confirmed = planAttemptHasConfirmedStop(attempt)
  return {
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    state: 'fenced',
    status: confirmed ? 'confirmed-stopped' : 'unconfirmed',
    condition: confirmed ? 'stopped' : 'terminating/draining',
    confirmed,
    awaited: confirmed ? null : CONFIRMED_STOP_AWAITED,
    action: confirmed
      ? { method: 'agent.spawn', args: { missionId: attempt.missionId, role: attempt.role }, alternative: { method: 'agent.takeover', args: { missionId: attempt.missionId, role: attempt.role } } }
      : { method: 'agent.confirmStop', args: { attemptId: attempt.attemptId } },
    replacement: confirmed
      ? {
          allowed: true,
          requires: 'new-attempt',
          guidance: `start a fresh operator-authorised attempt (for example tower.agent.spawn({ missionId: "${attempt.missionId}" }) or agent.takeover); it gets a new attempt id, current snapshot and new runtime identity, while the confirmed old attempt stays fenced history`,
        }
      : {
          allowed: false,
          blockedBy: 'confirmed-stop-required',
          guidance: `run tower.agent.confirmStop({ attemptId: "${attempt.attemptId}" }) after a fresh authoritative Host catalog read reports the bound child inactive; no replacement attempt, roster reservation or Host launch is created before then`,
        },
  }
}

/**
 * Build the legal replacement refusal for a still-fenced owning attempt, or
 * null when confirmed stop permits a new attempt. Confirmed stop never permits
 * reusing the dead execution's runtime identity: that would make late old
 * output indistinguishable from the replacement.
 * @param {Record<string, any>} attempt
 * @param {{ agentId?: unknown, rosterName?: unknown }} [input]
 * @returns {TowerToolError | null}
 */
export function fencedAttemptReplacementRefusal(attempt, input = {}) {
  const missionId = String(attempt?.missionId ?? 'unknown')
  if (!planAttemptHasConfirmedStop(attempt)) {
    return new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} has ${String(attempt?.owner)}-owned attempt ${String(attempt?.attemptId)} in a durable fenced/terminating state with no confirmed stop; fencing revoked its mutation rights and replacement is refused until a fresh authoritative Host observation confirms the old execution stopped. Awaited: fresh authoritative Host subagent-catalog evidence bound to this attempt identity explicitly reporting the child inactive (timeout, cancellation callback return/error, roster or catalog absence, unreadable catalog and restart are not proof). Run tower.agent.confirmStop({ attemptId: "${String(attempt?.attemptId)}" }); no replacement attempt, roster reservation or Host launch was created`,
      {
        nextAction: `run tower.agent.confirmStop({ attemptId: "${String(attempt?.attemptId)}" }) after the Host catalog reports the bound child inactive; replacement stays refused until then`,
        details: {
          reason: 'plan-attempt-fenced',
          missionId,
          attemptId: attempt?.attemptId,
          owner: attempt?.owner,
          state: 'fenced',
          stopStatus: 'terminating-unconfirmed',
          awaited: CONFIRMED_STOP_AWAITED,
          action: { method: 'agent.confirmStop', args: { attemptId: attempt?.attemptId } },
          awaitAction: { method: 'agent.confirmStop', args: { attemptId: attempt?.attemptId } },
          replacement: { allowed: false, blockedBy: 'confirmed-stop-required' },
        },
      },
    )
  }
  const fencedAgent = attempt?.runtimeRefs?.agentId
  const requestedAgent = input?.agentId
  if (knownRef(requestedAgent) && knownRef(fencedAgent) && requestedAgent === fencedAgent) {
    return new TowerToolError(
      'invalid-transition',
      `attempt ${attempt.attemptId} on ${missionId} is confirmed stopped, but this path would reuse its dead runtime identity ${fencedAgent}; late output from the old attempt must remain distinguishable and quarantined. Start a fresh replacement with tower.agent.spawn({ missionId: "${missionId}" }) or agent.takeover so it gets a new attempt id, fresh snapshot and new runtime identity; no attempt or worker was created`,
      {
        nextAction: `start a fresh replacement with tower.agent.spawn({ missionId: "${missionId}" }) or agent.takeover; warm resume/wake of the confirmed-dead runtime identity is refused`,
        details: {
          reason: 'plan-attempt-identity-reuse',
          missionId,
          attemptId: attempt.attemptId,
          agentId: requestedAgent,
          state: 'fenced',
          stopStatus: 'confirmed-stopped',
          replacement: { allowed: true, requires: 'new-runtime-identity', guidance: 'use agent.spawn or agent.takeover with a fresh runtime identity, not warm resume/wake of the old agent' },
        },
      },
    )
  }
  return null
}

/** @param {Record<string, any>} state @param {Record<string, any>} attempt @param {string} agentId @returns {Record<string, any> | null} */
function boundRosterRow(state, attempt, agentId) {
  const refs = isPlainObject(attempt?.runtimeRefs) ? attempt.runtimeRefs : {}
  const rows = (Array.isArray(state?.roster) ? state.roster : []).filter((row) => row && row.missionId === attempt.missionId && row.role === attempt.role)
  const stamped = rows.filter((row) => nonEmpty(row.planAttemptId))
  if (stamped.length > 0) {
    const exact = stamped.find((row) => row.planAttemptId === attempt.attemptId) ?? null
    return exact
  }
  return rows.find((row) => row.agentId === agentId && (!knownRef(refs.rosterName) || row.name === refs.rosterName)) ?? null
}

/**
 * Resolve the fenced attempt and its bound Host identity before taking a fresh
 * catalog observation. Never uses roster/activity guesses as proof: it only
 * identifies which parent catalog and agent id must be observed.
 * @param {Record<string, any>} state
 * @param {unknown} attemptId
 */
export function confirmedStopObservationTarget(state, attemptId) {
  const id = typeof attemptId === 'string' ? attemptId : ''
  const log = Array.isArray(state?.plan?.attemptLog) ? state.plan.attemptLog : []
  const attempt = log.find((entry) => entry && entry.attemptId === id) ?? null
  if (!attempt) return { ready: false, status: 'missing', attemptId: id }
  if (attempt.state === 'active') return { ready: false, status: 'not-fenced', attempt, attemptId: id }
  if (attempt.state === 'terminal') return { ready: false, status: 'terminal', attempt, attemptId: id }
  if (planAttemptHasConfirmedStop(attempt)) return { ready: false, status: 'already-confirmed', attempt, attemptId: id }
  if (attempt.state !== 'fenced') return { ready: false, status: 'not-fenced', attempt, attemptId: id }
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  if (!knownRef(refs.agentId)) return { ready: false, status: 'identity-unbound', attempt, attemptId: id, reason: 'the attempt has no bound runtime agent/session identity to observe' }
  const agentId = String(refs.agentId)
  const row = boundRosterRow(state, attempt, agentId)
  if (!row) return { ready: false, status: 'identity-unbound', attempt, attemptId: id, reason: 'no roster row is bound to the attempt runtime identity' }
  if (row.agentId !== agentId) return { ready: false, status: 'identity-mismatch', attempt, row, attemptId: id, reason: 'the bound roster row identity does not match the attempt runtime agent/session identity' }
  if (nonEmpty(row.planAttemptId) && row.planAttemptId !== attempt.attemptId) return { ready: false, status: 'identity-mismatch', attempt, row, attemptId: id, reason: 'the bound roster row names a different attempt' }
  if (knownRef(refs.rosterName) && row.name !== refs.rosterName) return { ready: false, status: 'identity-mismatch', attempt, row, attemptId: id, reason: 'the roster row name differs from the attempt runtime identity' }
  if (!nonEmpty(row.parentSessionId)) return { ready: false, status: 'identity-unbound', attempt, row, attemptId: id, reason: 'the bound roster row has no parent session whose Host catalog can be read' }
  return {
    ready: true,
    status: 'ready',
    attempt,
    row,
    attemptId: id,
    agentId,
    rosterName: row.name,
    parentSessionId: row.parentSessionId,
    boundAttemptId: nonEmpty(row.planAttemptId) ? row.planAttemptId : null,
  }
}

/** @param {string} reason @param {string} message @param {Record<string, any>} [extra] */
function refusal(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra }
}

/**
 * Pure evidence evaluation for confirmed stop. Accepts only a fresh,
 * authoritative, identity-bound catalog observation explicitly reporting the
 * attempt's bound child `inactive`. Returns the durable evidence record to
 * append, or a typed refusal that never confirms.
 * @param {Record<string, any>} attempt
 * @param {Record<string, any> | null | undefined} row
 * @param {Record<string, any> | null | undefined} observation
 * @param {number} now
 * @param {{ actor?: any } } [options]
 * @returns {Record<string, any>}
 */
export function evaluateConfirmedStopEvidence(attempt, row, observation, now, options = {}) {
  if (!isPlainObject(attempt) || attempt.state !== 'fenced' || !isPlainObject(attempt.fence)) {
    return refusal('attempt-not-fenced', 'only a durably fenced plan attempt can receive confirmed-stop evidence')
  }
  if (planAttemptHasConfirmedStop(attempt)) return refusal('already-confirmed', 'this fenced attempt already carries confirmed-stop evidence')
  const actorInput = options.actor
  const actor = isPlainObject(actorInput) && isTowerRole(actorInput.role)
    ? { actor: nonEmpty(actorInput.name) ? String(actorInput.name).slice(0, ACTOR_MAX) : 'tower', role: String(actorInput.role) }
    : null
  if (!actor) return refusal('not-authorized', 'only an authorised Tower/human operator can record confirmed stop')
  const fenceAt = Number(attempt.fence.at)
  if (!finiteNonNegative(now) || !finiteNonNegative(fenceAt)) return refusal('observation-stale', 'the observation or fence time is not a finite clock instant')
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  if (!knownRef(refs.agentId)) return refusal('identity-unbound', 'the attempt has no bound runtime agent/session identity; an unbound observation can never confirm stop')
  const agentId = String(refs.agentId)
  if (!isPlainObject(row)) return refusal('identity-unbound', 'the attempt runtime identity is not bound to a roster row; roster absence is not proof of stop')
  if (row.missionId !== attempt.missionId || row.role !== attempt.role || row.agentId !== agentId) {
    return refusal('identity-mismatch', 'the observed roster row identity does not match this attempt')
  }
  if (nonEmpty(row.planAttemptId) && row.planAttemptId !== attempt.attemptId) return refusal('identity-mismatch', 'the roster row is stamped for a different plan attempt')
  if (knownRef(refs.rosterName) && row.name !== refs.rosterName) return refusal('identity-mismatch', 'the roster name does not match the attempt runtime identity')
  if (!nonEmpty(row.parentSessionId)) return refusal('identity-unbound', 'the bound roster row has no parent session to observe')
  if (!isPlainObject(observation)) return refusal('observation-missing', 'no Host observation was supplied; nothing can confirm stop')
  if (observation.source !== CONFIRMED_STOP_SOURCE) return refusal('source-untrusted', `confirmed stop requires the authoritative Host catalog source ${CONFIRMED_STOP_SOURCE}; ${String(observation.source ?? 'missing')} is not accepted`)
  if (!nonEmpty(observation.ref) || observation.ref.length > REF_MAX) return refusal('observation-ref-invalid', 'the Host observation needs a bounded source reference')
  if (observation.agentId !== agentId) return refusal('identity-mismatch', 'the Host observation names a different agent/session than this attempt')
  if (observation.parentSessionId !== row.parentSessionId) return refusal('identity-mismatch', 'the Host observation was read for a different parent session')
  if (observation.rosterName !== row.name) return refusal('identity-mismatch', 'the Host observation names a different roster identity')
  if (observation.boundAttemptId !== undefined && observation.boundAttemptId !== null && observation.boundAttemptId !== attempt.attemptId) {
    return refusal('identity-mismatch', 'the Host observation was bound to a different plan attempt')
  }
  const observedAt = Number(observation.observedAt)
  if (!finiteNonNegative(observedAt) || observedAt < fenceAt) {
    return refusal('observation-stale', 'the Host observation predates the durable fence; only a fresh observation after fencing can confirm stop')
  }
  if (observedAt > now) return refusal('observation-stale', 'the Host observation time is ahead of the recording clock; a stale/future observation never confirms')
  if (now - observedAt > CONFIRMED_STOP_MAX_AGE_MS) {
    return refusal('observation-stale', `the Host observation is ${Math.round(now - observedAt)}ms old (max ${CONFIRMED_STOP_MAX_AGE_MS}ms); it is not fresh enough to record confirmed stop`)
  }
  if (observation.status !== 'ok' || Number(observation.timedOut) > 0) {
    return refusal('catalog-unavailable', `the Host subagent catalog did not produce an authoritative readable observation (${String(observation.status ?? 'unavailable')}); unreadable catalogs never confirm stop`)
  }
  if (observation.authoritative !== true) {
    return refusal('catalog-not-authoritative', 'the Host catalog read was not authoritative (for example an empty or partial descendant list); catalog absence is not proof of stop')
  }
  const activity = isPlainObject(observation.activity) ? observation.activity : {}
  if (!Object.prototype.hasOwnProperty.call(activity, agentId)) {
    return refusal('catalog-absence-not-proof', 'the authoritative catalog did not list this bound agent; absence is not proof of stop')
  }
  const reading = activity[agentId]
  if (reading === 'running') return refusal('execution-live', 'the Host catalog reports the bound child running; confirmed stop cannot be recorded')
  if (reading !== CONFIRMED_STOP_ACTIVITY) {
    return refusal('activity-not-terminal', `the Host catalog reports "${String(reading)}" for the bound child, which is not explicit stopped/inactive evidence`)
  }
  const observedSession = knownRef(refs.sessionId) ? String(refs.sessionId) : 'unknown'
  const record = {
    action: CONFIRMED_STOP_ACTION,
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    source: CONFIRMED_STOP_SOURCE,
    ref: observation.ref,
    observedAt,
    recordedAt: now,
    outcome: 'stopped',
    evidence: CONFIRMED_STOP_EVIDENCE,
    identity: {
      agentId,
      rosterName: row.name,
      parentSessionId: row.parentSessionId,
      sessionId: observedSession,
      ...(knownRef(row.planAttemptId) ? { planAttemptId: row.planAttemptId } : {}),
    },
    actor: actor.actor,
    role: actor.role,
  }
  return { ok: true, record }
}

/**
 * Pure state-draft transition: append confirmed-stop evidence to one fenced
 * attempt. Never unfences, terminalizes, changes owner/snapshot or rewrites
 * existing history; idempotent duplicates report the existing record.
 * @param {Record<string, any>} state
 * @param {{ attemptId: string, actor?: any, observation?: Record<string, any> | null, now: number }} input
 * @returns {Record<string, any>}
 */
export function recordPlanAttemptConfirmedStopInState(state, input) {
  const attemptId = typeof input?.attemptId === 'string' ? input.attemptId : ''
  const log = Array.isArray(state?.plan?.attemptLog) ? state.plan.attemptLog : []
  const attempt = log.find((entry) => entry && entry.attemptId === attemptId) ?? null
  if (!attempt) return { status: 'missing', attemptId, message: `plan attempt ${attemptId || '(missing)'} is not retained; no confirmed-stop evidence can be recorded` }
  if (attempt.state === 'fenced' && planAttemptHasConfirmedStop(attempt)) {
    return { status: 'duplicate', attempt, record: structuredClone(attempt.confirmedStop) }
  }
  if (!isPlainObject(input?.actor) || !isTowerRole(input.actor.role)) {
    return refusal('not-authorized', 'only an authorised Tower/human operator can record confirmed stop')
  }
  if (attempt.state === 'active') {
    return { status: 'not-fenced', attempt, attemptId, message: `plan attempt ${attemptId} is active, not fenced; confirmed stop is recorded only after an explicit durable fence, and an active attempt is never pre-confirmed stopped` }
  }
  if (attempt.state === 'terminal') {
    return { status: 'terminal', attempt, attemptId, message: `plan attempt ${attemptId} is already terminal (${String(attempt.terminalOutcome)}); terminal history is immutable and never becomes confirmed-stopped` }
  }
  const target = confirmedStopObservationTarget(state, attemptId)
  if (!target.ready) {
    return refusal(target.status, target.reason ?? `the attempt cannot be bound to a fresh Host observation (${target.status}); confirmed stop was not recorded`, { attempt, attemptId, targetStatus: target.status })
  }
  const now = Number(input?.now)
  const evaluated = evaluateConfirmedStopEvidence(attempt, target.row, input?.observation, now, { actor: input?.actor })
  if (evaluated.ok !== true) {
    return { ...evaluated, attempt, attemptId, status: 'refused' }
  }
  attempt.confirmedStop = evaluated.record
  // Derived projection only, after the authoritative append: the old row stops
  // counting as a live worker slot. Authority remains the attempt ledger.
  const row = target.row
  if (row && !ROSTER_INACTIVE_STATES.includes(String(row.state))) {
    setRosterState(row, ROSTER_STATE.interrupted, 'confirmedStop')
    row.outcome = 'confirmed stopped by authoritative Host catalog observation'
    row.outcomeAt = now
  }
  return { status: 'confirmed', attempt, record: structuredClone(evaluated.record), row }
}

/**
 * Validate a stored `confirmedStop` record against its fenced attempt. Used by
 * durable state validation on every load/write.
 * @param {Record<string, any>} attempt
 * @param {string} where
 * @returns {string | null}
 */
export function confirmedStopRecordError(attempt, where) {
  const record = attempt?.confirmedStop
  if (record === undefined) return null
  if (!isPlainObject(record)) return `${where}.confirmedStop is not an object`
  const extra = unexpectedKey(record, RECORD_KEYS)
  if (extra !== null) return `${where}.confirmedStop has unexpected field ${extra}`
  if (record.action !== CONFIRMED_STOP_ACTION) return `${where}.confirmedStop.action must be ${CONFIRMED_STOP_ACTION}`
  if (record.attemptId !== attempt.attemptId) return `${where}.confirmedStop.attemptId does not match the attempt`
  if (record.missionId !== attempt.missionId) return `${where}.confirmedStop.missionId does not match the attempt`
  if (record.source !== CONFIRMED_STOP_SOURCE) return `${where}.confirmedStop.source is not the authoritative Host catalog source`
  if (!nonEmpty(record.ref) || record.ref.length > REF_MAX) return `${where}.confirmedStop.ref is invalid`
  if (!finiteNonNegative(record.observedAt)) return `${where}.confirmedStop.observedAt is invalid`
  if (!finiteNonNegative(record.recordedAt)) return `${where}.confirmedStop.recordedAt is invalid`
  if (record.recordedAt < record.observedAt) return `${where}.confirmedStop.recordedAt predates its observation`
  const fence = isPlainObject(attempt.fence) ? attempt.fence : null
  if (!fence || !finiteNonNegative(fence.at)) return `${where}.confirmedStop requires a durable fence time`
  if (record.observedAt < fence.at) return `${where}.confirmedStop observation predates the fence`
  if (!CONFIRMED_STOP_OUTCOMES.includes(record.outcome)) return `${where}.confirmedStop.outcome is invalid`
  if (record.evidence !== CONFIRMED_STOP_EVIDENCE) return `${where}.confirmedStop.evidence is invalid`
  // Catalog inactivity proves the child stopped; it does not by itself prove a
  // separate cannot-write outcome, so only `stopped` is valid with this source.
  if (record.outcome !== 'stopped') return `${where}.confirmedStop cannot claim cannot-write from catalog inactivity evidence alone`
  const identity = record.identity
  if (!isPlainObject(identity)) return `${where}.confirmedStop.identity is not an object`
  const extraIdentity = unexpectedKey(identity, new Set([...IDENTITY_KEYS, 'planAttemptId']))
  if (extraIdentity !== null) return `${where}.confirmedStop.identity has unexpected field ${extraIdentity}`
  if (!knownRef(identity.agentId)) return `${where}.confirmedStop.identity.agentId is invalid`
  if (!nonEmpty(identity.rosterName) || identity.rosterName.length > 260) return `${where}.confirmedStop.identity.rosterName is invalid`
  if (!nonEmpty(identity.parentSessionId) || identity.parentSessionId.length > 260) return `${where}.confirmedStop.identity.parentSessionId is invalid`
  if (!nonEmpty(identity.sessionId) || identity.sessionId.length > 260) return `${where}.confirmedStop.identity.sessionId is invalid`
  if (identity.planAttemptId !== undefined && identity.planAttemptId !== attempt.attemptId) return `${where}.confirmedStop.identity.planAttemptId does not match the attempt`
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  if (identity.agentId !== refs.agentId) return `${where}.confirmedStop.identity.agentId does not match the attempt runtime identity`
  if (knownRef(refs.rosterName) && identity.rosterName !== refs.rosterName) return `${where}.confirmedStop.identity.rosterName does not match the attempt runtime identity`
  if (knownRef(refs.sessionId) && identity.sessionId !== refs.sessionId) return `${where}.confirmedStop.identity.sessionId does not match the attempt runtime identity`
  if (record.actor !== 'tower' && (typeof record.actor !== 'string' || record.actor.length === 0 || record.actor.length > ACTOR_MAX || record.actor === 'scheduler')) return `${where}.confirmedStop.actor is invalid`
  if (typeof record.role !== 'string' || !isTowerRole(record.role)) return `${where}.confirmedStop.role must be an authorised Tower/human operator role`
  return null
}

/**
 * Bounded receipt returned by `agent.confirmStop`.
 * @param {Record<string, any>} attempt
 */
export function planAttemptConfirmedStopReceipt(attempt) {
  const record = isPlainObject(attempt?.confirmedStop) ? structuredClone(attempt.confirmedStop) : null
  if (!record) return null
  return {
    receiptId: `plan-confirmed-stop-${attempt.seq}`,
    kind: 'plan-attempt-confirmed-stop',
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    state: 'fenced',
    terminal: false,
    outcome: record.outcome,
    ...structuredClone(record),
  }
}
