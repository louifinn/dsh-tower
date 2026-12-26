// #412: pure helpers shared by the abandoned opt-in extension for A/B main
// worktrees and D roster review checkouts. Kept in a small pure module so the
// combined plan, the D rules module, the state-lock ownership rechecks and the
// read-only runtime facts share one roster-key/liveness-gate vocabulary without
// growing cleanup-plan.js past the aggregate-size budget. Reads no filesystem,
// Git, state file, lock, clock or environment and writes/deletes nothing.
// @ts-check
import { ROSTER_INACTIVE_STATES } from '../roster.js'

/** Mission status that requires the explicit `includeAbandoned` opt-in. */
export const ABANDONED_OPT_IN_STATUS = 'abandoned'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} status @returns {boolean} */
export function isAbandonedStatus(status) {
  return status === ABANDONED_OPT_IN_STATUS
}

/**
 * Non-terminal roster rows for one mission: every well-formed row whose state
 * is not a known inactive/terminal roster state. Terminal rows never obstruct
 * cleanup and an empty result means no liveness obstacle.
 * @param {unknown} roster
 * @param {string} missionId
 * @returns {any[]}
 */
export function nonTerminalRosterRowsFor(roster, missionId) {
  if (!Array.isArray(roster) || missionId.length === 0) return []
  /** @type {any[]} */
  const rows = []
  for (const entry of roster) {
    if (!isObject(entry) || entry.missionId !== missionId) continue
    if (ROSTER_INACTIVE_STATES.includes(entry.state)) continue
    rows.push(entry)
  }
  return rows
}

/**
 * Stable identity for one non-terminal roster row, used by state-lock fresh
 * ownership rechecks to spot a new owner row that was not part of the liveness
 * proof gathered under Git authority. Prefers the agent id, then roster name,
 * then the row position for malformed rows.
 * @param {unknown} entry
 * @param {number} [index]
 * @returns {string}
 */
export function abandonedRosterRowKey(entry, index = 0) {
  if (!isObject(entry)) return `row:${index}`
  if (entry.agentId !== undefined && entry.agentId !== null && String(entry.agentId).length > 0) {
    return `agent:${String(entry.agentId)}`
  }
  if (typeof entry.name === 'string' && entry.name.length > 0) return `name:${entry.name}`
  return `row:${index}`
}

/**
 * Keys of every non-terminal roster row for one mission. The runtime captures
 * these under Git authority after the liveness gate proved them gone; the
 * state-lock ownership recheck rejects a fresh state that added a row whose
 * key is not in the captured set (`live-owner`).
 * @param {any} state
 * @param {string} missionId
 * @returns {string[]}
 */
export function abandonedMissionRosterKeys(state, missionId) {
  const roster = Array.isArray(state?.roster) ? state.roster : []
  if (typeof missionId !== 'string' || missionId.length === 0) return []
  /** @type {string[]} */
  const keys = []
  for (let index = 0; index < roster.length; index += 1) {
    const entry = roster[index]
    if (!isObject(entry) || entry.missionId !== missionId) continue
    if (ROSTER_INACTIVE_STATES.includes(entry.state)) continue
    keys.push(abandonedRosterRowKey(entry, index))
  }
  return keys
}

/**
 * Liveness gate for abandoned A/B/D. With no non-terminal roster row there is
 * no obstacle (even when no catalog was needed). Otherwise only a normalized
 * `gone` proof opens the gate: normalized `live`, `quiet` or `unknown` keep as
 * `live-owner`; every missing/unavailable/unrecognized observation keeps as
 * `liveness-unavailable` and is never treated as gone.
 * @param {unknown} roster
 * @param {string} missionId
 * @param {unknown} liveness normalized liveness fact (`{ state: 'gone'|'live'|'quiet'|'unknown'|'unavailable' }`)
 * @param {any} reasons stable cleanup plan reasons
 * @returns {string | null} keep reason, or null when the gate passes
 */
export function abandonedLivenessKeepReason(roster, missionId, liveness, reasons) {
  if (nonTerminalRosterRowsFor(roster, missionId).length === 0) return null
  const state = isObject(liveness) && typeof liveness.state === 'string' ? liveness.state : null
  if (state === 'gone') return null
  if (state === 'live' || state === 'quiet' || state === 'unknown') return reasons.liveOwner
  return reasons.livenessUnavailable
}
