// Pure task-position policy for a mission's task list (#268).
//
// The list lives on the mission (`tasks[].status`), so the rules that decide
// which task may hold the `in_progress` position belong together: this module
// owns the write-time checks, the vocabulary the loader validates and the value
// `tower_inspect` projects as `execution`. It mutates only the mission draft it
// is given, exactly like `domain/missions/lifecycle.js`.
// @ts-check
import { TowerToolError } from '../errors.js'

/** @typedef {import('../../types/index.js').Mission} Mission */

// #212: `completed` is a terminal task-list state even for a build (which may
// still return to active for reuse); a task list is never reopened by appending.
const TASK_LIST_TERMINAL_STATUSES = new Set(['completed', 'merged', 'abandoned'])

/**
 * @param {string} message
 * @param {string} [code]
 * @returns {never}
 */
function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * #268: the persisted task statuses. `in_progress` is a position inside an
 * unfinished task, not a mission lifecycle status; the mission stays `active`
 * (or `planned`/`blocked`) while one task holds it.
 */
export const TASK_STATUSES = Object.freeze(['open', 'in_progress', 'done', 'dropped'])

/**
 * #268: the one task a mission has in progress, or null. At most one task per
 * mission may hold the position; `applyMissionUpdate` enforces it on write and
 * `assertStateSemantics` on load.
 * @param {any[] | undefined} tasks
 * @returns {{ text: string, status: string } | null}
 */
export function inProgressTask(tasks) {
  if (!Array.isArray(tasks)) return null
  return tasks.find((task) => task?.status === 'in_progress') ?? null
}

/**
 * #268: the derived execution state of a mission. A mission with no task in
 * progress reads `idle`; this is a projection, never a fifth mission status
 * (`SCHEMA_VERSION` stays 5 and `MISSION_STATUSES` is unchanged).
 * @param {{ tasks?: any[] } | null | undefined} mission
 * @returns {'executing' | 'idle'}
 */
export function missionExecution(mission) {
  return inProgressTask(mission?.tasks) ? 'executing' : 'idle'
}

/**
 * Validate `task_add` before any field of the patch mutates the mission. The
 * appended texts are returned trimmed; appending happens later, after the
 * task_done/task_drop edits, so a caller that already knows an existing task can
 * still handle it in the same patch. Non-terminal missions (planned, active,
 * blocked, paused) may append: a blocked or paused mission still has work to do
 * when it resumes, while a completed, merged or abandoned one does not.
 * @param {unknown} value
 * @param {Mission} mission
 * @param {string} statusBefore
 * @param {string | undefined} statusAfter
 * @returns {string[]}
 */
export function normalizeTaskAdd(value, mission, statusBefore, statusAfter) {
  if (!Array.isArray(value)) fail('task_add must be an array of 1–20 task strings')
  if (value.length === 0) fail('task_add must contain at least one task')
  if (value.length > 20) fail('task_add may contain at most 20 tasks')
  const target = statusAfter ?? statusBefore
  if (TASK_LIST_TERMINAL_STATUSES.has(statusBefore) || TASK_LIST_TERMINAL_STATUSES.has(target)) {
    fail(
      `mission ${mission.id} is ${TASK_LIST_TERMINAL_STATUSES.has(statusBefore) ? statusBefore : target}; a terminal mission cannot append tasks`,
      'invalid-transition',
    )
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string') fail(`task_add[${index}] must be a non-empty string`)
    const text = entry.trim()
    if (text.length === 0) fail(`task_add[${index}] must be a non-empty string`)
    if (text.length > 200) fail(`task_add[${index}] must be at most 200 characters`)
    return text
  })
}

/**
 * #268: apply the task edits of one mission patch, in the order the patch
 * documents (done, drop, append, start, stop). The caller has already validated
 * `task_add`; the appended texts arrive as `taskAdd`. Every mutation happens on
 * the mission draft and is described by `changes` for the activity line.
 * @param {{ mission: Mission, input: any, taskAdd: string[], changes: string[] }} edit
 * @returns {void}
 */
export function applyTaskEdits({ mission, input, taskAdd, changes }) {
  if (input.task_done !== undefined) {
    const needle = String(input.task_done)
    const tasks = /** @type {any[]} */ (mission.tasks)
    const task = tasks.find(
      (entry) =>
        (entry.status === 'open' || entry.status === 'in_progress') &&
        entry.text.toLowerCase().includes(needle.toLowerCase()),
    )
    if (!task) fail(`no open task matching "${needle}" in mission ${mission.id}`)
    task.status = 'done'
    changes.push(`task_done="${task.text}"`)
  }

  if (input.task_drop !== undefined) {
    if (typeof input.task_drop_reason !== 'string' || input.task_drop_reason.trim().length === 0) {
      fail('task_drop requires task_drop_reason')
    }
    const needle = String(input.task_drop)
    const tasks = /** @type {any[]} */ (mission.tasks)
    const task = tasks.find(
      (entry) => entry.status === 'open' && entry.text.toLowerCase().includes(needle.toLowerCase()),
    )
    if (!task) fail(`no open task matching "${needle}" in mission ${mission.id}`)
    task.status = 'dropped'
    task.note = input.task_drop_reason.trim()
    const notes = /** @type {string[]} */ (mission.notes)
    notes.push(`task dropped: ${task.text} — ${task.note}`)
    changes.push(`task_drop="${task.text}"`)
  }

  if (taskAdd.length > 0) {
    const tasks = /** @type {any[]} */ (mission.tasks)
    for (const text of taskAdd) {
      tasks.push({ text, status: 'open' })
      changes.push(`task_add="${text}"`)
    }
  }

  // #268: at most one task per mission is in progress. The position is
  // persisted on the task itself (`status: "in_progress"`), so a worker that
  // dies between tool calls leaves the trace its successor needs.
  if (input.task_start !== undefined) {
    const needle = String(input.task_start)
    if (needle.trim().length === 0) fail('task_start must name the task text to start')
    if (mission.status === 'paused' || TASK_LIST_TERMINAL_STATUSES.has(mission.status)) {
      fail(
        `mission ${mission.id} is ${mission.status}; a paused or terminal mission cannot start a task`,
        'invalid-transition',
      )
    }
    const tasks = /** @type {any[]} */ (mission.tasks)
    const running = inProgressTask(tasks)
    if (running) {
      fail(
        `mission ${mission.id} already has a task in progress: "${running.text}"; finish it with task_done, or task_stop it back to open before starting another`,
      )
    }
    const task = tasks.find((entry) => entry.text.toLowerCase().includes(needle.toLowerCase()))
    if (!task) fail(`no task matching "${needle}" in mission ${mission.id}`)
    if (task.status !== 'open') {
      fail(`task "${task.text}" is ${task.status}; task_start only starts an open task`)
    }
    task.status = 'in_progress'
    changes.push(`task_start="${task.text}"`)
  }

  if (input.task_stop !== undefined) {
    const needle = String(input.task_stop)
    if (needle.trim().length === 0) fail('task_stop must name the in-progress task text to stop')
    const tasks = /** @type {any[]} */ (mission.tasks)
    const running = inProgressTask(tasks)
    if (!running) fail(`mission ${mission.id} has no task in progress to stop`)
    if (!running.text.toLowerCase().includes(needle.toLowerCase())) {
      fail(
        `mission ${mission.id} has "${running.text}" in progress; task_stop "${needle}" names a different task`,
      )
    }
    running.status = 'open'
    changes.push(`task_stop="${running.text}"`)
  }
}
