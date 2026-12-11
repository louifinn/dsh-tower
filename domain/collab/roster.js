// Pure roster observation and stale/inactive policy.
//
// app/roster.js owns the state lock, load, persistence, and activity log; the
// transitions below mutate only the in-memory roster rows they are given.
// @ts-check
import { TowerToolError } from '../errors.js'
import { ROSTER_INACTIVE } from '../roster.js'
import { ROSTER_GONE_STATES, ROSTER_STATE, ROSTER_STATES, isRosterState } from '../vocabulary.js'

/** @typedef {import('../../types/index.js').RosterEntry} RosterEntry */

/**
 * The one place a roster row's `state` is written.
 *
 * #244/#241/#243 all stored states outside the vocabulary (`unknown` from a
 * spawn wait timeout, and terminal rows rewritten without repairing them).
 * Every transition in `domain/collab/*` now goes through this guard, so a state
 * that is not a `ROSTER_STATES` member is refused with an actionable
 * `invalid-argument` before it can reach the row or `state.json`.
 * @template {{ name?: string, state?: string }} T
 * @param {T} entry
 * @param {unknown} state
 * @param {string} [context]
 * @returns {T}
 */
export function setRosterState(entry, state, context = 'roster') {
  if (!isRosterState(state)) {
    throw new TowerToolError(
      'invalid-argument',
      `refusing to write roster state "${String(state)}" for ${entry?.name ?? 'a roster row'} (${context}); legal states are ${ROSTER_STATES.join(', ')}`,
      {
        nextAction:
          'use a ROSTER_STATES value from domain/vocabulary.js; the write was refused so the previous state is unchanged',
      },
    )
  }
  entry.state = state
  // #309 R272 N272.2: a row that is no longer live cannot still be stalled. The
  // verdict is derived at read time, so a persisted flag would be a claim no
  // reader can justify; every transition goes through this guard.
  const row = /** @type {any} */ (entry)
  if (ROSTER_INACTIVE.has(row.state) || row.state === ROSTER_STATE.reserved) {
    delete row.stalled
    delete row.stalledAt
  }
  return entry
}

/**
 * The one spawn.staleMs staleness rule (#160): a roster row is stale when the
 * window is enabled, the authoritative catalog does not know the agent, the
 * parent session was reachable, the row is not already terminal, and it was
 * spawned longer than the window ago. The `tower_inspect` `roster` view, the
 * watchdog sweep and the /tasks panel all ask this function instead of
 * restating the arithmetic.
 * @param {RosterEntry} entry
 * @param {{ observed?: string, parentKnown?: boolean, staleMs?: unknown, now?: number }} input
 * @returns {boolean}
 */
export function rosterEntryStale(entry, input = {}) {
  const staleMs = Number(input.staleMs) || 0
  if (staleMs <= 0) return false
  if (input.observed !== undefined) return false
  if (input.parentKnown !== true) return false
  if (ROSTER_GONE_STATES.some((state) => state === entry.state)) return false
  return Number(input.now ?? 0) - Number(entry.spawnedAt ?? 0) > staleMs
}

/**
 * @param {RosterEntry} entry
 * @returns {void}
 */
export function clearStale(entry) {
  delete entry.stale
  delete entry.staleAt
}

/**
 * #309: a row that can still be working. A reservation has not started and an
 * inactive row was already judged by the staleness/observation rules, so
 * neither can be "stalled": the verdict is about a live child that produces
 * nothing, which is exactly the case a catalog sighting cannot refute.
 * @param {RosterEntry} entry
 * @returns {boolean}
 */
