// Pure pending-widen-request policy (#251).
//
// A worker (or a reviewer alongside its verdict) can record that its mission
// needs wider scope without changing the mission. The tower resolves one
// request atomically: approval applies the requested paths and the neighbour
// choreography in the same state revision; decline records the outcome and
// changes no scope. This module owns only the pure shapes and plans; the app
// layer owns the lock, persistence, messages and activity rows.
// @ts-check
import { TowerToolError } from '../errors.js'
import { normalizeScope, scopesOverlap } from '../scope.js'
import { shapeFor } from '../shapes/index.js'
import { isReviewerRole, isWorkerRole, WIDEN_REQUEST_LIMIT, WIDEN_REQUEST_ROLES, WIDEN_REQUEST_STATUSES } from '../vocabulary.js'

/**
 * @param {string} message
 * @param {string} [code]
 * @returns {never}
 */
function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a scope input is the additive {add, remove} object form. @param {unknown} value */
export function isAdditiveScope(value) {
  return isPlainObject(value)
}

/**
 * Normalize an additive scope object. Rejects unknown keys, a missing/empty
 * add+remove pair, a path named in both lists, and malformed entries.
 * @param {unknown} value
 * @param {{ where?: string }} [options]
 * @returns {{ add?: string[], remove?: string[] }}
 */
export function normalizeAdditiveScope(value, { where = 'mission scope' } = {}) {
  if (!isPlainObject(value)) fail(where + ' must be an {add, remove} object')
  const keys = Object.keys(value)
  for (const key of keys) {
    if (key !== 'add' && key !== 'remove') {
      fail(where + ': unknown field "' + key + '"; only add and remove are accepted')
    }
  }
  if (!Object.hasOwn(value, 'add') && !Object.hasOwn(value, 'remove')) {
    fail(where + ' must carry add and/or remove; an empty object changes nothing')
  }
  /** @type {{ add?: string[], remove?: string[] }} */
  const out = {}
  for (const key of ['add', 'remove']) {
    if (!Object.hasOwn(value, key)) continue
    if (!Array.isArray(value[key])) fail(where + '.' + key + ' must be an array of relative globs')
    try {
      out[key] = normalizeScope(value[key], { allowEmpty: true })
    } catch (error) {
      const message = String(error?.message ?? error)
      fail(message.replace(/^mission scope/, 'mission ' + key))
    }
  }
  const adds = out.add ?? []
  const removes = out.remove ?? []
  if (adds.length === 0 && removes.length === 0) {
    fail(where + ' must add or remove at least one path')
  }
  const both = adds.filter((entry) => removes.includes(entry))
  if (both.length > 0) {
    fail(where + ' cannot both add and remove ' + both.map((entry) => '"' + entry + '"').join(', '))
  }
  return out
}

/**
 * Normalize a requested widen scope: a non-empty full array of requested
 * paths, or the additive {add, remove} object. A full-array request is read as
 * paths to add to the current scope (never as a replacement).
 * @param {unknown} value
 * @param {{ where?: string }} [options]
 * @returns {string[] | { add?: string[], remove?: string[] }}
 */
export function normalizeRequestedScope(value, { where = 'widen request scope' } = {}) {
  if (Array.isArray(value)) {
    if (value.length === 0) fail(where + ' must not be empty')
    return normalizeScope(value)
  }
  if (isAdditiveScope(value)) return normalizeAdditiveScope(value, { where })
  fail(where + ' must be an array of relative globs or an {add, remove} object')
}

/**
 * Normalize the optional request payload shared by tower_mission({request})
 * and tower_review({request}).
 * @param {unknown} value
 * @param {string} [where]
 * @returns {{ scope: string[] | { add?: string[], remove?: string[] }, reason: string, allowMissingScope: boolean }}
 */
