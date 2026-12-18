// #264 Phase 1 / ADR 0019: checkpoint capture use cases.
//
// Git reads happen outside the state lock; the bounded checkpoint list and the
// attempt's `lastTip` advance are written inside one state-lock critical section.
// The pure entry shape/pruning/validation policy lives in
// domain/missions/checkpoints.js.
import { TowerToolError } from '../domain/errors.js'
import { shapeFor } from '../domain/shapes/index.js'
import { fullMission } from '../domain/summary.js'
import { validateState } from '../domain/state.js'
import { ATTEMPT_STATE, CHECKPOINT_SOURCES } from '../domain/vocabulary.js'
import { normalizeActor } from '../domain/missions/lifecycle.js'
import { isTowerRole } from '../domain/roles.js'
import {
  CHECKPOINT_NOTE_MAX,
  appendCheckpointEntry,
  isFullSha,
  recordedAttemptTip,
} from '../domain/missions/checkpoints.js'

/** @param {string} message @param {string} [code] @param {any} [options] */
function fail(message, code = 'invalid-argument', options = undefined) {
  throw new TowerToolError(code, message, options)
}

/**
 * The newest attempt record for one mission, or null.
 * @param {any} state
 * @param {string} missionId
 * @returns {any | null}
 */
export function latestAttemptForMission(state, missionId) {
  const attempts = (Array.isArray(state?.attempts) ? state.attempts : []).filter((attempt) => attempt?.missionId === missionId)
  if (attempts.length === 0) return null
  return attempts.reduce((latest, attempt) =>
    Number(attempt.startedAt ?? 0) >= Number(latest.startedAt ?? 0) ? attempt : latest,
  )
}

/**
 * The newest attempt for one roster name, preferring the recorded agent id when
 * an attempt carries one; falls back to the roster-name history for legacy rows.
 * @param {any} state
 * @param {string} missionId
 * @param {string} rosterName
 * @param {string | null | undefined} [agentId]
 * @returns {any | null}
 */
export function latestAttemptForRoster(state, missionId, rosterName, agentId = null) {
  const all = (Array.isArray(state?.attempts) ? state.attempts : []).filter(
    (attempt) => attempt?.missionId === missionId && attempt?.rosterName === rosterName,
  )
  if (all.length === 0) return null
  const matching = typeof agentId === 'string' && agentId.length > 0 ? all.filter((attempt) => attempt.agentId === agentId) : []
  const pool = matching.length > 0 ? matching : all
  return pool.reduce((latest, attempt) =>
    Number(attempt.startedAt ?? 0) >= Number(latest.startedAt ?? 0) ? attempt : latest,
  )
}

/**
 * Open (`started`) attempts for one roster row, newest first.
 * @param {any} state
 * @param {string} missionId
 * @param {string} rosterName
 * @returns {any[]}
 */
export function openAttemptsForRoster(state, missionId, rosterName) {
  return (Array.isArray(state?.attempts) ? state.attempts : [])
    .filter(
      (attempt) =>
        attempt?.state === ATTEMPT_STATE.started && attempt.missionId === missionId && attempt.rosterName === rosterName,
    )
    .sort((left, right) => Number(right.startedAt ?? 0) - Number(left.startedAt ?? 0))
}

/**
 * Resolve the current mission branch tip as a full 40-hex commit that exists in
 * the repository. Never fabricates a sha: any failed read returns a reason.
 * @param {any} tower
 * @param {any} mission
 * @returns {Promise<{ ok: true, tip: string } | { ok: false, reason: string }>}
 */
