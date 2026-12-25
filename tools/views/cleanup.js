// tower_inspect view: cleanup — read-only configuration, residual inventory
// baseline (#406) and the pure merged main-worktree A/B preview plan (#407,
// parent spec #403).
//
// This slice is deliberately observation-only. It reports the five effective
// `worktrees.autoCleanup` booleans, state-derived counts of still-recorded
// main worktrees, sandboxes and roster review checkouts grouped by mission
// status, category-E advisory rows for Git-registered worktrees inside the
// effective worktree root that current state neither records nor reserves, and
// a per-item read-only worktree plan with aggregates produced by the pure
// `domain/integration/cleanup-plan.js` rules from fresh normalized facts.
//
// It never runs a cleaner, arm a timer, acquire a lock, write state/activity,
// delete or modify files/Git, or append cleanup activity. Inventory, the E
// advisory and the plan's non-merged/status inventory stay independent of the
// enabled/category switches; effective `enabled:false` only replaces an
// otherwise safe worktree action with reason `auto-cleanup-disabled`.
import path from 'node:path'
import { DEFAULT_AUTO_CLEANUP } from '../../domain/config/schema.js'
import { MISSION_STATUSES } from '../../domain/vocabulary.js'
import { isFullSha } from '../../domain/forge/model.js'
import {
  CLEANUP_PLAN_REASONS,
  buildWorktreeCleanupPlan,
} from '../../domain/integration/cleanup-plan.js'
import { observeMissionLanding } from '../../app/landing.js'
import { teardownWorktreeRoot } from '../../app/teardown.js'
import {
  isInsideWorktreeRoot,
  pathKey,
  referencedCheckoutPaths,
  reservedCheckoutPaths,
} from '../../app/reviewCheckout.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'

/** Machine category for the unrecorded-worktree advisory (never a removable candidate). */
export const CLEANUP_ADVISORY_CATEGORY = 'E'
/** Stable reason on every category-E advisory row. */
export const UNRECORDED_WORKTREE_REASON = 'unrecorded-worktree'
/** Explicit bucket for a review checkout whose roster row names no current mission. */
export const UNLINKED_REVIEW_CHECKOUT = 'unlinked'
/** Stable reasons when category-E advisory evidence cannot be read truthfully. */
export const CLEANUP_ADVISORY_UNAVAILABLE_REASON = Object.freeze({
  cancelled: 'cancelled',
  gitTimeout: 'git-timeout',
  gitUnavailable: 'git-unavailable',
  worktreeListFailed: 'worktree-list-failed',
})

/** @returns {Record<string, number>} */
function emptyStatusCounts() {
  /** @type {Record<string, number>} */
  const counts = {}
  for (const status of MISSION_STATUSES) counts[status] = 0
  return counts
}

/** @param {Record<string, number>} counts @param {string} bucket */
function increment(counts, bucket) {
  counts[bucket] = (counts[bucket] ?? 0) + 1
}

/** @param {any} mission @returns {string} */
function statusBucket(mission) {
  return typeof mission?.status === 'string' && mission.status.length > 0 ? mission.status : 'unknown'
}

/** The existing cleanup/teardown state predicate: a live worktree record has no removal stamp. @param {any} mission */
function hasRecordedWorktree(mission) {
  return Boolean(mission?.worktree) && !mission.worktreeRemovedAt
}

/** @param {any} mission */
function hasRecordedSandbox(mission) {
  return typeof mission?.sandbox === 'string' && mission.sandbox.length > 0 && !mission.sandboxRemovedAt
}

/** @param {any} entry */
function hasRecordedReviewCheckout(entry) {
  return typeof entry?.reviewCheckout === 'string' && entry.reviewCheckout.length > 0
}

/**
 * The five effective `worktrees.autoCleanup` booleans. Real Tower instances
 * always carry the resolved config (code defaults overlaid by profile then
 * repository); the code default is used only when a synthetic viewer config
 * omits a key, never to replace an explicit override with a different value.
 * @param {any} config effective resolved Tower config
 * @returns {{ enabled: boolean, includeAbandoned: boolean, includeSandboxes: boolean, includeReviewCheckouts: boolean, includeLeftovers: boolean }}
 */
