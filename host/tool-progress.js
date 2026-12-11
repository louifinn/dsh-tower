// #309: what a live child has actually done.
//
// The roster could say an agent exists and when it was last seen, not whether
// it was producing anything. The retro behind #309 is the cost of that gap: a
// worker ran for 75 minutes with zero edits, and the only way to notice was a
// manual `git status` in its worktree. This module samples the mission
// worktree — never a session transcript — and records the facts on the roster
// row; the pure verdict lives in `domain/collab/roster.js`, and the
// `tower_inspect` roster view renders it.
//
// The sampler is deliberately cheap and bounded: `stat` on the worktree, one
// `git status`, one `git rev-list --count`, and at most
// `PROGRESS_STAT_LIMIT` file mtimes, each git read carrying
// `PROGRESS_GIT_TIMEOUT_MS`. Any failure marks that one sample unknown; it
// never turns into a zero, because "nothing detected" and "could not look" are
// different facts and only one of them may produce a verdict.
import path from 'node:path'
import { applyRosterProgress, rosterEntryLive } from '../domain/collab/roster.js'
import { isWorkerRole } from '../domain/roles.js'
import { shapeFor } from '../domain/shapes/index.js'
import { validateState } from '../domain/state.js'

/**
 * #309: the reader window. A live child that has written nothing and shown no
 * other sign of life for longer than this is `stalled`. A module constant, not
 * a config key: the configuration surface is pinned and generated, and this is
 * a reader judgement rather than a policy a repository tunes.
 */
export const STALLED_WINDOW_MS = 20 * 60 * 1000

/** Per-read bound for the two bounded git probes (#309). */
export const PROGRESS_GIT_TIMEOUT_MS = 2_000

/** How many changed paths are stat'ed for their newest mtime (#309). */
export const PROGRESS_STAT_LIMIT = 32

/** @typedef {{ known: boolean, at?: number, base?: string, edits?: number, commits?: number, lastWriteAt?: number | null, reason?: string }} ProgressSample */

/** @param {unknown} error @returns {string} */
function describe(error) {
  if (error && typeof error === 'object' && typeof (/** @type {any} */ (error).message) === 'string') {
    return /** @type {any} */ (error).message
  }
  return String(error)
}

/** @param {number | null} at @param {number} now @returns {string} */
export function formatProgressAge(at, now) {
  if (at === null || at === undefined || !Number.isFinite(Number(at))) return 'never'
  const ms = Math.max(0, Number(now) - Number(at))
  if (ms < 60_000) return 'just now'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 120) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}

/**
 * The numbers a stalled verdict is justified by, in one line. The roster view
 * and the transition activity row share it so a reader never sees two
 * different accounts of the same row.
 * @param {{ edits?: number | null, commits?: number | null, lastWriteAt?: number | null, lastEventAt?: number | null }} facts
 * @param {number} now
 * @returns {string}
 */
export function progressNumbersText(facts, now) {
  const edits = Number.isInteger(facts?.edits) && Number(facts?.edits) >= 0 ? String(facts.edits) : 'unknown'
  const commits =
    Number.isInteger(facts?.commits) && Number(facts?.commits) >= 0 ? String(facts.commits) : 'unknown'
  return `edits: ${edits}, commits: ${commits}, last write: ${formatProgressAge(
    facts?.lastWriteAt ?? null,
    now,
  )}, last event: ${formatProgressAge(facts?.lastEventAt ?? null, now)}`
}

/** @param {any} row @param {any} mission @returns {string | null} */
function progressCwd(row, mission) {
  // #309: a survey reads the shared checkout or a detached sandbox — a checkout
  // it does not own, and one whose dirt belongs to other missions. A reviewer's
  // placement is the detached review checkout handed to a preset that has no
  // shell and writes nothing (rolePlacement). Scoring either read-only agent by
  // its writes would call every long review or survey stalled (#309 R272 F1),
  // so only a worker that owns a build/artifact worktree is sampled.
  if (row?.role !== undefined && !isWorkerRole(row.role)) return null
  if (!shapeFor(mission?.kind).fields.worktree) return null
  if (typeof row?.cwd === 'string' && row.cwd.length > 0) return row.cwd
  const worktreePath = mission?.worktree?.path
  return typeof worktreePath === 'string' && worktreePath.length > 0 ? worktreePath : null
}

/**
 * The tip this activation counts commits from (#309 R272 F2).
 *
 * `progressBase` is pinned by the first successful sample of an activation.
 * `null` means a wake restarted the activation: the previous tip is not the new
 * base, so the next sample re-pins it at the real `HEAD` and reports zero
 * commits. `undefined` is a row written before the field existed, whose
 * `spawnTip` is still the tip its activation started from.
 * @param {any} row
 * @returns {string | null}
 */
