// Restart recovery and unknown-liveness derivation for plan-bearing nodes (#451,
// ADR 0033 §3–§4). Pure domain: no clock, I/O, Host or process-memory authority.
//
// Recovery is derived ONLY from durable authoritative records — the plan
// attempt ledger (ownership/fence/confirmed-stop/terminal/choice history) —
// plus a fresh, bounded Host observation supplied by the caller. Roster rows,
// activity rows, the absence of a catalog row, a timeout/error, an empty or
// non-authoritative catalog, and a process restart never establish death,
// stop or ownership. A fresh observation can confirm that the same recorded
// attempt is alive; it can never mint an attempt, transfer ownership or make
// the scheduler retry/replace an unknown execution.
//
// An active attempt carries an additive in-place `recovery` observation
// overlay (the last conclusive outcome transition: `live` or `unknown`). It is
// never written on fenced/terminal history; terminal attempts stay immutable.
// @ts-check

export const PLAN_RECOVERY_SOURCE_CATALOG = 'host.subagent-catalog.listDescendants'
export const PLAN_RECOVERY_SOURCE_REGISTRY = 'host.agent-registry'
export const PLAN_RECOVERY_SOURCES = Object.freeze([PLAN_RECOVERY_SOURCE_CATALOG, PLAN_RECOVERY_SOURCE_REGISTRY])
export const PLAN_RECOVERY_OUTCOMES = Object.freeze(['live', 'unknown'])
export const PLAN_RECOVERY_STATUSES = Object.freeze([
  'terminal',
  'fenced-confirmed',
  'fenced-terminating',
  'live-confirmed',
  'blocked-attention',
  'owner-preserved-unknown',
  'pending-start',
  'pending-no-attempt',
])
export const PLAN_RECOVERY_REASON_MAX = 80
export const PLAN_RECOVERY_RECORD_KEYS = Object.freeze(['outcome', 'reason', 'source', 'observedAt', 'recordedAt'])
export const PLAN_RECOVERY_OBSERVATION_KEYS = Object.freeze(['status', 'source', 'reason', 'observedAt', 'checkedAt', 'attempts'])
export const PLAN_RECOVERY_MANUAL_NEXT_ACTION = 'operator: agent.interrupt on the bound roster identity then agent.confirmStop from fresh authoritative Host evidence, then a valid #450 choice (returnForRetry/releaseWithoutRetry/releaseOwnership) or fresh authorised replacement'
export const PLAN_RECOVERY_MANUAL_IDENTITY_LESS_NEXT_ACTION = 'operator: no bound runtime/roster identity is recorded, so the attempt cannot be fenced or confirmed from Host evidence; the durable manual owner and attempt id stay preserved with attention — never duplicate, auto-retry or release an active attempt'
export const PLAN_RECOVERY_SCHEDULER_NEXT_ACTION = 'blocked: operator agent.takeover or agent.interrupt+confirmStop then fresh replacement'
export const PLAN_RECOVERY_SCHEDULER_IDENTITY_LESS_NEXT_ACTION = 'blocked: no bindable runtime/roster identity is recorded — the attempt is preserved with attention but cannot be safely fenced, confirmed or taken over from Host evidence; never duplicate, auto-retry or fabricate a launch'

const RUNTIME_REF_UNKNOWN = 'unknown'
const REASON_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/
const RECORD_KEYS = new Set(PLAN_RECOVERY_RECORD_KEYS)
const OBSERVATION_STATUSES = Object.freeze(['available', 'unavailable', 'unreadable'])
const CHOICE_ACTIONS = new Set(['return-for-retry', 'release-without-retry', 'release-ownership'])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.length > 0
}
/** @param {unknown} value @returns {boolean} */
function finiteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
/** @param {unknown} value @returns {value is string} */
function knownRef(value) {
  return nonEmpty(value) && value !== RUNTIME_REF_UNKNOWN
}
/** @param {unknown} value @param {string} fallback @returns {string} */
function reasonToken(value, fallback) {
  return typeof value === 'string' && REASON_PATTERN.test(value) ? value : fallback
}
/** @param {unknown} value @returns {string | null} */
function knownSource(value) {
  return typeof value === 'string' && PLAN_RECOVERY_SOURCES.includes(value) ? value : null
}
/** @param {Record<string, any>} record @param {string} reason @returns {string} */
function activityText(record, reason) {
  return `plan recovery: attempt ${String(record.attemptId ?? 'unknown')} observed ${record.outcome} (${reason}); durable owner and attempt id preserved`
}

/**
 * Validate the additive in-place recovery observation overlay on one durable
 * attempt record. Bounded metadata only: outcome, bounded reason token, source
 * enum and observation/recording clock instants. No raw Host text, prompt,
 * output, transcript or operator narrative is stored here.
 * @param {unknown} record
 * @param {string} where
 * @returns {string | null}
 */
