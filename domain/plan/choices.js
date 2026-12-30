// Explicit operator failure choices and release controls for manual plan
// ownership (#450, ADR 0032 §9/§10, handoff §4.4).
//
// Pure domain: callers own the state lock, persistence and advisory activity.
// A held manual claim is a started manual attempt that reached terminal
// failed/interrupted/cancelled history, or a fenced manual attempt with fresh
// confirmed-stop evidence. An explicit choice is one append-only audited action
// on that attempt, releases manual ownership to the system scheduler, and never
// performs Host I/O, mints a replacement attempt, completes work or changes
// plan content/review/acceptance/merge gates.
// @ts-check
import { TowerToolError } from '../errors.js'
import { isReviewerRole, isTowerRole } from '../roles.js'
import { shapeFor } from '../shapes/index.js'
import {
  PLAN_ATTEMPT_ID_MAX,
  PLAN_ATTEMPT_OWNERSHIP_CHOICES,
  PLAN_ATTEMPT_VALUE_MAX,
} from './attempt-constants.js'
import { latestPlanAttempt, planAttemptById, planAttemptLog } from './attempts.js'
import { planAttemptStartedExecution } from './terminals.js'
import { planAttemptHasConfirmedStop, CONFIRMED_STOP_AWAITED } from './confirmed-stop.js'
import { planAttemptOwnershipChoice } from './attempt-choices.js'
import { sanitizePlanAuditText } from './audit-text.js'

