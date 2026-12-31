// Legacy rc.4 provenance labelling and explicit legacy resolution (#452).
//
// rc.4-era records stay readable and are never rewritten by a read. They are
// labelled `legacy / unknown-provenance` whenever they lack authoritative
// execution provenance: no durable attempt, owner, plan revision, snapshot,
// timestamp, confirmed stop or authorisation is ever invented for them. Old
// reviews/evidence remain historical facts only.
//
// The ONE explicit mutation is `resolveLegacyPlanNodeInState`: a tower-only
// operator attests whether an unresolved legacy active-unowned plan node
// stopped (existing paused-for-future-work lifecycle) or was abandoned
// (existing abandon lifecycle). The attestation is appended to the additive
// `plan.legacyResolutions[]` ledger; no attempt, owner, confirmed stop or Host
// evidence is created and no plan revision/snapshot is minted.
// @ts-check
import { TowerToolError } from '../errors.js'
import { sanitizePlanAuditText } from './audit-text.js'
import { isTowerRole } from '../roles.js'
import { applyMissionUpdate } from '../missions/lifecycle.js'
import {
  PLAN_ATTEMPT_TOKEN_MAX,
  PLAN_ATTEMPT_VALUE_MAX,
} from './attempt-constants.js'
import { planAttemptLog } from './attempts.js'
import { planEvidenceLog } from './evidence.js'

export const PLAN_LEGACY_ACTION = 'resolve-legacy'
export const PLAN_LEGACY_LABEL = 'legacy / unknown-provenance'
export const PLAN_LEGACY_PROVENANCE = 'legacy'
export const PLAN_LEGACY_RESOLUTIONS_FIELD = 'legacyResolutions'
export const PLAN_LEGACY_OUTCOMES = Object.freeze(['stopped', 'abandoned'])
export const PLAN_LEGACY_REASON_MAX = PLAN_ATTEMPT_VALUE_MAX
export const PLAN_LEGACY_REF_MAX = PLAN_ATTEMPT_TOKEN_MAX
export const PLAN_LEGACY_ACTOR_MAX = 120
export const PLAN_LEGACY_MISSION_ID_MAX = 128
export const PLAN_LEGACY_RESOLUTIONS_MAX = 200
export const PLAN_LEGACY_KIND = 'plan-legacy-resolution'

const LEGACY_CONTENT_EDIT_OPS = new Set(['rewire', 'retitle', 'retask', 'defer', 'remove'])
const RESOLUTION_KEYS = new Set([
  'action', 'receiptId', 'missionId', 'outcome', 'actor', 'role', 'at', 'ref', 'reason',
  'previousMissionStatus', 'missionStatus',
])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}
/** @param {unknown} value @param {number} max @returns {string | null} */
function bounded(value, max) {
  return nonEmpty(value) && value.length <= max ? value : null
}
/** @param {string} text @param {number} max @returns {string} */
function clip(text, max) {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}
/** @param {string} reason @param {string} message @param {Record<string, any>} [details] */
function refuse(reason, message, details = {}) {
  return new TowerToolError('invalid-transition', message, { details: { reason, ...details } })
}
/** @param {string} reason @param {string} message @param {Record<string, any>} [details] */
function invalid(reason, message, details = {}) {
  return new TowerToolError('invalid-argument', message, { details: { reason, ...details } })
}

/** @param {string} missionId @returns {string} */
export function planLegacyResolutionReceiptId(missionId) {
  return `legacy-resolution-${missionId}`
}

/**
 * Read-only additive ledger array from a plan record (absent on legacy states).
 * @param {any} plan
 * @returns {Array<Record<string, any>>}
 */
export function planLegacyResolutions(plan) {
  return isObject(plan) && Array.isArray(plan.legacyResolutions) ? plan.legacyResolutions : []
}

/**
 * The durable first-wins resolution attestation for one mission, or null.
 * @param {any} plan
 * @param {unknown} missionId
 * @returns {Record<string, any> | null}
 */
export function planLegacyResolutionFor(plan, missionId) {
  if (!nonEmpty(missionId)) return null
  return planLegacyResolutions(plan).find((record) => record && record.missionId === missionId) ?? null
}

