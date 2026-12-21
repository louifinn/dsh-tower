// Pure init decisions: explicit/fallback base selection, ownership and reanchor
// policy, snapshot decisions, and the initial/existing result projections. All
// fs/git work and state persistence stay in app/init.js.
// @ts-check
import { SCHEMA_VERSION } from '../mission.js'
import { shapeFor } from '../shapes/index.js'

/** @typedef {import('../../types/index.js').Mission} Mission */
/** @typedef {import('../../types/index.js').TowerState} TowerState */

export const SNAPSHOT_REF_PREFIX = 'refs/tower/snapshot/'

/**
 * @param {string} commit
 * @returns {string}
 */
export function snapshotRefFor(commit) {
  return `${SNAPSHOT_REF_PREFIX}${commit}`
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function explicitBase(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * An explicit base must be a local branch name, never a raw ref or remote ref.
 * @param {string} base
 * @returns {string | null} the failure message, or null when valid
 */
export function invalidBaseMessage(base) {
  return /^refs\//.test(base) || base.startsWith('origin/') ? `base must be a local branch name, not ${base}` : null
}

/**
 * Without an explicit base, use the checked-out branch and fall back to `main`
 * only for an unborn repository.
 * @param {object} input
 * @param {string | null} [input.branch]
 * @param {boolean} input.committed
 * @returns {{ base: string } | { error: string }}
 */
export function fallbackBase({ branch, committed }) {
  let base = branch
  if (!base && !committed) base = 'main'
  if (!base) return { error: 'repository is in detached HEAD; pass an explicit local base branch' }
  return { base }
}

/**
 * @param {string | null} owner
 * @param {string | null} caller
 * @returns {boolean}
 */
export function ownedByOther(owner, caller) {
  return Boolean(owner && caller && owner !== caller)
}

/**
 * @param {string | null} owner
 * @param {string | null} caller
 * @returns {string | null} the caller that claims an unowned state
 */
export function claimCaller(owner, caller) {
  return !owner && caller ? caller : null
}

/**
 * @param {Mission[]} missions
 * @param {Set<string>} [landed] ids whose work is already in the target base (#248)
 * @returns {string | null} refusal message, or null when reanchor may proceed
 */
export function reanchorBlockedMessage(missions, landed = new Set()) {
  // #248: `completed` is not terminal, but a completed mission whose branch is
  // already in the new base does not block a reanchor — the work shipped, only
  // the record is behind. Without this the three states deadlock: the mission
  // cannot be merged (its review is p2 and the tip moved), cannot be deferred,
  // and blocks the reanchor that would let the next mission plan.
  const active = missions.filter(
    (mission) =>
      !shapeFor(mission.kind).isTerminal(mission.status) && !landed.has(String(mission.id ?? '')),
  )
  if (active.length === 0) return null
  const ids = active.map((mission) => mission.id).filter((id) => typeof id === 'string' && id.length > 0)
  return `cannot reanchor base while ${active.length} mission(s) are not merged or abandoned${ids.length > 0 ? `: ${ids.join(', ')}` : ''}`
}

/**
 * A reanchor is needed when the base name changes, and also when the durable
 * anchor for the (possibly unchanged) name has to be recorded, refreshed or
 * cleared (#249). The second group is what lets `tower_init({ reanchor: true })`
 * backfill a legacy state that predates `baseCommit`/`baseTag`: reads never
 * write the anchor, so init is the only writer.
 * @param {object} input
 * @param {boolean} input.reanchor
 * @param {string | null} input.reanchorBase
 * @param {string} input.currentBase
 * @param {string | null} [input.reanchorCommit] anchor of the requested base
 * @param {string | null} [input.reanchorTag] annotated tag of the requested base
 * @param {string | null} [input.currentCommit] anchor already recorded
 * @param {string | null} [input.currentTag] tag already recorded
 * @returns {boolean}
 */
export function shouldReanchor({
  reanchor,
  reanchorBase,
  currentBase,
  reanchorCommit = null,
  reanchorTag = null,
  currentCommit = null,
  currentTag = null,
}) {
  if (reanchor !== true) return false
  if (reanchorBase !== currentBase) return true
  // Same name, missing/updated anchor: record (or refresh) the commit. A base
  // that moved since the last init must refresh the anchor even though the name
  // did not change, otherwise a future branch deletion would resurrect the old
  // tip.
  if (reanchorCommit !== null && reanchorCommit !== currentCommit) return true
  // An anchor the operator cleared or a tag that is gone must be cleared too,
  // not left as stale evidence.
  if (reanchorCommit === null && currentCommit !== null) return true
  if (reanchorTag !== currentTag) return true
  return false
}

/**
 * @param {object} input
 * @param {boolean} input.snapshotDirty
 * @param {boolean} input.dirty
 * @returns {boolean}
 */
export function shouldSnapshot({ snapshotDirty, dirty }) {
  return snapshotDirty === true && dirty
}

/**
 * Activity suffix for an init authorized by a human (#275). Structured facts
 * only; the full authorization metadata also rides the tower/init event result.
 * @param {import('../authorization.js').InitAuthorizationRecord} authorization
 * @returns {string}
 */
export function initAuthorizationActivityText(authorization) {
  return `authorized git init via ${authorization.channel} by ${authorization.actorId} at ${authorization.cwd} (answer ${authorization.answer}, head ${authorization.headCommit.slice(0, 12)})`
}

/**
 * @param {object} input
 * @param {TowerState} input.state
 * @param {string} input.statePath
 * @param {boolean} input.dirty
 * @param {import('../authorization.js').InitAuthorizationRecord | null} [input.authorization]
 * @returns {object}
 */
export function existingInitResult({ state, statePath, dirty, authorization = null }) {
  const recorded = authorization ?? state.authorization ?? null
  return {
    created: false,
    repoRoot: state.repoRoot,
    commonDir: state.commonDir,
    statePath,
    base: state.base,
    revision: state.revision,
    missions: state.missions.length,
    reanchored: false,
    dirty,
    snapshotCommit: state.snapshotCommit ?? null,
    caseInsensitive: state.caseInsensitive ?? null,
    ...(recorded ? { authorization: recorded } : {}),
  }
}

/**
 * @param {object} input
 * @param {string} input.repoRoot
 * @param {string} input.commonDir
 * @param {string} input.base
 * @param {boolean} input.dirty
 * @param {string | null} [input.towerAgentId]
 * @param {string | null} [input.snapshotCommit]
 * @param {string | null} [input.snapshotRef]
 * @param {boolean | null} [input.caseInsensitive]
 * @param {string | null} [input.baseCommit]
 * @param {string | null} [input.baseTag]
 * @param {import('../authorization.js').InitAuthorizationRecord | null} [input.authorization] human-authorization record (#275)
 * @param {number} input.now
 * @returns {TowerState}
 */
export function initialState({
  repoRoot,
  commonDir,
  base,
  dirty,
  towerAgentId = null,
  snapshotCommit = null,
  snapshotRef = null,
  caseInsensitive = null,
  baseCommit = null,
  baseTag = null,
  authorization = null,
  now,
}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    repoRoot,
    commonDir,
    base,
    revision: 0,
    createdAt: now,
    updatedAt: now,
    dirtyBase: dirty,
    caseInsensitive,
    ...(authorization ? { authorization } : {}),
    ...(towerAgentId ? { towerAgentId: String(towerAgentId) } : {}),
    ...(snapshotCommit ? { snapshotCommit, snapshotRef } : {}),
    ...(baseCommit ? { baseCommit } : {}),
    ...(baseTag ? { baseTag } : {}),
    missions: [],
  }
}

/**
 * @param {object} input
 * @param {string} input.repoRoot
 * @param {string} input.commonDir
 * @param {string} input.statePath
 * @param {string} input.base
 * @param {boolean} input.dirty
 * @param {string | null} [input.snapshotCommit]
 * @param {string | null} [input.snapshotRef]
 * @param {boolean | null} [input.caseInsensitive]
 * @param {string | null} [input.baseCommit]
 * @param {string | null} [input.baseTag]
 * @param {import('../authorization.js').InitAuthorizationRecord | null} [input.authorization]
 * @returns {object}
 */
export function createdInitResult({
  repoRoot,
  commonDir,
  statePath,
  base,
  dirty,
  snapshotCommit,
  snapshotRef,
  caseInsensitive = null,
  baseCommit = null,
  baseTag = null,
  authorization = null,
}) {
  return {
    created: true,
    repoRoot,
    commonDir,
    statePath,
    base,
    revision: 0,
    missions: 0,
    reanchored: false,
    dirty,
    snapshotCommit,
    snapshotRef,
    caseInsensitive,
    baseCommit,
    baseTag,
    ...(authorization ? { authorization } : {}),
  }
}

/**
 * @param {object} input
 * @param {TowerState} input.state
 * @param {string} input.statePath
 * @param {boolean} input.dirty
 * @param {boolean} input.reanchored
 * @param {import('../authorization.js').InitAuthorizationRecord | null} [input.authorization]
 * @returns {object}
 */
export function existingInitWriteResult({ state, statePath, dirty, reanchored, authorization = null }) {
  const recorded = authorization ?? state.authorization ?? null
  return {
    created: false,
    repoRoot: state.repoRoot,
    commonDir: state.commonDir,
    statePath,
    base: state.base,
    revision: state.revision,
    missions: state.missions.length,
    reanchored,
    dirty,
    snapshotCommit: state.snapshotCommit ?? null,
    caseInsensitive: state.caseInsensitive ?? null,
    baseCommit: typeof state.baseCommit === 'string' ? state.baseCommit : null,
    baseTag: typeof state.baseTag === 'string' ? state.baseTag : null,
    ...(recorded ? { authorization: recorded } : {}),
  }
}

/**
 * @param {object} input
 * @param {string} input.base
 * @param {string | null} [input.snapshotCommit]
 * @param {boolean} input.dirty
 * @param {boolean | null} [input.caseInsensitive]
 * @param {import('../authorization.js').InitAuthorizationRecord | null} [input.authorization]
 * @returns {string}
 */
export function initActivityText({ base, snapshotCommit = null, dirty, caseInsensitive = null, authorization = null }) {
  const mode = caseInsensitive === null ? '' : ` (${caseInsensitive ? 'case-insensitive' : 'case-sensitive'} filesystem)`
  const authorized = authorization ? `; ${initAuthorizationActivityText(authorization)}` : ''
  return `base ${base}${snapshotCommit ? ` snapshot ${snapshotCommit.slice(0, 12)}` : ''}${dirty ? ' (dirty base)' : ''}${mode}${authorized}`
}

/**
 * Activity line for a probe recorded on an existing state.
 * @param {boolean} caseInsensitive
 * @returns {string}
 */
export function caseProbeActivityText(caseInsensitive) {
  return `case sensitivity detected: ${caseInsensitive ? 'case-insensitive' : 'case-sensitive'}`
}

/**
 * @param {string} caller
 * @returns {string}
 */
export function ownerClaimActivityText(caller) {
  return `tower owner claimed by ${caller}`
}

/**
 * Activity line for an explicit, audited ownership transfer.
 * @param {{ from: string | null, to: string, reason: string, authorization?: string | null }} input
 * @returns {string}
 */
export function takeoverActivityText({ from, to, reason, authorization }) {
  const audit = typeof authorization === 'string' && authorization.trim() ? ` [authorization: ${authorization.trim()}]` : ''
  return from
    ? `tower owner transferred from ${from} to ${to}: ${reason}${audit}`
    : `tower owner claimed by ${to} (takeover): ${reason}${audit}`
}

/**
 * Activity line for a successful reanchor. The anchor suffix says which commit
 * the base was pinned to (#249) so an operator can see that a legacy state was
 * backfilled, not only that the name changed.
 * @param {string} base
 * @param {string | null} [anchor]
 * @returns {string}
 */
export function reanchorActivityText(base, anchor = null) {
  const sha = typeof anchor === 'string' ? anchor.slice(0, 12) : ''
  return sha ? `base reanchored to ${base} (anchor ${sha})` : `base reanchored to ${base}`
}
