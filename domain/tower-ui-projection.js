// #269 / ADR 0022: pure read-only projection behind the Host `towerUi`
// Remote. It never touches the filesystem, git, the clock or module state: the
// Host service reads the live Tower state and hands the validated document to
// these functions, which build fresh JSON-safe objects for every call.
// @ts-check
import { TowerToolError } from './errors.js'
import { taskCounts } from './summary.js'
import { missionExecution } from './missions/tasks.js'

/** @typedef {import('../types/index.js').TowerUiBoundedList} TowerUiBoundedList */
/** @typedef {import('../types/index.js').TowerUiMissionDetail} TowerUiMissionDetail */
/** @typedef {import('../types/index.js').TowerUiMissionRow} TowerUiMissionRow */
/** @typedef {import('../types/index.js').TowerUiMissionExpanded} TowerUiMissionExpanded */
/** @typedef {import('../types/index.js').TowerUiSnapshot} TowerUiSnapshot */
/** @typedef {import('../types/index.js').TowerUiSnapshotUnavailable} TowerUiSnapshotUnavailable */
/** @typedef {import('../types/index.js').TowerUiTaskCounts} TowerUiTaskCounts */
/** @typedef {import('../types/index.js').TowerUiTaskDetail} TowerUiTaskDetail */
/** @typedef {import('../types/index.js').TowerUiTaskDetailMissing} TowerUiTaskDetailMissing */
/** @typedef {import('../types/index.js').TowerUiTaskDetailUnavailable} TowerUiTaskDetailUnavailable */
/** @typedef {import('../types/index.js').TowerUiTaskItem} TowerUiTaskItem */
/** @typedef {import('../types/index.js').TowerUiTaskLookup} TowerUiTaskLookup */
/** @typedef {import('../types/index.js').TowerUiTaskMissionSummary} TowerUiTaskMissionSummary */
/** @typedef {import('../types/index.js').TowerUiTotals} TowerUiTotals */
/** @typedef {import('../types/index.js').TowerUiUnavailableReason} TowerUiUnavailableReason */

/** Default page size of `towerUi/snapshot`. */
export const TOWER_UI_SNAPSHOT_DEFAULT_LIMIT = 40
/** Largest accepted `limit` of `towerUi/snapshot`. */
export const TOWER_UI_SNAPSHOT_MAX_LIMIT = 100
/** Scope entries returned by a mission expansion. */
export const TOWER_UI_MAX_SCOPE_ENTRIES = 20
/** Blocker entries returned by a mission expansion. */
export const TOWER_UI_MAX_BLOCKERS = 20
/** Task rows returned by a mission expansion. */
export const TOWER_UI_MAX_TASKS = 200
/** Code points kept per projected string; a clipped string ends with an ellipsis. */
export const TOWER_UI_MAX_TEXT_CODE_POINTS = 500
/** Code points accepted for `missionId` on `towerUi/taskDetail`. */
export const TOWER_UI_MAX_MISSION_ID_CODE_POINTS = 200
/** The two reasons a live session yields no projection. */
export const TOWER_UI_UNAVAILABLE_REASONS = Object.freeze(['mode-off', 'session-unavailable'])

const CURSOR_PREFIX = 'tu1'
const CURSOR_SCOPE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const CURSOR_PATTERN = /^tu1\.([A-Za-z0-9_-]{1,64})\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
const DEFAULT_CURSOR_SCOPE = 'default'
const ELLIPSIS = '\u2026'
// Mission-level progress in `totals`: successfully finished missions count as
// `done`, unfinished live missions as `open`, and abandoned missions as neither.
const DONE_MISSION_STATUSES = Object.freeze(['completed', 'merged'])
const OPEN_MISSION_STATUSES = Object.freeze(['planned', 'active', 'blocked', 'paused'])

/**
 * @param {string} message
 * @param {string} nextAction
 * @returns {never}
 */