/**
 * Structural validation for the optional additive `plan.legacyResolutions[]`
 * ledger. Records are append-only and one per mission: the first accepted
 * attestation is never rewritten and no parallel owner/attempt fields exist.
 * @param {Record<string, any>} plan
 * @param {string} [where]
 * @returns {string | null}
 */
export function planLegacyResolutionsError(plan, where = '') {
  if (!isObject(plan)) return null
  const list = plan.legacyResolutions
  if (list === undefined) return null
  if (!Array.isArray(list)) return `tower state plan.legacyResolutions is not an array${where}`
  if (list.length > PLAN_LEGACY_RESOLUTIONS_MAX) return `tower state plan.legacyResolutions exceeds ${PLAN_LEGACY_RESOLUTIONS_MAX} entries${where}`
  const seen = new Set()
  for (let index = 0; index < list.length; index += 1) {
    const record = list[index]
    const label = `tower state plan.legacyResolutions[${index}]`
    if (!isObject(record)) return `${label} is not an object${where}`
    for (const key of Object.keys(record)) {
      if (!RESOLUTION_KEYS.has(key)) return `${label} has unexpected field ${key}${where}`
    }
    if (record.action !== PLAN_LEGACY_ACTION) return `${label}.action must be ${PLAN_LEGACY_ACTION}${where}`
    if (bounded(record.missionId, PLAN_LEGACY_MISSION_ID_MAX) === null) return `${label}.missionId is invalid${where}`
    if (seen.has(record.missionId)) return `${label} repeats the resolution for mission ${record.missionId}${where}`
    seen.add(record.missionId)
    if (record.receiptId !== planLegacyResolutionReceiptId(record.missionId)) return `${label}.receiptId does not match its mission${where}`
    if (!PLAN_LEGACY_OUTCOMES.includes(record.outcome)) return `${label}.outcome must be stopped or abandoned${where}`
    if (bounded(record.actor, PLAN_LEGACY_ACTOR_MAX) === null || record.actor === 'scheduler') return `${label}.actor is invalid${where}`
    if (typeof record.role !== 'string' || !isTowerRole(record.role)) return `${label}.role must be an authorised tower operator role${where}`
    if (typeof record.at !== 'number' || !Number.isFinite(record.at) || record.at < 0) return `${label}.at is invalid${where}`
    if (bounded(record.ref, PLAN_LEGACY_REF_MAX) === null) return `${label}.ref is invalid${where}`
    if (typeof record.reason !== 'string' || record.reason.length === 0 || record.reason.length > PLAN_LEGACY_REASON_MAX || record.reason.trim().length === 0) return `${label}.reason is invalid${where}`
    if (record.previousMissionStatus !== 'active') return `${label}.previousMissionStatus must be active${where}`
    const expectedStatus = record.outcome === 'stopped' ? 'paused' : 'abandoned'
    if (record.missionStatus !== expectedStatus) return `${label}.missionStatus must be ${expectedStatus} for outcome ${record.outcome}${where}`
  }
  return null
}

/**
 * A plan node introduced by an accepted authoritative revision (`plan` or
 * `add`) has clear plan provenance even before its first attempt. A legacy
 * rc.4 node merely touched by a later edit does not become authoritative this
 * way: its execution history stays legacy.
 * @param {Record<string, any>} plan
 * @param {string} missionId
 * @returns {boolean}
 */
function nodeIntroducedByAuthoritativeRevision(plan, missionId) {
  const log = Array.isArray(plan?.revisionLog) ? plan.revisionLog : []
  for (const record of log) {
    const operations = Array.isArray(record?.operations) ? record.operations : []
    for (const operation of operations) {
      if (!isObject(operation)) continue
      if (operation.op === 'add' && operation.missionId === missionId) return true
      if (operation.op === 'plan' && Array.isArray(operation.missions) && operation.missions.some((entry) => (
        typeof entry === 'string' ? entry === missionId : isObject(entry) && entry.id === missionId
      ))) return true
    }
  }
  return false
}

