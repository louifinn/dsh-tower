// Strict camelCase inputs for tower_script (ADR 0026).
//
// The matrix in ./acl.js names every accepted key and shape. Unknown keys,
// snake_case leftovers, old `op` / `ids` multiplexers and `repoRoot` are
// refused before any handler or job acceptance. `toLegacyArgs` maps the new
// camelCase surface onto the internal command handlers; it is never a public
// compatibility alias.
// @ts-check
import { TowerToolError } from '../errors.js'
import { INSPECT_VIEWS, INTERNAL_ONLY_INSPECT_VIEWS } from '../vocabulary.js'
import { FACADE_ACL } from './acl.js'

/** @param {unknown} value @returns {value is Record<string, any>} */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {string} message
 * @param {string} [nextAction]
 */
function invalid(message, nextAction) {
  return new TowerToolError('invalid-argument', message, nextAction ? { nextAction } : {})
}

/**
 * Validate a plain JSON value against one matrix field descriptor.
 * @param {string} method
 * @param {string} key
 * @param {any} spec
 * @param {unknown} value
 */
function validateField(method, key, spec, value) {
  const where = `${method} ${key}`
  const types = Array.isArray(spec.type) ? spec.type : [spec.type]
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  const matches = types.some((type) => {
    if (type === 'any') return true
    if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
    if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
    if (type === 'array') return Array.isArray(value)
    if (type === 'object') return isPlainObject(value)
    return typeof value === type
  })
  if (!matches) throw invalid(`${where} must be ${types.join(' or ')}, got ${actual}`)
  if (types.includes('string') && typeof value === 'string') {
    if (spec.enum && !spec.enum.includes(value)) throw invalid(`${where} must be one of ${spec.enum.join(', ')}`)
    if (spec.pattern && !(new RegExp(spec.pattern).test(value))) throw invalid(`${where} must match ${spec.pattern}`)
    if (spec.maxLength !== undefined && value.length > spec.maxLength) throw invalid(`${where} must be at most ${spec.maxLength} characters`)
    if (spec.minLength !== undefined && value.length < spec.minLength) throw invalid(`${where} must be at least ${spec.minLength} characters`)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (spec.min !== undefined && value < spec.min) throw invalid(`${where} must be >= ${spec.min}`)
    if (spec.max !== undefined && value > spec.max) throw invalid(`${where} must be <= ${spec.max}`)
  }
  if (Array.isArray(value)) {
    if (spec.minItems !== undefined && value.length < spec.minItems) throw invalid(`${where} must contain at least ${spec.minItems} item(s)`)
    if (spec.maxItems !== undefined && value.length > spec.maxItems) throw invalid(`${where} must contain at most ${spec.maxItems} item(s)`)
    if (spec.items === 'string' && value.some((item) => typeof item !== 'string' || item.length === 0)) {
      throw invalid(`${where} must be an array of non-empty strings`)
    }
    if (spec.items === 'object' && value.some((item) => !isPlainObject(item))) throw invalid(`${where} must be an array of objects`)
  }
}

/**
 * Fields allowed inside one mission.updateMany item. Derived from the single
 * mission.update ACL schema so type/enum constraints cannot drift, minus
 * single-mission-only controls the internal bulk normalizer refuses.
 */
const MISSION_UPDATE_ITEM_KEYS = Object.freeze([
  'status', 'note', 'blocker', 'clearBlockers', 'taskDone', 'taskDrop',
  'taskDropReason', 'taskAdd', 'taskStart', 'taskStop', 'scope',
  'allowMissingScope', 'deferred', 'pauseCause', 'authorization', 'landing',
])

/**
 * Validate nested updateMany items before any translation: strict camelCase,
 * no `id` alias, no snake_case, no unknown/single-only keys, required
 * non-empty missionId and the same field types as mission.update.
 * @param {string} method
 * @param {number} index
 * @param {any} item
 */
