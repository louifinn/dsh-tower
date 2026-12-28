// Pure shared vocabulary (#56 P5): every status/type/action enum used by the
// tool contracts and handlers. Keeping one canonical value set here lets
// tools/** import constants/predicates instead of spelling literals.
// No fs, git, or config.
// @ts-check

import {
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  FINDING_TYPES,
  MERGE_VERDICTS,
  MISSION_STATUSES,
  PAUSE_CAUSES,
} from './mission.js'
import { ROSTER_INACTIVE_STATES } from './roster.js'
import { SHAPE_KINDS } from './shapes/index.js'

export {
  FINDING_SEVERITIES,
  FINDING_STATUSES,
  FINDING_TYPES,
  MERGE_VERDICTS,
  MISSION_STATUSES,
  PAUSE_CAUSES,
  ROSTER_INACTIVE_STATES,
}

// Mission inputs accepted by tower_plan: the registry's kinds, in order.
/** @type {readonly string[]} */
export const MISSION_KINDS = SHAPE_KINDS
/** @type {readonly string[]} */
export const REVIEW_POLICIES = ['required-clean', 'none']

// #251: pending widen requests on a mission. The bounded history and status
// vocabulary live here so contracts, semantics and the pure request policy
// share one declaration (no new error/blocker codes or config keys).
/** @type {readonly string[]} */
export const WIDEN_REQUEST_STATUSES = Object.freeze(['pending', 'approved', 'declined'])
/** @type {readonly string[]} */
export const WIDEN_REQUEST_ROLES = Object.freeze(['worker', 'reviewer'])
/** @type {readonly string[]} */
export const WIDEN_RESOLVE_MODES = Object.freeze(['defer-conflicts', 'refuse'])
/** @type {readonly string[]} */
export const WIDEN_RESOLVE_STATUSES = Object.freeze(['keepStatus'])
/** Maximum request records kept per mission; resolved records are pruned first. */
export const WIDEN_REQUEST_LIMIT = 50

/**
 * #264: `tower_spawn` context and environment vocabularies. `fresh` is the
 * default and preserves the historical spawn; `worker:<roster-name>` names a
 * stopped Tower-owned worker. `tower` (ADR 0019 Phase 2) starts a new worker
 * with a bounded Tower-authored summary supplied as `instructions`; it never
 * forks or reads a transcript and never reuses a child environment.
 */
export const SPAWN_CONTEXT = Object.freeze({
  fresh: 'fresh',
  tower: 'tower',
  workerPrefix: 'worker:',
})
/** #264 Phase 2: maximum length (Unicode code points) of a context:"tower" summary. */
export const TOWER_SUMMARY_MAX_CHARS = 8000
/** Recorded on roster/attempt rows: the bounded summary was authored by the Tower caller. */
export const TOWER_SUMMARY_SOURCE = 'tower'
/** @type {readonly string[]} */
export const SPAWN_ENVIRONMENTS = Object.freeze(['auto', 'reuse', 'recreate'])
/** Recorded on the attempt/roster row: which environment branch was taken. */
export const SPAWN_ENVIRONMENT = Object.freeze({
  fresh: 'fresh',
  reused: 'reused',
  recreated: 'recreated',
})
/** @type {readonly string[]} */
export const ATTEMPT_ENVIRONMENTS = Object.freeze(['fresh', 'reused', 'recreated'])
/** Caller-supplied idempotency token for tower_spawn attemptId. */
export const ATTEMPT_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
export const ATTEMPT_TOKEN_MAX = 120
/** Checkpoint capture sources recorded for provenance. */
export const CHECKPOINT_SOURCES = Object.freeze(['explicit', 'task_done'])

// Roster actors (the caller resolved by actorFor) and createable agent roles.
// One definition lives in domain/roles.js so roster/vocabulary have no cycle.
import { ROLE } from './roles.js'
export {
  ACTOR_ROLES,
  DEFAULT_ROLE,
  ROLE,
  ROLES,
  isReviewerRole,
  isTowerRole,
  isUnknownRole,
  isWorkerRole,
} from './roles.js'

// Inbox recipients: a roster name, the tower, or a broadcast.
export const RECIPIENT = Object.freeze({ tower: ROLE.tower, all: 'all' })

/** @param {string | null | undefined} to */
export function isTowerRecipient(to) {
  return to === RECIPIENT.tower
}

/** @param {string | null | undefined} to */
export function isBroadcast(to) {
  return to === RECIPIENT.all
}

// Action discriminators for the repository tools.
export const BATCH_ACTION = Object.freeze({
  create: 'create',
  status: 'status',
  close: 'close',
  abandon: 'abandon',
})
/** @type {readonly string[]} */
export const BATCH_ACTIONS = Object.freeze(Object.values(BATCH_ACTION))

