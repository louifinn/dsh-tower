// #407: pure read-only safety plan for recorded merged main worktrees
// (parent spec #403, slice A/B). This module reads no filesystem, Git, state
// file, lock, clock or environment: the cleanup view gathers fresh read-only
// facts and normalizes them, then calls `buildWorktreeCleanupPlan`. The same
// pure rules are intended for the future automatic executor (#408), which will
// still re-read state and Git facts under the appropriate locks before any
// mutation.
//
// Nothing here deletes, writes state/activity, creates timers, reserves
// ownership, or flips a mission's status. Decisions are a preview today.
// @ts-check
import path from 'node:path'
import { LANDING_ORIGINS, isFullSha } from '../forge/model.js'

/** Machine category for every decision in this A/B worktree slice. */
export const CLEANUP_PLAN_CATEGORY = 'worktree'
/** Decision action domain: remove a proven live worktree, reconcile a proven vanished record, or keep. */
export const CLEANUP_PLAN_ACTIONS = Object.freeze(['remove', 'reconcile', 'keep'])
/** Advisory vocabulary. Advisories never make an item executable. */
export const CLEANUP_PLAN_ADVISORIES = Object.freeze({ landedUnrecorded: 'landed-unrecorded' })
/** @type {readonly string[]} */
export const CLEANUP_PLAN_ADVISORY_VALUES = Object.freeze(Object.values(CLEANUP_PLAN_ADVISORIES))
/**
 * Stable machine reasons for #407 (A/B merged main worktrees only). `eligible`
 * accompanies the executable preview actions `remove` (live A) and `reconcile`
 * (missing B); `auto-cleanup-disabled` only replaces an otherwise eligible
 * action when effective `enabled` is false. Every other reason is a keep.
 */
export const CLEANUP_PLAN_REASONS = Object.freeze({
  eligible: 'eligible',
  dirty: 'dirty',
  headMoved: 'head-moved',
  mergeEvidenceMissing: 'merge-evidence-missing',
  statusNotMerged: 'status-not-merged',
  notRegistered: 'not-registered',
  pathOutsideRoot: 'path-outside-root',
  ownershipUnclear: 'ownership-unclear',
  autoCleanupDisabled: 'auto-cleanup-disabled',
  rootUnavailable: 'root-unavailable',
  directoryUnavailable: 'directory-unavailable',
  cleanlinessUnavailable: 'cleanliness-unavailable',
  gitUnavailable: 'git-unavailable',
  gitTimeout: 'git-timeout',
  cancelled: 'cancelled',
  worktreeListFailed: 'worktree-list-failed',
})
/** @type {readonly string[]} */
export const CLEANUP_PLAN_REASON_VALUES = Object.freeze(Object.values(CLEANUP_PLAN_REASONS))
const ELIGIBLE = CLEANUP_PLAN_REASONS.eligible
const KEEP = 'keep'
const REMOVE = 'remove'
const RECONCILE = 'reconcile'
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

