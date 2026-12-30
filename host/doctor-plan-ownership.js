// #454 read-only doctor row for plan ownership discrepancies.
//
// Compares derived roster/activity/mission projections with the authoritative
// plan attempt ledger through the pure domain derivation. Warn-only like the
// other advisory doctor rows: it never fails health, never writes or reconciles
// state, never changes ownership and never derives ownership truth from a
// projection. Unknown/stale liveness observations are reported explicitly as
// unknown/unconfirmed rather than healthy or dead.
// @ts-check
import { planOwnershipDiscrepancies } from '../domain/plan/discrepancies.js'
import { CONFIRMED_STOP_MAX_AGE_MS } from '../domain/plan/confirmed-stop.js'
import { sanitizePlanAuditText } from '../domain/plan/audit-text.js'
import { hydrateClosedPlanForRead } from '../app/plan-cycle.js'

export const PLAN_OWNERSHIP_CHECK_ID = 'plan-ownership'
const DETAIL_MAX = 2800
const MAX_FACTS = 12
const ACTION_TEXT = 'read-only diagnostic: nothing was repaired, reconciled, released or reassigned and derived rows stay untouched; inspect authoritative ownership with tower.mission.planDag({ auditLimit: 10 }) inside tower_script, then fix the derived projection or let an authorised operator act explicitly'

/** @param {Record<string, any>} fact */
function describeDiscrepancy(fact) {
  switch (fact.id) {
    case 'derived-roster-claims-live-for-terminal':
      return `roster ${fact.rosterName} on ${fact.missionId} state=${fact.rosterState} claims live but durable attempt ${fact.attemptId} is terminal outcome=${fact.terminalOutcome}`
    case 'derived-roster-claims-live-for-fenced':
      return `roster ${fact.rosterName} on ${fact.missionId} state=${fact.rosterState} claims live but durable attempt ${fact.attemptId} is fenced (${fact.stopState})`
    case 'derived-roster-claims-ended-for-active':
      return `roster ${fact.rosterName} on ${fact.missionId} state=${fact.rosterState} claims ended but durable attempt ${fact.attemptId} is active under ${fact.owner}; roster is not liveness proof`
    case 'derived-roster-unknown-attempt':
      return `roster ${fact.rosterName} on ${fact.missionId} state=${fact.rosterState} stamps planAttemptId=${fact.attemptId} which is not in the durable attempt ledger`
    case 'derived-roster-live-without-durable-attempt':
      return `roster ${fact.rosterName} state=${fact.rosterState} on plan node ${fact.missionId} claims live with no durable attempt/owner (legacy/unknown provenance, not fabricated)`
    case 'derived-roster-binding-mismatch':
      return `roster ${fact.rosterName} binds attempt ${fact.attemptId} but mission/role ${fact.missionId}/${fact.rosterRole} differs from durable ${fact.durableMissionId}/${fact.durableRole}`
    case 'derived-operational-attempt-unknown-attempt':
      return `operational attempt ${fact.operationalAttemptId} on ${fact.missionId} state=${fact.operationalState} links unknown plan attempt ${fact.attemptId}`
    case 'derived-operational-attempt-claims-live-for-terminal':
    case 'derived-operational-attempt-claims-live-for-fenced':
      return `operational attempt ${fact.operationalAttemptId} (${fact.missionId}) state=${fact.operationalState} claims open but durable attempt ${fact.attemptId} is ${fact.durableState}${fact.terminalOutcome ? ` outcome=${fact.terminalOutcome}` : ''}${fact.stopState ? ` (${fact.stopState})` : ''}`
    case 'derived-operational-attempt-claims-ended-for-active':
      return `operational attempt ${fact.operationalAttemptId} (${fact.missionId}) state=${fact.operationalState} claims ended but durable attempt ${fact.attemptId} is active under ${fact.owner}; derived end is not a death`
    case 'derived-scheduler-running-unknown-attempt':
      return `scheduler.running ${fact.schedulerAttemptId} on ${fact.missionId} phase=${fact.phase} links unknown plan attempt ${fact.attemptId}`
    case 'derived-scheduler-running-claims-live-for-terminal':
    case 'derived-scheduler-running-claims-live-for-fenced':
      return `scheduler.running ${fact.schedulerAttemptId} on ${fact.missionId} phase=${fact.phase} claims active but durable attempt ${fact.attemptId} is ${fact.durableState}${fact.terminalOutcome ? ` outcome=${fact.terminalOutcome}` : ''}${fact.stopState ? ` (${fact.stopState})` : ''}`
    case 'derived-scheduler-running-claims-ended-for-active':
      return `scheduler.running ${fact.schedulerAttemptId} on ${fact.missionId} phase=settled claims done but durable attempt ${fact.attemptId} is active under ${fact.owner}`
    case 'derived-scheduler-attempt-unknown-attempt':
      return `scheduler.attempts ${fact.schedulerAttemptId} on ${fact.missionId} state=${fact.schedulerState} links unknown plan attempt ${fact.attemptId}`
    case 'derived-scheduler-attempt-claims-live-for-terminal':
    case 'derived-scheduler-attempt-claims-live-for-fenced':
      return `scheduler.attempts ${fact.schedulerAttemptId} on ${fact.missionId} state=${fact.schedulerState} claims live but durable attempt ${fact.attemptId} is ${fact.durableState}${fact.terminalOutcome ? ` outcome=${fact.terminalOutcome}` : ''}${fact.stopState ? ` (${fact.stopState})` : ''}`
    case 'derived-scheduler-attempt-claims-ended-for-active':
      return `scheduler.attempts ${fact.schedulerAttemptId} on ${fact.missionId} state=${fact.schedulerState} claims ended but durable attempt ${fact.attemptId} is active under ${fact.owner}`
    case 'derived-mission-completed-for-active':
    case 'derived-mission-merged-for-active':
    case 'derived-mission-abandoned-for-active':
      return `mission ${fact.missionId} status=${fact.missionStatus} conflicts with durable attempt ${fact.attemptId} still active under ${fact.owner}`
    case 'derived-mission-completed-for-fenced':
    case 'derived-mission-merged-for-fenced':
    case 'derived-mission-abandoned-for-fenced':
      return `mission ${fact.missionId} status=${fact.missionStatus} conflicts with durable attempt ${fact.attemptId} still fenced (${fact.stopState})`
    default:
      return `discrepancy ${fact.id} on ${fact.missionId ?? 'unknown'}${fact.attemptId ? ` attempt=${fact.attemptId}` : ''}`
  }
}