export const RECOVERY_ACTION = Object.freeze({
  status: 'status',
  clearStaleLock: 'clear-stale-lock',
  clearWorkspaceLock: 'clear-workspace-lock',
})
/** @type {readonly string[]} */
export const RECOVERY_ACTIONS = Object.freeze(Object.values(RECOVERY_ACTION))
export const RECOVERY_CONFIRM = 'CLEAR_STALE_LOCK'
export const RECOVERY_CONFIRM_WORKSPACE_LOCK = 'CLEAR_WORKSPACE_LOCK'

export const LEASE_ACTION = Object.freeze({ acquire: 'acquire', release: 'release', status: 'status' })
/** @type {readonly string[]} */
export const LEASE_ACTIONS = Object.freeze(Object.values(LEASE_ACTION))

export const LEGACY_MAP_ACTION = Object.freeze({ map: 'map', status: 'status' })
/** @type {readonly string[]} */
export const LEGACY_MAP_ACTIONS = Object.freeze(Object.values(LEGACY_MAP_ACTION))

export const STATUS_FORMAT = Object.freeze({ json: 'json', markdown: 'markdown' })
/** @type {readonly string[]} */
export const STATUS_FORMATS = Object.freeze(Object.values(STATUS_FORMAT))

/** #282: review findings are structured and closed explicitly. */
export const REVIEW_FINDING_SEVERITY = Object.freeze({ p1: 'p1', p2: 'p2', p3: 'p3' })
/** @type {readonly string[]} */
export const REVIEW_FINDING_SEVERITIES = Object.freeze(Object.values(REVIEW_FINDING_SEVERITY))
export const REVIEW_FINDING_STATUS = Object.freeze({ open: 'open', fixed: 'fixed', wontfix: 'wontfix' })
/** @type {readonly string[]} */
export const REVIEW_FINDING_STATUSES = Object.freeze(Object.values(REVIEW_FINDING_STATUS))

/** #163 Phase 3: the read-only views served by `tower_inspect`; #406 adds cleanup. */
export const INSPECT_VIEW = Object.freeze({
  status: 'status',
  roster: 'roster',
  diff: 'diff',
  preflight: 'preflight',
  findings: 'findings',
  doctor: 'doctor',
  cleanup: 'cleanup',
})
/** @type {readonly string[]} */
export const INSPECT_VIEWS = Object.freeze(Object.values(INSPECT_VIEW))

/**
 * #420: the explicit escape hatch for declared read views intentionally not
 * reachable by any model-facing caller through the production `tower_script`
 * facade. Every entry must name a declared `INSPECT_VIEWS` member and carry a
 * non-empty rationale; `inspectViewSurface` (domain/facade/input.js) and the
 * benchmark coverage contract validate both and fail closed on stale, unknown,
 * duplicate or reachable entries. Empty today: every declared view routes
 * through a public read facade method. This declaration is the ONLY exemption
 * benchmark coverage accepts for a declared view without a measured row; an
 * N/A list can never exempt one.
 * @type {readonly { view: string, reason: string }[]}
 */
export const INTERNAL_ONLY_INSPECT_VIEWS = Object.freeze([])

/** #163 Phase 4: same-resource operations on the merged tools. */
export const INIT_OP = Object.freeze({ init: 'init', adopt: 'adopt' })
/** @type {readonly string[]} */
export const INIT_OPS = Object.freeze(Object.values(INIT_OP))
export const FINDING_OP = Object.freeze({ report: 'report', list: 'list', update: 'update' })
/** @type {readonly string[]} */
export const FINDING_OPS = Object.freeze(Object.values(FINDING_OP))
export const IMPORT_OP = Object.freeze({ snapshot: 'snapshot', map: 'map' })
/** @type {{ spawn: string, takeover: string }} */
export const SPAWN_OP = Object.freeze({ spawn: 'spawn', takeover: 'takeover' })
/** @type {readonly string[]} */
export const SPAWN_OPS = Object.freeze(Object.values(SPAWN_OP))
/** @type {readonly string[]} */
export const IMPORT_OPS = Object.freeze(Object.values(IMPORT_OP))

/** @param {string | null | undefined} format */
export function isMarkdownFormat(format) {
  return format === STATUS_FORMAT.markdown
}

// Finding filters extend the lifecycle statuses with the read-only "all".
export const FINDING_FILTER_ALL = 'all'
/** @type {readonly string[]} */
export const FINDING_FILTER_STATUSES = Object.freeze([...FINDING_STATUSES, FINDING_FILTER_ALL])