/** Strictly inside `root` by normalized path relationship; root itself, siblings and prefixes are outside. */
function isStrictlyInside(/** @type {string} */ root, /** @type {string} */ candidate) {
  const rootKey = pathKey(root)
  const candidateKey = pathKey(candidate)
  const rel = path.relative(rootKey, candidateKey)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/** @param {unknown} value @returns {string | null} */
function fullShaOrNull(value) {
  return isFullSha(value) ? String(value) : null
}

/** @param {any} worktree @returns {string | null} */
function decisionPath(worktree) {
  const recorded = isObject(worktree) ? worktree.path : null
  if (typeof recorded !== 'string' || recorded.length === 0) return null
  return path.isAbsolute(recorded) ? path.resolve(recorded) : recorded
}

/**
 * State-derived ownership claims. Mirrors the existing read-only checkout
 * accounting: a live recorded worktree (not stamped removed), every non-empty
 * recorded sandbox path and every roster `reviewCheckout` claims its path.
 * Claims are lexical normalized path keys; live worktrees additionally compare
 * canonical real targets through observations. Each owner token is unique per
 * record position so duplicate mission ids cannot hide a collision.
 * @param {any} state
 */
function stateClaims(state) {
  const claims = []
  const missions = Array.isArray(state?.missions) ? state.missions : []
  for (let index = 0; index < missions.length; index += 1) {
    const mission = missions[index]
    if (!isObject(mission)) continue
    const worktree = mission.worktree
    if (worktree && !mission.worktreeRemovedAt && isObject(worktree) && typeof worktree.path === 'string' && worktree.path.length > 0) {
      claims.push({ owner: `worktree:${index}`, kind: 'worktree', key: pathKey(worktree.path) })
    }
    if (typeof mission.sandbox === 'string' && mission.sandbox.length > 0) {
      claims.push({ owner: `sandbox:${index}`, kind: 'sandbox', key: pathKey(mission.sandbox) })
    }
  }
  const roster = Array.isArray(state?.roster) ? state.roster : []
  for (let index = 0; index < roster.length; index += 1) {
    const entry = roster[index]
    if (!isObject(entry)) continue
    if (typeof entry.reviewCheckout === 'string' && entry.reviewCheckout.length > 0) {
      claims.push({ owner: `review:${index}`, kind: 'review-checkout', key: pathKey(entry.reviewCheckout) })
    }
  }
  return claims
}

/**
 * State-derived placement/ownership checks shared by the pure plan and the
 * executor's post-removal commit recheck. Returns a stable keep reason, or null
 * when the record itself is well-formed, owns its recorded path, is not
 * reserved and a canonical root is known. It never looks at filesystem/Git
 * facts; callers add those separately.
 * @param {any} mission
 * @param {number} index
 * @param {Array<{ owner: string, kind: string, key: string }>} claims
 * @param {Set<string>} reservedKeys
 * @param {string} root
 * @param {string | null} canonicalRoot
 * @returns {string | null}
 */
function worktreePlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot) {
  const worktree = mission?.worktree
  if (!isObject(worktree)) return CLEANUP_PLAN_REASONS.ownershipUnclear
  const recordedPath = worktree.path
  const branch = worktree.branch
  if (typeof recordedPath !== 'string' || recordedPath.length === 0 || !path.isAbsolute(recordedPath)) {
    return CLEANUP_PLAN_REASONS.ownershipUnclear
  }
  if (typeof branch !== 'string' || branch.trim().length === 0) return CLEANUP_PLAN_REASONS.ownershipUnclear
  const recordedReal = worktree.realPath
  const hasRecordedReal = recordedReal !== undefined && recordedReal !== null && recordedReal !== ''
  if (hasRecordedReal && (typeof recordedReal !== 'string' || !path.isAbsolute(recordedReal))) {
    return CLEANUP_PLAN_REASONS.ownershipUnclear
  }
  const recordedKey = pathKey(recordedPath)
  const ownOwner = `worktree:${index}`
  if (claims.some((claim) => claim.key === recordedKey && claim.owner !== ownOwner)) {
    return CLEANUP_PLAN_REASONS.ownershipUnclear
  }
  if (reservedKeys.has(recordedKey)) return CLEANUP_PLAN_REASONS.ownershipUnclear
  if (!canonicalRoot || root.length === 0) return CLEANUP_PLAN_REASONS.rootUnavailable
  return null
}

/**
 * #408: pure state-side record ownership recheck used inside the cleanup
 * runtime's state-write lock after a physical mutation already ran. The
 * runtime reopens fresh persisted state and asks only whether the original
 * live record still owns the same path/branch and no new reservation or other
 * state claim has taken the recorded or canonical target. It must never
 * overwrite a new reservation, a changed record or a duplicate owner. No
 * filesystem, Git, clock, lock or state write happens here.
 *
 * `targetKey` is the canonical target path key observed while the Git operation
 * right was held (optional; when given it is checked against reservations and
 * other state claims as well as the recorded path). Returns `{ ok: true,
 * mission }` on success or `{ ok: false, reason }` with a stable vocabulary
 * value.
 * @param {{ state?: any, missionId?: string, expectedPath?: string | null, expectedBranch?: string | null, targetKey?: string | null, root?: string, canonicalRoot?: string | null, reservedKeys?: string[] }} input
 * @returns {{ ok: true, index: number, mission: any } | { ok: false, reason: string }}
 */