function progressBase(row) {
  if (row?.progressBase === null) return null
  if (typeof row?.progressBase === 'string' && row.progressBase.length > 0) return row.progressBase
  if (typeof row?.spawnTip === 'string' && row.spawnTip.length > 0) return row.spawnTip
  return null
}

/**
 * The changed paths of one worktree. Prefers the structured reader when the
 * injected vcs has it (the shipped Git adapter does) and falls back to the
 * name-only porcelain read a scripted adapter supports, so a test double that
 * cannot inspect a checkout keeps working.
 * @param {any} tower
 * @param {string} cwd
 * @returns {Promise<string[]>}
 */
async function readChangedPaths(tower, cwd) {
  const options = { timeoutMs: PROGRESS_GIT_TIMEOUT_MS }
  const vcs = tower.deps?.vcs
  if (typeof vcs?.worktreeChanges === 'function') {
    const list = await vcs.worktreeChanges(cwd, options)
    if (!Array.isArray(list)) throw new Error('worktreeChanges returned no list')
    return list.map((entry) => (typeof entry?.path === 'string' ? entry.path : '')).filter(Boolean)
  }
  const status = await tower.tryGit(cwd, ['status', '--porcelain=v1'], options)
  if (status === null) throw new Error('git status failed')
  return String(status)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

/**
 * The newest mtime among the changed paths: the instant the working tree was
 * last written. Bounded by `PROGRESS_STAT_LIMIT`; a path that vanished between
 * the status read and the stat is simply not the last write.
 * @param {any} tower
 * @param {string} cwd
 * @param {string[]} paths
 * @returns {Promise<number | null>}
 */
async function newestWriteAt(tower, cwd, paths) {
  const store = tower.deps?.store
  if (typeof store?.stat !== 'function') return null
  let newest = null
  for (const relative of paths.slice(0, PROGRESS_STAT_LIMIT)) {
    try {
      const info = await store.stat(path.join(cwd, relative))
      const mtime = Number(info?.mtimeMs)
      if (Number.isFinite(mtime) && (newest === null || mtime > newest)) newest = mtime
    } catch {
      // A deleted path (or one the store cannot read) is not a write.
    }
  }
  return newest
}

/**
 * Sample one roster row from its mission worktree.
 *
 * A row with no worktree (a survey reading the shared checkout, a detached
 * sandbox) records nothing: there is no checkout whose progress it owns. A
 * worktree that is missing records nothing as well — the row's history is not
 * overwritten by a checkout that was torn down. Everything else either yields
 * facts or an explicit `known: false` reason.
 * @param {any} tower
 * @param {any} row
 * @param {any} mission
 * @param {number} now
 * @returns {Promise<ProgressSample | null>}
 */
async function sampleRow(tower, row, mission, now) {
  const cwd = progressCwd(row, mission)
  if (cwd === null) return null
  const store = tower.deps?.store
  if (typeof store?.stat !== 'function') return { known: false, reason: 'no store stat port', at: now }
  let info
  try {
    info = await store.stat(cwd)
  } catch {
    // The worktree is gone: record nothing rather than guessing about a row
    // whose checkout no longer exists.
    return null
  }
  if (info && typeof info.isDirectory === 'function' && info.isDirectory() === false) return null
  let base = progressBase(row)
  let paths
  try {
    paths = await readChangedPaths(tower, cwd)
  } catch (error) {
    return { known: false, reason: `git status failed: ${describe(error)}`, at: now }
  }
  let commits = 0
  if (base === null) {
    // #309 R272 F2: the activation restarted (a wake) and no tip is pinned yet,
    // so this sample is the activation's own start: read HEAD, report zero
    // commits, and let the recorder pin `progressBase` to it.
    const head = await tower.tryGit(cwd, ['rev-parse', 'HEAD'], { timeoutMs: PROGRESS_GIT_TIMEOUT_MS })
    if (head === null) return { known: false, reason: 'git rev-parse failed', at: now }
    base = String(head).trim()
    if (base.length === 0) return { known: false, reason: 'git rev-parse returned no tip', at: now }
  } else {
    const counted = await tower.tryGit(cwd, ['rev-list', '--count', `${base}..HEAD`], {
      timeoutMs: PROGRESS_GIT_TIMEOUT_MS,
    })
    if (counted === null) return { known: false, reason: 'git rev-list failed', at: now }
    const parsed = Number.parseInt(String(counted).trim(), 10)
    if (!Number.isInteger(parsed) || parsed < 0) {
      return { known: false, reason: 'git rev-list returned no count', at: now }
    }
    commits = parsed
  }
  const lastWriteAt = paths.length > 0 ? await newestWriteAt(tower, cwd, paths) : null
  return { known: true, at: now, base, edits: paths.length, commits, lastWriteAt }
}

/**
 * Read the progress facts of every live roster row from its worktree.
 *
 * Not a transcript read: the only inputs are the row's own worktree path, two
 * bounded git reads and the file mtimes the store exposes. The returned map is
 * keyed by agent id (falling back to the roster name) and is what
 * `recordRosterProgress` hands to the pure transition rule.
 * @param {any} tower
 * @param {any[]} rows
 * @param {{ now?: number, missions?: any[] }} [input]
 * @returns {Promise<Map<string, ProgressSample>>}
 */
export async function sampleRosterProgress(tower, rows, input = {}) {
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now()
  const missions = Array.isArray(input.missions) ? input.missions : []
  const byId = new Map(missions.map((mission) => [mission?.id, mission]))
  /** @type {Map<string, ProgressSample>} */
  const samples = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const key =
      typeof row?.agentId === 'string' && row.agentId.length > 0
        ? row.agentId
        : typeof row?.name === 'string'
          ? row.name
          : null
    if (key === null) continue
    let sample
    try {
      sample = await sampleRow(tower, row, byId.get(row.missionId), now)
    } catch (error) {
      sample = { known: false, reason: `sample failed: ${describe(error)}`, at: now }
    }
    if (sample) samples.set(key, sample)
  }
  return samples
}

