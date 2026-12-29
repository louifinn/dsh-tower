// Atomic plan revisions and hot-edit transactions (#263, ADR 0018).
//
// Every edit is one transaction over the plan draft: it validates the whole
// result (editability matrix, dependency existence, acyclicity, scope overlap
// ordering, bounds) and either commits all operations under one revision bump
// or refuses with the current revision unchanged, naming the conflicting
// neighbours or dependants. `expectedRevision` is a compare-and-set against
// `plan.revision` so two concurrent edits cannot interleave.
//
// Pure domain: the caller (`app/plan-control.js`) holds the state lock, loads
// the document, persists this draft, appends activity and emits events.
// @ts-check
import { TowerToolError } from '../errors.js'
import { nextMissionNumber, hasDependencyPath, assertAcyclic } from '../planning.js'
import { normalizeScope, validateTitle, scopesOverlap } from '../scope.js'
import { shapeFor } from '../shapes/index.js'
import { normalizeMissionInput, newMission } from '../missions/plan.js'
import { PAUSE_CAUSES } from '../mission.js'
import {
  PLAN_MAX_NODES,
  PLAN_MAX_EDGES,
  SCHEDULER_PRIORITY_MAX,
  SCHEDULER_STARVATION_TICKS,
  ensurePlanState,
  syncPlanState,
  deriveGraph,
  isPlainObject,
  boundPlanText,
  PLAN_STRING_MAX,
} from './state.js'
import {
  appendPlanRevision,
  canonicalPlanNode,
  normalizePlanText,
  PLAN_REVISION_NOTE_MAX,
} from './revisions.js'
import { legacyActiveUnownedEditRefusal } from './legacy.js'

export const HOT_EDIT_OPS = Object.freeze([
  'add', 'remove', 'rewire', 'retitle', 'retask', 'pause', 'resume', 'defer', 'annotate',
])

const MAX_OPERATIONS = 32
const MAX_DEPS = 64
const MAX_TASKS = 100
const MAX_NOTES = 200

/** @typedef {'editable'|'in-progress'|'completed'|'terminal'} EditClass */

/**
 * Editability class for one mission (ADR 0018 item 3). `active` is in progress
 * while a live worker owns it; Tower never leaves an active mission unowned,
 * so any active mission is treated as in progress until scheduler reconciliation
 * moves a dead one to paused/blocked.
 * @param {any} mission
 * @returns {EditClass}
 */
export function editClassOf(mission) {
  const status = mission?.status
  if (status === 'merged' || status === 'abandoned') return 'terminal'
  if (status === 'completed') return 'completed'
  if (status === 'active') return 'in-progress'
  return 'editable'
}

/** @param {number} index @param {string} op @param {string} reason @param {string} message @param {Record<string, any>} [extra] @returns {never} */
function refuse(index, op, reason, message, extra = {}) {
  throw new TowerToolError('plan-edit-refused', message, {
    details: { op: index, operation: op, reason, ...extra },
  })
}

/** @param {any} value @returns {string[]} */
function stringList(value) {
  if (!Array.isArray(value)) return []
  /** @type {string[]} */
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim()
    if (text.length > 0 && !out.includes(text)) out.push(text)
  }
  return out
}

/**
 * Normalize a task list for retask: non-empty trimmed strings, deduplicated,
 * bounded. Empty list is accepted only when replacing a list that already
 * exists.
 * @param {unknown} raw
 * @returns {string[]}
 */
function normalizeTaskTexts(raw) {
  if (!Array.isArray(raw)) throw new TowerToolError('invalid-argument', 'retask tasks must be an array of non-empty strings')
  if (raw.length > MAX_TASKS) throw new TowerToolError('invalid-argument', `retask tasks supports at most ${MAX_TASKS} entries`)
  /** @type {string[]} */
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new TowerToolError('invalid-argument', 'retask tasks entries must be non-empty strings')
    }
    const text = item.trim()
    if (!out.includes(text)) out.push(text)
  }
  return out
}