export function rosterEntryLive(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (typeof entry.state !== 'string') return false
  return !ROSTER_INACTIVE.has(entry.state) && entry.state !== ROSTER_STATE.reserved
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteInstant(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function finiteCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * #309: the most recent instant this activation showed *life*, as opposed to
 * being listed. `lastWriteAt ?? spawnedAt` is the fallback when nothing was
 * ever written, and `lastEventAt` advances only on observed work — never on a
 * catalog sighting, because "listed as running" is the one fact the retro
 * behind #309 already proved worthless.
 * @param {RosterEntry} entry
 * @returns {number}
 */
export function rosterProgressAnchor(entry) {
  const spawnedAt = finiteInstant(entry?.spawnedAt) ?? 0
  const lastEventAt = finiteInstant(entry?.lastEventAt) ?? 0
  const lastWriteAt = finiteInstant(entry?.lastWriteAt) ?? spawnedAt
  return Math.max(spawnedAt, lastEventAt, lastWriteAt)
}

/**
 * #309: the stall verdict for one row, shared by the `tower_inspect` roster
 * view and the recorder so the two can never disagree.
 *
 * A row is stalled only when it is live, its facts are known, and nothing was
 * written or observed for longer than the window. Unknown facts are never a
 * stall: a git failure or a worktree that cannot be read says nothing about
 * whether the child is working, and turning that into a verdict would make the
 * flag as unreliable as the catalog activity it replaces.
 * @param {RosterEntry} entry
 * @param {{ now?: number, windowMs?: number }} input
 * @returns {{ live: boolean, known: boolean, stalled: boolean, reason: string | null, detail: string | null, now: number, windowMs: number, spawnedAt: number | null, lastEventAt: number | null, lastWriteAt: number | null, edits: number | null, commits: number | null, anchorAt: number | null, sinceMs: number | null }}
 */
export function rosterStallVerdict(entry, input = {}) {
  const now = finiteInstant(input.now) ?? 0
  const requested = Number(input.windowMs)
  const windowMs = Number.isFinite(requested) && requested > 0 ? requested : 0
  const spawnedAt = finiteInstant(entry?.spawnedAt)
  const lastEventAt = finiteInstant(entry?.lastEventAt)
  const lastWriteAt = finiteInstant(entry?.lastWriteAt)
  const edits = finiteCount(entry?.edits)
  const commits = finiteCount(entry?.commits)
  /** @type {any} */
  const base = {
    live: false,
    known: false,
    stalled: false,
    reason: null,
    detail: null,
    now,
    windowMs,
    spawnedAt,
    lastEventAt,
    lastWriteAt,
    edits,
    commits,
    anchorAt: null,
    sinceMs: null,
  }
  if (!rosterEntryLive(entry)) return { ...base, reason: 'not-live' }
  if (windowMs <= 0) return { ...base, live: true, reason: 'window-disabled' }
  const unknown = typeof entry.progressUnknown === 'string' ? entry.progressUnknown : ''
  if (unknown.length > 0) {
    return { ...base, live: true, reason: 'facts-unknown', detail: unknown }
  }
  if (edits === null || commits === null) return { ...base, live: true, reason: 'no-sample' }
  const anchorAt = Math.max(spawnedAt ?? 0, lastEventAt ?? 0, lastWriteAt ?? spawnedAt ?? 0)
  const sinceMs = Math.max(0, now - anchorAt)
  const stalled = sinceMs > windowMs
  return {
    ...base,
    live: true,
    known: true,
    stalled,
    reason: stalled ? 'no-progress' : null,
    anchorAt,
    sinceMs,
  }
}

/**
 * @param {unknown} samples
 * @param {RosterEntry} entry
 * @returns {any}
 */
function progressSampleFor(samples, entry) {
  if (!samples) return undefined
  const keys = [entry.agentId, entry.name]
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0) continue
    if (samples instanceof Map) {
      if (samples.has(key)) return samples.get(key)
    } else if (samples[key] !== undefined) {
      return samples[key]
    }
  }
  return undefined
}

/**
 * @param {RosterEntry} entry
 * @param {ReturnType<typeof rosterStallVerdict>} verdict
 * @returns {{ name: string | null, agentId: string | null, missionId: string | null, edits: number | null, commits: number | null, lastWriteAt: number | null, lastEventAt: number | null, spawnedAt: number | null, sinceMs: number | null }}
 */
function progressFacts(entry, verdict) {
  return {
    name: typeof entry.name === 'string' ? entry.name : null,
    agentId: typeof entry.agentId === 'string' ? entry.agentId : null,
    missionId: typeof entry.missionId === 'string' ? entry.missionId : null,
    edits: verdict.edits,
    commits: verdict.commits,
    lastWriteAt: verdict.lastWriteAt,
    lastEventAt: verdict.lastEventAt,
    spawnedAt: verdict.spawnedAt,
    sinceMs: verdict.sinceMs,
  }
}

/**
 * #309: merge one tick's worktree samples into the live roster rows and report
 * the transitions.
 *
 * Sampling happens outside the state lock; this is the pure half that runs
 * inside it. Facts are monotonic (`lastWriteAt` never regresses), the first
 * sample of an activation counts only work produced after its own
 * `spawnedAt` (inherited dirt is not a sign of life), and a transition is
 * reported only when the verdict flips. Unknown evidence records why and
 * touches nothing else: the last known verdict is kept, so a later sample
 * resumes the same transition instead of writing a second row.
 * @param {RosterEntry[]} roster
 * @param {Map<string, any> | Record<string, any>} samples
 * @param {{ now?: number, windowMs?: number }} input
 * @returns {{ entered: any[], recovered: any[], changed: string[], recorded: boolean }}
 */
