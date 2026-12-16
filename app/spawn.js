// Spawn reservation/outcome and roster recording use cases.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import {
  applySpawnOutcome,
  applyInterrupt,
  reserveRosterEntry,
  recordSpawnEntry,
  rosterProjection,
} from '../domain/collab/spawn.js'
import { validateState } from '../domain/state.js'
import { shapeFor } from '../domain/shapes/index.js'
import { ATTEMPT_STATE, DEATH_CAUSE, ROSTER_ACTIVITY, ROSTER_STATE, isRunningActivity } from '../domain/vocabulary.js'
import { setRosterState } from '../domain/collab/roster.js'
import { isWorkerRole } from '../domain/roles.js'
import { resolveBlockers } from '../domain/missions/lifecycle.js'
import {
  attachAttemptChild,
  deathCauseForOutcome,
  endAttemptInState,
  findAttempt,
  reconcileMissionOnDeath,
} from './attempts.js'
import { closeTurnInState, openTurnInState } from './turns.js'

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * Reservation identities minted by `reserveRoster` in this process, keyed by
 * tower instance and then `missionId\0name`. Each row carries its token, so
 * `recordSpawnOutcome` can verify that the row it would write is still the
 * reservation it was dispatched for. After the stalled-reservation reap frees a
 * name, another process can reserve the same `name` for the same mission; a
 * delayed cleanup from the first dispatch must not mark that in-use row failed
 * (F64).
 *
 * The map is deliberately process-local: it identifies only reservations this
 * process created, which is exactly the scope a caller of
 * `recordSpawnOutcome` can vouch for. A row reserved by another process has a
 * token this process's map never saw, so the outcome is skipped instead of
 * applied.
 * @type {WeakMap<object, Map<string, string>>}
 */
const reservationTokens = new WeakMap()

function reservationKey(input) {
  return `${input.missionId ?? ''}\u0000${input.name ?? ''}`
}

/** @param {any} tower @param {{ missionId?: string, name?: string }} input */
function reservationTokenFor(tower, input) {
  return reservationTokens.get(tower)?.get(reservationKey(input))
}

function rememberReservation(tower, input, reservationId) {
  let tokens = reservationTokens.get(tower)
  if (!tokens) {
    tokens = new Map()
    reservationTokens.set(tower, tokens)
  }
  tokens.set(reservationKey(input), reservationId)
}

/**
 * #265: close the attempt an outcome ends, on the caller's already-loaded state
 * document. The attempt is looked up by its id when the dispatch pinned one, and
 * otherwise by the row identity, so a delayed outcome still closes the record it
 * belongs to. Only an open record is touched: a duplicate outcome is a no-op.
 * @param {any} state
 * @param {any} input
 * @param {any} entry
 * @param {number} now
 * @returns {any | null}
 */
function endAttemptForOutcome(state, input, entry, now) {
  // #265 F3: a spawn that started a child but could not record it leaves the
  // attempt open on purpose. The child is real and nobody observed it die, so
  // the next authoritative observation classifies the ending; claiming one here
  // would say the caller cancelled a child it never saw recorded.
  if (input.leaveAttemptOpen === true) return null
  const attempt = findAttempt(state, {
    attemptId: input.attemptId,
    missionId: entry.missionId,
    rosterName: entry.name,
    agentId: entry.agentId,
  })
  if (!attempt || attempt.state !== ATTEMPT_STATE.started) return null
  return endAttemptInState(
    state,
    attempt,
    {
      cause: input.cause ?? deathCauseForOutcome(input),
      detail: input.detail,
      lastEvent: `spawn outcome: ${String(input.state ?? 'failed')}`,
      resume: input.resume,
    },
    now,
  )
}

/**
 * #265: a deliberate tower_interrupt is the only writer allowed to record the
 * `interrupted` ending, so it closes the open attempt with that cause.
 * @param {any} state
 * @param {any} input
 * @param {any} entry
 * @param {number} now
 * @returns {any | null}
 */
function endAttemptForInterrupt(state, input, entry, now) {
  const attempt = findAttempt(state, {
    missionId: entry.missionId,
    rosterName: entry.name,
    agentId: entry.agentId,
  })
  if (!attempt || attempt.state !== ATTEMPT_STATE.started) return null
  return endAttemptInState(
    state,
    attempt,
    {
      cause: DEATH_CAUSE.interrupted,
      message: input.reason ?? 'interrupted by tower',
      detail: entry.outcome,
      lastEvent: 'tower_interrupt',
    },
    now,
  )
}

