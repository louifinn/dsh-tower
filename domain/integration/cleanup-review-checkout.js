// #410/#412: pure category-D rules for still-recorded disposable review
// checkouts of merged missions and, only with explicit `includeAbandoned:true`
// plus a proven-gone liveness gate and `includeReviewCheckouts:true`, of
// abandoned missions. Kept in its own pure module so the combined plan and the
// state-lock ownership recheck stay maintainable; it reads no filesystem, Git,
// state file, lock, clock or environment and deletes/writes nothing.
// @ts-check
import path from 'node:path'
import { ROSTER_INACTIVE_STATES, ROSTER_STATE } from '../vocabulary.js'
import { abandonedLivenessKeepReason, abandonedMissionRosterKeys, isAbandonedStatus } from './cleanup-abandoned.js'

const CASE_INSENSITIVE = process.platform === 'win32'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {string} value @returns {string} */
function pathKey(value) {
  const resolved = path.resolve(value)
  return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved
}

/**
 * #410/F342-1: expand one normalized claim or reservation path key across the
 * configured lexical worktree root and its canonical real root. A row recorded
 * as `<canonicalRoot>/x` and a claimant recorded as `<configuredRoot>/x` are the
 * same physical checkout; comparing only recorded lexical keys lets the alias
 * spelling evade the state-lock ownership recheck. Returns a Set containing
 * the input key plus its counterpart spelling when it lies strictly inside
 * either root (case-folded by pathKey on Windows). Pure: no filesystem access.
 * Unsupported third-party alias spellings require the runtime's optional
 * canonical claim-key seam (`extraClaimKeys`).
 * @param {string} value
 * @param {string} root @param {string | null} canonicalRoot
 * @returns {Set<string>}
 */
export function expandReviewCheckoutAliasKeys(value, root, canonicalRoot) {
  const key = pathKey(value)
  const keys = new Set([key])
  const configured = typeof root === 'string' && root.length > 0 ? pathKey(root) : null
  const canonical = typeof canonicalRoot === 'string' && canonicalRoot.length > 0 ? pathKey(canonicalRoot) : null
  if (!configured || !canonical || configured === canonical) return keys
  for (const [from, to] of [[configured, canonical], [canonical, configured]]) {
    const rel = path.relative(from, key)
    if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue
    keys.add(pathKey(path.join(to, rel)))
  }
  return keys
}

/** Whether `expectedKey` matches `candidateKey` directly or through either root spelling (#342; reused for A/B #412). */
export function claimKeyMatches(candidateKey, expectedKey, root, canonicalRoot) {
  if (candidateKey === expectedKey) return true
  return expandReviewCheckoutAliasKeys(candidateKey, root, canonicalRoot).has(expectedKey)
}

/** Whether any reserved key matches `expectedKey` directly or through either root spelling. */
export function reservedKeyMatches(reservedKeys, expectedKey, root, canonicalRoot) {
  for (const reserved of reservedKeys) {
    if (claimKeyMatches(reserved, expectedKey, root, canonicalRoot)) return true
  }
  return false
}

/** @param {unknown} value @returns {string | null} */
function decisionPath(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  return path.isAbsolute(value) ? path.resolve(value) : value
}

