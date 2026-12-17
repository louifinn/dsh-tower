// State-file load path: schema-version inspection, migration, and the one
// persisted migration result (#72).
//
// The domain stays pure: `prepareState` classifies, transforms and validates the
// document. This module owns the disk effects, and it persists them only while
// the caller holds the state lock, so a reader can never rewrite a document a
// concurrent writer is about to change. A read-only load still migrates in
// memory; the next locked write persists that migration once.
//
// Ordering mirrors the protocol contract:
//   1. classify the version (a newer document is refused before any write);
//   2. write the pre-migration backup;
//   3. migrate in memory and validate the target schema;
//   4. atomically replace state.json, bump `revision` once, append
//      `state.migrated {from,to}` to the activity log.
// A migration that throws therefore leaves state.json byte-identical.
import { inspectStateVersion, prepareState } from '../domain/state.js'
import { legacySurveyNeedsRead } from '../domain/state/migrations.js'
import { isStateLockHeld, stateLockToken } from './store.js'

// #349: cross-call snapshot cache for declared read-only loads (tower_inspect).
// A read view opens a fresh Tower per call, so the per-call memo in app/read.js
// disappears between calls; the parse + full schema/semantic validation of an
// unchanged state document was paid again for every view. Entries are keyed by
// the state file's stat identity (mtime, ctime, size, inode) and are used only
// when the caller declares the load read-only and non-persisting. A changed
// stamp misses, a parse/validation error deletes the entry, and a migrated or
// non-current document is never stored. Mutations never opt in.
const STATE_SNAPSHOTS = new Map()
const SNAPSHOT_LIMIT = 64
const snapshotStats = { hits: 0, misses: 0, stores: 0, evictions: 0 }

/** @param {any} store @param {string} file */
async function stateStamp(store, file) {
  if (!store || typeof store.stat !== 'function') return null
  try {
    const stat = await store.stat(file)
    if (!stat) return null
    // Rework N372.1: a snapshot is only trusted when the stat carries real
    // filesystem identity. An in-memory/synthetic store that reports only
    // `{mtimeMs: 0}` (or lacks finite positive mtime/ctime/size) can never
    // prove that a rewritten document is a different file, so snapshots are
    // disabled for it and every read parses fresh. Missing or zero identity is
    // not "unchanged"; it is "cannot validate".
    const mtimeMs = stat.mtimeMs
    const ctimeMs = stat.ctimeMs
    const size = stat.size
    if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return null
    if (typeof ctimeMs !== 'number' || !Number.isFinite(ctimeMs) || ctimeMs <= 0) return null
    if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null
    const parts = [mtimeMs, ctimeMs, size, stat.ino, stat.birthtimeMs]
    return parts.map((value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '')).join(':')
  } catch {
    return null
  }
}

function rememberSnapshot(file, stamp, state, version) {
  if (STATE_SNAPSHOTS.has(file)) STATE_SNAPSHOTS.delete(file)
  STATE_SNAPSHOTS.set(file, { stamp, state, version })
  snapshotStats.stores += 1
  while (STATE_SNAPSHOTS.size > SNAPSHOT_LIMIT) {
    const oldest = STATE_SNAPSHOTS.keys().next().value
    if (oldest === undefined) break
    STATE_SNAPSHOTS.delete(oldest)
    snapshotStats.evictions += 1
  }
}

/** Test hook: clear cached read-only snapshots and counters. */
export function __testResetStateSnapshots() {
  STATE_SNAPSHOTS.clear()
  snapshotStats.hits = 0
  snapshotStats.misses = 0
  snapshotStats.stores = 0
  snapshotStats.evictions = 0
}

/** Read-only counters for deterministic snapshot-cache tests. */
export function stateSnapshotStats() {
  return { ...snapshotStats, size: STATE_SNAPSHOTS.size }
}

/**
 * @typedef {object} StateLoadResult
 * @property {import('../types/index.js').TowerState} state
 * @property {ReturnType<typeof inspectStateVersion>} version
 * @property {null | {
 *   from: number, to: number, steps: Array<{ from: number, to: number }>,
 *   persisted: boolean, backupPath: string|null,
 * }} migration
 */

