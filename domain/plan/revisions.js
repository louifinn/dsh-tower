// Authoritative plan revision ledger (#444, ADR 0031).
//
// One optional additive `plan.revisionLog[]` array on existing schema v5 is the
// authority for the plan-cycle revision history. Each accepted plan creation or
// hot edit appends exactly one immutable record in the same durable state
// transaction as the plan change; refusals and failed writes append nothing.
//
// The canonical snapshot stores only plan-bearing content and the plan metadata
// that governs execution: no status/ownership/attempt/review/evidence/runtime
// fields, no operator note bodies outside the bounded reason, and never raw
// prompts, transcripts, outputs or reasoning. Canonical JSON sorts object keys,
// preserves the absent-vs-null distinction, normalizes text to NFC and LF, and
// is hashed with SHA-256. This module is pure domain: no clock, lock or I/O.
// @ts-check
import { createHash } from 'node:crypto'
import { sanitizePlanAuditText } from './audit-text.js'

export const PLAN_REVISION_LEDGER_FIELD = 'revisionLog'
export const PLAN_REVISION_OPERATIONS = Object.freeze([
  'plan', 'add', 'remove', 'rewire', 'retitle', 'retask', 'pause', 'resume', 'defer', 'annotate',
])
export const PLAN_REVISION_METADATA_DEFAULT_LIMIT = 20
export const PLAN_REVISION_METADATA_MAX_LIMIT = 100
export const PLAN_REVISION_ACTOR_MAX = 120
export const PLAN_REVISION_ROLE_MAX = 40
export const PLAN_REVISION_REASON_MAX = 4000
export const PLAN_REVISION_NOTE_MAX = 1000
export const PLAN_SNAPSHOT_MAX_NODES = 200
export const PLAN_SNAPSHOT_MAX_EDGES = 1000
const SHA256_HEX = /^[0-9a-f]{64}$/
const SNAPSHOT_KEYS = new Set(['nodes', 'edges'])
const NODE_KEYS = new Set([
  'id', 'title', 'kind', 'scope', 'tasks', 'context', 'references', 'reviewPolicy',
  'reviewExemptionReason', 'artifacts', 'landing', 'readCommit', 'readDirty', 'deps',
  'deferred', 'priority',
])
/** #445: exported canonical node key vocabulary for attempt snapshot validation/replay. */
export const PLAN_SNAPSHOT_NODE_KEYS = Object.freeze([...NODE_KEYS].sort())
const TASK_KEYS = new Set(['text', 'status'])
const INPUT_TASK_KEYS = new Set(['text'])
const EDGE_KEYS = new Set(['from', 'to'])
const RECORD_KEYS = new Set(['revision', 'previousRevision', 'operations', 'actor', 'role', 'at', 'reason', 'digest', 'snapshot'])
const OPERATION_KEYS = Object.freeze({
  plan: new Set(['op', 'missions']),
  add: new Set(['op', 'missionId', 'mission']),
  remove: new Set(['op', 'missionId']),
  rewire: new Set(['op', 'missionId', 'deps']),
  retitle: new Set(['op', 'missionId', 'title']),
  retask: new Set(['op', 'missionId', 'fields', 'tasks', 'context', 'scope']),
  pause: new Set(['op', 'missionId', 'cause', 'schedulingOnly']),
  resume: new Set(['op', 'missionId', 'schedulingOnly', 'holdReleased']),
  defer: new Set(['op', 'missionId', 'deferred']),
  annotate: new Set(['op', 'missionId', 'note']),
})
const RETASK_FIELDS = Object.freeze(['tasks', 'context', 'scope'])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {value is string} */
function isString(value) {
  return typeof value === 'string'
}

/** @param {unknown} value @returns {value is unknown[]} */
function isArray(value) {
  return Array.isArray(value)
}