export function normalizeWidenRequestInput(value, where = 'widen request') {
  if (!isPlainObject(value)) fail(where + ' must be an object {scope, reason, allowMissingScope?}')
  for (const key of Object.keys(value)) {
    if (!['scope', 'reason', 'allowMissingScope'].includes(key)) {
      fail(where + ': unknown field "' + key + '"')
    }
  }
  if (value.scope === undefined) fail(where + ' requires scope')
  if (value.reason === undefined) fail(where + ' requires reason')
  if (typeof value.reason !== 'string' || value.reason.trim().length === 0) {
    fail(where + '.reason must be a non-empty string')
  }
  if (value.allowMissingScope !== undefined && typeof value.allowMissingScope !== 'boolean') {
    fail(where + '.allowMissingScope must be a boolean')
  }
  const scope = normalizeRequestedScope(value.scope, { where: where + '.scope' })
  return { scope, reason: value.reason.trim(), allowMissingScope: value.allowMissingScope === true }
}

/**
 * Normalize tower_mission({resolveWiden}). Every refusal after a requestId was
 * read names that id, so an operator can tie the failure to the request.
 * @param {unknown} value
 * @returns {{ requestId: string, approve: boolean, mode: string, status: string, dryRun: boolean }}
 */
export function normalizeResolveWidenInput(value) {
  const rawId = isPlainObject(value) && typeof value.requestId === 'string' ? value.requestId.trim() : ''
  const prefix = rawId.length > 0 ? 'tower_mission resolveWiden (' + rawId + ')' : 'tower_mission resolveWiden'
  /** @param {string} message @returns {never} */
  const bad = (message) => fail(prefix + ': ' + message)
  if (!isPlainObject(value)) bad('must be an object {requestId, approve, mode?, status?, dryRun?}')
  /** @type {Record<string, any>} */
  const record = value
  for (const key of Object.keys(record)) {
    if (!['requestId', 'approve', 'mode', 'status', 'dryRun'].includes(key)) {
      bad('unknown field "' + key + '"')
    }
  }
  if (typeof record.requestId !== 'string' || record.requestId.trim().length === 0) {
    fail(prefix + ': requestId must be a non-empty string')
  }
  if (typeof record.approve !== 'boolean') bad('approve must be a boolean')
  const mode = record.mode === undefined ? 'defer-conflicts' : record.mode
  if (typeof mode !== 'string' || !['defer-conflicts', 'refuse'].includes(mode)) {
    bad('mode must be "defer-conflicts" or "refuse"')
  }
  const status = record.status === undefined ? 'keepStatus' : record.status
  if (status !== 'keepStatus') bad('status must be "keepStatus" when present')
  if (record.dryRun !== undefined && typeof record.dryRun !== 'boolean') bad('dryRun must be a boolean')
  return { requestId: record.requestId.trim(), approve: record.approve, mode, status, dryRun: record.dryRun === true }
}

/**
 * The bounded status projection of pending widen requests across missions.
 * Zero pending reports oldestAgeMs 0 (there is no oldest request).
 * @param {any[]} missions
 * @param {number} now
 * @returns {{ count: number, oldestAgeMs: number }}
 */
export function pendingWidenRequestsView(missions, now) {
  let count = 0
  let oldest = null
  for (const mission of Array.isArray(missions) ? missions : []) {
    for (const request of Array.isArray(mission?.widenRequests) ? mission.widenRequests : []) {
      if (request?.status !== 'pending') continue
      count += 1
      const at = Number(request.requestedAt)
      if (Number.isFinite(at) && (oldest === null || at < oldest)) oldest = at
    }
  }
  if (count === 0) return { count: 0, oldestAgeMs: 0 }
  const age = oldest === null ? 0 : Math.max(0, Math.floor(Number(now) - oldest))
  return { count, oldestAgeMs: age }
}

/**
 * The oldest pending request id on one mission, or null. Used to name the
 * pending request when a worker is refused an unapproved scope action.
 * @param {any} mission
 * @returns {string | null}
 */
