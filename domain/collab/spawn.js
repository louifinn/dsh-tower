// Pure spawn reservation/outcome policy: roster entry projections, role and
// live-worker limit decisions.
//
// app/spawn.js owns the state lock, load, Git spawn-tip capture, persistence,
// and activity log. Preset/provider selection happens in tools/spawn.js and is
// intentionally not duplicated here.
// @ts-check
import { TowerToolError } from '../errors.js'
import { ROSTER_INACTIVE, countLiveWorkers, workerEntries } from '../roster.js'
import { isReviewerRole, isWorkerRole } from '../roles.js'
import { shapeFor } from '../shapes/index.js'
import { ROSTER_STATE } from '../vocabulary.js'
import { clearStale, setRosterState } from './roster.js'

/** @typedef {import('../../types/index.js').Mission} Mission */
/** @typedef {import('../../types/index.js').RosterEntry} RosterEntry */

/**
 * @param {string} message
 * @param {string} [code]
 * @returns {never}
 */
function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

export { isWorkerRole } from '../roles.js'

/**
 * The configured live-worker ceiling, defaulting to four.
 * @param {unknown} maxLiveWorkers
 * @returns {number}
 */
export function liveWorkerLimit(maxLiveWorkers) {
  return Number(maxLiveWorkers) || 4
}

/**
 * True when the row records no child id at all.
 *
 * Explicit null/undefined only: `!entry.agentId` would also treat `''` and `0`
 * as absent, and those are corrupt values, not a missing child. A reservation
 * with no agent id is the shell of a dispatch that never got activation back.
 * @param {{ agentId?: unknown } | null | undefined} entry
 * @returns {boolean}
 */
export function hasNoAgentId(entry) {
  return entry?.agentId === null || entry?.agentId === undefined
}

/**
 * A reservation that never received an agent id: nothing exists behind it yet,
 * so it can be reaped, and it must never count as a live worker.
 * @param {{ state?: unknown, agentId?: unknown } | null | undefined} entry
 * @returns {boolean}
 */
export function isStalledReservation(entry) {
  return entry?.state === 'reserved' && hasNoAgentId(entry)
}

/**
 * Record that a spawned agent failed or went idle.
 * @param {RosterEntry} entry
 * @param {{ state?: string, detail?: unknown }} input
 * @param {number} now
 * @returns {RosterEntry}
 */
export function applySpawnOutcome(entry, input, now) {
  const outcome = input.detail ? String(input.detail).slice(0, 1000) : null
  // Validate before mutating: an out-of-vocabulary outcome leaves the row as it
  // was instead of storing a state no reader understands (#241).
  setRosterState(entry, input.state ?? ROSTER_STATE.failed, 'applySpawnOutcome')
  entry.outcome = outcome
  entry.outcomeAt = now
  // #210: a dead subagent must leave a diagnostic behind even when a later
  // replacement overwrites `outcome` with "replaced by ...". A non-failed
  // outcome clears the field so a reused row never reports a stale failure.
  if (entry.state === ROSTER_STATE.failed) entry.failureReason = outcome ?? entry.failureReason ?? null
  else delete entry.failureReason
  clearStale(entry)
  return entry
}

/**
 * Record that a live agent was interrupted by the tower.
 * @param {RosterEntry} entry
 * @param {{ reason?: unknown }} input
 * @param {number} now
 * @returns {RosterEntry}
 */
export function applyInterrupt(entry, input, now) {
  setRosterState(entry, ROSTER_STATE.interrupted, 'applyInterrupt')
  entry.outcome = String(input.reason ?? 'interrupted by tower').slice(0, 1000)
  entry.outcomeAt = now
  clearStale(entry)
  return entry
}

/**
 * A reviewer's evidence is the commit recorded here, never a live branch tip
 * read later (#149 W3). The checkout is the disposable detached worktree the
 * reviewer reads in; it is cleared when the verdict is recorded.
 * @param {any} input
 * @param {{ requireReviewCommit?: boolean }} [options]
 * @returns {{ reviewCommit: string | null, reviewCheckout: string | null }}
 */
function reviewEvidence(input, options = {}) {
  const reviewCommit = typeof input.reviewCommit === 'string' && input.reviewCommit.length > 0 ? input.reviewCommit : null
  const reviewCheckout = typeof input.reviewCheckout === 'string' && input.reviewCheckout.length > 0 ? input.reviewCheckout : null
  if (options.requireReviewCommit && isReviewerRole(input.role) && !reviewCommit) {
    throw new TowerToolError(
      'invalid-argument',
      `reviewer ${input.name} has no recorded review commit; spawn reviewers through tower_spawn (a review verdict is stamped with a commit, not a live branch tip)`,
    )
  }
  return { reviewCommit, reviewCheckout }
}