function validateUpdateManyItem(method, index, item) {
  const where = `${method} missions[${index}]`
  if (!isPlainObject(item)) throw invalid(`${where} must be a plain object`)
  const fields = FACADE_ACL['mission.update'].fields
  for (const key of Object.keys(item)) {
    if (key === 'id') throw invalid(`${where} does not accept the legacy "id" alias: use missionId (strict camelCase; historical aliases were removed in 3.0.0)`)
    if (key === 'missionId') continue
    if (!MISSION_UPDATE_ITEM_KEYS.includes(key)) {
      const legacy = /_/.test(key) ? ': use strict camelCase, snake_case inputs and historical aliases were removed in 3.0.0' : ': unknown item field or single-mission-only control'
      throw invalid(`${where} does not declare input key "${key}"${legacy}. Declared keys: missionId, ${MISSION_UPDATE_ITEM_KEYS.join(', ')}`)
    }
    if (item[key] !== undefined) validateField(`${method} missions[${index}]`, key, fields[key], item[key])
  }
  if (typeof item.missionId !== 'string' || item.missionId.trim().length === 0) throw invalid(`${where} requires missionId`)
}

/**
 * Validate one method call input. `undefined` selects the empty object.
 * @param {string} method
 * @param {unknown} raw
 * @returns {Record<string, any>}
 */
export function validateFacadeInput(method, raw) {
  const input = raw === undefined || raw === null ? {} : raw
  const row = FACADE_ACL[/** @type {keyof typeof FACADE_ACL} */ (method)]
  if (!row) throw invalid(`unknown tower_script method "${String(method)}"`)
  if (!isPlainObject(input)) throw invalid(`${method} takes exactly one plain object argument, got ${Array.isArray(input) ? 'an array' : typeof input}`)
  if (Object.hasOwn(input, 'repoRoot')) {
    throw invalid(
      `${method} does not accept repoRoot: dsh-tower 3.0.0 removed the explicit repository selector (#277); the session cwd is the only repository identity`,
      `omit repoRoot and call ${method} from a session whose cwd is the Tower repository root`,
    )
  }
  const fields = /** @type {Record<string, any>} */ (row.fields)
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(fields, key)) {
      const legacy = /_/.test(key) ? ': use strict camelCase, snake_case inputs and historical aliases were removed in 3.0.0' : ': unknown input key'
      throw invalid(`${method} does not declare input key "${key}"${legacy}. Declared keys: ${Object.keys(fields).join(', ') || '(none)'}`)
    }
    if (input[key] !== undefined) validateField(method, key, fields[key], input[key])
  }
  for (const [key, spec] of Object.entries(fields)) {
    if (spec.required === true && input[key] === undefined) throw invalid(`${method} requires ${key}`)
  }
  if (method === 'mission.updateMany' && Array.isArray(input.missions)) {
    for (const [index, item] of input.missions.entries()) validateUpdateManyItem(method, index, item)
  }
  // ADR 0027: mission.plan never binds a model; a per-spawn spawnModel (or a
  // bare model field) smuggled into a planned mission item is refused, not ignored.
  if (method === 'mission.plan' && Array.isArray(input.missions)) {
    for (const [index, item] of input.missions.entries()) {
      if (!isPlainObject(item)) continue
      if (Object.hasOwn(item, 'spawnModel') || Object.hasOwn(item, 'model')) {
        throw invalid(`mission.plan missions[${index}] never binds a model: spawnModel is accepted only by agent.spawn and agent.takeover (a profile-defined spawn.models alias or "inherit")`)
      }
    }
  }
  return { ...input }
}

/** Snake_case mission fields accepted by the internal handler. */
const MISSION_FIELD_MAP = Object.freeze({
  missionId: 'id',
  clearBlockers: 'clear_blockers',
  taskDone: 'task_done',
  taskDrop: 'task_drop',
  taskDropReason: 'task_drop_reason',
  taskAdd: 'task_add',
  taskStart: 'task_start',
  taskStop: 'task_stop',
  pauseCause: 'pause_cause',
})

/**
 * Rename defined keys only; undefined values are not forwarded.
 * @param {Record<string, any>} input
 * @param {Record<string, string>} [map]
 * @param {Record<string, any>} [extra]
 */
function rename(input, map = {}, extra = {}) {
  /** @type {Record<string, any>} */
  const out = { ...extra }
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    out[map[key] ?? key] = value
  }
  return out
}