export function cleanupSettings(config) {
  const section = config?.worktrees?.autoCleanup
  const pick = (/** @type {keyof typeof DEFAULT_AUTO_CLEANUP} */ key) =>
    typeof section?.[key] === 'boolean' ? section[key] : DEFAULT_AUTO_CLEANUP[key]
  return {
    enabled: pick('enabled'),
    includeAbandoned: pick('includeAbandoned'),
    includeSandboxes: pick('includeSandboxes'),
    includeReviewCheckouts: pick('includeReviewCheckouts'),
    includeLeftovers: pick('includeLeftovers'),
  }
}

/**
 * State-only residual inventory. Counts are independent of config: every
 * recorded main worktree (no `worktreeRemovedAt`), recorded survey sandbox (no
 * `sandboxRemovedAt`) and roster `reviewCheckout` is counted once. Each group
 * starts with every mission status at zero; a roster checkout whose mission is
 * not in current state lands in the explicit `unlinked` bucket. `count` always
 * equals the sum of its `byStatus` values, including `unlinked`, and an empty
 * state returns zero counts.
 * @param {any} state committed Tower state document
 * @returns {{ worktrees: { count: number, byStatus: Record<string, number> }, sandboxes: { count: number, byStatus: Record<string, number> }, reviewCheckouts: { count: number, byStatus: Record<string, number> } }}
 */
export function cleanupInventory(state) {
  const missions = Array.isArray(state?.missions) ? state.missions : []
  const roster = Array.isArray(state?.roster) ? state.roster : []
  /** @type {Map<string, any>} */
  const missionById = new Map()
  for (const mission of missions) {
    if (mission && typeof mission.id === 'string' && mission.id.length > 0) missionById.set(mission.id, mission)
  }
  const worktrees = { count: 0, byStatus: emptyStatusCounts() }
  const sandboxes = { count: 0, byStatus: emptyStatusCounts() }
  const reviewByStatus = emptyStatusCounts()
  reviewByStatus[UNLINKED_REVIEW_CHECKOUT] = 0
  const reviewCheckouts = { count: 0, byStatus: reviewByStatus }
  for (const mission of missions) {
    if (!mission || typeof mission !== 'object') continue
    const bucket = statusBucket(mission)
    if (hasRecordedWorktree(mission)) {
      worktrees.count += 1
      increment(worktrees.byStatus, bucket)
    }
    if (hasRecordedSandbox(mission)) {
      sandboxes.count += 1
      increment(sandboxes.byStatus, bucket)
    }
  }
  for (const entry of roster) {
    if (!entry || typeof entry !== 'object' || !hasRecordedReviewCheckout(entry)) continue
    const mission = typeof entry.missionId === 'string' ? missionById.get(entry.missionId) : undefined
    const bucket = mission ? statusBucket(mission) : UNLINKED_REVIEW_CHECKOUT
    reviewCheckouts.count += 1
    increment(reviewCheckouts.byStatus, bucket)
  }
  return { worktrees, sandboxes, reviewCheckouts }
}

/**
 * @param {string} reason one CLEANUP_ADVISORY_UNAVAILABLE_REASON value
 * @param {string | null} root effective worktree root
 */
function advisoryUnavailable(reason, root) {
  return {
    category: CLEANUP_ADVISORY_CATEGORY,
    available: false,
    reason,
    root,
    count: null,
    items: [],
  }
}

/**
 * @param {Array<Record<string, any>>} items
 * @param {string} root effective worktree root
 */
function advisoryAvailable(items, root) {
  return {
    category: CLEANUP_ADVISORY_CATEGORY,
    available: true,
    reason: null,
    root,
    count: items.length,
    items,
  }
}

/**
 * Stable reason for an unavailable category-E observation. Raw error text and
 * absolute paths are deliberately never copied into the view output.
 * @param {any} error the thrown listWorktrees/classification failure
 * @param {{ aborted?: boolean } | null | undefined} [signal]
 * @returns {string} one CLEANUP_ADVISORY_UNAVAILABLE_REASON value
 */
export function cleanupAdvisoryFailureReason(error, signal = null) {
  const candidate = /** @type {any} */ (error)
  const message = String(candidate?.message ?? candidate ?? '')
  if (
    signal?.aborted === true ||
    candidate?.cancelled === true ||
    candidate?.name === 'AbortError' ||
    candidate?.code === 'ABORT_ERR'
  ) {
    return CLEANUP_ADVISORY_UNAVAILABLE_REASON.cancelled
  }
  if (candidate?.timedOut === true || candidate?.code === 'ETIMEDOUT' || candidate?.name === 'TimeoutError') {
    return CLEANUP_ADVISORY_UNAVAILABLE_REASON.gitTimeout
  }
  if (
    candidate?.code === 'ENOENT' ||
    /\bENOENT\b/i.test(message) ||
    /not recognized as an internal or external command/i.test(message) ||
    /command not found/i.test(message)
  ) {
    return CLEANUP_ADVISORY_UNAVAILABLE_REASON.gitUnavailable
  }
  return CLEANUP_ADVISORY_UNAVAILABLE_REASON.worktreeListFailed
}