export function applyRosterProgress(roster, samples, input = {}) {
  const now = finiteInstant(input.now) ?? 0
  const requested = Number(input.windowMs)
  const windowMs = Number.isFinite(requested) && requested > 0 ? requested : 0
  /** @type {any[]} */
  const entered = []
  /** @type {any[]} */
  const recovered = []
  /** @type {string[]} */
  const changed = []
  let recorded = false
  for (const entry of Array.isArray(roster) ? roster : []) {
    if (!rosterEntryLive(entry)) continue
    const sample = progressSampleFor(samples, entry)
    if (!sample) continue
    const reason =
      typeof sample.reason === 'string' && sample.reason.length > 0 ? sample.reason : 'sample failed'
    if (sample.known !== true) {
      if (entry.progressUnknown !== reason) {
        entry.progressUnknown = reason
        changed.push(entry.name)
        recorded = true
      }
      continue
    }
    if (entry.progressUnknown !== undefined) {
      delete entry.progressUnknown
      recorded = true
      changed.push(entry.name)
    }
    const prevEdits = finiteCount(entry.edits)
    const prevCommits = finiteCount(entry.commits)
    const prevLastWrite = finiteInstant(entry.lastWriteAt)
    const prevLastEvent = finiteInstant(entry.lastEventAt)
    const sampleAt = finiteInstant(sample.at) ?? now
    const spawnedAt = finiteInstant(entry.spawnedAt) ?? sampleAt
    const edits = finiteCount(sample.edits) ?? 0
    const commits = finiteCount(sample.commits) ?? 0
    const sampledWrite = finiteInstant(sample.lastWriteAt)
    const nextWriteAt =
      prevLastWrite === null
        ? sampledWrite
        : sampledWrite === null
          ? prevLastWrite
          : Math.max(prevLastWrite, sampledWrite)
    let eventAt = Math.max(prevLastEvent ?? 0, spawnedAt)
    if (prevEdits === null || prevCommits === null) {
      // First sample of this activation: only work newer than the spawn counts.
      if (commits > 0) eventAt = Math.max(eventAt, sampleAt)
      if (nextWriteAt !== null && nextWriteAt > spawnedAt) eventAt = Math.max(eventAt, nextWriteAt)
    } else {
      if (edits !== prevEdits || commits !== prevCommits) eventAt = Math.max(eventAt, sampleAt)
      if (sampledWrite !== null && sampledWrite !== prevLastWrite) eventAt = Math.max(eventAt, sampledWrite)
    }
    if (
      prevEdits !== edits ||
      prevCommits !== commits ||
      prevLastWrite !== nextWriteAt ||
      prevLastEvent !== eventAt
    ) {
      entry.edits = edits
      entry.commits = commits
      if (nextWriteAt === null) delete entry.lastWriteAt
      else entry.lastWriteAt = nextWriteAt
      entry.lastEventAt = eventAt
      recorded = true
      changed.push(entry.name)
    }
    // #309 R272 F2: remember the tip this activation counted from, so the next
    // sample compares against the same base even after a wake reset the field.
    if (typeof sample.base === 'string' && sample.base.length > 0 && typeof entry.progressBase !== 'string') {
      entry.progressBase = sample.base
      recorded = true
      changed.push(entry.name)
    }
    const verdict = rosterStallVerdict(entry, { now, windowMs })
    if (verdict.stalled && entry.stalled !== true) {
      entry.stalled = true
      entry.stalledAt = now
      entered.push(progressFacts(entry, verdict))
      recorded = true
    } else if (!verdict.stalled && entry.stalled === true) {
      delete entry.stalled
      delete entry.stalledAt
      recovered.push(progressFacts(entry, verdict))
      recorded = true
    }
  }
  return { entered, recovered, changed: [...new Set(changed)], recorded }
}

/**
 * #231 R198: a stale mark can be wrong (a live child that merely went silent),
 * and the residue snapshot describes the death that was attributed to that wrong
 * mark. Reviving or settling the row proves the child alive, so the snapshot
 * must go with the stale mark — otherwise the agent-scoped read keeps reporting
 * a death that never happened.
 * @param {RosterEntry} entry
 * @returns {void}
 */