/** Record that a spawned agent failed or went idle, so roster state is truthful. */
export async function recordSpawnOutcome(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const entry = (state.roster ?? []).find((row) => row.name === input.name && row.missionId === input.missionId)
    if (!entry) return null
    const now = Date.now()
    const expected = reservationTokenFor(tower, input)
    // Only the dispatch that wrote this reservation may record its outcome.
    // The reap frees names, so a delayed cleanup can find a same-named row that
    // a newer dispatch reserved and activated: applying the old outcome would
    // fail an in-use worker, and rewriting a converged row would resurrect it.
    if (expected === undefined || entry.reservationId !== expected || !['reserved', 'active'].includes(entry.state)) {
      await tower.appendActivity({
        at: now,
        type: 'spawn',
        missionId: input.missionId,
        text: `${input.name} outcome skipped: roster row is ${entry.state}${entry.agentId ? ` (agent ${entry.agentId})` : ''}, not the reservation that requested it`,
      })
      return null
    }
    applySpawnOutcome(entry, input, now)
    const ended = endAttemptForOutcome(state, input, entry, now)
    // #265: a failed/ended activation must not leave its mission `active` with
    // no live worker. The ending timestamp is the child's death time, so the
    // replacement check sees any row spawned after it.
    const reconciled = ended ? reconcileMissionOnDeath(state, ended.attempt, now) : null
    state.revision += 1
    // #211: a per-row stamp lets tower_inspect status sinceRevision return only
    // rows written after the caller's last read.
    entry.revision = state.revision
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: input.missionId,
      text: `${entry.name} ${entry.state}${entry.outcome ? `: ${entry.outcome.slice(0, 160)}` : ''}`,
    })
    if (reconciled) {
      await tower.appendActivity({
        at: now,
        type: 'spawn',
        missionId: input.missionId,
        text: reconciled.text,
      })
    }
    return entry
  })
}

/** Record that a live agent was interrupted by the tower. */
export async function recordInterrupt(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const entry = (state.roster ?? []).find(
      (row) =>
        (input.agentId !== undefined && row.agentId === input.agentId) ||
        (input.name !== undefined && row.name === input.name),
    )
    if (!entry) fail(`unknown roster agent "${input.name ?? input.agentId}"`)
    const now = Date.now()
    applyInterrupt(entry, input, now)
    endAttemptForInterrupt(state, input, entry, now)
    // #295: the terminal interrupt also closes the turn it stopped, in the same
    // write. `endAttemptInState` already closes it when an open attempt exists;
    // this covers a row whose attempt ledger is silent (a wake turn).
    closeTurnInState(state, {
      agentId: entry.agentId,
      missionId: entry.missionId,
      rosterName: entry.name,
      outcome: 'interrupted',
      at: now,
    })
    state.revision += 1
    entry.revision = state.revision
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: entry.missionId,
      text: `${entry.name} interrupted: ${entry.outcome}`,
    })
    return entry
  })
}

/**
 * Record that `tower_send({interrupt:true})` stopped a running turn (#244).
 *
 * Interrupting a turn is not terminating ownership: the agent may still be
 * alive, keep its place in the roster, and call `tower_complete` afterwards, so
 * the row's lifecycle state is deliberately left alone. Only `tower_interrupt`
 * records the terminal `interrupted` state; this writer leaves a timestamp and
 * an activity line where the caller and `tower_inspect` can see the turn stop.
 * `unconfirmed` is the #287/R248 quiet case: the stop was requested from a
 * non-authoritative catalog read, so the activity line says the request could
 * not be confirmed. The row and any open attempt are still left alone.
 * @param {any} tower
 * @param {{ agentId?: string, name?: string, reason?: string, unconfirmed?: boolean }} input
 * @returns {Promise<any>}
 */