/**
 * Stable text normalization for canonical plan content and metadata: Unicode
 * NFC, CRLF and lone CR folded to LF. Never trims or otherwise edits content.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePlanText(value) {
  return String(value).normalize('NFC').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

/** @param {unknown} value @param {number} max @returns {string} */
function clippedText(value, max) {
  const text = normalizePlanText(value ?? '')
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/** @param {any} a @param {any} b @returns {number} */
function comparePlanIds(a, b) {
  const left = String(a)
  const right = String(b)
  const lm = /^M(\d+)$/.exec(left)
  const rm = /^M(\d+)$/.exec(right)
  if (lm && rm) {
    const delta = Number(lm[1]) - Number(rm[1])
    if (delta !== 0) return delta
  }
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Recursively canonicalize a JSON-like value: strings NFC+LF, object keys
 * sorted, undefined object properties omitted (absent), explicit null kept,
 * arrays ordered, non-finite numbers and unsupported values rejected.
 * @param {any} value
 * @param {Set<any>} [seen]
 * @returns {any}
 */
export function canonicalizePlanValue(value, seen = new Set()) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') return normalizePlanText(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical plan value contains a non-finite number')
    return Object.is(value, -0) ? 0 : value
  }
  if (value === undefined) return undefined
  if (typeof value !== 'object') throw new TypeError(`canonical plan value contains an unsupported ${typeof value}`)
  if (seen.has(value)) throw new TypeError('canonical plan value contains a cycle')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => {
        const normalized = canonicalizePlanValue(entry, seen)
        return normalized === undefined ? null : normalized
      })
    }
    /** @type {Record<string, any>} */
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const normalized = canonicalizePlanValue(value[key], seen)
      if (normalized !== undefined) out[key] = normalized
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * Canonical JSON encoding: compact, recursively sorted keys, NFC+LF strings,
 * absent-vs-null preserved. The encoding is deterministic across key insertion
 * order and JSON-equivalent inputs.
 * @param {any} value
 * @returns {string}
 */
export function canonicalPlanJson(value) {
  const normalized = canonicalizePlanValue(value)
  return JSON.stringify(normalized === undefined ? null : normalized)
}

/**
 * Deterministic SHA-256 hex digest of canonical JSON. This is the foundation
 * later attempt/evidence tickets reuse for plan-bearing input identity.
 * @param {any} value
 * @returns {string}
 */
export function canonicalPlanDigest(value) {
  return createHash('sha256').update(canonicalPlanJson(value), 'utf8').digest('hex')
}

/**
 * One canonical plan node: only plan-bearing fields and scheduler-plan metadata
 * (priority/deferred). Runtime status, ownership, notes, reviews, evidence,
 * test runs, worktrees, acceptance and transcripts are deliberately excluded.
 * @param {Record<string, any>} mission
 * @param {{ priority?: number }} [meta]
 * @returns {Record<string, any>}
 */
export function canonicalPlanNode(mission, meta = {}) {
  /** @type {Record<string, any>} */
  const node = {
    id: String(mission?.id ?? ''),
    title: typeof mission?.title === 'string' ? mission.title : '',
    kind: typeof mission?.kind === 'string' && mission.kind.length > 0 ? mission.kind : 'build',
    scope: Array.isArray(mission?.scope) ? mission.scope.filter((entry) => typeof entry === 'string') : [],
    tasks: Array.isArray(mission?.tasks)
      ? mission.tasks.map((task) => {
        if (typeof task === 'string') return { text: task, status: 'open' }
        return {
          text: typeof task?.text === 'string' ? task.text : String(task?.text ?? ''),
          status: typeof task?.status === 'string' && task.status.length > 0 ? task.status : 'open',
        }
      })
      : [],
    context: typeof mission?.context === 'string' ? mission.context : '',
    references: Array.isArray(mission?.references) ? mission.references.filter((entry) => typeof entry === 'string') : [],
    reviewPolicy: typeof mission?.reviewPolicy === 'string' && mission.reviewPolicy.length > 0 ? mission.reviewPolicy : 'required-clean',
    reviewExemptionReason: typeof mission?.reviewExemptionReason === 'string' ? mission.reviewExemptionReason : '',
    deps: Array.isArray(mission?.deps) ? [...new Set(mission.deps.filter((entry) => typeof entry === 'string'))] : [],
    deferred: mission?.deferred === true,
    priority: typeof meta.priority === 'number' && Number.isInteger(meta.priority) ? Math.max(0, Math.min(9, meta.priority)) : 0,
  }
  if (Array.isArray(mission?.artifacts)) node.artifacts = mission.artifacts.filter((entry) => typeof entry === 'string')
  if (typeof mission?.landing === 'string') node.landing = mission.landing
  if (typeof mission?.readCommit === 'string') node.readCommit = mission.readCommit
  if (Array.isArray(mission?.readDirty)) node.readDirty = mission.readDirty.filter((entry) => typeof entry === 'string')
  return /** @type {Record<string, any>} */ (canonicalizePlanValue(node))
}

