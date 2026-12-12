// Pure mission lifecycle transition policy.
//
// app/mission.js supplies the loaded mission/state and persists the result;
// this module owns the authorization and transition rules and mutates only the
// in-memory mission draft it is given.
// @ts-check
import { TowerToolError } from '../errors.js'
import { abandonedEvent, completedEvent } from '../events.js'
import { pauseCauseError } from '../mission.js'
import { normalizeScope, scopesOverlap } from '../scope.js'
import { shapeFor } from '../shapes/index.js'
import { acceptanceRecord } from '../shapes/artifact.js'
import { isReviewerRole, isWorkerRole } from '../vocabulary.js'

/** @typedef {import('../../types/index.js').Mission} Mission */
/** @typedef {import('../../types/index.js').TowerState} TowerState */

/**
 * #219: the neighbour ids one widen deferred on this mission's behalf. It is a
 * persisted mission field, exactly like `deferred` itself; the shared Mission
 * declaration predates #219, so the widen code reaches it through this narrow
 * view rather than widening the public type for one flag.
 * @typedef {Mission & { deferralsCreated?: string[] }} WidenMission
 */

/**
 * @param {Mission} mission
 * @returns {WidenMission}
 */
function widenView(mission) {
  return /** @type {WidenMission} */ (/** @type {unknown} */ (mission))
}

/**
 * @param {string} message
 * @param {string} [code]
 * @returns {never}
 */
function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePauseCause(value) {
  const error = pauseCauseError(/** @type {string | null | undefined} */ (value))
  if (error) fail(error)
  return value === undefined || value === null || value === '' ? 'user' : /** @type {string} */ (value)
}

/**
 * Reject actor/input combinations a worker may not perform. The tower owns
 * status, scope, blockers, and pause metadata; a worker only reports work.
 * @param {Mission} mission
 * @param {{ name?: string, role?: string }} actor
 * @param {any} input
 * @returns {void}
 */
export function assertMissionActor(mission, actor, input) {
  const workerRequest = isWorkerRole(actor.role)
  if (isReviewerRole(actor.role)) {
    fail('only the tower or a worker may update a mission; reviewers submit tower_review', 'not-authorized')
  }
  if (workerRequest && mission.owner && mission.owner !== actor.name) {
    fail(`worker ${actor.name} does not own mission ${mission.id} (owner: ${mission.owner})`, 'not-authorized')
  }
  if (workerRequest) {
    if (input.status !== undefined) {
      fail('only the tower can change mission status directly; workers report completion with tower_complete', 'not-authorized')
    }
    if (input.scope !== undefined) fail('only the tower can change mission scope', 'not-authorized')
    if (input.clear_blockers === true) fail('only the tower can clear blockers', 'not-authorized')
    // `deferred` hides a mission from the widen overlap check, so it is an
    // ordering decision the tower owns even on the worker's own mission: a
    // worker must not take its mission out of the tower's gate (#205).
    if (input.deferred !== undefined) fail('only the tower can defer a mission', 'not-authorized')
    // #219: a widen decision can defer neighbours in the same call, so it is the
    // same tower-only ordering power as `deferred` itself.
    if (input.widen !== undefined) fail('only the tower can decide widen behaviour', 'not-authorized')
    if (input.pause_cause !== undefined || input.authorization !== undefined) {
      fail('only the tower can record pause/authorization metadata', 'not-authorized')
    }
    if (input.accept !== undefined) {
      // #159 D3: acceptance is a human decision recorded through the approval
      // channel the tower asks; a worker is never that channel.
      fail(
        'an artifact acceptance is a human decision recorded through the approval channel; a worker cannot accept',
        'acceptance-human-only',
      )
    }
  }
}

/**
 * Mark a mission blocked from a machine-derived failure (a merge or rebase
 * conflict). `blocked` is derived from open blockers, so the blocker is recorded
 * with the status in one write path; no caller assigns the status directly
 * (#149 W3). Repeating the same failure does not duplicate the blocker.
 * @param {Mission} mission
 * @param {string} blocker
 * @param {number} [now]
 * @returns {Mission}
 */