/**
 * Record one tick's progress facts and append exactly one activity row per
 * transition (#309).
 *
 * The sampling runs before the state lock; the lock then re-reads the state,
 * applies the pure rule, and writes only when a fact or the verdict actually
 * moved — an idle child costs one git status per tick and no state write. The
 * `stalled` and `recovered` rows go through the same `appendActivity` path the
 * watchdog sweep uses, so `tower_status` shows the transition in its ordinary
 * activity tail without a special read.
 * @param {any} tower
 * @param {{ now?: number, windowMs?: number, sampler?: (tower: any, rows: any[], input: any) => Promise<Map<string, ProgressSample>> | Record<string, ProgressSample> }} [options]
 * @returns {Promise<{ recorded: boolean, sampled: number, entered: any[], recovered: any[], changed: string[], skipped?: string, failed?: string }>}
 */
export async function recordRosterProgress(tower, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()
  const requested = Number(options.windowMs)
  const windowMs = Number.isFinite(requested) && requested > 0 ? requested : STALLED_WINDOW_MS
  const observed = await tower.load()
  const live = (observed.roster ?? []).filter((row) => rosterEntryLive(row))
  if (live.length === 0) {
    return { recorded: false, sampled: 0, entered: [], recovered: [], changed: [], skipped: 'no-live-workers' }
  }
  const sampler = typeof options.sampler === 'function' ? options.sampler : sampleRosterProgress
  let samples
  try {
    samples = await sampler(tower, live, { now, missions: observed.missions ?? [] })
  } catch (error) {
    return { recorded: false, sampled: 0, entered: [], recovered: [], changed: [], failed: describe(error) }
  }
  const sampled = samples instanceof Map ? samples.size : Object.keys(samples ?? {}).length
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const result = applyRosterProgress(state.roster ?? [], samples, { now, windowMs })
    if (result.recorded) {
      state.revision += 1
      const stamped = new Set(result.changed)
      for (const item of [...result.entered, ...result.recovered]) {
        if (item.name) stamped.add(item.name)
      }
      for (const row of state.roster ?? []) {
        if (stamped.has(row.name)) row.revision = state.revision
      }
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      for (const item of result.entered) {
        await tower.appendActivity({
          at: now,
          type: 'watchdog',
          ...(item.missionId ? { missionId: item.missionId } : {}),
          text: `stalled ${item.name}: ${progressNumbersText(item, now)}`,
        })
      }
      for (const item of result.recovered) {
        await tower.appendActivity({
          at: now,
          type: 'watchdog',
          ...(item.missionId ? { missionId: item.missionId } : {}),
          text: `recovered ${item.name}: ${progressNumbersText(item, now)}`,
        })
      }
    }
    return {
      recorded: result.recorded,
      sampled,
      entered: result.entered,
      recovered: result.recovered,
      changed: result.changed,
    }
  })
}