/**
 * Read `paths.state`, migrate it when it is older than this build, and (only
 * while the state lock is held) persist that migration.
 *
 * @param {{
 *   store: any,
 *   paths: any,
 *   now?: number,
 *   persist?: boolean,
 *   readOnly?: boolean,
 *   migrations?: readonly import('../domain/state/migrations.js').StateMigration[],
 *   resolveLegacySurvey?: (rawState: Record<string, any>) => Promise<import('../domain/state/migrations.js').LegacySurveyRead | null>,
 *   activity?: { maxBytes?: number, retention?: number },
 * }} input
 * @returns {Promise<StateLoadResult>}
 */
export async function loadStateFile(input) {
  const { store, paths, migrations } = input
  const now = input.now ?? Date.now()
  const readOnlySnapshot = input.readOnly === true && input.persist !== true
  const stamp = readOnlySnapshot ? await stateStamp(store, paths.state) : null
  if (readOnlySnapshot) {
    const cached = stamp === null ? undefined : STATE_SNAPSHOTS.get(paths.state)
    if (cached !== undefined && cached.stamp === stamp) {
      snapshotStats.hits += 1
      return { state: cached.state, version: cached.version, migration: null }
    }
    snapshotStats.misses += 1
    if (stamp === null) STATE_SNAPSHOTS.delete(paths.state)
  }
  let raw
  let version
  try {
    raw = await store.readJson(paths.state)
    version = inspectStateVersion(raw, paths.state, migrations)
  } catch (error) {
    if (readOnlySnapshot) STATE_SNAPSHOTS.delete(paths.state)
    throw error
  }
  const persist = input.persist ?? isStateLockHeld(paths)
  const backupPath = `${paths.state}.v${String(version.currentVersion ?? 'unknown')}.bak`

  // Backup before the original can change. `prepareState` is pure, so a
  // throwing migration cannot touch state.json whether or not this ran.
  if (persist && version.status === 'migratable') {
    await store.writeJsonAtomic(backupPath, raw, { phase: 'state-backup' })
  }

  // A legacy survey planned but never provisioned recorded no base at all, so
  // the document alone cannot anchor it. Resolve the repository base exactly
  // once, in the same moment as the migration, and hand it to the pure step.
  const legacySurveyRead =
    version.status === 'migratable' && legacySurveyNeedsRead(raw) && typeof input.resolveLegacySurvey === 'function'
      ? await input.resolveLegacySurvey(raw)
      : null

  let prepared
  try {
    prepared = prepareState(raw, paths.state, { migrations, legacySurveyRead })
  } catch (error) {
    if (readOnlySnapshot) STATE_SNAPSHOTS.delete(paths.state)
    throw error
  }
  if (!prepared.changed) {
    if (readOnlySnapshot && stamp !== null && (await stateStamp(store, paths.state)) === stamp) {
      rememberSnapshot(paths.state, stamp, prepared.state, version)
    }
    return { state: prepared.state, version, migration: null }
  }

  if (!persist) {
    return {
      state: prepared.state,
      version,
      migration: {
        from: prepared.from,
        to: prepared.to,
        steps: prepared.migrated,
        persisted: false,
        backupPath: null,
      },
    }
  }

  const baseRevision =
    Number.isInteger(prepared.state.revision) && prepared.state.revision >= 0 ? prepared.state.revision : 0
  const migrated = { ...prepared.state, revision: baseRevision + 1, updatedAt: now }
  const token = stateLockToken(paths)
  if (token) {
    // The token is the one this process acquired in `withLock`; the store
    // refuses the migration if the lock was not actually held (#167).
    await store.writeStateLocked(paths, migrated, token)
  } else {
    // An explicit `persist: true` load outside a lock (a caller-supplied test
    // path). Production loads either hold the lock or stay read-only.
    await store.writeJsonAtomic(paths.state, migrated, { phase: 'state-write' })
  }
  await store.appendJsonl(
    paths.activity,
    {
      at: now,
      type: 'state.migrated',
      from: prepared.from,
      to: prepared.to,
      revision: migrated.revision,
      text: `schema v${prepared.from} -> v${prepared.to}`,
    },
    { ...input.activity, phase: 'activity-append' },
  )
  return {
    state: migrated,
    version,
    migration: {
      from: prepared.from,
      to: prepared.to,
      steps: prepared.migrated,
      persisted: true,
      backupPath,
    },
  }
}