function fail(message, nextAction) {
  throw new TowerToolError('invalid-argument', message, { nextAction })
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isObjectRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function textOf(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * Clip a string to a bounded number of Unicode code points without splitting a
 * surrogate pair. A clipped string ends with U+2026; shorter strings are
 * returned unchanged.
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function clipText(value, max) {
  const text = textOf(value)
  if (text.length <= max) return text
  const points = Array.from(text)
  if (points.length <= max) return text
  return points.slice(0, max - 1).join('') + ELLIPSIS
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function optionalText(value) {
  return typeof value === 'string' ? clipText(value, TOWER_UI_MAX_TEXT_CODE_POINTS) : null
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function optionalTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * @param {string} message
 * @returns {never}
 */
function failCursor(message) {
  return fail(message, 'omit cursor to reload the first page of the live snapshot')
}

/**
 * Parse the opaque cursor. The first token after the prefix is the binding
 * scope (the Host hashes the issuing session id and repository state path into
 * it); the remaining two are the revision and next offset.
 * @param {unknown} value
 * @returns {{ scope: string, revision: number, offset: number } | null}
 */
function parseCursor(value) {
  if (value === undefined) return null
  if (typeof value !== 'string') failCursor('cursor must be an opaque string returned by towerUi/snapshot')
  const match = CURSOR_PATTERN.exec(value)
  if (!match) failCursor('cursor is not a valid towerUi/snapshot cursor')
  const revision = Number(match[2])
  const offset = Number(match[3])
  if (!Number.isSafeInteger(revision) || !Number.isSafeInteger(offset)) {
    failCursor('cursor is not a valid towerUi/snapshot cursor')
  }
  return { scope: match[1], revision, offset }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeCursorScope(value) {
  if (value === undefined) return DEFAULT_CURSOR_SCOPE
  if (typeof value !== 'string' || !CURSOR_SCOPE_PATTERN.test(value)) {
    fail('snapshot cursor scope must be a non-empty opaque token of at most 64 RPC-safe characters', 'omit scope or pass the Host-derived cursor binding')
  }
  return value
}

/**
 * @param {string} scope
 * @param {number} revision
 * @param {number} offset
 * @returns {string}
 */
function encodeCursor(scope, revision, offset) {
  return `${CURSOR_PREFIX}.${scope}.${revision}.${offset}`
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizeLimit(value) {
  if (value === undefined) return TOWER_UI_SNAPSHOT_DEFAULT_LIMIT
  if (!Number.isInteger(value) || /** @type {number} */ (value) < 1 || /** @type {number} */ (value) > TOWER_UI_SNAPSHOT_MAX_LIMIT) {
    fail(
      `limit must be an integer between 1 and ${TOWER_UI_SNAPSHOT_MAX_LIMIT}`,
      `omit limit for the default ${TOWER_UI_SNAPSHOT_DEFAULT_LIMIT}, or pass an integer from 1 through ${TOWER_UI_SNAPSHOT_MAX_LIMIT}`,
    )
  }
  return /** @type {number} */ (value)
}

/**
 * Validate only the snapshot options. `projectSnapshot` accepts the same shape
 * so pure callers get the identical `invalid-argument` errors as the service.
 * `checkScope` is false only while validating the full request before the Host
 * knows which repository the session resolves to; `projectSnapshot` always
 * enforces that the cursor was issued for the same scope.
 * @param {unknown} options
 * @param {boolean} checkScope
 * @returns {{ limit: number, cursor: { scope: string, revision: number, offset: number } | null, scope: string }}
 */
function normalizeSnapshotOptions(options, checkScope) {
  if (!isObjectRecord(options)) {
    fail(
      'towerUi.snapshot options must be an object: { sessionId, cursor?, limit? }',
      'pass { sessionId } with optional cursor and limit',
    )
  }
  const scope = normalizeCursorScope(options.scope)
  const cursor = parseCursor(options.cursor)
  if (cursor !== null && checkScope && cursor.scope !== scope) {
    failCursor('cursor was issued for another session or repository')
  }
  return {
    limit: normalizeLimit(options.limit),
    cursor,
    scope,
  }
}

/**
 * Validate the full `towerUi/snapshot` request. A missing, null or empty
 * `sessionId` is represented as `null` so the Host can answer the safe
 * `session-unavailable` projection without touching any session or state; any
 * other non-string type is `invalid-argument`.
 * @param {unknown} request
 * @returns {{ sessionId: string | null, limit: number, cursor: { revision: number, offset: number } | null }}
 */
export function normalizeSnapshotRequest(request) {
  if (!isObjectRecord(request)) {
    fail(
      'towerUi.snapshot request must be an object: { sessionId, cursor?, limit? }',
      'pass { sessionId } with optional cursor and limit',
    )
  }
  let sessionId = null
  const rawSession = request.sessionId
  if (rawSession !== undefined && rawSession !== null && rawSession !== '') {
    if (typeof rawSession !== 'string') {
      fail('sessionId must be a string', 'pass the live session id as a string')
    }
    sessionId = rawSession
  }
  const options = normalizeSnapshotOptions(request, false)
  return { sessionId, limit: options.limit, cursor: options.cursor }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeMissionId(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail('missionId must be a non-empty string', 'pass the mission id from a towerUi/snapshot row')
  }
  if (Array.from(value).length > TOWER_UI_MAX_MISSION_ID_CODE_POINTS) {
    fail(
      `missionId must be at most ${TOWER_UI_MAX_MISSION_ID_CODE_POINTS} characters`,
      'pass the mission id from a towerUi/snapshot row',
    )
  }
  return value
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function normalizeTaskIndex(value) {
  if (value === undefined) return null
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 0) {
    fail('taskIndex must be a non-negative integer', 'omit taskIndex for the mission task list, or pass a 0-based task index')
  }
  return /** @type {number} */ (value)
}

/**
 * Validate only the task-detail options shared by `normalizeTaskDetailRequest`
 * and `projectTaskDetail`.
 * @param {unknown} options
 * @returns {{ missionId: string, taskIndex: number | null }}
 */
function normalizeTaskDetailOptions(options) {
  if (!isObjectRecord(options)) {
    fail(
      'towerUi.taskDetail options must be an object: { sessionId, missionId, taskIndex? }',
      'pass { sessionId, missionId } with an optional 0-based taskIndex',
    )
  }
  return {
    missionId: normalizeMissionId(options.missionId),
    taskIndex: normalizeTaskIndex(options.taskIndex),
  }
}

/**
 * Validate the full `towerUi/taskDetail` request. As with snapshot, a missing,
 * null or empty `sessionId` is `null` (answered as `session-unavailable`).
 * @param {unknown} request
 * @returns {{ sessionId: string | null, missionId: string, taskIndex: number | null }}
 */
export function normalizeTaskDetailRequest(request) {
  if (!isObjectRecord(request)) {
    fail(
      'towerUi.taskDetail request must be an object: { sessionId, missionId, taskIndex? }',
      'pass { sessionId, missionId } with an optional 0-based taskIndex',
    )
  }
  let sessionId = null
  const rawSession = request.sessionId
  if (rawSession !== undefined && rawSession !== null && rawSession !== '') {
    if (typeof rawSession !== 'string') {
      fail('sessionId must be a string', 'pass the live session id as a string')
    }
    sessionId = rawSession
  }
  const options = normalizeTaskDetailOptions(request)
  return { sessionId, missionId: options.missionId, taskIndex: options.taskIndex }
}

/**
 * Zero totals for an empty or unavailable projection.
 * @returns {TowerUiTotals}
 */
export function emptyTotals() {
  return { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 }
}

/**
 * The snapshot answer for a session whose Tower mode is off or which cannot be
 * resolved. It carries no cwd, path, state or revision.
 * @param {TowerUiUnavailableReason} reason
 * @returns {TowerUiSnapshotUnavailable}
 */
export function unavailableSnapshot(reason) {
  return {
    active: false,
    available: false,
    reason,
    revision: null,
    missions: [],
    nextCursor: null,
    totals: emptyTotals(),
  }
}

/**
 * The task-detail answer for a session whose Tower mode is off or which cannot
 * be resolved. `missionId` is echoed from the validated request.
 * @param {TowerUiUnavailableReason} reason
 * @param {string} missionId
 * @returns {TowerUiTaskDetailUnavailable}
 */
export function unavailableTaskDetail(reason, missionId) {
  return {
    active: false,
    available: false,
    reason,
    revision: null,
    missionId,
    mission: null,
    tasks: null,
    task: null,
  }
}

/**
 * @param {unknown} state
 * @returns {number}
 */
function projectionRevision(state) {
  if (!isObjectRecord(state)) return 0
  const revision = state.revision
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0 ? revision : 0
}

/**
 * @param {unknown} state
 * @returns {any[]}
 */
function liveMissions(state) {
  if (!isObjectRecord(state) || !Array.isArray(state.missions)) return []
  return state.missions
}

/**
 * Task counts for the projection: the existing `taskCounts` plus an explicit
 * `inProgress` bucket that is removed from `open`. A persisted `in_progress`
 * task is never counted as open here; tasks from older states without that
 * status keep their exact prior counts with `inProgress: 0`.
 * @param {unknown} tasks
 * @returns {TowerUiTaskCounts}
 */
export function projectionTaskCounts(tasks) {
  const list = Array.isArray(tasks) ? tasks : []
  const base = taskCounts(list)
  let inProgress = 0
  for (const task of list) {
    if (task && task.status === 'in_progress') inProgress += 1
  }
  return {
    total: base.total,
    done: base.done,
    open: base.open - inProgress,
    dropped: base.dropped,
    inProgress,
  }
}

/**
 * @param {any} mission
 * @returns {TowerUiMissionRow}
 */
function projectMissionRow(mission) {
  const owner = typeof mission?.owner === 'string' && mission.owner.length > 0
    ? clipText(mission.owner, TOWER_UI_MAX_TEXT_CODE_POINTS)
    : null
  return /** @type {TowerUiMissionRow} */ ({
    id: textOf(mission?.id),
    title: clipText(mission?.title, TOWER_UI_MAX_TEXT_CODE_POINTS),
    kind: textOf(mission?.kind),
    status: textOf(mission?.status),
    execution: missionExecution(mission),
    owner,
    tasks: projectionTaskCounts(mission?.tasks),
    updatedAt: optionalTimestamp(mission?.updatedAt),
  })
}

/**
 * Stable, locale-independent mission order: `updatedAt` descending (missing
 * timestamps last), then `id` ascending by UTF-16 code units. Ties keep the
 * persisted state order because the sort is stable.
 * @param {TowerUiMissionRow} left
 * @param {TowerUiMissionRow} right
 * @returns {number}
 */
function compareMissionRows(left, right) {
  const leftTime = left.updatedAt === null ? -Infinity : left.updatedAt
  const rightTime = right.updatedAt === null ? -Infinity : right.updatedAt
  if (leftTime > rightTime) return -1
  if (leftTime < rightTime) return 1
  if (left.id < right.id) return -1
  if (left.id > right.id) return 1
  return 0
}

/**
 * Workspace-wide totals over every live mission, independent of paging.
 * @param {any[]} missions
 * @returns {TowerUiTotals}
 */
export function projectionTotals(missions) {
  const totals = emptyTotals()
  totals.missions = missions.length
  for (const mission of missions) {
    const status = textOf(mission?.status)
    if (DONE_MISSION_STATUSES.includes(status)) totals.done += 1
    else if (OPEN_MISSION_STATUSES.includes(status)) totals.open += 1
    totals.inProgress += projectionTaskCounts(mission?.tasks).inProgress
    if (missionExecution(mission) === 'executing') totals.executing += 1
  }
  return totals
}

/**
 * One snapshot page of the live state. `state` may be `null` for a missing
 * state file: the result is then the active, available empty projection with
 * revision 0. Only `state.missions` is read; archive and history are never
 * consulted. Every returned object is newly built and JSON-safe.
 * `scope` is the opaque binding token the Host derives from the issuing
 * session id and repository state path (pure callers default to `'default'`).
 * Every issued cursor carries it and a cursor from another scope is rejected
 * as `invalid-argument`, so a cursor cannot resume at another session's or
 * repository's offset even at the same revision.
 * @param {unknown} state
 * @param {{ cursor?: string, limit?: number, scope?: string }} [options]
 * @returns {TowerUiSnapshot}
 */
export function projectSnapshot(state, options = {}) {
  const { limit, cursor, scope } = normalizeSnapshotOptions(options, true)
  const revision = projectionRevision(state)
  const missions = liveMissions(state)
  const totals = projectionTotals(missions)
  const rows = missions.map(projectMissionRow).sort(compareMissionRows)
  let offset = 0
  let cursorReset = false
  if (cursor !== null) {
    if (cursor.revision === revision) {
      offset = cursor.offset
    } else {
      // The state moved on: a stale cursor is never silently continued. Answer
      // with the first page of the new revision and the explicit reset marker.
      cursorReset = true
    }
  }
  const page = rows.slice(offset, offset + limit)
  const nextOffset = offset + page.length
  const nextCursor = nextOffset < rows.length ? encodeCursor(scope, revision, nextOffset) : null
  return {
    active: true,
    available: true,
    revision,
    totals,
    missions: page,
    nextCursor,
    ...(cursorReset ? { cursorReset: true } : {}),
  }
}

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {TowerUiBoundedList}
 */
function projectBoundedList(value, max) {
  const list = Array.isArray(value) ? value : []
  const entries = list.slice(0, max).map((entry) => clipText(entry, TOWER_UI_MAX_TEXT_CODE_POINTS))
  return { total: list.length, entries, truncated: list.length > max }
}

/**
 * @param {unknown} task
 * @param {number} index
 * @returns {TowerUiTaskItem}
 */
function projectTaskItem(task, index) {
  const record = isObjectRecord(task) ? task : {}
  return {
    index,
    text: clipText(record.text, TOWER_UI_MAX_TEXT_CODE_POINTS),
    status: /** @type {import('../types/index.js').MissionTask['status']} */ (typeof record.status === 'string' ? record.status : 'open'),
    note: optionalText(record.note),
  }
}

/**
 * @param {any} mission
 * @returns {TowerUiTaskMissionSummary}
 */
function projectTaskMissionSummary(mission) {
  return /** @type {TowerUiTaskMissionSummary} */ ({
    id: textOf(mission?.id),
    title: clipText(mission?.title, TOWER_UI_MAX_TEXT_CODE_POINTS),
    status: textOf(mission?.status),
    execution: missionExecution(mission),
    owner: typeof mission?.owner === 'string' && mission.owner.length > 0
      ? clipText(mission.owner, TOWER_UI_MAX_TEXT_CODE_POINTS)
      : null,
    updatedAt: optionalTimestamp(mission?.updatedAt),
  })
}

/**
 * @param {any} mission
 * @returns {TowerUiMissionDetail}
 */
function projectMissionDetail(mission) {
  return /** @type {TowerUiMissionDetail} */ ({
    id: textOf(mission?.id),
    title: clipText(mission?.title, TOWER_UI_MAX_TEXT_CODE_POINTS),
    kind: textOf(mission?.kind),
    status: textOf(mission?.status),
    execution: missionExecution(mission),
    owner: typeof mission?.owner === 'string' && mission.owner.length > 0
      ? clipText(mission.owner, TOWER_UI_MAX_TEXT_CODE_POINTS)
      : null,
    updatedAt: optionalTimestamp(mission?.updatedAt),
    scope: projectBoundedList(mission?.scope, TOWER_UI_MAX_SCOPE_ENTRIES),
    blockers: projectBoundedList(mission?.blockers, TOWER_UI_MAX_BLOCKERS),
    tasks: projectionTaskCounts(mission?.tasks),
  })
}

/**
 * On-demand mission expansion or single-task lookup over the live state.
 * Without `taskIndex` it returns the bounded mission detail and the first
 * `TOWER_UI_MAX_TASKS` tasks (`tasksTruncated` says whether more exist). With
 * `taskIndex` it returns the small mission summary and that one task (or
 * `task: null` when the index is past the end). Only live `state.missions` is
 * searched; an archived or unknown mission is `mission: null` with no throw.
 * @param {unknown} state
 * @param {{ missionId: string, taskIndex?: number }} options
 * @returns {TowerUiTaskDetail}
 */
export function projectTaskDetail(state, options) {
  const { missionId, taskIndex } = normalizeTaskDetailOptions(options)
  const revision = projectionRevision(state)
  const mission = liveMissions(state).find((entry) => entry && entry.id === missionId) ?? null

  if (taskIndex !== null) {
    if (mission === null) {
      return /** @type {TowerUiTaskLookup} */ ({
        active: true,
        available: true,
        revision,
        missionId,
        taskIndex,
        task: null,
        mission: null,
      })
    }
    const rawTasks = Array.isArray(mission.tasks) ? mission.tasks : []
    const task = taskIndex < rawTasks.length ? projectTaskItem(rawTasks[taskIndex], taskIndex) : null
    return /** @type {TowerUiTaskLookup} */ ({
      active: true,
      available: true,
      revision,
      missionId,
      taskIndex,
      task,
      mission: projectTaskMissionSummary(mission),
    })
  }

  if (mission === null) {
    return /** @type {TowerUiTaskDetailMissing} */ ({
      active: true,
      available: true,
      revision,
      missionId,
      mission: null,
      tasks: null,
      task: null,
    })
  }
  const rawTasks = Array.isArray(mission.tasks) ? mission.tasks : []
  const tasks = rawTasks.slice(0, TOWER_UI_MAX_TASKS).map((task, index) => projectTaskItem(task, index))
  return /** @type {TowerUiMissionExpanded} */ ({
    active: true,
    available: true,
    revision,
    missionId,
    mission: projectMissionDetail(mission),
    tasks,
    tasksTruncated: rawTasks.length > TOWER_UI_MAX_TASKS,
  })
}
