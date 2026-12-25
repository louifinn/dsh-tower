// tower_inspect view: cleanup — read-only configuration, residual inventory
// baseline (#406), the pure main-worktree A/B (merged, or opted-in abandoned
// under the #412 liveness gate), finished-survey sandbox C, review-checkout D
// (merged, or opted-in abandoned under includeReviewCheckouts) and direct-root
// leftover shell F preview plan (#407/#409/#410/#411/#412, parent spec #403),
// and the bounded actual cleanup activity window (#408/#409/#410/#411/#412).
//
// This view is deliberately observation-only. It reports the five effective
// `worktrees.autoCleanup` booleans, state-derived counts of still-recorded main
// worktrees, sandboxes and roster review checkouts grouped by mission status
// (including abandoned), category-E advisory rows for unrecorded Git-registered
// worktrees inside the effective worktree root, and a per-item read-only plan
// with aggregates produced by the pure `domain/integration/cleanup-plan.js`
// rules from fresh normalized facts (including a read-only liveness observation
// capability shared by C and abandoned A/B/D, read-only location observations
// for D roster rows and a read-only direct-child directory/link observation
// for F leftovers). The view never runs a cleaner, arm a timer, acquire a lock,
// write state/activity, delete or modify files/Git, or append cleanup activity.
// Inventory, the E advisory and honest safety reasons stay independent of the
// switches; effective `enabled:false`, `includeSandboxes:false`,
// `includeReviewCheckouts:false`, `includeLeftovers:false` or the default
// `includeAbandoned:false` only replace otherwise-safe actions with
// `auto-cleanup-disabled`, `category-disabled` or `status-not-merged`.
//
// #408 keeps the view read-only while the Host runs the automatic runtime
// elsewhere: this view reports the bounded tail of actual `cleanup` activity
// rows appended by that runtime, with explicit window truncation and per-outcome
// / per-category aggregates. Reading the tail is observation only; it never
// arms a timer, acquires a lock or invokes the cleaner.
import path from 'node:path'
import { MISSION_STATUSES } from '../../domain/vocabulary.js'
import { CLEANUP_PLAN_REASONS } from '../../domain/integration/cleanup-plan.js'
import {
  cleanupAdvisoryFailureReason,
  cleanupSettings,
  collectCleanupPlan,
} from '../../app/cleanupFacts.js'
import { teardownWorktreeRoot } from '../../app/teardown.js'
import {
  isInsideWorktreeRoot,
  pathKey,
  referencedCheckoutPaths,
  reservedCheckoutPaths,
} from '../../app/reviewCheckout.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'
import {
  CLEANUP_ACTIVITY_TAIL,
  availableCleanupActivityReport,
  cleanupActivityReport,
  cleanupActivityUnavailable,
} from '../../domain/integration/cleanup-activity.js'

export { cleanupAdvisoryFailureReason, cleanupSettings } from '../../app/cleanupFacts.js'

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

/** @param {unknown} signal @returns {boolean} */
function aborted(signal) {
  return /** @type {any} */ (signal)?.aborted === true
}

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
 * Bounded read-only projection of actual `cleanup` activity rows. The store's
 * tail reader stops after `limit + 1` newest rows so the view can tell whether
 * older history exists before the window. A missing capability, read failure or
 * non-array result reports `available:false` and infers no events. Never writes.
 * @param {any} tower
 * @returns {Promise<ReturnType<typeof availableCleanupActivityReport> | ReturnType<typeof cleanupActivityUnavailable>>}
 */
async function readCleanupActivity(tower) {
  const store = tower?.deps?.store
  if (typeof store?.readActivityTail !== 'function') return cleanupActivityUnavailable(CLEANUP_ACTIVITY_TAIL)
  try {
    const rows = await store.readActivityTail(tower.paths.activity, CLEANUP_ACTIVITY_TAIL + 1)
    if (!Array.isArray(rows)) return cleanupActivityUnavailable(CLEANUP_ACTIVITY_TAIL)
    return availableCleanupActivityReport(cleanupActivityReport(rows, { limit: CLEANUP_ACTIVITY_TAIL }))
  } catch {
    return cleanupActivityUnavailable(CLEANUP_ACTIVITY_TAIL)
  }
}

/**
 * Run the read-only `tower_inspect` cleanup view. Only `tower.load()`, the
 * resolved config, one bounded `listWorktrees` read, bounded read-only
 * filesystem/ownership/VcsPort probes for the #407 plan and one bounded
 * `readActivityTail` read for the #408 activity window are used. A Git/catalog
 * failure (including timeout or cancellation) still resolves to a successful
 * JSON projection: `advisory.available:false`, `count:null`, empty items and a
 * stable reason, while state inventory stays exact and plan rows are kept with
 * explicit unavailable reasons. Nothing is deleted or written.
 * @param {any} args normalized tool arguments
 * @param {{ signal?: { aborted?: boolean } } | undefined} exec tool execution context
 * @param {{ openTower: (root: string | undefined) => Promise<any>, observeLiveness?: any, observeActivity?: any }} deps
 * @param {any} [ctx] Cordis context used only for the read-only liveness catalog observation
 */
export async function runCleanupView(args, exec, deps, ctx = null) {
  const tower = await deps.openTower(resolvedRepoRoot(args))
  const state = await tower.load()
  const settings = cleanupSettings(tower.config)
  const inventory = cleanupInventory(state)
  const root = teardownWorktreeRoot(tower)
  const activity = await readCleanupActivity(tower)
  // The caller may abort the signal while listWorktrees is awaiting; keep it
  // un-narrowed so the post-await check still observes a later abort.
  const signal = /** @type {any} */ (exec?.signal ?? null)
  const vcs = tower.deps?.vcs
  /** @type {{ signal?: any, timeoutMs?: number }} */
  const options = { signal: signal ?? undefined }
  if (Number.isFinite(tower.config?.git?.timeoutMs)) options.timeoutMs = tower.config.git.timeoutMs
  /** @type {((tower: any, request: { missions: string[], signal?: any }) => Promise<any>) | null} */
  const observeLiveness = typeof deps.observeLiveness === 'function'
    ? deps.observeLiveness
    : typeof deps.observeActivity === 'function' && ctx
      ? (towerArg, request) => deps.observeActivity(ctx, towerArg, { missions: request.missions, signal: request.signal, tool: 'tower_inspect' })
      : null
  /** @param {any} advisory @param {any} registeredInput */
  const finish = async (advisory, registeredInput) => {
    const plan = await collectCleanupPlan({
      tower,
      state,
      settings,
      root,
      signal,
      options,
      vcs,
      registeredInput,
      observeLiveness,
      now: () => Date.now(),
    })
    return { settings, inventory, advisory, plan, activity }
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