export function cleanupWorktreeRecordOwnership(input = {}) {
  const state = isObject(input.state) ? input.state : {}
  const root = typeof input.root === 'string' ? input.root : ''
  const canonicalRoot = typeof input.canonicalRoot === 'string' && input.canonicalRoot.length > 0 ? input.canonicalRoot : null
  const reservedKeys = new Set((Array.isArray(input.reservedKeys) ? input.reservedKeys : []).map((key) => String(key)))
  const missionId = typeof input.missionId === 'string' ? input.missionId : ''
  const missions = Array.isArray(state.missions) ? state.missions : []
  const claims = stateClaims(state)
  const index = missions.findIndex(
    (mission) => isObject(mission) && mission.id === missionId && mission.worktree && !mission.worktreeRemovedAt,
  )
  if (index < 0) return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
  const mission = missions[index]
  const placement = worktreePlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot)
  if (placement) return { ok: false, reason: placement }
  const worktree = mission.worktree
  if (typeof input.expectedPath === 'string' && pathKey(input.expectedPath) !== pathKey(worktree.path)) {
    return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
  }
  if (typeof input.expectedBranch === 'string' && input.expectedBranch !== worktree.branch) {
    return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
  }
  const targetKey = typeof input.targetKey === 'string' && input.targetKey.length > 0 ? input.targetKey : null
  if (targetKey !== null) {
    if (reservedKeys.has(targetKey)) return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
    const ownOwner = `worktree:${index}`
    if (claims.some((claim) => claim.key === targetKey && claim.owner !== ownOwner)) {
      return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
    }
  }
  return { ok: true, index, mission }
}

/** @param {unknown} registration @returns {'git-unavailable'|'git-timeout'|'cancelled'|'worktree-list-failed'} */
function registrationUnavailableReason(registration) {
  const reason = isObject(registration) ? registration.reason : null
  if (
    reason === CLEANUP_PLAN_REASONS.gitUnavailable ||
    reason === CLEANUP_PLAN_REASONS.gitTimeout ||
    reason === CLEANUP_PLAN_REASONS.cancelled ||
    reason === CLEANUP_PLAN_REASONS.worktreeListFailed
  ) return reason
  return CLEANUP_PLAN_REASONS.worktreeListFailed
}

/** @param {unknown} reason */
function cleanlinessUnavailableReason(reason) {
  if (
    reason === CLEANUP_PLAN_REASONS.cancelled ||
    reason === CLEANUP_PLAN_REASONS.gitTimeout ||
    reason === CLEANUP_PLAN_REASONS.gitUnavailable
  ) return reason
  return CLEANUP_PLAN_REASONS.cleanlinessUnavailable
}

/**
 * Registration entry location key: canonical realpath when the view resolved
 * it, else the normalized recorded path (missing/stale registrations).
 * @param {any} entry
 * @returns {string | null}
 */
function entryLocationKey(entry) {
  if (!isObject(entry)) return null
  if (typeof entry.canonicalPath === 'string' && path.isAbsolute(entry.canonicalPath)) return pathKey(entry.canonicalPath)
  if (typeof entry.path === 'string' && entry.path.length > 0 && path.isAbsolute(entry.path)) return pathKey(entry.path)
  return null
}

/**
 * Trustworthy expected merge tip for a merged record, or null when evidence is
 * missing/malformed/inconsistent. This never guesses from current remote heads,
 * ordinary ancestry, squash/rebase topology or unrelated refs.
 *
 * - Any PR claim (`landing:"pr"`, a `mission.pr` record or a non-null
 *   `landingOrigin`) must be a complete, consistent forge merge observation:
 *   origin in pr-tower/pr-external, PR state merged, no stale marker, full
 *   40-hex `pr.headSha` and `pr.mergedCommit`, and `mission.mergedCommit`
 *   agreeing with `pr.mergedCommit`. The expected worktree tip is then exactly
 *   the recorded observation's `pr.headSha`. It never falls through to local
 *   merge proof.
 * - A local branch merge (`landing` absent or branch, no PR/origin) derives the
 *   branch tip only from the recorded `mergedCommit`'s two real commit parents:
 *   the first parent must lie on the recorded `worktree.baseCommit` baseline
 *   lineage (`baselineAncestor === true` or exact first parent equality) and
 *   the second parent is the expected branch tip. A single parent (squash,
 *   rebase, fast-forward/linear or root), unreadable parents, identical parents
 *   or an unproven baseline relationship authorizes nothing.
 * @param {any} mission
 * @param {any} observation
 * @returns {string | null}
 */