/**
 * #445: canonical plan-bearing execution input for one node. It is the #444
 * canonical plan node with mutable task progress (`tasks[].status`) removed:
 * tasks contribute only their text/content, matching planDigest. Plan revision
 * snapshots keep their historical planned task statuses; attempts, attempt
 * coverage and plan-level input digests bind plan content, never progress.
 * @param {Record<string, any>} mission
 * @param {{ priority?: number }} [meta]
 * @returns {Record<string, any>}
 */
export function canonicalPlanInputNode(mission, meta = {}) {
  const node = canonicalPlanNode(mission, meta)
  if (Array.isArray(node.tasks)) node.tasks = node.tasks.map((task) => ({ text: task.text }))
  return /** @type {Record<string, any>} */ (canonicalizePlanValue(node))
}

/**
 * Complete canonical snapshot of the current plan content: nodes sorted by
 * mission id with canonical plan fields and priority metadata, plus dependency
 * edges derived from each node's deps and sorted deterministically.
 * @param {Record<string, any>} state
 * @returns {{ nodes: Array<Record<string, any>>, edges: Array<{ from: string, to: string }> }}
 */
export function canonicalPlanSnapshot(state) {
  const plan = isPlainObject(state?.plan) ? state.plan : {}
  /** @type {Map<string, Record<string, any>>} */
  const priorNodes = new Map()
  for (const node of Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []) {
    if (isPlainObject(node) && typeof node.id === 'string') priorNodes.set(node.id, node)
  }
  const nodes = (Array.isArray(state?.missions) ? state.missions : [])
    .filter((mission) => isPlainObject(mission) && typeof mission.id === 'string' && mission.id.length > 0)
    .map((mission) => canonicalPlanNode(mission, { priority: priorNodes.get(mission.id)?.priority }))
    .sort((a, b) => comparePlanIds(a.id, b.id))
  /** @type {Array<{ from: string, to: string }>} */
  const edges = []
  for (const node of nodes) {
    for (const dep of node.deps) edges.push({ from: dep, to: node.id })
  }
  edges.sort((a, b) => comparePlanIds(a.from, b.from) || comparePlanIds(a.to, b.to))
  return /** @type {{ nodes: Array<Record<string, any>>, edges: Array<{ from: string, to: string }> }} */ (canonicalizePlanValue({ nodes, edges }))
}

/**
 * #445: complete canonical plan-input snapshot used for plan-level evidence
 * digests (for example plan auto-review). It is canonicalPlanSnapshot with
 * mutable task progress stripped from each node, so ordinary task_start/done
 * never stales a plan pass while plan-bearing content changes still do.
 * @param {Record<string, any>} state
 * @returns {{ nodes: Array<Record<string, any>>, edges: Array<{ from: string, to: string }> }}
 */
export function canonicalPlanInputSnapshot(state) {
  const snapshot = canonicalPlanSnapshot(state)
  return /** @type {{ nodes: Array<Record<string, any>>, edges: Array<{ from: string, to: string }> }} */ (canonicalizePlanValue({
    nodes: snapshot.nodes.map((node) => ({
      ...node,
      tasks: Array.isArray(node.tasks) ? node.tasks.map((task) => ({ text: task.text })) : [],
    })),
    edges: snapshot.edges,
  }))
}

/**
 * Canonical digest of a complete plan snapshot (or any plan-bearing value).
 * @param {any} snapshot
 * @returns {string}
 */
export function planSnapshotDigest(snapshot) {
  return canonicalPlanDigest(snapshot)
}

/**
 * Normalize the acting identity recorded on a revision. Internal automation
 * calls without an explicit actor default to the tower operator identity.
 * @param {unknown} actor
 * @param {unknown} [fallbackRole]
 * @returns {{ actor: string, role: string }}
 */
