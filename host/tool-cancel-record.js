// #285: record every cancelled Tower call once, as activity only.
//
// A cancellation used to be thrown and forgotten: the error named the tool and
// phase, but no durable row existed. This module owns the one recorder, the
// entry guard, and the bounded status projection that counts last-hour
// cancellations per mission. It writes one activity row through the same
// Tower.appendActivity path the spawn pre-flight rows use — no state lock and
// no mission, receipt, roster or blocker write. The row is activity only; it is
// not one of the domain's registered process-local events.
import { classifyError, isCancellationError } from '../domain/errors.js'
import { cancelledError, isCancelled } from './tool-deadline.js'
import { resolveToolRepoRoot } from './tool-repo.js'

/** The activity row type; intentionally outside the 26-event domain registry. */
export const CANCELLATION_RECORD_TYPE = 'cancelled'
/** Only rows inside this trailing window count toward the status projection. */
export const CANCELLATION_WINDOW_MS = 60 * 60 * 1000
/** The bounded tail one nonzero status read inspects (the common zero path adds no read). */
export const CANCELLATION_TAIL_LIMIT = 500

/**
 * The tools whose top-level `id` argument IS the mission id.
 *
 * Audited against every contract in domain/contracts/tool-inputs and every
 * definition in tools/*.js:
 *   - tower_mission: `id` is the canonical mission id (alias: missionId).
 *   - tower_complete, tower_inspect, tower_merge, tower_rebase, tower_review,
 *     tower_spawn, tower_test, tower_verify, tower_wait: `missionId` is
 *     canonical and the tool's `aliases` map `id` -> `missionId`.
 * Every other tool either has no `id` input or means something else by it.
 * tower_finding is the collision: its `id` is the FINDING id (F1, F12, ...),
 * so a cancelled finding update must never be attributed to mission "F12".
 * tower_batch's `batchId`, tower_import's `oldId`/`newMissionId`, tower_send's
 * message id and tower_wait's `agent` are not mission ids either. Anything not
 * on this list reads only the explicit mission spellings `missionId` and
 * `mission_id`; an unknown tool never guesses from `id`.
 * @type {readonly string[]}
 */
export const ID_IS_MISSION_ID_TOOLS = Object.freeze([
  'tower_complete',
  'tower_inspect',
  'tower_merge',
  'tower_mission',
  'tower_rebase',
  'tower_review',
  'tower_spawn',
  'tower_test',
  'tower_verify',
  'tower_wait',
])
const ID_IS_MISSION_ID = new Set(ID_IS_MISSION_ID_TOOLS)

/**
 * The argument keys that may carry a mission id for this tool, in priority
 * order. `missionId` (canonical) and `mission_id` (legacy alias) are explicit
 * mission spellings everywhere; `id` is read only for the tools whose input
 * schema or normalizer maps it to a mission id.
 * @param {unknown} tool
 * @returns {string[]}
 */
export function cancellationMissionIdKeys(tool) {
  const name = typeof tool === 'string' ? tool.trim() : ''
  return ID_IS_MISSION_ID.has(name) ? ['missionId', 'mission_id', 'id'] : ['missionId', 'mission_id']
}

/**
 * The mission an argument bag names, when it names one. Tool-aware: raw
 * entry-phase calls have not been normalized yet, so the tool's accepted
 * mission spellings are read directly, and a generic `id` is never treated as
 * a mission id for a tool (tower_finding) where it names another resource.
 * @param {any} args
 * @param {unknown} tool
 * @returns {string | null}
 */
export function cancellationMissionId(args, tool) {
  if (!args || typeof args !== 'object') return null
  for (const key of cancellationMissionIdKeys(tool)) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return null
}

/**
 * The phase that actually consumed the call's budget. A cancellation error from
 * a known blocking phase carries it in details.phase (spawn pre-flight phases,
 * queue, entry, merge's git child, lock waits, delivery, discovery); a raw
 * aborted git child falls back to 'git', and a generic handler race to
 * 'handler'.
 * @param {any} error
 * @returns {string}
 */