const ACTOR_MAX = 120
const CLIP = '…'
const TERMINAL_MISSION_STATUS = Object.freeze(['merged', 'abandoned'])
const HELD_TERMINAL_OUTCOMES = Object.freeze(['failed', 'interrupted', 'cancelled'])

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
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}${CLIP}`
}
/** @param {any} mission @returns {boolean} */
function terminalMission(mission) {
  if (!mission || TERMINAL_MISSION_STATUS.includes(String(mission.status))) return true
  try { return shapeFor(mission.kind).isTerminal(mission.status) === true } catch { return false }
}
/** @param {string} reason @param {string} message @param {Record<string, any>} [details] */
function refuse(reason, message, details = {}) {
  return new TowerToolError('invalid-transition', message, { details: { reason, ...details } })
}
/** @param {string} reason @param {string} message @param {Record<string, any>} [details] */
function invalid(reason, message, details = {}) {
  return new TowerToolError('invalid-argument', message, { details: { reason, ...details } })
}
/** @param {any} actor @param {string} attemptId @returns {{ actor: string, role: string }} */
function requireOperator(actor, attemptId) {
  if (!isObject(actor) || !isTowerRole(actor.role)) {
    const name = isObject(actor) && nonEmpty(actor.name) ? String(actor.name) : 'caller'
    const role = isObject(actor) && nonEmpty(actor.role) ? String(actor.role) : 'unknown'
    throw new TowerToolError(
      'not-authorized',
      `only an authorised Tower/human operator can record an explicit ownership choice for plan attempt ${attemptId}; ${name} (${role}) cannot return, release or rewrite ownership`,
      { details: { reason: 'plan-ownership-unauthorized', attemptId, actor: name, role } },
    )
  }
  return { actor: clip(nonEmpty(actor.name) ? actor.name : 'tower', ACTOR_MAX), role: String(actor.role) }
}
/** @param {Record<string, any>} attempt @returns {boolean} */
function attemptStartedManual(attempt) {
  return attempt.owner === 'manual' && planAttemptStartedExecution(attempt)
}
/**
 * One held manual attempt or null. Terminal failed/interrupted/cancelled manual
 * attempts count only once execution started (pre-delivery failed wake/spawn
 * reservations stay retryable and are not holds). Fenced manual attempts are
 * held only after fresh confirmed-stop evidence; unconfirmed fences are refused
 * separately with visibility/guidance.
 * @param {Record<string, any>} attempt
 * @returns {boolean}
 */
function heldManualAttempt(attempt) {
  if (!isObject(attempt) || attempt.owner !== 'manual' || !planAttemptStartedExecution(attempt)) return false
  if (attempt.state === 'fenced') return true
  if (attempt.state === 'terminal') return HELD_TERMINAL_OUTCOMES.includes(String(attempt.terminalOutcome))
  return false
}
/** @param {Record<string, any>} attempt @param {Record<string, any>} action @param {boolean} duplicate @param {boolean} changed */
function choiceReceipt(attempt, action, duplicate, changed) {
  return {
    receiptId: `plan-choice-${action.action}-${attempt.seq}`,
    kind: 'plan-ownership-choice',
    action: action.action,
    attemptId: attempt.attemptId,
    missionId: attempt.missionId,
    attemptRole: attempt.role,
    state: attempt.state,
    previousOwner: action.previousOwner,
    owner: action.owner,
    previousState: action.previousState,
    previousMissionStatus: action.previousMissionStatus,
    missionStatus: action.missionStatus,
    actor: action.actor,
    actorRole: action.role,
    at: action.at,
    ref: action.ref,
    reason: action.reason,
    duplicate,
    changed,
    schedulerEligible: action.action === 'return-for-retry',
    summary: duplicate
      ? `plan attempt ${attempt.attemptId} already recorded ${action.action} by ${action.actor} at ${action.at}; duplicate request changed nothing`
      : `plan attempt ${attempt.attemptId} recorded ${action.action} by ${action.actor} (${action.role}); owner ${action.previousOwner} -> ${action.owner}, node ${action.previousMissionStatus} -> ${action.missionStatus}; no launch was performed`,
  }
}

/**
 * Apply ONE explicit failure choice / ownership release to a state draft.
 * Caller holds the state lock and persists the same draft only when `changed`
 * is true (the returned receipt is the stable idempotency/conflict key). No
 * Host work, attempt minting, completion or plan/gate change occurs here.
 *
 * Action names are the durable hyphenated vocabulary:
 * - `return-for-retry`: append audit, release manual ownership, return the node
 *   to ordinary scheduler eligibility (planned unless paused/blocked by a gate).
 * - `release-without-retry`: append audit, release ownership, park an active or
 *   planned node as paused for later planning; never retried or scheduled.
 * - `release-ownership`: append audit and release only the ownership claim;
 *   node lifecycle, gates, tasks and evidence stay untouched; never retried.
 * @param {Record<string, any>} state
 * @param {{ attemptId: string, action: string, actor: any, reason: string, ref: string, at: number }} input
 * @returns {Record<string, any>}
 */
export function applyManualOwnershipChoice(state, input) {
  const attemptId = bounded(input?.attemptId, PLAN_ATTEMPT_ID_MAX)
  if (!attemptId) throw invalid('attempt-id-invalid', 'an explicit ownership choice requires a bounded attemptId')
  const action = input?.action
  if (typeof action !== 'string' || !PLAN_ATTEMPT_OWNERSHIP_CHOICES.includes(action)) throw invalid('ownership-choice-invalid', `explicit ownership choice action must be one of ${PLAN_ATTEMPT_OWNERSHIP_CHOICES.join(', ')}`)
  const operator = requireOperator(input?.actor, attemptId)
  if (typeof input?.reason !== 'string' || input.reason.trim().length === 0) {
    throw invalid('operator-reason-required', `plan ownership choice ${action} for attempt ${attemptId} requires a non-empty bounded operator reason; no state, ownership history or activity changed`, { attemptId, action })
  }
  if (input.reason.trim().length > PLAN_ATTEMPT_VALUE_MAX) {
    throw invalid('operator-reason-too-long', `plan ownership choice ${action} for attempt ${attemptId} reason must be at most ${PLAN_ATTEMPT_VALUE_MAX} characters; no state changed`, { attemptId, action, max: PLAN_ATTEMPT_VALUE_MAX })
  }
  const reason = sanitizePlanAuditText(input.reason.trim(), PLAN_ATTEMPT_VALUE_MAX)
  const ref = bounded(input?.ref, PLAN_ATTEMPT_ID_MAX)
  if (!ref) throw invalid('operator-call-ref-invalid', `plan ownership choice ${action} for attempt ${attemptId} requires a bounded call reference; no state changed`, { attemptId, action })
  if (typeof input?.at !== 'number' || !Number.isFinite(input.at) || input.at < 0) throw invalid('operator-choice-time-invalid', `plan ownership choice ${action} for attempt ${attemptId} requires a finite non-negative decision time`)
  const at = Number(input.at)

  if (!isObject(state?.plan)) {
    throw refuse('plan-node-not-plan', `plan attempt ${attemptId} does not belong to a plan-bearing Tower state; explicit returnForRetry/releaseWithoutRetry/releaseOwnership controls apply only to plan-node ownership. Non-plan mission behavior is unchanged; no state changed`, { attemptId, action })
  }
  const plan = state.plan
  const attempt = planAttemptById(plan, attemptId)
  if (!attempt) {
    throw refuse('plan-attempt-missing', `plan attempt ${attemptId} is not retained; explicit ${action} refused and no state, history or activity changed`, { attemptId, action })
  }
  const existing = planAttemptOwnershipChoice(attempt)
  if (existing) {
    if (existing.action === action) return choiceReceipt(attempt, existing, true, false)
    throw refuse('plan-ownership-choice-conflict', `plan attempt ${attemptId} on ${attempt.missionId} already recorded explicit choice ${existing.action} by ${existing.actor} (${existing.role}) at ${existing.at}; conflicting ${action} is refused and no state, history or activity changed`, { attemptId, missionId: attempt.missionId, action, existingAction: existing.action, requestedAction: action, owner: attempt.owner, state: attempt.state })
  }
  const latest = latestPlanAttempt(plan, attempt.missionId)
  if (!latest || latest.attemptId !== attempt.attemptId) {
    throw refuse('plan-attempt-stale', `plan attempt ${attemptId} is not the current attempt for ${attempt.missionId} (current: ${latest?.attemptId ?? 'none'}); explicit ${action} refused and no state, history or activity changed`, { attemptId, missionId: attempt.missionId, action, currentAttemptId: latest?.attemptId ?? null })
  }
  const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === attempt.missionId)
  if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${attempt.missionId}"`)
  const nodeIds = Array.isArray(plan.graph?.nodes) ? plan.graph.nodes.map((node) => node?.id) : []
  if (!nodeIds.includes(mission.id)) {
    throw refuse('plan-node-not-plan', `mission ${mission.id} is not a plan-bearing node; explicit ${action} refused and no state changed`, { attemptId, missionId: mission.id, action })
  }
  if (mission.status === 'completed') {
    throw refuse('plan-node-completed', `mission ${mission.id} is completed; explicit ${action} cannot reopen completed scope. Append future work through mission.hotEdit or use the existing review/merge gates; no state, history or activity changed`, { attemptId, missionId: mission.id, action, status: mission.status, owner: attempt.owner, state: attempt.state })
  }
  if (terminalMission(mission)) {
    throw refuse('plan-node-terminal', `mission ${mission.id} is ${mission.status} (terminal); attempt ${attemptId} cannot be returned or released and no state, history or activity changed`, { attemptId, missionId: mission.id, action, status: mission.status, owner: attempt.owner, state: attempt.state })
  }
  if (attempt.owner !== 'manual') {
    throw refuse('plan-attempt-not-manual', `plan attempt ${attemptId} on ${mission.id} is owned by ${attempt.owner} (state ${attempt.state}), not by a manual operator claim; explicit ${action} refused and no state, history or activity changed`, { attemptId, missionId: mission.id, action, owner: attempt.owner, state: attempt.state })
  }
  if (attempt.state === 'active') {
    throw refuse('plan-attempt-active', `plan attempt ${attemptId} on ${mission.id} is active/live under manual owner ${attempt.owner}; ${action} cannot release or duplicate a live execution. Stop it with the fenced stop path first; no state, history or activity changed`, { attemptId, missionId: mission.id, action, owner: attempt.owner, state: attempt.state })
  }
  if (attempt.state === 'fenced' && !planAttemptHasConfirmedStop(attempt)) {
    throw refuse('plan-attempt-fenced', `plan node ${mission.id} has manual-owned attempt ${attemptId} fenced at ${String(attempt.fence?.at ?? 'unknown')} with NO confirmed stop; explicit ${action} is refused until a fresh authoritative Host observation confirms the old execution stopped or can no longer write. Run agent.confirmStop({ attemptId: "${attemptId}" }): timeout, callback return/error, roster/catalog absence, unreadable catalog and restart are not proof. No ownership, attempt or history changed`, {
      attemptId,
      missionId: mission.id,
      requestedChoice: action,
      owner: attempt.owner,
      state: 'fenced',
      stopStatus: 'terminating-unconfirmed',
      awaited: CONFIRMED_STOP_AWAITED,
      action: { method: 'agent.confirmStop', args: { attemptId } },
      replacement: { allowed: false, blockedBy: 'confirmed-stop-required' },
    })
  }
  if (!heldManualAttempt(attempt)) {
    const why = attempt.state === 'terminal' && attempt.terminalOutcome === 'completed'
      ? 'already recorded completed; ownership already returned to the scheduler'
      : attempt.state === 'terminal' && !planAttemptStartedExecution(attempt)
        ? 'ended before execution started and is not a held manual claim'
        : `state ${attempt.state}/${String(attempt.terminalOutcome)} is not a held failed/interrupted/cancelled or confirmed-stopped manual claim`
    throw refuse('plan-attempt-not-held', `plan attempt ${attemptId} on ${mission.id} is not held for an explicit failure choice (${why}); ${action} refused and no state, history or activity changed`, { attemptId, missionId: mission.id, action, owner: attempt.owner, state: attempt.state, terminalOutcome: attempt.terminalOutcome })
  }

  const previousState = attempt.state
  const previousMissionStatus = mission.status
  let missionStatus = mission.status
  if (action === 'return-for-retry') {
    if (mission.status === 'active' || mission.status === 'planned') {
      mission.status = 'planned'
      delete mission.pauseCause
      mission.updatedAt = at
      missionStatus = 'planned'
    } else if (mission.status === 'blocked') {
      const blockers = Array.isArray(mission.blockers) ? mission.blockers : []
      const onlyWorkerDied = blockers.length > 0 && blockers.every((entry) => String(entry).includes('worker-died'))
      if (onlyWorkerDied) {
        mission.status = 'planned'
        mission.blockers = []
        delete mission.pauseCause
        mission.updatedAt = at
        missionStatus = 'planned'
      }
    } else if (mission.status !== 'paused') {
      throw refuse('plan-node-ineligible', `mission ${mission.id} is ${mission.status} and cannot be returned to normal scheduler eligibility by ${action}; no state, history or activity changed`, { attemptId, missionId: mission.id, action, status: mission.status })
    }
  } else if (action === 'release-without-retry') {
    if (mission.status === 'active' || mission.status === 'planned') {
      mission.status = 'paused'
      mission.pauseCause = 'user'
      mission.updatedAt = at
      missionStatus = 'paused'
    }
  }
  /** @type {Record<string, any>} */
  const record = {
    action,
    owner: 'scheduler',
    previousOwner: 'manual',
    actor: operator.actor,
    role: operator.role,
    at,
    ref,
    reason,
    previousState,
    state: attempt.state,
    previousMissionStatus,
    missionStatus,
  }
  attempt.ownershipHistory.push(record)
  attempt.owner = 'scheduler'
  return choiceReceipt(attempt, record, false, true)
}