/**
 * Pure category-E classification from already-read registration entries and
 * committed state. A row is E only when the registered checkout is strictly
 * inside the effective root, is not the main checkout, is not referenced by
 * live state (`referencedCheckoutPaths`) and is not reserved for an in-flight
 * provision (`reservedCheckoutPaths`). Rows carry factual identity only: there
 * is no action, executable flag, candidate decision or cleanliness claim.
 * @param {{ entries: Array<{ path: string, branch?: string, head?: string }>, state: any, root: string, mainPath: string }} input
 * @returns {Array<{ name: string, path: string, branch: string | null, head: string | null, reason: string }>}
 */
export function unrecordedWorktreeItems({ entries, state, root, mainPath }) {
  if (!Array.isArray(entries)) throw new TypeError('worktree catalog is not an array')
  const canonicalRoot = path.resolve(root)
  const referenced = referencedCheckoutPaths(state ?? {})
  const reserved = reservedCheckoutPaths(state ?? {}, canonicalRoot)
  const mainKey = pathKey(mainPath)
  const seen = new Set()
  const items = []
  for (const entry of entries) {
    if (!entry || typeof entry.path !== 'string' || entry.path.length === 0) {
      throw new TypeError('worktree catalog contains an entry without a path')
    }
    const resolved = path.resolve(entry.path)
    const key = pathKey(resolved)
    if (seen.has(key)) continue
    seen.add(key)
    if (key === mainKey) continue
    if (referenced.has(key) || reserved.has(key)) continue
    if (!isInsideWorktreeRoot(canonicalRoot, resolved)) continue
    const branch = typeof entry.branch === 'string' && entry.branch.length > 0 ? entry.branch : null
    const head = typeof entry.head === 'string' && entry.head.length > 0 ? entry.head : null
    items.push({
      name: branch ?? path.basename(resolved),
      path: resolved,
      branch,
      head,
      reason: UNRECORDED_WORKTREE_REASON,
    })
  }
  return items.sort((left, right) => {
    const a = pathKey(left.path)
    const b = pathKey(right.path)
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/** @param {unknown} signal @returns {boolean} */
function aborted(signal) {
  return /** @type {any} */ (signal)?.aborted === true
}

/** @param {unknown} value @returns {boolean} */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A cancelled read never reports a plan decision as fact; every row is kept with `cancelled`. @param {any} state @param {any} settings @param {string} root */
function cancelledCleanupPlan(state, settings, root) {
  return buildWorktreeCleanupPlan({
    state,
    settings,
    root,
    canonicalRoot: null,
    reservedKeys: [],
    observations: { cancelled: true },
  })
}

/**
 * Canonical realpath of the effective worktree root. A missing/non-directory
 * root or a failed canonicalization is unknown evidence, never a lexical
 * fallback. Read-only: `store.stat` follows a root symlink, the ownership port
 * canonicalizes the real location.
 * @param {any} tower
 * @param {string} root
 * @returns {Promise<string | null>}
 */
async function canonicalWorktreeRoot(tower, root) {
  const store = tower.deps?.store
  const canonicalPath = tower.deps?.ownership?.canonicalPath
  if (typeof canonicalPath !== 'function' || typeof store?.stat !== 'function') return null
  try {
    const info = await store.stat(root)
    if (!info || typeof info.isDirectory !== 'function' || !info.isDirectory()) return null
    const real = await canonicalPath(root)
    return typeof real === 'string' && real.length > 0 ? real : null
  } catch {
    return null
  }
}

/**
 * Existing reservation helper keys, normalized for both the configured lexical
 * root and its canonical real location so ownership collisions are recognized
 * across path aliases. Pure read of state.
 * @param {any} state
 * @param {string} root
 * @param {string | null} canonicalRoot
 * @returns {string[]}
 */
function reservedCleanupKeys(state, root, canonicalRoot) {
  const keys = new Set()
  for (const candidateRoot of [root, canonicalRoot]) {
    if (typeof candidateRoot !== 'string' || candidateRoot.length === 0) continue
    try {
      const reserved = reservedCheckoutPaths(state, candidateRoot)
      if (reserved && typeof reserved.keys === 'function') {
        for (const key of reserved.keys()) keys.add(String(key))
      }
    } catch {
      // A reservation read failure never grants ownership; the candidate is
      // kept by the other safety facts instead.
    }
  }
  return [...keys]
}

/**
 * Derive the canonical location an absent recorded path would occupy by
 * canonicalizing its nearest existing ancestor. Only lstat-proven ENOENT
 * ancestors are skipped; any permission/unknown failure or an existing
 * ancestor that cannot be canonicalized returns null (unavailable), never a
 * lexical guess.
 * @param {string} recordedPath
 * @param {{ lstat: (target: string) => Promise<any>, canonicalPath: (target: string) => Promise<string> }} io
 * @returns {Promise<string | null>}
 */
async function expectedAbsentCanonicalPath(recordedPath, io) {
  const current = path.resolve(recordedPath)
  const tail = [path.basename(current)]
  let parent = path.dirname(current)
  for (;;) {
    try {
      const canonical = await io.canonicalPath(parent)
      if (typeof canonical === 'string' && canonical.length > 0 && path.isAbsolute(canonical)) {
        return path.join(canonical, ...tail)
      }
      return null
    } catch {
      // The parent may simply be absent; inspect it without following links.
    }
    try {
      await io.lstat(parent)
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') {
        const next = path.dirname(parent)
        if (next === parent) return null
        tail.unshift(path.basename(parent))
        parent = next
        continue
      }
      return null
    }
    // The parent exists but could not be canonicalized: unknown, not absent.
    return null
  }
}

/**
 * Read-only filesystem/directory truth for one recorded worktree path.
 * `lstat` failure with ENOENT is a proven absent directory (category B
 * candidate); EACCES/other failures and unavailable capabilities are explicit
 * `unavailable`, never missing. A symlink/junction at the recorded path is a
 * redirect, handled by the pure ownership rule. An existing directory is
 * canonicalized through the ownership port. No path is created, followed for
 * removal or modified.
 * @param {any} tower
 * @param {string} recordedPath
 */
async function readWorktreeLocation(tower, recordedPath) {
  const store = tower.deps?.store
  const canonicalPath = tower.deps?.ownership?.canonicalPath
  if (typeof store?.lstat !== 'function' || typeof canonicalPath !== 'function') return { state: 'unavailable' }
  /** @type {any} */
  let info
  try {
    info = await store.lstat(recordedPath)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      const expectedCanonicalPath = await expectedAbsentCanonicalPath(recordedPath, {
        lstat: (target) => store.lstat(target),
        canonicalPath: (target) => canonicalPath(target),
      })
      return { state: 'missing', expectedCanonicalPath }
    }
    return { state: 'unavailable' }
  }
  if (!info) return { state: 'unavailable' }
  if (typeof info.isSymbolicLink === 'function' && info.isSymbolicLink()) return { state: 'symlink' }
  if (typeof info.isDirectory !== 'function' || !info.isDirectory()) return { state: 'other' }
  try {
    const canonical = await canonicalPath(recordedPath)
    return typeof canonical === 'string' && canonical.length > 0
      ? { state: 'directory', canonicalPath: canonical }
      : { state: 'unavailable' }
  } catch {
    return { state: 'unavailable' }
  }
}

/**
 * Normalize the single fresh `git worktree list` observation for the pure
 * rule. Each registration path is canonicalized where it still exists so a
 * symlinked/aliased root compares by real location; a stale missing path falls
 * back to its normalized recorded path. A malformed catalog is unavailable
 * evidence (`worktree-list-failed`), never an empty confirmed registry.
 * @param {any} entries
 * @param {any} tower
 */
async function readRegisteredFacts(entries, tower) {
  if (!Array.isArray(entries)) return { available: false, reason: CLEANUP_PLAN_REASONS.worktreeListFailed, entries: [] }
  const canonicalPath = tower.deps?.ownership?.canonicalPath
  const normalized = []
  for (const entry of entries) {
    if (!isPlainRecord(entry) || typeof entry.path !== 'string' || entry.path.length === 0) {
      return { available: false, reason: CLEANUP_PLAN_REASONS.worktreeListFailed, entries: [] }
    }
    let canonical = null
    if (typeof canonicalPath === 'function' && path.isAbsolute(entry.path)) {
      try {
        const real = await canonicalPath(entry.path)
        if (typeof real === 'string' && path.isAbsolute(real)) canonical = real
      } catch {
        canonical = null
      }
    }
    normalized.push({
      path: entry.path,
      canonicalPath: canonical,
      branch: typeof entry.branch === 'string' && entry.branch.length > 0 ? entry.branch : null,
      head: typeof entry.head === 'string' && entry.head.length > 0 ? entry.head : null,
    })
  }
  return { available: true, reason: null, entries: normalized }
}

/**
 * Stable read-failure reason for a cleanliness/HEAD probe. Never copies raw
 * error text or absolute paths into output.
 * @param {any} error
 * @param {any} signal
 * @param {string} fallback
 * @returns {string}
 */
function cleanupProbeFailureReason(error, signal, fallback) {
  if (aborted(signal) || error?.cancelled === true || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return CLEANUP_PLAN_REASONS.cancelled
  }
  if (error?.timedOut === true || error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') {
    return CLEANUP_PLAN_REASONS.gitTimeout
  }
  const message = String(error?.message ?? '')
  if (
    error?.code === 'ENOENT' ||
    /\bENOENT\b/i.test(message) ||
    /not recognized as an internal or external command/i.test(message) ||
    /command not found/i.test(message)
  ) {
    return CLEANUP_PLAN_REASONS.gitUnavailable
  }
  return fallback
}

/**
 * Read cleanliness of one live worktree without optional Git locks: the
 * `--no-optional-locks` form of `git status --porcelain` cannot refresh/write
 * the index while answering. Cleanliness is a fact for every registered
 * candidate; a failure keeps the item with an explicit unavailable reason.
 * @param {any} vcs
 * @param {string} target canonical real worktree directory
 * @param {any} options bounded read options (signal/timeout)
 */
async function readWorktreeCleanliness(vcs, target, options) {
  try {
    const output = await vcs.git(target, ['--no-optional-locks', 'status', '--porcelain'], options)
    if (typeof output !== 'string') {
      return { state: 'unavailable', reason: CLEANUP_PLAN_REASONS.cleanlinessUnavailable }
    }
    return { state: output.trim().length === 0 ? 'clean' : 'dirty' }
  } catch (error) {
    return {
      state: 'unavailable',
      reason: cleanupProbeFailureReason(error, options?.signal, CLEANUP_PLAN_REASONS.cleanlinessUnavailable),
    }
  }
}

/**
 * Read actual worktree HEAD as a full 40-hex commit. Any failure or malformed
 * value is null; the pure rule keeps the item as `merge-evidence-missing`.
 * @param {any} vcs
 * @param {string} target
 * @param {any} options
 * @returns {Promise<string | null>}
 */
async function readWorktreeHead(vcs, target, options) {
  try {
    const output = await vcs.git(target, ['rev-parse', 'HEAD'], options)
    const sha = String(output ?? '').trim()
    return isFullSha(sha) ? sha : null
  } catch {
    return null
  }
}

/**
 * Read the recorded merge commit's parents and whether the recorded baseline
 * lies on the first parent's lineage. Used only for local branch merges; a PR
 * claim never falls back here. Missing/unreadable values stay null (and the
 * pure rule keeps `merge-evidence-missing`).
 * @param {any} vcs
 * @param {string} root main repository checkout
 * @param {any} mission merged local mission
 * @param {any} options
 */
async function readLocalMergeEvidence(vcs, root, mission, options) {
  /** @type {{ mergeParents: string[] | null, baselineAncestor: boolean | null }} */
  const absent = { mergeParents: null, baselineAncestor: null }
  const worktree = mission?.worktree
  if (!isFullSha(mission?.mergedCommit) || !isPlainRecord(worktree) || !isFullSha(worktree.baseCommit)) return absent
  let output = null
  try {
    output = await vcs.tryGit(root, ['rev-list', '--parents', '-n', '1', mission.mergedCommit], options)
  } catch {
    output = null
  }
  if (typeof output !== 'string') return absent
  const tokens = output.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens[0] !== mission.mergedCommit) return absent
  const mergeParents = tokens.slice(1)
  if (mergeParents.length !== 2) return { mergeParents, baselineAncestor: null }
  if (mergeParents[0] === worktree.baseCommit) return { mergeParents, baselineAncestor: true }
  let baselineAncestor = false
  try {
    baselineAncestor = (await vcs.tryGit(root, ['merge-base', '--is-ancestor', worktree.baseCommit, mergeParents[0]], options)) !== null
  } catch {
    baselineAncestor = false
  }
  return { mergeParents, baselineAncestor }
}