function clearResidue(entry) {
  delete entry.residue
}

/**
 * Count repeated absence observations and list rows ready to adopt.
 *
 * A candidate needs both repeated observations and, when `windowMs` is set, a
 * span of at least that long between the first and the current observation.
 * The watchdog passes twice `spawn.staleMs` so one missed sweep can never stale
 * a live worker (#F73); callers that omit `windowMs` keep the historical
 * count-only behavior (a single authoritative sweep may still adopt).
 * @param {RosterEntry[]} roster
 * @param {{ present?: unknown[], absent?: unknown[], confirmations?: unknown, windowMs?: unknown }} observations
 * @param {number} now
 * @returns {{ candidates: string[], changed: boolean }}
 */
export function recordRosterObservations(roster, { present = [], absent = [], confirmations = 2, windowMs = 0 }, now) {
  const presentIds = new Set(present)
  const absentIds = new Set(absent)
  const required = Math.max(2, Number(confirmations) || 2)
  const window = Number(windowMs) || 0
  /** @type {string[]} */
  const candidates = []
  let changed = false
  for (const entry of roster) {
    if (presentIds.has(entry.agentId)) {
      // #210: an authoritative catalog sighting is durable evidence that the
      // agent was alive at this time; the roster view exposes it so a dead
      // subagent leaves diagnostics instead of only a vanished row.
      entry.lastObservedAt = now
      changed = true
      if (entry.absentObservations !== undefined) {
        delete entry.absentObservations
        delete entry.absentSince
      }
      continue
    }
    if (!absentIds.has(entry.agentId)) continue
    entry.absentObservations = (/** @type {number} */ (entry.absentObservations ?? 0)) + 1
    entry.absentSince ??= now
    changed = true
    const observations = /** @type {number} */ (entry.absentObservations)
    if (observations < required) continue
    const since = Number(entry.absentSince ?? now)
    if (window > 0 && now - since < window) continue
    candidates.push(/** @type {string} */ (entry.agentId))
  }
  return { candidates, changed }
}

/**
 * The roster row a self-reporting agent owns, if any.
 * @param {RosterEntry[]} roster
 * @param {string} missionId
 * @param {string} agentId
 * @returns {RosterEntry | undefined}
 */
function selfReportedEntry(roster, missionId, agentId) {
  return roster.find((entry) => String(entry.agentId) === String(agentId) && entry.missionId === missionId)
}

/**
 * Revive the row of a worker whose own `tower_complete` reached the host (#F73).
 *
 * A worker that calls a tool is, by that act, alive: a stopped child cannot
 * call anything. When the watchdog mis-marked the row stale (a transient empty
 * catalog, one missed observation), the row must be revived before admission,
 * otherwise the mission is stranded and the live child can neither finish nor
 * re-register. Only the caller's own row (`agentId` + `missionId`) is eligible;
 * every other terminal state is refused by `assertCompletionRequest`.
 *
 * Pure: the caller holds the state lock and persists the result.
 * @param {RosterEntry[]} roster
 * @param {{ missionId: string, agentId: string, now: number }} input
 * @returns {{ revived: boolean, name?: string, remark?: boolean }}
 */
export function reviveSelfReportedEntry(roster, { missionId, agentId, now }) {
  const entry = selfReportedEntry(roster, missionId, agentId)
  if (!entry || entry.state !== 'stale') return { revived: false }
  const remark = entry.stale === true
  setRosterState(entry, ROSTER_STATE.active, 'reviveSelfReportedEntry')
  clearStale(entry)
  // The absence evidence described the old mis-marked state; a revived row
  // starts observing again from scratch.
  delete entry.absentObservations
  delete entry.absentSince
  clearResidue(entry)
  entry.revivedAt = now
  entry.revivedReason = 'self-reported completion (a live worker cannot be judged dead)'
  return { revived: true, name: entry.name, remark }
}

/**
 * Close the roster row of a worker whose own completion is being accepted.
 *
 * Called inside the completion's state-lock transaction, right after the
 * revive, so a watchdog sweep must see either the pre-completion row or the
 * closed one — never an `active` row carrying no observation (which the sweep
 * would mark stale, leaving a completed mission blocked by `worker-stale`).
 *
 * Tolerates a row that is still `stale` at this point (a sweep that won the
 * lock between the pre-check and this transaction); the stale mark is cleared
 * in place. Any other state — retired, failed, interrupted, missing — is left
 * alone.
 * @param {RosterEntry[]} roster
 * @param {{ missionId: string, agentId: string, now: number }} input
 * @returns {{ marked: boolean, name?: string, remark?: boolean }}
 */