/** @param {Record<string, any>} item */
function missionFields(item) {
  const out = {}
  for (const key of MISSION_UPDATE_ITEM_KEYS) {
    const value = item[key]
    if (value === undefined) continue
    out[MISSION_FIELD_MAP[key] ?? key] = value
  }
  return out
}

/**
 * Translate validated camelCase facade input onto the internal handler input.
 * Internal names never become accepted public inputs by this map.
 * @param {string} method
 * @param {Record<string, any>} input
 * @returns {Record<string, any>}
 */
export function toLegacyArgs(method, input) {
  switch (method) {
    case 'repo.init':
      return rename(input, { autoGitInit: 'auto_git_init', snapshotDirty: 'snapshot_dirty' }, { op: 'init' })
    case 'repo.adopt': {
      const out = rename(input, { retireMissing: 'retire_missing' }, { op: 'adopt' })
      if (input.retireUnreadable !== undefined) {
        out.retireUnreadable = input.retireUnreadable
        out.retire_unreadable = input.retireUnreadable
      }
      return out
    }
    case 'repo.status':
      return rename(input, {}, { view: 'status' })
    case 'repo.gate':
      return rename(input, {}, { view: 'status', includeGate: true })
    case 'repo.doctor':
      return rename(input, {}, { view: 'doctor' })
    case 'repo.cleanup':
      return rename(input, {}, { view: 'cleanup' })
    case 'repo.teardown':
      return rename(input, { dryRun: 'dry_run' })
    case 'mission.plan':
      return rename(input, { dryRun: 'dry_run' })
    case 'mission.list':
      return rename(input, {}, { view: 'status' })
    case 'mission.get':
      return rename(input, {}, { view: 'status' })
    case 'mission.update':
      return rename(input, MISSION_FIELD_MAP)
    case 'mission.updateMany':
      return {
        ...(input.full !== undefined ? { full: input.full } : {}),
        ...(input.atomic !== undefined ? { atomic: input.atomic } : {}),
        missions: input.missions.map((item) => ({ ...missionFields(item), id: item.missionId })),
      }
    case 'mission.accept':
      return rename(input, { missionId: 'id', acceptNote: 'accept_note' }, { accept: true })
    case 'mission.complete':
    case 'mission.merge':
    case 'verify.run':
    case 'test.run':
      return rename(input)
    case 'mission.diff':
      return rename(input, {}, { view: 'diff' })
    case 'mission.preflight':
      return rename(input, {}, { view: 'preflight' })
    case 'mission.findings':
      return rename(input, {}, { view: 'findings' })
    case 'mission.requestWiden':
      return {
        id: input.missionId,
        request: {
          scope: input.scope,
          reason: input.reason,
          ...(input.allowMissingScope !== undefined ? { allowMissingScope: input.allowMissingScope } : {}),
        },
        ...(input.full !== undefined ? { full: input.full } : {}),
      }
    case 'mission.resolveWiden':
      return {
        id: input.missionId,
        resolveWiden: {
          requestId: input.requestId,
          approve: input.approve,
          ...(input.mode !== undefined ? { mode: input.mode } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
        },
        ...(input.full !== undefined ? { full: input.full } : {}),
      }
    case 'mission.foldNotes':
      return { id: input.missionId, fold_notes: true, ...(input.full !== undefined ? { full: input.full } : {}) }
    case 'mission.rebase':
      return rename(input)
    case 'agent.spawn':
      return rename(input, {}, { op: 'spawn' })
    case 'agent.takeover':
      return rename(input, {}, { op: 'takeover' })
    case 'agent.roster':
      return rename(input, {}, { view: 'roster' })
    case 'agent.get':
      return rename(input, {}, { view: 'roster' })
    case 'agent.send': {
      const out = { to: input.to, subject: input.subject, body: input.body }
      for (const key of ['scope', 'wake', 'consentRef', 'reason']) if (input[key] !== undefined) out[key] = input[key]
      if (input.preempt !== undefined) out.interrupt = input.preempt
      return out
    }
    case 'inbox.list':
      return {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.includeRead !== undefined ? { include_read: input.includeRead } : {}),
      }
    case 'inbox.ack':
      return {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.includeRead !== undefined ? { include_read: input.includeRead } : {}),
        ack: true,
      }
    case 'finding.report': {
      const out = rename(input, { suggestedFix: 'suggested_fix' }, { op: 'report' })
      return out
    }
    case 'finding.list':
      return rename(input, {}, { op: 'list' })
    case 'finding.update':
      return rename(input, {}, { op: 'update' })
    case 'lock.status':
      return { action: 'status' }
    case 'lock.clearStale':
      return rename(input, {}, { action: 'clear-stale-lock' })
    case 'lock.clearWorkspace':
      return rename(input, {}, { action: 'clear-workspace-lock' })
    case 'batch.status':
      return rename(input, {}, { action: 'status' })
    case 'batch.create':
      return rename(input, {}, { action: 'create' })
    case 'batch.close':
      return rename(input, {}, { action: 'close' })
    case 'batch.abandon':
      return rename(input, {}, { action: 'abandon' })
    case 'lease.status':
      return { action: 'status' }
    case 'lease.acquire':
      return rename(input, {}, { action: 'acquire' })
    case 'lease.release':
      return rename(input, {}, { action: 'release' })
    case 'import.snapshot':
      return { op: 'snapshot', sourcePath: input.sourcePath }
    case 'import.map':
      return rename(input, {}, { op: 'map', action: 'map' })
    // M326 (#263/#267): plan / scheduler / plan-review methods dispatch by name
    // to internal services; the camelCase input is forwarded unchanged.
    case 'mission.planDag':
    case 'mission.schedulerStatus':
    case 'mission.hotEdit':
    case 'mission.pauseScheduler':
    case 'mission.resumeScheduler':
    case 'mission.requestPlanReview':
    case 'mission.revisePlan':
    // M327 (#266 / ADR 0020): landing resource methods forward camelCase input.
    case 'landing.status':
    case 'landing.open':
    case 'landing.sync':
    case 'landing.land':
      return rename(input)
    case 'import.status':
      return { op: 'map', action: 'status' }
    default:
      return rename(input)
  }
}