/** @param {Record<string, any>} row @returns {Record<string, any>} */
function legacyReviewLabel(row) {
  return {
    id: nonEmpty(row.id) ? row.id : null,
    ...(nonEmpty(row.missionId) ? { missionId: row.missionId } : {}),
    ...(nonEmpty(row.status) ? { status: row.status } : {}),
    ...(nonEmpty(row.mergeVerdict) ? { mergeVerdict: row.mergeVerdict } : {}),
    provenance: PLAN_LEGACY_PROVENANCE,
    label: PLAN_LEGACY_LABEL,
    historicalOnly: true,
    authorisesNewAttempt: false,
    authorisesNewWork: false,
  }
}

/**
 * Old plan-level review rows that have no matching immutable `plan-review`
 * evidence record are labelled legacy/historical only. Rows produced by the
 * authoritative evidence ledger (reviewId + revision + round match) are not
 * listed here.
 * @param {Record<string, any>} plan
 * @returns {Array<Record<string, any>>}
 */
function legacyPlanReviewLabels(plan) {
  const rows = Array.isArray(plan.reviews) ? plan.reviews : []
  const evidence = planEvidenceLog(plan).filter((entry) => isObject(entry) && entry.kind === 'plan-review')
  /** @type {Array<Record<string, any>>} */
  const labels = []
  for (const row of rows) {
    if (!isObject(row)) continue
    const reviewId = nonEmpty(row.reviewId) ? row.reviewId : nonEmpty(row.id) ? row.id : null
    const matched = reviewId !== null && evidence.some((entry) => (
      entry.reviewId === reviewId &&
      entry.planRevision === row.revision &&
      (entry.round === undefined || row.round === undefined || entry.round === row.round)
    ))
    if (matched) continue
    labels.push({
      ...legacyReviewLabel(row),
      ...(Number.isInteger(row.revision) ? { revision: row.revision } : {}),
      ...(Number.isInteger(row.round) ? { round: row.round } : {}),
    })
  }
  return labels
}

/**
 * Old mission review rows from the operational `state.reviews` projection
 * without a matching authoritative `review-verdict` ledger binding are
 * historical only. Bound rows (matching reviewId + attempt tuple) are omitted.
 * @param {Record<string, any>} state
 * @param {Set<string>} nodeIds
 * @returns {Array<Record<string, any>>}
 */
function legacyMissionReviewLabels(state, nodeIds) {
  const rows = Array.isArray(state?.reviews) ? state.reviews : []
  const evidence = planEvidenceLog(state?.plan).filter((entry) => isObject(entry) && entry.kind === 'review-verdict')
  /** @type {Array<Record<string, any>>} */
  const labels = []
  for (const row of rows) {
    if (!isObject(row) || !nonEmpty(row.id)) continue
    if (!nonEmpty(row.missionId) || !nodeIds.has(row.missionId)) continue
    const matched = evidence.some((entry) => (
      entry.reviewId === row.id &&
      entry.missionId === row.missionId &&
      entry.attemptId === row.attemptId &&
      entry.planRevision === row.planRevision &&
      entry.inputDigest === row.inputDigest
    ))
    if (matched) continue
    labels.push(legacyReviewLabel(row))
  }
  return labels
}

/**
 * Operator-facing or redacted resolution projection. Non-operators keep the
 * explicit outcome/time/status facts but never receive operator identity or
 * narrative fields (ADR 0033 §7).
 * @param {Record<string, any>} record
 * @param {boolean} operator
 * @returns {Record<string, any>}
 */
function projectResolution(record, operator) {
  if (operator) {
    return {
      action: record.action,
      receiptId: record.receiptId,
      missionId: record.missionId,
      outcome: record.outcome,
      actor: record.actor,
      role: record.role,
      at: record.at,
      ref: record.ref,
      reason: record.reason,
      previousMissionStatus: record.previousMissionStatus,
      missionStatus: record.missionStatus,
    }
  }
  return {
    action: record.action,
    receiptId: record.receiptId,
    missionId: record.missionId,
    outcome: record.outcome,
    at: record.at,
    previousMissionStatus: record.previousMissionStatus,
    missionStatus: record.missionStatus,
    redacted: true,
  }
}