/**
 * Read-only probe object with the same surface `observeMissionLanding` uses,
 * backed only by the VcsPort reads so no Tower write-capable wrapper is
 * reached. The existing read-only landing observation supplies the advisory
 * evidence for non-merged live records.
 * @param {any} tower
 * @param {any} vcs
 * @param {any} options
 */
function landingProbeFor(tower, vcs, options) {
  const root = tower.root
  /** @param {string} cwd @param {string} ref */
  const revParse = async (cwd, ref) => String(await vcs.revParse(cwd, ref)).trim()
  return {
    root,
    revParse,
    /** @param {any} mission */
    branchTip: async (mission) => {
      const branch = typeof mission?.worktree?.branch === 'string' ? mission.worktree.branch : ''
      if (branch.length === 0) throw new Error('mission has no branch to resolve')
      return revParse(root, `refs/heads/${branch}`)
    },
    /** @param {string} cwd @param {string} ancestor @param {string} descendant */
    isAncestor: async (cwd, ancestor, descendant) => Boolean(await vcs.isAncestor(cwd, ancestor, descendant)),
    /** @param {string} cwd @param {string[]} args */
    tryGit: async (cwd, args) => vcs.tryGit(cwd, args, options),
  }
}

/**
 * Gather fresh read-only facts for the pure #407 plan and delegate every
 * decision to `buildWorktreeCleanupPlan`. No lock, timer, state/activity/Git/
 * filesystem write, or teardown helper is called. Partial probe failures only
 * affect their own candidate; they never blank inventory or other decisions.
 * @param {{ tower: any, state: any, settings: any, root: string, signal: any, options: any, vcs: any, registeredInput: any }} facts
 */