export function markBlocked(mission, blocker, now = Date.now()) {
  if (typeof blocker !== 'string' || blocker.trim().length === 0) fail('a blocker must be a non-empty string')
  const text = blocker.trim()
  const blockers = /** @type {string[]} */ (mission.blockers)
  if (!blockers.includes(text)) blockers.push(text)
  mission.status = 'blocked'
  // A blocker wins over a pause: the human cause is superseded by the failure.
  delete mission.pauseCause
  mission.updatedAt = now
  return mission
}

/**
 * Resolve blockers that a successful machine operation has cleared (a rebase
 * conflict that the retried rebase resolved). Blockers that do not match stay,
 * and the mission stays blocked while any remain — recovery is always "the
 * recorded blockers are gone", never a status assignment.
 * @param {Mission} mission
 * @param {(blocker: string) => boolean} matches
 * @param {number} [now]
 * @returns {boolean} whether any blocker was removed
 */
export function resolveBlockers(mission, matches, now = Date.now()) {
  const blockers = /** @type {string[]} */ (mission.blockers ?? [])
  const kept = blockers.filter((blocker) => !matches(blocker))
  if (kept.length === blockers.length) return false
  mission.blockers = kept
  if (kept.length === 0 && mission.status === 'blocked') mission.status = 'active'
  mission.updatedAt = now
  return true
}

/**
 * Admission shared by the recording path and the tool layer's pre-question
 * probe: only a shape whose gate is an acceptance may carry one, and only a
 * non-terminal mission with a branch has a tip to accept (#159 D3).
 * @param {Mission} mission
 * @param {ReturnType<typeof shapeFor>} shape
 * @returns {void}
 */
export function assertAcceptableMission(mission, shape) {
  if (!shape.fields.acceptance) {
    fail(`mission ${mission.id} is a ${shape.kind}: a human acceptance replaces the review only for an artifact mission`)
  }
  if (shape.isTerminal(mission.status)) {
    fail(`mission ${mission.id} is ${mission.status}; a terminal mission accepts no new tip`, 'invalid-transition')
  }
  if (!mission.worktree) {
    fail(`mission ${mission.id} has no branch yet; there is no committed tip to accept`, 'invalid-transition')
  }
}

/**
 * Record the human acceptance of an artifact mission's committed tip (#159 D3).
 *
 * The record is built by the artifact shape (`by` is always `human`; there is
 * no tool argument that could set it to anything else). This helper owns the
 * *when*: only a shape whose gate is an acceptance may carry one, only a
 * non-terminal mission with a branch has a tip to accept, and the caller (the
 * tower tool layer) is responsible for having asked the human through the
 * approval channel before the input reaches here.
 * @param {{ mission: Mission, shape: ReturnType<typeof shapeFor>, accept: unknown, now: number }} params
 * @returns {{ at: number, by: 'human', tip: string, artifacts: string[], note?: string }}
 */
export function recordAcceptance({ mission, shape, accept, now }) {
  assertAcceptableMission(mission, shape)
  if (accept === null || typeof accept !== 'object' || Array.isArray(accept)) {
    fail('accept must be the decision resolved from the human approval channel: {tip, note?}')
  }
  const decision = /** @type {{ tip?: string, note?: string }} */ (accept)
  return acceptanceRecord({ mission, tip: decision.tip, note: decision.note, now })
}

