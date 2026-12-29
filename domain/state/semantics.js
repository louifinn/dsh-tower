// State semantics that a structural schema cannot express: uniqueness,
// status vocabularies, review exemption and per-kind mission fields (#149).
// @ts-check
import { FINDING_STATUSES, MERGE_VERDICTS, REVIEW_STATUS_RE } from '../mission.js'
import { BATCH_STATUSES } from '../batch.js'
import { TowerToolError } from '../errors.js'
import { TASK_STATUSES } from '../missions/lifecycle.js'
import { initAuthorizationProblem } from '../authorization.js'
import { ROSTER_INACTIVE_STATES } from '../roster.js'
import { isShapeKind, shapeFor } from '../shapes/index.js'
import { isAcceptanceRecord } from '../shapes/artifact.js'
import { jobLedgerError } from '../jobs.js'
import { automaticEventLedgerError } from '../automatic-events.js'
import {
  ATTEMPT_STATES,
  WIDEN_REQUEST_LIMIT,
  WIDEN_REQUEST_ROLES,
  WIDEN_REQUEST_STATUSES,
  isTerminalDeathCause,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_FINDING_STATUSES,
} from '../vocabulary.js'
import { checkpointListProblem } from '../missions/checkpoints.js'
import { reviewBindingFieldsError } from '../plan/evidence.js'
import { attemptProvenanceProblem, attemptTokenIndexProblem, rosterContextProblem } from './attempt-provenance.js'
import {
  TURN_OUTCOMES,
  TURN_REASONS,
  WORKTREE_LINK_NUMBER_FIELDS,
  WORKTREE_LINK_STRING_FIELDS,
  WORKTREE_NUMBER_FIELDS,
  WORKTREE_STRING_FIELDS,
} from './schema.js'

/** @typedef {import('../../types/index.js').TowerState} TowerState */

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  throw new TowerToolError('state-corrupt', message)
}

/**
 * A build mission may carry a worktree/branch/merge projection; a survey may
 * not, and carries the read fingerprint instead. The shape declares which
 * dimensions its document owns, so this module never compares kinds.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {void}
 */
function assertMissionShapeFields(mission, where) {
  if (!isShapeKind(mission.kind)) {
    fail(`mission ${mission.id} has unknown kind ${String(mission.kind)}${where}`)
  }
  const shape = shapeFor(mission.kind)
  if (!shape.fields.worktree) {
    if (mission.worktree !== undefined && mission.worktree !== null) {
      fail(`mission ${mission.id} is a ${shape.kind} and may not have a worktree record${where}`)
    }
    for (const key of ['branch', 'baseCommit', 'mergedCommit', 'mergedAt']) {
      if (mission[key] !== undefined && mission[key] !== null) {
        fail(`mission ${mission.id} is a ${shape.kind} and may not have ${key}${where}`)
      }
    }
  }
  if (shape.fields.worktree) {
    if (mission.sandbox !== undefined) {
      fail(`mission ${mission.id} is a ${shape.kind} and may not have a sandbox${where}`)
    }
  } else if (shape.fields.sandbox) {
    // A detached survey sandbox is a recorded path, never a worktree record: it
    // has no branch, base commit or merge projection.
    if (mission.sandbox !== undefined && (typeof mission.sandbox !== 'string' || mission.sandbox.length === 0)) {
      fail(`mission ${mission.id} has an invalid sandbox path${where}`)
    }
  } else if (mission.sandbox !== undefined) {
    fail(`mission ${mission.id} is a ${shape.kind} and may not have a sandbox${where}`)
  }
  if (shape.fields.readCommit) {
    if (typeof mission.readCommit !== 'string' || mission.readCommit.length === 0) {
      fail(`mission ${mission.id} is a ${shape.kind} and needs a readCommit${where}`)
    }
    if (mission.readDirty !== undefined && (!Array.isArray(mission.readDirty) || mission.readDirty.some((entry) => typeof entry !== 'string'))) {
      fail(`mission ${mission.id} has an invalid readDirty fingerprint${where}`)
    }
  } else if (mission.readCommit !== undefined || mission.readDirty !== undefined) {
    fail(`mission ${mission.id} is a ${shape.kind} and may not have readCommit/readDirty${where}`)
  }
  // #159: the deliverables and the acceptance record are dimensions the shape
  // owns. An artifact needs its declared artifacts and may carry one
  // acceptance record; a build and a survey may carry neither.
  if (shape.fields.artifacts) {
    if (!Array.isArray(mission.artifacts) || mission.artifacts.length === 0 || mission.artifacts.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
      fail(`mission ${mission.id} is a ${shape.kind} and needs a non-empty artifacts array${where}`)
    }
  } else if (mission.artifacts !== undefined) {
    fail(`mission ${mission.id} is a ${shape.kind} and may not declare artifacts${where}`)
  }
  if (shape.fields.acceptance) {
    if (mission.acceptance === undefined || mission.acceptance === null) return
    if (!isAcceptanceRecord(mission.acceptance)) {
      fail(`mission ${mission.id} has an invalid acceptance record${where}`)
    }
  } else if (mission.acceptance !== undefined) {
    fail(`mission ${mission.id} is a ${shape.kind} and may not carry an acceptance record${where}`)
  }
}