/**
 * #420: derive the production-surface contract for declared read views from the
 * real routing tables instead of a second hand-maintained route list. A declared
 * view is production-reachable only when all three links agree:
 *   1. it is declared in `views` (INSPECT_VIEWS by default);
 *   2. at least one real `FACADE_ACL` method resolves to the collected internal
 *      `tower_inspect` handler (`resolveAs`), accepts valid facade input and
 *      its `toLegacyArgs` translation names that view;
 *   3. the inspect router's actual handler table (`routedViews`, the keys of
 *      tools/inspect.js INSPECT_VIEW_RUNNERS) dispatches that view.
 * Every declared view gets exactly one decision: `production` with its real
 * route targets (method, ACL access and documented roles), or `internal` only
 * when an explicit `internalOnly` declaration names the view and a non-empty
 * rationale. Anything else is `unreachable` and a problem, so deleting the
 * `repo.cleanup` ACL row or its translation while INSPECT_VIEWS.cleanup stays
 * declared reddens this contract. The declaration itself is validated both
 * ways: unknown/duplicate/reasonless entries and entries for views that are
 * actually reachable are all problems. Pure and I/O-free.
 *
 * @param {{
 *   views?: readonly string[],
 *   routedViews?: readonly string[],
 *   internalOnly?: readonly { view: string, reason: string }[],
 *   acl?: Record<string, any>,
 *   legacyArgs?: (method: string, input: Record<string, any>) => Record<string, any>,
 * }} [options]
 * @returns {{
 *   decisions: Array<
 *     | { view: string, kind: 'production', routes: Array<{ method: string, access: string, roles: string[] }> }
 *     | { view: string, kind: 'internal', reason: string }
 *     | { view: string, kind: 'unreachable', routes: [] }
 *   >,
 *   problems: string[],
 * }}
 */
