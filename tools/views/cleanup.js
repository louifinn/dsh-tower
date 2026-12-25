// tower_inspect view: cleanup — read-only configuration and residual inventory
// baseline for #406 (parent spec #403).
//
// This slice is deliberately observation-only. It reports the five effective
// `worktrees.autoCleanup` booleans, state-derived counts of still-recorded
// main worktrees, sandboxes and roster review checkouts grouped by mission
// status, and category-E advisory rows for Git-registered worktrees inside the
// effective worktree root that current state neither records nor reserves.
//
// It never runs a cleaner, arm a timer, acquire a lock, write state/activity,
// delete or modify files/Git, classify removable candidates, or append cleanup
// activity. Inventory and advisory are independent of the enabled/category
// switches; a disabled policy only shows the effective `false` values here.
import path from 'node:path'
import { DEFAULT_AUTO_CLEANUP } from '../../domain/config/schema.js'
import { MISSION_STATUSES } from '../../domain/vocabulary.js'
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

/**
 * Run the read-only `tower_inspect` cleanup view. Only `tower.load()`, the
 * resolved config and one bounded `listWorktrees` read are used. A Git/catalog
 * failure (including timeout or cancellation) still resolves to a successful
 * JSON projection: `advisory.available:false`, `count:null`, empty items and a
 * stable reason, while state inventory stays exact.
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
  if (signal?.aborted === true) {
    return { settings, inventory, advisory: advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.cancelled, root) }
  }
  const vcs = tower.deps?.vcs
  if (!vcs || typeof vcs.listWorktrees !== 'function') {
    return { settings, inventory, advisory: advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.gitUnavailable, root) }
  }
  /** @type {{ signal?: any, timeoutMs?: number }} */
  const options = { signal: signal ?? undefined }
  if (Number.isFinite(tower.config?.git?.timeoutMs)) options.timeoutMs = tower.config.git.timeoutMs
  let entries
  try {
    entries = await vcs.listWorktrees(tower.root, options)
  } catch (error) {
    return {
      settings,
      inventory,
      advisory: advisoryUnavailable(cleanupAdvisoryFailureReason(error, signal), root),
    }
  }
  if (signal?.aborted === true) {
    return { settings, inventory, advisory: advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.cancelled, root) }
  }
  try {
    const items = unrecordedWorktreeItems({ entries, state, root, mainPath: tower.root })
    return { settings, inventory, advisory: advisoryAvailable(items, root) }
  } catch {
    return {
      settings,
      inventory,
      advisory: advisoryUnavailable(CLEANUP_ADVISORY_UNAVAILABLE_REASON.worktreeListFailed, root),
    }
  }
}
