// #408/#409: pure cleanup activity vocabulary and bounded read-only report (#403).
//
// Automatic cleanup appends `type:"cleanup"` rows to the existing append-only
// activity log only for real outcomes: `removed` (A worktree or C survey sandbox
// physically deleted), `reconciled` (missing A/B or C record stamped), or
// `failed` (a physical attempt that did not remove anything). Keeps add no row.
// The cleanup inspect view projects a bounded tail of those rows into recent
// visible events and counts; it never treats the window as lifetime history.
// Nothing here reads or writes files, Git, state or activity, and no scheduling
// heuristic lives here.
// @ts-check

/** The activity row type produced by automatic cleanup. */
export const CLEANUP_ACTIVITY_TYPE = 'cleanup'

/** Category vocabulary reserved by #403; #408 emits `worktree` and #409 adds `sandbox`. */
export const CLEANUP_ACTIVITY_CATEGORIES = Object.freeze(['worktree', 'sandbox', 'review-checkout', 'leftover'])

/** Top-level cleanup outcomes. A branch retained after a real removal stays `removed`. */
export const CLEANUP_ACTIVITY_OUTCOMES = Object.freeze(['removed', 'reconciled', 'failed'])

/** Branch annotation outcomes. `retained` may carry the bounded raw error. */
export const CLEANUP_BRANCH_OUTCOMES = Object.freeze(['deleted', 'retained'])

/**
 * Stable machine reasons for a `failed` cleanup attempt. Raw error text is
 * kept only in the separate `error` field, never folded into these codes.
 */
export const CLEANUP_FAILURE_REASONS = Object.freeze({
  removalRefused: 'removal-refused',
  removalFailed: 'removal-failed',
  removalAlreadyGone: 'removal-already-gone',
})

/** Default bounded activity tail window inspected by the cleanup view. */
export const CLEANUP_ACTIVITY_TAIL = 200
/** Frequent read-only store failure reason for the activity projection. */
export const CLEANUP_ACTIVITY_UNAVAILABLE = 'activity-tail-unavailable'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function boundedText(value) {
  return String(value ?? '').slice(0, 400)
}

/**
 * @typedef {object} CleanupBranchNote
 * @property {string} name recorded branch name
 * @property {'deleted' | 'retained'} outcome whether safe `git branch -d` removed it
 * @property {string} [error] bounded raw Git error when retained after a refusal/failure
 */

/**
 * @typedef {object} CleanupActivityEvent
 * @property {number | null} at epoch milliseconds from the activity row
 * @property {'cleanup'} type
 * @property {string} text human-readable summary
 * @property {'worktree' | 'sandbox' | 'review-checkout' | 'leftover'} category
 * @property {string} [missionId] recorded mission when applicable
 * @property {string} [path] recorded worktree path
 * @property {'removed' | 'reconciled' | 'failed'} outcome top-level real outcome
 * @property {string} [reason] stable machine reason for a failed attempt
 * @property {string} [error] bounded raw error for a failed attempt
 * @property {CleanupBranchNote} [branch] branch annotation on a removed/reconciled event
 */

/**
 * Build one cleanup activity row. The caller commits state first on success;
 * this pure constructor only shapes the row. `reason` is forced onto failed
 * rows (defaulting to a stable code) and omitted from success rows.
 * @param {{
 *   at: number,
 *   text: string,
 *   category?: string,
 *   missionId?: string | null,
 *   path?: string | null,
 *   outcome: 'removed' | 'reconciled' | 'failed',
 *   reason?: string | null,
 *   error?: string | null,
 *   branch?: { name: string, outcome: 'deleted' | 'retained', error?: string | null } | null,
 * }} input
 * @returns {CleanupActivityEvent}
 */
export function buildCleanupActivity(input) {
  const outcome = CLEANUP_ACTIVITY_OUTCOMES.includes(input?.outcome) ? input.outcome : 'failed'
  const category = CLEANUP_ACTIVITY_CATEGORIES.includes(String(input?.category)) ? String(input.category) : 'worktree'
  /** @type {CleanupActivityEvent} */
  const row = {
    at: typeof input?.at === 'number' && Number.isFinite(input.at) ? input.at : 0,
    type: CLEANUP_ACTIVITY_TYPE,
    text: boundedText(input?.text),
    category: /** @type {CleanupActivityEvent['category']} */ (category),
    outcome: /** @type {CleanupActivityEvent['outcome']} */ (outcome),
  }
  if (typeof input?.missionId === 'string' && input.missionId.length > 0) row.missionId = input.missionId
  if (typeof input?.path === 'string' && input.path.length > 0) row.path = input.path
  if (outcome === 'failed') {
    row.reason = typeof input?.reason === 'string' && input.reason.length > 0 ? input.reason : CLEANUP_FAILURE_REASONS.removalFailed
    const error = boundedText(input?.error)
    if (error.length > 0) row.error = error
  }
  // A branch annotation belongs only on a real success (removed/reconciled);
  // a failed attempt has no branch outcome to report.
  const branch = outcome !== 'failed' && isRecord(input?.branch) ? input.branch : null
  if (branch && typeof branch.name === 'string' && branch.name.length > 0 && CLEANUP_BRANCH_OUTCOMES.includes(branch.outcome)) {
    row.branch = {
      name: branch.name,
      outcome: branch.outcome,
      ...(branch.outcome === 'retained' && typeof branch.error === 'string' && branch.error.length > 0
        ? { error: boundedText(branch.error) }
        : {}),
    }
  }
  return row
}