/**
 * Pure scheduler projection for a node's current plan-attempt ownership.
 * Returns:
 * - `{ skip: true }` for a live active attempt (scheduler must not run that node),
 * - `{ block, detail, attention }` for an unconfirmed/confirmed fence, a held
 *   failed/interrupted/cancelled manual claim, or a durable non-retry release
 *   choice (release-without-retry/release-ownership never auto-retry),
 * - `null` when normal mission/scheduler policy may evaluate the node
 *   (including an explicit return-for-retry terminal release or confirmed-fenced
 *   release; ordinary dependencies, gates, node/campaign pause, review and
 *   worker capacity still decide admission in the normal path).
 * @param {any} plan
 * @param {string} missionId
 * @param {{ now?: number, planRevision?: number, enabled?: boolean, pending?: any[], boundRosterIdentity?: boolean }} [options]
 * @returns {Record<string, any> | null}
 */
export function schedulerPlanAttemptGate(plan, missionId, options = {}) {
  if (!isObject(plan) || !nonEmpty(missionId)) return null
  const latest = latestPlanAttempt(plan, missionId)
  if (!latest) return null
  const now = Number.isFinite(options?.now) ? Number(options.now) : 0
  const planRevision = Number.isInteger(options?.planRevision) ? options.planRevision : (Number.isInteger(plan.revision) ? plan.revision : 0)
  const attention = (key, kind, reason) => ({ key, kind, missionId, reason, planRevision, at: now })
  if (latest.state === 'active') {
    // #451: the durable active attempt is authoritative. A deferred cold-owner
    // launch keeps its pending wait; only a fresh recorded `live` observation
    // confirms the same attempt. Anything else is explicit unknown: a
    // scheduler-owned attempt is blocked with attention and a manual-owned one
    // keeps its recorded owner with owner-preserved attention. Neither is an
    // automatic retry/transfer/duplicate and neither is rendered dead.
    const pending = Array.isArray(options?.pending) ? options.pending : []
    const marker = pending.find((entry) => entry && entry.actionId === latest.actionId && (entry.kind === 'spawn-worker' || entry.kind === 'spawn-reviewer'))
    const deferredLaunch = Boolean(marker && marker.deferredAt !== undefined && marker.claimedAt === undefined)
    if (deferredLaunch) return { skip: true, pendingLaunch: true }
    const observed = isObject(latest.recovery) ? latest.recovery : null
    if (observed && observed.outcome === 'live') return { skip: true }
    const reasonText = observed ? `${String(observed.outcome)} (${String(observed.reason)})` : 'unknown (no fresh observation recorded)'
    const observedAtText = observed && Number.isFinite(observed.observedAt) ? ` observedAt=${String(observed.observedAt)}` : ''
    if (latest.owner === 'manual') {
      // #451 F370-4: the owner-preserved attention is persisted and public to
      // operators, so it must name only actions that can actually bind. A
      // bound runtime/roster identity keeps the legal interrupt -> confirmStop
      // guidance; an identity-less active manual attempt states that its
      // durable owner/id is preserved but Host fencing/confirmation cannot bind,
      // and advertises no unusable verb. The binding fact is supplied by the
      // state-aware caller (evaluator); an unproven default is the neutral form.
      const boundIdentity = options?.boundRosterIdentity === true
      return {
        skip: true,
        attention: attention(
          `manual-owner-preserved:${missionId}:${latest.attemptId}`,
          'manual-owner-preserved-liveness-unknown',
          boundIdentity
            ? `manual attempt ${latest.attemptId} on ${missionId}: manual owner and attempt id preserved, liveness ${reasonText}. Operator: agent.interrupt on the bound roster row then agent.confirmStop; then a #450 release choice or fresh replacement.`
            : `manual attempt ${latest.attemptId} on ${missionId}: manual owner and attempt id preserved, liveness ${reasonText}. No bindable runtime/roster identity is recorded, so it cannot be fenced or confirmed from Host evidence; never duplicated, auto-retried or released.`,
        ),
      }
    }
    const kind = isReviewerRole(latest.role) ? 'reviewer-liveness-unknown' : 'worker-liveness-unknown'
    return {
      block: 'liveness-unknown',
      detail: `scheduler-owned attempt ${latest.attemptId} on ${missionId} is active with ${reasonText}${observedAtText}; the durable owner and attempt id are preserved and the node is blocked with attention, never automatically retried, replaced or duplicated — an explicit operator decision is required`,
      attention: attention(
        `${kind}:${missionId}:${latest.actionId || latest.attemptId}`,
        kind,
        `scheduler cannot confirm that ${latest.role} attempt ${latest.attemptId} on ${missionId} is live (${reasonText}${observedAtText}); the run stays unverified/blocked under its durable owner and is never treated as dead, retried, respawned or duplicated — an explicit operator decision is required`,
      ),
    }
  }
  if (latest.state === 'fenced') {
    const choice = planAttemptOwnershipChoice(latest)
    if (choice) {
      if (choice.action === 'return-for-retry') return null
      return releaseChoiceGate(latest, choice, missionId, planRevision, now)
    }
    const confirmedStop = planAttemptHasConfirmedStop(latest)
    if (confirmedStop) {
      return {
        block: 'awaiting-replacement',
        detail: `plan attempt ${latest.attemptId} is confirmed stopped at ${latest.confirmedStop.observedAt}; the node stays stopped/fenced awaiting an explicit operator replacement and is never retried automatically`,
        attention: attention(`confirmed-stopped:${missionId}:${latest.attemptId}`, 'plan-attempt-stopped', `attempt ${latest.attemptId} is confirmed stopped (not completed); start a fresh replacement explicitly with agent.spawn or agent.takeover after reviewing the node`),
      }
    }
    return {
      block: 'terminating',
      detail: `plan attempt ${latest.attemptId} is fenced since ${latest.fence?.at ?? 'unknown'}; mutation rights are revoked and the node stays terminating/draining with NO confirmed stop; awaited: fresh authoritative Host subagent-catalog evidence bound to this attempt reporting the child inactive; run tower.agent.confirmStop({ attemptId: "${latest.attemptId}" }) — timeout, callback return/error, roster/catalog absence, unreadable catalog and restart are not proof`,
      attention: attention(`terminating:${missionId}:${latest.attemptId}`, 'plan-attempt-terminating', `attempt ${latest.attemptId} was fenced at ${latest.fence?.at ?? 'unknown'} and no confirmed stop is recorded yet; awaited fresh authoritative Host evidence; run agent.confirmStop({ attemptId: "${latest.attemptId}" }); replacement is blocked`),
    }
  }
  if (latest.state === 'terminal') {
    const choice = planAttemptOwnershipChoice(latest)
    if (choice) {
      if (choice.action === 'return-for-retry') return null
      return releaseChoiceGate(latest, choice, missionId, planRevision, now)
    }
    if (attemptStartedManual(latest) && HELD_TERMINAL_OUTCOMES.includes(String(latest.terminalOutcome))) {
      return {
        block: 'manual-attempt-held',
        detail: `manual ${latest.role} attempt ${latest.attemptId} ended ${String(latest.terminalOutcome)} and remains owned by its operator until an explicit return-for-retry or release-without-retry choice`,
        attention: attention(`manual-attempt-held:${missionId}:${latest.attemptId}`, 'manual-attempt-held', `manual attempt ${latest.attemptId} ended ${String(latest.terminalOutcome)}; node is parked for explicit operator choice and is never retried automatically`),
      }
    }
  }
  return null
}

