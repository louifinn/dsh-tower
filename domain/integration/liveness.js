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
import { PARENT_STATUS_OK } from '../vocabulary.js'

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