/**
 * #268: the task list is persisted state, so its status vocabulary and the
 * one-task-at-a-time rule are semantics, not merely a UI convention. Returns the
 * text of the in-progress task (or null) so the caller can also reject a
 * terminal mission that still holds a position.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {string | null}
 */
function assertMissionTasks(mission, where) {
  const tasks = mission.tasks
  if (!Array.isArray(tasks)) return null
  let running = null
  for (const [index, task] of tasks.entries()) {
    if (!isPlainObject(task) || typeof task.text !== 'string' || task.text.trim().length === 0) {
      fail(`mission ${mission.id} has an invalid task at index ${index}${where}`)
    }
    if (!TASK_STATUSES.includes(task.status)) {
      fail(
        `mission ${mission.id} task ${index} has unknown status ${String(task.status)}; expected one of ${TASK_STATUSES.join(', ')}${where}`,
      )
    }
    if (task.status === 'in_progress') {
      if (running !== null) {
        fail(`mission ${mission.id} has more than one task in progress (${running}, ${task.text})${where}`)
      }
      running = task.text
    }
  }
  return running
}

/**
 * A worktree record may omit legacy fields, but every field it carries must
 * keep its documented type.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {void}
 */
function assertWorktreeRecord(mission, where) {
  const worktree = mission.worktree
  if (worktree === undefined || worktree === null) return
  const invalid = !isPlainObject(worktree) || hasMistypedField(worktree, WORKTREE_STRING_FIELDS, 'string')
    || hasMistypedField(worktree, WORKTREE_NUMBER_FIELDS, 'number')
    || !hasValidLinkRecord(worktree.nodeModulesLink)
  if (invalid) fail(`mission ${mission.id} has an invalid worktree record${where}`)
}

/**
 * #310: outside check runs are optional, but a stored run must stay a fact: a
 * nameable check, a boolean outcome, the commit it ran on and when. A run
 * without a commit cannot bind evidence, so it is corruption rather than noise.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {void}
 */
function assertCheckRuns(mission, where) {
  const runs = mission.checkRuns
  if (runs === undefined) return
  if (!Array.isArray(runs) || runs.length > 50) {
    fail(`mission ${mission.id} has invalid checkRuns${where}`)
  }
  for (const run of runs) {
    const valid = isPlainObject(run)
      && typeof run.name === 'string' && run.name.trim().length > 0
      && typeof run.ok === 'boolean'
      && typeof run.commit === 'string' && /^[0-9a-f]{40}$/.test(run.commit)
      && typeof run.recordedAt === 'number' && Number.isFinite(run.recordedAt)
      && (run.detail === undefined || (typeof run.detail === 'string' && run.detail.length <= 4000))
    if (!valid) fail(`mission ${mission.id} has an invalid checkRuns entry${where}`)
  }
}

/**
 * #251: bounded widen-request history. Legacy missions carry none; when
 * present every record must be a readable request with a known status and a
 * matching resolution outcome. Pending records carry no resolution fields,
 * resolved ones carry resolvedAt/resolvedBy/outcome, and ids are unique.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {void}
 */
