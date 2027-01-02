// Roster observation and retirement use cases.
import { validateState } from '../domain/state.js'
import { isWorkerRole } from '../domain/roles.js'
import { isStalledReservation } from '../domain/collab/spawn.js'
import { removeReviewCheckout } from './reviewCheckout.js'
import {
  recordRosterObservations as recordObservations,
  reconcileObservedInactive as reconcileInactive,
  retireEntries,
  markMissingEntries,
  reviveSelfReportedEntry,
  sweepRosterState,
  sweepCandidate,
  residueRecord,
  countPorcelainPaths,
} from '../domain/collab/roster.js'
import { unreadMessages } from '../domain/collab/messages.js'
import { DEATH_CAUSE, ROSTER_ACTIVITY, ROSTER_INACTIVE_STATES, ROSTER_STATE, attemptEndingWording } from '../domain/vocabulary.js'
import { blocker } from '../domain/shapes/blockers.js'
import { markBlocked } from '../domain/missions/lifecycle.js'
import { endAttemptInState, reconcileMissionOnDeath, resolveObservedAttempts } from './attempts.js'
import { hydrateClosedPlanForRead, planCycleClosed, restoreClosedPlanAuthority, restoreClosedPlanAuthorityForNodes } from './plan-cycle.js'
import { observedIdleWakeCandidatesInState } from './plan-ownership.js'

/**
 * #211: stamp the roster rows a use case changed with the revision it just
 * wrote, so `tower_inspect status sinceRevision` can return only newer rows.
 * @param {any} state
 * @param {any[]} rows
 * @returns {void}
 */
function stampRevision(state, rows) {
  for (const row of rows) row.revision = state.revision
}