export function normalizePlanActor(actor, fallbackRole) {
  if (isPlainObject(actor)) {
    const name = typeof actor.name === 'string' && actor.name.trim().length > 0 ? actor.name.trim() : 'tower'
    const role = typeof actor.role === 'string' && actor.role.trim().length > 0 ? actor.role.trim() : (typeof fallbackRole === 'string' && fallbackRole.trim() ? fallbackRole.trim() : 'tower')
    return { actor: clippedText(name, PLAN_REVISION_ACTOR_MAX), role: clippedText(role, PLAN_REVISION_ROLE_MAX) }
  }
  const name = typeof actor === 'string' && actor.trim().length > 0 ? actor.trim() : 'tower'
  const role = typeof fallbackRole === 'string' && fallbackRole.trim().length > 0 ? fallbackRole.trim() : 'tower'
  return { actor: clippedText(name, PLAN_REVISION_ACTOR_MAX), role: clippedText(role, PLAN_REVISION_ROLE_MAX) }
}

/**
 * Append exactly one immutable revision record to the state draft. The caller
 * has already validated the accepted transaction and holds the state lock; the
 * snapshot and digest are computed here from the resulting plan so a record
 * can never describe a half-applied draft.
 * @param {Record<string, any>} state
 * @param {{ revision: number, previousRevision: number, operations: any[], actor?: unknown, role?: unknown, at: number, reason?: string }} input
 * @returns {Record<string, any>}
 */
export function appendPlanRevision(state, input) {
  if (!isPlainObject(state?.plan)) throw new TypeError('appendPlanRevision requires a plan state draft')
  const plan = state.plan
  const snapshot = canonicalPlanSnapshot(state)
  const digest = planSnapshotDigest(snapshot)
  const identity = normalizePlanActor(input.actor, input.role)
  if (input.reason !== undefined && typeof input.reason !== 'string') throw new TypeError('plan revision reason must be a string when supplied')
  /** @type {Record<string, any>} */
  const record = {
    revision: input.revision,
    previousRevision: input.previousRevision,
    operations: canonicalizePlanValue(Array.isArray(input.operations) ? input.operations : []),
    actor: identity.actor,
    role: identity.role,
    at: input.at,
    ...(input.reason !== undefined ? { reason: sanitizePlanAuditText(normalizePlanText(input.reason), PLAN_REVISION_REASON_MAX) } : {}),
    digest,
    snapshot,
  }
  if (!Array.isArray(plan.revisionLog)) plan.revisionLog = []
  plan.revisionLog.push(record)
  return record
}

/**
 * Read-only authoritative ledger array from a plan record (absent = no history,
 * as on legacy rc.4/rc.5 documents).
 * @param {any} plan
 * @returns {Array<Record<string, any>>}
 */
export function planRevisionLog(plan) {
  return isPlainObject(plan) && Array.isArray(plan.revisionLog) ? plan.revisionLog : []
}

/**
 * Authorized metadata projection of one revision. Operators (tower) see
 * actor/role and supplied reason; other roles receive only bounded
 * identity/digest metadata. The `operations` list is always a bounded summary
 * (never full mission bodies, annotations or reasons); replay of a chosen
 * revision for an operator adds `fullOperations: true` to return the complete
 * normalized accepted operations inside `planReplay.metadata`. The snapshot is
 * never part of list metadata.
 * @param {Record<string, any>} record
 * @param {{ operator?: boolean, fullOperations?: boolean }} [options]
 * @returns {Record<string, any>}
 */
export function projectPlanRevisionMetadata(record, options = {}) {
  const operator = options.operator !== false
  /** @type {Record<string, any>} */
  const base = {
    revision: record.revision,
    previousRevision: record.previousRevision,
    at: record.at,
    digest: record.digest,
  }
  const summary = (Array.isArray(record.operations) ? record.operations : []).map((operation) => {
    /** @type {Record<string, any>} */
    const row = { op: operation?.op ?? 'unknown' }
    if (typeof operation?.missionId === 'string') row.missionId = operation.missionId
    if (operation?.op === 'plan' && Array.isArray(operation.missions)) row.missionCount = operation.missions.length
    return row
  })
  if (!operator) return { ...base, operations: summary }
  return {
    ...base,
    actor: record.actor,
    role: record.role,
    ...(Object.hasOwn(record, 'reason') ? { reason: typeof record.reason === 'string' ? sanitizePlanAuditText(record.reason, PLAN_REVISION_REASON_MAX) : record.reason } : {}),
    operations: options.fullOperations === true ? structuredClone(record.operations) : summary,
  }
}

