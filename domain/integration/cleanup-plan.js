// #407/#409/#410/#411/#412: pure read-only safety plan for recorded A/B main
// worktrees (merged, or opted-in abandoned under the liveness gate), C survey
// sandboxes, D review checkouts and F leftover shells; reads/writes/deletes nothing.
// @ts-check
import path from 'node:path'
import { LANDING_ORIGINS, isFullSha } from '../forge/model.js'
import { shapeFor } from '../shapes/index.js'
import { claimKeyMatches, decideReviewCheckoutDecisions, expandReviewCheckoutAliasKeys, reservedKeyMatches, reviewCheckoutRecordOwnership } from './cleanup-review-checkout.js'
import { decideLeftoverDecisions } from './cleanup-leftovers.js'
import { abandonedLivenessKeepReason, abandonedMissionRosterKeys, isAbandonedStatus } from './cleanup-abandoned.js'
/** Machine category for an A/B merged worktree decision. */
export const CLEANUP_PLAN_CATEGORY = 'worktree'
/** Machine category for a C finished-survey sandbox decision (#409). */
export const CLEANUP_PLAN_SANDBOX_CATEGORY = 'sandbox'
/** Machine category for a D merged-mission review-checkout decision (#410). */
export const CLEANUP_PLAN_REVIEW_CHECKOUT_CATEGORY = 'review-checkout'
/** Machine category for an F direct-root leftover shell decision (#411). */
export const CLEANUP_PLAN_LEFTOVER_CATEGORY = 'leftover'
/** Every decision category produced by the combined read-only plan. */
export const CLEANUP_PLAN_CATEGORIES = Object.freeze([CLEANUP_PLAN_CATEGORY, CLEANUP_PLAN_SANDBOX_CATEGORY, CLEANUP_PLAN_REVIEW_CHECKOUT_CATEGORY, CLEANUP_PLAN_LEFTOVER_CATEGORY])
/** Top-level scope marker for the combined read-only plan (#407/#409/#410). */
export const CLEANUP_PLAN_SCOPE = 'cleanup'
/** Decision action domain: remove a proven live worktree/sandbox/review checkout, reconcile a proven vanished record, or keep. */
export const CLEANUP_PLAN_ACTIONS = Object.freeze(['remove', 'reconcile', 'keep'])
/** Advisory vocabulary. Advisories never make an item executable. */
export const CLEANUP_PLAN_ADVISORIES = Object.freeze({ landedUnrecorded: 'landed-unrecorded' })
/** @type {readonly string[]} */
export const CLEANUP_PLAN_ADVISORY_VALUES = Object.freeze(Object.values(CLEANUP_PLAN_ADVISORIES))
/** Stable machine reasons for #407/#409/#410; `auto-cleanup-disabled`/`category-disabled` replace only otherwise-eligible actions, never safety failures. */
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
  categoryDisabled: 'category-disabled',
  surveyNotFinished: 'survey-not-finished',
  liveOwner: 'live-owner',
  livenessUnavailable: 'liveness-unavailable',
  reviewCheckoutActive: 'review-checkout-active', activeReservation: 'active-reservation',
  rootUnavailable: 'root-unavailable',
  directoryUnavailable: 'directory-unavailable',
  cleanlinessUnavailable: 'cleanliness-unavailable',
  gitUnavailable: 'git-unavailable',
  gitTimeout: 'git-timeout',
  cancelled: 'cancelled',
  worktreeListFailed: 'worktree-list-failed',
  stateReferenced: 'state-referenced',
  registeredWorktree: 'registered-worktree',
  leftoverFile: 'leftover-file',
  leftoverDirectory: 'leftover-directory',
  leftoverUnregisteredLink: 'leftover-unregistered-link',
  leftoverLinkUnresolvable: 'leftover-link-unresolvable',
  leftoverLinkNotDirectory: 'leftover-link-not-directory',
  leftoverLinkMismatch: 'leftover-link-mismatch',
  leftoverLinkUnverifiable: 'leftover-link-unverifiable',
  leftoverUnknownEntry: 'leftover-unknown-entry',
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
  const recordedAliases = expandReviewCheckoutAliasKeys(recordedKey, root, canonicalRoot)
  if (claims.some((claim) => claim.owner !== ownOwner && (recordedAliases.has(claim.key) || claimKeyMatches(claim.key, recordedKey, root, canonicalRoot)))) {
    return CLEANUP_PLAN_REASONS.ownershipUnclear
  }
  if (reservedKeyMatches(reservedKeys, recordedKey, root, canonicalRoot)) return CLEANUP_PLAN_REASONS.ownershipUnclear
  if (!canonicalRoot || root.length === 0) return CLEANUP_PLAN_REASONS.rootUnavailable
  return null
}
/**
 * #409: state-derived ownership/placement check for one recorded survey sandbox
 * (absolute non-empty path, no other claim or reservation, canonical root).
 * @param {any} mission @param {number} index
 * @param {Array<{ owner: string, kind: string, key: string }>} claims
 * @param {Set<string>} reservedKeys @param {string} root @param {string | null} canonicalRoot
 * @returns {string | null}
 */
function sandboxPlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot) {
  const sandbox = mission?.sandbox
  if (typeof sandbox !== 'string' || sandbox.length === 0 || !path.isAbsolute(sandbox)) return CLEANUP_PLAN_REASONS.ownershipUnclear
  const recordedKey = pathKey(sandbox)
  const ownOwner = `sandbox:${index}`
  if (claims.some((claim) => claim.key === recordedKey && claim.owner !== ownOwner)) {
    return CLEANUP_PLAN_REASONS.ownershipUnclear
  }
  if (reservedKeys.has(recordedKey)) return CLEANUP_PLAN_REASONS.ownershipUnclear
  if (!canonicalRoot || root.length === 0) return CLEANUP_PLAN_REASONS.rootUnavailable
  return null
}
/** @param {any} mission @returns {boolean} */
function isSurveyShape(mission) {
  if (!isObject(mission)) return false
  try {
    return shapeFor(mission.kind).fields.sandbox === true
  } catch {
    return false
  }
}
/** Still-recorded survey sandbox candidate (malformed non-string still yields a kept row). @param {any} mission @returns {boolean} */
function isRecordedSandbox(mission) {
  if (!isSurveyShape(mission) || mission.sandboxRemovedAt) return false
  return mission.sandbox !== undefined && mission.sandbox !== null && mission.sandbox !== ''
}
/**
 * #409: pure state-side ownership recheck inside the runtime's state-write lock
 * after a survey sandbox was removed or found absent. The fresh mission must
 * still be a terminal survey recording the same owned, unreserved sandbox path
 * with no removal stamp. Reads no filesystem/Git and writes nothing.
 * @param {{ state?: any, missionId?: string, expectedPath?: string | null, targetKey?: string | null, root?: string, canonicalRoot?: string | null, reservedKeys?: string[] }} input
 * @returns {{ ok: true, index: number, mission: any } | { ok: false, reason: string }}
 */