export async function recordTurnInterrupt(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const entry = (state.roster ?? []).find(
      (row) =>
        (input.agentId !== undefined && row.agentId === input.agentId) ||
        (input.name !== undefined && row.name === input.name),
    )
    if (!entry) fail(`unknown roster agent "${input.name ?? input.agentId}"`)
    const now = Date.now()
    entry.turnInterruptedAt = now
    entry.turnInterruptReason = String(input.reason ?? 'interrupted by tower').slice(0, 1000)
    // #295: a confirmed turn stop closes its turn. `unconfirmed` is the
    // #287/R248 non-authoritative quiet read: the stop was only requested, so
    // the row, any open attempt AND its turn stay open — a weak read never
    // becomes a state fact.
    if (!input.unconfirmed) {
      closeTurnInState(state, {
        agentId: entry.agentId,
        missionId: entry.missionId,
        rosterName: entry.name,
        outcome: 'interrupted',
        at: now,
      })
    }
    state.revision += 1
    entry.revision = state.revision
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    const label = input.unconfirmed ? 'turn interrupted (unconfirmed)' : 'turn interrupted'
    await tower.appendActivity({
      at: now,
      type: 'roster',
      missionId: entry.missionId,
      text: `${entry.name} ${label}: ${entry.turnInterruptReason}`,
    })
    return entry
  })
}

/**
 * Make a roster row that `tower_send({wake:true})` just started a turn for
 * visible to every liveness check (#243).
 *
 * A terminal row (interrupted/retired/failed/missing) that starts a new turn is
 * live again: its state must be `active`, not the terminal label of the turn
 * before, or prechecks and the watchdog keep treating the new turn as dead.
 * Terminal outcome fields are cleared, the turn gets a fresh `spawnedAt` (the
 * staleness clock), and `wokeAt`/`wokeFrom` preserve what was repaired. The
 * reservation token is dropped: this is a new turn, so a delayed outcome from
 * the original dispatch must not overwrite it.
 * @param {any} tower
 * @param {{ agentId?: string, name?: string, messageId?: string | null }} input
 * @returns {Promise<any>}
 */
export async function reconcileWokenTurn(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const entry = (state.roster ?? []).find(
      (row) =>
        (input.agentId !== undefined && row.agentId === input.agentId) ||
        (input.name !== undefined && row.name === input.name),
    )
    if (!entry) fail(`unknown roster agent "${input.name ?? input.agentId}"`)
    const now = Date.now()
    const previousState = entry.state
    setRosterState(entry, ROSTER_STATE.active, 'tower_send wake:true')
    delete entry.outcome
    delete entry.outcomeAt
    delete entry.failureReason
    delete entry.retiredAt
    delete entry.missingSince
    delete entry.absentObservations
    delete entry.absentSince
    delete entry.stale
    delete entry.staleAt
    delete entry.residue
    delete entry.reservationId
    entry.spawnedAt = now
    // #309: a wake starts a new activation, so the previous turn's progress
    // facts and stall verdict belong to it and not to this one. Keeping them
    // would make a fresh turn look stalled on its very first sample (and an
    // inherited `lastWriteAt` would anchor the verdict in the past).
    delete entry.edits
    delete entry.commits
    delete entry.lastWriteAt
    delete entry.lastEventAt
    delete entry.stalled
    delete entry.stalledAt
    delete entry.progressUnknown
    // #309 R272 F2: the previous tip is not this activation's base. Clearing the
    // field to null makes the next sample pin it at the real HEAD and report
    // zero commits; keeping it would let a woken row inherit the old count.
    entry.progressBase = null
    entry.wokeAt = now
    entry.wokeFrom = previousState
    // #295: an accepted wake starts a new turn. The message that asked for it is
    // the best record of why the turn exists, so promptBy carries its id; an
    // older open turn for this agent (a lost ending) is closed as interrupted.
    openTurnInState(
      state,
      {
        missionId: entry.missionId,
        agentId: entry.agentId,
        rosterName: entry.name,
        reason: 'wake',
        tip: null,
        promptedBy: input.messageId ?? null,
      },
      now,
    )
    state.revision += 1
    entry.revision = state.revision
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'roster',
      missionId: entry.missionId,
      text: `${entry.name} woke: roster row ${previousState} -> ${ROSTER_STATE.active}`,
    })
    return entry
  })
}

/**
 * Reconcile a woken row, mapping write failures to the catalogued refusal so the
 * caller is told the turn started but the roster could not record it (#243).
 * @param {any} tower
 * @param {{ agentId?: string, name?: string, target?: string, messageId?: string }} input
 * @returns {Promise<any>}
 */