/**
 * Bounded authoritative revision metadata page. `total` is the complete
 * retained count and `truncated`/`nextOffset` make further entries explicit;
 * display paging never trims the ledger.
 * @param {any} plan
 * @param {{ offset?: number, limit?: number, operator?: boolean }} [options]
 */
export function planRevisionPage(plan, options = {}) {
  const log = planRevisionLog(plan)
  const total = log.length
  const currentRevision = isPlainObject(plan) && Number.isInteger(plan.revision) && plan.revision > 0 ? plan.revision : 0
  const rawOffset = Number(options.offset)
  const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
  const rawLimit = Number(options.limit)
  const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(PLAN_REVISION_METADATA_MAX_LIMIT, rawLimit) : PLAN_REVISION_METADATA_DEFAULT_LIMIT
  const operator = options.operator !== false
  const entries = log.slice(offset, offset + limit).map((record) => projectPlanRevisionMetadata(record, { operator }))
  const firstRetainedRevision = total > 0 && Number.isInteger(log[0]?.revision) ? log[0].revision : null
  const lastRetainedRevision = total > 0 && Number.isInteger(log[total - 1]?.revision) ? log[total - 1].revision : null
  const complete = total === currentRevision && (total === 0 || (firstRetainedRevision === 1 && lastRetainedRevision === currentRevision))
  const nextOffset = offset + entries.length < total ? offset + entries.length : null
  return {
    total,
    offset,
    limit,
    entries,
    truncated: offset + entries.length < total,
    nextOffset,
    complete,
    currentRevision,
    firstRetainedRevision,
    lastRetainedRevision,
    unretainedEarlierRevisions: firstRetainedRevision === null ? currentRevision : Math.max(0, firstRetainedRevision - 1),
  }
}

/**
 * Retrieve and reconstruct one retained authoritative revision. Missing (for
 * example pre-ledger legacy) revisions are reported as unavailable, never
 * fabricated. #454 role separation: non-operator callers never receive a
 * withdrawn/superseded plan snapshot or operator metadata; their own frozen
 * attempt input remains available only through `planAttempt` replay.
 * @param {any} plan
 * @param {number} revision
 * @param {{ operator?: boolean }} [options]
 */
export function replayPlanRevision(plan, revision, options = {}) {
  const log = planRevisionLog(plan)
  const record = log.find((entry) => entry && entry.revision === revision)
  const operator = options.operator !== false
  if (!operator) return { available: false, revision, reason: 'operator-only' }
  if (!record) return { available: false, revision, reason: 'not-retained' }
  return {
    available: true,
    revision: record.revision,
    previousRevision: record.previousRevision,
    digest: record.digest,
    at: record.at,
    snapshot: structuredClone(record.snapshot),
    metadata: projectPlanRevisionMetadata(record, { operator: true, fullOperations: true }),
  }
}

/** @param {Record<string, any>} value @param {Set<string>} allowed @returns {string | null} */
function unexpectedKey(value, allowed) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) return key
  }
  return null
}

/** @param {unknown} value @param {string} label @param {number} max @returns {string | null} */
function boundedStringError(value, label, max) {
  if (typeof value !== 'string') return `${label} is not a string`
  if (value.length > max) return `${label} exceeds ${max} characters`
  return null
}

/**
 * @param {any} tasks
 * @param {string} label
 * @param {{ taskStatus?: boolean }} [options] taskStatus:false validates #445
 * plan-input nodes whose tasks carry text only (no mutable progress status).
 * @returns {string | null}
 */
function tasksError(tasks, label, options = {}) {
  if (!Array.isArray(tasks)) return `${label} is not an array`
  const allowStatus = options.taskStatus !== false
  const allowed = allowStatus ? TASK_KEYS : INPUT_TASK_KEYS
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index]
    const where = `${label}[${index}]`
    if (!isPlainObject(task)) return `${where} is not an object`
    const extra = unexpectedKey(task, allowed)
    if (extra !== null) return `${where} has unexpected field ${extra}`
    if (typeof task.text !== 'string' || task.text.length === 0) return `${where}.text is not a non-empty string`
    if (!allowStatus) continue
    // The state contract restricts task status to TASK_STATUSES; canonicalPlanNode
    // only uses status strings, so the snapshot validator checks that shape and
    // never adds its own numeric cap that could reject accepted legacy content.
    if (typeof task.status !== 'string' || task.status.length === 0) return `${where}.status is invalid`
  }
  return null
}

