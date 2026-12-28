// Pure roster-liveness decisions shared by rebase/teardown guards. A live
// worker is a roster row for the mission that is neither inactive nor finished
// and whose observed activity is "running".
//
// #242: "not observed running" is not the same as "proven stopped". Teardown
// removes a checkout, so it may only conclude a stop from an authoritative
// catalog read; when the read is missing or not authoritative, a roster row in a
// live state (reserved/active) keeps the checkout. The legacy `activity` map
// alone (a direct app call with no catalog/none supplied) keeps its old meaning.
// @ts-check
import { ROSTER_INACTIVE } from '../roster.js'
import {
  ATTEMPT_STATE,
  LIVENESS_CATALOG,
  LIVENESS_VERDICT,
  PARENT_STATUS_OK,
  ROSTER_ACTIVITY,
  ROSTER_GONE_STATES,
  STOPPED_DEATH_CAUSES,
  TERMINAL_DEATH_CAUSES,
  UNEXPECTED_DEATH_CAUSES,
} from '../vocabulary.js'

/** @typedef {import('../../types/index.js').RosterEntry} RosterEntry */
/** @typedef {import('../../types/index.js').TowerState} TowerState */

/**
 * The observation `host/tool-observers.js` hands to teardown. `parentStatus` and
 * `parentAuthoritative` are the two evidence maps; `null` means "not observed",
 * an empty object is an observation that covered no parent (#F73: an empty
 * descendant list is `ok` yet not authoritative).
 * @typedef {object} CatalogObservation
 * @property {Record<string, string | undefined>} [activity]
 * @property {Record<string, string> | null} [parentStatus]
 * @property {Record<string, boolean> | null} [parentAuthoritative]
 */

/** A catalog read that produced no usable answer keeps the checkout. */
export const CATALOG_UNREADABLE = 'the subagent catalog could not be read'
/** A catalog read that covered the parent but saw no live row is still not proof. */
export const CATALOG_UNOBSERVED = 'the subagent catalog did not observe a live row'

const OBSERVATION_KEYS = ['activity', 'parentStatus', 'parentAuthoritative']

/**
 * @param {TowerState} state
 * @param {string} missionId
 * @param {Record<string, string | undefined>} activity
 * @returns {RosterEntry | undefined}
 */
export function liveAgentFor(state, missionId, activity) {
  return (state.roster ?? []).find(
    (entry) =>
      entry.missionId === missionId && !ROSTER_INACTIVE.has(entry.state) && activity[String(entry.agentId)] === 'running',
  )
}

/**
 * @param {TowerState} state
 * @param {string} missionId
 * @param {Record<string, string | undefined>} activity
 * @returns {boolean}
 */
export function hasLiveAgent(state, missionId, activity) {
  return liveAgentFor(state, missionId, activity) !== undefined
}

/**
 * A caller may still hand teardown the legacy bare `activity` map (direct app
 * calls, tests). Distinguish it from an observation object by its own keys.
 * @param {CatalogObservation | Record<string, string | undefined> | null | undefined} input
 * @returns {{ activity: Record<string, string | undefined>, parentStatus: Record<string, string> | null, parentAuthoritative: Record<string, boolean> | null, legacy: boolean }}
 */
export function normalizeObservation(input) {
  const record = input && typeof input === 'object' ? /** @type {Record<string, any>} */ (input) : {}
  const parentStatus = record.parentStatus && typeof record.parentStatus === 'object' ? record.parentStatus : null
  const parentAuthoritative =
    record.parentAuthoritative && typeof record.parentAuthoritative === 'object' ? record.parentAuthoritative : null
  const observed = OBSERVATION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(record, key))
  // No catalog map at all (the legacy bare `activity` map, or explicit nulls)
  // means "not observed": the pre-#242 activity-only meaning applies.
  if (!observed || (parentStatus === null && parentAuthoritative === null)) {
    return {
      activity: record.activity && typeof record.activity === 'object' ? record.activity : record,
      parentStatus: null,
      parentAuthoritative: null,
      legacy: true,
    }
  }
  return {
    activity: record.activity && typeof record.activity === 'object' ? record.activity : {},
    parentStatus,
    parentAuthoritative,
    legacy: false,
  }
}