export function expectedCleanupMergeTip(mission, observation) {
  if (!isObject(mission)) return null
  const origin = mission.landingOrigin
  const pr = mission.pr
  const landing = mission.landing
  const prClaimed = landing === 'pr' || (pr !== undefined && pr !== null) || (origin !== undefined && origin !== null)
  if (prClaimed) {
    if (typeof origin !== 'string' || !LANDING_ORIGINS.includes(origin)) return null
    if (landing !== 'pr') return null
    if (!isObject(pr)) return null
    if (pr.state !== 'merged') return null
    if (pr.stale !== undefined && pr.stale !== null) return null
    const headSha = fullShaOrNull(pr.headSha)
    const prMergedCommit = fullShaOrNull(pr.mergedCommit)
    const mergedCommit = fullShaOrNull(mission.mergedCommit)
    if (!headSha || !prMergedCommit || !mergedCommit || mergedCommit !== prMergedCommit) return null
    return headSha
  }
  if (landing !== undefined && landing !== null && landing !== 'branch') return null
  const mergedCommit = fullShaOrNull(mission.mergedCommit)
  if (!mergedCommit) return null
  const worktree = mission.worktree
  if (!isObject(worktree)) return null
  const baseline = fullShaOrNull(worktree.baseCommit)
  if (!baseline) return null
  if (!isObject(observation)) return null
  const parents = observation.mergeParents
  if (!Array.isArray(parents) || parents.length !== 2) return null
  const firstParent = fullShaOrNull(parents[0])
  const branchParent = fullShaOrNull(parents[1])
  if (!firstParent || !branchParent || firstParent === branchParent) return null
  if (observation.baselineAncestor !== true) return null
  return branchParent
}

/**
 * Build the pure #407 read-only worktree cleanup plan.
 *
 * Input:
 * - `state`: committed Tower state snapshot (read only).
 * - `settings`: effective `worktrees.autoCleanup` object (`enabled` authoritative).
 * - `root`: resolved effective worktree root (lexical record domain).
 * - `canonicalRoot`: canonical realpath of the effective root, or null when it
 *   could not be proven; merged candidates are kept `root-unavailable` then.
 * - `reservedKeys`: normalized path keys reserved for in-flight provisions,
 *   computed by the existing `reservedCheckoutPaths` helper in the view.
 * - `observations`:
 *   - `cancelled: true` means evidence collection was aborted; every row keeps
 *     `cancelled` and no advisory is attached.
 *   - `registered: { available, reason, entries: [{ path, canonicalPath?,
 *     branch?, head? }] }` is the single fresh `git worktree list` observation.
 *   - `missions: { [missionId]: { location, clean?, head?, mergeParents?,
 *     baselineAncestor?, landed? } }` holds fresh read-only facts per recorded
 *     live worktree. `location` is `{ state:'directory', canonicalPath }`,
 *     `{ state:'missing', expectedCanonicalPath }` (proven ENOENT with the
 *     nearest existing ancestor canonicalized), `{ state:'symlink' }`,
 *     `{ state:'other' }` or `{ state:'unavailable' }`. `clean` is `{ state:
 *     'clean'|'dirty'|'unavailable', reason? }`; `head` is a full 40-hex sha or
 *     null; `mergeParents` are the recorded merge commit's parents or null;
 *     `baselineAncestor` says the recorded baseline is an ancestor of (or equal
 *     to) the first parent; `landed` is the read-only landing advisory fact.
 *
 * Returns `{ category:'worktree', readOnly:true, decisions, aggregates }`
 * where each decision is `{ category, missionId, path, action, reason,
 * advisories }`, ordered like state missions, one row per recorded live
 * worktree (`worktree` truthy and no `worktreeRemovedAt`). `aggregates` carries
 * `total`, `byCategory`, `byAction`, `byReason` (all stable reasons
 * zero-initialized) and `byAdvisory`; advisories never affect action/reason.
 * No input is mutated and nothing is deleted or written.
 * @param {any} input
 */