// Test admission modes read from config by tower_spawn/tower_complete.
export const TESTS_ADMISSION = Object.freeze({ off: 'off', spawn: 'spawn', complete: 'complete' })
/** @type {readonly string[]} */
export const TESTS_ADMISSIONS = Object.freeze(Object.values(TESTS_ADMISSION))

/** @param {string | null | undefined} admission */
export function isSpawnAdmission(admission) {
  return admission === TESTS_ADMISSION.spawn
}

/** @param {string | null | undefined} admission */
export function isCompleteAdmission(admission) {
  return admission === TESTS_ADMISSION.complete
}

// Roster row states and observed catalog activity.
export const ROSTER_STATE = Object.freeze({
  reserved: 'reserved',
  active: 'active',
  inactive: 'inactive',
  retired: 'retired',
  failed: 'failed',
  interrupted: 'interrupted',
  missing: 'missing',
  stale: 'stale',
})
export const ROSTER_STATES = Object.freeze([...ROSTER_INACTIVE_STATES, ROSTER_STATE.reserved, ROSTER_STATE.active])
/**
 * True only for a state in `ROSTER_STATES`. Every roster write goes through
 * `setRosterState` (domain/collab/roster.js), which asks this function before it
 * stores anything, so a state vocabulary drift cannot reach `state.json`.
 * @param {unknown} state
 * @returns {state is string}
 */
export function isRosterState(state) {
  return typeof state === 'string' && ROSTER_STATES.includes(state)
}
/** States treated as gone by roster reporting, excluding "inactive". */
export const ROSTER_GONE_STATES = Object.freeze([
  ROSTER_STATE.retired,
  ROSTER_STATE.failed,
  ROSTER_STATE.interrupted,
  ROSTER_STATE.missing,
  ROSTER_STATE.stale,
])
export const ROSTER_ACTIVITY = Object.freeze({
  running: 'running',
  inactive: 'inactive',
  missing: 'missing',
  unknown: 'unknown',
})
export const PARENT_STATUS_OK = 'ok'

// #287: one verdict language for every dispatch decision. `quiet` exists so a
// working child whose catalog read was empty is never mistaken for a dead one:
// the M212 lesson is that evidence of life beats a Tower-written row state, and
// the #241/F73 lesson is that absence of evidence is not evidence of absence.
export const LIVENESS_VERDICT = Object.freeze({
  live: 'live',
  quiet: 'quiet',
  gone: 'gone',
  unknown: 'unknown',
})
/** @type {readonly string[]} */
export const LIVENESS_VERDICTS = Object.freeze(Object.values(LIVENESS_VERDICT))
/**
 * What the subagent catalog itself could answer: `present` (listed), `absent`
 * (an authoritative read that did not list the agent), `unreadable` (the read
 * was missing, failed or not authoritative), `unknown` (no read was attempted).
 */
export const LIVENESS_CATALOG = Object.freeze({
  present: 'present',
  absent: 'absent',
  unreadable: 'unreadable',
  unknown: 'unknown',
})
/** @type {readonly string[]} */
export const LIVENESS_CATALOGS = Object.freeze(Object.values(LIVENESS_CATALOG))

/**
 * @param {unknown} verdict
 * @returns {verdict is string}
 */
export function isLivenessVerdict(verdict) {
  return typeof verdict === 'string' && LIVENESS_VERDICTS.includes(verdict)
}

/**
 * @param {unknown} catalog
 * @returns {catalog is string}
 */
export function isLivenessCatalog(catalog) {
  return typeof catalog === 'string' && LIVENESS_CATALOGS.includes(catalog)
}

/** @param {string | null | undefined} state */
export function isReservedState(state) {
  return state === ROSTER_STATE.reserved
}

/** @param {string | null | undefined} activity */
export function isRunningActivity(activity) {
  return activity === ROSTER_ACTIVITY.running
}

// Spawn completion outcomes recorded in the roster.
export const SPAWN_OUTCOME = Object.freeze({ failed: 'failed', inactive: 'inactive' })
export const STOP_REASON = Object.freeze({ completed: 'completed' })

