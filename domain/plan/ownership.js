// Unified durable ownership registration authority for plan-bearing nodes (#446).
//
// Scheduler claims and manual spawn/wake/warm-resume both enter through this
// module. It mints non-reused plan attempts with frozen revision/input snapshot
// and audit history, serialises competing scheduler/manual starts under the
// caller's state lock and enforces the shared live-worker budget. Pure domain:
// callers own persistence and Host side effects.
// @ts-check
import { TowerToolError } from '../errors.js'
import { isReviewerRole, isTowerRole, isWorkerRole, roleMissionBlockers } from '../roles.js'
import { sanitizePlanAuditText } from './audit-text.js'
import { shapeFor } from '../shapes/index.js'
import { ROSTER_INACTIVE_STATES } from '../vocabulary.js'
import { isPlainObject } from './state.js'
import { planReviewGate } from './review.js'
import {
  PLAN_SNAPSHOT_NODE_KEYS,
  canonicalPlanInputNode,
  canonicalPlanJson,
} from './revisions.js'
import {
  PLAN_ATTEMPT_ROLES,
  PLAN_ATTEMPT_TOKEN_MAX,
  PLAN_ATTEMPT_VALUE_MAX,
  canonicalPlanAttemptSnapshot,
  ensurePlanAttemptLedger,
  latestPlanAttempt,
  latestWorkerPlanAttempt,
  planAttemptForAction,
  planAttemptLog,
  planAttemptSnapshotDigest,
} from './attempts.js'
import { planAttemptStartedExecution } from './terminals.js'
import { fencedAttemptReplacementRefusal, planAttemptHasConfirmedStop } from './confirmed-stop.js'
import { planAttemptReleaseChoice, planAttemptReturnedForRetry } from './attempt-choices.js'
export { planAttemptHasConfirmedStop } from './confirmed-stop.js'
const RUNTIME_REF_UNKNOWN = 'unknown'
const ACTOR_MAX = 120
const CLIP = '…'
/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return isPlainObject(value)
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
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}${CLIP}`
}
/** @param {any} config @returns {number} */
export function configuredLiveWorkerLimit(config) {
  const value = Number(config?.spawn?.maxLiveWorkers)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 4
}

/** @param {any} plan @param {string} missionId @returns {Record<string, any> | null} */
export function planNodeForMission(plan, missionId) {
  if (!isObject(plan) || typeof missionId !== 'string' || missionId.length === 0) return null
  const nodes = Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []
  return nodes.find((node) => node && node.id === missionId) ?? null
}

/** @param {any} state @param {string} missionId @returns {boolean} */
export function isPlanBearingMission(state, missionId) {
  return planNodeForMission(state?.plan, missionId) !== null
}

/**
 * The node's current non-terminal attempt: only the LATEST retained attempt for
 * the node is considered, and it is returned when `active` or `fenced`. A
 * historical fenced attempt superseded by a newer replacement (active or
 * terminal) is immutable history, never the node's current attempt again.
 * Callers that only want writable attempts must check `state === 'active'`.
 * @param {any} plan @param {string} missionId @returns {Record<string, any> | null}
 */
export function activePlanAttemptForNode(plan, missionId) {
  const log = planAttemptLog(plan)
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const attempt = log[index]
    if (!attempt || attempt.missionId !== missionId) continue
    return attempt.state === 'active' || attempt.state === 'fenced' ? attempt : null
  }
  return null
}

/**
 * A started manual attempt that ended failed/interrupted/cancelled remains
 * visibly owned and parked for an explicit operator choice (#450). Pre-delivery
 * failures (failed wake/spawn reservations that never started execution) are
 * not holds and stay retryable.
 * @param {any} plan @param {string} missionId
 * @returns {Record<string, any> | null}
 */
export function unresolvedManualPlanHold(plan, missionId) {
  if (!isObject(plan) || !nonEmpty(missionId)) return null
  const latest = latestPlanAttempt(plan, missionId)
  if (!latest || latest.owner !== 'manual' || latest.state !== 'terminal') return null
  if (!['failed', 'interrupted', 'cancelled'].includes(String(latest.terminalOutcome))) return null
  if (!planAttemptStartedExecution(latest)) return null
  return latest
}

/** @param {any} attempt @returns {Record<string, any>} */
export function planAttemptReceipt(attempt) {
  return {
    planAttemptId: attempt.attemptId,
    planOwner: attempt.owner,
    planRevision: attempt.planRevision,
    inputDigest: attempt.inputDigest,
  }
}

/**
 * Append one new scheduler-owned attempt to the state draft. The caller holds
 * the state lock and persists the same draft before any Host call. A repeated
 * call for the same launch action returns the existing record instead of
 * minting a new id. A reviewer launch is only recorded when the node already
 * has a durable worker attempt to examine; a legacy/manual-completed node with
 * no worker attempt keeps the legacy unbound review path and returns
 * `{ attempt: null, created: false }` without mutating the plan or consuming
 * an attempt id/counter.
 * @param {Record<string, any>} state
 * @param {{ actionId: string, missionId: string, role: string, requestedAt?: number }} action
 * @param {number} now
 * @returns {{ attempt: Record<string, any> | null, created: boolean }}
 */
export function appendScheduledPlanAttempt(state, action, now) {
  if (!isPlainObject(state?.plan)) throw new TypeError('appendScheduledPlanAttempt requires plan state')
  const plan = state.plan
  const existing = planAttemptForAction(plan, { actionId: action.actionId, missionId: action.missionId, role: action.role })
  if (existing) return { attempt: existing, created: false }
  let active = activePlanAttemptForNode(plan, action.missionId)
  // #450: a confirmed-stopped fenced manual attempt that the operator explicitly
  // returned for retry no longer blocks normal scheduler admission. The old
  // fenced record remains immutable history and a fresh attempt id is minted.
  if (active && active.state === 'fenced' && planAttemptReturnedForRetry(active)) active = null
  if (active) {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${action.missionId} is already owned by active ${active.owner}-owned attempt ${active.attemptId}; the scheduler cannot claim or duplicate it`,
      { details: { reason: 'plan-attempt-active', missionId: action.missionId, attemptId: active.attemptId, owner: active.owner } },
    )
  }
  const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === action.missionId)
  if (!mission) throw new TypeError(`scheduled attempt references unknown mission ${String(action.missionId)}`)
  const planRevision = Number.isInteger(plan.revision) ? plan.revision : 0
  if (planRevision < 1) throw new TypeError('scheduled attempt requires a committed plan revision')
  if (isReviewerRole(action.role) && !latestWorkerPlanAttempt(plan, action.missionId)) {
    // #445/F364-5: no subject-bound reviewer attempt can be minted without a
    // durable worker attempt. Legacy/unbound nodes keep their historical
    // reviewer launch (no attempt id, snapshot or evidence binding).
    return { attempt: null, created: false }
  }
  ensurePlanAttemptLedger(plan)
  const snapshot = canonicalPlanAttemptSnapshot(state, action.missionId, { role: /** @type {'worker'|'reviewer'} */ (action.role) })
  const inputDigest = planAttemptSnapshotDigest(snapshot)
  const seq = plan.attemptSeq + 1
  plan.attemptSeq = seq
  const attemptId = `plan-attempt-${seq}-${action.missionId}-${action.role}`
  const requestedAt = Number.isFinite(action.requestedAt) ? Number(action.requestedAt) : now
  /** @type {Record<string, any>} */
  const attempt = {
    attemptId,
    seq,
    actionId: action.actionId,
    missionId: action.missionId,
    role: action.role,
    missionKind: typeof snapshot.kind === 'string' ? snapshot.kind : 'build',
    owner: 'scheduler',
    source: 'scheduler',
    ownershipHistory: [{
      action: 'acquire',
      owner: 'scheduler',
      actor: 'scheduler',
      role: 'scheduler',
      at: now,
      ref: action.actionId,
    }],
    state: 'active',
    planRevision,
    inputDigest,
    inputSnapshot: snapshot,
    requestedAt,
    startedAt: now,
    terminalOutcome: 'unknown',
    terminalAt: 'unknown',
    runtimeRefs: {
      operationalAttemptId: RUNTIME_REF_UNKNOWN,
      rosterName: RUNTIME_REF_UNKNOWN,
      agentId: RUNTIME_REF_UNKNOWN,
      sessionId: RUNTIME_REF_UNKNOWN,
      turnId: RUNTIME_REF_UNKNOWN,
      requestToken: action.actionId,
    },
    dispatchOutcome: 'unknown',
  }
  plan.attemptLog.push(attempt)
  return { attempt, created: true }
}