export function cleanupSandboxRecordOwnership(input = {}) {
  const state = isObject(input.state) ? input.state : {}
  const root = typeof input.root === 'string' ? input.root : ''
  const canonicalRoot = typeof input.canonicalRoot === 'string' && input.canonicalRoot.length > 0 ? input.canonicalRoot : null
  const reservedKeys = new Set((Array.isArray(input.reservedKeys) ? input.reservedKeys : []).map((key) => String(key)))
  const missionId = typeof input.missionId === 'string' ? input.missionId : ''
  const missions = Array.isArray(state.missions) ? state.missions : []
  const claims = stateClaims(state)
  const index = missions.findIndex(
    (mission) => isObject(mission) && mission.id === missionId && isSurveyShape(mission) && isRecordedSandbox(mission),
  )
  if (index < 0) return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
  const mission = missions[index]
  if (mission.status !== 'completed' && mission.status !== 'abandoned') {
    return { ok: false, reason: CLEANUP_PLAN_REASONS.surveyNotFinished }
  }
  const placement = sandboxPlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot)
  if (placement) return { ok: false, reason: placement }
  if (typeof input.expectedPath === 'string' && pathKey(input.expectedPath) !== pathKey(mission.sandbox)) {
    return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
  }
  const targetKey = typeof input.targetKey === 'string' && input.targetKey.length > 0 ? input.targetKey : null
  if (targetKey !== null) {
    if (reservedKeys.has(targetKey)) return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
    const ownOwner = `sandbox:${index}`
    if (claims.some((claim) => claim.key === targetKey && claim.owner !== ownOwner)) {
      return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
    }
  }
  return { ok: true, index, mission }
}
/** #410: state-lock ownership recheck for one D roster review checkout; pure rules live in ./cleanup-review-checkout.js. */
export function cleanupReviewCheckoutRecordOwnership(input = {}) {
  return reviewCheckoutRecordOwnership(input, CLEANUP_PLAN_REASONS)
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
 * @param {{ state?: any, missionId?: string, expectedPath?: string | null, expectedBranch?: string | null, targetKey?: string | null, root?: string, canonicalRoot?: string | null, reservedKeys?: string[], extraClaimKeys?: Array<{ owner: string, key: string }>, allowAbandoned?: boolean, allowedRosterKeys?: string[] }} input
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
  if (Array.isArray(input.extraClaimKeys)) {
    for (const extra of input.extraClaimKeys) {
      if (isObject(extra) && typeof extra.owner === 'string' && typeof extra.key === 'string' && extra.key.length > 0) {
        claims.push({ owner: extra.owner, kind: 'canonical-claim', key: pathKey(extra.key) })
      }
    }
  }
  const index = missions.findIndex(
    (mission) => isObject(mission) && mission.id === missionId && mission.worktree && !mission.worktreeRemovedAt,
  )
  if (index < 0) return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
  const mission = missions[index]
  // #412: an abandoned mission is stampable only with the explicit opt-in in
  // effect and, when supplied, no new non-terminal roster row beyond those
  // proven gone under Git authority (a new live owner keeps as live-owner).
  const abandonedMission = isAbandonedStatus(mission.status)
  if (mission.status !== 'merged' && !abandonedMission) return { ok: false, reason: CLEANUP_PLAN_REASONS.statusNotMerged }
  if (abandonedMission) {
    if (input.allowAbandoned !== true) return { ok: false, reason: CLEANUP_PLAN_REASONS.statusNotMerged }
    if (Array.isArray(input.allowedRosterKeys)) {
      const allowed = new Set(input.allowedRosterKeys.map((key) => String(key)))
      if (abandonedMissionRosterKeys(state, missionId).some((key) => !allowed.has(key))) {
        return { ok: false, reason: CLEANUP_PLAN_REASONS.liveOwner }
      }
    }
  }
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
    if (reservedKeyMatches(reservedKeys, targetKey, root, canonicalRoot)) return { ok: false, reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
    const ownOwner = `worktree:${index}`
    if (claims.some((claim) => claim.owner !== ownOwner && claimKeyMatches(claim.key, targetKey, root, canonicalRoot))) {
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
 * Build the pure read-only combined cleanup plan (#407/#409/#410/#411/#412).
 * `state` is committed Tower state; `settings` effective worktrees.autoCleanup;
 * `root`/`canonicalRoot` effective root spellings; `reservedKeys` normalized
 * in-flight provision keys. `observations` carries `cancelled`, `registered`
 * (`git worktree list`), per-mission A/B facts (`location`, `clean`, `head`,
 * merge evidence, `landed`, and for abandoned rows normalized `liveness`),
 * `sandboxes` (location + normalized liveness), `reviewCheckouts` (location and,
 * for abandoned missions, normalized liveness), and F `leftovers`.
 * Returns `{ category:'cleanup', readOnly:true, decisions, aggregates }`; each
 * decision is `{ category, missionId, path, action, reason, advisories }` in
 * state order (A/B, then C, D by roster, F observation order). No input is
 * mutated and nothing is deleted or written.
 * @param {any} input
 */
export function buildCleanupPlan(input = {}) {
  const state = isObject(input?.state) ? input.state : {}
  const settings = isObject(input?.settings) ? input.settings : {}
  const root = typeof input?.root === 'string' ? input.root : ''
  const canonicalRoot = typeof input?.canonicalRoot === 'string' && input.canonicalRoot.length > 0 ? input.canonicalRoot : null
  const reservedKeys = new Set((Array.isArray(input?.reservedKeys) ? input.reservedKeys : []).map((key) => String(key)))
  const observations = isObject(input?.observations) ? input.observations : {}
  const byId = isObject(observations.missions) ? observations.missions : {}
  const sandboxById = isObject(observations.sandboxes) ? observations.sandboxes : {}
  const reviewById = isObject(observations.reviewCheckouts) ? observations.reviewCheckouts : {}
  const registered = observations.registered
  const cancelled = observations.cancelled === true
  const missions = Array.isArray(state.missions) ? state.missions : []
  const roster = Array.isArray(state.roster) ? state.roster : []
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
  // #409: canonical target keys for recorded survey sandboxes whose fresh
  // location is known. A duplicate real target marks both sandbox records and
  // any colliding live worktree record ownership-unclear.
  /** @type {Map<number, string>} */
  const sandboxTargetKeys = new Map()
  for (let index = 0; index < missions.length; index += 1) {
    const mission = missions[index]
    if (!isRecordedSandbox(mission)) continue
    const id = typeof mission.id === 'string' ? mission.id : ''
    const observation = isObject(sandboxById[id]) ? sandboxById[id] : null
    const location = isObject(observation?.location) ? observation.location : null
    if (!location) continue
    if (location.state === 'directory' && typeof location.canonicalPath === 'string' && path.isAbsolute(location.canonicalPath)) {
      sandboxTargetKeys.set(index, pathKey(location.canonicalPath))
    } else if (location.state === 'missing' && typeof location.expectedCanonicalPath === 'string' && path.isAbsolute(location.expectedCanonicalPath)) {
      sandboxTargetKeys.set(index, pathKey(location.expectedCanonicalPath))
    }
  }
  const decisions = []
  for (let index = 0; index < missions.length; index += 1) {
    const mission = missions[index]
    if (!isObject(mission)) continue
    if (isRecordedSandbox(mission)) {
      // #409 category C: only finished (completed/abandoned) surveys still
      // recording a sandbox with no live owner enter remove/reconcile.
      const sandboxId = typeof mission.id === 'string' ? mission.id : ''
      const sandboxOutputPath = decisionPath({ path: mission.sandbox })
      const sandboxObservation = isObject(sandboxById[sandboxId]) ? sandboxById[sandboxId] : null
      /** @param {string} action @param {string} reason */
      const decideSandbox = (action, reason) => ({ category: CLEANUP_PLAN_SANDBOX_CATEGORY, missionId: sandboxId, path: sandboxOutputPath, action, reason, advisories: [] })
      /** @param {string} reason */
      const keepSandbox = (reason) => decideSandbox(KEEP, reason)
      if (cancelled) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.cancelled)); continue }
      if (mission.status !== 'completed' && mission.status !== 'abandoned') {
        decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.surveyNotFinished)); continue
      }
      const sandboxPlacement = sandboxPlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot)
      if (sandboxPlacement) { decisions.push(keepSandbox(sandboxPlacement)); continue }
      const sandboxLocation = isObject(sandboxObservation?.location) ? sandboxObservation.location : null
      if (!sandboxLocation || typeof sandboxLocation.state !== 'string' || sandboxLocation.state === 'unavailable') {
        decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.directoryUnavailable)); continue
      }
      if (sandboxLocation.state === 'symlink' || sandboxLocation.state === 'other') {
        decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.ownershipUnclear)); continue
      }
      if (sandboxLocation.state !== 'directory' && sandboxLocation.state !== 'missing') {
        decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.directoryUnavailable)); continue
      }
      let sandboxTargetKey = null
      if (sandboxLocation.state === 'directory') {
        const canonicalTarget = typeof sandboxLocation.canonicalPath === 'string' && path.isAbsolute(sandboxLocation.canonicalPath) ? sandboxLocation.canonicalPath : null
        if (!canonicalTarget) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.directoryUnavailable)); continue }
        if (!isStrictlyInside(canonicalRoot, canonicalTarget)) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.pathOutsideRoot)); continue }
        sandboxTargetKey = pathKey(canonicalTarget)
      } else {
        const expectedCanonical = typeof sandboxLocation.expectedCanonicalPath === 'string' && path.isAbsolute(sandboxLocation.expectedCanonicalPath) ? sandboxLocation.expectedCanonicalPath : null
        if (!expectedCanonical) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.directoryUnavailable)); continue }
        if (!isStrictlyInside(canonicalRoot, expectedCanonical)) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.pathOutsideRoot)); continue }
        sandboxTargetKey = pathKey(expectedCanonical)
      }
      const ownSandboxOwner = `sandbox:${index}`
      let sandboxTargetConflict = reservedKeys.has(sandboxTargetKey) ||
        claims.some((claim) => claim.key === sandboxTargetKey && claim.owner !== ownSandboxOwner)
      for (const [, otherKey] of liveTargetKeys) if (otherKey === sandboxTargetKey) sandboxTargetConflict = true
      for (const [otherIndex, otherKey] of sandboxTargetKeys) if (otherIndex !== index && otherKey === sandboxTargetKey) sandboxTargetConflict = true
      if (sandboxTargetConflict) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.ownershipUnclear)); continue }
      const sandboxLiveness = isObject(sandboxObservation?.liveness) ? sandboxObservation.liveness : null
      const sandboxLivenessState = typeof sandboxLiveness?.state === 'string' ? sandboxLiveness.state : null
      if (sandboxLivenessState !== 'gone') {
        const live = sandboxLivenessState === 'live' || sandboxLivenessState === 'quiet'
        decisions.push(keepSandbox(live ? CLEANUP_PLAN_REASONS.liveOwner : CLEANUP_PLAN_REASONS.livenessUnavailable)); continue
      }
      /** @param {'remove' | 'reconcile'} action */
      const sandboxEligible = (action) => {
        if (settings.enabled === false) return keepSandbox(CLEANUP_PLAN_REASONS.autoCleanupDisabled)
        if (settings.includeSandboxes === false) return keepSandbox(CLEANUP_PLAN_REASONS.categoryDisabled)
        return decideSandbox(action, ELIGIBLE)
      }
      if (sandboxLocation.state === 'missing') {
        // Proven absent directory: no per-record registration or physical
        // removal is needed; an unavailable Git catalog still keeps it.
        if (!isObject(registered) || registered.available !== true) { decisions.push(keepSandbox(registrationUnavailableReason(registered))); continue }
        decisions.push(sandboxEligible(RECONCILE)); continue
      }
      if (!isObject(registered) || registered.available !== true) { decisions.push(keepSandbox(registrationUnavailableReason(registered))); continue }
      const sandboxEntries = Array.isArray(registered.entries) ? registered.entries : []
      const sandboxMatches = sandboxEntries.filter((entry) => { const key = entryLocationKey(entry); return key !== null && key === sandboxTargetKey })
      if (sandboxMatches.length === 0) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.notRegistered)); continue }
      if (sandboxMatches.length > 1) { decisions.push(keepSandbox(CLEANUP_PLAN_REASONS.ownershipUnclear)); continue }
      decisions.push(sandboxEligible(REMOVE)); continue
    }
    // A survey shape mission never enters merged A/B authorization, even with
    // malformed state or an already-stamped/missing sandbox record.
    if (isSurveyShape(mission)) continue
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
    const abandonedMission = isAbandonedStatus(mission.status)
    if (mission.status !== 'merged' && !abandonedMission) {
      // Non-merged live records never enter merged authorization. A read-only
      // landing observation may only add the advisory to this kept item.
      const advisories = observation?.landed === true ? [CLEANUP_PLAN_ADVISORIES.landedUnrecorded] : []
      decisions.push(decide(KEEP, CLEANUP_PLAN_REASONS.statusNotMerged, advisories))
      continue
    }
    /** @type {(reason: string) => any} */
    const keep = (reason) => decide(KEEP, reason)
    // #412: an otherwise-eligible abandoned row is downgraded only by the
    // switches; landed evidence stays the status-not-merged advisory.
    /** @param {string} reason @returns {any} */
    const keepNotMerged = (reason) => observation?.landed === true
      ? decide(KEEP, reason, [CLEANUP_PLAN_ADVISORIES.landedUnrecorded])
      : keep(reason)
    /** @param {'remove'|'reconcile'} action @returns {any} */
    const eligible = (action) => {
      if (settings.enabled === false) return keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)
      if (abandonedMission && settings.includeAbandoned !== true) return keepNotMerged(CLEANUP_PLAN_REASONS.statusNotMerged)
      return decide(action, ELIGIBLE)
    }
    // 1. Record identity and ownership placement (state-derived claims).
    const placement = worktreePlacementReason(mission, index, claims, reservedKeys, root, canonicalRoot)
    if (placement) {
      decisions.push(keep(placement))
      continue
    }
    if (abandonedMission) {
      // #412 liveness gate: every non-terminal roster row must be proven gone.
      const livenessReason = abandonedLivenessKeepReason(state.roster, missionId, observation?.liveness, CLEANUP_PLAN_REASONS)
      if (livenessReason) { decisions.push(keep(livenessReason)); continue }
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
    // N453.2: a sandbox C record resolving to the same canonical real target as
    // this A/B worktree makes both records ownership-ambiguous.
    /** @param {string} targetKey */
    const conflictingSandboxTarget = (targetKey) => {
      for (const [, otherKey] of sandboxTargetKeys) if (otherKey === targetKey) return true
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
      if (reservedKeys.has(expectedKey) || conflictingLiveTarget(expectedKey) || conflictingSandboxTarget(expectedKey)) {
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
      if (reservedKeys.has(targetKey) || conflictingLiveTarget(targetKey) || conflictingSandboxTarget(targetKey)) {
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
      // 4-5. Merged records need trustworthy merge-tip evidence and matching
      // HEAD. #412 abandoned A deliberately requires neither: only ownership,
      // registration and cleanliness gate it, and dirty never reaches here.
      if (!abandonedMission) {
        const expectedTip = expectedCleanupMergeTip(mission, observation)
        if (!expectedTip) {
          decisions.push(keep(CLEANUP_PLAN_REASONS.mergeEvidenceMissing))
          continue
        }
        const actualHead = fullShaOrNull(observation.head)
        if (!actualHead) {
          decisions.push(keep(CLEANUP_PLAN_REASONS.mergeEvidenceMissing))
          continue
        }
        if (actualHead !== expectedTip) {
          decisions.push(keep(CLEANUP_PLAN_REASONS.headMoved))
          continue
        }
      }
      decisions.push(eligible(REMOVE))
      continue
    }
    decisions.push(keep(CLEANUP_PLAN_REASONS.directoryUnavailable))
  }
  // #410 category D rows come from the pure D rules module.
  const reviewDecisions = decideReviewCheckoutDecisions({
    missions, roster, claims, reservedKeys, root, canonicalRoot, settings, registered, cancelled,
    reviewById, byId, sandboxById, liveTargetKeys, sandboxTargetKeys,
    reasons: CLEANUP_PLAN_REASONS, category: CLEANUP_PLAN_REVIEW_CHECKOUT_CATEGORY,
  })
  for (const decision of reviewDecisions) decisions.push(decision)
  // #411 category F rows come from the pure F rules module when observed.
  const leftoverDecisions = decideLeftoverDecisions({
    state, claims, reservedKeys, root, canonicalRoot, settings, registered, cancelled,
    leftovers: observations.leftovers, reasons: CLEANUP_PLAN_REASONS, category: CLEANUP_PLAN_LEFTOVER_CATEGORY,
  })
  for (const decision of leftoverDecisions) decisions.push(decision)
  /** @type {Record<string, number>} */
  const byAction = {}
  for (const action of CLEANUP_PLAN_ACTIONS) byAction[action] = 0
  /** @type {Record<string, number>} */
  const byReason = {}
  for (const reason of CLEANUP_PLAN_REASON_VALUES) byReason[reason] = 0
  /** @type {Record<string, number>} */
  const byAdvisory = {}
  for (const advisory of CLEANUP_PLAN_ADVISORY_VALUES) byAdvisory[advisory] = 0
  /** @type {Record<string, number>} */
  const byCategory = {}
  for (const category of CLEANUP_PLAN_CATEGORIES) byCategory[category] = 0
  for (const decision of decisions) {
    byAction[decision.action] += 1
    byReason[decision.reason] += 1
    byCategory[decision.category] += 1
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
    category: CLEANUP_PLAN_SCOPE,
    readOnly: true,
    decisions,
    aggregates,
  }
}
/**
 * Historical export name retained for callers of #407's worktree slice. It is
 * the same combined pure builder now also producing #409 category C rows.
 */
export const buildWorktreeCleanupPlan = buildCleanupPlan