/** @param {Record<string, any>} item */
function describeObservation(item) {
  switch (item.id) {
    case 'active-liveness-unconfirmed':
      return `durable active attempt ${item.attemptId} (${item.missionId}, owner=${item.owner}) has no fresh Host observation recorded: liveness unknown/unconfirmed, not healthy or dead`
    case 'active-live-observation-stale':
      return `durable active attempt ${item.attemptId} (${item.missionId}, owner=${item.owner}) last reported live at ${item.observedAt} (${item.reason}, source=${item.source}) but the observation is ${item.freshness}${item.ageMs !== null && item.ageMs !== undefined ? ` (age ${item.ageMs}ms > ${CONFIRMED_STOP_MAX_AGE_MS}ms)` : ''}: liveness unknown/unconfirmed, not healthy or dead`
    case 'active-liveness-unknown':
      return `durable active attempt ${item.attemptId} (${item.missionId}, owner=${item.owner}) last observation outcome=${item.outcome} reason=${item.reason} observedAt=${item.observedAt} freshness=${item.freshness}: liveness unknown/unconfirmed, not healthy or dead`
    case 'fenced-stop-unconfirmed':
      return `durable fenced attempt ${item.attemptId} (${item.missionId}, owner=${item.owner}) has no confirmed stop since fence at ${item.fenceAt}: terminating/draining, awaited fresh authoritative bound Host evidence; not treated as stopped or dead`
    default:
      return `observation ${item.id} on ${item.missionId ?? 'unknown'}${item.attemptId ? ` attempt=${item.attemptId}` : ''}`
  }
}

/**
 * Build the warn-only doctor row, or null when there is no plan/legacy plan
 * data at all (non-plan doctor output is unchanged).
 * @param {Record<string, any>} state persisted/hydrated state snapshot
 * @param {{ now?: number }} [options]
 * @returns {{ id: string, status: 'pass'|'warn', detail: string, action?: string } | null}
 */