/** @param {string} classification @param {Record<string, any> | null} resolution @returns {string} */
function nextActionFor(classification, resolution) {
  if (classification === 'legacy-active-unowned') return 'blocked: legacy active-unowned; explicit agent.resolveLegacy required'
  if (classification === 'legacy-resolved') {
    if (resolution && resolution.outcome === 'abandoned') return 'terminal history; no attempt/owner/stop invented'
    return 'paused for future planning; existing resume/edit policy only'
  }
  if (classification === 'legacy-completed') return 'historical only; never authorises new attempts or work'
  if (classification === 'legacy-terminal') return 'immutable terminal history'
  return 'ordinary policy may create a fresh authoritative attempt'
}

/**
 * Wall-clock-independent legacy/unknown-provenance read projection used by
 * `mission.planDag` and `mission.schedulerStatus`. Pure: it never mutates
 * state, writes no field, fabricates no owner/attempt/timestamp/confirmed stop
 * and only lists records whose provenance is actually legacy/unclear (or that
 * carry a durable legacy-resolution attestation). Entries are deliberately
 * compact (bounded tower_script output budget): map key = mission id, current
 * lifecycle status comes from the existing graph/scheduler fields, and no
 * redundant compatibility aliases are emitted.
 * @param {Record<string, any>} state
 * @param {{ operator?: boolean, actor?: any }} [options]
 * @returns {{ nodes: Record<string, Record<string, any>>, reviews: { plan: Array<Record<string, any>>, mission: Array<Record<string, any>> } }}
 */
export function derivePlanLegacyProvenance(state, options = {}) {
  /** @type {{ nodes: Record<string, Record<string, any>>, reviews: { plan: Array<Record<string, any>>, mission: Array<Record<string, any>> } }} */
  const view = { nodes: {}, reviews: { plan: [], mission: [] } }
  const plan = isObject(state?.plan) ? state.plan : null
  if (!plan) return view
  const operator = options.operator !== false
  const missions = Array.isArray(state.missions) ? state.missions : []
  const nodeIds = []
  for (const node of Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []) {
    if (node && nonEmpty(node.id) && !nodeIds.includes(node.id)) nodeIds.push(node.id)
  }
  const nodeIdSet = new Set(nodeIds)
  const planReviewLabels = legacyPlanReviewLabels(plan)
  const missionReviewLabels = legacyMissionReviewLabels(state, nodeIdSet)
  view.reviews.plan = planReviewLabels
  view.reviews.mission = missionReviewLabels

  for (const missionId of nodeIds) {
    const mission = missions.find((entry) => entry && entry.id === missionId)
    if (!mission) continue
    const hasAttempt = planAttemptLog(plan).some((attempt) => attempt && attempt.missionId === missionId)
    const resolutionRecord = planLegacyResolutionFor(plan, missionId)
    const resolution = resolutionRecord ? projectResolution(resolutionRecord, operator) : null
    const legacyActiveUnowned = mission.status === 'active' && !hasAttempt && !resolutionRecord
    if (hasAttempt && !resolutionRecord) continue
    if (!hasAttempt && !legacyActiveUnowned && nodeIntroducedByAuthoritativeRevision(plan, missionId) && !resolutionRecord) continue

    /** @type {string} */
    let classification
    if (resolutionRecord) classification = 'legacy-resolved'
    else if (legacyActiveUnowned) classification = 'legacy-active-unowned'
    else if (mission.status === 'completed') classification = 'legacy-completed'
    else if (mission.status === 'merged' || mission.status === 'abandoned') classification = 'legacy-terminal'
    else classification = 'legacy-unstarted'

    const historicalOnly = !hasAttempt && (mission.status === 'completed' || mission.status === 'merged' || mission.status === 'abandoned')
    // Compact bounded entry: output-budget conscious (planDag is capped at
    // 12k chars through tower_script), no redundant aliases and no fabricated
    // owner/attempt/confirmed-stop facts.
    /** @type {Record<string, any>} */
    const entry = {
      provenance: PLAN_LEGACY_PROVENANCE,
      label: PLAN_LEGACY_LABEL,
      classification,
      unresolved: legacyActiveUnowned,
      resolved: Boolean(resolutionRecord),
      historicalOnly,
      ...(resolution ? { resolution } : {}),
      ...(legacyActiveUnowned ? { operatorAction: { method: 'agent.resolveLegacy', args: { missionId } } } : {}),
      nextAction: hasAttempt && resolutionRecord
        ? 'authoritative attempt exists; legacy attestation retained as history'
        : nextActionFor(classification, resolution),
    }
    view.nodes[missionId] = entry
  }
  return view
}