/** @param {any} list @param {string} label @returns {string | null} */
function stringArrayError(list, label) {
  if (!Array.isArray(list)) return `${label} is not an array`
  for (let index = 0; index < list.length; index += 1) {
    if (typeof list[index] !== 'string') return `${label}[${index}] is not a string`
  }
  return null
}

/**
 * Validate one canonical snapshot node. Every accepted edit re-snapshots ALL
 * missions, including untouched legacy records, so this validator mirrors the
 * actual state/plan-input contract and never adds a hidden tighter length cap:
 * - id is any non-empty mission id string (state schema types it as String; the
 *   plan assigns M<n>, but legacy state accepts longer ids);
 * - kind/reviewPolicy are non-empty strings (state semantics restricts them to
 *   known shapes / required-clean|none, so valid states are already bounded);
 * - context, title and reviewExemptionReason are strings (plan input truncates
 *   fresh context at 4096 and trims its exemption reason but does not cap it;
 *   legacy state can carry longer accepted content, which must be snapshotted);
 * - task status is a non-empty string (state semantics restricts it to the task
 *   status enum); task text is a non-empty string as state semantics requires.
 * Numeric bounds below (priority 0..9, snapshot node/edge limits) are enforced
 * by canonicalPlanNode clamping or by the existing plan graph limits.
 * @param {unknown} node @param {string} label @returns {string | null}
 */
function snapshotNodeError(node, label, options = {}) {
  if (!isPlainObject(node)) return `${label} is not an object`
  const extra = unexpectedKey(node, NODE_KEYS)
  if (extra !== null) return `${label} has unexpected field ${extra}`
  if (typeof node.id !== 'string' || node.id.length === 0) return `${label}.id is invalid`
  if (typeof node.title !== 'string') return `${label}.title is not a string`
  if (typeof node.kind !== 'string' || node.kind.length === 0) return `${label}.kind is invalid`
  for (const key of ['context', 'reviewPolicy', 'reviewExemptionReason']) {
    if (typeof node[key] !== 'string') return `${label}.${key} is not a string`
  }
  if (node.reviewPolicy.length === 0) return `${label}.reviewPolicy is empty`
  for (const key of ['scope', 'references', 'deps']) {
    const problem = stringArrayError(node[key], `${label}.${key}`)
    if (problem) return problem
  }
  const taskProblem = tasksError(node.tasks, `${label}.tasks`, options)
  if (taskProblem) return taskProblem
  if (typeof node.deferred !== 'boolean') return `${label}.deferred is not a boolean`
  if (!Number.isInteger(node.priority) || node.priority < 0 || node.priority > 9) return `${label}.priority is not an integer 0..9`
  if (node.artifacts !== undefined) {
    const problem = stringArrayError(node.artifacts, `${label}.artifacts`)
    if (problem) return problem
  }
  if (node.landing !== undefined && typeof node.landing !== 'string') return `${label}.landing is not a string`
  if (node.readCommit !== undefined && typeof node.readCommit !== 'string') return `${label}.readCommit is not a string`
  if (node.readDirty !== undefined) {
    const problem = stringArrayError(node.readDirty, `${label}.readDirty`)
    if (problem) return problem
  }
  return null
}

/**
 * #445: exported canonical plan-node validator reused by attempt snapshot
 * validation. Mirrors the exact plan-bearing node contract and never adds a
 * hidden length cap. `taskStatus:false` validates the attempt input shape where
 * tasks carry text only; the default keeps #444 revision snapshot validation.
 * @param {unknown} node @param {string} label @param {{ taskStatus?: boolean }} [options] @returns {string | null}
 */
export function planSnapshotNodeError(node, label, options = {}) {
  return snapshotNodeError(node, label, options)
}