/**
 * Whether mission `a` may edit scope/title/tasks/deps given its class.
 * @param {number} index @param {string} op @param {any} mission
 */
function requireEditable(index, op, mission) {
  const cls = editClassOf(mission)
  if (cls === 'editable') return
  const why =
    cls === 'in-progress'
      ? 'an in-progress mission owned by a live worker is immutable graph-wise; only pause/resume/annotate/interrupt are allowed'
      : cls === 'completed'
        ? 'a completed mission keeps its history: only notes and appended tasks are allowed, with no rewiring or kind change'
        : 'a merged or abandoned mission is terminal and immutable'
  refuse(index, op, cls === 'terminal' ? 'terminal-immutable' : cls === 'completed' ? 'completed-history' : 'in-progress-immutable', `cannot ${op} mission ${mission.id}: ${why}`, { missionId: mission.id, status: mission.status })
}

/**
 * Apply one hot-edit transaction to a state draft. Returns a new state draft
 * ({...state, missions, plan}) on success; throws TowerToolError and leaves
 * the caller's state untouched on refusal.
 * @param {Record<string, any>} state
 * @param {{ expectedRevision: number, operations: any[], note?: string, allowMissingScope?: boolean }} input
 * @param {{ now?: number, knownTerminalIds?: string[], read?: { commit?: string, dirty?: string[] }, actor?: any, role?: string }} [options]
 * @returns {{ state: Record<string, any>, planRevision: number, applied: Array<Record<string, any>>, events: Array<Record<string, any>> }}
 */