/** @param {any} mission @returns {any} */
function missionShape(mission) {
  return shapeFor(mission?.kind)
}
/** @param {any} mission @param {string} role @returns {boolean} */
function roleUsesBudget(mission, role) {
  if (isReviewerRole(role)) return true
  if (!isWorkerRole(role)) return false
  try {
    return shapeFor(mission.kind).spawn.countsTowardWorkerBudget !== false
  } catch {
    return true
  }
}
/** @param {any} mission @returns {boolean} */
export function terminalMission(mission) {
  try { return shapeFor(mission?.kind).isTerminal(mission?.status) === true } catch { return false }
}
/** @param {any} row @returns {boolean} */
function liveRosterRow(row) {
  return Boolean(row) && (isWorkerRole(row.role) || isReviewerRole(row.role)) && !ROSTER_INACTIVE_STATES.includes(row.state) && row.state !== 'reserved'
}
/** @param {any} state @returns {Array<Record<string, any>>} */
function liveRosterRows(state) {
  const missions = Array.isArray(state?.missions) ? state.missions : []
  return (Array.isArray(state?.roster) ? state.roster : []).filter((row) => {
    if (!liveRosterRow(row)) return false
    const mission = missions.find((entry) => entry && entry.id === row.missionId)
    return !mission || !terminalMission(mission)
  })
}
/** @param {any} state @param {any} attempt @param {Array<Record<string, any>>} rows @returns {boolean} */
function attemptOnLiveRoster(state, attempt, rows = liveRosterRows(state)) {
  const refs = isPlainObject(attempt?.runtimeRefs) ? attempt.runtimeRefs : {}
  return rows.some((row) => row.planAttemptId === attempt?.attemptId || (
    row.missionId === attempt?.missionId && row.role === attempt?.role && (
      (nonEmpty(refs.agentId) && refs.agentId !== RUNTIME_REF_UNKNOWN && row.agentId === refs.agentId) ||
      (nonEmpty(refs.rosterName) && refs.rosterName !== RUNTIME_REF_UNKNOWN && row.name === refs.rosterName)
    )
  ))
}