/** @param {Record<string, any>} latest @param {Record<string, any>} choice @param {string} missionId @param {number} planRevision @param {number} now */
function releaseChoiceGate(latest, choice, missionId, planRevision, now) {
  const releasedWithoutRetry = choice.action === 'release-without-retry'
  const reason = releasedWithoutRetry ? 'released-without-retry' : 'ownership-released'
  const label = releasedWithoutRetry ? 'releaseWithoutRetry' : 'releaseOwnership'
  // ADR 0033 §7 / R489 F369-1: scheduler projections are readable by every
  // role, so the persisted gate/attention narrative is actor-, callRef- and
  // reason-neutral. The full operator audit (actor, role, at, ref, reason)
  // stays in the attempt's ownershipHistory and the tower-only receipt/replay.
  const detail = `plan attempt ${latest.attemptId} on ${missionId} was explicitly released without automatic retry by a Tower operator via ${label}; this durable choice bars automatic retry, replacement, claim, review, merge or completion, and the node stays parked for later planning or abandon`
  return {
    block: reason,
    detail,
    attention: {
      key: `manual-claim-released:${missionId}:${latest.attemptId}:${choice.action}`,
      kind: 'manual-claim-released',
      missionId,
      reason: `manual ownership claim for attempt ${latest.attemptId} was explicitly released without automatic retry by a Tower operator via ${label}; no automatic retry or scheduling is admitted for this attempt`,
      planRevision,
      at: now,
    },
  }
}

/** @param {any} plan @param {string} missionId @returns {Record<string, any> | null} */
export function schedulerBlockingReleaseChoice(plan, missionId) {
  if (!isObject(plan) || !nonEmpty(missionId)) return null
  const latest = latestPlanAttempt(plan, missionId)
  if (!latest) return null
  const choice = planAttemptOwnershipChoice(latest)
  if (!choice) return null
  if (choice.action === 'release-without-retry' || choice.action === 'release-ownership') return choice
  return null
}

/**
 * True when a fenced historical attempt was released by explicit operator
 * choice (never unfenced; simply no longer the node's active owner). Used by
 * scheduler claim guard and deny-by-default capacity/lifecycle checks.
 * @param {any} plan @param {string} missionId @returns {Record<string, any> | null}
 */
export function releasedFencedAttemptForNode(plan, missionId) {
  if (!isObject(plan) || !nonEmpty(missionId)) return null
  for (let index = planAttemptLog(plan).length - 1; index >= 0; index -= 1) {
    const attempt = planAttemptLog(plan)[index]
    if (!attempt || attempt.missionId !== missionId) continue
    if (attempt.state !== 'fenced') return null
    return planAttemptOwnershipChoice(attempt) ? attempt : null
  }
  return null
}