export function buildWorktreeCleanupPlan(input = {}) {
  const state = isObject(input?.state) ? input.state : {}
  const settings = isObject(input?.settings) ? input.settings : {}
  const root = typeof input?.root === 'string' ? input.root : ''
  const canonicalRoot = typeof input?.canonicalRoot === 'string' && input.canonicalRoot.length > 0 ? input.canonicalRoot : null
  const reservedKeys = new Set((Array.isArray(input?.reservedKeys) ? input.reservedKeys : []).map((key) => String(key)))
  const observations = isObject(input?.observations) ? input.observations : {}
  const byId = isObject(observations.missions) ? observations.missions : {}
  const registered = observations.registered
  const cancelled = observations.cancelled === true
  const missions = Array.isArray(state.missions) ? state.missions : []
  const claims = stateClaims(state)

  // Canonical target key for every recorded live worktree whose fresh location
  // fact is known; duplicate real ownership marks both records unclear.
  /** @type {Map<number, string>} */
  const liveTargetKeys = new Map()
  for (let index = 0; index < missions.length; index += 1) {
    const mission = missions[index]
    if (!isObject(mission) || !mission.worktree || mission.worktreeRemovedAt) continue
    const id = typeof mission.id === 'string' ? mission.id : ''
    const observation = isObject(byId[id]) ? byId[id] : null
    const location = isObject(observation?.location) ? observation.location : null
    if (!location) continue
    if (location.state === 'directory' && typeof location.canonicalPath === 'string' && path.isAbsolute(location.canonicalPath)) {
      liveTargetKeys.set(index, pathKey(location.canonicalPath))
    } else if (location.state === 'missing' && typeof location.expectedCanonicalPath === 'string' && path.isAbsolute(location.expectedCanonicalPath)) {
      liveTargetKeys.set(index, pathKey(location.expectedCanonicalPath))
    }
  }

  const decisions = []
  for (let index = 0; index < missions.length; index += 1) {
    const mission = missions[index]
    if (!isObject(mission)) continue
    const worktree = mission.worktree
    if (!worktree || mission.worktreeRemovedAt) continue
    const missionId = typeof mission.id === 'string' ? mission.id : ''
    const outputPath = decisionPath(worktree)
    const observation = isObject(byId[missionId]) ? byId[missionId] : null
    /** @param {string} action @param {string} reason @param {string[]} [advisories] */
    const decide = (action, reason, advisories = []) => ({
      category: CLEANUP_PLAN_CATEGORY,
      missionId,
      path: outputPath,
      action,
      reason,
      advisories,
    })
    if (cancelled) {
      decisions.push(decide(KEEP, CLEANUP_PLAN_REASONS.cancelled))
      continue
    }
    if (mission.status !== 'merged') {
      // Non-merged live records never enter merged authorization. A read-only
      // landing observation may only add the advisory to this kept item.
      const advisories = observation?.landed === true ? [CLEANUP_PLAN_ADVISORIES.landedUnrecorded] : []
      decisions.push(decide(KEEP, CLEANUP_PLAN_REASONS.statusNotMerged, advisories))
      continue
    }

    /** @type {(reason: string) => any} */
    const keep = (reason) => decide(KEEP, reason)
    /** @param {'remove'|'reconcile'} action @returns {any} */
    const eligible = (action) => {
      if (settings.enabled === false) return keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)
      return decide(action, ELIGIBLE)
    }

    // 1. Record identity and ownership placement (state-derived claims).
    const placement = worktreePlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot)
    if (placement) {
      decisions.push(keep(placement))
      continue
    }
    const recordedPath = worktree.path
    const branch = worktree.branch
    const recordedReal = worktree.realPath
    const hasRecordedReal = recordedReal !== undefined && recordedReal !== null && recordedReal !== ''
    if (!observation || !isObject(observation.location) || typeof observation.location.state !== 'string') {
      decisions.push(keep(CLEANUP_PLAN_REASONS.directoryUnavailable))
      continue
    }
    const location = observation.location
    if (location.state === 'unavailable') {
      decisions.push(keep(CLEANUP_PLAN_REASONS.directoryUnavailable))
      continue
    }
    if (location.state === 'symlink') {
      decisions.push(keep(CLEANUP_PLAN_REASONS.ownershipUnclear))
      continue
    }
    if (location.state === 'other') {
      decisions.push(keep(CLEANUP_PLAN_REASONS.notRegistered))
      continue
    }

    /** @param {string} targetKey */
    const conflictingLiveTarget = (targetKey) => {
      for (const [otherIndex, otherKey] of liveTargetKeys) {
        if (otherIndex !== index && otherKey === targetKey) return true
      }
      return false
    }

    if (location.state === 'missing') {
      // Category B: the directory is provably absent (lstat ENOENT) and the
      // record/root/ownership are valid. No per-record registration match,
      // cleanliness or HEAD probe applies, but a globally unavailable Git
      // catalog observation below still keeps this row non-executable.
      const expectedCanonical = typeof location.expectedCanonicalPath === 'string' && path.isAbsolute(location.expectedCanonicalPath)
        ? location.expectedCanonicalPath
        : null
      if (!expectedCanonical) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.directoryUnavailable))
        continue
      }
      if (!isStrictlyInside(canonicalRoot, expectedCanonical)) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.pathOutsideRoot))
        continue
      }
      const expectedKey = pathKey(expectedCanonical)
      if (reservedKeys.has(expectedKey) || conflictingLiveTarget(expectedKey)) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.ownershipUnclear))
        continue
      }
      if (hasRecordedReal && pathKey(String(recordedReal)) !== expectedKey) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.ownershipUnclear))
        continue
      }
      // B needs no per-record registration match, cleanliness or HEAD, but a
      // globally unavailable Git/catalog observation keeps the whole merged
      // slice non-executable with that explicit unavailable reason: a failed
      // Git read never reports a remove or reconcile as fact.
      if (!isObject(registered) || registered.available !== true) {
        decisions.push(keep(registrationUnavailableReason(registered)))
        continue
      }
      decisions.push(eligible(RECONCILE))
      continue
    }

    if (location.state === 'directory') {
      const canonicalTarget = typeof location.canonicalPath === 'string' && path.isAbsolute(location.canonicalPath)
        ? location.canonicalPath
        : null
      if (!canonicalTarget) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.directoryUnavailable))
        continue
      }
      if (!isStrictlyInside(canonicalRoot, canonicalTarget)) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.pathOutsideRoot))
        continue
      }
      const targetKey = pathKey(canonicalTarget)
      if (reservedKeys.has(targetKey) || conflictingLiveTarget(targetKey)) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.ownershipUnclear))
        continue
      }
      if (hasRecordedReal && pathKey(String(recordedReal)) !== targetKey) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.ownershipUnclear))
        continue
      }

      // 2. Category A registration: the existing directory must be the Git
      // worktree registered for this record (same real location, same branch).
      if (!isObject(registered) || registered.available !== true) {
        decisions.push(keep(registrationUnavailableReason(registered)))
        continue
      }
      const entries = Array.isArray(registered.entries) ? registered.entries : []
      const locationMatches = entries.filter((entry) => {
        const key = entryLocationKey(entry)
        return key !== null && key === targetKey
      })
      if (locationMatches.length === 0) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.notRegistered))
        continue
      }
      if (locationMatches.length > 1) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.ownershipUnclear))
        continue
      }
      if (locationMatches[0].branch !== branch) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.notRegistered))
        continue
      }

      // 3. Cleanliness: only a confirmed clean live worktree can be removed.
      const clean = observation.clean
      if (!isObject(clean) || clean.state === 'unavailable') {
        decisions.push(keep(cleanlinessUnavailableReason(isObject(clean) ? clean.reason : null)))
        continue
      }
      if (clean.state === 'dirty') {
        decisions.push(keep(CLEANUP_PLAN_REASONS.dirty))
        continue
      }
      if (clean.state !== 'clean') {
        decisions.push(keep(CLEANUP_PLAN_REASONS.cleanlinessUnavailable))
        continue
      }

      // 4. Expected merge tip from trustworthy durable evidence only.
      const expectedTip = expectedCleanupMergeTip(mission, observation)
      if (!expectedTip) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.mergeEvidenceMissing))
        continue
      }

      // 5. Actual worktree HEAD: unreadable/malformed keeps as missing evidence.
      const actualHead = fullShaOrNull(observation.head)
      if (!actualHead) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.mergeEvidenceMissing))
        continue
      }
      if (actualHead !== expectedTip) {
        decisions.push(keep(CLEANUP_PLAN_REASONS.headMoved))
        continue
      }
      decisions.push(eligible(REMOVE))
      continue
    }

    decisions.push(keep(CLEANUP_PLAN_REASONS.directoryUnavailable))
  }

  /** @type {Record<string, number>} */
  const byAction = {}
  for (const action of CLEANUP_PLAN_ACTIONS) byAction[action] = 0
  /** @type {Record<string, number>} */
  const byReason = {}
  for (const reason of CLEANUP_PLAN_REASON_VALUES) byReason[reason] = 0
  /** @type {Record<string, number>} */
  const byAdvisory = {}
  for (const advisory of CLEANUP_PLAN_ADVISORY_VALUES) byAdvisory[advisory] = 0
  const byCategory = { [CLEANUP_PLAN_CATEGORY]: 0 }
  for (const decision of decisions) {
    byAction[decision.action] += 1
    byReason[decision.reason] += 1
    byCategory[CLEANUP_PLAN_CATEGORY] += 1
    for (const advisory of decision.advisories) byAdvisory[advisory] += 1
  }
  const aggregates = {
    total: decisions.length,
    byCategory,
    byAction,
    byReason,
    byAdvisory,
  }
  return {
    category: CLEANUP_PLAN_CATEGORY,
    readOnly: true,
    decisions,
    aggregates,
  }
}