export function inspectViewSurface(options = {}) {
  /** @type {string[]} */
  const problems = []
  const views = options.views ?? INSPECT_VIEWS
  const routedViews = options.routedViews ?? []
  const internalOnly = options.internalOnly ?? INTERNAL_ONLY_INSPECT_VIEWS
  const acl = options.acl ?? FACADE_ACL
  const legacyArgs = options.legacyArgs ?? toLegacyArgs

  const declared = new Set()
  const orderedViews = []
  for (const view of Array.isArray(views) ? views : []) {
    if (typeof view !== 'string' || view.trim().length === 0) {
      problems.push(`declared inspect view must be a non-empty string: ${JSON.stringify(view)}`)
      continue
    }
    if (declared.has(view)) {
      problems.push(`declared inspect view ${view} is listed more than once`)
      continue
    }
    declared.add(view)
    orderedViews.push(view)
  }
  if (orderedViews.length === 0) problems.push('no declared inspect view was provided')
  if (!Array.isArray(views)) problems.push('declared inspect views must be an array')

  /** @type {Map<string, string>} */
  const internalByView = new Map()
  if (!Array.isArray(internalOnly)) {
    problems.push('internal-only inspect view declaration must be an array')
  } else {
    for (const entry of internalOnly) {
      if (!entry || typeof entry.view !== 'string' || entry.view.trim().length === 0) {
        problems.push(`internal-only inspect view entry needs a declared view name and a non-empty rationale: ${JSON.stringify(entry)}`)
        continue
      }
      const view = entry.view
      if (internalByView.has(view)) {
        problems.push(`internal-only inspect view ${view} is listed more than once`)
        continue
      }
      if (!declared.has(view)) {
        problems.push(`internal-only inspect view ${view} is not a declared inspect view`)
      }
      const reason = typeof entry.reason === 'string' ? entry.reason.trim() : ''
      if (reason.length === 0) problems.push(`internal-only inspect view ${view} needs a non-empty rationale`)
      internalByView.set(view, reason)
    }
  }

  if (!acl || typeof acl !== 'object') {
    problems.push('facade ACL is required to derive production inspect routes')
  }
  if (!Array.isArray(routedViews)) {
    problems.push('routed inspect views (the actual inspect handler table) must be an array')
  }
  const routed = new Set(Array.isArray(routedViews) ? routedViews : [])
  /** @type {Map<string, Array<{ method: string, access: string, roles: string[] }>>} */
  const routesByView = new Map(orderedViews.map((view) => [view, []]))
  if (acl && typeof acl === 'object') {
    for (const [method, row] of Object.entries(acl)) {
      if (!row || typeof row !== 'object' || row.resolveAs !== 'tower_inspect') continue
      let legacy
      try {
        legacy = legacyArgs(method, {})
      } catch (error) {
        problems.push(`facade routing for ${method} could not be translated: ${error?.message ?? error}`)
        continue
      }
      const view = legacy && typeof legacy.view === 'string' ? legacy.view : null
      const routes = view === null ? undefined : routesByView.get(view)
      if (!routes) continue
      routes.push({
        method,
        access: typeof row.access === 'string' ? row.access : '',
        roles: Array.isArray(row.roles) ? [...row.roles] : [],
      })
    }
  }

  /** @type {Array<any>} */
  const decisions = []
  for (const view of orderedViews) {
    const routes = routesByView.get(view) ?? []
    const isRouted = routed.has(view)
    if (routes.length > 0 && isRouted) {
      if (internalByView.has(view)) {
        problems.push(
          `inspect view ${view} is listed internal-only but is production-reachable via ${routes.map((route) => route.method).join(', ')}; remove it from the internal-only declaration`,
        )
        decisions.push({ view, kind: 'internal', reason: internalByView.get(view) ?? '' })
        continue
      }
      decisions.push({ view, kind: 'production', routes })
      continue
    }
    if (internalByView.has(view)) {
      decisions.push({ view, kind: 'internal', reason: internalByView.get(view) ?? '' })
      continue
    }
    if (routes.length === 0) {
      problems.push(`declared inspect view ${view} is not reachable from any model-facing tower_script method and is not declared internal-only with a rationale`)
    } else {
      problems.push(
        `declared inspect view ${view} is mapped by tower_script method(s) ${routes.map((route) => route.method).join(', ')} but the inspect handler does not route it; add an inspect handler or declare it internal-only with a rationale`,
      )
    }
    decisions.push({ view, kind: 'unreachable', routes: [] })
  }
  return { decisions, problems }
}