// #212: `completed` is a terminal task-list state even for a build (which may
// still return to active for reuse); a task list is never reopened by appending.
const TASK_LIST_TERMINAL_STATUSES = new Set(['completed', 'merged', 'abandoned'])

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
function normalizeTaskAdd(value, mission, statusBefore, statusAfter) {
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
 * The per-mission fields the single form accepts. A bulk item carries the same
 * fields plus `id`; human acceptance is intentionally excluded (it is one
 * approval round and stays on the single-mission form).
 */
const MISSION_UPDATE_FIELDS = [
  'status',
  'note',
  'blocker',
  'clear_blockers',
  'task_done',
  'task_drop',
  'task_drop_reason',
  'task_add',
  'task_start',
  'task_stop',
  'scope',
  'allowMissingScope',
  'deferred',
  'widen',
  'pause_cause',
  'authorization',
  'accept',
  'accept_note',
]

/**
 * #219: the widen modes. `refuse` is the pre-#219 behaviour (a conflicting
 * neighbour refuses the widen); `defer-conflicts` defers every conflicting
 * planned neighbour in the same call.
 */
const WIDEN_MODES = ['refuse', 'defer-conflicts']
const WIDEN_FIELDS = ['mode', 'restoreDeferrals', 'keepStatus']

/**
 * Fields that make sense for the `ids` shorthand, which is lifecycle-only.
 */
const IDS_SHORTHAND_FIELDS = ['status', 'note', 'blocker', 'clear_blockers', 'deferred', 'pause_cause', 'authorization']

/**
 * Normalize the optional `widen` object (#219). Only the single-mission form
 * carries it: deferring a neighbour is one ordering decision on one receiver.
 * @param {any} value
 * @returns {{ mode: string, restoreDeferrals: boolean, keepStatus: boolean } | null}
 */
function normalizeWiden(value) {
  if (value === undefined) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('tower_mission widen must be an object')
  }
  for (const key of Object.keys(value)) {
    if (!WIDEN_FIELDS.includes(key)) fail(`tower_mission widen: unknown field "${key}"`)
  }
  const mode = value.mode === undefined ? 'refuse' : value.mode
  if (typeof mode !== 'string' || !WIDEN_MODES.includes(mode)) {
    fail('tower_mission widen.mode must be "refuse" or "defer-conflicts"')
  }
  for (const key of ['restoreDeferrals', 'keepStatus']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') {
      fail(`tower_mission widen.${key} must be a boolean`)
    }
  }
  return { mode, restoreDeferrals: value.restoreDeferrals === true, keepStatus: value.keepStatus === true }
}

/**
 * @param {unknown} value
 * @param {string} where
 * @returns {string}
 */
function normalizeBulkId(value, where) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(`tower_mission ${where} requires id`)
  return value.trim()
}

/**
 * Normalize the optional bulk form of `tower_mission` (#216). Returns null for
 * the unchanged single-id form; otherwise `{ atomic, items }`, where each item
 * is `{ id, fields }`. Every item stays inside the single-form field set, so a
 * batch never becomes an unknown-field escape hatch.
 * @param {any} input
 * @returns {{ atomic: boolean, items: Array<{ id: string, fields: Record<string, any>, unverified?: { plannedEdit: boolean, scope: string[] } | null }> } | null}
 */
export function normalizeMissionBatch(input = {}) {
  const value = input ?? {}
  const hasMissions = value.missions !== undefined
  const hasIds = value.ids !== undefined
  const forms = [value.id !== undefined, hasMissions, hasIds].filter(Boolean).length
  if (forms > 1) fail('tower_mission accepts id, missions, or ids — not more than one')
  if (value.atomic !== undefined && typeof value.atomic !== 'boolean') fail('tower_mission atomic must be a boolean')
  const atomic = value.atomic === undefined ? true : value.atomic

  if (!hasMissions && !hasIds) {
    if (value.atomic !== undefined) fail('tower_mission atomic only applies to the bulk form; pass missions or ids')
    return null
  }

  if (hasIds) {
    if (!Array.isArray(value.ids) || value.ids.length === 0) fail('tower_mission ids must be an array with at least one item')
    const fields = {}
    for (const key of MISSION_UPDATE_FIELDS) {
      if (value[key] === undefined) continue
      if (key === 'accept' || key === 'accept_note') {
        fail('tower_mission accept is only available on the single-mission form')
      }
      if (!IDS_SHORTHAND_FIELDS.includes(key)) {
        fail(`tower_mission ids only applies lifecycle fields; use missions for ${key}`)
      }
      fields[key] = value[key]
    }
    if (Object.keys(fields).length === 0) fail('tower_mission requires at least one change')
    const items = value.ids.map((id, index) => ({ id: normalizeBulkId(id, `ids[${index}]`), fields: { ...fields } }))
    assertUniqueBatchIds(items)
    return { atomic, items }
  }

  if (!Array.isArray(value.missions) || value.missions.length === 0) {
    fail('tower_mission missions must be an array with at least one item')
  }
  const items = value.missions.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      fail(`tower_mission missions[${index}] must be an object`)
    }
    for (const key of Object.keys(item)) {
      if (key === 'id') continue
      if (key === 'accept' || key === 'accept_note') {
        fail('tower_mission accept is only available on the single-mission form')
      }
      // #219: deferring a neighbour is one ordering decision on one receiver;
      // a batch item never carries widen behaviour.
      if (key === 'widen') fail('tower_mission widen is only available on the single-mission form')
      if (!MISSION_UPDATE_FIELDS.includes(key)) fail(`tower_mission missions[${index}]: unknown field "${key}"`)
    }
    const id = normalizeBulkId(item.id, `missions[${index}]`)
    const fields = {}
    for (const key of MISSION_UPDATE_FIELDS) {
      if (item[key] !== undefined) fields[key] = item[key]
    }
    if (Object.keys(fields).length === 0) fail(`tower_mission missions[${index}] (${id}) requires at least one change`)
    return { id, fields }
  })
  assertUniqueBatchIds(items)
  return { atomic, items }
}