/**
 * The shared live-worker usage counter. Live roster workers/reviewers count,
 * active plan attempts without a live roster row count (covers the durable
 * write-ahead window), and unclaimed scheduler launch reservations count until
 * claimed or superseded. Manual-owned, scheduler-owned and later transferred
 * attempts therefore share one ceiling.
 * @param {Record<string, any>} state
 * @param {{ excludeMissionId?: string, excludePendingActionId?: string }} [options]
 * @returns {number}
 */
export function liveWorkerCapacityUsage(state, options = {}) {
  const missions = Array.isArray(state?.missions) ? state.missions : []
  const missionFor = (id) => missions.find((entry) => entry && entry.id === id)
  const allLiveRows = liveRosterRows(state)
  const budgetRows = allLiveRows.filter((row) => row.missionId !== options.excludeMissionId && missionFor(row.missionId) && roleUsesBudget(missionFor(row.missionId), row.role))
  let usage = budgetRows.length
  for (const attempt of planAttemptLog(state?.plan)) {
    // A fenced attempt occupies its shared slot until an authoritative
    // confirmed stop (#449); only then does it stop counting as a live worker.
    if (!attempt || attempt.state === 'terminal' || planAttemptHasConfirmedStop(attempt) || attempt.missionId === options.excludeMissionId) continue
    const mission = missionFor(attempt.missionId)
    if (!mission || !roleUsesBudget(mission, attempt.role)) continue
    if (attemptOnLiveRoster(state, attempt, budgetRows)) continue
    usage += 1
  }
  const pending = Array.isArray(state?.scheduler?.pending) ? state.scheduler.pending : []
  for (const entry of pending) {
    if (!entry || (entry.kind !== 'spawn-worker' && entry.kind !== 'spawn-reviewer')) continue
    if (entry.missionId === options.excludeMissionId || entry.actionId === options.excludePendingActionId) continue
    const role = entry.role ?? (entry.kind === 'spawn-reviewer' ? 'reviewer' : 'worker')
    if (planAttemptForAction(state?.plan, { actionId: entry.actionId, missionId: entry.missionId, role })) continue
    if (budgetRows.some((row) => row.missionId === entry.missionId && row.role === role)) continue
    const mission = missionFor(entry.missionId)
    if (!mission || terminalMission(mission) || !roleUsesBudget(mission, role)) continue
    usage += 1
  }
  return usage
}

/**
 * Under-lock claim guard shared by scheduler claims: a durable active owner
 * blocks competing launches, and role launches recheck the shared ceiling.
 * @param {any} state @param {any} plan @param {any} pending @param {any} mission @param {any} config
 * @returns {string | null}
 */
export function schedulerClaimOwnershipBlocker(state, plan, pending, mission, config) {
  // #450: durable release-without-retry / release-ownership choices can never
  // be bypassed by a pending intent or a fresh/resumed tick.
  const releaseChoice = planAttemptReleaseChoice(latestPlanAttempt(plan, mission.id))
  if (releaseChoice) return releaseChoice
  let active = activePlanAttemptForNode(plan, mission.id)
  if (active && active.state === 'fenced' && planAttemptReturnedForRetry(active)) active = null
  const roleLaunch = pending.kind === 'spawn-worker' || pending.kind === 'spawn-reviewer'
  const owns = Boolean(active && active.state === 'active' && active.owner === 'scheduler' && active.actionId === pending.actionId && roleLaunch)
  if (active && !owns) return active.state === 'fenced' ? 'attempt-fenced' : active.owner === 'manual' ? 'manual-owned' : 'attempt-active'
  if (unresolvedManualPlanHold(plan, mission.id)) return 'manual-attempt-held'
  if (roleLaunch && !owns && liveWorkerCapacityUsage(state, { excludePendingActionId: pending.actionId }) >= configuredLiveWorkerLimit(config)) return 'worker-limit'
  return null
}

/** @param {Record<string, any>} state @returns {number} */
export function countUnrosteredManualLiveAttempts(state) {
  const missions = Array.isArray(state?.missions) ? state.missions : []
  const liveRows = liveRosterRows(state)
  let count = 0
  for (const attempt of planAttemptLog(state?.plan)) {
    if (!attempt || attempt.state === 'terminal' || planAttemptHasConfirmedStop(attempt) || attempt.owner !== 'manual') continue
    const mission = missions.find((entry) => entry && entry.id === attempt.missionId)
    if (!mission || !roleUsesBudget(mission, attempt.role)) continue
    if (attemptOnLiveRoster(state, attempt, liveRows)) continue
    count += 1
  }
  return count
}