/**
 * The observation shape the app/tool boundary hands to teardown: all three maps
 * are always present, so `tower_teardown`'s empty catalog maps read as an
 * observation ("the catalog was not readable") while a direct `teardown({activity})`
 * call that omits them keeps `parentStatus`/`parentAuthoritative` null (#242).
 * @param {{ activity?: Record<string, string | undefined>, parentStatus?: Record<string, string> | null, parentAuthoritative?: Record<string, boolean> | null }} [input]
 * @returns {CatalogObservation}
 */
export function observationFrom(input = {}) {
  return {
    activity: input.activity ?? {},
    parentStatus: input.parentStatus ?? null,
    parentAuthoritative: input.parentAuthoritative ?? null,
  }
}

/** @param {RosterEntry} entry */
function parentOf(entry) {
  const parent = /** @type {{ parentSessionId?: unknown }} */ (entry).parentSessionId
  return typeof parent === 'string' && parent.length > 0 ? parent : null
}

/**
 * Did the catalog observe this row's parent well enough to say "no live row"?
 * @param {RosterEntry} entry
 * @param {ReturnType<typeof normalizeObservation>} observation
 * @returns {boolean}
 */
function rowObserved(entry, observation) {
  if (observation.legacy) return false
  const parent = parentOf(entry)
  if (!parent) return false
  const status = observation.parentStatus
  const authority = observation.parentAuthoritative
  const hasStatus = status !== null && Object.prototype.hasOwnProperty.call(status, parent)
  const hasAuthority = authority !== null && Object.prototype.hasOwnProperty.call(authority, parent)
  if (!hasStatus && !hasAuthority) return false
  if (hasStatus && status[parent] !== PARENT_STATUS_OK) return false
  if (hasAuthority) return authority[parent] === true
  return true
}

/**
 * @param {RosterEntry} entry
 * @param {ReturnType<typeof normalizeObservation>} observation
 * @returns {string}
 */
function catalogKeepReason(entry, observation) {
  const state = String(entry.state)
  const parent = parentOf(entry)
  const status = parent && observation.parentStatus ? observation.parentStatus[parent] : undefined
  if (!parent) {
    return `the roster row is ${state} and it has no parent session, so ${CATALOG_UNREADABLE} for it; teardown keeps the checkout until the agent is proven stopped`
  }
  if (typeof status === 'string' && status !== PARENT_STATUS_OK) {
    return `the roster row is ${state} and ${CATALOG_UNREADABLE} (${status}); teardown keeps the checkout until the agent is proven stopped`
  }
  return `the roster row is ${state} and ${CATALOG_UNOBSERVED} for parent ${parent}; liveness is unproven, so teardown keeps the checkout`
}

/**
 * #242: the liveness evidence teardown may act on, with the operator-facing
 * reason. `null` means the observation authorizes removal as far as liveness
 * goes. A roster row observed `running` is always live (existing `live agent`
 * reason); with an observation supplied, an unobserved row in a live state is
 * kept too. Without an observation the legacy `activity`-only meaning applies.
 * @param {TowerState} state
 * @param {string} missionId
 * @param {CatalogObservation | Record<string, string | undefined>} [observation]
 * @returns {{ entry: RosterEntry, reason: string } | null}
 */
export function liveAgentEvidence(state, missionId, observation = {}) {
  const normalized = normalizeObservation(observation)
  const rows = (state.roster ?? []).filter(
    (entry) => entry.missionId === missionId && !ROSTER_INACTIVE.has(entry.state),
  )
  if (rows.length === 0) return null
  const running = rows.find((entry) => normalized.activity[String(entry.agentId)] === 'running')
  if (running) return { entry: running, reason: 'live agent' }
  if (normalized.legacy) return null
  const unobserved = rows.find((entry) => !rowObserved(entry, normalized))
  if (!unobserved) return null
  return { entry: unobserved, reason: catalogKeepReason(unobserved, normalized) }
}