// #265: every way an attempt can end. `report` is the ordinary ending (the
// child reported back, whether or not the work succeeded); `interrupted` is
// written only by a deliberate tower_interrupt; `unknown` records that an
// ending was observed without a classifiable cause and is NEVER terminal — the
// next authoritative observation must resolve it to one of the other members
// (the #241 lesson: never store a non-state in a state field).
export const DEATH_CAUSE = Object.freeze({
  report: 'report',
  crash: 'crash',
  quota: 'quota',
  timeout: 'timeout',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
  provider: 'provider',
  unknown: 'unknown',
})
/** @type {readonly string[]} */
export const DEATH_CAUSES = Object.freeze(Object.values(DEATH_CAUSE))
/** Every cause that may close an attempt. `unknown` is deliberately absent. */
/** @type {readonly string[]} */
export const TERMINAL_DEATH_CAUSES = Object.freeze(
  DEATH_CAUSES.filter((cause) => cause !== DEATH_CAUSE.unknown),
)
// #287/R248: doctor must not call an ordinary ending a death. Unexpected causes
// are the ones where the child disappeared without reporting back; stopped
// causes ended the attempt through a normal stop path.
/** @type {readonly string[]} */
export const UNEXPECTED_DEATH_CAUSES = Object.freeze([
  DEATH_CAUSE.crash,
  DEATH_CAUSE.timeout,
  DEATH_CAUSE.quota,
  DEATH_CAUSE.provider,
])
/** @type {readonly string[]} */
export const STOPPED_DEATH_CAUSES = Object.freeze([
  DEATH_CAUSE.report,
  DEATH_CAUSE.cancelled,
  DEATH_CAUSE.interrupted,
])

/** @param {unknown} cause */
export function isDeathCause(cause) {
  return typeof cause === 'string' && DEATH_CAUSES.includes(cause)
}

/** @param {unknown} cause */
export function isTerminalDeathCause(cause) {
  return typeof cause === 'string' && TERMINAL_DEATH_CAUSES.includes(cause)
}

/**
 * #333: one wording for every classified attempt ending, shared by the tower
 * notification subject and the activity line so the two can never drift. A
 * `report` is the ordinary ending and is never called a death; a deliberate
 * `interrupted` stop says so plainly; every other terminal cause really is a
 * death and keeps the `died: <cause>` template.
 * @param {string} cause a terminal DEATH_CAUSE
 * @returns {string} e.g. `ended: report`, `interrupted`, `died: crash`
 */
export function attemptEndingWording(cause) {
  if (cause === DEATH_CAUSE.report) return 'ended: report'
  if (cause === DEATH_CAUSE.interrupted) return 'interrupted'
  return `died: ${cause}`
}

/**
 * #333: the ordinary ending is a `report` that leaves the roster row healthy
 * and terminal (`inactive`). That ending is recorded in the attempt ledger but
 * is not a death the tower has to triage. Any other cause, a report that left a
 * non-inactive row, or a report with no row at all is abnormal and keeps its
 * notification.
 * @param {unknown} cause
 * @param {unknown} rosterState
 * @returns {boolean}
 */
export function isOrdinaryAttemptEnding(cause, rosterState) {
  return cause === DEATH_CAUSE.report && rosterState === ROSTER_STATE.inactive
}

// Attempt lifecycle (#265): a record stays `started` until a terminal cause
// closes it. `started` is the durability guarantee written before activation.
export const ATTEMPT_STATE = Object.freeze({ started: 'started', ended: 'ended' })
/** @type {readonly string[]} */
export const ATTEMPT_STATES = Object.freeze(Object.values(ATTEMPT_STATE))

/** @param {string | null | undefined} reason */
export function isCompletedStopReason(reason) {
  return reason === STOP_REASON.completed
}

// Doctor check severities.
export const DOCTOR_STATUS = Object.freeze({ pass: 'pass', warn: 'warn', fail: 'fail' })

// #188/#189: the stance Tower records for a non-Tower capability that can
// orchestrate agents or land changes. "deny" is never the default because Tower
// does not replace the capability; "warn+allow" reports it and leaves it
// working; "compatibility" means Tower supports the combination; and
// "deployment-config" means the decision lives outside the repository.
export const CAPABILITY_STANCE = Object.freeze({
  deny: 'deny',
  warnAllow: 'warn+allow',
  compatibility: 'compatibility',
  deploymentConfig: 'deployment-config',
})
export const CAPABILITY_STANCES = Object.freeze(Object.values(CAPABILITY_STANCE))

/**
 * #215: one message for both the fail-closed plan/spawn check and the status
 * warning. It names the recorded base, the actual HEAD label, and the two ways
 * out: check the base out, or reanchor while nothing is in flight.
 * @param {{ base: string, head: string, detached?: boolean, action?: string }} params
 * @returns {string}
 */
export function baseMismatchMessage({ base, head, detached = false, action = 'this operation' }) {
  const current = detached ? `HEAD is detached at ${head}` : `the checked-out branch is "${head}"`
  const reanchorBase = detached ? '<branch>' : head
  return `${action} refuses because ${current} but state.base is "${base}"; check out "${base}" (git checkout "${base}") or run tower.repo.init({ base: "${reanchorBase}", reanchor: true }) inside tower_script to move the base (allowed only when no mission is in flight)`
}