async function collectCleanupPlan(facts) {
  const { tower, state, settings, root, signal, options, vcs, registeredInput } = facts
  const cancelled = () => cancelledCleanupPlan(state, settings, root)
  if (aborted(signal)) return cancelled()
  if (isPlainRecord(registeredInput) && registeredInput.available === false && registeredInput.reason === CLEANUP_PLAN_REASONS.cancelled) {
    return cancelled()
  }
  const canonicalRoot = await canonicalWorktreeRoot(tower, root)
  if (aborted(signal)) return cancelled()
  const registered = isPlainRecord(registeredInput) && registeredInput.available === true
    ? await readRegisteredFacts(registeredInput.entries, tower)
    : registeredInput
  if (aborted(signal)) return cancelled()
  const reservedKeys = reservedCleanupKeys(state, root, canonicalRoot)
  const canGit = (/** @type {string} */ name) => Boolean(vcs && typeof vcs[name] === 'function')
  const landingProbe = canGit('revParse') && canGit('isAncestor') && canGit('tryGit')
    ? landingProbeFor(tower, vcs, options)
    : null
  const missions = Array.isArray(state?.missions) ? state.missions : []
  /** @type {Record<string, any>} */
  const observedMissions = {}
  for (const mission of missions) {
    if (aborted(signal)) return cancelled()
    if (!isPlainRecord(mission) || !mission.worktree || mission.worktreeRemovedAt) continue
    const worktree = mission.worktree
    if (!isPlainRecord(worktree) || typeof worktree.path !== 'string' || worktree.path.length === 0 || !path.isAbsolute(worktree.path)) {
      continue
    }
    const missionId = typeof mission.id === 'string' ? mission.id : ''
    /** @type {Record<string, any>} */
    const observed = {}
    observed.location = await readWorktreeLocation(tower, worktree.path)
    if (aborted(signal)) return cancelled()
    if (mission.status !== 'merged') {
      // Advisory only: existing read-only landing observation, never a state
      // change and never an executable decision.
      if (typeof worktree.branch === 'string' && worktree.branch.length > 0 && landingProbe) {
        try {
          const landing = await observeMissionLanding(landingProbe, /** @type {any} */ (state).base, mission)
          observed.landed = landing?.landed === true
        } catch {
          observed.landed = false
        }
        if (aborted(signal)) return cancelled()
      }
      observedMissions[missionId] = observed
      continue
    }
    if (observed.location.state === 'directory' && typeof observed.location.canonicalPath === 'string') {
      const target = observed.location.canonicalPath
      if (canGit('git')) {
        observed.clean = await readWorktreeCleanliness(vcs, target, options)
        if (aborted(signal)) return cancelled()
        observed.head = await readWorktreeHead(vcs, target, options)
        if (aborted(signal)) return cancelled()
      } else {
        observed.clean = { state: 'unavailable', reason: CLEANUP_PLAN_REASONS.gitUnavailable }
        observed.head = null
      }
      const prClaimed = mission.landing === 'pr' ||
        (mission.pr !== undefined && mission.pr !== null) ||
        (mission.landingOrigin !== undefined && mission.landingOrigin !== null)
      if (!prClaimed && canGit('tryGit')) {
        Object.assign(observed, await readLocalMergeEvidence(vcs, tower.root, mission, options))
        if (aborted(signal)) return cancelled()
      }
    }
    observedMissions[missionId] = observed
  }
  if (aborted(signal)) return cancelled()
  return buildWorktreeCleanupPlan({
    state,
    settings,
    root,
    canonicalRoot,
    reservedKeys,
    observations: { registered, missions: observedMissions },
  })
}