/** The `spawn.staleMs` default (#160) reused as the quiet window; no new key. */
export const DEFAULT_QUIET_AFTER_MS = 30000

const LAST_HEARD_FIELDS = [
  'lastObservedAt',
  'spawnedAt',
  'reservedAt',
  'wokeAt',
  'outcomeAt',
  'turnInterruptedAt',
  'staleAt',
]

/**
 * @param {RosterEntry} row
 * @param {any[] | undefined} attempts
 * @returns {any | null}
 */
function openAttemptFor(row, attempts) {
  if (!Array.isArray(attempts) || !row) return null
  const name = row.name
  const missionId = row.missionId
  const candidates = attempts.filter(
    (attempt) =>
      attempt &&
      attempt.state === ATTEMPT_STATE.started &&
      attempt.missionId === missionId &&
      attempt.rosterName === name,
  )
  if (candidates.length === 0) return null
  const agentId = row.agentId == null ? null : String(row.agentId)
  const matched = agentId === null ? [] : candidates.filter((attempt) => attempt.agentId === agentId)
  const pool = matched.length > 0 ? matched : candidates
  return pool.reduce((latest, attempt) =>
    Number(attempt.startedAt ?? 0) >= Number(latest.startedAt ?? 0) ? attempt : latest,
  )
}

/**
 * @param {unknown} value
 * @param {number} now
 * @returns {number | null}
 */
function ageOf(value, now) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > now) return null
  return Math.round(now - value)
}

/** @param {RosterEntry} row @param {number} now */
function lastObservedAgo(row, now) {
  return ageOf(/** @type {any} */ (row)?.lastObservedAt, now)
}

/** @param {RosterEntry} row @param {number} now */
function lastHeardAgo(row, now) {
  let newest = null
  for (const field of LAST_HEARD_FIELDS) {
    const value = /** @type {any} */ (row)?.[field]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= now) {
      if (newest === null || value > newest) newest = value
    }
  }
  return newest === null ? null : Math.round(now - newest)
}

/**
 * The verdict for a row when the catalog could not settle the question. This is
 * deliberately fail-closed: a terminal row with no open attempt is still only
 * `unknown` after an unreadable read, because the row alone is a Tower-written
 * state, not evidence about the child (the M212 lesson). With no read attempted
 * at all (`mode: 'none'`) the row's own terminal state is enough for `gone`,
 * matching the pre-catalog contract.
 * @param {{ row: RosterEntry, state: string, terminal: boolean, attempt: any | null, now: number, quietWindow: number, mode: 'none' | 'unreadable', note?: string }} input
 * @returns {{ verdict: string, reason: string }}
 */
function weakVerdict({ row, state, terminal, attempt, now, quietWindow, mode, note = '' }) {
  if (mode === 'none' && state === 'interrupted') {
    return { verdict: LIVENESS_VERDICT.gone, reason: 'the roster row is interrupted and no catalog read observed a running agent' }
  }
  if (attempt) {
    return {
      verdict: LIVENESS_VERDICT.quiet,
      reason: `${note ? `${note}; ` : ''}attempt ${attempt.attemptId} is still open, so the agent may still answer`,
    }
  }
  if (terminal) {
    if (mode === 'none') {
      return { verdict: LIVENESS_VERDICT.gone, reason: `the roster row is ${state} with no open attempt` }
    }
    return {
      verdict: LIVENESS_VERDICT.unknown,
      reason: `${note ? `${note}; ` : ''}the roster row is ${state} but no authoritative read proved it gone`,
    }
  }
  const heard = lastHeardAgo(row, now)
  if (heard !== null && heard <= quietWindow) {
    return {
      verdict: LIVENESS_VERDICT.quiet,
      reason: `${note ? `${note}; ` : ''}the roster row last wrote ${heard}ms ago, inside the ${quietWindow}ms quiet window`,
    }
  }
  return {
    verdict: LIVENESS_VERDICT.unknown,
    reason: `${note ? `${note}; ` : ''}no authoritative read and no write inside the ${quietWindow}ms quiet window`,
  }
}