/**
 * Pure hot-edit guard: content edits on an unresolved legacy active-unowned
 * plan node are refused before any mutation/revision/activity with explicit
 * legacy guidance. The refusal keeps the established `in-progress-immutable`
 * reason (an unresolved raw-active node is not paused/editable) and adds the
 * `legacyActiveUnowned` marker + `agent.resolveLegacy` guidance. Returns null
 * for every other node/operation so ordinary editability rules stay in force.
 * @param {Record<string, any>} state
 * @param {Record<string, any> | null | undefined} mission
 * @param {string} op
 * @param {number} [index]
 * @returns {TowerToolError | null}
 */
export function legacyActiveUnownedEditRefusal(state, mission, op, index = 0) {
  if (!isObject(mission) || !nonEmpty(mission.id) || mission.status !== 'active') return null
  if (!LEGACY_CONTENT_EDIT_OPS.has(op)) return null
  const plan = isObject(state?.plan) ? state.plan : null
  if (!plan) return null
  const nodes = Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []
  if (!nodes.some((node) => node && node.id === mission.id)) return null
  if (planAttemptLog(plan).some((attempt) => attempt && attempt.missionId === mission.id)) return null
  if (planLegacyResolutionFor(plan, mission.id)) return null
  return new TowerToolError(
    'plan-edit-refused',
    `cannot ${op} mission ${mission.id}: it is an unresolved legacy active-unowned plan node with no durable attempt or ownership provenance; implicit adoption and content edits are refused until an authorised Tower operator resolves it explicitly with agent.resolveLegacy({ missionId: "${mission.id}", outcome: "stopped" | "abandoned", reason, callRef? }). No state, revision or activity changed`,
    { details: { op: index, operation: op, reason: 'in-progress-immutable', legacyActiveUnowned: true, missionId: mission.id, status: mission.status } },
  )
}

/** @param {any} actor @param {string} missionId @returns {{ actor: string, role: string }} */
function requireOperator(actor, missionId) {
  if (!isObject(actor) || !isTowerRole(actor.role)) {
    const name = isObject(actor) && nonEmpty(actor.name) ? String(actor.name) : 'caller'
    const role = isObject(actor) && nonEmpty(actor.role) ? String(actor.role) : 'unknown'
    throw new TowerToolError(
      'not-authorized',
      `only an authorised Tower/human operator can explicitly resolve legacy active-unowned plan node ${missionId}; ${name} (${role}) cannot stop, abandon or relabel ownership`,
      { details: { reason: 'plan-ownership-unauthorized', missionId, actor: name, role } },
    )
  }
  const rawName = nonEmpty(actor.name) ? actor.name.trim() : ''
  return { actor: clip(rawName.length > 0 ? rawName : 'tower', PLAN_LEGACY_ACTOR_MAX), role: String(actor.role) }
}

/** @param {Record<string, any>} record @param {boolean} duplicate @param {boolean} changed @returns {Record<string, any>} */
function resolutionReceipt(record, duplicate, changed) {
  return {
    receiptId: record.receiptId,
    kind: PLAN_LEGACY_KIND,
    action: PLAN_LEGACY_ACTION,
    missionId: record.missionId,
    outcome: record.outcome,
    actor: record.actor,
    role: record.role,
    at: record.at,
    ref: record.ref,
    reason: record.reason,
    previousMissionStatus: record.previousMissionStatus,
    missionStatus: record.missionStatus,
    resolved: true,
    attemptCreated: false,
    confirmedStop: false,
    schedulerEligible: false,
    duplicate,
    changed,
    summary: duplicate
      ? `legacy active-unowned plan node ${record.missionId} was already resolved as ${record.outcome} by ${record.actor} (${record.role}) at ${record.at}; duplicate request changed nothing`
      : `legacy active-unowned plan node ${record.missionId} explicitly resolved as ${record.outcome} by ${record.actor} (${record.role}): node ${record.previousMissionStatus} -> ${record.missionStatus}; no attempt, owner, confirmed stop or Host launch was created`,
  }
}