export function recoveryRecordError(record, where) {
  if (!isPlainObject(record)) return `${where} is not an object`
  for (const key of Object.keys(record)) if (!RECORD_KEYS.has(key)) return `${where} has unexpected field ${key}`
  if (!PLAN_RECOVERY_OUTCOMES.includes(record.outcome)) return `${where}.outcome must be live or unknown`
  if (typeof record.reason !== 'string' || !REASON_PATTERN.test(record.reason)) return `${where}.reason is not a bounded observation reason token`
  if (!PLAN_RECOVERY_SOURCES.includes(record.source)) return `${where}.source is not a supported Host observation source`
  if (!finiteNonNegative(record.observedAt)) return `${where}.observedAt is invalid`
  if (!finiteNonNegative(record.recordedAt)) return `${where}.recordedAt is invalid`
  if (record.recordedAt < record.observedAt) return `${where}.recordedAt predates its observation`
  return null
}

/**
 * Normalize one fresh recovery observation supplied by the Host boundary. An
 * invalid/unavailable body is explicit `unavailable`, never live proof. Each
 * attempt entry carries only `{ outcome: 'live' | 'unknown', reason }`; the
 * outcome vocabulary deliberately has no `dead`/`gone` value.
 * @param {unknown} observation
 * @returns {{ status: 'available'|'unavailable'|'unreadable', source: string, reason?: string, observedAt: number, checkedAt: number, attempts: Record<string, { outcome: 'live'|'unknown', reason: string }> }}
 */
export function normalizeRecoveryObservation(observation) {
  if (!isPlainObject(observation) || !OBSERVATION_STATUSES.includes(String(observation.status))) {
    return {
      status: 'unavailable',
      source: knownSource(isPlainObject(observation) ? observation.source : null) ?? PLAN_RECOVERY_SOURCE_CATALOG,
      reason: 'observation-invalid',
      observedAt: 0,
      checkedAt: 0,
      attempts: {},
    }
  }
  const source = knownSource(observation.source) ?? PLAN_RECOVERY_SOURCE_CATALOG
  const observedAt = finiteNonNegative(observation.observedAt)
    ? Number(observation.observedAt)
    : finiteNonNegative(observation.checkedAt) ? Number(observation.checkedAt) : 0
  const checkedAt = finiteNonNegative(observation.checkedAt) ? Number(observation.checkedAt) : observedAt
  /** @type {Record<string, { outcome: 'live'|'unknown', reason: string }>} */
  const attempts = {}
  if (isPlainObject(observation.attempts)) {
    for (const [attemptId, entry] of Object.entries(observation.attempts)) {
      if (!nonEmpty(attemptId) || attemptId.length > 260 || !isPlainObject(entry)) continue
      const outcome = entry.outcome === 'live' ? 'live' : 'unknown'
      attempts[attemptId] = {
        outcome,
        reason: reasonToken(entry.reason, outcome === 'live' ? 'catalog-activity-running' : 'observation-unknown'),
      }
    }
  }
  return {
    status: /** @type {'available'|'unavailable'|'unreadable'} */ (observation.status),
    source,
    ...(observation.status === 'available'
      ? {}
      : { reason: reasonToken(observation.reason, observation.status === 'unreadable' ? 'observation-unreadable' : 'observation-unavailable') }),
    observedAt,
    checkedAt,
    attempts,
  }
}

/**
 * Resolve the durable attempts that a fresh Host observation should cover.
 * Binding uses only the attempt's durable `runtimeRefs` identity (agent id /
 * roster name) and the roster row that points at that exact attempt; a roster
 * row with a different agent identity never rebinds the attempt. The parent
 * session comes from the bound row, or falls back to the durable tower owner
 * identity so a missing derived roster row cannot make an observed child
 * unobservable. An attempt with no recorded runtime agent id is still listed
 * (with `agentId: null`) so the domain records explicit unknown.
 * @param {Record<string, any>} state
 * @returns {Array<{ attemptId: string, missionId: string, role: string, owner: string, agentId: string | null, rosterName: string | null, parentSessionId: string | null }>}
 */
export function planRecoveryObservationTargets(state) {
  const plan = state?.plan
  if (!isPlainObject(plan) || !Array.isArray(plan.attemptLog)) return []
  const roster = Array.isArray(state?.roster) ? state.roster : []
  const towerAgentId = knownRef(state?.towerAgentId) ? String(state.towerAgentId) : null
  /** @type {Array<{ attemptId: string, missionId: string, role: string, owner: string, agentId: string | null, rosterName: string | null, parentSessionId: string | null }>} */
  const targets = []
  for (const attempt of plan.attemptLog) {
    if (!isPlainObject(attempt) || attempt.state !== 'active') continue
    const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
    const agentId = knownRef(refs.agentId) ? String(refs.agentId) : null
    const durableRosterName = knownRef(refs.rosterName) ? String(refs.rosterName) : null
    const rows = roster.filter((row) => isPlainObject(row) && row.missionId === attempt.missionId && row.role === attempt.role)
    const stamped = rows.filter((row) => nonEmpty(row.planAttemptId))
    let row = stamped.length > 0 ? stamped.find((candidate) => candidate.planAttemptId === attempt.attemptId) ?? null : null
    if (!row) {
      row = rows.find((candidate) => (
        !nonEmpty(candidate.planAttemptId) &&
        agentId !== null &&
        candidate.agentId === agentId &&
        (durableRosterName === null || candidate.name === durableRosterName)
      )) ?? null
    }
    const parentSessionId = row && nonEmpty(row.parentSessionId) ? String(row.parentSessionId) : towerAgentId
    targets.push({
      attemptId: attempt.attemptId,
      missionId: attempt.missionId,
      role: attempt.role,
      owner: attempt.owner,
      agentId,
      rosterName: row && nonEmpty(row.name) ? String(row.name) : durableRosterName,
      parentSessionId,
    })
  }
  return targets
}