/** @param {any} snapshot @param {string} label @param {{ maxNodes?: number, maxEdges?: number }} limits @returns {string | null} */
function snapshotError(snapshot, label, limits = {}) {
  if (!isPlainObject(snapshot)) return `${label} is not an object`
  const extra = unexpectedKey(snapshot, SNAPSHOT_KEYS)
  if (extra !== null) return `${label} has unexpected field ${extra}`
  if (!Array.isArray(snapshot.nodes)) return `${label}.nodes is not an array`
  if (!Array.isArray(snapshot.edges)) return `${label}.edges is not an array`
  const maxNodes = typeof limits.maxNodes === 'number' && Number.isInteger(limits.maxNodes) ? limits.maxNodes : PLAN_SNAPSHOT_MAX_NODES
  const maxEdges = typeof limits.maxEdges === 'number' && Number.isInteger(limits.maxEdges) ? limits.maxEdges : PLAN_SNAPSHOT_MAX_EDGES
  if (snapshot.nodes.length > maxNodes) return `${label}.nodes exceeds ${maxNodes} nodes`
  if (snapshot.edges.length > maxEdges) return `${label}.edges exceeds ${maxEdges} edges`
  const ids = new Set()
  for (let index = 0; index < snapshot.nodes.length; index += 1) {
    const node = snapshot.nodes[index]
    const problem = snapshotNodeError(node, `${label}.nodes[${index}]`)
    if (problem) return problem
    if (ids.has(node.id)) return `${label}.nodes repeats mission ${node.id}`
    ids.add(node.id)
  }
  for (let index = 0; index < snapshot.edges.length; index += 1) {
    const edge = snapshot.edges[index]
    const where = `${label}.edges[${index}]`
    if (!isPlainObject(edge)) return `${where} is not an object`
    const edgeExtra = unexpectedKey(edge, EDGE_KEYS)
    if (edgeExtra !== null) return `${where} has unexpected field ${edgeExtra}`
    if (typeof edge.from !== 'string' || typeof edge.to !== 'string') return `${where} is invalid`
  }
  return null
}

/** @param {Record<string, any>} operation @param {string} label @returns {string | null} */
function operationError(operation, label) {
  if (!isPlainObject(operation)) return `${label} is not an object`
  if (typeof operation.op !== 'string' || !PLAN_REVISION_OPERATIONS.includes(operation.op)) return `${label}.op is unknown`
  const allowed = /** @type {Record<string, Set<string>>} */ (OPERATION_KEYS)[operation.op]
  const extra = unexpectedKey(operation, allowed)
  if (extra !== null) return `${label} has unexpected field ${extra}`
  const op = operation.op
  if (op === 'plan') {
    if (!Array.isArray(operation.missions) || operation.missions.length === 0) return `${label}.missions is not a non-empty array`
    for (let index = 0; index < operation.missions.length; index += 1) {
      const problem = snapshotNodeError(operation.missions[index], `${label}.missions[${index}]`)
      if (problem) return problem
    }
    return null
  }
  if (typeof operation.missionId !== 'string' || operation.missionId.length === 0) return `${label}.missionId is invalid`
  if (op === 'add') {
    const problem = snapshotNodeError(operation.mission, `${label}.mission`)
    if (problem) return problem
    return operation.mission.id === operation.missionId ? null : `${label}.mission.id does not match missionId`
  }
  if (op === 'remove') return null
  if (op === 'rewire') return stringArrayError(operation.deps, `${label}.deps`)
  if (op === 'retitle') return typeof operation.title === 'string' && operation.title.length > 0 ? null : `${label}.title is invalid`
  if (op === 'defer') return typeof operation.deferred === 'boolean' ? null : `${label}.deferred is not a boolean`
  if (op === 'annotate') return boundedStringError(operation.note, `${label}.note`, PLAN_REVISION_NOTE_MAX)
  if (op === 'pause') {
    if (typeof operation.cause !== 'string' || operation.cause.length === 0 || operation.cause.length > 40) return `${label}.cause is invalid`
    return typeof operation.schedulingOnly === 'boolean' ? null : `${label}.schedulingOnly is not a boolean`
  }
  if (op === 'resume') {
    if (typeof operation.schedulingOnly !== 'boolean') return `${label}.schedulingOnly is not a boolean`
    return typeof operation.holdReleased === 'boolean' ? null : `${label}.holdReleased is not a boolean`
  }
  if (op === 'retask') {
    if (!Array.isArray(operation.fields) || operation.fields.length === 0) return `${label}.fields is not a non-empty array`
    const seen = new Set()
    for (const field of operation.fields) {
      if (typeof field !== 'string' || !RETASK_FIELDS.includes(field) || seen.has(field)) return `${label}.fields is invalid`
      seen.add(field)
    }
    if (operation.tasks !== undefined) {
      const problem = tasksError(operation.tasks, `${label}.tasks`)
      if (problem) return problem
    }
    if (operation.context !== undefined && typeof operation.context !== 'string') return `${label}.context is not a string`
    if (operation.scope !== undefined) {
      const problem = stringArrayError(operation.scope, `${label}.scope`)
      if (problem) return problem
    }
    for (const field of seen) {
      if (operation[field] === undefined) return `${label}.${field} is missing for a declared retask field`
    }
    return null
  }
  return `${label}.op is unsupported`
}

