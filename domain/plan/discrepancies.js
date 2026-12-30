// Read-only doctor discrepancy derivation for plan ownership (#454, ADR 0033
// §1/§8). Compares derived roster / operational-attempt / scheduler-activity /
// mission projections with the durable authoritative attempt ledger. Pure and
// deterministic for a given state + now: it never writes, never reconciles,
// never changes ownership and never lets a derived row decide truth. Unknown or
// stale liveness observations are reported as unknown/unconfirmed, never as
// healthy or dead.
// @ts-check
import { ROSTER_INACTIVE_STATES } from '../roster.js'
import { isReviewerRole, isWorkerRole } from '../roles.js'
import { planAttemptHasConfirmedStop } from './confirmed-stop.js'
import { planObservationAgeMs, planObservationFreshness } from './audit.js'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}
/** @param {unknown} value @returns {number | undefined} */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
/** @param {unknown} state @returns {boolean} */
function isLiveRosterState(state) {
  return typeof state === 'string' && !ROSTER_INACTIVE_STATES.includes(state)
}
/** @param {Record<string, any>} attempt @param {Record<string, any>} row */
function runtimeRefsMatch(attempt, row) {
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  if (nonEmpty(row.agentId) && nonEmpty(refs.agentId) && refs.agentId !== 'unknown' && row.agentId === refs.agentId) return true
  if (nonEmpty(row.name) && nonEmpty(refs.rosterName) && refs.rosterName !== 'unknown' && row.name === refs.rosterName) return true
  return false
}
/** @param {Record<string, any>} a @param {Record<string, any>} b */
function compareFacts(a, b) {
  const left = [a.id ?? '', a.missionId ?? '', a.attemptId ?? '', a.rosterName ?? a.operationalAttemptId ?? a.schedulerAttemptId ?? ''].map(String)
  const right = [b.id ?? '', b.missionId ?? '', b.attemptId ?? '', b.rosterName ?? b.operationalAttemptId ?? b.schedulerAttemptId ?? ''].map(String)
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

/**
 * Compare derived ownership/activity projections with durable plan authority.
 * Returns explicit discrepancy facts plus unknown/stale observation facts.
 * @param {Record<string, any>} state persisted Tower state (never mutated)
 * @param {{ now?: number }} [options]
 * @returns {{ available: boolean, legacy: boolean, planRevision: number | null, checked: { attempts: number, rosterRows: number, operationalAttempts: number, schedulerRows: number, missions: number }, discrepancies: Array<Record<string, any>>, observations: Array<Record<string, any>>, ok: boolean }}
 */
export function planOwnershipDiscrepancies(state, options = {}) {
  const now = finite(options.now)
  const plan = isPlainObject(state?.plan) ? state.plan : null
  const planRevision = plan !== null && typeof plan.revision === 'number' && Number.isInteger(plan.revision) ? plan.revision : null
  const hasPlanRevision = planRevision !== null && planRevision >= 1
  const graphNodes = plan !== null && Array.isArray(plan.graph?.nodes) ? plan.graph.nodes.filter((node) => isPlainObject(node) && nonEmpty(node.id)) : []
  const base = {
    available: false,
    legacy: false,
    planRevision,
    checked: { attempts: 0, rosterRows: 0, operationalAttempts: 0, schedulerRows: 0, missions: 0 },
    discrepancies: [],
    observations: [],
    ok: true,
  }
  if (!plan) return base
  if (!hasPlanRevision && graphNodes.length === 0 && !Array.isArray(plan.attemptLog)) return base
  if (!Array.isArray(plan.attemptLog)) {
    // Legacy rc.4/rc.5 plan with no authoritative attempt ledger: never invent
    // an owner/attempt or call the derived roster healthy/dead; report explicit
    // unknown provenance for the operator/doctor to inspect.
    return {
      ...base,
      available: false,
      legacy: true,
      observations: [{ id: 'legacy-unknown-provenance', kind: 'observation', label: 'legacy / unknown-provenance', planRevision: base.planRevision ?? 'unknown' }],
      ok: false,
    }
  }
  const log = plan.attemptLog.filter((attempt) => isPlainObject(attempt))
  const attemptsById = new Map()
  for (const attempt of log) if (nonEmpty(attempt.attemptId)) attemptsById.set(attempt.attemptId, attempt)
  const planNodeIds = new Set(graphNodes.map((node) => node.id))
  const attemptMissionIds = new Set(log.map((attempt) => attempt.missionId).filter((id) => nonEmpty(id)))
  const planMissions = new Set([...planNodeIds, ...attemptMissionIds])
  const latestByMission = new Map()
  for (const attempt of log) if (nonEmpty(attempt.missionId)) latestByMission.set(attempt.missionId, attempt)
  /** @type {Array<Record<string, any>>} */
  const discrepancies = []
  /** @type {Array<Record<string, any>>} */
  const observations = []
  const checked = { attempts: log.length, rosterRows: 0, operationalAttempts: 0, schedulerRows: 0, missions: 0 }
  /** @param {Record<string, any>} attempt @param {string} source @param {Record<string, any>} fact */
  const addLiveConflict = (attempt, source, fact) => {
    const confirmed = attempt.state === 'fenced' ? planAttemptHasConfirmedStop(attempt) : false
    const durableState = attempt.state
    const id = `${source}-claims-live-for-${durableState}`
    discrepancies.push({
      id,
      kind: 'discrepancy',
      source,
      missionId: attempt.missionId,
      attemptId: attempt.attemptId,
      durableState,
      ...(durableState === 'terminal' ? { terminalOutcome: attempt.terminalOutcome ?? 'unknown' } : {}),
      ...(durableState === 'fenced' ? { confirmedStop: confirmed, stopState: confirmed ? 'confirmed-stopped' : 'terminating-unconfirmed' } : {}),
      ...fact,
    })
  }
  /** @param {Record<string, any>} attempt @param {string} source @param {Record<string, any>} fact */
  const addEndedConflict = (attempt, source, fact) => {
    discrepancies.push({
      id: `${source}-claims-ended-for-active`,
      kind: 'discrepancy',
      source,
      missionId: attempt.missionId,
      attemptId: attempt.attemptId,
      durableState: 'active',
      owner: attempt.owner ?? 'unknown',
      ...fact,
    })
  }

  // Derived roster rows (`state.roster[]`).
  for (const row of Array.isArray(state.roster) ? state.roster : []) {
    if (!isPlainObject(row)) continue
    checked.rosterRows += 1
    const stamp = nonEmpty(row.planAttemptId) ? row.planAttemptId : null
    let attempt = stamp ? attemptsById.get(stamp) ?? null : null
    if (stamp && !attempt) {
      discrepancies.push({
        id: 'derived-roster-unknown-attempt',
        kind: 'discrepancy',
        source: 'roster',
        missionId: typeof row.missionId === 'string' ? row.missionId : 'unknown',
        attemptId: stamp,
        rosterName: typeof row.name === 'string' ? row.name : 'unknown',
        rosterState: typeof row.state === 'string' ? row.state : 'unknown',
        claim: 'roster row is stamped for an attempt that is not in the durable attempt ledger',
      })
      continue
    }
    if (!attempt && !stamp && planMissions.has(row.missionId)) {
      attempt = log.find((candidate) => candidate.missionId === row.missionId
        && (row.role === undefined || candidate.role === row.role)
        && runtimeRefsMatch(candidate, row)) ?? null
    }
    if (!attempt) {
      if (planMissions.has(row.missionId) && (isWorkerRole(row.role) || isReviewerRole(row.role)) && isLiveRosterState(row.state)) {
        discrepancies.push({
          id: 'derived-roster-live-without-durable-attempt',
          kind: 'discrepancy',
          source: 'roster',
          missionId: row.missionId,
          attemptId: null,
          rosterName: typeof row.name === 'string' ? row.name : 'unknown',
          rosterRole: typeof row.role === 'string' ? row.role : 'unknown',
          rosterState: typeof row.state === 'string' ? row.state : 'unknown',
          claim: 'derived roster row claims a live plan execution with no authoritative attempt/owner',
        })
      }
      continue
    }
    if ((nonEmpty(row.missionId) && row.missionId !== attempt.missionId) || (nonEmpty(row.role) && row.role !== attempt.role)) {
      discrepancies.push({
        id: 'derived-roster-binding-mismatch',
        kind: 'discrepancy',
        source: 'roster',
        missionId: row.missionId ?? 'unknown',
        attemptId: attempt.attemptId,
        rosterName: typeof row.name === 'string' ? row.name : 'unknown',
        rosterRole: typeof row.role === 'string' ? row.role : 'unknown',
        rosterState: typeof row.state === 'string' ? row.state : 'unknown',
        durableMissionId: attempt.missionId,
        durableRole: attempt.role,
      })
    }
    const rosterState = typeof row.state === 'string' ? row.state : 'unknown'
    const live = isLiveRosterState(row.state)
    if ((attempt.state === 'terminal' || attempt.state === 'fenced') && live) {
      addLiveConflict(attempt, 'derived-roster', {
        rosterName: typeof row.name === 'string' ? row.name : 'unknown',
        rosterState,
        rosterRole: typeof row.role === 'string' ? row.role : 'unknown',
        ...(stamp || runtimeRefsMatch(attempt, row) ? { binding: stamp ? 'planAttemptId' : 'runtime-identity' } : {}),
      })
    }
    if (attempt.state === 'active' && ROSTER_INACTIVE_STATES.includes(row.state)) {
      addEndedConflict(attempt, 'derived-roster', {
        rosterName: typeof row.name === 'string' ? row.name : 'unknown',
        rosterState,
      })
    }
  }

  // Derived operational attempts (`state.attempts[]`).
  for (const op of Array.isArray(state.attempts) ? state.attempts : []) {
    if (!isPlainObject(op)) continue
    checked.operationalAttempts += 1
    const stamp = nonEmpty(op.planAttemptId) ? op.planAttemptId : null
    let attempt = stamp ? attemptsById.get(stamp) ?? null : null
    if (stamp && !attempt) {
      discrepancies.push({
        id: 'derived-operational-attempt-unknown-attempt',
        kind: 'discrepancy',
        source: 'operational-attempt',
        missionId: typeof op.missionId === 'string' ? op.missionId : 'unknown',
        attemptId: stamp,
        operationalAttemptId: typeof op.attemptId === 'string' ? op.attemptId : 'unknown',
        rosterName: typeof op.rosterName === 'string' ? op.rosterName : 'unknown',
        operationalState: typeof op.state === 'string' ? op.state : 'unknown',
      })
      continue
    }
    if (!attempt && !stamp) {
      attempt = log.find((candidate) => candidate.missionId === op.missionId
        && nonEmpty(op.requestId) && candidate.actionId === op.requestId) ?? null
    }
    if (!attempt) continue
    const open = op.state === 'started' || op.endedAt === null || op.endedAt === undefined
    if ((attempt.state === 'terminal' || attempt.state === 'fenced') && open) {
      addLiveConflict(attempt, 'derived-operational-attempt', {
        operationalAttemptId: typeof op.attemptId === 'string' ? op.attemptId : 'unknown',
        rosterName: typeof op.rosterName === 'string' ? op.rosterName : 'unknown',
        operationalState: typeof op.state === 'string' ? op.state : 'unknown',
      })
    }
    if (attempt.state === 'active' && op.state === 'ended') {
      addEndedConflict(attempt, 'derived-operational-attempt', {
        operationalAttemptId: typeof op.attemptId === 'string' ? op.attemptId : 'unknown',
        operationalState: 'ended',
        ...(nonEmpty(op.cause) ? { cause: op.cause } : {}),
      })
    }
  }

  // Derived scheduler activity projections (`scheduler.running[]`, `.attempts[]`).
  const scheduler = isPlainObject(state.scheduler) ? state.scheduler : {}
  for (const run of Array.isArray(scheduler.running) ? scheduler.running : []) {
    if (!isPlainObject(run)) continue
    checked.schedulerRows += 1
    const stamp = nonEmpty(run.planAttemptId) ? run.planAttemptId : null
    let attempt = stamp ? attemptsById.get(stamp) ?? null : null
    if (stamp && !attempt) {
      discrepancies.push({
        id: 'derived-scheduler-running-unknown-attempt',
        kind: 'discrepancy',
        source: 'scheduler-running',
        missionId: typeof run.missionId === 'string' ? run.missionId : 'unknown',
        attemptId: stamp,
        schedulerAttemptId: typeof run.actionId === 'string' ? run.actionId : typeof run.attemptId === 'string' ? run.attemptId : 'unknown',
        phase: typeof run.phase === 'string' ? run.phase : 'unknown',
      })
      continue
    }
    if (!attempt && !stamp) {
      attempt = log.find((candidate) => candidate.missionId === run.missionId
        && nonEmpty(run.actionId) && candidate.actionId === run.actionId
        && (run.role === undefined || candidate.role === run.role)) ?? null
    }
    if (!attempt) continue
    const live = run.phase !== 'settled'
    if ((attempt.state === 'terminal' || attempt.state === 'fenced') && live) {
      addLiveConflict(attempt, 'derived-scheduler-running', {
        schedulerAttemptId: typeof run.actionId === 'string' ? run.actionId : typeof run.attemptId === 'string' ? run.attemptId : 'unknown',
        phase: typeof run.phase === 'string' ? run.phase : 'unknown',
      })
    }
    if (attempt.state === 'active' && run.phase === 'settled') {
      addEndedConflict(attempt, 'derived-scheduler-running', {
        schedulerAttemptId: typeof run.actionId === 'string' ? run.actionId : typeof run.attemptId === 'string' ? run.attemptId : 'unknown',
        phase: 'settled',
      })
    }
  }
  for (const row of Array.isArray(scheduler.attempts) ? scheduler.attempts : []) {
    if (!isPlainObject(row)) continue
    checked.schedulerRows += 1
    const stamp = nonEmpty(row.planAttemptId) ? row.planAttemptId : null
    let attempt = stamp ? attemptsById.get(stamp) ?? null : null
    if (stamp && !attempt) {
      discrepancies.push({
        id: 'derived-scheduler-attempt-unknown-attempt',
        kind: 'discrepancy',
        source: 'scheduler-attempt',
        missionId: typeof row.missionId === 'string' ? row.missionId : 'unknown',
        attemptId: stamp,
        schedulerAttemptId: typeof row.attemptId === 'string' ? row.attemptId : 'unknown',
        schedulerState: typeof row.state === 'string' ? row.state : 'unknown',
      })
      continue
    }
    if (!attempt && !stamp) {
      attempt = log.find((candidate) => candidate.missionId === row.missionId
        && nonEmpty(row.attemptId) && candidate.actionId === row.attemptId
        && (row.role === undefined || candidate.role === row.role)) ?? null
    }
    if (!attempt) continue
    const live = row.state === 'pending' || row.state === 'started'
    if ((attempt.state === 'terminal' || attempt.state === 'fenced') && live) {
      addLiveConflict(attempt, 'derived-scheduler-attempt', {
        schedulerAttemptId: typeof row.attemptId === 'string' ? row.attemptId : 'unknown',
        schedulerState: typeof row.state === 'string' ? row.state : 'unknown',
      })
    }
    if (attempt.state === 'active' && ['settled', 'failed', 'cancelled', 'died'].includes(String(row.state))) {
      addEndedConflict(attempt, 'derived-scheduler-attempt', {
        schedulerAttemptId: typeof row.attemptId === 'string' ? row.attemptId : 'unknown',
        schedulerState: typeof row.state === 'string' ? row.state : 'unknown',
      })
    }
  }

  // Derived mission lifecycle projection (`missions[].status`).
  for (const mission of Array.isArray(state.missions) ? state.missions : []) {
    if (!isPlainObject(mission) || !planMissions.has(mission.id)) continue
    checked.missions += 1
    const latest = latestByMission.get(mission.id)
    if (!latest) continue
    const terminalMission = ['completed', 'merged', 'abandoned'].includes(String(mission.status))
    if (terminalMission && (latest.state === 'active' || latest.state === 'fenced')) {
      const confirmed = latest.state === 'fenced' ? planAttemptHasConfirmedStop(latest) : false
      discrepancies.push({
        id: `derived-mission-${mission.status}-for-${latest.state}`,
        kind: 'discrepancy',
        source: 'mission',
        missionId: mission.id,
        missionStatus: mission.status,
        attemptId: latest.attemptId,
        durableState: latest.state,
        ...(latest.state === 'active' ? { owner: latest.owner ?? 'unknown' } : { confirmedStop: confirmed, stopState: confirmed ? 'confirmed-stopped' : 'terminating-unconfirmed' }),
      })
    }
  }

  // Liveness/freshness observations: unknown/stale/unconfirmed stay explicit.
  for (const attempt of log) {
    if (attempt.state === 'active') {
      const stored = isPlainObject(attempt.recovery) ? attempt.recovery : null
      if (!stored) {
        observations.push({
          id: 'active-liveness-unconfirmed',
          kind: 'observation',
          missionId: attempt.missionId,
          attemptId: attempt.attemptId,
          owner: attempt.owner ?? 'unknown',
          outcome: 'unknown',
          reason: 'no-observation-recorded',
          source: 'unknown',
          freshness: 'unknown',
        })
      } else if (stored.outcome === 'live') {
        const freshness = planObservationFreshness(stored.observedAt, now)
        if (freshness !== 'fresh') {
          observations.push({
            id: 'active-live-observation-stale',
            kind: 'observation',
            missionId: attempt.missionId,
            attemptId: attempt.attemptId,
            owner: attempt.owner ?? 'unknown',
            outcome: 'live',
            reason: typeof stored.reason === 'string' ? stored.reason : 'unknown',
            source: typeof stored.source === 'string' ? stored.source : 'unknown',
            observedAt: finite(stored.observedAt) ?? 'unknown',
            recordedAt: finite(stored.recordedAt) ?? 'unknown',
            ageMs: planObservationAgeMs(stored.observedAt, now),
            freshness,
          })
        }
      } else {
        observations.push({
          id: 'active-liveness-unknown',
          kind: 'observation',
          missionId: attempt.missionId,
          attemptId: attempt.attemptId,
          owner: attempt.owner ?? 'unknown',
          outcome: typeof stored.outcome === 'string' ? stored.outcome : 'unknown',
          reason: typeof stored.reason === 'string' ? stored.reason : 'unknown',
          source: typeof stored.source === 'string' ? stored.source : 'unknown',
          observedAt: finite(stored.observedAt) ?? 'unknown',
          recordedAt: finite(stored.recordedAt) ?? 'unknown',
          freshness: planObservationFreshness(stored.observedAt, now),
        })
      }
    }
    if (attempt.state === 'fenced' && !planAttemptHasConfirmedStop(attempt)) {
      observations.push({
        id: 'fenced-stop-unconfirmed',
        kind: 'observation',
        missionId: attempt.missionId,
        attemptId: attempt.attemptId,
        owner: attempt.owner ?? 'unknown',
        fenceAt: finite(attempt.fence?.at) ?? 'unknown',
        freshness: 'unknown',
        awaited: 'fresh authoritative Host subagent-catalog evidence bound to this attempt explicitly reporting the child inactive/stopped',
      })
    }
  }
  discrepancies.sort(compareFacts)
  observations.sort(compareFacts)
  return {
    ...base,
    available: true,
    checked,
    discrepancies,
    observations,
    ok: discrepancies.length === 0 && observations.length === 0,
  }
}