/**
 * A reserved roster row: the name is claimed before activation so a failed
 * spawn remains recoverable.
 * @param {any} input
 * @param {number} now
 * @returns {RosterEntry}
 */
export function reservedRosterEntry(input, now) {
  const evidence = reviewEvidence(input, { requireReviewCommit: true })
  const entry = {
    name: input.name,
    role: input.role,
    agentId: null,
    sessionId: null,
    parentSessionId: input.parentSessionId,
    missionId: input.missionId,
    cwd: input.cwd ?? null,
    branch: input.branch ?? null,
    ...(typeof input.expectedCommonDir === 'string' && input.expectedCommonDir.length > 0
      ? { expectedCommonDir: input.expectedCommonDir }
      : {}),
    ...(evidence.reviewCommit ? { reviewCommit: evidence.reviewCommit } : {}),
    ...(evidence.reviewCheckout ? { reviewCheckout: evidence.reviewCheckout } : {}),
    // Opaque per-dispatch identity: `recordSpawnOutcome` uses it to verify that
    // the row it would write is still the reservation it was dispatched for,
    // never a same-named row that a newer dispatch created after the reap (F64).
    ...reservationToken(input),
    spawnTip: null,
    state: ROSTER_STATE.reserved,
    reservedAt: now,
    spawnedAt: now,
  }
  return setRosterState(entry, ROSTER_STATE.reserved, 'reservedRosterEntry')
}

/**
 * The optional reservation token carried from `reserveRoster` to
 * `recordSpawn`/`recordSpawnOutcome` through the roster row.
 * @param {any} input
 * @returns {{ reservationId?: string }}
 */
function reservationToken(input) {
  return typeof input.reservationId === 'string' && input.reservationId.length > 0
    ? { reservationId: input.reservationId }
    : {}
}

/**
 * Validate a reservation request and project its row.
 * @param {{ roster: RosterEntry[], input: any, now: number }} params
 * @returns {RosterEntry}
 */
export function reserveRosterEntry({ roster, input, now }) {
  if (roster.some((entry) => entry.name === input.name)) fail(`roster name already used: ${input.name}`)
  return reservedRosterEntry(input, now)
}

/**
 * Validate and apply a spawn record. Mutates the roster (retiring prior worker
 * rows and inserting/reusing the entry) and the mission owner/status/gen.
 *
 * `missions` is the state's mission list, not just the spawned mission: the live
 * worker count resolves every roster row's kind through the shape registry, so a
 * survey row must not be counted as a build worker (#148). Callers that omit it
 * (direct domain tests) keep the historical roster-only treatment.
 * @param {{ roster: RosterEntry[], missions?: Mission[], mission: Mission, input: any, spawnTip: string | null, maxLiveWorkers: unknown, now: number }} params
 * @returns {RosterEntry}
 */