/**
 * Explicitly resolve ONE unresolved legacy active-unowned plan node. Pure
 * domain transition over the caller's state draft; the caller holds the state
 * lock and persists only when `changed` is true. Validation happens before any
 * mutation: actor/role, missionId, outcome, reason, call ref, decision time,
 * mission existence, plan-bearing membership and the unresolved legacy
 * predicate all fail closed with zero state change.
 *
 * - `stopped`: applies the existing active -> paused lifecycle with
 *   `pauseCause: "user"` (paused for future planning; ordinary paused-node
 *   rules apply; nothing is scheduled or retried by this call).
 * - `abandoned`: applies the existing abandon lifecycle (required reason note,
 *   running task returned to open, abandoned event returned for emission,
 *   terminal status), never bypassing its guards.
 *
 * Both outcomes append one durable first-wins attestation to
 * `plan.legacyResolutions[]` (actor/role/time/ref/reason/outcome, previous and
 * resulting mission status) and never create an attempt, owner, plan revision,
 * snapshot, evidence, confirmed stop or Host launch. Repeating the same
 * outcome returns the existing attestation with `duplicate:true` and no state
 * churn even when the reason/callRef differ; the conflicting outcome refuses.
 * @param {Record<string, any>} state
 * @param {{ missionId?: unknown, outcome?: unknown, actor?: any, reason?: unknown, ref?: unknown, at?: unknown, config?: any }} input
 * @returns {Record<string, any>}
 */