/** @param {any} actor @param {string} missionId @returns {{ actor: string, role: string }} */
function requireOperator(actor, missionId) {
  if (!isObject(actor) || !isTowerRole(actor.role)) {
    const name = isObject(actor) && nonEmpty(actor.name) ? String(actor.name) : 'caller'
    const role = isObject(actor) && nonEmpty(actor.role) ? String(actor.role) : 'unknown'
    throw new TowerToolError(
      'not-authorized',
      `only an authorised Tower/human operator can register manual ownership on plan node ${missionId}; ${name} (${role}) cannot acquire or transfer ownership`,
      { details: { reason: 'plan-ownership-unauthorized', missionId, actor: name, role } },
    )
  }
  const name = nonEmpty(actor.name) ? actor.name : 'tower'
  return { actor: clip(name, ACTOR_MAX), role: String(actor.role) }
}

/**
 * Canonical plan-bearing input for one node as recorded in an accepted
 * revisionLog snapshot. Revision snapshots retain planned task status; the
 * execution input comparison strips it exactly like attempt snapshots do.
 * @param {any} node
 * @returns {Record<string, any>}
 */
function acceptedRevisionNodeInput(node) {
  return canonicalPlanInputNode(node, { priority: node?.priority })
}

/** @param {any} plan @param {string} missionId @returns {string | null} */
function acceptedRevisionNodeJson(plan, missionId) {
  const log = Array.isArray(plan?.revisionLog) ? plan.revisionLog : []
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const record = log[index]
    if (!record || record.revision !== plan.revision || !isObject(record.snapshot)) continue
    const nodes = Array.isArray(record.snapshot.nodes) ? record.snapshot.nodes : []
    const node = nodes.find((entry) => entry && entry.id === missionId)
    return node ? canonicalPlanJson(acceptedRevisionNodeInput(node)) : null
  }
  return null
}

/** @param {Record<string, any>} attempt @param {string} acceptedJson @returns {boolean} */
function attemptInputMatchesAcceptedRevision(attempt, acceptedJson) {
  if (!isObject(attempt?.inputSnapshot)) return false
  /** @type {Record<string, any>} */
  const frozen = {}
  for (const key of PLAN_SNAPSHOT_NODE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(attempt.inputSnapshot, key)) frozen[key] = attempt.inputSnapshot[key]
  }
  return canonicalPlanJson(frozen) === acceptedJson
}

/**
 * Whether a durable worker attempt counts as started execution for completed
 * node freshness. Manual ownership is written before Host delivery, so a manual
 * attempt settled failed/cancelled/interrupted without an accepted dispatch or
 * a real turn binding never consumed the accepted retask input and must not
 * mask that fresh work on retry. Any attempt with an accepted dispatch or turn
 * binding, any active record and every scheduler-owned attempt counts, so a
 * genuinely started manual attempt at the retask revision still consumes it.
 * @param {Record<string, any> | null | undefined} attempt
 * @returns {boolean}
 */
function workerAttemptStartedExecution(attempt) {
  if (!isObject(attempt)) return false
  if (attempt.owner !== 'manual') return true
  if (attempt.state !== 'terminal') return true
  if (!['failed', 'cancelled', 'interrupted'].includes(String(attempt.terminalOutcome))) return true
  if (attempt.dispatchOutcome === 'accepted') return true
  const refs = isObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  return nonEmpty(refs.turnId) && refs.turnId !== RUNTIME_REF_UNKNOWN
}

/** @param {any} plan @param {string} missionId @returns {Record<string, any> | null} */
function latestStartedWorkerPlanAttempt(plan, missionId) {
  const log = planAttemptLog(plan)
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const attempt = log[index]
    if (!attempt || attempt.missionId !== missionId || !isWorkerRole(attempt.role)) continue
    if (!workerAttemptStartedExecution(attempt)) continue
    return attempt
  }
  return null
}

/**
 * A completed node has fresh work only when accepted plan revisions prove it:
 * the current accepted revisionLog snapshot for this node must differ from the
 * latest durable worker attempt that actually started execution (or, with no
 * such worker attempt, from the first accepted snapshot). Pre-delivery failed
 * manual wake/spawn reservations do not consume the accepted input. Mutable
 * live mission fields that a legacy/generic writer changed outside a revision
 * never qualify.
 * @param {any} state @param {any} mission @returns {boolean}
 */