export async function reconcileWokenTurnOrFail(tower, input) {
  try {
    return await reconcileWokenTurn(tower, input)
  } catch (error) {
    const detail = String(error?.message ?? error)
    throw new TowerToolError(
      'invalid-transition',
      `the message was delivered and a turn was started, but the roster row could not be reconciled: ${detail}`,
      {
        details: { target: input.target, messageId: input.messageId },
        nextAction:
          'inspect the target row with tower_inspect view:"roster"; the turn is running but the roster does not record it as active, so do not treat the row as a stopped worker',
      },
    )
  }
}

// The observed-activity three-state: an unreadable or empty catalog is absence
// of evidence (#F73), never "stopped". `ROSTER_ACTIVITY` is what the catalog
// reports; ACTIVITY is what tower_send can prove about a row.
export const ACTIVITY = Object.freeze({ running: 'running', stopped: 'stopped', unknown: 'unknown' })

/**
 * Read every parent's descendant catalog once per tower_send call. A parent
 * whose catalog throws is recorded as unreadable instead of failing the call:
 * one broken subtree must not hide the other recipients (#F73).
 * @param {any} subagents
 * @param {any[]} roster
 * @returns {Promise<{ activity: Map<string, string>, catalogs: Map<string, { readable: boolean, rows: number, error: string | null }> }>}
 */
export async function collectActivity(subagents, roster) {
  const parents = [...new Set(roster.map((entry) => entry.parentSessionId).filter(Boolean))]
  const activity = new Map()
  const catalogs = new Map()
  for (const parent of parents) {
    try {
      const rows = await subagents.listDescendants(parent)
      for (const row of rows) activity.set(String(row.id), row.activity ?? ROSTER_ACTIVITY.unknown)
      // #F73: a reachable catalog that returns no rows is absence of evidence, not proof of stopped.
      catalogs.set(parent, { readable: true, rows: rows.length, error: null })
    } catch (error) {
      catalogs.set(parent, { readable: false, rows: 0, error: String(error?.message ?? error) })
    }
  }
  return { activity, catalogs }
}

/**
 * Only an observed, non-running catalog row proves stopped; a missing row is
 * absence of evidence (#F73).
 * @param {any} entry
 * @param {Map<string, string>} activity
 * @returns {string}
 */
export function classifyActivity(entry, activity) {
  const observed = activity.get(String(entry.agentId))
  if (observed === undefined || observed === ROSTER_ACTIVITY.unknown) return ACTIVITY.unknown
  return isRunningActivity(observed) ? ACTIVITY.running : ACTIVITY.stopped
}

/**
 * Why the catalog could not tell us this row's activity, in one sentence.
 * @param {any} entry
 * @param {Map<string, { readable: boolean, rows: number, error: string | null }>} catalogs
 * @returns {string}
 */
export function activityUnknownReason(entry, catalogs) {
  const catalog = entry.parentSessionId ? catalogs.get(entry.parentSessionId) : undefined
  if (!catalog) return 'no parent session is recorded for this agent'
  if (!catalog.readable) return `activity catalog unavailable (${catalog.error})`
  return catalog.rows === 0 ? 'the activity catalog returned no descendants' : 'the agent is not in the live catalog'
}

/**
 * #244: `wake:true` cannot start a turn for a child the host reports as not
 * resumable; the caller is told the message is persisted instead of pretending
 * it will be read.
 * @param {any} error
 */
export function isNotResumable(error) {
  if (error?.code === 'NOT_RESUMABLE' || error?.code === 'subagent/not-resumable') return true
  return /not resumable|no supported continuation state/i.test(String(error?.message ?? error))
}

/** Stable code for "wake:true could not start a turn" (#244). */
const AGENT_NOT_RESUMABLE = 'agent-not-resumable'

/**
 * #244: after the per-target receipts are recorded, an unresumable wake becomes
 * the catalogued agent-not-resumable refusal, naming every target that failed
 * and the persisted message id.
 * @param {string[]} targets
 * @param {string} messageId
 * @returns {TowerToolError | null}
 */