/**
 * Fallback normalization when the Host runtime exposes only the existing
 * agent-registry liveness observation. Only an explicit `live` entry proves
 * life; `absent`, `unknown`, a missing probe and unavailable/unreadable
 * observations all become explicit `unknown` (never a gone/dead outcome).
 * @param {unknown} liveness
 * @param {ReturnType<typeof planRecoveryObservationTargets>} targets
 * @param {{ now?: number, observedAt?: number, checkedAt?: number }} [options]
 * @returns {ReturnType<typeof normalizeRecoveryObservation>}
 */
export function recoveryObservationFromLiveness(liveness, targets, options = {}) {
  const at = finiteNonNegative(options.now) ? Number(options.now) : 0
  const observedAt = finiteNonNegative(options.observedAt) ? Number(options.observedAt) : at
  const checkedAt = finiteNonNegative(options.checkedAt) ? Number(options.checkedAt) : observedAt
  const raw = isPlainObject(liveness) ? liveness : null
  const status = raw && OBSERVATION_STATUSES.includes(String(raw.status)) ? /** @type {'available'|'unavailable'|'unreadable'} */ (String(raw.status)) : 'unavailable'
  const agents = raw && isPlainObject(raw.agents) ? raw.agents : {}
  /** @type {Record<string, { outcome: 'live'|'unknown', reason: string }>} */
  const attempts = {}
  for (const target of Array.isArray(targets) ? targets : []) {
    if (!isPlainObject(target) || !nonEmpty(target.attemptId)) continue
    if (!knownRef(target.agentId)) {
      attempts[target.attemptId] = { outcome: 'unknown', reason: 'runtime-identity-unknown' }
      continue
    }
    if (status !== 'available') {
      attempts[target.attemptId] = { outcome: 'unknown', reason: status === 'unreadable' ? 'liveness-unreadable' : 'liveness-unavailable' }
      continue
    }
    const entry = agents[target.agentId]
    if (!isPlainObject(entry)) attempts[target.attemptId] = { outcome: 'unknown', reason: 'registry-agent-not-probed' }
    else if (entry.state === 'live') attempts[target.attemptId] = { outcome: 'live', reason: 'registry-agent-live' }
    else if (entry.state === 'absent') attempts[target.attemptId] = { outcome: 'unknown', reason: 'registry-agent-absent' }
    else attempts[target.attemptId] = { outcome: 'unknown', reason: 'registry-agent-unknown' }
  }
  return normalizeRecoveryObservation({
    status,
    source: PLAN_RECOVERY_SOURCE_REGISTRY,
    ...(status === 'available'
      ? {}
      : { reason: status === 'unreadable' ? 'liveness-unreadable' : 'liveness-unavailable' }),
    observedAt,
    checkedAt,
    attempts,
  })
}

/**
 * Pure per-attempt observation classification from durable identity plus the
 * normalized fresh observation. No roster/activity guess is consulted here.
 * @param {Record<string, any>} attempt
 * @param {unknown} observation
 * @returns {{ outcome: 'live'|'unknown', reason: string, source: string, observedAt: number, checkedAt: number }}
 */
export function evaluatePlanAttemptRecoveryObservation(attempt, observation) {
  const obs = normalizeRecoveryObservation(observation)
  const refs = isPlainObject(attempt?.runtimeRefs) ? attempt.runtimeRefs : {}
  if (!knownRef(refs.agentId)) {
    return { outcome: 'unknown', reason: 'runtime-identity-unknown', source: obs.source, observedAt: obs.observedAt, checkedAt: obs.checkedAt }
  }
  if (obs.status !== 'available') {
    return {
      outcome: 'unknown',
      reason: obs.reason ?? (obs.status === 'unreadable' ? 'observation-unreadable' : 'observation-unavailable'),
      source: obs.source,
      observedAt: obs.observedAt,
      checkedAt: obs.checkedAt,
    }
  }
  const entry = isPlainObject(obs.attempts) ? obs.attempts[attempt.attemptId] : null
  if (!isPlainObject(entry)) {
    return { outcome: 'unknown', reason: 'observation-missing', source: obs.source, observedAt: obs.observedAt, checkedAt: obs.checkedAt }
  }
  return {
    outcome: entry.outcome === 'live' ? 'live' : 'unknown',
    reason: reasonToken(entry.reason, entry.outcome === 'live' ? 'catalog-activity-running' : 'observation-unknown'),
    source: obs.source,
    observedAt: obs.observedAt,
    checkedAt: obs.checkedAt,
  }
}