/**
 * Run the read-only `tower_inspect` cleanup view. Only `tower.load()`, the
 * resolved config, one bounded `listWorktrees` read and bounded read-only
 * filesystem/ownership/VcsPort probes for the #407 plan are used. A Git/catalog
 * failure (including timeout or cancellation) still resolves to a successful
 * JSON projection: `advisory.available:false`, `count:null`, empty items and a
 * stable reason, while state inventory stays exact and plan rows are kept with
 * explicit unavailable reasons. Nothing is deleted or written.
 * @param {any} args normalized tool arguments
 * @param {{ signal?: { aborted?: boolean } } | undefined} exec tool execution context
 * @param {{ openTower: (root: string | undefined) => Promise<any> }} deps
 */
export async function runCleanupView(args, exec, deps) {
  const tower = await deps.openTower(resolvedRepoRoot(args))
  const state = await tower.load()
  const settings = cleanupSettings(tower.config)
  const inventory = cleanupInventory(state)
  const root = teardownWorktreeRoot(tower)
  // The caller may abort the signal while listWorktrees is awaiting; keep it
  // un-narrowed so the post-await check still observes a later abort.
  const signal = /** @type {any} */ (exec?.signal ?? null)
  const vcs = tower.deps?.vcs
  /** @type {{ signal?: any, timeoutMs?: number }} */
  const options = { signal: signal ?? undefined }
  if (Number.isFinite(tower.config?.git?.timeoutMs)) options.timeoutMs = tower.config.git.timeoutMs
  /** @param {any} advisory @param {any} registeredInput */
  const finish = async (advisory, registeredInput) => {
    const plan = await collectCleanupPlan({ tower, state, settings, root, signal, options, vcs, registeredInput })
    return { settings, inventory, advisory, plan }
  }
  if (aborted(signal)) {
    return finish(advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.cancelled, root), {
      available: false,
      reason: CLEANUP_PLAN_REASONS.cancelled,
      entries: [],
    })
  }
  if (!vcs || typeof vcs.listWorktrees !== 'function') {
    return finish(advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.gitUnavailable, root), {
      available: false,
      reason: CLEANUP_PLAN_REASONS.gitUnavailable,
      entries: [],
    })
  }
  let entries
  try {
    entries = await vcs.listWorktrees(tower.root, options)
  } catch (error) {
    const reason = cleanupAdvisoryFailureReason(error, signal)
    return finish(advisoryUnavailable(reason, root), {
      available: false,
      reason,
      entries: [],
    })
  }
  if (aborted(signal)) {
    return finish(advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.cancelled, root), {
      available: false,
      reason: CLEANUP_PLAN_REASONS.cancelled,
      entries: [],
    })
  }
  try {
    const items = unrecordedWorktreeItems({ entries, state, root, mainPath: tower.root })
    return finish(advisoryAvailable(items, root), { available: true, reason: null, entries })
  } catch {
    return finish(advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.worktreeListFailed, root), {
      available: false,
      reason: CLEANUP_PLAN_REASONS.worktreeListFailed,
      entries: [],
    })
  }
}