export function pendingWidenRequestId(mission) {
  for (const request of Array.isArray(mission?.widenRequests) ? mission.widenRequests : []) {
    if (request?.status === 'pending' && typeof request.id === 'string') return request.id
  }
  return null
}

/**
 * Find one request record by id on a mission; an unknown id is refused naming it.
 * @param {any} mission
 * @param {string} requestId
 * @returns {any}
 */
export function findWidenRequest(mission, requestId) {
  const found = (Array.isArray(mission?.widenRequests) ? mission.widenRequests : []).find((entry) => entry?.id === requestId)
  if (!found) fail('mission ' + mission.id + ' has no widen request "' + requestId + '"')
  return found
}

/**
 * The requested entries that still need tracked-file validation when the
 * request is approved: the full request list, or the additive add list.
 * @param {any} scope
 * @returns {string[]}
 */
export function requestedValidationEntries(scope) {
  if (Array.isArray(scope)) return [...scope]
  if (isAdditiveScope(scope) && Array.isArray(scope.add)) return [...scope.add]
  return []
}

/**
 * Human-readable requested scope summary for message subjects and activity.
 * @param {any} scope
 * @returns {string}
 */
export function describeRequestedScope(scope) {
  if (Array.isArray(scope)) return '+' + scope.join(', +')
  const parts = []
  if (Array.isArray(scope?.add) && scope.add.length > 0) parts.push('add ' + scope.add.join(', '))
  if (Array.isArray(scope?.remove) && scope.remove.length > 0) parts.push('remove ' + scope.remove.join(', '))
  return parts.join('; ') || '(no scope change)'
}

/**
 * Record one pending widen request on a mission draft. Bounded history prunes
 * only resolved records; pending records are never dropped silently — a full
 * ledger of pending requests is refused. The mission scope, scopeGeneration,
 * status, deferred flag and owner are untouched.
 * @param {{ mission: any, state: any, input: { scope: any, reason: string, allowMissingScope?: boolean }, actor: { name: string, role: string }, now: number }} params
 * @returns {any}
 */
export function recordWidenRequest({ mission, state, input, actor, now }) {
  const shape = shapeFor(mission.kind)
  if (!shape.reach.ownsPaths) {
    fail('mission ' + mission.id + ' is a ' + shape.kind + ': it reads a commit and does not own scope, so a widen request cannot widen it')
  }
  if (shape.isTerminal(mission.status)) {
    fail('mission ' + mission.id + ' is ' + mission.status + '; it cannot record a widen request', 'invalid-transition')
  }
  if (!isWorkerRole(actor.role) && !isReviewerRole(actor.role)) {
    fail('only a worker or a reviewer may request a widen; the tower resolves requests with resolveWiden', 'not-authorized')
  }
  if (typeof actor.name !== 'string' || actor.name.trim().length === 0) {
    fail('a widen request requires a named requester', 'not-authorized')
  }
  if (!Array.isArray(state?.missions)) fail('tower state has no missions list')
  const normalized = normalizeWidenRequestInput(input, 'widen request')
  if (!WIDEN_REQUEST_ROLES.includes(actor.role)) fail('widen request requestedRole must be worker or reviewer')
  const requests = Array.isArray(mission.widenRequests) ? [...mission.widenRequests] : []
  while (requests.length >= WIDEN_REQUEST_LIMIT) {
    const index = requests.findIndex((entry) => entry?.status !== 'pending')
    if (index < 0) {
      fail(
        'mission ' + mission.id + ' already has ' + requests.length + ' pending widen requests; the tower must resolve one before another can be recorded',
      )
    }
    requests.splice(index, 1)
  }
  const previousSeq = Number.isInteger(mission.widenRequestSeq) && mission.widenRequestSeq >= 0 ? mission.widenRequestSeq : 0
  const seq = previousSeq + 1
  const record = {
    id: 'wreq-' + mission.id + '-' + seq,
    scope: normalized.scope,
    reason: normalized.reason,
    requestedBy: actor.name.trim(),
    requestedRole: actor.role,
    requestedAt: now,
    status: 'pending',
    ...(normalized.allowMissingScope ? { allowMissingScope: true } : {}),
  }
  mission.widenRequestSeq = seq
  mission.widenRequests = requests
  requests.push(record)
  mission.updatedAt = now
  return record
}