/**
 * @param {Array<{ id: string }>} items
 */
function assertUniqueBatchIds(items) {
  const seen = new Set()
  for (const item of items) {
    if (seen.has(item.id)) fail(`tower_mission bulk form lists duplicate mission id "${item.id}"`)
    seen.add(item.id)
  }
}

/**
 * #292: callers used to have to spell the actor as `{name, role}`, and a bare
 * `'tower'` failed with an authorization error that never said what shape was
 * wanted. Normalise the shape here, in the one place both the single and bulk
 * paths reach; authorization itself is unchanged.
 * @param {unknown} actor
 * @returns {{ name?: string, role?: string, [key: string]: any } | undefined}
 */
export function normalizeActor(actor) {
  if (actor === undefined || actor === null) return undefined
  if (typeof actor === 'string') {
    if (actor === 'tower') return { name: 'tower', role: 'tower' }
    fail(`actor must be {name, role} (or the string "tower"); got ${JSON.stringify(actor)}`)
  }
  if (typeof actor === 'object' && !Array.isArray(actor)) {
    return /** @type {{ name?: string, role?: string }} */ (actor)
  }
  fail(`actor must be {name, role} (or the string "tower"); got ${JSON.stringify(actor)}`)
}

/**
 * Apply one validated `tower_mission` patch to the mission draft and return
 * the human-readable change list used by the activity log plus the domain
 * events the transition describes.
 * @param {{ mission: Mission, state: TowerState, input: any, config: any }} params
 * @returns {{ state: Mission, changes: string[], events: Array<{ type: string, missionId: string }>,
 *   widen: { mode: string, deferred: string[], restored: string[], statusKept: boolean } | null }}
 */