/**
 * #287: the single derivation every dispatch rule asks. `live` means the
 * subagent catalog saw the agent running. `quiet` means the row is still
 * plausibly alive (an open attempt, a recent write, or a read that could not be
 * made), so nothing may be asserted from it. `gone` means an authoritative read
 * or a terminal row with no open attempt proved the agent is no longer running.
 * `unknown` means no evidence settled it and no open attempt exists, so callers
 * may proceed but must not write an asserted state.
 *
 * Precedence (briefing #287, exact order): running catalog activity beats every
 * row state; then a missing/non-authoritative observation reads as unreadable
 * and is never `gone` (#241/F73); then an authoritative key present as
 * inactive/missing, then an authoritative key absent, then the row alone.
 * @param {{ row?: RosterEntry, observation?: CatalogObservation | Record<string, string | undefined> | null, attempts?: any[], now?: number, quietAfterMs?: number }} [input]
 * @returns {{ catalog: string, verdict: string, reason: string, lastObservedAgoMs: number | null, lastHeardAgoMs: number | null, attemptId: string | null }}
 */
export function deriveLiveness({ row, observation, attempts, now = Date.now(), quietAfterMs } = {}) {
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const quietWindow = Number(quietAfterMs) > 0 ? Number(quietAfterMs) : DEFAULT_QUIET_AFTER_MS
  const entry = /** @type {RosterEntry} */ (row ?? {})
  const attempt = openAttemptFor(entry, attempts)
  /** @type {{ lastObservedAgoMs: number | null, lastHeardAgoMs: number | null, attemptId: string | null }} */
  const evidence = { lastObservedAgoMs: lastObservedAgo(entry, at), lastHeardAgoMs: lastHeardAgo(entry, at), attemptId: attempt?.attemptId ?? null }
  if (!row) {
    return { catalog: LIVENESS_CATALOG.unknown, verdict: LIVENESS_VERDICT.unknown, reason: 'there is no roster row to judge', ...evidence }
  }
  const state = String(entry.state ?? 'unknown')
  const terminal = ROSTER_GONE_STATES.includes(/** @type {any} */ (state))
  const agentId = entry.agentId == null ? null : String(entry.agentId)
  const parent = parentOf(entry)
  const normalized = observation == null ? null : normalizeObservation(observation)
  const activity = normalized?.activity ?? {}

  // 1. Evidence of life beats any Tower-written row state (the M212 lesson).
  if (agentId !== null && activity[agentId] === ROSTER_ACTIVITY.running) {
    return {
      catalog: LIVENESS_CATALOG.present,
      verdict: LIVENESS_VERDICT.live,
      reason: 'the subagent catalog reports this agent running',
      ...evidence,
    }
  }

  // 5 (part): no observation at all — fall back to the row's own evidence.
  if (normalized === null) {
    return { catalog: LIVENESS_CATALOG.unknown, ...weakVerdict({ row: entry, state, terminal, attempt, now: at, quietWindow, mode: 'none' }), ...evidence }
  }

  // 2. A read that is missing, legacy or not authoritative is not evidence of
  // absence (#241/F73); it is at most `quiet` or `unknown`.
  const unreadableNote =
    normalized.legacy
      ? 'the observation carried no authoritative catalog read'
      : agentId === null
        ? 'the roster row has no agent id to look up in the catalog'
        : parent === null
          ? 'the roster row has no parent session to read the catalog for'
          : null
  if (unreadableNote === null) {
    const parentKey = /** @type {string} */ (parent)
    const status = normalized.parentStatus?.[parentKey]
    const authority = normalized.parentAuthoritative?.[parentKey]
    if (status !== PARENT_STATUS_OK || authority !== true) {
      const note =
        status !== PARENT_STATUS_OK
          ? `the subagent catalog could not be read for parent ${parentKey}${typeof status === 'string' ? ` (${status})` : ''}`
          : `the subagent catalog read for parent ${parentKey} was not authoritative`
      return {
        catalog: LIVENESS_CATALOG.unreadable,
        ...weakVerdict({ row: entry, state, terminal, attempt, now: at, quietWindow, mode: 'unreadable', note }),
        ...evidence,
      }
    }
  } else {
    return {
      catalog: LIVENESS_CATALOG.unreadable,
      ...weakVerdict({ row: entry, state, terminal, attempt, now: at, quietWindow, mode: 'unreadable', note: unreadableNote }),
      ...evidence,
    }
  }

  // 3/4. The authoritative read settled it either way.
  const agentKey = /** @type {string} */ (agentId)
  const value = activity[agentKey]
  if (value === ROSTER_ACTIVITY.inactive || value === ROSTER_ACTIVITY.missing) {
    return {
      catalog: LIVENESS_CATALOG.present,
      verdict: LIVENESS_VERDICT.gone,
      reason: `the subagent catalog reports this agent ${value}`,
      ...evidence,
    }
  }
  if (value !== undefined && value !== null) {
    return {
      catalog: LIVENESS_CATALOG.present,
      ...weakVerdict({
        row: entry,
        state,
        terminal,
        attempt,
        now: at,
        quietWindow,
        mode: 'unreadable',
        note: `the subagent catalog reports this agent "${String(value)}", which is neither a live nor a gone reading`,
      }),
      ...evidence,
    }
  }
  return {
    catalog: LIVENESS_CATALOG.absent,
    verdict: LIVENESS_VERDICT.gone,
    reason: `the subagent catalog is authoritative for parent ${parent} and did not list this agent`,
    ...evidence,
  }
}