export async function recordRosterObservations(tower, { present = [], absent = [], confirmations = 2, windowMs = 0 }) {
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const { candidates, changed } = recordObservations(
        state.roster ?? [],
        { present, absent, confirmations, windowMs },
        now,
      )
      if (changed) {
        state.revision += 1
        const presentIds = new Set(present)
        const absentIds = new Set(absent)
        stampRevision(
          state,
          (state.roster ?? []).filter((row) => presentIds.has(row.agentId) || absentIds.has(row.agentId)),
        )
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
      }
      return { candidates }
    })
  }

  /**
   * Accept a stale row's own completion report (#F73).
   *
   * A worker that calls `tower_complete` is, by that act, alive: a stopped
   * child cannot call a tool. When the watchdog has mis-marked the row stale
   * (a transiently empty catalog, one missed observation), refusing the report
   * strands the mission and leaves a live child that can neither finish nor
   * re-register. Revive exactly that row — the caller must be the row's own
   * agent id and mission — and record why in the activity log. Any other
   * terminal state (failed/interrupted/missing/retired) still refuses in
   * `assertCompletionRequest`; this cannot resurrect a worker that never
   * called a tool.
   *
   * `tower_complete` does not call this separately any more: its completion
   * transaction applies the same transition together with the settle, under
   * one state lock (`app/checkCompletion.js`). This use case stays as the
   * revival-only path (recovery, tests) and shares the pure rule.
   * @param {any} tower
   * @param {{ missionId: string, agentId: string }} input
   * @returns {Promise<{ revived: boolean, name?: string, remark?: boolean }>}
   */
  export async function reviveStaleSelfReporter(tower, { missionId, agentId }) {
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const revived = reviveSelfReportedEntry(state.roster ?? [], { missionId, agentId, now })
      if (!revived.revived) return { revived: false }
      // #231 R198: the sweep may have copied this row's death onto the mission
      // before the child proved itself alive. The mission copy must go with the
      // row copy, or a later fix worker is told about a death that never happened.
      const mission = (state.missions ?? []).find((entry) => entry.id === missionId)
      if (mission?.predecessorResidue?.name === revived.name) delete mission.predecessorResidue
      state.revision += 1
      stampRevision(
        state,
        (state.roster ?? []).filter((row) => row.name === revived.name && row.missionId === missionId),
      )
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'roster',
        missionId,
        text: `revived ${revived.name} from stale: it called tower_complete itself, so the child is alive (F73)`,
      })
      return revived
    })
  }

  /** Release live roster slots whose catalog activity is explicitly inactive. */
  export async function reconcileObservedInactive(tower, activity = {}) {
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const { released } = reconcileInactive(state.roster ?? [], activity, now)
      if (released.length > 0) {
        state.revision += 1
        stampRevision(
          state,
          (state.roster ?? []).filter((row) => released.includes(row.name)),
        )
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({
          at: now,
          type: 'roster',
          text: `released inactive slots: ${released.join(', ')}`,
        })
      }
      return { released }
    })
  }

  /**
   * How long a reservation may stay `reserved` without an agent id before it is
   * treated as abandoned. `reserveRoster` -> `startActivation` -> `recordSpawn`
   * is a fast, serialized sequence, so a younger row may still belong to a
   * dispatch in flight; the grace window keeps the reap from racing it. Tests
   * backdate `reservedAt` by this constant instead of waiting.
   */
  export const STALLED_RESERVATION_GRACE_MS = 60_000

  /**
   * The age of a reservation in milliseconds. A row without a numeric
   * `reservedAt` (older releases wrote only `spawnedAt`) is treated as old.
   * @param {any} entry
   * @param {number} now
   * @returns {number}
   */
  function reservationAge(entry, now) {
    const at = Number(entry.reservedAt ?? entry.spawnedAt)
    return Number.isFinite(at) ? now - at : Number.POSITIVE_INFINITY
  }

  /** @param {any} entry @returns {string | null} */
  function checkoutPathOf(entry) {
    return typeof entry.reviewCheckout === 'string' && entry.reviewCheckout.length > 0
      ? entry.reviewCheckout
      : null
  }

  /**
   * True when `current` is still the same stalled reservation observed earlier:
   * same name, mission, reservedAt and reservation token, and still `reserved`
   * with no agent id.
   * @param {any} current
   * @param {any} candidate
   * @returns {boolean}
   */
  function sameReservation(current, candidate) {
    return (
      current !== undefined &&
      isStalledReservation(current) &&
      (current.missionId ?? null) === (candidate.missionId ?? null) &&
      current.reservedAt === candidate.reservedAt &&
      current.reservationId === candidate.reservationId
    )
  }

  /** Reap roster reservations that never received an agent id.
   *
   * A reservation is only a name claim bridging `reserveRoster` and
   * `recordSpawn`: `recordSpawn` binds the child id and flips the row to
   * `active`. A row still `reserved` with no agent id therefore records a spawn
   * that never got activation back (dispatch failed, process died); there is no
   * child to interrupt, adopt or observe, so the row can never converge on its
   * own and would wedge every later spawn for the mission. Delete it instead of
   * retiring it: no agent session ever existed, the activity log keeps the name,
   * and deleting leaves the name free so a spawn racing the reap can still
   * record. Any disposable review checkout is removed before the row is deleted
   * (see below); rows whose checkout cannot be removed are kept and reported. A
   * reserved row that already carries an agent id is past activation and is
   * never touched.
   *
   * A review spawn provisions a disposable detached checkout whose path is
   * recorded only on the roster row, so deleting the row without removing the
   * checkout leaks a live worktree registration. Removing a checkout shells out
   * to git and takes no state lock, so the reap is two-phase: scan and clean
   * checkouts outside the lock, then re-read under the lock and delete only the
   * reservations that are still the observed ones. A row whose checkout cannot
   * be removed is kept, with the path still on it, and reported in `unreaped`
   * so the caller can surface an actionable error instead of leaking silently.
   *
   * @param {any} tower
   * @param {{ graceMs?: number, now?: number }} [options]
   * @returns {Promise<{ reaped: any[], unreaped: any[], preservedCheckouts: string[] }>}
   */
  export async function reapStalledReservations(tower, options = {}) {
    const graceMs =
      Number.isFinite(options.graceMs) && /** @type {number} */ (options.graceMs) >= 0
        ? /** @type {number} */ (options.graceMs)
        : STALLED_RESERVATION_GRACE_MS
    const now = Number.isFinite(options.now) ? /** @type {number} */ (options.now) : Date.now()
    // Phase 1, outside the state lock: find reservations old enough to be
    // abandoned and remove their disposable checkouts.
    const observed = await tower.load()
    const candidates = (observed.roster ?? []).filter(
      (entry) => isStalledReservation(entry) && reservationAge(entry, now) >= graceMs,
    )
    if (candidates.length === 0) return { reaped: [], unreaped: [], preservedCheckouts: [] }
    /** @type {Map<string, { checkout: string, error: string, attempts: number }>} */
    const failures = new Map()
    /** @type {Map<string, string>} */
    const keptCheckouts = new Map()
    for (const candidate of candidates) {
      const checkout = checkoutPathOf(candidate)
      if (!checkout) continue
      // Re-read just before touching a checkout: another process may have
      // recorded the child (the reservation is then live) or reaped and
      // re-reserved the name in the meantime.
      const fresh = await tower.load()
      const current = fresh.roster ?? []
      if (!sameReservation(current.find((entry) => entry.name === candidate.name), candidate)) continue
      // #451 F370-9 R495: the reservation may already have requested Host
      // activation. A child can then be running in this checkout, so do not
      // remove its working directory; phase 2 preserves the marked attempt.
      const possiblyLive = (fresh.attempts ?? []).some(
        (attempt) =>
          attempt?.state === 'started' &&
          attempt.activationRequestedAt !== undefined &&
          attempt.activationRequestedAt !== null &&
          (attempt.missionId ?? '') === (candidate.missionId ?? '') &&
          attempt.rosterName === candidate.name,
      )
      if (possiblyLive) {
        keptCheckouts.set(candidate.name, checkout)
        continue
      }
      const removal = await removeReviewCheckout(tower, checkout)
      if (!removal.ok) {
        failures.set(candidate.name, {
          checkout,
          error: removal.error ?? 'unknown removal error',
          attempts: removal.attempts ?? 0,
        })
      }
    }
    // Phase 2, under the lock: re-read and delete only the reservations that are
    // still exactly what phase 1 observed. The lock serializes the write, not
    // the scan, so a row that changed meanwhile must be left alone.
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const roster = state.roster ?? []
      const reaped = []
      const unreaped = []
      const removedCheckouts = []
      const preservedCheckouts = []
      /** @type {Set<any>} */
      const doomed = new Set()
      for (const candidate of candidates) {
        const current = roster.find((entry) => entry.name === candidate.name)
        if (!sameReservation(current, candidate)) continue
        const failure = failures.get(candidate.name)
        if (failure) {
          unreaped.push({
            name: current.name,
            missionId: current.missionId ?? null,
            role: current.role ?? null,
            checkout: failure.checkout,
            error: failure.error,
            attempts: failure.attempts,
          })
          continue
        }
        const checkout = checkoutPathOf(current)
        const keptCheckout = keptCheckouts.get(current.name) ?? null
        const checkoutKept = checkout && keptCheckout === checkout
        if (checkoutKept) preservedCheckouts.push(checkout)
        else if (checkout) removedCheckouts.push(checkout)
        doomed.add(current)
        reaped.push({
          name: current.name,
          missionId: current.missionId ?? null,
          role: current.role ?? null,
          ...(checkout && !checkoutKept ? { checkout } : {}),
          ...(checkoutKept ? { checkoutKept: checkout } : {}),
        })
      }
      if (reaped.length > 0) {
        const at = Date.now()
        const doomedNames = new Set(reaped.map((entry) => `${entry.missionId ?? ''}\u0000${entry.name}`))
        state.roster = roster.filter((entry) => !doomed.has(entry))
        // #265 R267: a reaped reservation is a pre-flight timeout that left a
        // `started` attempt behind. It gets the same classified ending and one
        // tower message as every other death; the row itself is gone by design
        // (the reap frees the name for a retry). The mission movement is part of
        // the same write, exactly as in recordAttemptDeath: timeout is an
        // unexpected cause, so an active mission must not survive it silently.
        const endedAttempts = []
        const preservedAttempts = []
        const reconciled = []
        for (const attempt of Array.isArray(state.attempts) ? state.attempts : []) {
          if (attempt.state !== 'started') continue
          if (!doomedNames.has(`${attempt.missionId ?? ''}\u0000${attempt.rosterName}`)) continue
          // #451 F370-7 R494: after the durable Host activation-request intent,
          // releasing a stale reservation proves nothing about the child. Keep
          // the possibly-live attempt and its plan ownership open; record only
          // that the outcome is unknown, never a fabricated timeout death.
          if (attempt.activationRequestedAt !== undefined && attempt.activationRequestedAt !== null) {
            attempt.lastEvent = 'activation request outcome unknown'
            attempt.message = 'the reservation expired after Host activation was requested; the child may exist and the attempt remains open'
            preservedAttempts.push(attempt.attemptId)
            continue
          }
          // #453: ending a stale reservation may settle its linked durable plan
          // attempt; reload/reopen a closed cycle's archived authority first, but
          // only for a retained plan node or a real durable planAttemptId (R499:
          // a generic operational requestId is not a plan link).
          await restoreClosedPlanAuthorityForNodes(tower, state, { now: at }, attempt.missionId)
          if (state.plan?.cycle?.status === 'closed' && typeof attempt.planAttemptId === 'string' && attempt.planAttemptId.length > 0) {
            await restoreClosedPlanAuthority(tower, state, { now: at })
          }
          endAttemptInState(
            state,
            attempt,
            {
              cause: DEATH_CAUSE.timeout,
              message: 'reservation expired before activation was recorded',
              detail: `reaped the stalled reservation for ${attempt.rosterName}`,
              lastEvent: 'reservation reaped',
              resume: true,
            },
            at,
          )
          endedAttempts.push(attempt.attemptId)
          const note = reconcileMissionOnDeath(state, attempt, at)
          if (note) reconciled.push(note)
        }
        state.revision += 1
        state.updatedAt = at
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({
          at,
          type: 'roster',
          text: `reaped stalled reservations: ${reaped
            .map((entry) => `${entry.name} (${entry.missionId ?? '-'})`)
            .join(', ')}${removedCheckouts.length > 0 ? `; removed review checkouts: ${removedCheckouts.join(', ')}` : ''}${
            preservedCheckouts.length > 0 ? `; review checkouts kept (activation request outcome unknown): ${preservedCheckouts.join(', ')}` : ''
          }${
            endedAttempts.length > 0 ? `; attempts ended: ${endedAttempts.join(', ')}` : ''
          }${
            preservedAttempts.length > 0 ? `; attempts preserved open (activation request outcome unknown): ${preservedAttempts.join(', ')}` : ''
          }`,
        })
        for (const note of reconciled) {
          await tower.appendActivity({ at, type: 'roster', missionId: note.mission.id, text: note.text })
        }
        return { reaped, unreaped, attempts: endedAttempts, preservedAttempts, preservedCheckouts }
      }
      return { reaped, unreaped, attempts: [], preservedAttempts: [], preservedCheckouts: [] }
    })
  }

  export async function markRetired(tower, agentIds) {
    if (!Array.isArray(agentIds) || agentIds.length === 0) return { retired: [] }
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const { retired } = retireEntries(state.roster ?? [], agentIds, now)
      if (retired.length > 0) {
        state.revision += 1
        stampRevision(
          state,
          (state.roster ?? []).filter((row) => retired.includes(row.agentId)),
        )
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({
          at: now,
          type: 'adopt',
          text: `retired ${retired.join(', ')}`,
        })
      }
      return { retired }
    })
  }

  export async function markMissing(tower, agentIds) {
    if (!Array.isArray(agentIds) || agentIds.length === 0) return { missing: [] }
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      const { missing } = markMissingEntries(state.roster ?? [], agentIds, now)
      if (missing.length > 0) {
        state.revision += 1
        stampRevision(
          state,
          (state.roster ?? []).filter((row) => missing.includes(row.agentId)),
        )
        state.updatedAt = now
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({ at: now, type: 'adopt', text: `missing ${missing.join(', ')}` })
      }
      return { missing }
    })
  }

  /**
   * Probe the worktree of one dying row for the residue it leaves behind (#231).
   *
   * Runs outside the state lock: it shells out to git, and the lock must never
   * be held across a subprocess. Every probe tolerates failure — a worktree that
   * was torn down (or a git that refused) degrades to a zero-file record instead
   * of aborting the sweep, because recording the death matters more than the
   * counts.
   * @param {any} tower
   * @param {any} row
   * @param {any} mission
   * @param {number} now
   * @returns {Promise<any>}
   */
  async function probeResidue(tower, row, mission, now) {
    const worktree = mission?.worktree ?? null
    const cwd = row.cwd ?? worktree?.path ?? null
    const branch = row.branch ?? worktree?.branch ?? null
    if (!cwd) return residueRecord({ at: now, branch, cause: row.failureReason ?? row.outcome ?? null })
    const status = await tower.tryGit(cwd, ['status', '--porcelain'])
    const tip = await tower.tryGit(cwd, ['rev-parse', 'HEAD'])
    return residueRecord({
      at: now,
      status,
      filesChanged: status === null ? 0 : countPorcelainPaths(status),
      branch,
      tip: typeof tip === 'string' ? tip.trim() : null,
      cause: row.failureReason ?? row.outcome ?? null,
    })
  }

  /** Mark live roster entries whose catalog activity disappeared after staleMs.
   * `authoritative` must be true only when the parent catalog was readable;
   * unknown state is never treated as stopped.
   *
   * #231: a row the sweep marks stale also records the residue it leaves behind
   * — the git facts are probed here (outside the commit-critical section, before
   * the shared lock) and carried in as plain values, and a worker's death is
   * copied onto the mission as `predecessorResidue` so a successor's briefing
   * can name the count without reading git itself. The mission record follows
   * the most recent worker death: a dirty death replaces it and a clean one
   * erases it, so the briefing never describes a death the immediate
   * predecessor did not leave behind (R198). */
  export async function sweepRoster(tower, input = {}) {
    const staleMs = Number(input.staleMs) || 0
    if (staleMs <= 0 || input.authoritative !== true) return { marked: [], idled: [], resolved: [] }
    const activity = input.activity ?? {}
    // Phase 1, outside the lock: find the rows this sweep would mark and probe
    // each one's worktree. The predicate is the shared one (sweepCandidate), so
    // the pre-scan and the sweep can never disagree about the rule.
    const observed = await tower.load()
    const now = Date.now()
    const candidates = (observed.roster ?? []).filter((row) => sweepCandidate(row, { activity, staleMs, now }))
    /** @type {Record<string, any>} */
    const residue = {}
    for (const row of candidates) {
      const mission = (observed.missions ?? []).find((entry) => entry.id === row.missionId)
      residue[row.name] = await probeResidue(tower, row, mission, now)
    }
    return tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const sweptAt = Date.now()
      const { marked, idled } = sweepRosterState(
        state.roster ?? [],
        { activity, staleMs, authoritative: input.authoritative, residue },
        sweptAt,
      )
      // #453: resolving an open operational attempt may settle its linked
      // durable plan attempt. If a closed cycle has an open plan-bound row,
      // reload/reopen its complete archived authority before reconciliation.
      // R499: only a real planAttemptId or retained plan-node membership links;
      // a generic operational requestId on a non-plan row stays compact.
      const openBound = (Array.isArray(state.attempts) ? state.attempts : []).some((row) => row && row.state === 'started' && (
        (typeof row.planAttemptId === 'string' && row.planAttemptId.length > 0) ||
        (Array.isArray(state.plan?.graph?.nodes) && state.plan.graph.nodes.some((node) => node && node.id === row.missionId))
      ))
      if (openBound) await restoreClosedPlanAuthority(tower, state, { now: sweptAt })
      // #423 R518 F383-2: a manual wake creates no operational state.attempts
      // row, so an archived closed cycle has no openBound operational attempt
      // to trigger the restore above. A manually woken reviewer whose accepted
      // verdict left its wake turn open is resolved by the idle-wake helper
      // from the archived authority.
      // #423 R519 F383-3: restoring/reopening is limited to a sweep that
      // actually has a resolvable manual-wake candidate. An idle plan-bound
      // roster row is the normal terminal state of every plan row and an open
      // linked wake turn can belong to a still-running worker: neither alone
      // may reopen or persist archived authority, or an unrelated sweep write
      // would recreate the R499/F372 compactness regression and the next tick
      // would emit a duplicate plan-cycle-<N+1>. Classify against the verified
      // archived authority read-only, using the same authoritative observation
      // the resolver receives. Only an active manual attempt that must be
      // settled is a real authority mutation and reloads/reopens the cycle;
      // a frozen terminal attempt whose only work is closing its linked wake
      // turn keeps the compact closed pointer exactly as committed.
      let wakePlanAuthority = null
      if (planCycleClosed(state)) {
        const hydrated = await hydrateClosedPlanForRead(tower, state)
        const candidates = observedIdleWakeCandidatesInState(
          { ...state, plan: hydrated.plan },
          { activity, authoritative: input.authoritative },
          sweptAt,
        )
        if (candidates.length > 0) {
          if (candidates.some((candidate) => candidate.kind === 'active')) {
            await restoreClosedPlanAuthority(tower, state, { now: sweptAt })
          } else {
            wakePlanAuthority = hydrated.plan
          }
        }
      }
      // #265: an open attempt is resolved only after the roster states above are
      // settled, so the cause comes from what the authoritative observation
      // proved (inactive/terminal/stale), never from a bare catalog miss.
      const resolved = resolveObservedAttempts(state, {
        activity,
        authoritative: input.authoritative,
        now: sweptAt,
        ...(wakePlanAuthority ? { wakePlanAuthority } : {}),
      })
      // #287: an active mission whose last worker died must move in the same
      // write that records the death. A mission with another live worker is
      // untouched (it is not blocked); a terminal mission keeps whatever status
      // it already had.
      /** @type {Array<{ missionId: string, text: string }>} */
      const reconciled = []
      for (const item of resolved) {
        const mission = (state.missions ?? []).find((entry) => entry.id === item.attempt.missionId)
        if (!mission || mission.status !== 'active') continue
        // #287/#244: `report` is the ordinary ending (the child's turn went idle
        // after reporting back), not a death. The worker may still call
        // tower_complete on that same mission, so blocking it here would refuse
        // the report that the ending describes. Only a terminal death with no
        // replacement moves the mission.
        if (item.attempt.cause === DEATH_CAUSE.report) continue
        const replacementLive = (state.roster ?? []).some(
          (row) =>
            row.missionId === mission.id &&
            row.name !== item.attempt.rosterName &&
            !ROSTER_INACTIVE_STATES.includes(row.state) &&
            row.state !== ROSTER_STATE.reserved &&
            activity[String(row.agentId)] === ROSTER_ACTIVITY.running,
        )
        if (replacementLive) continue
        // #287/R248: the advertised remedy must be executable. A recorded
        // replacement clears this blocker in the same state write (app/spawn.js
        // recordSpawn); the manual route stays explicit.
        const detail = `attempt ${item.attempt.attemptId} for ${item.attempt.rosterName} on ${mission.id} ended: ${item.attempt.cause}; spawn a replacement with tower_spawn (the replacement clears this blocker), or clear it with tower_mission({id:"${mission.id}",clear_blockers:true})`
        // The registry entry carries the code; the mission field stays a string
        // like every other persisted blocker row.
        const record = blocker('worker-died', detail)
        markBlocked(mission, `${record.code}: ${record.detail}`, sweptAt)
        reconciled.push({ missionId: mission.id, text: `${mission.id} blocked: ${record.code} — ${detail}` })
      }
      if (marked.length > 0 || idled.length > 0 || resolved.length > 0) {
        state.revision += 1
        const names = new Set([...marked, ...idled, ...resolved.map((item) => item.attempt.rosterName)])
        stampRevision(
          state,
          (state.roster ?? []).filter((row) => names.has(row.name)),
        )
        // #231: the death of a mission's worker is mission-scoped news: a
        // successor spawned later must see the residue in its briefing without
        // running git. Only a worker qualifies — a dead reviewer keeps its own
        // per-row record but must never be described as "a previous worker" in
        // a successor's briefing. The most recent worker death wins: a dirty
        // death replaces the record and a clean death erases it, because a
        // successor that left nothing behind has resolved what the previous
        // sentence warned about (R198).
        for (const row of state.roster ?? []) {
          if (!marked.includes(row.name) || !isWorkerRole(row.role)) continue
          const mission = (state.missions ?? []).find((entry) => entry.id === row.missionId)
          if (!mission) continue
          if (row.residue && row.residue.filesChanged > 0) {
            mission.predecessorResidue = { name: row.name, ...row.residue }
          } else {
            delete mission.predecessorResidue
          }
        }
        state.updatedAt = sweptAt
        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({
          at: sweptAt,
          type: 'watchdog',
          text: `stale ${marked.join(', ') || '-'}; idle ${idled.join(', ') || '-'}`,
        })
        for (const row of state.roster ?? []) {
          if (!marked.includes(row.name) || !row.residue) continue
          await tower.appendActivity({
            at: sweptAt,
            type: 'watchdog',
            missionId: row.missionId ?? undefined,
            text: `residue ${row.name}: ${row.residue.filesChanged} file(s) changed on ${row.residue.branch ?? '-'} at ${String(row.residue.tip ?? '-').slice(0, 12)}`,
          })
        }
        for (const item of resolved) {
          await tower.appendActivity({
            at: sweptAt,
            type: 'watchdog',
            missionId: item.attempt.missionId,
            text: `${item.attempt.rosterName} ${attemptEndingWording(item.attempt.cause)} (attempt ${item.attempt.attemptId})`,
          })
        }
        for (const note of reconciled) {
          await tower.appendActivity({
            at: sweptAt,
            type: 'watchdog',
            missionId: note.missionId,
            text: note.text,
          })
        }
      }
      return { marked, idled, resolved: resolved.map((item) => item.attempt.attemptId) }
    })
  }

  export function unreadFor(tower, state, name) {
    return /** @type {any} */ (unreadMessages(state, name))
  }