/**
 * Exact durable proof for #451 F370-1: an active scheduler-owned attempt whose
 * Host launch was provably never requested. Two windows are provable from the
 * durable write order without any clock, roster or catalog guess:
 * - `no-operational-attempt`: no operational attempt row, roster reservation or
 *   runtime binding exists for this claim. The spawn flow durably writes the
 *   operational attempt (`state.attempts`) BEFORE `reserveRoster` and BEFORE
 *   any Host `startActivation`, so nothing could have been launched.
 * - `operational-attempt-without-reservation`: the linked operational attempt is
 *   still `started`, carries only the null ending/failure fields written by
 *   `beginAttempt` (`endedAt:null`, no cause/code), has no child id AND has no
 *   durable activation-request intent marker (`activationRequestedAt` absent or
 *   null); no roster row (any state) exists for the attempt id or its dispatch
 *   name. The real `beginAttempt -> linkPlanAttemptRuntimeInState` write makes
 *   the plan attempt's `dispatchOutcome` `accepted` and records the operational
 *   id and dispatch roster name, so this branch recognizes exactly that linked
 *   shape. `app/activation-request.js` durably writes the intent marker on this
 *   row BEFORE every Host `startActivation` call, and the marker survives
 *   roster rollback; absence of a reservation alone is NOT proof (refusal
 *   rollback can delete the reserved row while activation is in flight). Only
 *   the absence of both the marker and every other launch signal proves that
 *   no activation was ever requested.
 * A recorded runtime agent/token, a real ending (`endedAt` finite number), an
 * ended/failed operational row, a bound child, any roster reservation OR any
 * activation-request marker value (including malformed values) makes the proof
 * fail closed: activation may have been requested.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} attempt
 * @returns {{ proven: true, proof: 'no-operational-attempt' | 'operational-attempt-without-reservation' } | { proven: false, reason: string }}
 */
export function planAttemptNeverLaunchedEvidence(state, attempt) {
  if (!isPlainObject(attempt)) return { proven: false, reason: 'attempt-invalid' }
  if (attempt.state !== 'active') return { proven: false, reason: 'attempt-not-active' }
  if (attempt.owner !== 'scheduler') return { proven: false, reason: 'attempt-not-scheduler-owned' }
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  if (knownRef(refs.agentId)) return { proven: false, reason: 'runtime-identity-recorded' }
  if (isPlainObject(attempt.recovery) && attempt.recovery.outcome === 'live') return { proven: false, reason: 'observation-live' }
  const operationalRows = planAttemptLinkedOperationalAttempts(state, attempt)
  const roster = Array.isArray(state?.roster) ? state.roster : []
  const rosterRows = roster.filter((row) => isPlainObject(row) && row.missionId === attempt.missionId && row.role === attempt.role)
  if (operationalRows.length === 0) {
    const identityUnknown = ['operationalAttemptId', 'rosterName', 'agentId', 'sessionId', 'turnId'].every((key) => !knownRef(refs[key]))
    if (attempt.dispatchOutcome !== 'unknown' || !identityUnknown) return { proven: false, reason: 'runtime-binding-recorded' }
    if (rosterRows.some((row) => row.planAttemptId === attempt.attemptId)) return { proven: false, reason: 'roster-reservation-present' }
    return { proven: true, proof: 'no-operational-attempt' }
  }
  if (operationalRows.length > 1) return { proven: false, reason: 'operational-attempt-ambiguous' }
  const operational = operationalRows[0]
  // F370-1 R492: `beginAttemptInState` always writes `endedAt:null` while the
  // row is open and `endAttemptInState` overwrites it with a finite timestamp.
  // Only a recorded ending (any non-null endedAt, including malformed values)
  // or a failure/child marker is an ending; `null`/absent is still started.
  const hasRecordedEnding = operational.endedAt !== undefined && operational.endedAt !== null
  if (operational.state !== 'started' || hasRecordedEnding || nonEmpty(operational.agentId) || nonEmpty(operational.cause) || nonEmpty(operational.code)) {
    return { proven: false, reason: 'operational-attempt-ended-or-bound' }
  }
  // F370-5 R495: durable Host activation-request intent is written before any
  // `startActivation` call and survives roster rollback. Its presence (even a
  // malformed value) means a worker may have been started: never prove
  // never-launched and never allow unsafe cancellation.
  if (operational.activationRequestedAt !== undefined && operational.activationRequestedAt !== null) {
    return { proven: false, reason: 'activation-request-recorded' }
  }
  if (operational.planAttemptId !== attempt.attemptId || refs.operationalAttemptId !== operational.attemptId) {
    return { proven: false, reason: 'operational-attempt-unlinked' }
  }
  const dispatchName = knownRef(refs.rosterName) ? String(refs.rosterName) : (nonEmpty(operational.rosterName) ? String(operational.rosterName) : null)
  if (!dispatchName) return { proven: false, reason: 'dispatch-name-missing' }
  if (roster.some((row) => isPlainObject(row) && (row.planAttemptId === attempt.attemptId || (row.missionId === attempt.missionId && row.name === dispatchName)))) {
    return { proven: false, reason: 'roster-reservation-present' }
  }
  return { proven: true, proof: 'operational-attempt-without-reservation' }
}

/**
 * Operational `state.attempts` rows durably linked to one plan attempt by plan
 * attempt id, request token (= actionId) or the recorded operational attempt id.
 * Shared by the never-launched proof and its atomic cancellation settlement so
 * both read the exact same linkage.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} attempt
 * @returns {Record<string, any>[]}
 */