function assertWidenRequests(mission, where) {
  const requests = mission.widenRequests
  if (mission.widenRequestSeq !== undefined) {
    if (!Number.isInteger(mission.widenRequestSeq) || mission.widenRequestSeq < 0) {
      fail('mission ' + mission.id + ' has invalid widenRequestSeq' + where)
    }
  }
  if (requests === undefined) return
  if (!Array.isArray(requests)) fail('mission ' + mission.id + ' has invalid widenRequests' + where)
  if (requests.length > WIDEN_REQUEST_LIMIT) {
    fail('mission ' + mission.id + ' carries more than ' + WIDEN_REQUEST_LIMIT + ' widen requests' + where)
  }
  if (requests.length > 0 && mission.widenRequestSeq === undefined) {
    fail('mission ' + mission.id + ' carries widen requests without widenRequestSeq' + where)
  }
  const shape = shapeFor(mission.kind)
  if (!shape.reach.ownsPaths && requests.length > 0) {
    fail('mission ' + mission.id + ' is a ' + shape.kind + ' and may not carry widen requests' + where)
  }
  const ids = new Set()
  for (const request of requests) {
    if (!isPlainObject(request)) fail('mission ' + mission.id + ' has an invalid widen request record' + where)
    if (typeof request.id !== 'string' || !/^wreq-.+-\d+$/.test(request.id)) {
      fail('mission ' + mission.id + ' widen request has invalid id ' + String(request.id) + where)
    }
    if (ids.has(request.id)) fail('mission ' + mission.id + ' repeats widen request id ' + request.id + where)
    ids.add(request.id)
    const scope = request.scope
    const validList = (/** @type {unknown} */ list) =>
      Array.isArray(list) && list.every((entry) => typeof entry === 'string' && entry.trim().length > 0 && entry === entry.trim())
    let scopeValid = false
    if (Array.isArray(scope)) {
      scopeValid = scope.length > 0 && validList(scope)
    } else if (isPlainObject(scope)) {
      const keys = Object.keys(scope)
      scopeValid = keys.length > 0 && keys.every((key) => key === 'add' || key === 'remove')
      if (scopeValid) {
        for (const key of keys) if (!validList(scope[key])) scopeValid = false
        const add = Array.isArray(scope.add) ? scope.add : []
        const remove = Array.isArray(scope.remove) ? scope.remove : []
        if (add.length === 0 && remove.length === 0) scopeValid = false
        if (add.some((entry) => remove.includes(entry))) scopeValid = false
      }
    }
    if (!scopeValid) fail('widen request ' + request.id + ' has an invalid scope shape' + where)
    if (typeof request.reason !== 'string' || request.reason.trim().length === 0) {
      fail('widen request ' + request.id + ' has an invalid reason' + where)
    }
    if (typeof request.requestedBy !== 'string' || request.requestedBy.trim().length === 0) {
      fail('widen request ' + request.id + ' has an invalid requestedBy' + where)
    }
    if (!WIDEN_REQUEST_ROLES.includes(request.requestedRole)) {
      fail('widen request ' + request.id + ' has unknown requestedRole ' + String(request.requestedRole) + where)
    }
    if (typeof request.requestedAt !== 'number' || !Number.isFinite(request.requestedAt)) {
      fail('widen request ' + request.id + ' has invalid requestedAt' + where)
    }
    if (request.allowMissingScope !== undefined && typeof request.allowMissingScope !== 'boolean') {
      fail('widen request ' + request.id + ' has invalid allowMissingScope' + where)
    }
    if (!WIDEN_REQUEST_STATUSES.includes(request.status)) {
      fail('widen request ' + request.id + ' has unknown status ' + String(request.status) + where)
    }
    if (request.status === 'pending') {
      for (const field of ['resolvedAt', 'resolvedBy', 'outcome']) {
        if (request[field] !== undefined) {
          fail('pending widen request ' + request.id + ' may not carry ' + field + where)
        }
      }
      continue
    }
    if (typeof request.resolvedAt !== 'number' || !Number.isFinite(request.resolvedAt)) {
      fail('widen request ' + request.id + ' has invalid resolvedAt' + where)
    }
    if (typeof request.resolvedBy !== 'string' || request.resolvedBy.trim().length === 0) {
      fail('widen request ' + request.id + ' has invalid resolvedBy' + where)
    }
    const outcome = request.outcome
    if (!isPlainObject(outcome)) fail('widen request ' + request.id + ' has no resolution outcome' + where)
    if (outcome.decision !== request.status) {
      fail('widen request ' + request.id + ' outcome decision does not match status ' + request.status + where)
    }
    if (request.status === 'approved') {
      for (const field of ['added', 'removed', 'deferred', 'restored']) {
        if (!validList(outcome[field] ?? [])) {
          fail('widen request ' + request.id + ' has invalid outcome.' + field + where)
        }
      }
      if (!Array.isArray(outcome.scopeAfter) || outcome.scopeAfter.length === 0 || !validList(outcome.scopeAfter)) {
        fail('widen request ' + request.id + ' has invalid outcome.scopeAfter' + where)
      }
      if (typeof outcome.statusKept !== 'boolean' || typeof outcome.statusAfter !== 'string') {
        fail('widen request ' + request.id + ' has invalid status outcome' + where)
      }
      if (!Number.isInteger(outcome.scopeGenerationAfter) || outcome.scopeGenerationAfter < 1) {
        fail('widen request ' + request.id + ' has invalid outcome.scopeGenerationAfter' + where)
      }
    } else if (outcome.scopeChanged !== false) {
      fail('declined widen request ' + request.id + ' must record scopeChanged:false' + where)
    }
  }
}

/**
 * A field that is absent is fine (legacy rows predate it); a field that is
 * present must keep its declared type.
 * @param {Record<string, any>} record
 * @param {readonly string[]} fields
 * @param {'string' | 'number'} type
 * @returns {boolean}
 */
function hasMistypedField(record, fields, type) {
  return fields.some((field) => record[field] !== undefined && typeof record[field] !== type)
}

/**
 * F103: `spawn.nodeModules: "link"` persists the junction it created as
 * `worktree.nodeModulesLink`. Teardown, review checkouts and the doctor read that
 * record to decide which link they may unlink, so a record that is not an object
 * (or that cannot name its target) is unrecoverable corruption, not a broken
 * link: it is refused here rather than reported later as a dangling path.
 * A falsy value is "no link recorded": the field is only ever written as an
 * object, and a hand-written `null` means the same thing as absence.
 * @param {unknown} link
 * @returns {boolean}
 */