export function resolveLegacyPlanNodeInState(state, input) {
  const missionId = bounded(input?.missionId, PLAN_LEGACY_MISSION_ID_MAX)
  if (!missionId) throw invalid('mission-id-invalid', 'agent.resolveLegacy requires a bounded plan-node missionId; no state changed')
  const outcome = input?.outcome
  if (typeof outcome !== 'string' || !PLAN_LEGACY_OUTCOMES.includes(outcome)) {
    throw invalid('legacy-outcome-invalid', `agent.resolveLegacy outcome must be one of ${PLAN_LEGACY_OUTCOMES.join('|')}; no state changed`, { missionId })
  }
  const operator = requireOperator(input?.actor, missionId)
  if (typeof input?.reason !== 'string' || input.reason.trim().length === 0) {
    throw invalid('operator-reason-required', `agent.resolveLegacy for ${missionId} requires a non-empty bounded operator reason; no state, ownership history or activity changed`, { missionId, outcome })
  }
  if (input.reason.trim().length > PLAN_LEGACY_REASON_MAX) {
    throw invalid('operator-reason-too-long', `agent.resolveLegacy reason for ${missionId} must be at most ${PLAN_LEGACY_REASON_MAX} characters; no state changed`, { missionId, outcome, max: PLAN_LEGACY_REASON_MAX })
  }
  const reason = sanitizePlanAuditText(input.reason.trim(), PLAN_LEGACY_REASON_MAX)
  const ref = bounded(input?.ref, PLAN_LEGACY_REF_MAX)
  if (!ref) throw invalid('operator-call-ref-invalid', `agent.resolveLegacy for ${missionId} requires a bounded call reference; no state changed`, { missionId, outcome })
  if (typeof input?.at !== 'number' || !Number.isFinite(input.at) || input.at < 0) {
    throw invalid('operator-decision-time-invalid', `agent.resolveLegacy for ${missionId} requires a finite non-negative decision time; no state changed`, { missionId, outcome })
  }
  const at = Number(input.at)

  if (!isObject(state?.plan)) {
    throw refuse('plan-node-not-plan', `mission ${missionId} does not belong to a plan-bearing Tower state; agent.resolveLegacy applies only to unresolved legacy active-unowned plan nodes. No state changed`, { missionId, outcome })
  }
  const plan = state.plan
  const missions = Array.isArray(state.missions) ? state.missions : []
  const mission = missions.find((entry) => entry && entry.id === missionId)
  if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${missionId}"`)
  const nodeIds = (Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []).map((node) => node?.id).filter((id) => typeof id === 'string')
  if (!nodeIds.includes(missionId)) {
    throw refuse('plan-node-not-plan', `mission ${missionId} is not a plan-bearing node; agent.resolveLegacy applies only to unresolved legacy active-unowned plan nodes. No state changed`, { missionId, outcome })
  }

  const existing = planLegacyResolutionFor(plan, missionId)
  if (existing) {
    if (existing.outcome === outcome) return resolutionReceipt(existing, true, false)
    throw refuse('legacy-resolution-conflict', `plan node ${missionId} was already explicitly resolved as ${existing.outcome} by ${existing.actor} (${existing.role}) at ${existing.at}; conflicting outcome ${outcome} is refused and no state, history or activity changed`, { missionId, existingOutcome: existing.outcome, requestedOutcome: outcome })
  }

  const durableAttempts = planAttemptLog(plan).filter((attempt) => attempt && attempt.missionId === missionId).length
  if (mission.status !== 'active' || durableAttempts > 0) {
    const why = durableAttempts > 0
      ? `already has ${durableAttempts} durable attempt(s) and is not a legacy record`
      : `is ${String(mission.status)}, not an active-unowned legacy record`
    throw refuse('legacy-resolution-not-applicable', `mission ${missionId} ${why}; agent.resolveLegacy applies only to an unresolved legacy active-unowned plan node with no durable attempt. No state, revision or activity changed`, { missionId, outcome, status: mission.status, durableAttempts })
  }

  const previousMissionStatus = 'active'
  const actor = { name: operator.actor, role: operator.role }
  const config = isObject(input?.config) ? input.config : {}
  /** @type {Array<Record<string, any>>} */
  let events = []
  if (outcome === 'stopped') {
    // Existing paused lifecycle (active -> paused, pauseCause "user", running
    // task returned to open, shape transition guards). No plan content/revision
    // is touched and no attempt/owner/evidence is minted.
    const applied = applyMissionUpdate({ mission, state: /** @type {any} */ (state), input: { status: 'paused', pause_cause: 'user', actor }, config })
    events = Array.isArray(applied?.events) ? applied.events : []
  } else {
    // Existing abandon lifecycle: required reason note, shape transition guard,
    // running task returned to open and the abandoned event. Nothing here
    // bypasses those guards or review/merge gates.
    if (!Array.isArray(mission.notes)) mission.notes = []
    const applied = applyMissionUpdate({ mission, state: /** @type {any} */ (state), input: { status: 'abandoned', note: reason, actor }, config })
    events = Array.isArray(applied?.events) ? applied.events : []
  }
  const expectedMissionStatus = outcome === 'stopped' ? 'paused' : 'abandoned'
  if (mission.status !== expectedMissionStatus) {
    throw refuse('legacy-resolution-refused', `mission ${missionId} did not reach the existing ${expectedMissionStatus} lifecycle state; agent.resolveLegacy refused and no state, revision or activity changed`, { missionId, outcome, status: mission.status })
  }
  mission.updatedAt = at
  /** @type {Record<string, any>} */
  const record = {
    action: PLAN_LEGACY_ACTION,
    receiptId: planLegacyResolutionReceiptId(missionId),
    missionId,
    outcome,
    actor: operator.actor,
    role: operator.role,
    at,
    ref,
    reason,
    previousMissionStatus,
    missionStatus: expectedMissionStatus,
  }
  if (!Array.isArray(plan.legacyResolutions)) plan.legacyResolutions = []
  plan.legacyResolutions.push(record)
  return { ...resolutionReceipt(record, false, true), events }
}