export function planAttemptLinkedOperationalAttempts(state, attempt) {
  const refs = isPlainObject(attempt?.runtimeRefs) ? attempt.runtimeRefs : {}
  return (Array.isArray(state?.attempts) ? state.attempts : []).filter((row) => isPlainObject(row) && (
    row.planAttemptId === attempt?.attemptId ||
    (nonEmpty(attempt?.actionId) && row.requestId === attempt.actionId) ||
    (knownRef(refs.operationalAttemptId) && row.attemptId === refs.operationalAttemptId)
  ))
}

/**
 * Whether one active attempt has the fully bound runtime/roster identity that
 * `agent.interrupt` fencing and `agent.confirmStop` evidence require. Missing
 * or mismatched identity never advertises those verbs as resolving actions.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} attempt
 * @returns {boolean}
 */
export function planAttemptHasBoundRosterIdentity(state, attempt) {
  const refs = isPlainObject(attempt?.runtimeRefs) ? attempt.runtimeRefs : {}
  if (!knownRef(refs.agentId)) return false
  const rows = (Array.isArray(state?.roster) ? state.roster : []).filter((row) => isPlainObject(row) && row.missionId === attempt.missionId && row.role === attempt.role)
  const stamped = rows.filter((row) => nonEmpty(row.planAttemptId))
  const candidates = stamped.length > 0 ? stamped.filter((row) => row.planAttemptId === attempt.attemptId) : rows
  return candidates.some((row) => row.agentId === refs.agentId && (!knownRef(refs.rosterName) || row.name === refs.rosterName))
}

/**
 * Whether an active scheduler attempt is a still-deferred cold-owner launch
 * whose claim was released before any Host call. The explicit pending marker
 * owns the wait; it is not an observed-gone execution or a duplicate.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} attempt
 * @returns {boolean}
 */
export function planAttemptHasDeferredLaunch(state, attempt) {
  const pending = Array.isArray(state?.scheduler?.pending) ? state.scheduler.pending : []
  const marker = pending.find((entry) => entry && entry.actionId === attempt?.actionId && (entry.kind === 'spawn-worker' || entry.kind === 'spawn-reviewer'))
  if (!marker) return false
  const refs = isPlainObject(attempt?.runtimeRefs) ? attempt.runtimeRefs : {}
  return marker.deferredAt !== undefined && marker.claimedAt === undefined && !knownRef(refs.agentId)
}

/**
 * Write the fresh observation onto active durable attempts that are not
 * deferred cold-owner launches. The overlay is updated only when the observed
 * outcome, bounded reason or source changes (`unknown` -> `live`, `live` ->
 * `unknown`, or a fresher unknown reason/source replacing a stale streak
 * reason); repeated identical outcome/reason/source observations are
 * idempotent no-ops with no state write, audit row or launch. Fenced/terminal
 * records are never touched. Returns `{ changed, activity }`; pure and
 * wall-clock independent (the caller supplies the clock instant `now`).
 * @param {Record<string, any>} state
 * @param {unknown} observation
 * @param {number} now
 * @returns {{ changed: boolean, activity: string[] }}
 */
export function applyPlanAttemptRecoveryObservationInState(state, observation, now) {
  const nowAt = finiteNonNegative(now) ? Number(now) : 0
  const log = Array.isArray(state?.plan?.attemptLog) ? state.plan.attemptLog : []
  const activity = []
  let changed = false
  for (const attempt of log) {
    if (!isPlainObject(attempt) || attempt.state !== 'active') continue
    if (planAttemptHasDeferredLaunch(state, attempt)) continue
    const evaluated = evaluatePlanAttemptRecoveryObservation(attempt, observation)
    const existing = isPlainObject(attempt.recovery) ? attempt.recovery : null
    const nextReason = reasonToken(evaluated.reason, evaluated.outcome === 'live' ? 'catalog-activity-running' : 'observation-unknown')
    const nextSource = knownSource(evaluated.source) ?? PLAN_RECOVERY_SOURCE_CATALOG
    // Idempotent on outcome+reason+source: an identical repeat writes nothing,
    // while a fresher unknown reason inside an ongoing unknown streak replaces
    // a stale reason instead of pinning the first observation forever.
    if (existing && existing.outcome === evaluated.outcome && existing.reason === nextReason && existing.source === nextSource) continue
    const observedAt = evaluated.observedAt <= nowAt ? evaluated.observedAt : nowAt
    attempt.recovery = {
      outcome: evaluated.outcome,
      reason: nextReason,
      source: nextSource,
      observedAt,
      recordedAt: nowAt,
    }
    changed = true
    activity.push(activityText(attempt, attempt.recovery.reason))
  }
  return { changed, activity }
}

/**
 * Reconcile durable active scheduler attempts and their derived scheduler
 * projections after fresh observation. It never mints/transfers ownership and
 * never spawns: a scheduler-owned active attempt always has a tracked
 * projection (running when confirmed live, unverified when liveness is
 * unknown); a manual-owned active attempt is removed from scheduler tracking
 * and keeps its manual owner. Deferred cold-owner launches keep their pending
 * wait and are not observed as gone.
 * @param {Record<string, any>} state
 * @param {{ now?: number, observation?: unknown }} [options]
 * @returns {{ changed: boolean, activity: string[] }}
 */