/** @param {any} operations @param {string} label @returns {string | null} */
function operationsError(operations, label) {
  if (!Array.isArray(operations) || operations.length === 0) return `${label} is not a non-empty array`
  if (operations.length > 32) return `${label} exceeds 32 accepted operations`
  for (let index = 0; index < operations.length; index += 1) {
    const problem = operationError(operations[index], `${label}[${index}]`)
    if (problem) return problem
  }
  return null
}

/**
 * Deep structural/digest validation for the optional authoritative ledger.
 * Called by `planStateError` for every state load/write. Historical records are
 * verified against their canonical snapshots and must form one contiguous
 * immutable chain ending at the current plan revision. No entry count cap is
 * applied: authority is never trimmed by a display bound.
 * @param {Record<string, any>} plan
 * @param {string} [where]
 * @param {{ maxNodes?: number, maxEdges?: number }} [limits]
 * @returns {string | null}
 */
export function planRevisionLogError(plan, where = '', limits = {}) {
  if (!isPlainObject(plan)) return null
  const log = plan.revisionLog
  if (log === undefined) return null
  if (!Array.isArray(log)) return `tower state plan.revisionLog is not an array${where}`
  const currentRevision = Number.isInteger(plan.revision) && plan.revision > 0 ? plan.revision : 0
  for (let index = 0; index < log.length; index += 1) {
    const record = log[index]
    const label = `tower state plan.revisionLog[${index}]`
    if (!isPlainObject(record)) return `${label} is not an object${where}`
    const extra = unexpectedKey(record, RECORD_KEYS)
    if (extra !== null) return `${label} has unexpected field ${extra}${where}`
    if (!Number.isInteger(record.revision) || record.revision < 1) return `${label}.revision is not a positive integer${where}`
    if (!Number.isInteger(record.previousRevision) || record.previousRevision < 0) return `${label}.previousRevision is invalid${where}`
    if (record.previousRevision !== record.revision - 1) return `${label}.previousRevision must be revision - 1${where}`
    if (index === 0) {
      if (record.revision > currentRevision) return `${label}.revision is ahead of plan.revision${where}`
    } else {
      const prior = log[index - 1]
      if (record.revision !== prior.revision + 1 || record.previousRevision !== prior.revision) return `${label} breaks the contiguous immutable revision chain${where}`
    }
    if (index === log.length - 1 && record.revision !== currentRevision) return `${label} does not end at the current plan revision ${currentRevision}${where}`
    if (typeof record.at !== 'number' || !Number.isFinite(record.at) || record.at < 0) return `${label}.at is not a finite non-negative timestamp${where}`
    const actorProblem = boundedStringError(record.actor, `${label}.actor`, PLAN_REVISION_ACTOR_MAX)
    if (actorProblem) return `${actorProblem}${where}`
    if (record.actor.length === 0) return `${label}.actor is empty${where}`
    const roleProblem = boundedStringError(record.role, `${label}.role`, PLAN_REVISION_ROLE_MAX)
    if (roleProblem) return `${roleProblem}${where}`
    if (record.role.length === 0) return `${label}.role is empty${where}`
    if (record.reason !== undefined) {
      const reasonProblem = boundedStringError(record.reason, `${label}.reason`, PLAN_REVISION_REASON_MAX)
      if (reasonProblem) return `${reasonProblem}${where}`
    }
    if (typeof record.digest !== 'string' || !SHA256_HEX.test(record.digest)) return `${label}.digest is not a SHA-256 hex digest${where}`
    const snapshotProblem = snapshotError(record.snapshot, `${label}.snapshot`, limits)
    if (snapshotProblem) return `${snapshotProblem}${where}`
    if (planSnapshotDigest(record.snapshot) !== record.digest) return `${label}.digest does not match its canonical snapshot${where}`
    const opProblem = operationsError(record.operations, `${label}.operations`)
    if (opProblem) return `${opProblem}${where}`
  }
  return null
}