export function notResumableFailure(targets, messageId) {
  if (targets.length === 0) return null
  return new TowerToolError(
    AGENT_NOT_RESUMABLE,
    `${targets.join(', ')} cannot be resumed, so wake:true cannot start a turn for the persisted message`,
    {
      details: { targets, messageId },
      nextAction:
        'the message is persisted in the target\'s inbox but will not be read until that agent can be resumed; choose a running agent or a resumable direct child (tower_inspect view:"roster")',
    },
  )
}

/**
 * #345: canonical identity of the link at a recorded path against the recorded
 * target. Only `match` (same canonical path, case-folded on Windows) proves the
 * link is Tower's own; `mismatch` and `unverifiable` keep it, never unlink it.
 * @param {((value: string) => Promise<string>) | null | undefined} resolve @param {string} linkPath @param {string} target
 * @returns {Promise<{ status: 'match' | 'mismatch' | 'unverifiable', actual?: string, expected?: string, error?: string }>}
 */
export async function linkTargetIdentity(resolve, linkPath, target) {
  if (typeof resolve !== 'function') return { status: 'unverifiable', error: 'the canonical-path resolver is unavailable' }
  try {
    const [actual, expected] = await Promise.all([resolve(linkPath), resolve(target)])
    const a = path.resolve(actual)
    const b = path.resolve(expected)
    const same = process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    return same ? { status: 'match', actual, expected } : { status: 'mismatch', actual, expected }
  } catch (error) {
    return { status: 'unverifiable', error: String(error?.message ?? error).slice(0, 160) }
  }
}

/** #345: why a recorded link whose target identity is not `match` is kept. */
export function linkTargetKeepReason(identity, target) {
  if (identity.status === 'mismatch') {
    return `retargeted node_modules link kept in place: it resolves to ${identity.actual} instead of the recorded target ${identity.expected ?? target}, so it is treated as unrecorded`
  }
  return `recorded node_modules link kept in place: its target could not be verified against the recorded target ${target} (${identity.error ?? 'canonical path unavailable'}), so it is treated as unrecorded`
}