export function reconcilePlanAttemptRecoveryInState(state, options = {}) {
  const nowAt = finiteNonNegative(options.now) ? Number(options.now) : 0
  const hasObservation = Object.prototype.hasOwnProperty.call(options, 'observation') && options.observation !== undefined
  const observed = hasObservation ? applyPlanAttemptRecoveryObservationInState(state, options.observation, nowAt) : { changed: false, activity: [] }
  let changed = observed.changed
  const activity = [...observed.activity]
  const scheduler = isPlainObject(state?.scheduler) ? state.scheduler : null
  const log = Array.isArray(state?.plan?.attemptLog) ? state.plan.attemptLog : []
  if (!scheduler || !Array.isArray(log)) return { changed, activity }
  if (!Array.isArray(scheduler.running)) scheduler.running = []
  const pending = Array.isArray(scheduler.pending) ? scheduler.pending : []
  for (const attempt of log) {
    if (!isPlainObject(attempt) || attempt.state !== 'active') continue
    const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
    const agentId = knownRef(refs.agentId) ? String(refs.agentId) : null
    const rosterName = knownRef(refs.rosterName) ? String(refs.rosterName) : null
    const linkedRuns = scheduler.running.filter((run) => run && (
      run.planAttemptId === attempt.attemptId ||
      (attempt.actionId && (run.actionId === attempt.actionId || run.attemptId === attempt.actionId))
    ))
    if (attempt.owner === 'manual') {
      if (linkedRuns.length > 0) {
        scheduler.running = scheduler.running.filter((run) => !linkedRuns.includes(run))
        changed = true
      }
      continue
    }
    if (attempt.owner !== 'scheduler') continue
    if (planAttemptHasDeferredLaunch(state, attempt)) continue
    const live = isPlainObject(attempt.recovery) && attempt.recovery.outcome === 'live'
    let run = linkedRuns[0] ?? null
    if (!run) {
      run = {
        missionId: attempt.missionId,
        role: attempt.role,
        actionId: attempt.actionId,
        attemptId: attempt.actionId,
        planAttemptId: attempt.attemptId,
        rosterName: rosterName ?? null,
        agentId: agentId ?? null,
        startedAt: attempt.startedAt,
        planRevision: attempt.planRevision,
        phase: live ? 'running' : 'unverified',
      }
      scheduler.running.push(run)
      changed = true
      activity.push(`plan recovery: tracking active scheduler attempt ${attempt.attemptId} on ${attempt.missionId} as ${run.phase}; no new launch or ownership change`)
      continue
    }
    let runChanged = false
    if (run.planAttemptId !== attempt.attemptId) { run.planAttemptId = attempt.attemptId; runChanged = true }
    if (agentId && run.agentId !== agentId) { run.agentId = agentId; runChanged = true }
    if (rosterName && run.rosterName !== rosterName) { run.rosterName = rosterName; runChanged = true }
    const nextPhase = live ? 'running' : 'unverified'
    if (run.phase !== nextPhase) { run.phase = nextPhase; runChanged = true }
    if (runChanged) changed = true
  }
  return { changed, activity }
}

/** @param {Record<string, any>} attempt @param {any} actor @returns {boolean} */
function attemptVisibleToActor(attempt, actor) {
  if (!isPlainObject(attempt) || !isPlainObject(actor)) return false
  const refs = isPlainObject(attempt.runtimeRefs) ? attempt.runtimeRefs : {}
  const agentId = nonEmpty(actor.agentId) ? String(actor.agentId) : ''
  if (agentId && refs.agentId === agentId) return true
  if (nonEmpty(actor.name) && actor.name !== RUNTIME_REF_UNKNOWN && refs.rosterName === actor.name) return true
  return false
}

/** @param {Record<string, any>} attempt @returns {Record<string, any> | null} */
function ownershipChoiceOf(attempt) {
  const history = Array.isArray(attempt?.ownershipHistory) ? attempt.ownershipHistory : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const action = history[index]
    if (action && CHOICE_ACTIONS.has(action.action)) return action
  }
  return null
}

/** @param {Record<string, any>} attempt @returns {Record<string, any> | null} */
function unlaunchedCancelOf(attempt) {
  const history = Array.isArray(attempt?.ownershipHistory) ? attempt.ownershipHistory : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const action = history[index]
    if (action && action.action === 'cancel-unlaunched') return action
  }
  return null
}