/**
 * #242/#287: teardown may remove a checkout only when every roster row for the
 * mission is `gone`; `live`, `quiet` and `unknown` all keep it. `null` means the
 * observation authorizes removal as far as liveness goes.
 * @param {TowerState} state
 * @param {string} missionId
 * @param {CatalogObservation | Record<string, string | undefined>} [observation]
 * @param {{ now?: number, quietAfterMs?: number }} [options]
 * @returns {{ entry: RosterEntry, reason: string, liveness: ReturnType<typeof deriveLiveness> } | null}
 */
export function livenessKeepEvidence(state, missionId, observation = {}, options = {}) {
  const rows = (state.roster ?? []).filter(
    (entry) => entry.missionId === missionId && !ROSTER_INACTIVE.has(entry.state),
  )
  if (rows.length === 0) return null
  const judgments = rows.map((entry) => ({
    entry,
    liveness: deriveLiveness({
      row: entry,
      observation,
      attempts: state.attempts,
      now: options.now,
      quietAfterMs: options.quietAfterMs,
    }),
  }))
  const live = judgments.find((item) => item.liveness.verdict === LIVENESS_VERDICT.live)
  if (live) return { entry: live.entry, reason: 'live agent', liveness: live.liveness }
  const quiet = judgments.find((item) => item.liveness.verdict === LIVENESS_VERDICT.quiet)
  if (quiet) {
    return {
      entry: quiet.entry,
      reason: `the roster row is ${quiet.entry.state} and liveness is quiet: ${quiet.liveness.reason}; teardown keeps the checkout until the agent is proven stopped`,
      liveness: quiet.liveness,
    }
  }
  const unknown = judgments.find((item) => item.liveness.verdict === LIVENESS_VERDICT.unknown)
  if (unknown) {
    return {
      entry: unknown.entry,
      reason: `the roster row is ${unknown.entry.state} and liveness is unknown: ${unknown.liveness.reason}; teardown keeps the checkout until the agent is proven stopped`,
      liveness: unknown.liveness,
    }
  }
  return null
}

/** #265/#287: the window the doctor warning looks back over. */
export const DEAD_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * The roster and dead-attempt facts doctor reports. Kept beside the liveness
 * rules so host/doctor.js holds no second liveness policy (and stays inside the
 * module-size ceiling).
 * @param {TowerState} state
 * @param {number} [now]
 * @returns {{ live: RosterEntry[], checks: any[] }}
 */