/** lstat the recorded link path without following it; `known: false` means the store exposes no lstat (or refused the probe), so the caller falls back to `exists()`. @param {any} store @param {string} linkPath @returns {Promise<{ known: boolean, exists: boolean, link: boolean }>} */
async function inspectLinkEntry(store, linkPath) {
  if (typeof store.lstat !== 'function') return { known: false, exists: false, link: false }
  try {
    const info = await store.lstat(linkPath)
    return {
      known: true,
      exists: info !== null && info !== undefined,
      link: typeof info?.isSymbolicLink === 'function' && info.isSymbolicLink() === true,
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { known: true, exists: false, link: false }
    return { known: false, exists: false, link: false }
  }
}

/** A retried spawn keeps a recorded link only while it still resolves to the recorded target; a missing link is recreated and anything else is refused, never adopted. @param {any} tower @param {string} linkPath @param {string} target @returns {Promise<boolean>} */
async function recordedLinkStillResolves(tower, linkPath, target) {
  const resolve = tower.deps?.ownership?.canonicalPath
  if (typeof resolve !== 'function') return true
  return (await linkTargetIdentity(resolve, linkPath, target)).status === 'match'
}

/**
 * #218/#345: `spawn.nodeModules: "link"` gives a worktree the baseline checkout's
 * installed dependencies without a second install; the junction is recorded as
 * `{target, path}` before the reservation commits so teardown/doctor can prove a
 * link is Tower's own. The target must already exist; a junction needs no
 * symlink privilege on Windows and survives the cross-volume case. The link
 * path is read with lstat, so a dangling or foreign link is refused as occupied
 * instead of being overwritten or adopted; a retried spawn keeps its recorded
 * link only while that exact link resolves to the recorded target.
 * @param {any} tower @param {any} state @param {any} mission @param {any} entry @param {number} now
 * @returns {Promise<{ target: string, path: string, createdAt: number } | null>}
 */
async function linkWorktreeDependencies(tower, state, mission, entry, now) {
  if (tower.config?.spawn?.nodeModules !== 'link') return null
  const worktree = mission?.worktree
  if (!worktree || typeof worktree.path !== 'string' || worktree.path.length === 0) return null
  // Only a branch-worktree placement has a private checkout to link.
  if (shapeFor(mission.kind).spawn.provisioning !== 'branch-worktree') return null
  const store = tower.deps.store
  const baselineRoot = typeof state.repoRoot === 'string' && state.repoRoot.length > 0 ? state.repoRoot : tower.root
  const target = path.join(baselineRoot, 'node_modules')
  const linkPath = path.join(worktree.path, 'node_modules')
  let targetInfo = null
  try {
    targetInfo = await store.stat(target)
  } catch {
    targetInfo = null
  }
  if (!targetInfo || targetInfo.isDirectory() !== true) {
    throw new TowerToolError(
      'invalid-argument',
      `spawn.nodeModules is "link" but the baseline checkout has no installed dependencies at ${target}`,
      {
        nextAction: `install dependencies in ${baselineRoot} first (for example npm install), or set spawn.nodeModules to "none"`,
      },
    )
  }
  const entryNow = await inspectLinkEntry(store, linkPath)
  const registered = worktree.nodeModulesLink
  const recorded =
    registered && registered.target === target && registered.path === linkPath
      ? { target, path: linkPath, createdAt: registered.createdAt ?? now }
      : null
  if (recorded) {
    // A retried spawn may find the link it already created; keep the record
    // only while that link is still present and resolves to the recorded target.
    // A store without lstat keeps the recorded fact as before; otherwise a gone
    // link falls through and is created again, and any other occupant is refused.
    if (!entryNow.known || (entryNow.exists && entryNow.link && (await recordedLinkStillResolves(tower, linkPath, target)))) {
      entry.nodeModulesLink = recorded
      return entry.nodeModulesLink
    }
  }
  let occupied = entryNow.exists
  if (!entryNow.known) {
    try {
      occupied = await store.exists(linkPath)
    } catch {
      occupied = false
    }
  }
  if (occupied) {
    throw new TowerToolError(
      'invalid-argument',
      `spawn.nodeModules is "link" but ${linkPath} already exists and is not the link this repository recorded`,
      {
        nextAction: `remove ${linkPath} by hand (it may be a junction — delete the link, not its target), or set spawn.nodeModules to "none"`,
      },
    )
  }
  if (typeof store.symlink !== 'function') {
    throw new TowerToolError(
      'invalid-argument',
      'this store cannot create links, so spawn.nodeModules: "link" is unavailable here',
      { nextAction: 'set spawn.nodeModules to "none"' },
    )
  }
  await store.symlink(target, linkPath, 'junction')
  const record = { target, path: linkPath, createdAt: now }
  worktree.nodeModulesLink = record
  entry.nodeModulesLink = { ...record }
  return record
}

/** Reserve a roster name before activation so a failed spawn is recoverable. */
export async function reserveRoster(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    if (!mission) fail(`unknown mission "${input.missionId}"`)
    if (!Array.isArray(state.roster)) state.roster = []
    const now = Date.now()
    // Mint the reservation identity before the row exists: the row carries it so
    // the outcome of this dispatch can prove it still owns the name (F64).
    const reservationId = globalThis.crypto.randomUUID()
    const entry = reserveRosterEntry({ roster: state.roster, input: { ...input, reservationId }, now })
    state.roster.push(entry)
    // #218: create and record the dependency link before the reservation is
    // written. A failure leaves the in-memory state unpersisted, so the spawn
    // aborts with no reserved row; a crash between link and write leaves an
    // unregistered link, which teardown keeps and doctor reports (never a
    // recursive delete).
    await linkWorktreeDependencies(tower, state, mission, entry, now)
    state.revision += 1
    entry.revision = state.revision
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    rememberReservation(tower, input, reservationId)
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: input.missionId,
      text: `reserved ${input.role} ${input.name}`,
    })
    return entry
  })
}

/**
 * #237 R2 P1: delete a reservation this pre-flight wrote but never turned into a
 * worker. `reserveRoster` persists the row before activation, so a pre-flight
 * refused between reserve and record used to leave a `reserved` row behind: the
 * retry then either waited out `STALLED_RESERVATION_GRACE_MS` or refused with
 * `a live worker already owns this mission`. Releasing the row restores the
 * "a refused spawn changed nothing" contract the tool documents.
 *
 * Only the exact reservation this call minted is deleted, and only while it is
 * still `reserved` with no agent: a row that already recorded an activation is
 * left to the failed-outcome path (F57), which is what makes a *real* activation
 * failure legible instead of invisible.
 * @param {any} tower
 * @param {{ missionId?: string, name: string, reservationId?: string }} input
 * @returns {Promise<{ released: boolean, reason?: string }>}
 */