function completedNodeHasFreshWork(state, mission) {
  const plan = state?.plan
  if (!isPlainObject(plan) || !Number.isInteger(plan.revision) || plan.revision < 1) return false
  const acceptedJson = acceptedRevisionNodeJson(plan, mission.id)
  if (acceptedJson === null) return false
  const latest = latestStartedWorkerPlanAttempt(plan, mission.id)
  if (latest) {
    if (!(Number.isInteger(latest.planRevision) && plan.revision > latest.planRevision)) return false
    return !attemptInputMatchesAcceptedRevision(latest, acceptedJson)
  }
  if (plan.revision < 2) return false
  const log = Array.isArray(plan.revisionLog) ? plan.revisionLog : []
  const firstNodes = Array.isArray(log[0]?.snapshot?.nodes) ? log[0].snapshot.nodes : []
  const first = firstNodes.find((node) => node && node.id === mission.id)
  if (!first) return false
  return canonicalPlanJson(acceptedRevisionNodeInput(first)) !== acceptedJson
}

/**
 * Pure eligibility check for a new manual-owned attempt. Non-plan missions
 * return null (legacy manual behavior is unchanged). Plan nodes fail closed
 * with stable guidance before any state or Host side effect.
 * @param {Record<string, any>} state
 * @param {{ missionId: string, role: string, actor: any, config?: any, reason?: string, agentId?: string, rosterName?: string, source?: string }} input
 * @returns {{ mission: Record<string, any>, role: 'worker'|'reviewer' } | null}
 */
export function checkManualPlanAttemptEligibility(state, input) {
  const missionId = String(input?.missionId ?? '')
  if (!isPlanBearingMission(state, missionId)) return null
  const role = String(input?.role ?? '')
  if (!PLAN_ATTEMPT_ROLES.includes(role)) {
    throw new TowerToolError('invalid-argument', `manual plan attempt role must be one of ${PLAN_ATTEMPT_ROLES.join('|')}`)
  }
  const operator = requireOperator(input?.actor, missionId)
  const plan = state.plan
  const missions = Array.isArray(state.missions) ? state.missions : []
  const mission = missions.find((entry) => entry && entry.id === missionId)
  if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${missionId}"`)
  if (!Number.isInteger(plan.revision) || plan.revision < 1) {
    throw new TowerToolError('invalid-transition', `plan node ${missionId} has no committed plan revision to freeze; no manual attempt or Host launch was created`, { details: { reason: 'plan-revision-missing', missionId } })
  }
  const gate = planReviewGate(state, input?.config ?? {})
  if (!gate.ok) {
    throw new TowerToolError('plan-review-blocked', `plan revision ${gate.revision} auto-review is ${gate.status}; manual execution on ${missionId} is blocked until the revision review passes`, { details: { status: gate.status, revision: gate.revision, missionId } })
  }
  if (terminalMission(mission)) {
    throw new TowerToolError(
      'invalid-transition',
      `mission ${missionId} is ${mission.status} (terminal); terminal plan nodes cannot start manual execution. Use mission.hotEdit to add future work as a new node, or the existing review/merge operations; no manual attempt or Host launch was created`,
      { details: { reason: 'plan-node-terminal', missionId, status: mission.status } },
    )
  }
  const active = activePlanAttemptForNode(plan, missionId)
  if (active && active.state === 'fenced') {
    const refusal = fencedAttemptReplacementRefusal(active, input)
    if (refusal) throw refusal
  } else if (active) {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} already has active ${active.owner}-owned attempt ${active.attemptId}; plain agent.send steers it, while restart/replacement requires an explicit fenced stop and confirmed-stop recovery; no duplicate manual attempt was created`,
      { details: { reason: 'plan-attempt-active', missionId, attemptId: active.attemptId, owner: active.owner } },
    )
  }
  const claimedPending = (Array.isArray(state.scheduler?.pending) ? state.scheduler.pending : []).find((entry) => entry && entry.missionId === missionId && entry.claimedAt !== undefined)
  if (claimedPending) {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} has a scheduler action ${claimedPending.actionId} (${claimedPending.kind}) already claimed and in flight; wait for it to settle before registering manual ownership; no manual attempt was created`,
      { details: { reason: 'scheduler-action-in-flight', missionId, actionId: claimedPending.actionId } },
    )
  }
  let freshCompletedWork = false
  if (mission.status === 'completed') {
    if (isWorkerRole(role)) {
      freshCompletedWork = completedNodeHasFreshWork(state, mission)
      if (!freshCompletedWork) {
        throw new TowerToolError(
          'invalid-transition',
          `mission ${missionId} is completed and no accepted future plan revision supplies new work for it; wake/warm-resume is refused. Append future tasks with mission.hotEdit({ expectedRevision, operations: [{ op: "retask", missionId: "${missionId}", tasks: [...existingTasks, "new task"] }] }) and then start the new manual attempt; a wake never silently reopens completed scope`,
          { details: { reason: 'completed-without-new-revision', missionId, planRevision: plan.revision } },
        )
      }
    }
  } else if (mission.status === 'active') {
    const prior = latestPlanAttempt(plan, missionId)
    if (!prior) {
      throw new TowerToolError(
        'invalid-transition',
        `mission ${missionId} is active with no durable attempt or ownership provenance (legacy active-unowned); implicit adoption is refused. Resolve the legacy record explicitly with the tower-only agent.resolveLegacy({ missionId, outcome: "stopped" | "abandoned", reason, callRef? }) operator path before starting new work; no manual attempt or Host launch was created`,
        { details: { reason: 'legacy-active-unowned', missionId } },
      )
    }
  } else if (!['planned', 'paused', 'blocked'].includes(mission.status)) {
    throw new TowerToolError(
      'invalid-transition',
      `mission ${missionId} is ${mission.status} and is not eligible for a new manual-owned plan attempt; no manual attempt or Host launch was created`,
      { details: { reason: 'plan-node-ineligible', missionId, status: mission.status } },
    )
  }
  const shape = missionShape(mission)
  const blockers = roleMissionBlockers(role, {
    shape,
    mission,
    reviewAvailable: input?.config?.review?.mode !== 'off',
  })
  if (blockers.length > 0) {
    const blocker = blockers[0]
    throw new TowerToolError(blocker.code, blocker.message, {
      ...(blocker.nextAction ? { nextAction: blocker.nextAction } : {}),
      details: { reason: 'role-gate-refused', missionId, role },
    })
  }
  if (roleUsesBudget(mission, role)) {
    const max = configuredLiveWorkerLimit(input?.config)
    const usage = liveWorkerCapacityUsage(state, { excludeMissionId: missionId })
    if (usage >= max) {
      throw new TowerToolError(
        'worker-limit',
        `live worker limit reached (${max}); manual and scheduled attempts share spawn.maxLiveWorkers, and ${usage} live or reserved slot(s) are already occupied. No manual attempt, roster reservation or Host launch was created for ${missionId}`,
        { details: { max, occupied: usage, missionId, reason: 'shared-live-worker-limit' } },
      )
    }
  }
  // Keep the normalized operator check in the qualification path so the same
  // authorization result applies when called from preflight or commit.
  void operator
  return { mission, role: /** @type {'worker'|'reviewer'} */ (role) }
}