/**
 * Project one stored row to a bounded, sanitized cleanup event. Unknown types,
 * outcomes or categories are not reported as cleanup success/failure; extra
 * fields are never copied into the read-only reply.
 * @param {unknown} row
 * @returns {CleanupActivityEvent | null}
 */
export function projectCleanupActivity(row) {
  if (!isRecord(row) || row.type !== CLEANUP_ACTIVITY_TYPE) return null
  if (!CLEANUP_ACTIVITY_OUTCOMES.includes(row.outcome)) return null
  if (!CLEANUP_ACTIVITY_CATEGORIES.includes(row.category)) return null
  /** @type {CleanupActivityEvent} */
  const event = {
    at: typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : null,
    type: CLEANUP_ACTIVITY_TYPE,
    text: boundedText(row.text),
    category: row.category,
    outcome: row.outcome,
  }
  if (typeof row.missionId === 'string' && row.missionId.length > 0) event.missionId = row.missionId
  if (typeof row.path === 'string' && row.path.length > 0) event.path = row.path
  if (typeof row.reason === 'string' && row.reason.length > 0) event.reason = row.reason
  if (typeof row.error === 'string' && row.error.length > 0) event.error = boundedText(row.error)
  if (isRecord(row.branch)) {
    const branch = row.branch
    if (typeof branch.name === 'string' && branch.name.length > 0 && CLEANUP_BRANCH_OUTCOMES.includes(branch.outcome)) {
      event.branch = {
        name: branch.name,
        outcome: branch.outcome,
        ...(branch.outcome === 'retained' && typeof branch.error === 'string' && branch.error.length > 0
          ? { error: boundedText(branch.error) }
          : {}),
      }
    }
  }
  return event
}

/** Zero-initialized per-category outcome counts over the visible window only. */
function emptyCategoryOutcomeCounts() {
  /** @type {Record<string, { removed: number, reconciled: number, failed: number }>} */
  const counts = {}
  for (const category of CLEANUP_ACTIVITY_CATEGORIES) counts[category] = { removed: 0, reconciled: 0, failed: 0 }
  return counts
}

/** @returns {{ tailLimit: number, inspected: number, truncated: boolean | null, events: CleanupActivityEvent[], totals: { removed: number, reconciled: number, failed: number }, branches: { deleted: number, retained: number }, byCategory: Record<string, { removed: number, reconciled: number, failed: number }> }} */
function emptyActivityReport(limit) {
  return {
    tailLimit: limit,
    inspected: 0,
    truncated: null,
    events: [],
    totals: { removed: 0, reconciled: 0, failed: 0 },
    branches: { deleted: 0, retained: 0 },
    byCategory: emptyCategoryOutcomeCounts(),
  }
}

/**
 * Pure bounded cleanup activity projection. `rows` is a chronological activity
 * tail (as returned by `readActivityTail`). When more than `limit` rows were
 * supplied the oldest surplus rows are dropped from the report and `truncated`
 * is true: aggregates cover only the visible window, never lifetime history.
 * @param {unknown[]} rows
 * @param {{ limit?: number }} [options]
 */
export function cleanupActivityReport(rows, options = {}) {
  const requested = Number(options?.limit)
  const limit = Number.isInteger(requested) && requested > 0 ? requested : CLEANUP_ACTIVITY_TAIL
  const log = Array.isArray(rows) ? rows : []
  const overflow = log.length > limit
  const visibleRows = overflow ? log.slice(log.length - limit) : log
  const events = []
  for (const row of visibleRows) {
    const event = projectCleanupActivity(row)
    if (event) events.push(event)
  }
  /** @type {{ removed: number, reconciled: number, failed: number }} */
  const totals = { removed: 0, reconciled: 0, failed: 0 }
  /** @type {{ deleted: number, retained: number }} */
  const branches = { deleted: 0, retained: 0 }
  const byCategory = emptyCategoryOutcomeCounts()
  for (const event of events) {
    totals[event.outcome] += 1
    byCategory[event.category][event.outcome] += 1
    if (event.branch) branches[event.branch.outcome] += 1
  }
  return {
    tailLimit: limit,
    inspected: log.length,
    truncated: overflow,
    events,
    totals,
    branches,
    byCategory,
  }
}

/**
 * Read-only unavailable projection: no event is inferred when the bounded tail
 * could not be read. `truncated:null` says the window is unknown, not complete.
 * @param {number} [limit]
 */
export function cleanupActivityUnavailable(limit = CLEANUP_ACTIVITY_TAIL) {
  return { available: false, reason: CLEANUP_ACTIVITY_UNAVAILABLE, ...emptyActivityReport(limit) }
}

/**
 * Add the availability flag expected on the view's activity report.
 * @param {ReturnType<typeof cleanupActivityReport>} report
 */
export function availableCleanupActivityReport(report) {
  return { available: true, reason: null, ...report }
}