export async function resolveMissionTip(tower, mission) {
  const branch = mission?.worktree?.branch
  if (typeof branch !== 'string' || branch.length === 0) {
    return { ok: false, reason: 'mission has no recorded branch worktree' }
  }
  let tip = ''
  try {
    tip = String(await tower.branchTip(mission)).trim()
  } catch (error) {
    return { ok: false, reason: `branch ${branch} tip could not be resolved: ${String(error?.message ?? error).slice(0, 200)}` }
  }
  if (!isFullSha(tip)) return { ok: false, reason: `branch ${branch} tip is not a full 40-hex commit` }
  let exists = false
  try {
    exists = (await tower.tryGit(tower.root, ['cat-file', '-e', `${tip}^{commit}`])) !== null
  } catch {
    exists = false
  }
  if (!exists) return { ok: false, reason: `commit ${tip} is not retrievable in this repository` }
  return { ok: true, tip }
}

/**
 * @param {any} tower
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {Promise<boolean>}
 */
export async function safeIsAncestor(tower, ancestor, descendant) {
  if (!isFullSha(ancestor) || !isFullSha(descendant)) return false
  try {
    return (await tower.isAncestor(tower.root, ancestor, descendant)) === true
  } catch {
    return false
  }
}

/**
 * Select the newest structurally valid checkpoint whose tip is a commit that is
 * an ancestor of (or equal to) `recordedTip`. An entry whose tip is missing, is
 * not a commit, or is not an ancestor is skipped and explained in `skipped`;
 * the caller decides whether having no candidate refuses the operation.
 * @param {any} tower
 * @param {{ mission: any, recordedTip: string | null | undefined }} input
 * @returns {Promise<{ checkpoint: any | null, recordedTip: string | null, skipped: Array<{ id: string, reason: string }> }>}
 */
export async function selectValidCheckpoint(tower, { mission, recordedTip }) {
  /** @type {Array<{ id: string, reason: string }>} */
  const skipped = []
  const recorded = typeof recordedTip === 'string' && isFullSha(recordedTip) ? recordedTip : null
  if (recorded === null) return { checkpoint: null, recordedTip: null, skipped }
  let recordedExists = false
  try {
    recordedExists = (await tower.tryGit(tower.root, ['cat-file', '-e', `${recorded}^{commit}`])) !== null
  } catch {
    recordedExists = false
  }
  if (!recordedExists) return { checkpoint: null, recordedTip: null, skipped }
  const checkpoints = Array.isArray(mission?.checkpoints) ? [...mission.checkpoints] : []
  checkpoints.sort((left, right) => Number(right.seq ?? 0) - Number(left.seq ?? 0))
  for (const entry of checkpoints) {
    const id = String(entry?.id ?? 'unknown')
    if (!isFullSha(entry?.tip)) {
      skipped.push({ id, reason: 'tip is not a full 40-hex commit' })
      continue
    }
    let exists = false
    try {
      exists = (await tower.tryGit(tower.root, ['cat-file', '-e', `${entry.tip}^{commit}`])) !== null
    } catch {
      exists = false
    }
    if (!exists) {
      skipped.push({ id, reason: 'tip commit is missing from this repository' })
      continue
    }
    const ancestor = await safeIsAncestor(tower, entry.tip, recorded)
    if (!ancestor) {
      skipped.push({ id, reason: `tip ${entry.tip.slice(0, 12)} is not an ancestor of recorded attempt tip ${recorded.slice(0, 12)}` })
      continue
    }
    return { checkpoint: entry, recordedTip: recorded, skipped }
  }
  return { checkpoint: null, recordedTip: recorded, skipped }
}

/**
 * Resolve one explicit/automatic capture's tip and decide whether the latest
 * attempt's `lastTip` may advance to it (only when the new tip descends from the
 * attempt's previously recorded tip). Lock-free.
 * @param {any} tower
 * @param {string} missionId
 * @returns {Promise<{ missionId: string, tip?: string, advanceAttemptId?: string | null, skipReason?: string }>}
 */