export function applyHotEdit(state, input, options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now()
  if (!isPlainObject(input)) throw new TowerToolError('invalid-argument', 'hotEdit requires an object')
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new TowerToolError('invalid-argument', 'hotEdit requires expectedRevision (a non-negative integer read from mission.planDag)')
  }
  if (!Array.isArray(input.operations) || input.operations.length === 0) {
    throw new TowerToolError('invalid-argument', 'hotEdit requires at least one operation')
  }
  if (input.operations.length > MAX_OPERATIONS) {
    throw new TowerToolError('invalid-argument', `hotEdit accepts at most ${MAX_OPERATIONS} operations per transaction`)
  }
  if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > PLAN_STRING_MAX)) {
    throw new TowerToolError('invalid-argument', `hotEdit note must be a string of at most ${PLAN_STRING_MAX} characters`)
  }

  /** @type {Record<string, any>} */
  const draft = {
    ...state,
    missions: structuredClone(Array.isArray(state.missions) ? state.missions : []),
    plan: structuredClone(isPlainObject(state.plan) ? state.plan : { revision: 0, graph: { nodes: [], edges: [] }, editSeq: 0, reviewSeq: 0, reviews: [], review: null, digest: '' }),
    ...(isPlainObject(state.scheduler) ? { scheduler: structuredClone(state.scheduler) } : {}),
  }
  const plan = ensurePlanState(draft, now)
  // First synchronize the graph from the live mission list so legacy state and
  // ordinary mission updates are part of this revision's validated baseline.
  syncPlanState(draft, now)
  if (input.expectedRevision !== plan.revision) {
    throw new TowerToolError(
      'plan-revision-conflict',
      `plan revision is ${plan.revision}, but expectedRevision was ${input.expectedRevision}; re-read mission.planDag and retry`,
      { details: { expectedRevision: input.expectedRevision, currentRevision: plan.revision } },
    )
  }

  const knownIds = new Set([...draft.missions.map((m) => m.id), ...(options.knownTerminalIds ?? []).filter((id) => typeof id === 'string')])
  /** @type {any[]} */
  const applied = []
  /** Complete normalized accepted operations for the authoritative revision record (#444). */
  /** @type {any[]} */
  const acceptedOperations = []
  /** @type {string[]} */
  const touched = []
  /** @type {Map<string, Record<string, any>>} */
  const pendingMeta = new Map()
  /** Missions whose scheduler holds this explicit edit releases. */
  const releasedHolds = new Set()

  for (let index = 0; index < input.operations.length; index += 1) {
    const op = input.operations[index]
    if (!isPlainObject(op) || typeof op.op !== 'string' || !HOT_EDIT_OPS.includes(op.op)) {
      refuse(index, String(op?.op ?? ''), 'unknown-operation', `hotEdit operations[${index}].op must be one of ${HOT_EDIT_OPS.join(', ')}`, { allowed: [...HOT_EDIT_OPS] })
    }
    const kind = op.op
    const byId = (id) => draft.missions.find((mission) => mission.id === id)
    if (kind === 'add') {
      if (draft.missions.length + 1 > PLAN_MAX_NODES) {
        refuse(index, kind, 'node-limit', `adding a mission would exceed the ${PLAN_MAX_NODES}-node plan limit`, { limit: PLAN_MAX_NODES })
      }
      if (!isPlainObject(op.mission)) refuse(index, kind, 'invalid-add', `hotEdit operations[${index}] add requires a mission object`)
      const raw = { ...op.mission }
      let priority = 1
      if (raw.priority !== undefined) {
        if (!Number.isInteger(raw.priority) || raw.priority < 0 || raw.priority > SCHEDULER_PRIORITY_MAX) {
          refuse(index, kind, 'invalid-priority', `hotEdit add priority must be an integer between 0 and ${SCHEDULER_PRIORITY_MAX}`, { priority: raw.priority })
        }
        priority = raw.priority
      }
      delete raw.priority
      if (shapeFor(raw.kind).fields.readCommit === true && typeof options.read?.commit !== 'string') {
        refuse(index, kind, 'survey-read-missing', `cannot add survey mission: a survey records the commit it reads at the current base; use mission.plan to plan a survey with resolved read facts`, { kind: 'survey' })
      }
      let normalized
      try {
        normalized = normalizeMissionInput(raw, index, options.read ?? {})
      } catch (error) {
        throw new TowerToolError('invalid-argument', `hotEdit operations[${index}] add: ${String(error?.message ?? error).replace(/^\[tower:[^\]]+\]\s*/, '')}`, { cause: error })
      }
      const rawDeps = normalized.deps
      if (rawDeps.length > MAX_DEPS) refuse(index, kind, 'too-many-deps', `mission depends on ${rawDeps.length} missions; at most ${MAX_DEPS} are supported`, { limit: MAX_DEPS })
      const unknownDeps = rawDeps.filter((dep) => !knownIds.has(dep))
      if (unknownDeps.length > 0) {
        refuse(index, kind, 'missing-dependency', `cannot add mission: unknown dependenc${unknownDeps.length === 1 ? 'y' : 'ies'} ${unknownDeps.join(', ')}`, { missingDependencies: unknownDeps })
      }
      const start = nextMissionNumber([...draft.missions, ...[...knownIds].map((id) => ({ id }))])
      const id = `M${start}`
      const created = newMission(id, normalized, now)
      /** @type {Record<string, any>} */ const createdRecord = /** @type {any} */ (created)
      createdRecord.priority = priority
      draft.missions.push(createdRecord)
      knownIds.add(id)
      pendingMeta.set(id, { priority, addedBy: 'edit', paused: false })
      touched.push(id)
      applied.push({ op: 'add', missionId: id, priority })
      acceptedOperations.push({ op: 'add', missionId: id, mission: canonicalPlanNode(createdRecord, { priority }) })
      continue
    }
    if (kind === 'resume' && typeof op.missionId === 'string') {
      // Resume is the one operation that can apply to an in-progress mission
      // (clearing a scheduling pause without touching the live worker).
      const mission = byId(op.missionId)
      if (!mission) refuse(index, kind, 'unknown-mission', `hotEdit resume: unknown mission "${String(op.missionId)}"`, { missionId: op.missionId })
      const cls = editClassOf(mission)
      const held = Array.isArray(draft.scheduler?.holds) && draft.scheduler.holds.some((hold) => hold && hold.missionId === mission.id)
      if (cls === 'terminal') {
        refuse(index, kind, 'terminal-immutable', `cannot resume mission ${mission.id}: a ${mission.status} mission cannot be resumed`, { missionId: mission.id, status: mission.status })
      }
      if (cls === 'completed') {
        // Completed history is append-only. The single exception is an explicit
        // resume that releases a durable scheduler hold (for example a failed or
        // dead reviewer, or a refused merge): it clears the scheduling condition
        // without editing mission status, tasks or acceptance.
        if (!held) {
          refuse(index, kind, 'completed-history', `cannot resume mission ${mission.id}: a completed mission only accepts an explicit resume that releases a scheduler hold`, { missionId: mission.id, status: mission.status })
        }
        pendingMeta.set(mission.id, { paused: false })
        mission.updatedAt = now
        releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'resume', missionId: mission.id, schedulingOnly: true, holdReleased: true })
        acceptedOperations.push({ op: 'resume', missionId: mission.id, schedulingOnly: true, holdReleased: true })
        continue
      }
      if (mission.status === 'active') {
        pendingMeta.set(mission.id, { paused: false })
        mission.updatedAt = now
        if (held) releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'resume', missionId: mission.id, schedulingOnly: true })
        acceptedOperations.push({ op: 'resume', missionId: mission.id, schedulingOnly: true, holdReleased: held === true })
        continue
      }
      if (mission.status === 'blocked') {
        const blockers = Array.isArray(mission.blockers) ? mission.blockers : []
        const recoverable = blockers.length > 0 && blockers.every((blocker) => String(blocker).includes('worker-died'))
        if (!recoverable) {
          refuse(index, kind, 'blocked-not-recoverable', `cannot resume blocked mission ${mission.id}: blockers ${blockers.join('; ') || '(none)'} are not worker-death blockers; resolve the named blockers through their owning flow first`, { missionId: mission.id, blockers })
        }
        mission.blockers = []
        // blocked -> active -> paused -> planned is the declared transition path
        // back to an unspawned planned node; each step is applied in this one
        // validated transaction, and no worker is running on the node.
        mission.status = 'active'
        mission.pauseCause = 'failure'
        mission.status = 'paused'
        mission.status = 'planned'
        delete mission.pauseCause
      } else if (mission.status === 'paused') {
        mission.status = 'planned'
        delete mission.pauseCause
      }
      pendingMeta.set(mission.id, { paused: false })
      mission.updatedAt = now
      if (held) releasedHolds.add(mission.id)
      touched.push(mission.id)
      applied.push({ op: 'resume', missionId: mission.id })
      acceptedOperations.push({ op: 'resume', missionId: mission.id, schedulingOnly: false, holdReleased: held === true })
      continue
    }
    const missionId = op.missionId
    if (typeof missionId !== 'string' || missionId.trim().length === 0) {
      refuse(index, kind, 'missing-mission-id', `hotEdit operations[${index}] ${kind} requires missionId`)
    }
    const mission = byId(missionId)
    if (!mission) refuse(index, kind, 'unknown-mission', `hotEdit ${kind}: unknown mission "${missionId}"`, { missionId })
    // #452: unresolved legacy active-unowned content edits are refused before
    // any mutation with explicit legacy guidance (ordinary paused/active rules
    // remain unchanged otherwise).
    const legacyRefusal = legacyActiveUnownedEditRefusal(state, mission, kind, index)
    if (legacyRefusal) throw legacyRefusal
    switch (kind) {
      case 'remove': {
        const cls = editClassOf(mission)
        if (cls !== 'editable') {
          refuse(index, kind, cls === 'terminal' ? 'terminal-immutable' : cls === 'completed' ? 'completed-history' : 'in-progress-immutable', `cannot remove mission ${mission.id}: ${cls === 'in-progress' ? 'a live worker owns it' : cls === 'completed' ? 'completed missions keep their history' : 'it is terminal'}`, { missionId: mission.id, status: mission.status })
        }
        const dependants = draft.missions.filter((other) => other.id !== mission.id && Array.isArray(other.deps) && other.deps.includes(mission.id)).map((other) => other.id)
        if (dependants.length > 0) {
          refuse(index, kind, 'has-dependants', `cannot remove mission ${mission.id}: dependants ${dependants.join(', ')} still declare it as a dependency`, { missionId: mission.id, dependants })
        }
        draft.missions = draft.missions.filter((other) => other.id !== mission.id)
        // A removed mission is no longer a live dependency target: later
        // operations in this same transaction cannot add/rewire onto it.
        knownIds.delete(mission.id)
        pendingMeta.delete(mission.id)
        releasedHolds.add(mission.id)
        applied.push({ op: 'remove', missionId: mission.id })
        acceptedOperations.push({ op: 'remove', missionId: mission.id })
        break
      }
      case 'rewire': {
        requireEditable(index, kind, mission)
        if (!Array.isArray(op.deps)) refuse(index, kind, 'invalid-rewire', `hotEdit rewire for ${mission.id} requires a deps array`)
        const deps = stringList(op.deps)
        if (deps.length !== op.deps.length) refuse(index, kind, 'invalid-rewire', `hotEdit rewire for ${mission.id}: deps must be non-empty unique mission ids`)
        if (deps.length > MAX_DEPS) refuse(index, kind, 'too-many-deps', `mission ${mission.id} depends on ${deps.length} missions; at most ${MAX_DEPS} are supported`, { limit: MAX_DEPS })
        if (deps.includes(mission.id)) refuse(index, kind, 'cycle', `cannot rewire mission ${mission.id} onto itself: ${mission.id} -> ${mission.id} forms a cycle`, { cycle: [mission.id, mission.id], neighbours: [mission.id] })
        const unknownDeps = deps.filter((dep) => !knownIds.has(dep))
        if (unknownDeps.length > 0) refuse(index, kind, 'missing-dependency', `cannot rewire mission ${mission.id}: unknown dependenc${unknownDeps.length === 1 ? 'y' : 'ies'} ${unknownDeps.join(', ')}`, { missingDependencies: unknownDeps })
        mission.deps = deps
        mission.updatedAt = now
        releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'rewire', missionId: mission.id, deps: [...deps] })
        acceptedOperations.push({ op: 'rewire', missionId: mission.id, deps: [...deps] })
        break
      }
      case 'retitle': {
        requireEditable(index, kind, mission)
        let title
        try {
          title = validateTitle(op.title)
        } catch (error) {
          throw new TowerToolError('invalid-argument', `hotEdit retitle: ${String(error?.message ?? error).replace(/^\[tower:[^\]]+\]\s*/, '')}`, { cause: error })
        }
        mission.title = title
        mission.updatedAt = now
        releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'retitle', missionId: mission.id })
        acceptedOperations.push({ op: 'retitle', missionId: mission.id, title: mission.title })
        break
      }
      case 'retask': {
        const cls = editClassOf(mission)
        if (cls === 'in-progress' || cls === 'terminal') requireEditable(index, kind, mission)
        const given = ['tasks', 'context', 'scope'].filter((key) => op[key] !== undefined)
        if (given.length === 0) refuse(index, kind, 'invalid-retask', `hotEdit retask for ${mission.id} requires tasks, context or scope`)
        const shape = shapeFor(mission.kind)
        if (cls === 'completed' && (op.context !== undefined || op.scope !== undefined)) {
          refuse(index, kind, 'completed-history', `cannot retask completed mission ${mission.id}: completed missions may only append tasks, not change context or scope`, { missionId: mission.id })
        }
        if (op.tasks !== undefined) {
          const texts = normalizeTaskTexts(op.tasks)
          if (cls === 'completed') {
            const existing = Array.isArray(mission.tasks) ? mission.tasks : []
            const prior = existing.map((task) => (typeof task === 'string' ? task : String(task?.text ?? '')))
            const prefixOk = prior.every((text, i) => texts[i] === text)
            if (!prefixOk) {
              refuse(index, kind, 'completed-history', `cannot retask completed mission ${mission.id}: a completed mission's tasks are append-only (existing tasks must be kept unchanged and new tasks appended)`, { missionId: mission.id })
            }
            for (const text of texts.slice(prior.length)) existing.push({ text, status: 'open' })
            mission.tasks = existing
          } else {
            if (texts.length > MAX_TASKS) refuse(index, kind, 'invalid-retask', `mission ${mission.id} supports at most ${MAX_TASKS} tasks`)
            mission.tasks = texts.map((text) => ({ text, status: 'open' }))
          }
        }
        if (op.context !== undefined) {
          if (typeof op.context !== 'string') throw new TowerToolError('invalid-argument', `hotEdit retask context for ${mission.id} must be a string`)
          mission.context = op.context.slice(0, 4096)
        }
        if (op.scope !== undefined) {
          if (!shape.reach.ownsPaths) refuse(index, kind, 'invalid-scope', `mission ${mission.id} is a ${shape.kind}: it reads a commit and does not own a write scope`)
          if (!Array.isArray(op.scope)) refuse(index, kind, 'invalid-scope', `hotEdit retask scope for ${mission.id} must be an array of globs`)
          let scope
          try {
            scope = normalizeScope(op.scope)
          } catch (error) {
            throw new TowerToolError('invalid-argument', `hotEdit retask scope for ${mission.id}: ${String(error?.message ?? error).replace(/^\[tower:[^\]]+\]\s*/, '')}`, { cause: error })
          }
          mission.scope = scope
        }
        mission.updatedAt = now
        releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'retask', missionId: mission.id, fields: given })
        acceptedOperations.push({
          op: 'retask',
          missionId: mission.id,
          fields: given,
          ...(op.tasks !== undefined ? { tasks: (Array.isArray(mission.tasks) ? mission.tasks : []).map((task) => (typeof task === 'string' ? { text: task, status: 'open' } : { text: task?.text ?? '', status: task?.status ?? 'open' })) } : {}),
          ...(op.context !== undefined ? { context: mission.context } : {}),
          ...(op.scope !== undefined ? { scope: Array.isArray(mission.scope) ? [...mission.scope] : [] } : {}),
        })
        break
      }
      case 'pause': {
        const cls = editClassOf(mission)
        if (cls === 'terminal' || cls === 'completed') {
          refuse(index, kind, cls === 'terminal' ? 'terminal-immutable' : 'completed-history', `cannot pause mission ${mission.id}: a ${mission.status} mission cannot be paused`, { missionId: mission.id, status: mission.status })
        }
        const cause = op.cause === undefined ? 'user' : op.cause
        if (!PAUSE_CAUSES.includes(cause)) refuse(index, kind, 'invalid-pause', `hotEdit pause cause must be one of ${PAUSE_CAUSES.join(', ')}`, { cause })
        if (cls === 'in-progress') {
          // A live worker is never killed or orphaned by a graph edit: pause
          // only stops the scheduler from starting follow-up steps for it.
          pendingMeta.set(mission.id, { paused: true })
          applied.push({ op: 'pause', missionId: mission.id, schedulingOnly: true })
          acceptedOperations.push({ op: 'pause', missionId: mission.id, cause, schedulingOnly: true })
          break
        }
        if (mission.status === 'planned') {
          mission.status = 'paused'
          mission.pauseCause = cause
        }
        pendingMeta.set(mission.id, { paused: true })
        mission.updatedAt = now
        touched.push(mission.id)
        applied.push({ op: 'pause', missionId: mission.id, cause })
        acceptedOperations.push({ op: 'pause', missionId: mission.id, cause, schedulingOnly: false })
        break
      }
      case 'defer': {
        requireEditable(index, kind, mission)
        if (typeof op.deferred !== 'boolean') refuse(index, kind, 'invalid-defer', `hotEdit defer for ${mission.id} requires deferred: true or false`)
        if (op.deferred) mission.deferred = true
        else delete mission.deferred
        mission.updatedAt = now
        releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'defer', missionId: mission.id, deferred: op.deferred })
        acceptedOperations.push({ op: 'defer', missionId: mission.id, deferred: op.deferred })
        break
      }
      case 'annotate': {
        const cls = editClassOf(mission)
        if (cls === 'terminal') refuse(index, kind, 'terminal-immutable', `cannot annotate mission ${mission.id}: a merged or abandoned mission is terminal and immutable`, { missionId: mission.id })
        if (typeof op.note !== 'string' || op.note.trim().length === 0) refuse(index, kind, 'invalid-note', `hotEdit annotate for ${mission.id} requires a non-empty note`)
        if (!Array.isArray(mission.notes)) mission.notes = []
        if (mission.notes.length >= MAX_NOTES) refuse(index, kind, 'note-limit', `mission ${mission.id} already carries ${MAX_NOTES} notes; the plan note cap prevents unbounded state`, { missionId: mission.id })
        const normalizedNote = normalizePlanText(op.note.trim())
        mission.notes.push(boundPlanText(`[plan r${plan.revision + 1}] ${normalizedNote}`, 1000))
        mission.updatedAt = now
        releasedHolds.add(mission.id)
        touched.push(mission.id)
        applied.push({ op: 'annotate', missionId: mission.id })
        acceptedOperations.push({ op: 'annotate', missionId: mission.id, note: boundPlanText(normalizedNote, PLAN_REVISION_NOTE_MAX) })
        break
      }
      default:
        refuse(index, kind, 'unknown-operation', `hotEdit operations[${index}].op "${kind}" is not supported`)
    }
  }

  // Rebuild the graph with preserved scheduler-owned node annotations, apply
  // pending metadata from this transaction, then validate the whole result.
  const priorGraph = deriveGraph(draft.missions, plan.graph)
  for (const node of priorGraph.nodes) {
    const meta = pendingMeta.get(node.id)
    if (meta) {
      if (meta.priority !== undefined) node.priority = meta.priority
      if (meta.addedBy !== undefined) node.addedBy = meta.addedBy
      if (meta.paused !== undefined) node.paused = meta.paused
    }
  }
  plan.graph = priorGraph
  const nodeById = new Map(priorGraph.nodes.map((node) => [node.id, node]))
  const missionById = new Map(draft.missions.map((mission) => [mission.id, mission]))

  // 1. Dependency existence (edges may name archived terminal missions).
  for (const mission of draft.missions) {
    for (const dep of mission.deps ?? []) {
      if (!knownIds.has(dep)) {
        refuse(0, 'validate', 'missing-dependency', `mission ${mission.id} depends on unknown mission "${dep}"`, { missionId: mission.id, missingDependencies: [dep] })
      }
    }
  }
  // 2. Acyclicity over the resulting missions (archived ids are leaves).
  try {
    assertAcyclic(draft.missions.map((mission) => ({ id: mission.id, deps: (mission.deps ?? []).filter((dep) => missionById.has(dep)) })))
  } catch (error) {
    const message = String(error?.message ?? error)
    const match = /cycle:\s*(.+)$/.exec(message)
    const cycle = match ? match[1].split('->').map((part) => part.trim()) : []
    refuse(0, 'validate', 'cycle', `plan edit refused: ${message}`, { cycle, neighbours: [...new Set(cycle)] })
  }
  // 3. Scope overlap ordering: open owning-path missions whose scopes overlap
  // must be ordered by a dependency path. Refusal names both neighbours.
  const open = draft.missions.filter((mission) => {
    const shape = shapeFor(mission.kind)
    return shape.reach.ownsPaths && !shape.isTerminal(mission.status) && mission.deferred !== true
  })
  for (let i = 0; i < open.length; i += 1) {
    for (let j = i + 1; j < open.length; j += 1) {
      const a = open[i]
      const b = open[j]
      if (!scopesOverlap(a.scope ?? [], b.scope ?? [], { caseInsensitive: state.caseInsensitive === true })) continue
      if (hasDependencyPath(missionById, a.id, b.id) || hasDependencyPath(missionById, b.id, a.id)) continue
      const shared = (a.scope ?? []).filter((entry) => scopesOverlap([entry], b.scope ?? [], { caseInsensitive: state.caseInsensitive === true }))
      refuse(0, 'validate', 'scope-conflict', `plan edit refused: missions ${a.id} and ${b.id} have overlapping scopes${shared.length > 0 ? ` (${shared.slice(0, 3).join(', ')})` : ''} with no dependency ordering; rewire one to depend on the other or change the scope`, { neighbours: [a.id, b.id], missionIds: [a.id, b.id], overlapping: shared })
    }
  }
  // 4. Edge bound.
  if (priorGraph.edges.length > PLAN_MAX_EDGES) {
    refuse(0, 'validate', 'edge-limit', `plan graph would have ${priorGraph.edges.length} edges, above the ${PLAN_MAX_EDGES}-edge limit`, { limit: PLAN_MAX_EDGES })
  }

  plan.revision += 1
  plan.editSeq = (Number.isInteger(plan.editSeq) ? plan.editSeq : 0) + 1
  plan.digest = ''
  syncPlanState(draft, now)
  plan.updatedAt = now
  // #444: append exactly one immutable authoritative record in the same draft
  // as the accepted edit. Validation and CAS already passed; any refusal above
  // threw before reaching this point, so no revision number was consumed.
  appendPlanRevision(draft, {
    revision: plan.revision,
    previousRevision: plan.revision - 1,
    operations: acceptedOperations,
    actor: options.actor,
    role: options.role,
    at: now,
    ...(input.note !== undefined ? { reason: input.note } : {}),
  })
  if (releasedHolds.size > 0 && Array.isArray(draft.scheduler?.holds)) {
    draft.scheduler.holds = draft.scheduler.holds.filter((hold) => !hold || !releasedHolds.has(hold.missionId))
  }
  // Any plan edit invalidates a previous plan-review pass. With auto review
  // enabled the app layer re-arms a pending review for the new revision; here
  // we only mark the stale state so no reader can reuse the old pass.
  if (isPlainObject(plan.review) && plan.review.status === 'passed') {
    plan.review = { ...plan.review, status: 'stale', invalidatedBy: plan.revision, invalidatedAt: now }
  } else if (isPlainObject(plan.review)) {
    plan.review = { ...plan.review, revision: plan.revision, status: plan.review.status === 'off' ? 'off' : 'pending', pendingSince: now }
  }
  draft.plan = plan
  return {
    state: draft,
    planRevision: plan.revision,
    applied,
    events: [{ type: 'plan.revised', revision: plan.revision, at: now, operations: applied.map((entry) => entry.op), touched: [...new Set(touched)], ...(input.note ? { note: boundPlanText(input.note, PLAN_STRING_MAX) } : {}) }],
  }
}

/**
 * Pure scheduler-readiness helper used by tests and the hot-edit preview.
 * @param {Record<string, any>} state
 * @param {string[]} [missionIds]
 */
export function currentPlanRevision(state, missionIds) {
  const graph = deriveGraph(state.missions ?? [])
  return {
    revision: Number.isInteger(state.plan?.revision) ? state.plan.revision : 0,
    nodes: missionIds ? graph.nodes.filter((node) => missionIds.includes(node.id)) : graph.nodes,
    edges: graph.edges,
  }
}

export { SCHEDULER_STARVATION_TICKS }