function hasValidLinkRecord(link) {
  if (!link) return true
  if (!isPlainObject(link)) return false
  // `target` is the one field with no legacy absence: a record written by this
  // module always carries it, and a record without it names no checkout.
  if (typeof link.target !== 'string') return false
  return !hasMistypedField(link, WORKTREE_LINK_STRING_FIELDS, 'string')
    && !hasMistypedField(link, WORKTREE_LINK_NUMBER_FIELDS, 'number')
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * #309: the optional progress facts a roster row may carry. They are additive
 * (schema version 5, like `baseCommit` and `turns`), so every field is optional
 * — but a field that *is* present must be the type the stall verdict does
 * arithmetic on. `lastWriteAt` is a timestamp or null ("never written"), and
 * `stalledAt` is the recorded transition instant.
 * @param {Record<string, any>} entry
 * @param {string} where
 * @returns {void}
 */
function assertRosterProgressFields(entry, where) {
  for (const field of ['spawnedAt', 'lastEventAt', 'stalledAt']) {
    const value = entry[field]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(`roster entry ${entry.name} has an invalid ${field}${where}`)
    }
  }
  if (entry.lastWriteAt !== undefined && entry.lastWriteAt !== null) {
    if (typeof entry.lastWriteAt !== 'number' || !Number.isFinite(entry.lastWriteAt)) {
      fail(`roster entry ${entry.name} has an invalid lastWriteAt${where}`)
    }
  }
  for (const field of ['edits', 'commits']) {
    const value = entry[field]
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 0) {
      fail(`roster entry ${entry.name} has an invalid ${field}${where}`)
    }
  }
  if (entry.stalled !== undefined && typeof entry.stalled !== 'boolean') {
    fail(`roster entry ${entry.name} has an invalid stalled flag${where}`)
  }
  if (entry.progressUnknown !== undefined) {
    if (typeof entry.progressUnknown !== 'string' || entry.progressUnknown.length === 0) {
      fail(`roster entry ${entry.name} has an invalid progressUnknown reason${where}`)
    }
  }
  if (entry.progressBase !== undefined && entry.progressBase !== null) {
    if (typeof entry.progressBase !== 'string' || entry.progressBase.length === 0) {
      fail(`roster entry ${entry.name} has an invalid progressBase${where}`)
    }
  }
}

/**
 * #343: the optional finding provenance and fix-link fields. They are additive
 * (optional on schema v5), so legacy findings without them stay valid; a field
 * that is present must have the shape the closure and advisory readers rely on.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {void}
 */
function assertFindingClosureFields(mission, where) {
  const report = mission.completionReport
  if (report && typeof report === 'object' && report.resolves !== undefined) {
    if (!Array.isArray(report.resolves) || report.resolves.some((id) => typeof id !== 'string' || id.trim().length === 0)) {
      fail(`mission ${mission.id} has an invalid completionReport.resolves list${where}`)
    }
  }
  const record = mission.resolvedFindings
  if (record === undefined) return
  if (!isPlainObject(record)) fail(`mission ${mission.id} has an invalid resolvedFindings receipt${where}`)
  if (typeof record.at !== 'number' || !Number.isFinite(record.at)) {
    fail(`mission ${mission.id} resolvedFindings has an invalid at${where}`)
  }
  if (typeof record.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(record.commit)) {
    fail(`mission ${mission.id} resolvedFindings has an invalid commit${where}`)
  }
  if (!Array.isArray(record.closed) || record.closed.some((id) => typeof id !== 'string' || id.length === 0)) {
    fail(`mission ${mission.id} resolvedFindings has an invalid closed list${where}`)
  }
  if (!Array.isArray(record.alreadyClosed) || record.alreadyClosed.some((entry) => !isPlainObject(entry) || typeof entry.id !== 'string' || !['fixed', 'wontfix'].includes(entry.status))) {
    fail(`mission ${mission.id} resolvedFindings has an invalid alreadyClosed list${where}`)
  }
  if (record.unknown !== undefined && (!Array.isArray(record.unknown) || record.unknown.some((id) => typeof id !== 'string' || id.length === 0))) {
    fail(`mission ${mission.id} resolvedFindings has an invalid unknown list${where}`)
  }
}

/**
 * @param {unknown} state
 * @param {string} where
 * @returns {TowerState}
 */