/** Strictly inside `root` by normalized path relationship. */
function isStrictlyInside(/** @type {string} */ root, /** @type {string} */ candidate) {
  const rel = path.relative(pathKey(root), pathKey(candidate))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** Registration entry location key: canonical realpath when resolved, else normalized recorded path. */
function entryLocationKey(/** @type {any} */ entry) {
  if (!isObject(entry)) return null
  if (typeof entry.canonicalPath === 'string' && path.isAbsolute(entry.canonicalPath)) return pathKey(entry.canonicalPath)
  if (typeof entry.path === 'string' && entry.path.length > 0 && path.isAbsolute(entry.path)) return pathKey(entry.path)
  return null
}

/** @param {unknown} registration @param {any} reasons */
function registrationUnavailableReason(registration, reasons) {
  const reason = isObject(registration) ? registration.reason : null
  if (
    reason === reasons.gitUnavailable ||
    reason === reasons.gitTimeout ||
    reason === reasons.cancelled ||
    reason === reasons.worktreeListFailed
  ) return reason
  return reasons.worktreeListFailed
}

/**
 * Whether one roster row still records a review checkout (a malformed
 * truthy/non-empty value still yields a kept ownership-unclear row).
 * @param {any} entry
 * @returns {boolean}
 */
export function isRecordedReviewCheckout(entry) {
  if (!isObject(entry)) return false
  return entry.reviewCheckout !== undefined && entry.reviewCheckout !== null && entry.reviewCheckout !== ''
}

/**
 * Resolve the fresh location observation for one recorded roster review
 * checkout. Facts are keyed by the unique roster name (index is accepted as a
 * fallback for a malformed/missing name in a pure direct call).
 * @param {any} reviewObservations @param {any} entry @param {number} index
 * @returns {any}
 */
export function reviewCheckoutObservation(reviewObservations, entry, index) {
  if (!isObject(reviewObservations)) return null
  const name = typeof entry?.name === 'string' && entry.name.length > 0 ? entry.name : null
  if (name !== null && isObject(reviewObservations[name])) return reviewObservations[name]
  if (isObject(reviewObservations[index])) return reviewObservations[index]
  return null
}

/**
 * State-derived ownership/placement check for one recorded review checkout:
 * absolute non-empty path, no other state claim or provision reservation on
 * it, canonical root known. Entry active/reserved state is handled explicitly
 * by the caller with dedicated stable reasons.
 * @param {any} entry @param {number} rosterIndex
 * @param {Array<{ owner: string, kind: string, key: string }>} claims
 * @param {Set<string>} reservedKeys @param {string} root @param {string | null} canonicalRoot @param {any} reasons
 * @returns {string | null}
 */
export function reviewCheckoutPlacementReason(entry, rosterIndex, claims, reservedKeys, root, canonicalRoot, reasons) {
  const recorded = entry?.reviewCheckout
  if (typeof recorded !== 'string' || recorded.length === 0 || !path.isAbsolute(recorded)) return reasons.ownershipUnclear
  const recordedKey = pathKey(recorded)
  const recordedAliases = expandReviewCheckoutAliasKeys(recordedKey, root, canonicalRoot)
  const ownOwner = `review:${rosterIndex}`
  if (claims.some((claim) => claim.owner !== ownOwner && (recordedAliases.has(claim.key) || claimKeyMatches(claim.key, recordedKey, root, canonicalRoot)))) {
    return reasons.ownershipUnclear
  }
  if (reservedKeyMatches(reservedKeys, recordedKey, root, canonicalRoot)) return reasons.activeReservation
  if (!canonicalRoot || root.length === 0) return reasons.rootUnavailable
  return null
}

/**
 * Pure state-side record ownership recheck used inside the cleanup runtime's
 * state-write lock after a category-D review checkout was removed or found
 * already absent. The fresh state must still contain the same merged mission
 * and the specific roster row (by unique name, owning mission id and expected
 * recorded path), that row must still be in a known inactive state (never
 * active or a reserved in-flight spawn), the record must still be unreserved
 * and own both its recorded path and canonical target, and no other state claim
 * may have taken either. Claim and reservation path keys are compared through
 * both the configured lexical root and canonical real root spellings (F342-1);
 * the runtime may also pass optional `extraClaimKeys` computed by
 * nearest-existing-ancestor canonical normalization for unsupported third alias
 * spellings. Reads no filesystem/Git and writes nothing.
 * #412: for an abandoned mission, `allowAbandoned:true` (the effective
 * `includeAbandoned` opt-in) is also required; optional `allowedRosterKeys`
 * lists the non-terminal roster rows proven gone under Git authority, and any
 * fresh row not in that set refuses the write as `live-owner`.
 * @param {{ state?: any, missionId?: string | null, rosterName?: string | null, expectedPath?: string | null, targetKey?: string | null, root?: string, canonicalRoot?: string | null, reservedKeys?: string[], extraClaimKeys?: Array<{ owner: string, key: string }>, allowAbandoned?: boolean, allowedRosterKeys?: string[] }} input
 * @param {any} reasons stable plan reason codes passed by the combined plan
 * @returns {{ ok: true, index: number, entry: any, mission: any } | { ok: false, reason: string }}
 */
export function reviewCheckoutRecordOwnership(input = {}, reasons) {
  const state = isObject(input.state) ? input.state : {}
  const root = typeof input.root === 'string' ? input.root : ''
  const canonicalRoot = typeof input.canonicalRoot === 'string' && input.canonicalRoot.length > 0 ? input.canonicalRoot : null
  const reservedKeys = new Set((Array.isArray(input.reservedKeys) ? input.reservedKeys : []).map((key) => String(key)))
  const missionId = typeof input.missionId === 'string' ? input.missionId : ''
  const rosterName = typeof input.rosterName === 'string' && input.rosterName.length > 0 ? input.rosterName : null
  const expectedPath = typeof input.expectedPath === 'string' && input.expectedPath.length > 0 ? input.expectedPath : null
  if (missionId.length === 0 || rosterName === null || expectedPath === null) return { ok: false, reason: reasons.ownershipUnclear }
  const missions = Array.isArray(state.missions) ? state.missions : []
  const mission = missions.find((entry) => isObject(entry) && entry.id === missionId)
  if (!mission) return { ok: false, reason: reasons.ownershipUnclear }
  const abandonedMission = isAbandonedStatus(mission.status)
  if (mission.status !== 'merged' && !abandonedMission) return { ok: false, reason: reasons.statusNotMerged }
  if (abandonedMission) {
    if (input.allowAbandoned !== true) return { ok: false, reason: reasons.statusNotMerged }
    if (Array.isArray(input.allowedRosterKeys)) {
      const allowed = new Set(input.allowedRosterKeys.map((key) => String(key)))
      if (abandonedMissionRosterKeys(state, missionId).some((key) => !allowed.has(key))) {
        return { ok: false, reason: reasons.liveOwner }
      }
    }
  }
  // Local state claim table mirrors the combined plan: live worktrees, every
  // non-empty recorded sandbox and every roster reviewCheckout claim a path.
  /** @type {Array<{ owner: string, kind: string, key: string }>} */
  const claims = []
  for (let missionIndex = 0; missionIndex < missions.length; missionIndex += 1) {
    const candidate = missions[missionIndex]
    if (!isObject(candidate)) continue
    if (candidate.worktree && !candidate.worktreeRemovedAt && isObject(candidate.worktree) && typeof candidate.worktree.path === 'string' && candidate.worktree.path.length > 0) {
      claims.push({ owner: `worktree:${missionIndex}`, kind: 'worktree', key: pathKey(candidate.worktree.path) })
    }
    if (typeof candidate.sandbox === 'string' && candidate.sandbox.length > 0) {
      claims.push({ owner: `sandbox:${missionIndex}`, kind: 'sandbox', key: pathKey(candidate.sandbox) })
    }
  }
  const roster = Array.isArray(state.roster) ? state.roster : []
  for (let rosterIndex = 0; rosterIndex < roster.length; rosterIndex += 1) {
    const row = roster[rosterIndex]
    if (isObject(row) && typeof row.reviewCheckout === 'string' && row.reviewCheckout.length > 0) {
      claims.push({ owner: `review:${rosterIndex}`, kind: 'review-checkout', key: pathKey(row.reviewCheckout) })
    }
  }
  // Optional runtime seam: normalized canonical keys for fresh state claims
  // whose recorded spelling is an unsupported third alias outside both roots.
  if (Array.isArray(input.extraClaimKeys)) {
    for (const extra of input.extraClaimKeys) {
      if (!isObject(extra) || typeof extra.owner !== 'string' || typeof extra.key !== 'string' || extra.key.length === 0) continue
      claims.push({ owner: extra.owner, kind: 'canonical-claim', key: pathKey(extra.key) })
    }
  }
  const index = roster.findIndex(
    (entry) =>
      isObject(entry) &&
      entry.name === rosterName &&
      entry.missionId === missionId &&
      isRecordedReviewCheckout(entry) &&
      typeof entry.reviewCheckout === 'string' &&
      claimKeyMatches(pathKey(entry.reviewCheckout), pathKey(expectedPath), root, canonicalRoot),
  )
  if (index < 0) return { ok: false, reason: reasons.ownershipUnclear }
  const entry = roster[index]
  if (entry.state === ROSTER_STATE.active) return { ok: false, reason: reasons.reviewCheckoutActive }
  if (entry.state === ROSTER_STATE.reserved) return { ok: false, reason: reasons.activeReservation }
  if (!ROSTER_INACTIVE_STATES.includes(entry.state)) return { ok: false, reason: reasons.ownershipUnclear }
  const placement = reviewCheckoutPlacementReason(entry, index, claims, reservedKeys, root, canonicalRoot, reasons)
  if (placement) return { ok: false, reason: placement }
  const targetKey = typeof input.targetKey === 'string' && input.targetKey.length > 0 ? input.targetKey : null
  if (targetKey !== null) {
    if (reservedKeyMatches(reservedKeys, targetKey, root, canonicalRoot)) return { ok: false, reason: reasons.activeReservation }
    const ownOwner = `review:${index}`
    if (claims.some((claim) => claim.owner !== ownOwner && claimKeyMatches(claim.key, targetKey, root, canonicalRoot))) {
      return { ok: false, reason: reasons.ownershipUnclear }
    }
  }
  return { ok: true, index, entry, mission }
}

/**
 * Decide every still-recorded roster review checkout (category D, #410/#412).
 * A unique owning mission with `status:"merged"` keeps the merged rules and
 * ignores `includeAbandoned`. An abandoned mission is evaluated with the same
 * safety checks (so disabled switches never mask danger) and becomes eligible
 * only when `includeAbandoned:true`, `enabled:true`, `includeReviewCheckouts`
 * is not false and the existing liveness gate proves every non-terminal roster
 * row gone; otherwise an otherwise-safe abandoned row keeps `status-not-merged`
 * (or the explicit disabled reason). Dirty/detached facts are never consulted.
 * Returns the D decision rows in roster order.
 * @param {{ missions: any[], roster: any[], claims: any[], reservedKeys: Set<string>, root: string, canonicalRoot: string | null, settings: any, registered: any, cancelled: boolean, reviewById: Record<string, any>, byId: Record<string, any>, sandboxById: Record<string, any>, liveTargetKeys: Map<number, string>, sandboxTargetKeys: Map<number, string>, reasons: any, category: string }} input
 */
export function decideReviewCheckoutDecisions(input) {
  const {
    missions, roster, claims, reservedKeys, root, canonicalRoot, settings, registered, cancelled,
    reviewById, byId, sandboxById, liveTargetKeys, sandboxTargetKeys, reasons, category,
  } = input
  // Canonical real (or expected canonical) target keys for recorded review
  // checkouts whose fresh location is known. Duplicate targets or collisions
  // with worktree/sandbox records mark every colliding D row unclear.
  /** @type {Map<number, string>} */
  const reviewTargetKeys = new Map()
  for (let index = 0; index < roster.length; index += 1) {
    const entry = roster[index]
    if (!isRecordedReviewCheckout(entry)) continue
    const observation = reviewCheckoutObservation(reviewById, entry, index)
    const location = isObject(observation?.location) ? observation.location : null
    if (!location) continue
    if (location.state === 'directory' && typeof location.canonicalPath === 'string' && path.isAbsolute(location.canonicalPath)) {
      reviewTargetKeys.set(index, pathKey(location.canonicalPath))
    } else if (location.state === 'missing' && typeof location.expectedCanonicalPath === 'string' && path.isAbsolute(location.expectedCanonicalPath)) {
      reviewTargetKeys.set(index, pathKey(location.expectedCanonicalPath))
    }
  }
  // Unique mission id lookup: duplicate ids are ambiguous and authorize nothing.
  /** @type {Map<string, { mission: any, duplicate: boolean }>} */
  const missionOwners = new Map()
  for (const mission of missions) {
    if (!isObject(mission) || typeof mission.id !== 'string' || mission.id.length === 0) continue
    const prior = missionOwners.get(mission.id)
    if (prior) prior.duplicate = true
    else missionOwners.set(mission.id, { mission, duplicate: false })
  }
  const decisions = []
  for (let rosterIndex = 0; rosterIndex < roster.length; rosterIndex += 1) {
    const entry = roster[rosterIndex]
    if (!isRecordedReviewCheckout(entry)) continue
    const missionId = typeof entry.missionId === 'string' ? entry.missionId : ''
    const outputPath = decisionPath(entry.reviewCheckout)
    /** @param {'remove'|'reconcile'|'keep'} action @param {string} reason */
    const decide = (action, reason) => ({ category, missionId, path: outputPath, action, reason, advisories: [] })
    /** @param {string} reason */
    const keep = (reason) => decide('keep', reason)
    if (cancelled) {
      decisions.push(keep(reasons.cancelled))
      continue
    }
    // A still-active reviewer or an in-flight reserved roster row is never
    // touched, regardless of mission or switches.
    if (entry.state === ROSTER_STATE.active) {
      decisions.push(keep(reasons.reviewCheckoutActive))
      continue
    }
    if (entry.state === ROSTER_STATE.reserved) {
      decisions.push(keep(reasons.activeReservation))
      continue
    }
    const owner = missionId.length > 0 ? missionOwners.get(missionId) : undefined
    if (!owner || owner.duplicate) {
      // No unique mission owns this roster row: never authorize by guessing.
      decisions.push(keep(reasons.ownershipUnclear))
      continue
    }
    // #412: abandoned missions enter D rules only with the explicit opt-in,
    // but safety reasons are evaluated before any switch so a disabled opt-in
    // never masks an active/reserved target, ownership hazard or live owner.
    const abandonedMission = isAbandonedStatus(owner.mission.status)
    if (owner.mission.status !== 'merged' && !abandonedMission) {
      decisions.push(keep(reasons.statusNotMerged))
      continue
    }
    if (!ROSTER_INACTIVE_STATES.includes(entry.state)) {
      // Unknown/missing roster state cannot prove the reviewer finished.
      decisions.push(keep(reasons.ownershipUnclear))
      continue
    }
    const placement = reviewCheckoutPlacementReason(entry, rosterIndex, claims, reservedKeys, root, canonicalRoot, reasons)
    if (placement) {
      decisions.push(keep(placement))
      continue
    }
    if (abandonedMission) {
      const livenessReason = abandonedLivenessKeepReason(roster, missionId, reviewCheckoutObservation(reviewById, entry, rosterIndex)?.liveness, reasons)
      if (livenessReason) {
        decisions.push(keep(livenessReason))
        continue
      }
    }
    const observation = reviewCheckoutObservation(reviewById, entry, rosterIndex)
    const location = isObject(observation?.location) ? observation.location : null
    if (!location || typeof location.state !== 'string' || location.state === 'unavailable') {
      decisions.push(keep(reasons.directoryUnavailable))
      continue
    }
    if (location.state === 'symlink' || location.state === 'other') {
      decisions.push(keep(reasons.ownershipUnclear))
      continue
    }
    if (location.state !== 'directory' && location.state !== 'missing') {
      decisions.push(keep(reasons.directoryUnavailable))
      continue
    }
    let targetKey = null
    if (location.state === 'directory') {
      const canonicalTarget = typeof location.canonicalPath === 'string' && path.isAbsolute(location.canonicalPath) ? location.canonicalPath : null
      if (!canonicalTarget) {
        decisions.push(keep(reasons.directoryUnavailable))
        continue
      }
      if (!isStrictlyInside(/** @type {string} */ (canonicalRoot), canonicalTarget)) {
        decisions.push(keep(reasons.pathOutsideRoot))
        continue
      }
      targetKey = pathKey(canonicalTarget)
    } else {
      const expectedCanonical = typeof location.expectedCanonicalPath === 'string' && path.isAbsolute(location.expectedCanonicalPath) ? location.expectedCanonicalPath : null
      if (!expectedCanonical) {
        decisions.push(keep(reasons.directoryUnavailable))
        continue
      }
      if (!isStrictlyInside(/** @type {string} */ (canonicalRoot), expectedCanonical)) {
        decisions.push(keep(reasons.pathOutsideRoot))
        continue
      }
      targetKey = pathKey(expectedCanonical)
    }
    if (reservedKeys.has(targetKey)) {
      decisions.push(keep(reasons.activeReservation))
      continue
    }
    const ownOwner = `review:${rosterIndex}`
    let targetConflict = claims.some((claim) => claim.key === targetKey && claim.owner !== ownOwner)
    for (const [, otherKey] of liveTargetKeys) if (otherKey === targetKey) targetConflict = true
    for (const [, otherKey] of sandboxTargetKeys) if (otherKey === targetKey) targetConflict = true
    for (const [otherIndex, otherKey] of reviewTargetKeys) if (otherIndex !== rosterIndex && otherKey === targetKey) targetConflict = true
    if (targetConflict) {
      decisions.push(keep(reasons.ownershipUnclear))
      continue
    }
    /** @param {'remove'|'reconcile'} action */
    const eligible = (action) => {
      if (settings.enabled === false) return keep(reasons.autoCleanupDisabled)
      if (abandonedMission && settings.includeAbandoned !== true) return keep(reasons.statusNotMerged)
      if (settings.includeReviewCheckouts === false) return keep(reasons.categoryDisabled)
      return decide(action, reasons.eligible)
    }
    if (!isObject(registered) || registered.available !== true) {
      // Live removal and proven-missing reconciliation both require a readable
      // Git catalog: a failed read never authorizes either action.
      decisions.push(keep(registrationUnavailableReason(registered, reasons)))
      continue
    }
    if (location.state === 'missing') {
      decisions.push(eligible('reconcile'))
      continue
    }
    const entries = Array.isArray(registered.entries) ? registered.entries : []
    const matches = entries.filter((registeredEntry) => {
      const entryKey = entryLocationKey(registeredEntry)
      return entryKey !== null && entryKey === targetKey
    })
    if (matches.length === 0) {
      decisions.push(keep(reasons.notRegistered))
      continue
    }
    if (matches.length > 1) {
      decisions.push(keep(reasons.ownershipUnclear))
      continue
    }
    // D is disposable: no branch, cleanliness, HEAD or merge-tip requirement.
    decisions.push(eligible('remove'))
  }
  return decisions
}