async function prepareCheckpointTip(tower, missionId) {
  try {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) return { missionId, skipReason: `unknown mission "${missionId}"` }
    const shape = shapeFor(mission.kind)
    if (!shape.fields.worktree) {
      return { missionId, skipReason: `mission ${missionId} is a ${shape.kind} mission with no owned branch worktree` }
    }
    const resolved = await resolveMissionTip(tower, mission)
    if (!resolved.ok) return { missionId, skipReason: resolved.reason }
    const latest = latestAttemptForMission(state, missionId)
    let advanceAttemptId = null
    if (latest) {
      const previous = recordedAttemptTip(latest)
      if (previous === null || previous === resolved.tip || (await safeIsAncestor(tower, previous, resolved.tip))) {
        advanceAttemptId = latest.attemptId
      }
    }
    return { missionId, tip: resolved.tip, advanceAttemptId }
  } catch (error) {
    return { missionId, skipReason: String(error?.message ?? error).slice(0, 240) }
  }
}

/**
 * Prepare the lock-free tip read for an automatic `task_done` checkpoint. A
 * failure is carried as `skipReason` so task_done keeps its own behaviour.
 * @param {any} tower
 * @param {string} missionId
 */
export async function prepareAutoCheckpoint(tower, missionId) {
  return prepareCheckpointTip(tower, missionId)
}

/**
 * Append one checkpoint to a mission inside an already-held lock. Does not
 * validate/write; the caller owns revision bump and `writeState`.
 * @param {any} state
 * @param {any} mission
 * @param {{ tip?: string, advanceAttemptId?: string | null, skipReason?: string }} prepared
 * @param {{ note?: unknown, source?: string, at?: number }} [options]
 * @returns {{ entry: any | null, skippedReason: string | null }}
 */
export function appendCheckpointToState(state, mission, prepared, options = {}) {
  if (!prepared || typeof prepared.tip !== 'string' || !isFullSha(prepared.tip)) {
    return { entry: null, skippedReason: prepared?.skipReason ?? 'no valid branch/commit tip is available' }
  }
  const at = Number.isFinite(options.at) ? Number(options.at) : Date.now()
  const latest = latestAttemptForMission(state, mission.id)
  const source = typeof options.source === 'string' && CHECKPOINT_SOURCES.includes(options.source) ? options.source : 'explicit'
  const entry = appendCheckpointEntry(mission, {
    tip: prepared.tip,
    at,
    tasks: mission.tasks,
    note: options.note,
    source,
    attemptId: latest?.attemptId ?? null,
    rosterName: latest?.rosterName ?? null,
  })
  if (latest && prepared.advanceAttemptId && latest.attemptId === prepared.advanceAttemptId) {
    latest.lastTip = entry.tip
  }
  return { entry, skippedReason: null }
}

/**
 * #264 Phase 1: reject the checkpoint field on the bulk form (top-level or on a
 * bulk item) before any mission lookup or write. Direct tower.mission callers
 * get the same refusal as the tool's early validation.
 * @param {any} args
 */
export function assertCheckpointSingleForm(args) {
  if (args?.checkpoint !== undefined && (args.missions !== undefined || args.ids !== undefined)) {
    fail('tower_mission checkpoint is only available on the single-mission form')
  }
  if (Array.isArray(args?.missions) && args.missions.some((item) => item && item.checkpoint !== undefined)) {
    fail('tower_mission checkpoint is only available on the single-mission form')
  }
}

/**
 * Record one tower-only explicit checkpoint through tower_mission. The input is
 * validated before any write: actor must be the tower, the mission must own a
 * branch worktree, the tip must be a retrievable full commit, and the call may
 * not be combined with other updates or the bulk form.
 * @param {any} tower
 * @param {any} input
 */