export function cancellationPhase(error) {
  const phase = error?.details?.phase
  if (typeof phase === 'string' && phase.trim().length > 0) return phase.trim()
  const cause = error?.cause
  if (cause && typeof cause === 'object' && cause.cancelled === true && (cause.name === 'GitError' || cause.code === undefined)) return 'git'
  return 'handler'
}

/**
 * Build the one activity row for a cancelled call, or null when the error is
 * not a cancellation at all. A non-cancellation error must never produce a row.
 * @param {{ tool: string, args?: any, error: any, startedAt?: number, now?: number }} input
 * @returns {{ at: number, type: 'cancelled', tool: string, phase: string, elapsedMs: number, missionId?: string } | null}
 */
export function cancellationRow({ tool, args, error, startedAt, now = Date.now() }) {
  if (!error || (error.code !== 'cancelled' && !isCancellationError(error))) return null
  const details = error.details && typeof error.details === 'object' ? error.details : {}
  const name = typeof tool === 'string' && tool.trim().length > 0
    ? tool.trim()
    : typeof details.tool === 'string' && details.tool.trim().length > 0
      ? details.tool.trim()
      : null
  if (name === null) return null
  const reported = Number(details.elapsedMs)
  const elapsedMs = Number.isFinite(reported)
    ? Math.max(0, reported)
    : typeof startedAt === 'number' && Number.isFinite(startedAt)
      ? Math.max(0, now - startedAt)
      : 0
  const missionId = cancellationMissionId(args, name)
  return {
    at: now,
    type: CANCELLATION_RECORD_TYPE,
    tool: name,
    phase: cancellationPhase(error),
    elapsedMs,
    ...(missionId !== null ? { missionId } : {}),
  }
}

/**
 * Best-effort repository for a cancelled call. The value must already be a
 * repository canonically validated from the session cwd (or confirmed by a
 * runtime-resolved root); never infer one from a caller repoRoot field, a bound
 * lock or a raw cwd string here (#274/#277 R409 F319-1).
 * @param {{ repoRoot?: string | null }} input
 * @returns {string | null}
 */
function recordRepoRoot({ repoRoot }) {
  if (typeof repoRoot === 'string' && repoRoot.trim().length > 0) return repoRoot.trim()
  return null
}

/**
 * Resolve an entry-cancelled call's activity target through the same cwd-only
 * identity gate as a live call. Invalid identity (subdirectory, non-Git cwd,
 * broken repository, mismatched state or lock) records nothing;
 * tower_reload's null target also records nothing. A caller-supplied repoRoot
 * is never read (#277).
 * @param {{ tool: string, args?: any, exec?: any, resolveRoot?: (tool: string, args: any, exec: any) => Promise<string | null> }} input
 * @returns {Promise<string | null>}
 */
async function validatedEntryRepoRoot({ tool, args, exec, resolveRoot }) {
  try {
    const resolve = typeof resolveRoot === 'function' ? resolveRoot : resolveToolRepoRoot
    const root = await resolve(tool, args ?? {}, exec)
    return typeof root === 'string' && root.trim().length > 0 ? root.trim() : null
  } catch {
    return null
  }
}

/**
 * Append exactly one cancelled row through the Tower append path. Recording is
 * best effort: a missing repository or an append failure never replaces the
 * cancellation error the caller already has.
 * @param {{ tool: string, args?: any, exec?: any, repoRoot?: string | null, error: any, open: (root: string) => Promise<any>, startedAt?: number, now?: number }} input
 * @returns {Promise<any | null>}
 */
export async function recordCancelledCall({ tool, args, exec, repoRoot, error, open, startedAt, now = Date.now() }) {
  const row = cancellationRow({ tool, args, error, startedAt, now })
  if (row === null) return null
  const root = recordRepoRoot({ repoRoot })
  if (root === null || typeof open !== 'function') return null
  try {
    const tower = await open(root)
    if (!tower || typeof tower.appendActivity !== 'function') return null
    await tower.appendActivity(row)
    return row
  } catch {
    return null
  }
}