/** @param {Record<string, any>} state @param {Record<string, any>} attempt @param {Record<string, any>[]} pendingSpawns @returns {Record<string, any>} */
function activeRecoveryEntry(state, attempt, pendingSpawns) {
  const deferred = planAttemptHasDeferredLaunch({ scheduler: { pending: pendingSpawns } }, attempt)
  const base = {
    attemptId: attempt.attemptId,
    role: attempt.role,
    owner: attempt.owner,
    liveConfirmed: false,
    unknown: true,
    ownerPreserved: true,
    blocked: false,
    attention: false,
    autoRetry: false,
  }
  if (deferred) {
    return {
      ...base,
      status: 'pending-start',
      label: 'pending/unknown',
      observation: { outcome: 'unknown', reason: 'pending-launch' },
      nextAction: 'wait for same deferred attempt launch; no duplicate or death',
    }
  }
  const stored = isPlainObject(attempt.recovery) ? attempt.recovery : null
  const observation = stored
    ? { outcome: stored.outcome, reason: stored.reason, observedAt: stored.observedAt }
    : { outcome: null, reason: 'no-observation-recorded' }
  if (stored && stored.outcome === 'live') {
    return {
      ...base,
      status: 'live-confirmed',
      label: 'live confirmed same attempt',
      liveConfirmed: true,
      unknown: false,
      observation,
      nextAction: 'none: confirmed live — same recorded attempt under its durable owner; no duplicate/transfer',
    }
  }
  if (attempt.owner === 'manual') {
    return {
      ...base,
      status: 'owner-preserved-unknown',
      label: 'owner preserved / liveness unknown',
      attention: true,
      observation,
      nextAction: planAttemptHasBoundRosterIdentity(state, attempt) ? PLAN_RECOVERY_MANUAL_NEXT_ACTION : PLAN_RECOVERY_MANUAL_IDENTITY_LESS_NEXT_ACTION,
    }
  }
  const neverLaunched = planAttemptNeverLaunchedEvidence(state, attempt)
  if (neverLaunched.proven) {
    return {
      ...base,
      status: 'blocked-attention',
      label: 'blocked/attention',
      blocked: true,
      attention: true,
      observation,
      neverLaunchedProof: neverLaunched.proof,
      operatorAction: { method: 'agent.cancelUnlaunchedAttempt', args: { attemptId: attempt.attemptId } },
      nextAction: `blocked: proven never-launched scheduler claim (${neverLaunched.proof}); only an authorised operator may run agent.cancelUnlaunchedAttempt({ attemptId: "${attempt.attemptId}" }) to cancel it as terminal, after which normal scheduler policy may decide a fresh attempt; no Host launch exists and no duplicate is allowed`,
    }
  }
  return {
    ...base,
    status: 'blocked-attention',
    label: 'blocked/attention',
    blocked: true,
    attention: true,
    observation,
    nextAction: planAttemptHasBoundRosterIdentity(state, attempt) ? PLAN_RECOVERY_SCHEDULER_NEXT_ACTION : PLAN_RECOVERY_SCHEDULER_IDENTITY_LESS_NEXT_ACTION,
  }
}

/** @param {Record<string, any>} attempt @returns {Record<string, any>} */
function fencedRecoveryEntry(attempt) {
  const confirmed = isPlainObject(attempt.confirmedStop)
  const choice = confirmed ? ownershipChoiceOf(attempt) : null
  const base = {
    attemptId: attempt.attemptId,
    role: attempt.role,
    owner: attempt.owner,
    ownership: false,
    liveConfirmed: false,
    unknown: false,
    ownerPreserved: true,
    blocked: true,
    attention: true,
    autoRetry: false,
    confirmed,
    stopStatus: confirmed ? 'confirmed-stopped' : 'terminating-unconfirmed',
    condition: confirmed ? 'stopped' : 'terminating/draining',
    observation: confirmed ? { outcome: null, reason: 'confirmed-stop-evidence', observedAt: attempt.confirmedStop.observedAt } : { outcome: null, reason: 'awaiting-confirmed-stop' },
  }
  if (confirmed) {
    if (choice) {
      // #450 F370-2: a confirmed fenced manual attempt may carry one explicit
      // release choice. Mirror terminalRecoveryEntry and schedulerPlanAttemptGate:
      // return-for-retry makes only ordinary scheduler policy eligible (fresh
      // attempt id under existing gates); release choices stay barriered.
      const retry = choice.action === 'return-for-retry'
      return {
        ...base,
        status: 'fenced-confirmed',
        label: 'fenced/confirmed',
        blocked: !retry,
        attention: !retry,
        ownershipChoice: choice.action,
        schedulerEligible: retry,
        nextAction: retry
          ? 'normal scheduler policy decides a fresh attempt under existing gates; no bypass launch'
          : 'no retry: explicit release is final for this attempt; later planning/abandon only',
      }
    }
    return {
      ...base,
      status: 'fenced-confirmed',
      label: 'fenced/confirmed',
      nextAction: 'explicit fresh operator replacement only (agent.spawn/agent.takeover, new attempt id); fenced is never auto-retried, stop is not completion',
    }
  }
  return {
    ...base,
    status: 'fenced-terminating',
    label: 'fenced/terminating/draining',
    nextAction: `run agent.confirmStop({ attemptId: "${attempt.attemptId}" }) only after fresh authoritative bound catalog says inactive; no replacement/retry/wake until then`,
  }
}