export function settleSelfReportedCompletion(roster, { missionId, agentId, now }) {
  const entry = selfReportedEntry(roster, missionId, agentId)
  if (!entry) return { marked: false }
  if (entry.state !== 'active' && entry.state !== 'stale') return { marked: false }
  const remark = entry.state === 'stale' || entry.stale === true
  setRosterState(entry, ROSTER_STATE.inactive, 'settleSelfReportedCompletion')
  entry.outcome = 'completed (self-report)'
  entry.outcomeAt = now
  clearStale(entry)
  delete entry.absentObservations
  delete entry.absentSince
  clearResidue(entry)
  return { marked: true, name: entry.name, remark }
}

/**
 * Release live slots whose catalog activity is explicitly inactive.
 * @param {RosterEntry[]} roster
 * @param {Record<string, string>} activity
 * @param {number} now
 * @returns {{ released: string[] }}
 */
export function reconcileObservedInactive(roster, activity = {}, now) {
  /** @type {string[]} */
  const released = []
  for (const entry of roster) {
    if (entry.state === 'reserved' || ROSTER_INACTIVE.has(entry.state)) continue
    const agentId = /** @type {string} */ (entry.agentId)
    if (activity[agentId] !== 'inactive') continue
    setRosterState(entry, ROSTER_STATE.inactive, 'reconcileObservedInactive')
    entry.outcome = 'catalog reported inactive'
    entry.outcomeAt = now
    clearStale(entry)
    released.push(entry.name)
  }
  return { released }
}

/**
 * Retire entries by agent id, skipping rows already retired.
 * @param {RosterEntry[]} roster
 * @param {unknown[]} agentIds
 * @param {number} now
 * @returns {{ retired: string[] }}
 */
export function retireEntries(roster, agentIds, now) {
  if (!Array.isArray(agentIds) || agentIds.length === 0) return { retired: [] }
  /** @type {string[]} */
  const retired = []
  for (const entry of roster) {
    if (entry.state !== 'retired' && agentIds.includes(entry.agentId)) {
      setRosterState(entry, ROSTER_STATE.retired, 'retireEntries')
      entry.retiredAt = now
      clearStale(entry)
      retired.push(/** @type {string} */ (entry.agentId))
    }
  }
  return { retired }
}

/**
 * Mark entries missing unless they are already inactive.
 * @param {RosterEntry[]} roster
 * @param {unknown[]} agentIds
 * @param {number} now
 * @returns {{ missing: string[] }}
 */
export function markMissingEntries(roster, agentIds, now) {
  if (!Array.isArray(agentIds) || agentIds.length === 0) return { missing: [] }
  /** @type {string[]} */
  const missing = []
  for (const entry of roster) {
    if (!ROSTER_INACTIVE.has(entry.state) && agentIds.includes(entry.agentId)) {
      setRosterState(entry, ROSTER_STATE.missing, 'markMissingEntries')
      entry.missingSince = now
      clearStale(entry)
      missing.push(/** @type {string} */ (entry.agentId))
    }
  }
  return { missing }
}

/** The most one residue field may carry: the record is counts and shas, never a
 * diff and never file contents, so an agent-scoped read stays bounded (#231). */
export const RESIDUE_FIELD_MAX = 120

/**
 * Bound one residue field to a short scalar.
 * @param {unknown} value
 * @returns {string | null}
 */
function residueField(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().replace(/\s+/g, ' ')
  if (text.length === 0) return null
  return text.length > RESIDUE_FIELD_MAX ? `${text.slice(0, RESIDUE_FIELD_MAX - 1)}…` : text
}

/**
 * Count the entries of a `git status --porcelain` listing: one per changed path
 * (a rename is one entry, matching the adopt residue precedent #204).
 * @param {unknown} status
 * @returns {number}
 */
export function countPorcelainPaths(status) {
  return typeof status === 'string' ? status.split('\n').filter((line) => line.trim().length > 0).length : 0
}