/**
 * Classify a thrown handler error, record one cancelled row when it is a
 * cancellation, and return the classified error for the wrapper to throw. A
 * non-cancellation error does no extra I/O and produces no row.
 * @param {any} error
 * @param {{ tool: string, args?: any, exec?: any, repoRoot?: string | null, resolveRoot?: (tool: string, args: any, exec: any) => Promise<string | null>, open: (root: string) => Promise<any>, startedAt?: number, now?: number }} facts
 * @returns {Promise<any>}
 */
export async function classifyAndRecordCancellation(error, facts) {
  const classified = classifyError(error)
  if (classified?.code === 'cancelled') {
    await recordCancelledCall({ ...facts, error: classified, startedAt: facts.startedAt, now: facts.now })
  }
  return classified
}

/**
 * The entry-phase guard: a call whose turn is already aborted still leaves one
 * honest row naming phase 'entry' before the wrapper refuses it. It runs before
 * argument validation or any lock; the repository target is validated from the
 * session cwd only, never from an explicit field, bound lock or raw cwd string.
 * @param {{ tool: string, args?: any, exec?: any, resolveRoot?: (tool: string, args: any, exec: any) => Promise<string | null>, open: (root: string) => Promise<any>, now?: number }} facts
 * @returns {Promise<void>}
 */
export async function guardEntryCancellation({ tool, args, exec, resolveRoot, open, now = Date.now() }) {
  if (!isCancelled(exec?.signal)) return
  const error = cancelledError({ tool, phase: 'entry', startedAt: now })
  const root = await validatedEntryRepoRoot({ tool, args, exec, resolveRoot })
  if (root !== null) {
    await recordCancelledCall({ tool, args, exec, repoRoot: root, error, open, startedAt: now, now: Date.now() })
  }
  throw error
}

/**
 * Count last-hour cancelled rows per mission from a bounded activity tail.
 * Only rows whose type is 'cancelled', whose missionId is a non-empty string,
 * and whose timestamp falls inside [now - window, now] contribute.
 * @param {unknown[]} entries
 * @param {number} [now]
 * @returns {Record<string, number>}
 */
export function cancellationCountsLastHour(entries, now = Date.now()) {
  /** @type {Record<string, number>} */
  const counts = {}
  if (!Array.isArray(entries)) return counts
  const cutoff = now - CANCELLATION_WINDOW_MS
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    const row = /** @type {any} */ (entry)
    if (row.type !== CANCELLATION_RECORD_TYPE) continue
    const at = Number(row.at)
    if (!Number.isFinite(at) || at < cutoff || at > now) continue
    const missionId = typeof row.missionId === 'string' ? row.missionId.trim() : ''
    if (missionId.length === 0) continue
    counts[missionId] = (counts[missionId] ?? 0) + 1
  }
  return counts
}

/**
 * The status projection's cancellation counts. The status response already
 * carries a bounded recent-activity tail; when it holds no cancelled row the
 * answer is the empty map with no additional read at all (the common zero
 * path). Only when that tail names a cancellation does one bounded tail read
 * (at most CANCELLATION_TAIL_LIMIT, the newest 500 activity rows) count the
 * last hour per mission. The count is therefore bounded, not exhaustive:
 * in-window cancellations older than those newest 500 rows can be missed.
 * @param {any} tower
 * @param {unknown[]} recentTail
 * @param {number} [now]
 * @returns {Promise<Record<string, number>>}
 */
export async function cancellationsLastHour(tower, recentTail, now = Date.now()) {
  const tail = Array.isArray(recentTail) ? recentTail : []
  if (!tail.some((entry) => entry && typeof entry === 'object' && /** @type {any} */ (entry).type === CANCELLATION_RECORD_TYPE)) return {}
  const read = tower?.deps?.store?.readActivityTail
  if (typeof read !== 'function') return {}
  const deeper = await read(tower.paths.activity, CANCELLATION_TAIL_LIMIT)
  return cancellationCountsLastHour(deeper, now)
}