export function recordSpawnEntry({ roster, missions = [], mission, input, spawnTip, maxLiveWorkers, now }) {
  const reserved = roster.find((entry) => entry.name === input.name && isStalledReservation(entry))
  if (!reserved && roster.some((entry) => entry.name === input.name)) {
    fail(`roster name already used: ${input.name}`)
  }
  if (roster.some((entry) => entry.agentId && entry.agentId === input.agentId)) {
    fail(`agent ${input.agentId} is already in the roster`)
  }
  /** @type {{ reviewCommit?: string | null, reviewCheckout?: string | null }} */
  const evidence = reviewEvidence(input, { requireReviewCommit: true })
  /** @type {RosterEntry & { generation?: number }} */
  const entry = {
    name: input.name,
    role: input.role,
    agentId: input.agentId,
    sessionId: input.sessionId ?? input.agentId,
    parentSessionId: input.parentSessionId,
    missionId: input.missionId,
    cwd: input.cwd ?? null,
    branch: input.branch ?? null,
    ...(typeof input.expectedCommonDir === 'string' && input.expectedCommonDir.length > 0
      ? { expectedCommonDir: input.expectedCommonDir }
      : {}),
    ...(evidence.reviewCommit ? { reviewCommit: evidence.reviewCommit } : {}),
    ...(evidence.reviewCheckout ? { reviewCheckout: evidence.reviewCheckout } : {}),
    ...reservationToken(input),
    // #264 Phase 1 provenance: additive optional fields, present only when the
    // caller recorded the branch taken (fresh/reused/recreated) and its source.
    ...(typeof input.environment === 'string' && input.environment.length > 0 ? { environment: input.environment } : {}),
    ...(typeof input.context === 'string' && input.context.length > 0 ? { context: input.context } : {}),
    // #264 Phase 2: bounded Tower-authored summary provenance (source and
    // character length only; the summary text itself is never stored here).
    ...(typeof input.summarySource === 'string' && input.summarySource.length > 0 ? { summarySource: input.summarySource } : {}),
    ...(Number.isInteger(input.summaryChars) ? { summaryChars: input.summaryChars } : {}),
    ...(typeof input.checkpointId === 'string' && input.checkpointId.length > 0 ? { checkpointId: input.checkpointId } : {}),
    ...(typeof input.resumeOf === 'string' && input.resumeOf.length > 0 ? { resumeOf: input.resumeOf } : {}),
    ...(typeof input.attemptId === 'string' && input.attemptId.length > 0 ? { lastAttemptId: input.attemptId } : {}),
    // ADR 0027 (#359): additive optional actual-model provenance; old rows
    // without this field remain valid and read as unknown. Validated at the
    // state boundary by domain/state/schema.js.
    ...(input.modelAssignment && typeof input.modelAssignment === 'object' ? { modelAssignment: input.modelAssignment } : {}),
    spawnTip,
    state: ROSTER_STATE.active,
    spawnedAt: now,
  }
  setRosterState(entry, ROSTER_STATE.active, 'recordSpawnEntry')
  if (isWorkerRole(input.role)) {
    const snapshot = /** @type {any} */ ({ roster, missions })
    const previous = workerEntries(snapshot, mission.id)
    const live = previous.find((row) => !ROSTER_INACTIVE.has(row.state) && row.state !== 'reserved')
    if (live && !input.takeover) {
      fail(
        `mission ${mission.id} already has a live worker "${live.name}"; stop it with tower_interrupt, or pass op:"takeover" after it is no longer running`,
      )
    }
    // A new owner always retires the mission's older worker entries, including
    // idle `inactive` ones; otherwise the next spawn would see several entries
    // for the same mission and the old idle worker would block forever.
    for (const old of previous) {
      if (old.state === 'retired' || old.state === 'reserved') continue
      // #210: the overwritten outcome is the only record of why the dead agent
      // stopped, so preserve it (and keep failureReason untouched) before the
      // replacement stamps "replaced by ...".
      old.previousOutcome =
        typeof old.outcome === 'string' ? old.outcome : typeof old.failureReason === 'string' ? old.failureReason : null
      setRosterState(old, ROSTER_STATE.retired, 'recordSpawnEntry (retire previous worker)')
      old.outcome = `replaced by ${input.name}${input.takeover ? ' (takeover)' : ''}`
      old.outcomeAt = now
      clearStale(old)
    }
    // A shape that does not count toward the live-worker budget (the read-only
    // survey) must pass even when every build slot is busy; otherwise the
    // precheck and the record-level check disagree (#148).
    if (shapeFor(mission.kind).spawn.countsTowardWorkerBudget !== false) {
      const max = liveWorkerLimit(maxLiveWorkers)
      if (countLiveWorkers(snapshot) >= max) {
        fail(
          `live worker limit reached (${max}); stop a worker or raise spawn.maxLiveWorkers`,
          'worker-limit',
        )
      }
    }
    const generation = (mission.ownerGeneration ?? 0) + 1
    entry.generation = generation
    mission.ownerGeneration = generation
    mission.owner = input.name
    if (mission.status === 'planned') mission.status = 'active'
  }
  if (reserved) Object.assign(reserved, entry)
  else roster.push(entry)
  return reserved ?? entry
}

/**
 * Pure read projection for `tower_roster`.
 * @param {import('../../types/index.js').TowerState} state
 * @returns {any}
 */
export function rosterProjection(state) {
  return {
    revision: state.revision,
    roster: (state.roster ?? []).map((entry) => ({ ...entry })),
    missions: state.missions.map((mission) => ({
      id: mission.id,
      status: mission.status,
      owner: mission.owner ?? null,
      worktree: mission.worktree
        ? {
            path: mission.worktree.path,
            branch: mission.worktree.branch,
            baseCommit: mission.worktree.baseCommit,
          }
        : null,
    })),
  }
}