/**
 * Remove one node's scheduler intents and derived projections without touching
 * any other node. Unstarted manual acquisition removes unclaimed intents only;
 * a live ownership transfer also detaches the claimed running intent/projection
 * so the scheduler stops advancing that node at once (the durable manual-owned
 * attempt remains authoritative and the worker keeps running).
 * @param {Record<string, any>} state
 * @param {string} missionId
 * @param {number} now
 * @param {{ includeClaimed?: boolean, cause?: string, detail?: string }} [options]
 */
function detachSchedulerNode(state, missionId, now, options = {}) {
  const scheduler = state?.scheduler
  if (!isPlainObject(scheduler)) return
  const includeClaimed = options.includeClaimed === true
  const pending = Array.isArray(scheduler.pending) ? scheduler.pending : []
  const removed = pending.filter((entry) => entry && entry.missionId === missionId && (includeClaimed || entry.claimedAt === undefined))
  const ids = new Set(removed.map((entry) => entry.actionId).filter((id) => typeof id === 'string'))
  if (removed.length > 0) {
    scheduler.pending = pending.filter((entry) => !removed.includes(entry))
    for (const row of Array.isArray(scheduler.attempts) ? scheduler.attempts : []) {
      if (!row || !(ids.has(row.attemptId) || ids.has(row.actionId))) continue
      if (row.state === 'pending' || row.state === 'started') {
        row.state = 'cancelled'
        row.endedAt = now
        row.cause = options.cause ?? 'superseded'
        row.detail = options.detail ?? `superseded by manual ownership registration on ${missionId}`
      }
    }
    if (Array.isArray(scheduler.running)) {
      scheduler.running = scheduler.running.filter((run) => !run || (!ids.has(run.actionId) && !ids.has(run.attemptId)))
    }
  }
  if (includeClaimed) {
    if (Array.isArray(scheduler.running)) {
      scheduler.running = scheduler.running.filter((run) => !run || run.missionId !== missionId)
    }
    for (const row of Array.isArray(scheduler.attempts) ? scheduler.attempts : []) {
      if (!row || row.missionId !== missionId) continue
      if (row.state === 'pending' || row.state === 'started') {
        row.state = 'cancelled'
        row.endedAt = now
        row.cause = options.cause ?? 'ownership-transferred'
        row.detail = options.detail ?? `scheduler stopped advancing ${missionId}: ownership transferred to a manual operator`
      }
    }
  }
  if (Array.isArray(scheduler.queue)) {
    scheduler.queue = scheduler.queue.filter((entry) => !entry || entry.missionId !== missionId)
  }
  if (Array.isArray(scheduler.blocked)) {
    scheduler.blocked = scheduler.blocked.filter((entry) => !entry || entry.missionId !== missionId)
  }
}

/**
 * Register a new manual-owned attempt on a plan-bearing node. Caller holds the
 * state lock, persists the same draft before any Host call, and uses the same
 * eligibility authority for preflight. Non-plan missions return null.
 * @param {Record<string, any>} state
 * @param {{ missionId: string, role: string, actor: any, ref: string, at: number, reason?: string, source?: string, rosterName?: string, agentId?: string, sessionId?: string, turnId?: string, operationalAttemptId?: string, requestToken?: string, config?: any }} input
 * @returns {Record<string, any> | null}
 */