/**
 * The tower-inbox notification for a newly recorded request. The tower sees
 * the queue both through tower_inspect status and as one unread message naming
 * the request, mission and requested paths.
 * @param {string} missionId
 * @param {any} request
 * @returns {{ from: string, to: string, subject: string, body: string, scope: string }}
 */
export function widenRequestTowerMessage(missionId, request) {
  const subject = 'widen request ' + request.id + ' for ' + missionId + ': ' + describeRequestedScope(request.scope)
  const body = [
    request.requestedBy + ' (' + request.requestedRole + ') requests wider scope on ' + missionId + ' (' + request.id + ').',
    'Requested: ' + describeRequestedScope(request.scope),
    'Reason: ' + request.reason,
    ...(request.allowMissingScope ? ['Accepted unverified paths: allowMissingScope=true'] : []),
    'Resolve with tower_mission({ id: "' + missionId + '", resolveWiden: { requestId: "' + request.id + '", approve: true | false } }).',
  ].join('\n')
  return { from: request.requestedBy, to: 'tower', subject, body, scope: missionId }
}

/**
 * Plan one atomic approval without mutating the mission or any neighbour.
 * Conflicting non-terminal path owners are yielded temporarily and restored in
 * the same transaction, so no deferral survives the call. mode:"refuse" keeps
 * the ordinary conflict refusal. The target keeps its status (planned stays
 * planned, active stays active, completed stays completed).
 * @param {{ mission: any, state: any, request: any, mode?: string }} params
 * @returns {any}
 */
export function planWidenApproval({ mission, state, request, mode = 'defer-conflicts' }) {
  const id = String(request?.id ?? '')
  const prefix = 'widen request ' + id + ' cannot be approved: '
  /** @param {string} message @param {string} [code] @returns {never} */
  const bad = (message, code) => fail(prefix + message, code)
  if (!['defer-conflicts', 'refuse'].includes(mode)) bad('mode must be "defer-conflicts" or "refuse"')
  const shape = shapeFor(mission.kind)
  if (!shape.reach.ownsPaths) {
    bad('mission ' + mission.id + ' is a ' + shape.kind + ': it reads a commit and does not own scope')
  }
  if (!['planned', 'active', 'completed'].includes(mission.status)) {
    bad('mission ' + mission.id + ' is ' + mission.status + '; scope can only be edited or widened for planned, active or completed missions')
  }
  const current = normalizeScope(mission.scope ?? [], { allowEmpty: true })
  /** @type {string[]} */
  let next = [...current]
  /** @type {string[]} */
  let added = []
  /** @type {string[]} */
  let removed = []
  const requested = request.scope
  if (Array.isArray(requested)) {
    if (requested.length === 0) bad('requested scope is empty')
    /** @type {string[]} */
    let requestedList
    try {
      requestedList = normalizeScope(requested)
    } catch (error) {
      bad(String(error?.message ?? error))
    }
    added = requestedList.filter((entry) => !next.includes(entry))
    next = normalizeScope([...next, ...added])
  } else {
    let patch
    try {
      patch = normalizeAdditiveScope(requested, { where: 'requested scope' })
    } catch (error) {
      bad(String(error?.message ?? error))
    }
    const adds = patch.add ?? []
    const removes = patch.remove ?? []
    for (const entry of removes) {
      const index = next.indexOf(entry)
      if (index < 0) bad('cannot remove "' + entry + '": mission scope does not contain it')
      next.splice(index, 1)
    }
    for (const entry of adds) {
      if (!next.includes(entry)) {
        next.push(entry)
        if (!current.includes(entry)) added.push(entry)
      }
    }
    removed = [...removes]
    if (next.length === 0) bad('mission scope must not be empty after the requested removals')
    next = normalizeScope(next)
  }
  const caseInsensitive = state.caseInsensitive === true
  const conflicts = (state.missions ?? []).filter((/** @type {any} */ entry) => {
    if (entry.id === mission.id) return false
    if (entry.deferred === true) return false
    if (entry.status === 'paused') return false
    const other = shapeFor(entry.kind)
    if (!other.reach.ownsPaths || other.isTerminal(entry.status)) return false
    return scopesOverlap(next, entry.scope ?? [], { caseInsensitive })
  })
  const conflictRows = conflicts.map((/** @type {any} */ entry) => ({
    id: entry.id,
    status: entry.status,
    kind: shapeFor(entry.kind).kind,
  }))
  const describe = (/** @type {any} */ entry) => entry.id + ': ' + entry.status + ' ' + shapeFor(entry.kind).kind
  if (mode === 'refuse' && conflicts.length > 0) {
    const them = conflicts.length === 1 ? 'it' : 'them'
    bad(
      'widened scope overlaps mission ' + conflicts.map(describe).join(', ') + '; retire ' + them + ', pause ' + them + ', mark ' + them +
        ' deferred, or add an explicit ordering (' + conflicts.map(describe).join(', ') + ')',
    )
  }
  const deferred = mode === 'defer-conflicts' ? conflicts.map((/** @type {any} */ entry) => entry.id) : []
  const restored = [...deferred]
  return {
    decision: 'approved',
    mode,
    scopeBefore: [...current],
    scopeAfter: [...next],
    added,
    removed,
    conflicts: conflictRows,
    deferred,
    restored,
    statusBefore: mission.status,
    statusAfter: mission.status,
    statusKept: true,
    scopeGenerationBefore: mission.scopeGeneration ?? 1,
    scopeGenerationAfter: (mission.scopeGeneration ?? 1) + 1,
  }
}