/** @param {Record<string, any>} attempt @returns {Record<string, any>} */
function terminalRecoveryEntry(attempt) {
  const choice = ownershipChoiceOf(attempt)
  const unlaunched = choice ? null : unlaunchedCancelOf(attempt)
  const releasedWithoutRetry = Boolean(choice && choice.action !== 'return-for-retry')
  const receiptId = isPlainObject(attempt.terminalReceipt) && nonEmpty(attempt.terminalReceipt.receiptId)
    ? attempt.terminalReceipt.receiptId
    : null
  return {
    attemptId: attempt.attemptId,
    role: attempt.role,
    owner: attempt.owner,
    terminalOutcome: attempt.terminalOutcome,
    terminalReceiptId: receiptId,
    liveConfirmed: false,
    unknown: false,
    ownerPreserved: true,
    blocked: releasedWithoutRetry,
    attention: releasedWithoutRetry,
    autoRetry: false,
    ...(choice ? { ownershipChoice: choice.action, schedulerEligible: choice.action === 'return-for-retry' } : {}),
    ...(unlaunched ? { resolution: 'cancel-unlaunched', schedulerEligible: true } : {}),
    observation: { outcome: null, reason: choice ? `ownership-choice-${choice.action}` : unlaunched ? 'operator-cancel-unlaunched' : 'terminal-immutable' },
    status: 'terminal',
    label: 'terminal history',
    nextAction: choice
      ? (choice.action === 'return-for-retry'
        ? 'normal scheduler policy decides a fresh attempt under existing gates; no bypass launch'
        : 'no retry: explicit release is final for this attempt; later planning/abandon only')
      : unlaunched
        ? 'normal scheduler policy decides a fresh attempt under existing gates; operator-cancelled claim was proven never launched; no bypass launch'
        : 'none: terminal history/receipt immutable; later liveness or duplicate reports are ignored',
  }
}

/** @param {Record<string, any>} pending @returns {Record<string, any>} */
function pendingNoAttemptEntry(pending) {
  return {
    status: 'pending-no-attempt',
    label: 'pending no attempt',
    attemptId: null,
    role: pending.role ?? (pending.kind === 'spawn-reviewer' ? 'reviewer' : 'worker'),
    owner: null,
    ownership: false,
    liveConfirmed: false,
    unknown: true,
    autoRetry: false,
    pendingIntent: {
      actionId: pending.actionId,
      kind: pending.kind,
      ...(Number.isInteger(pending.planRevision) ? { planRevision: pending.planRevision } : {}),
      ...(pending.deferredAt !== undefined ? { deferredAt: pending.deferredAt } : {}),
      ...(pending.claimedAt !== undefined ? { claimedAt: pending.claimedAt } : {}),
    },
    observation: { outcome: null, reason: 'pending-intent-no-attempt' },
    nextAction: 'no ownership: scheduler revalidates/discards this pending intent and decides fresh; no fake attempt or death',
  }
}

/**
 * Wall-clock-independent public recovery derivation over durable state. No
 * Date.now, no Host call and no mutation: callers supply nothing but the
 * durable document plus optional role projection. Each entry states the
 * recovery status, durable owner/attempt identity, observation outcome/reason
 * and the legal next action. Active entries reflect the last recorded fresh
 * observation overlay (`live` -> live-confirmed; otherwise unknown -> blocked
 * for scheduler-owned or owner-preserved for manual-owned). An attempt with no
 * observation yet is unknown, never dead. A pending intent with no durable
 * attempt is `pending-no-attempt` and never ownership.
 * @param {Record<string, any>} state
 * @param {{ operator?: boolean, actor?: any }} [options]
 * @returns {Record<string, Record<string, any>>}
 */
export function derivePlanRecovery(state, options = {}) {
  /** @type {Record<string, Record<string, any>>} */
  const recovery = {}
  const plan = state?.plan
  if (!isPlainObject(plan)) return recovery
  const operator = options.operator !== false
  const actor = options.actor ?? null
  const log = Array.isArray(plan.attemptLog) ? plan.attemptLog : []
  const scheduler = isPlainObject(state?.scheduler) ? state.scheduler : {}
  const pending = Array.isArray(scheduler.pending) ? scheduler.pending : []
  const ids = new Set()
  for (const node of Array.isArray(plan.graph?.nodes) ? plan.graph.nodes : []) if (node && nonEmpty(node.id)) ids.add(node.id)
  for (const attempt of log) if (attempt && nonEmpty(attempt.missionId)) ids.add(attempt.missionId)
  for (const entry of pending) if (entry && nonEmpty(entry.missionId)) ids.add(entry.missionId)
  for (const missionId of ids) {
    let latest = null
    for (let index = log.length - 1; index >= 0; index -= 1) {
      const attempt = log[index]
      if (attempt && attempt.missionId === missionId) { latest = attempt; break }
    }
    const pendingSpawns = pending.filter((entry) => entry && entry.missionId === missionId && (entry.kind === 'spawn-worker' || entry.kind === 'spawn-reviewer'))
    const pendingWithoutAttempt = pendingSpawns.find((entry) => !log.some((attempt) => (
      attempt && attempt.actionId === entry.actionId && attempt.missionId === missionId && (entry.role === undefined || attempt.role === entry.role)
    ))) ?? null
    if (!operator) {
      if (!latest || !attemptVisibleToActor(latest, actor)) continue
    }
    /** @type {Record<string, any> | null} */
    let entry = null
    if (latest && latest.state === 'active') entry = activeRecoveryEntry(state, latest, pendingSpawns)
    else if (latest && latest.state === 'fenced') entry = fencedRecoveryEntry(latest)
    else if (latest && latest.state === 'terminal') entry = terminalRecoveryEntry(latest)
    else if (pendingWithoutAttempt) entry = pendingNoAttemptEntry(pendingWithoutAttempt)
    if (entry) recovery[missionId] = entry
  }
  return recovery
}