export function appendManualPlanAttempt(state, input) {
  const qualified = checkManualPlanAttemptEligibility(state, input)
  if (!qualified) return null
  const { mission, role } = qualified
  const plan = state.plan
  const now = Number.isFinite(input.at) ? input.at : Date.now()
  const ref = bounded(input.ref, PLAN_ATTEMPT_TOKEN_MAX)
  if (!ref) throw new TypeError('manual plan attempt requires a bounded call reference')
  if (isReviewerRole(role) && !latestWorkerPlanAttempt(plan, mission.id)) {
    throw new TowerToolError(
      'invalid-transition',
      `manual reviewer attempt on plan node ${mission.id} requires an existing durable worker attempt to examine; no reviewer attempt was created`,
      { details: { reason: 'reviewer-subject-missing', missionId: mission.id } },
    )
  }
  let snapshot
  try {
    snapshot = canonicalPlanAttemptSnapshot(state, mission.id, { role: /** @type {'worker'|'reviewer'} */ (role) })
  } catch (error) {
    throw new TowerToolError('invalid-transition', `plan node ${mission.id} cannot freeze manual ${role} input: ${String(error?.message ?? error)}; no attempt was created`, { cause: error, details: { reason: 'manual-snapshot-refused', missionId: mission.id } })
  }
  const inputDigest = planAttemptSnapshotDigest(snapshot)
  const operator = requireOperator(input.actor, mission.id)
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0
    ? sanitizePlanAuditText(input.reason.trim(), PLAN_ATTEMPT_VALUE_MAX)
    : undefined
  detachSchedulerNode(state, mission.id, now)
  ensurePlanAttemptLedger(plan)
  const seq = plan.attemptSeq + 1
  plan.attemptSeq = seq
  const attemptId = `plan-attempt-${seq}-${mission.id}-${role}`
  const runtimeRef = (value) => bounded(value, PLAN_ATTEMPT_TOKEN_MAX) ?? RUNTIME_REF_UNKNOWN
  /** @type {Record<string, any>} */
  const attempt = {
    attemptId,
    seq,
    actionId: ref,
    missionId: mission.id,
    role,
    missionKind: typeof snapshot.kind === 'string' ? snapshot.kind : 'build',
    owner: 'manual',
    source: 'manual',
    ownershipHistory: [{
      action: 'acquire',
      owner: 'manual',
      actor: operator.actor,
      role: operator.role,
      at: now,
      ref,
      ...(reason !== undefined ? { reason } : {}),
    }],
    state: 'active',
    planRevision: plan.revision,
    inputDigest,
    inputSnapshot: snapshot,
    requestedAt: now,
    startedAt: now,
    terminalOutcome: 'unknown',
    terminalAt: 'unknown',
    runtimeRefs: {
      operationalAttemptId: runtimeRef(input.operationalAttemptId),
      rosterName: runtimeRef(input.rosterName),
      agentId: runtimeRef(input.agentId),
      sessionId: runtimeRef(input.sessionId),
      turnId: runtimeRef(input.turnId),
      requestToken: runtimeRef(input.requestToken ?? ref),
    },
    dispatchOutcome: 'unknown',
  }
  plan.attemptLog.push(attempt)
  if (isWorkerRole(role) && input.source !== 'wake') {
    const priorStatus = mission.status
    // Fresh spawn / warm resume on a planned node let their existing success
    // writes activate the mission (so pre-activation cancellations roll back to
    // planned). Classic spawn lets recordSpawn clear worker-died blockers with
    // its audit. Wake (#446/R481 F365-1) is deliberately not gated here: its
    // registration only reserves durable ownership, and reconcileWokenTurn
    // clears the paused/blocked/completed gate in the same transaction that
    // records successful delivery, so a failed/timed-out Host wake leaves both
    // the gate and the retry path untouched while the attempt settles failed.
    const onlyWorkerDiedBlockers = priorStatus === 'blocked' && Array.isArray(mission.blockers) && mission.blockers.length > 0 && mission.blockers.every((entry) => String(entry).includes('worker-died'))
    if (priorStatus === 'paused' || priorStatus === 'completed' || (priorStatus === 'blocked' && !onlyWorkerDiedBlockers)) {
      mission.status = 'active'
      if (priorStatus === 'paused') delete mission.pauseCause
      if (priorStatus === 'blocked') mission.blockers = []
      mission.updatedAt = now
    }
  }
  // Filled by check, retained to make the authorization side effect explicit.
  void input.source
  return attempt
}

/**
 * Explicit live ownership transfer for one plan node (#447, ADR 0032 §4).
 * Caller holds the state lock and persists the same draft before any Host
 * side effect. The SAME active scheduler-owned attempt id, frozen input
 * snapshot/digest, runtime refs and running worker are preserved; only the
 * durable owner changes to `manual` and an immutable `transfer` action records
 * actor/role/time/call reference/reason/previousOwner->owner. The node's
 * scheduler intents/projections are detached in the same transaction so only
 * that node stops automatic advancement. No stop/fence/cancel/new worker and no
 * capacity release happen here. Returns null when the node has no active
 * attempt (an unstarted planned node is acquired through the new-attempt
 * registration path instead). Terminal nodes, manual-owned live attempts,
 * role mismatches, plan-review gates and non-operator actors fail closed
 * without mutating the draft.
 * @param {Record<string, any>} state
 * @param {{ missionId: string, role?: string, actor: any, ref: string, at?: number, reason?: string, config?: any }} input
 * @returns {{ attempt: Record<string, any>, action: Record<string, any> } | null}
 */