/**
 * Project the residue a worker leaves behind when it stops without completing
 * (#231): `{ at, filesChanged, branch, tip, dirty, cause? }`.
 *
 * The record is deliberately counts-and-shas only — a stopped worker must not
 * turn the roster row into an evidence dump, and a caller that needs the diff
 * reads it in the worktree. Every field is bounded, and a missing worktree
 * (git probe returned null) degrades to zero files rather than throwing, so the
 * caller can record the death even when the checkout is gone.
 * @param {{ at?: number, status?: string | null, filesChanged?: number, branch?: string | null, tip?: string | null, dirty?: boolean, cause?: string | null }} [input]
 * @returns {{ at: number, filesChanged: number, branch: string | null, tip: string | null, dirty: boolean, cause?: string }}
 */
export function residueRecord(input = {}) {
  const counted = Number.isFinite(Number(input.filesChanged))
    ? Math.max(0, Math.trunc(Number(input.filesChanged)))
    : countPorcelainPaths(input.status)
  /** @type {{ at: number, filesChanged: number, branch: string | null, tip: string | null, dirty: boolean, cause?: string }} */
  const record = {
    at: Number.isFinite(Number(input.at)) ? Number(input.at) : 0,
    filesChanged: counted,
    branch: residueField(input.branch),
    tip: residueField(input.tip),
    dirty: input.dirty === undefined ? counted > 0 : input.dirty === true,
  }
  const cause = residueField(input.cause)
  if (cause) record.cause = cause
  return record
}

/**
 * True when this row is what the sweep would mark stale right now. The app layer
 * asks this before taking the state lock so the residue probe (which shells out
 * to git) never runs while the lock is held; `sweepRosterState` applies the same
 * predicate, so a pre-scan and the sweep can never disagree about the rule.
 * @param {RosterEntry} entry
 * @param {{ activity?: Record<string, string>, staleMs?: unknown, now?: number }} [input]
 * @returns {boolean}
 */
export function sweepCandidate(entry, input = {}) {
  const staleMs = Number(input.staleMs) || 0
  if (staleMs <= 0) return false
  if (ROSTER_INACTIVE.has(entry.state)) return false
  if ((input.activity ?? {})[/** @type {string} */ (entry.agentId)] !== undefined) return false
  return rosterEntryStale(entry, { parentKnown: true, staleMs, now: Number(input.now ?? 0) })
}

/**
 * Watchdog sweep: catalog-inactive rows become inactive; rows absent from an
 * authoritative catalog and older than `staleMs` become stale. Unknown catalog
 * state is never treated as stopped.
 *
 * A row that turns stale also records the residue it leaves behind (#231): the
 * caller probes the mission worktree outside the lock and passes the records in
 * `input.residue` by row name, so the pure layer stays free of git. A row with
 * no supplied record still records the death itself (a zero-file residue), so a
 * stopped worker never leaves half a record.
 * @param {RosterEntry[]} roster
 * @param {{ activity?: Record<string, string>, staleMs?: unknown, authoritative?: unknown, residue?: Record<string, { at?: number, status?: string | null, filesChanged?: number, branch?: string | null, tip?: string | null, dirty?: boolean, cause?: string | null }> }} input
 * @param {number} now
 * @returns {{ marked: string[], idled: string[] }}
 */
export function sweepRosterState(roster, input = {}, now) {
  const staleMs = Number(input.staleMs) || 0
  if (staleMs <= 0 || input.authoritative !== true) return { marked: [], idled: [] }
  const activity = input.activity ?? {}
  const residue = input.residue ?? {}
  /** @type {string[]} */
  const marked = []
  /** @type {string[]} */
  const idled = []
  for (const entry of roster) {
    if (ROSTER_INACTIVE.has(entry.state)) continue
    const observed = activity[/** @type {string} */ (entry.agentId)]
    if (observed === 'inactive') {
      setRosterState(entry, ROSTER_STATE.inactive, 'sweepRosterState (catalog inactive)')
      entry.outcome = entry.outcome ?? 'idle (catalog)'
      entry.outcomeAt = now
      idled.push(entry.name)
      continue
    }
    if (observed === 'running') continue
    if (observed !== undefined) continue
    if (rosterEntryStale(entry, { parentKnown: true, staleMs, now })) {
      setRosterState(entry, ROSTER_STATE.stale, 'sweepRosterState (stale)')
      entry.stale = true
      entry.staleAt = now
      // The supplied record carries the probed git facts; the sweep's own clock
      // wins for `at`, so two sweeps of the same row agree on when it died.
      entry.residue = residueRecord({ ...(residue[entry.name] ?? {}), at: now })
      marked.push(entry.name)
    }
  }
  return { marked, idled }
}