export function planOwnershipCheck(state, options = {}) {
  try {
    const report = planOwnershipDiscrepancies(state, { now: options.now })
    if (!report.available && !report.legacy) return null
    if (report.legacy) {
      const detail = sanitizePlanAuditText(
        `legacy plan revision ${report.planRevision ?? 'unknown'} has no authoritative attempt ledger: ownership/terminal provenance is legacy / unknown-provenance, not verified healthy or dead`,
        DETAIL_MAX,
      )
      return {
        id: PLAN_OWNERSHIP_CHECK_ID,
        status: 'warn',
        detail,
        action: 'read the legacy/unknown-provenance labels with tower.mission.planDag({}) inside tower_script; resolve an unresolved active-unowned node explicitly with tower.agent.resolveLegacy({ missionId, outcome, reason }); doctor never fabricates an owner, attempt, timestamp or confirmed stop and never repairs state',
      }
    }
    const facts = [
      ...report.discrepancies.map((fact) => describeDiscrepancy(fact)),
      ...report.observations.map((item) => describeObservation(item)),
    ]
    const checked = report.checked
    if (facts.length === 0) {
      return {
        id: PLAN_OWNERSHIP_CHECK_ID,
        status: 'pass',
        detail: sanitizePlanAuditText(
          `durable ownership agrees with derived projections: ${checked.attempts} attempt(s), ${checked.rosterRows} roster row(s), ${checked.operationalAttempts} operational attempt(s), ${checked.schedulerRows} scheduler row(s), ${checked.missions} mission row(s) checked; no discrepancy and no unconfirmed liveness observation`,
          DETAIL_MAX,
        ),
      }
    }
    const hidden = facts.length - MAX_FACTS
    const shown = facts.slice(0, MAX_FACTS).map((fact) => sanitizePlanAuditText(fact, 320))
    const counts = `${report.discrepancies.length} ownership discrepanc${report.discrepancies.length === 1 ? 'y' : 'ies'} and ${report.observations.length} unknown/unconfirmed observation${report.observations.length === 1 ? '' : 's'}`
    return {
      id: PLAN_OWNERSHIP_CHECK_ID,
      status: 'warn',
      detail: sanitizePlanAuditText(`${counts} across ${checked.attempts} durable attempt(s) and derived roster/activity/mission rows: ${shown.join('; ')}${hidden > 0 ? `; +${hidden} more (see ownershipAudit)` : ''}`, DETAIL_MAX),
      action: ACTION_TEXT,
    }
  } catch (error) {
    return {
      id: PLAN_OWNERSHIP_CHECK_ID,
      status: 'warn',
      detail: sanitizePlanAuditText(`plan ownership state could not be inspected read-only: ${String(/** @type {any} */ (error)?.message ?? error)}`, 400),
      action: ACTION_TEXT,
    }
  }
}

/**
 * Explicit row for a closed-cycle archive that failed read-only validation.
 * @param {unknown} error
 */
export function planOwnershipUnreadableCheck(error) {
  return {
    id: PLAN_OWNERSHIP_CHECK_ID,
    status: 'warn',
    detail: sanitizePlanAuditText(`closed plan-cycle authority could not be read for ownership verification: ${String(/** @type {any} */ (error)?.message ?? error)}`, 400),
    action: ACTION_TEXT,
  }
}

/**
 * Doctor integration helper: hydrate a closed cycle in memory read-only, pick
 * the deterministic clock instant and return the row (or null for non-plan
 * state). Never writes or throws.
 * @param {any} tower
 * @param {Record<string, any>} state
 * @param {{ now?: number }} [options]
 */
export async function planOwnershipRowsForDoctor(tower, state, options = {}) {
  let now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : null
  if (now === null) {
    const clock = tower?.deps?.clock
    if (clock && typeof clock.now === 'function') {
      const value = Number(clock.now())
      if (Number.isFinite(value)) now = value
    }
    if (now === null) now = Date.now()
  }
  try {
    const readable = state?.plan?.cycle?.status === 'closed' ? await hydrateClosedPlanForRead(tower, state) : state
    const row = planOwnershipCheck(readable, { now })
    return row ? [row] : []
  } catch (error) {
    if (state?.plan?.cycle?.status === 'closed') return [planOwnershipUnreadableCheck(error)]
    const row = planOwnershipCheck(state, { now })
    return row ? [row] : []
  }
}