/**
 * Outcome record stored for a declined request.
 * @returns {{ decision: 'declined', scopeChanged: false }}
 */
export function declinedWidenOutcome() {
  return { decision: 'declined', scopeChanged: false }
}

/**
 * The requester's result notification, enqueued in the same transaction as
 * the decision so a bounded tower_inbox wait wakes with the outcome.
 * @param {string} missionId
 * @param {any} request
 * @param {any} outcome
 * @returns {{ from: string, to: string, subject: string, body: string, scope: string }}
 */
export function widenResolutionMessage(missionId, request, outcome) {
  const approved = outcome.decision === 'approved' || request.status === 'approved'
  const decision = approved ? 'approved' : 'declined'
  const subject = 'widen request ' + request.id + ' for ' + missionId + ': ' + decision
  /** @type {string} */
  let body
  if (approved) {
    const added = Array.isArray(outcome.added) ? outcome.added : []
    const removed = Array.isArray(outcome.removed) ? outcome.removed : []
    const deferred = Array.isArray(outcome.deferred) ? outcome.deferred : []
    body = [
      'Widen request ' + request.id + ' for mission ' + missionId + ' was approved by the tower.',
      'Added paths: ' + (added.length > 0 ? added.join(', ') : '(none)'),
      'Removed paths: ' + (removed.length > 0 ? removed.join(', ') : '(none)'),
      'Scope generation: ' + String(outcome.scopeGenerationAfter),
      'Mission status: ' + String(outcome.statusAfter) + ' (kept; statusKept=' + String(outcome.statusKept) + ')',
      'Neighbours temporarily deferred and restored in the same revision: ' +
        (deferred.length > 0 ? deferred.join(', ') : '(none)'),
    ].join('\n')
  } else {
    body = 'Widen request ' + request.id + ' for mission ' + missionId + ' was declined by the tower; the mission scope and status are unchanged.'
  }
  return { from: 'tower', to: request.requestedBy, subject, body, scope: missionId }
}