export function rosterDoctorFacts(state, now = Date.now()) {
  const rows = state.roster ?? []
  const live = rows.filter((entry) => !ROSTER_INACTIVE.has(entry.state) && !ROSTER_GONE_STATES.includes(/** @type {any} */ (entry.state)))
  /** @type {any[]} */
  const checks = [
    {
      id: 'roster',
      status: 'pass',
      detail: live.length > 0 ? `${live.length} live roster entr${live.length === 1 ? 'y' : 'ies'}` : 'no live workers',
    },
  ]
  // #265/#287/R248: a terminal ending with no replacement and no mission
  // movement is the one case where an attempt is invisible to both the roster
  // (the row is already gone) and the mission status (still `active`). Doctor
  // separates the causes: an unexpected death (crash/timeout/quota/provider) is
  // a death, while an ordinary ending (report/cancelled/interrupted) is only a
  // stop — it never reported back with a completion, but it did not disappear.
  // Warn for 24 h in both cases so the operator can replace the worker or close
  // the mission.
  const ending = (attempt) => {
    const endedAt = attempt.endedAt
    if (attempt.state !== 'ended' || !TERMINAL_DEATH_CAUSES.includes(/** @type {any} */ (attempt.cause))) return false
    if (typeof endedAt !== 'number' || now - endedAt > DEAD_ATTEMPT_WINDOW_MS) return false
    const mission = (state.missions ?? []).find((entry) => entry.id === attempt.missionId)
    if (!mission || mission.status !== 'active') return false
    if (typeof mission.updatedAt === 'number' && mission.updatedAt > endedAt) return false
    return !rows.some((row) => row.missionId === attempt.missionId && Number(row.spawnedAt ?? 0) > endedAt)
  }
  const unreplaced = (state.attempts ?? []).filter(ending)
  const listed = (attempts, verb) => {
    const items = attempts.slice(0, 5).map(
      (attempt) =>
        `${attempt.rosterName} (${attempt.missionId}) ${verb}: ${attempt.cause} (attempt ${attempt.attemptId}) at ${new Date(/** @type {number} */ (attempt.endedAt)).toISOString()}`,
    )
    const more = attempts.length > items.length ? `; and ${attempts.length - items.length} more` : ''
    return `${items.join('; ')}${more}`
  }
  const deadAttempts = unreplaced.filter((attempt) => UNEXPECTED_DEATH_CAUSES.includes(/** @type {any} */ (attempt.cause)))
  if (deadAttempts.length === 0) {
    checks.push({ id: 'dead-attempts', status: 'pass', detail: 'no recent unexpected deaths without a replacement' })
  } else {
    checks.push({
      id: 'dead-attempts',
      status: 'warn',
      detail: `${deadAttempts.length} unexpected death(s) in the last 24 h with no replacement and no mission movement: ${listed(deadAttempts, 'died')}`,
      action: 'spawn a replacement with tower.agent.spawn({ missionId, role: "worker" }) inside tower_script, or close the mission with tower.mission.update({ missionId, status: "completed" }) or tower.mission.update({ missionId, status: "abandoned" }) inside tower_script; the attempt ledger keeps the cause and evidence',
    })
  }
  const stoppedAttempts = unreplaced.filter((attempt) => STOPPED_DEATH_CAUSES.includes(/** @type {any} */ (attempt.cause)))
  if (stoppedAttempts.length === 0) {
    checks.push({ id: 'stopped-attempts', status: 'pass', detail: 'no recent stopped attempts without a replacement' })
  } else {
    checks.push({
      id: 'stopped-attempts',
      status: 'warn',
      detail: `${stoppedAttempts.length} attempt(s) in the last 24 h ended without completing the mission and with no replacement: ${listed(stoppedAttempts, 'ended without completing the mission')}`,
      action: 'spawn a replacement with tower.agent.spawn({ missionId, role: "worker" }) inside tower_script, or close the mission with tower.mission.update({ missionId, status: "completed" }) or tower.mission.update({ missionId, status: "abandoned" }) inside tower_script; the attempt ledger keeps the cause and evidence',
    })
  }
  return { live, checks }
}