export function assertStateSemantics(state, where) {
  const record = /** @type {Record<string, any>} */ (state)
  if (record.revision !== undefined && (!Number.isInteger(record.revision) || record.revision < 0)) {
    fail(`tower state revision is not a non-negative integer${where}`)
  }
  // #249: when the durable base anchor is present it must stay a fact-shaped
  // value; `null` is the same as absent (the field is only ever written with a
  // resolved commit or an annotated tag name).
  if (record.baseCommit !== undefined && record.baseCommit !== null) {
    if (typeof record.baseCommit !== 'string' || !/^[0-9a-f]{40}$/.test(record.baseCommit)) {
      fail(`tower state baseCommit is not a 40-hex commit${where}`)
    }
  }
  if (record.baseTag !== undefined && record.baseTag !== null) {
    if (typeof record.baseTag !== 'string' || record.baseTag.trim().length === 0) {
      fail(`tower state baseTag is not a non-empty string${where}`)
    }
  }
  // #275: optional structured human-authorization record; present values must
  // keep the exact metadata shape the audit relies on.
  if (record.authorization !== undefined) {
    const authorizationProblem = initAuthorizationProblem(record.authorization)
    if (authorizationProblem !== null) fail(`tower state ${authorizationProblem}${where}`)
  }
  const missionIds = new Set()
  for (const mission of record.missions) {
    if (missionIds.has(mission.id)) fail(`duplicate mission id ${mission.id}${where}`)
    missionIds.add(mission.id)
    const shape = shapeFor(mission.kind)
    if (!shape.statuses.includes(mission.status)) {
      fail(`mission ${mission.id} has unknown status ${mission.status} for a ${shape.kind} mission${where}`)
    }
    if (mission.reviewPolicy !== undefined && !['required-clean', 'none'].includes(mission.reviewPolicy)) {
      fail(`mission ${mission.id} has unknown reviewPolicy ${mission.reviewPolicy}${where}`)
    }
    if (mission.reviewPolicy === 'none' && !String(mission.reviewExemptionReason ?? '').trim()) {
      fail(`mission ${mission.id} has reviewPolicy none without a reason${where}`)
    }
    assertMissionShapeFields(mission, where)
    assertWorktreeRecord(mission, where)
    assertCheckRuns(mission, where)
    assertWidenRequests(mission, where)
    // #264 Phase 1: bounded checkpoint record policy.
    const checkpointProblem = checkpointListProblem(mission, where)
    if (checkpointProblem !== null) fail(checkpointProblem)
    assertFindingClosureFields(mission, where)
    const runningTask = assertMissionTasks(mission, where)
    if (runningTask !== null && shape.isTerminal(mission.status)) {
      fail(
        `mission ${mission.id} is ${mission.status} with a task in progress (${runningTask}); pausing or abandoning returns the task to open${where}`,
      )
    }
    // W3: `blocked` is derived from open blockers, never an independent stop
    // state. A non-terminal mission is blocked exactly when it records a
    // blocker, so the two can never disagree (a paused mission has no blockers;
    // a blocker supersedes a pause). Terminal missions keep blockers as history.
    const blockers = mission.blockers ?? []
    if (!Array.isArray(blockers) || blockers.some((entry) => typeof entry !== 'string')) {
      fail(`mission ${mission.id} has invalid blockers${where}`)
    }
    if (!shape.isTerminal(mission.status)) {
      if (mission.status === 'blocked' && blockers.length === 0) {
        fail(`mission ${mission.id} is blocked but records no blocker; blocked is derived from open blockers${where}`)
      }
      if (mission.status !== 'blocked' && blockers.length > 0) {
        fail(`mission ${mission.id} has open blockers but is ${mission.status}; blocked is derived from open blockers${where}`)
      }
    }
  }
  if (record.roster !== undefined) {
    const names = new Set()
    const agents = new Set()
    for (const entry of record.roster) {
      const reserved = entry?.state === 'reserved'
      // F57: only a live row must identify a child. A reservation may not have
      // one yet (the name is claimed before activation), and a terminal row may
      // record that the dispatch never got an agent id (`agentId: null`). Both
      // are truthful, storable states; requiring a string agent id made the
      // failed-spawn cleanup and the adopt retirement unwritable, which left the
      // reservation `reserved` forever. A *missing* agentId stays invalid on a
      // non-reserved row: absence is an omission, not a recorded fact.
      const inactive = ROSTER_INACTIVE_STATES.includes(entry?.state)
      const agentId = entry?.agentId
      const identifiesChild =
        typeof agentId === 'string' ||
        (reserved ? agentId === null || agentId === undefined : inactive && agentId === null)
      if (!entry || typeof entry.name !== 'string' || !identifiesChild) {
        fail(`invalid roster entry${where}`)
      }
      if (names.has(entry.name)) fail(`duplicate roster name ${entry.name}${where}`)
      if (typeof entry.agentId === 'string') {
        if (agents.has(entry.agentId)) fail(`duplicate roster agent ${entry.agentId}${where}`)
        agents.add(entry.agentId)
      }
      assertRosterProgressFields(entry, where)
      const rosterContext = rosterContextProblem(entry, where)
      if (rosterContext !== null) fail(rosterContext)
      names.add(entry.name)
    }
  }
  if (record.messages !== undefined) {
    const ids = new Set()
    for (const message of record.messages) {
      if (ids.has(message.id)) fail(`duplicate message id ${message.id}${where}`)
      ids.add(message.id)
      // #253: the acknowledgement record is a timestamp per reader. A reader
      // key must be a non-empty name and every value must be a finite time;
      // anything else would make "has this been acknowledged?" ambiguous.
      if (message.ackAt !== undefined) {
        if (!isPlainObject(message.ackAt)) fail(`message ${message.id} has an invalid ackAt record${where}`)
        for (const [reader, at] of Object.entries(message.ackAt)) {
          if (reader.length === 0 || typeof at !== 'number' || !Number.isFinite(at)) {
            fail(`message ${message.id} has an invalid ackAt entry for "${reader}"${where}`)
          }
        }
      }
    }
  }
  // #265: the attempt ledger is the durable answer to "what happened to this
  // child". An open record may not carry a terminal field, and a closed record
  // may only carry a terminal cause: `unknown` is the pending value and must be
  // resolved by the next authoritative observation, never stored as an ending.
  if (record.attempts !== undefined) {
    const ids = new Set()
    for (const attempt of record.attempts) {
      const id = typeof attempt?.attemptId === 'string' ? attempt.attemptId : ''
      if (id.length === 0) fail(`invalid attempt entry${where}`)
      if (ids.has(id)) fail(`duplicate attempt id ${id}${where}`)
      ids.add(id)
      if (typeof attempt.missionId !== 'string' || attempt.missionId.length === 0) {
        fail(`attempt ${id} has no missionId${where}`)
      }
      if (typeof attempt.rosterName !== 'string' || attempt.rosterName.length === 0) {
        fail(`attempt ${id} has no rosterName${where}`)
      }
      if (typeof attempt.startedAt !== 'number' || !Number.isFinite(attempt.startedAt)) {
        fail(`attempt ${id} has invalid startedAt${where}`)
      }
      if (attempt.agentId !== undefined && attempt.agentId !== null && typeof attempt.agentId !== 'string') {
        fail(`attempt ${id} has invalid agentId${where}`)
      }
      if (!ATTEMPT_STATES.includes(attempt.state)) {
        fail(`attempt ${id} has unknown state ${String(attempt.state)}${where}`)
      }
      if (attempt.state === 'started') {
        if (attempt.endedAt !== undefined && attempt.endedAt !== null) {
          fail(`attempt ${id} is started but records endedAt${where}`)
        }
        if (attempt.cause !== undefined && attempt.cause !== null) {
          fail(`attempt ${id} is started but records cause ${attempt.cause}${where}`)
        }
        // #265: the death-record fields are ending facts. An open attempt
        // carrying one would read as already classified.
        for (const field of ['at', 'resumable', 'remedy', 'partialOutputRef']) {
          if (attempt[field] !== undefined && attempt[field] !== null) {
            fail(`attempt ${id} is started but records ${field}${where}`)
          }
        }
        continue
      }
      if (typeof attempt.endedAt !== 'number' || !Number.isFinite(attempt.endedAt)) {
        fail(`attempt ${id} ended without endedAt${where}`)
      }
      if (attempt.endedAt < attempt.startedAt) fail(`attempt ${id} ended before it started${where}`)
      if (!isTerminalDeathCause(attempt.cause)) {
        fail(`attempt ${id} ended with non-terminal cause ${String(attempt.cause)}${where}`)
      }
      // #265: `at` duplicates the ending time for readers of the record shape;
      // when present it must be a real time, never a label. `resumable` is
      // boolean, and the remedy/partial-output references are strings.
      // #265 R266 N266.3: `at` is an alias of the ending time, not a second
      // clock. Equality keeps it from drifting away from endedAt over time.
      if (attempt.at !== undefined && attempt.at !== null) {
        if (typeof attempt.at !== 'number' || !Number.isFinite(attempt.at)) {
          fail(`attempt ${id} has invalid at${where}`)
        }
        if (attempt.at !== attempt.endedAt) fail(`attempt ${id} has at !== endedAt${where}`)
        if (attempt.at < attempt.startedAt) fail(`attempt ${id} ended before it started${where}`)
      }
      if (
        attempt.resumable !== undefined &&
        attempt.resumable !== null &&
        typeof attempt.resumable !== 'boolean'
      ) {
        fail(`attempt ${id} has invalid resumable${where}`)
      }
      for (const field of ['remedy', 'partialOutputRef']) {
        if (attempt[field] !== undefined && attempt[field] !== null && typeof attempt[field] !== 'string') {
          fail(`attempt ${id} has invalid ${field}${where}`)
        }
      }
    }
    // #264 Phase 1: additive attempt provenance on the whole ledger (open or ended).
    const provenanceProblem = attemptProvenanceProblem(record.attempts, where)
    if (provenanceProblem !== null) fail(provenanceProblem)
  }
  // #264 Phase 1 / F304-1: durable consumed-token index (survives attempt-ledger
  // pruning; additive optional root array on schema v5).
  if (record.attemptTokens !== undefined) {
    const tokenProblem = attemptTokenIndexProblem(record.attemptTokens, where)
    if (tokenProblem !== null) fail(tokenProblem)
  }
  // #295: the turn ledger answers "which turn produced this?". An open turn may
  // not carry an ending, a closed one must carry a known outcome, and at most
  // one turn per agent may be open. The mission id does NOT have to still exist
  // in `state.missions`: `sweepArchive` compacts archived missions out of the
  // document (app/archive.js) while the turns stay in the ledger as the audit
  // trail for the commits they produced.
  if (record.turns !== undefined) {
    const ids = new Set()
    const openAgents = new Set()
    for (const turn of record.turns) {
      const id = typeof turn?.id === 'string' ? turn.id : ''
      if (id.length === 0) fail(`invalid turn entry${where}`)
      if (ids.has(id)) fail(`duplicate turn id ${id}${where}`)
      ids.add(id)
      if (typeof turn.missionId !== 'string' || turn.missionId.length === 0) {
        fail(`turn ${id} has no missionId${where}`)
      }
      if (typeof turn.agentId !== 'string' || turn.agentId.length === 0) {
        fail(`turn ${id} has no agentId${where}`)
      }
      if (!TURN_REASONS.includes(turn.reason)) {
        fail(`turn ${id} has unknown reason ${String(turn.reason)}${where}`)
      }
      if (typeof turn.openedAt !== 'number' || !Number.isFinite(turn.openedAt)) {
        fail(`turn ${id} has invalid openedAt${where}`)
      }
      for (const field of ['rosterName', 'tip', 'promptedBy']) {
        const value = turn[field]
        if (value !== undefined && value !== null && typeof value !== 'string') {
          fail(`turn ${id} has invalid ${field}${where}`)
        }
      }
      if (turn.closedAt !== undefined && turn.closedAt !== null) {
        if (typeof turn.closedAt !== 'number' || !Number.isFinite(turn.closedAt)) {
          fail(`turn ${id} has invalid closedAt${where}`)
        }
        if (turn.closedAt < turn.openedAt) fail(`turn ${id} ended before it started${where}`)
        if (!TURN_OUTCOMES.includes(turn.outcome)) {
          fail(`turn ${id} ended with unknown outcome ${String(turn.outcome)}${where}`)
        }
        continue
      }
      if (turn.outcome !== undefined && turn.outcome !== null) {
        fail(`turn ${id} is open but records outcome ${String(turn.outcome)}${where}`)
      }
      if (openAgents.has(turn.agentId)) fail(`agent ${turn.agentId} has more than one open turn${where}`)
      openAgents.add(turn.agentId)
    }
  }
  // #259: the optional durable job ledger. Legacy documents have no jobs/jobSeq
  // and stay valid; present rows must satisfy the ADR 0013 job contract.
  const jobProblem = jobLedgerError(record, where)
  if (jobProblem !== null) fail(jobProblem)
  // ADR 0025: the closed automatic-event catalog, dedupe keys, notice pairing
  // and the absence of any removed watches/watchSeq registry.
  const eventProblem = automaticEventLedgerError(record, where)
  if (eventProblem !== null) fail(eventProblem)
  if (record.findings !== undefined) {
    const ids = new Set()
    for (const finding of record.findings) {
      if (ids.has(finding.id)) fail(`duplicate finding id ${finding.id}${where}`)
      ids.add(finding.id)
      if (finding.status !== undefined && !FINDING_STATUSES.includes(finding.status)) {
        fail(`finding ${finding.id} has unknown status ${finding.status}${where}`)
      }
      // #343: optional provenance and fix-link fields, validated only when present.
      for (const field of ['by', 'reportedByRole', 'resolvedBy']) {
        const value = finding[field]
        if (value !== undefined && value !== null && (typeof value !== 'string' || value.trim().length === 0)) {
          fail(`finding ${finding.id} has an invalid ${field}${where}`)
        }
      }
      if (finding.fixCommit !== undefined && finding.fixCommit !== null && (typeof finding.fixCommit !== 'string' || !/^[0-9a-f]{7,40}$/.test(finding.fixCommit))) {
        fail(`finding ${finding.id} has an invalid fixCommit${where}`)
      }
      if (finding.fixedAt !== undefined && finding.fixedAt !== null && (typeof finding.fixedAt !== 'number' || !Number.isFinite(finding.fixedAt))) {
        fail(`finding ${finding.id} has an invalid fixedAt${where}`)
      }
    }
  }
  if (record.reviews !== undefined) {
    const ids = new Set()
    for (const review of record.reviews) {
      if (ids.has(review.id)) fail(`duplicate review id ${review.id}${where}`)
      ids.add(review.id)
      if (!REVIEW_STATUS_RE.test(String(review.status))) {
        fail(`review ${review.id} has unknown status ${review.status}${where}`)
      }
      if (!MERGE_VERDICTS.includes(review.mergeVerdict)) {
        fail(`review ${review.id} has unknown merge verdict ${review.mergeVerdict}${where}`)
      }
      // Round/sequence are the two recency keys the shared review resolver reads
      // (round first, then the submission sequence inside one round). A row that
      // carries a malformed key would silently sort as revision 0.
      if (review.round !== undefined && (!Number.isInteger(review.round) || review.round < 1)) {
        fail(`review ${review.id} has invalid round ${review.round}${where}`)
      }
      if (review.seq !== undefined && (!Number.isInteger(review.seq) || review.seq < 0)) {
        fail(`review ${review.id} has invalid sequence ${review.seq}${where}`)
      }
      // #445: malformed/partial plan-attempt evidence binding fails closed.
      const bindingProblem = reviewBindingFieldsError(review)
      if (bindingProblem) fail(`review ${review.id} ${bindingProblem}${where}`)
      // #282: `findings` is either the structured array or, for a row written
      // before structured findings, the legacy prose string. Legacy prose is
      // read as `findingsLegacy`, never backfilled with ids, and never blocks.
      if (review.findingsLegacy !== undefined && review.findings !== undefined) {
        fail(`review ${review.id} carries both findings and findingsLegacy${where}`)
      }
      if (review.findingsLegacy !== undefined) {
        if (typeof review.findingsLegacy !== 'string' || review.findingsLegacy.trim().length === 0) {
          fail(`review ${review.id} has invalid findingsLegacy prose${where}`)
        }
      }
      if (typeof review.findings === 'string') {
        if (review.findings.trim().length === 0) fail(`review ${review.id} has empty legacy findings text${where}`)
      } else if (Array.isArray(review.findings)) {
        const findingIds = new Set()
        for (const finding of review.findings) {
          if (!isPlainObject(finding)) fail(`review ${review.id} has a malformed finding${where}`)
          const findingId = typeof finding.id === 'string' ? finding.id : ''
          if (!/^F\d+-\d+$/.test(findingId)) {
            fail(`review ${review.id} finding id ${String(finding.id)} must be shaped F<mission>-<n>${where}`)
          }
          if (findingIds.has(findingId)) fail(`review ${review.id} repeats finding ${findingId}${where}`)
          findingIds.add(findingId)
          if (!REVIEW_FINDING_SEVERITIES.includes(finding.severity)) {
            fail(`review ${review.id} finding ${findingId} has unknown severity ${String(finding.severity)}${where}`)
          }
          if (!REVIEW_FINDING_STATUSES.includes(finding.status)) {
            fail(`review ${review.id} finding ${findingId} has unknown status ${String(finding.status)}${where}`)
          }
          if (typeof finding.requirement !== 'string' || finding.requirement.trim().length === 0) {
            fail(`review ${review.id} finding ${findingId} has no requirement${where}`)
          }
          if (finding.file !== undefined && (typeof finding.file !== 'string' || finding.file.trim().length === 0)) {
            fail(`review ${review.id} finding ${findingId} has an invalid file${where}`)
          }
          if (finding.line !== undefined && (!Number.isInteger(finding.line) || finding.line < 1)) {
            fail(`review ${review.id} finding ${findingId} has invalid line ${String(finding.line)}${where}`)
          }
          if (finding.line !== undefined && finding.file === undefined) {
            fail(`review ${review.id} finding ${findingId} has a line without a file${where}`)
          }
          if (finding.note !== undefined && (typeof finding.note !== 'string' || finding.note.trim().length === 0)) {
            fail(`review ${review.id} finding ${findingId} has an empty note${where}`)
          }
          if (finding.status === 'wontfix' && finding.note === undefined) {
            fail(`review ${review.id} finding ${findingId} is wontfix without a note${where}`)
          }
        }
      } else if (review.findings !== undefined) {
        fail(`review ${review.id} findings must be an array of structured findings or legacy prose${where}`)
      }
    }
  }
  // Batches have their own generic lifecycle (#149 W3), not a mission shape. The
  // ledger may only carry canonical statuses; legacy synonyms are normalized by
  // the v5 state migration, never accepted at rest.
  if (record.batches !== undefined) {
    const ids = new Set()
    for (const batch of record.batches) {
      if (!isPlainObject(batch)) fail(`invalid batch record${where}`)
      if (ids.has(batch.id)) fail(`duplicate batch id ${batch.id}${where}`)
      ids.add(batch.id)
      const status = typeof batch.status === 'string' ? batch.status : ''
      if (!BATCH_STATUSES.includes(status)) {
        fail(`batch ${batch.id} has unknown status ${batch.status}${where}`)
      }
    }
  }
  return /** @type {TowerState} */ (record)
}