export async function releaseRosterReservation(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (!Array.isArray(state.roster)) return { released: false, reason: 'no roster' }
    const entry = state.roster.find((row) => row?.name === input.name && row?.missionId === input.missionId)
    if (!entry) return { released: false, reason: 'no reservation row' }
    // Ownership proof: without the token this call cannot tell its own row from a
    // successor that reused the name (F64).
    if (input.reservationId && entry.reservationId !== input.reservationId) {
      return { released: false, reason: 'the reservation was replaced by a newer one that owns the name' }
    }
    if (entry.state !== 'reserved' || entry.agentId) {
      return {
        released: false,
        reason: `the roster row is ${entry.state}${entry.agentId ? ` (agent ${entry.agentId})` : ''}, not the bare reservation this pre-flight wrote`,
      }
    }
    state.roster = state.roster.filter((row) => row !== entry)
    const now = Date.now()
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: input.missionId,
      text: `released reservation ${entry.role} ${entry.name}`,
    }).catch(() => {})
    return { released: true }
  })
}

export async function recordSpawn(tower, input) {
  // Capture the spawn tip before taking the state lock (#51).
  const spawnTip = input.cwd ? ((await tower.tryGit(input.cwd, ['rev-parse', 'HEAD'])) ?? '').trim() || null : null
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    if (!mission) fail(`unknown mission "${input.missionId}"`)
    if (!Array.isArray(state.roster)) state.roster = []
    const now = Date.now()
    // Carry the reservation identity onto the active row so the delayed outcome
    // write can verify ownership (see recordSpawnOutcome).
    const reservationId = reservationTokenFor(tower, input)
    const entry = recordSpawnEntry({
      roster: state.roster,
      // The live-worker count resolves each roster row's kind, so the whole
      // mission list is required: a survey row is not a build worker (#148).
      missions: state.missions,
      mission,
      input: reservationId ? { ...input, reservationId } : input,
      spawnTip,
      maxLiveWorkers: tower.config.spawn.maxLiveWorkers,
      now,
    })
    // #265: the same lock attaches the child id to the attempt started before
    // activation, so the ledger and the row name the same agent.
    attachAttemptChild(state, {
      missionId: input.missionId,
      rosterName: input.name,
      agentId: String(input.agentId),
    })
    // #287/R248: spawning a replacement is the advertised remedy for a
    // worker-died blocker, so clear it in this same state write and name the
    // replacement in the activity line below. Manual recovery is still
    // available through tower_mission({id, clear_blockers:true}); resolving the
    // blocker (not assigning the status) is what returns the mission to active.
    const clearedWorkerDied = isWorkerRole(input.role)
      ? resolveBlockers(mission, (blocker) => blocker.startsWith('worker-died:'), now)
      : false
    // #231/#232: a successor spawn must carry what the dead predecessor left
    // behind. The sweep recorded it on the mission (so the briefing renders it)
    // and this row copies it back onto the minted roster entry, which is what
    // the spawn response returns.
    if (mission.predecessorResidue) entry.predecessorResidue = mission.predecessorResidue
    // #295: the activation opens its turn in the same write that records the
    // row, with the tip captured before the lock. The attempt started before
    // activation now has both the child id and the turn that produced its work.
    openTurnInState(
      state,
      {
        missionId: input.missionId,
        agentId: String(input.agentId),
        rosterName: entry.name,
        reason: 'spawn',
        tip: spawnTip,
        promptedBy: null,
      },
      now,
    )
    state.revision += 1
    // The new row and every row this spawn retired changed at this revision.
    for (const row of state.roster) {
      if (row.spawnedAt === now || row.outcomeAt === now) row.revision = state.revision
    }
    mission.revision = state.revision
    state.updatedAt = now

    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: input.missionId,
      text: `${input.role} ${input.name} (${input.agentId})`,
    })
    if (clearedWorkerDied) {
      await tower.appendActivity({
        at: now,
        type: 'mission',
        missionId: input.missionId,
        text: `worker-died cleared: replacement ${input.name} (${input.agentId}) recorded`,
      })
    }
    return entry
  })
}

export async function rosterView(tower) {
  const state = await tower.load()
  return rosterProjection(state)
}