export function applyMissionUpdate({ mission, state, input, config }) {
  const actor = normalizeActor(input.actor) ?? { name: 'tower', role: 'tower' }
  assertMissionActor(mission, actor, input)
  if (input.pause_cause !== undefined && input.status !== 'paused') {
    fail('pause_cause is only valid together with status "paused"')
  }
  if (input.status === 'abandoned' && (typeof input.note !== 'string' || input.note.trim().length === 0)) {
    fail('abandoning a mission requires a non-empty note (reason)')
  }
  /** @type {string[]} */
  const changes = []
  /** @type {Array<{ type: string, missionId: string }>} */
  const events = []
  // A planned mission that starts in the same patch as its scope edit still
  // edits a fence; capture the status before any transition can move it.
  const statusBefore = mission.status
  const taskAdd = input.task_add === undefined ? [] : normalizeTaskAdd(input.task_add, mission, statusBefore, input.status)

  const shape = shapeFor(mission.kind)
  // #205: a planned or active mission that owns paths (build or artifact) can
  // step out of the widen overlap check without losing its scope.
  // `deferred=false` clears the flag; a terminal mission keeps no say in any
  // later decision.
  if (input.deferred !== undefined) {
    if (typeof input.deferred !== 'boolean') fail('deferred must be a boolean')
    const statusAfter = input.status ?? mission.status
    if (!shape.reach.ownsPaths) {
      // A pathless shape (survey) cannot widen at all, so its refusal must name
      // that reason instead of claiming its status is not "planned" (F99).
      fail(`a ${shape.kind} owns no paths and cannot be deferred`)
    }
    if (!['planned', 'active'].includes(statusAfter)) {
      fail(`deferred is only valid for planned or active missions, not ${statusAfter}`)
    }
    if (input.deferred) {
      mission.deferred = true
      changes.push('deferred=true')
    } else {
      delete mission.deferred
      changes.push('deferred=false')
    }
  }
  // W3: `blocked` is derived state, `paused` is a deliberate stop. Clearing the
  // blockers is what resumes a blocked mission, so it is applied before any
  // status patch: `{clear_blockers:true,status:"active"}` and
  // `{clear_blockers:true,status:"completed"}` both describe one coherent step.
  if (input.clear_blockers === true) {
    if ((mission.blockers ?? []).length > 0) {
      mission.blockers = []
      changes.push('blockers cleared')
    }
    if (mission.status === 'blocked') {
      mission.status = 'active'
      changes.push('status=active (blocked until the blockers were cleared)')
    }
  }
  if (input.status !== undefined) {
    if (typeof input.status !== 'string' || !shape.statuses.includes(input.status)) {
      fail(`unknown mission status "${input.status}" for a ${shape.kind} mission`)
    }
    if (input.status === 'merged') {
      fail('merged is recorded only by tower_merge, not by a generic mission patch', 'invalid-transition')
    }
    if (input.status === 'blocked') {
      fail(
        'blocked is derived from open blockers: record blocker:"..." instead of setting status "blocked"',
        'invalid-transition',
      )
    }
    const openBlockers = mission.blockers ?? []
    if (mission.status === 'blocked' && input.status !== 'abandoned') {
      // A blocked mission is resumed by clearing its blockers, never by a
      // status patch that skips the blocker record (#149 W3).
      fail(
        `mission ${mission.id} is blocked (${openBlockers.join('; ')}); clear_blockers resumes it — it cannot move to ${input.status} directly`,
        'invalid-transition',
      )
    }
    if (openBlockers.length > 0 && ['active', 'completed', 'paused'].includes(input.status)) {
      fail(
        `mission ${mission.id} has open blockers (${openBlockers.join('; ')}); clear_blockers resumes it — do not move it to ${input.status}`,
        'invalid-transition',
      )
    }
    // A status patch is a real move: the target must differ and be a legal edge.
    // `paused` is re-entered only from a different status (a pause cause is
    // meaningful when the pause begins, not as an in-place metadata edit).
    // `{clear_blockers:true,status:"active"}` is one coherent resume step: the
    // clear already moved the mission, so the redundant patch is not a second
    // transition.
    const redundantResume =
      input.clear_blockers === true && input.status === 'active' && mission.status === 'active'
    if (!redundantResume) {
      if (!shape.canTransition(mission.status, input.status)) {
        fail(`mission ${mission.id} cannot move from ${mission.status} to ${input.status}`, 'invalid-transition')
      }
      // #268: completion is not a place to leave a running position. The
      // tower_complete gate refuses the same state, so a direct status patch
      // must not route around it (a completed build keeps its task list).
      if (input.status === 'completed') {
        const running = inProgressTask(mission.tasks)
        if (running) {
          fail(
            `mission ${mission.id} has a task in progress ("${running.text}"); finish it with task_done, or task_stop it back to open, then complete`,
            'invalid-transition',
          )
        }
      }
      if (input.status === 'paused') {
        if (mission.status === 'planned' && input.pause_cause === undefined) {
          fail('pausing a planned mission requires an explicit pause_cause', 'invalid-argument')
        }
        mission.pauseCause = normalizePauseCause(input.pause_cause)
      }
      if (mission.status === 'paused' && input.status === 'planned') {
        // Returning to planning is a planning decision, not a resume: the
        // pause is over, so its cause no longer describes the mission and no
        // authorization reference is needed.
        delete mission.pauseCause
      }
      if (mission.status === 'paused' && input.status === 'active') {
        const requireAuthorization = config.mode.requireResumeAuthorization === true
        if (requireAuthorization && (mission.pauseCause ?? 'user') === 'user') {
          if (typeof input.authorization !== 'string' || input.authorization.trim().length === 0) {
            fail('resuming a user-paused mission requires a non-empty authorization reference')
          }
        }
        if (typeof input.authorization === 'string' && input.authorization.trim()) {
          mission.authorizationRef = input.authorization.trim()
        }
      }
      mission.status = input.status
      changes.push(`status=${input.status}`)
      if (input.status === 'completed') events.push(completedEvent(mission))
      if (input.status === 'abandoned') events.push(abandonedEvent(mission))
      // #268: a paused or abandoned mission gives its running task back. The
      // position describes work a live worker is doing; a stopped mission has
      // none, so returning the task to open is part of the same state write.
      if (input.status === 'paused' || input.status === 'abandoned') {
        const running = inProgressTask(mission.tasks)
        if (running) {
          running.status = 'open'
          changes.push(`task_open="${running.text}"`)
        }
      }
    }
  }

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

  if (input.blocker !== undefined) {
    if (typeof input.blocker !== 'string' || input.blocker.trim().length === 0) {
      fail('blocker must be a non-empty string')
    }
    if (shape.isTerminal(mission.status)) {
      fail(`mission ${mission.id} is ${mission.status}; a blocker cannot reopen a terminal mission`)
    }
    const blockers = /** @type {string[]} */ (mission.blockers)
    blockers.push(input.blocker.trim())
    // W3: a blocker always wins over a pause; the paused cause is superseded and
    // the mission is blocked until the blockers are cleared.
    if (mission.status !== 'blocked') {
      if (!shape.canTransition(mission.status, 'blocked')) {
        fail(`mission ${mission.id} cannot move from ${mission.status} to blocked`, 'invalid-transition')
      }
      if (mission.status === 'paused') delete mission.pauseCause
      mission.status = 'blocked'
    }
    changes.push('blocker added')
  }

  if (input.note !== undefined) {
    if (typeof input.note !== 'string' || input.note.trim().length === 0) {
      fail('note must be a non-empty string')
    }
    const notes = /** @type {string[]} */ (mission.notes)
    notes.push(input.note.trim())
    changes.push('note added')
  }

  if (input.accept !== undefined) {
    const record = recordAcceptance({ mission, shape, accept: input.accept, now: Date.now() })
    mission.acceptance = record
    changes.push(
      `human acceptance recorded at ${record.tip.slice(0, 7)} (${record.artifacts.length} declared artifact(s))`,
    )
  }

  // #219: one call decides how a widen treats its conflicting neighbours. The
  // whole plan is validated before the first mutation, so a refused widen
  // leaves the draft exactly as it found it.
  const widen = normalizeWiden(input.widen)
  const receiver = widenView(mission)
  if (widen && input.scope === undefined && !widen.restoreDeferrals) {
    fail('tower_mission widen requires scope or widen.restoreDeferrals')
  }
  /** @type {string[]} */
  const restoreIds = []
  if (widen?.restoreDeferrals) {
    const recorded = receiver.deferralsCreated
    if (!Array.isArray(recorded) || recorded.length === 0) {
      fail(`mission ${mission.id} has no deferred neighbours recorded to restore`)
    }
    restoreIds.push(...recorded)
  }
  const scopePatch = input.scope === undefined
    ? null
    : planScopePatch({ mission, state, input, shape, statusBefore, widen, restoring: new Set(restoreIds) })

  // Only now, with every check passed, do the mutations land. A deferral this
  // mission recorded is cleared; a neighbour whose flag is already gone is
  // simply no longer recorded, and one a human deferred by hand keeps its flag.
  if (restoreIds.length > 0) {
    for (const id of restoreIds) {
      const other = state.missions.find((entry) => entry.id === id)
      if (other && other.deferred === true) delete other.deferred
    }
    delete receiver.deferralsCreated
    changes.push(`restored ${restoreIds.length} deferral(s): ${restoreIds.join(', ')}`)
  }

  let widenStatusKept = false
  if (scopePatch) {
    for (const id of scopePatch.deferred) {
      const other = state.missions.find((entry) => entry.id === id)
      if (other) other.deferred = true
    }
    if (scopePatch.deferred.length > 0) {
      const recorded = Array.isArray(receiver.deferralsCreated) ? [...receiver.deferralsCreated] : []
      receiver.deferralsCreated = [...new Set([...recorded, ...scopePatch.deferred])]
      changes.push(`deferred conflicting planned neighbour(s): ${scopePatch.deferred.join(', ')}`)
    }
    mission.scope = scopePatch.scope
    mission.scopeGeneration = (mission.scopeGeneration ?? 1) + 1
    widenStatusKept = scopePatch.statusKept
    if (!scopePatch.plannedEdit && !widenStatusKept) mission.status = 'active'
    changes.push(scopePatch.plannedEdit ? 'scope edited' : 'scope widened')
  }

  if (changes.length === 0) fail('tower_mission requires at least one change')
  const widenOutcome = widen
    ? {
        mode: widen.mode,
        deferred: scopePatch?.deferred ?? [],
        restored: restoreIds,
        statusKept: widenStatusKept,
      }
    : null
  return { state: mission, changes, events, widen: widenOutcome }
}