export async function recordMissionCheckpoint(tower, input) {
  const rawCheckpoint = input?.checkpoint
  const allowed = new Set(['id', 'missionId', 'actor', 'checkpoint', 'repoRoot'])
  const extra = Object.keys(input ?? {}).filter((key) => !allowed.has(key) && input[key] !== undefined)
  if (extra.length > 0) {
    fail(
      `tower_mission checkpoint is one tower-only single-mission action and cannot be combined with other updates (${extra.join(', ')})`,
    )
  }
  if (!rawCheckpoint || typeof rawCheckpoint !== 'object' || Array.isArray(rawCheckpoint)) {
    fail('tower_mission checkpoint must be an object: { note?: string }')
  }
  const checkpointKeys = Object.keys(rawCheckpoint).filter((key) => rawCheckpoint[key] !== undefined)
  const unknownKeys = checkpointKeys.filter((key) => key !== 'note')
  if (unknownKeys.length > 0) fail(`tower_mission checkpoint accepts only note; saw ${unknownKeys.join(', ')}`)
  if (rawCheckpoint.note !== undefined && typeof rawCheckpoint.note !== 'string') {
    fail('tower_mission checkpoint.note must be a string')
  }
  if (typeof rawCheckpoint.note === 'string' && rawCheckpoint.note.length > CHECKPOINT_NOTE_MAX) {
    fail(`tower_mission checkpoint.note must be at most ${CHECKPOINT_NOTE_MAX} characters`)
  }
  const actor = normalizeActor(input.actor) ?? { name: 'tower', role: 'tower' }
  if (!isTowerRole(actor.role)) {
    fail('only the tower can record a checkpoint (tower_mission checkpoint is tower-only)', 'not-authorized')
  }
  const rawId = input.id ?? input.missionId
  const missionId = typeof rawId === 'string' ? rawId.trim() : ''
  if (missionId.length === 0) fail('tower_mission checkpoint requires id')
  const before = await tower.load()
  const observed = before.missions.find((entry) => entry.id === missionId)
  if (!observed) fail(`unknown mission "${missionId}"`, 'mission-not-found')
  const shape = shapeFor(observed.kind)
  if (!shape.fields.worktree) {
    fail(
      `mission ${missionId} is a ${shape.kind} mission and has no owned branch worktree to checkpoint; checkpoints apply to build-shaped missions`,
      'invalid-transition',
      { nextAction: 'record checkpoints only for a mission that owns a branch worktree' },
    )
  }
  const prepared = await prepareCheckpointTip(tower, missionId)
  if (typeof prepared.tip !== 'string') {
    fail(`cannot record a checkpoint for mission ${missionId}: ${prepared.skipReason ?? 'no valid branch/commit tip'}`, 'invalid-transition', {
      nextAction: 'commit work on the mission branch so its tip is a retrievable commit, then retry; or check tower_inspect view:"status" for the mission branch',
      details: { reason: 'no-valid-checkpoint-tip', missionId, tipProblem: prepared.skipReason ?? null, resumable: false },
    })
  }
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) fail(`unknown mission "${missionId}"`, 'mission-not-found')
    if (!shapeFor(mission.kind).fields.worktree) {
      fail(`mission ${missionId} is a ${shapeFor(mission.kind).kind} mission and has no owned branch worktree to checkpoint`, 'invalid-transition')
    }
    const now = Date.now()
    const result = appendCheckpointToState(state, mission, prepared, {
      note: rawCheckpoint.note ?? '',
      source: 'explicit',
      at: now,
    })
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'mission',
      missionId: mission.id,
      text: `checkpoint ${result.entry.id} recorded at ${result.entry.tip.slice(0, 12)} (explicit${result.entry.note ? `: ${result.entry.note.slice(0, 160)}` : ''})`,
    })
    return {
      revision: state.revision,
      mission: fullMission(mission),
      checkpoint: result.entry,
      changed: ['checkpoint'],
    }
  })
}

/**
 * Build the bounded automatic checkpoint note from the applied change list.
 * @param {string[] | undefined} changes
 * @returns {string}
 */
export function taskDoneCheckpointNote(changes) {
  const change = (Array.isArray(changes) ? changes : []).find((entry) => typeof entry === 'string' && entry.startsWith('task_done="'))
  const text = change ? change.slice('task_done="'.length, change.endsWith('"') ? -1 : undefined) : ''
  return (text ? `task done: ${text}` : 'task done').slice(0, CHECKPOINT_NOTE_MAX)
}