export function transferLivePlanAttemptInState(state, input) {
  const missionId = String(input?.missionId ?? '')
  if (!isPlanBearingMission(state, missionId)) return null
  const plan = state.plan
  const missions = Array.isArray(state.missions) ? state.missions : []
  const mission = missions.find((entry) => entry && entry.id === missionId)
  if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${missionId}"`)
  const operator = requireOperator(input?.actor, missionId)
  const gate = planReviewGate(state, input?.config ?? {})
  if (!gate.ok) {
    throw new TowerToolError(
      'plan-review-blocked',
      `plan revision ${gate.revision} auto-review is ${gate.status}; takeover of ${missionId} is blocked until the revision review passes`,
      { details: { status: gate.status, revision: gate.revision, missionId, reason: 'plan-review-blocked' } },
    )
  }
  if (terminalMission(mission)) {
    throw new TowerToolError(
      'invalid-transition',
      `mission ${missionId} is ${mission.status} (terminal); terminal plan nodes can never be taken over. Use mission.hotEdit to add future work as a new node, or the existing review/merge operations; no ownership or attempt changed`,
      { details: { reason: 'plan-node-terminal', missionId, status: mission.status } },
    )
  }
  const attempt = activePlanAttemptForNode(plan, missionId)
  if (!attempt) return null
  if (attempt.state === 'fenced') {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} attempt ${attempt.attemptId} is fenced (terminating/draining); a fenced attempt can never be transferred or made writable again. Replacement is a fresh attempt only after agent.confirmStop records fresh authoritative Host evidence; no ownership, attempt or worker changed`,
      { details: { reason: 'plan-attempt-fenced', missionId, attemptId: attempt.attemptId, owner: attempt.owner, state: 'fenced', stopStatus: planAttemptHasConfirmedStop(attempt) ? 'confirmed-stopped' : 'terminating-unconfirmed', replacement: planAttemptHasConfirmedStop(attempt) ? { allowed: true, method: 'agent.spawn' } : { allowed: false, blockedBy: 'confirmed-stop-required' } } },
    )
  }
  if (input?.role !== undefined && String(input.role) !== attempt.role) {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} has a live ${attempt.role} attempt ${attempt.attemptId}; takeover with role "${String(input.role)}" is refused. Retry with role: "${attempt.role}" to transfer that attempt in place; no ownership or attempt changed`,
      { details: { reason: 'plan-attempt-role-mismatch', missionId, attemptId: attempt.attemptId, attemptRole: attempt.role, requestedRole: String(input.role) } },
    )
  }
  if (attempt.owner === 'manual') {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} already has active manual-owned attempt ${attempt.attemptId}; a duplicate or concurrent takeover is refused and plain agent.send steers the running worker. Stopping or replacing it requires the explicit interrupt/fenced replacement path; no ownership, attempt or worker changed`,
      { details: { reason: 'plan-attempt-already-manual', missionId, attemptId: attempt.attemptId, owner: attempt.owner } },
    )
  }
  if (attempt.owner !== 'scheduler') {
    throw new TowerToolError(
      'invalid-transition',
      `plan node ${missionId} active attempt ${attempt.attemptId} is owned by ${String(attempt.owner)} and is not eligible for a scheduler-to-manual transfer; no state changed`,
      { details: { reason: 'plan-attempt-not-transferable', missionId, attemptId: attempt.attemptId, owner: attempt.owner } },
    )
  }
  const now = Number.isFinite(input?.at) ? Number(input.at) : Date.now()
  const ref = bounded(input?.ref, PLAN_ATTEMPT_TOKEN_MAX)
  if (!ref) throw new TypeError('live plan attempt transfer requires a bounded call reference')
  const reason = typeof input?.reason === 'string' && input.reason.trim().length > 0
    ? sanitizePlanAuditText(input.reason.trim(), PLAN_ATTEMPT_VALUE_MAX)
    : undefined
  /** @type {Record<string, any>} */
  const action = {
    action: 'transfer',
    owner: 'manual',
    previousOwner: attempt.owner,
    actor: operator.actor,
    role: operator.role,
    at: now,
    ref,
    ...(reason !== undefined ? { reason } : {}),
  }
  attempt.ownershipHistory.push(action)
  attempt.owner = 'manual'
  detachSchedulerNode(state, missionId, now, {
    includeClaimed: true,
    cause: 'ownership-transferred',
    detail: `scheduler stopped advancing ${missionId}: attempt ${attempt.attemptId} transferred to manual owner ${operator.actor}`,
  })
  return { attempt, action }
}