/**
 * Validate a scope patch without mutating anything (#219). The overlap check
 * compares against every path-owning neighbour that is neither paused nor
 * deferred, and the returned plan names the neighbours `defer-conflicts` may
 * defer once the caller's patch is known to be legal.
 * @param {{ mission: any, state: any, input: any, shape: any, statusBefore: string,
 *   widen: { mode: string, restoreDeferrals: boolean, keepStatus: boolean } | null,
 *   restoring: Set<string> }} params
 * @returns {{ scope: string[], deferred: string[], plannedEdit: boolean, statusKept: boolean }}
 */
function planScopePatch({ mission, state, input, shape, statusBefore, widen, restoring }) {
  if (!shape.reach.ownsPaths) {
    fail(`mission ${mission.id} is a ${shape.kind}: it reads a commit and does not own scope`)
  }
  // A planned mission edits its fence while it is still being planned; that is
  // not a widen and must not start the mission. A patch that also moves it to
  // active edits that same fence: both statuses keep the planned-edit
  // semantics. Active and completed missions keep the widening semantics.
  const plannedEdit = statusBefore === 'planned' && ['planned', 'active'].includes(mission.status)
  if (!plannedEdit && !['active', 'completed'].includes(mission.status)) {
    fail(`scope can only be edited for planned, widened for active or completed missions, not ${mission.status}`)
  }
  const scope = normalizeScope(input.scope)
  const others = state.missions.filter((entry) => {
    if (entry.id === mission.id) return false
    // #205: a paused mission is stopped and a deferred mission has stepped out
    // of the ordering; neither can fence a widen until it moves again. A
    // neighbour this same call restores is still a fence.
    if (entry.deferred === true && !restoring.has(entry.id)) return false
    if (entry.status === 'paused') return false
    const other = shapeFor(entry.kind)
    return other.reach.ownsPaths && !other.isTerminal(entry.status)
  })
  const caseInsensitive = state.caseInsensitive === true
  const conflicts = others.filter((other) => scopesOverlap(scope, other.scope, { caseInsensitive }))
  const describe = (/** @type {any} */ other) => `${other.id}: ${other.status} ${shapeFor(other.kind).kind}`
  // #219: a widen used to fail on the first conflict and leave the caller to
  // choreograph the neighbours by hand (defer, widen, restore). `defer-conflicts`
  // does that in one call; `refuse` still refuses, now naming every conflicting
  // neighbour with its status and kind so one round trip is enough to decide.
  if (widen?.mode === 'defer-conflicts') {
    const stranded = conflicts.filter((other) => other.status !== 'planned')
    if (stranded.length > 0) {
      // Only a planned neighbour may be deferred: an active or blocked one has
      // work in flight and a deferral would strand it.
      const inFlight = stranded.filter((other) => ['active', 'blocked'].includes(other.status))
      if (inFlight.length > 0) {
        fail(
          `a deferral would strand in-flight work: ${inFlight
            .map(describe)
            .join(', ')}; only a planned neighbour can be deferred`,
        )
      }
      fail(`only a planned neighbour can be deferred: ${stranded.map(describe).join(', ')}`)
    }
    return {
      scope,
      deferred: conflicts.map((other) => other.id),
      plannedEdit,
      // `keepStatus` leaves a started mission as it is, so a completed mission
      // stays completed and its reviewer can spawn without a status patch.
      statusKept: widen.keepStatus === true && !plannedEdit,
    }
  }
  if (conflicts.length > 0) {
    const them = conflicts.length === 1 ? 'it' : 'them'
    fail(
      `widened scope overlaps mission ${conflicts
        .map((other) => other.id)
        .join(', ')}; retire ${them}, pause ${them}, mark ${them} deferred, or add an explicit ordering (${conflicts
        .map(describe)
        .join(', ')})`,
    )
  }
  return { scope, deferred: [], plannedEdit, statusKept: widen?.keepStatus === true && !plannedEdit }
}
