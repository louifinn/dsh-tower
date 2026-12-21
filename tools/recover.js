// tower_recover: explicit stale state-lock / commit-mutex diagnostics and repair.
import path from 'node:path'
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { RecoverInput } from '../domain/contracts/tool-inputs/index.js'
import {
  RECOVERY_ACTION,
  RECOVERY_CONFIRM,
  RECOVERY_CONFIRM_WORKSPACE_LOCK,
  ROLE,
} from '../domain/vocabulary.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'
import { assertNotCancelled, isCancelled } from '../host/tool-deadline.js'

/**
 * The lock fields a caller can act on, without the raw record or token. An
 * unreadable record is reported, not hidden (#F71 R1): `null` told the operator
 * there was no lock while every mutation kept failing on it.
 * @param {{ record: any, alive?: boolean | null, path?: string, error?: string } | null} lock
 * @param {{ ageMs?: number | null, heartbeatAgeMs?: number | null, staleAfterMs?: number | null, stale?: boolean | null }} timing
 */
function publicLock(lock, timing) {
  if (!lock?.record) {
    return lock?.error ? { unreadable: true, path: lock.path ?? null, error: lock.error } : null
  }
  return {
    pid: lock.record.pid ?? null,
    startedAt: lock.record.startedAt ?? lock.record.since ?? null,
    at: lock.record.at ?? null,
    alive: lock.alive ?? null,
    ageMs: timing.ageMs ?? null,
    heartbeatAgeMs: timing.heartbeatAgeMs ?? null,
    staleAfterMs: timing.staleAfterMs ?? null,
    stale: timing.stale ?? null,
  }
}

/**
 * A unique backup name: the timestamp keeps recoveries sortable and the
 * monotonically increasing process clock makes two recoveries in the same
 * millisecond distinct (POSIX rename would overwrite, Windows would fail). The
 * name stays numeric, which is the shape the existing recovery tests pin.
 * @param {string} file
 */
function backupName(file) {
  return `${file}.recovered-${Date.now()}${process.hrtime.bigint()}`
}

/** The injected workspace-lock capability and its common dir (absent when the embedder has none). */
function workspaceTarget(tower) {
  const capability = tower?.deps?.workspaceLock
  if (!capability || typeof capability.status !== 'function') return null
  const dir = tower?.commonDir ?? (tower?.paths?.dir ? path.dirname(tower.paths.dir) : null)
  return typeof dir === 'string' && dir.length > 0 ? { capability, commonDir: dir } : null
}

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, readStateLock: any, lockTiming: any }} deps
 */
export function registerRecoverTool(ctx, deps) {
  const { define, actorFor, requireTowerActor, readStateLock, lockTiming } = deps
  define(ctx, Object.assign({
    name: 'tower_recover',
    description:
      'Recover the state lock, commit mutex and workspace lock. status reports owner/age/heartbeat/staleness/path/bytes or unreadable record. clear-stale-lock (confirm:CLEAR_STALE_LOCK) and clear-workspace-lock (confirm:CLEAR_WORKSPACE_LOCK) rename a dead or unreadable record to a backup, never delete.',
    parameters: RecoverInput,
    // #259/F297-1: status only reads lock diagnostics; clearing actions repair locks themselves.
    readOnly: (args) => args.action === RECOVERY_ACTION.status,
    output: output(SCHEMAS.recover),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'recover Tower state')
      const now = Date.now()
      const lock = await readStateLock(tower.paths, { now })
      const timing = lockTiming(lock.record, { now })
      const stateLock = publicLock(lock, timing)
      const stateUnreadable = Boolean(lock.error)
      // #F71: the commit mutex is an optional store capability (an in-memory
      // store has no second writer); both reads use the declared optional
      // methods so the port-call guard sees the capability.
      const commit =
        typeof tower.deps?.store?.readStateCommitLock === 'function'
          ? await tower.deps?.store?.readStateCommitLock(tower.paths, { now })
          : null
      const commitTiming = commit ?? timing
      const commitUnreadable = Boolean(commit?.error)
      const commitLock = commit?.record
        ? { ...publicLock(commit, commitTiming), token: commit.record.token ?? null, kind: commit.record.kind ?? null }
        : publicLock(commit, commitTiming)
      const workspace = workspaceTarget(tower)
      if (args.action === RECOVERY_ACTION.status) {
        const workspaceLock = workspace ? await workspace.capability.status(workspace.commonDir, { now, sessionId: actor.agentId, agentId: actor.agentId }) : null
        return { ok: true, action: RECOVERY_ACTION.status, stateLock, commitLock, workspaceLock, cleared: false }
      }
      if (args.action === RECOVERY_ACTION.clearWorkspaceLock) {
        if (args.confirm !== RECOVERY_CONFIRM_WORKSPACE_LOCK) throw new TowerToolError('invalid-argument', 'clear-workspace-lock requires confirm:"CLEAR_WORKSPACE_LOCK"')
        if (isCancelled(exec?.signal)) assertNotCancelled(exec.signal, { tool: 'lock.clearWorkspace', phase: 'recovery' })
        if (!workspace) throw new TowerToolError('invalid-argument', 'the workspace lock is not configured in this embedder; no workspace-lock record to recover')
        const cleared = await workspace.capability.clear(workspace.commonDir, { force: args.force === true, now })
        return { ok: true, action: RECOVERY_ACTION.clearWorkspaceLock, stateLock: null, commitLock: null, ...cleared }
      }
      if (args.confirm !== RECOVERY_CONFIRM) {
        throw new TowerToolError('invalid-argument', 'clear-stale-lock requires confirm:"CLEAR_STALE_LOCK"')
      }
      if (isCancelled(exec?.signal)) assertNotCancelled(exec.signal, { tool: 'lock.clearStale', phase: 'recovery' })
      if (!lock.record && !stateUnreadable && !commit?.record && !commitUnreadable) {
        return {
          ok: true, action: RECOVERY_ACTION.clearStaleLock, stateLock: null, commitLock: null,
          cleared: false, backup: null, commitBackup: null, forced: false,
        }
      }
      const forced = args.force === true
      // Validate every live record before moving anything: a partial repair is worse than a refusal.
      if (lock.record && lock.alive !== false && !forced) {
        // A live PID is not proof of a live writer (#92): report the heartbeat and require force.
        throw new TowerToolError(
          'state-locked',
          `state lock pid ${lock.record.pid ?? ROLE.unknown} is still alive (last heartbeat ${timing.heartbeatAgeMs ?? 'unknown'}ms ago, stale after ${timing.staleAfterMs}ms); pass force:true with confirm:"CLEAR_STALE_LOCK" to move it to a backup after confirming no writer is active`,
        )
      }
      if (commit?.record && commit.alive !== false && !forced) {
        throw new TowerToolError(
          'state-locked',
          `the state commit mutex is still held by pid ${commit.record.pid ?? ROLE.unknown} (token ${commit.record.token ?? 'missing'}, held for ${commitTiming.ageMs ?? 'unknown'}ms); a live commit holder is never reclaimed automatically because it may be between the last state check and its rename; pass force:true with confirm:"CLEAR_STALE_LOCK" to move the record to a backup after confirming no writer is active`,
        )
      }
      // An unreadable state lock is a record too: without force nothing moves; with force it is renamed after the commit mutex, never deleted.
      if (stateUnreadable && !forced) {
        throw new TowerToolError(
          'state-locked',
          `the state lock at ${lock.path} exists but could not be read (${lock.error}); every mutation keeps failing on it; pass force:true with confirm:"CLEAR_STALE_LOCK" to rename the unreadable record to a backup after confirming no writer is active`,
          {
            retryable: false,
            nextAction:
              'confirm no Tower writer is active, then run tower_recover clear-stale-lock force:true with confirm:"CLEAR_STALE_LOCK"; the unreadable record is renamed to a backup, never deleted',
            details: { reason: 'state-lock-unreadable', lockPath: lock.path, error: lock.error, forced: false },
          },
        )
      }
      // Recovery reads above are async; never begin moving a lock after a
      // turn/VM abort was observed. Re-check immediately before each writer.
      if (isCancelled(exec?.signal)) assertNotCancelled(exec.signal, { tool: 'lock.clearStale', phase: 'recovery' })
      // Recover the commit mutex first: if it refuses, the writer fence has not moved and both records stay visible for the next recovery.
      let commitBackup = null
      if (commit?.record || commitUnreadable) {
        if (typeof tower.deps?.store?.clearStateCommitLock !== 'function') {
          throw new TowerToolError(
            'state-locked',
            `the store cannot move the ${commitUnreadable ? 'unreadable ' : ''}commit mutex at ${commit.path}; confirm no writer is active and remove that file by hand`,
          )
        }
        // expectedRaw closes the read→rename gap for a parsed record.
        const cleared = await tower.deps?.store?.clearStateCommitLock(tower.paths, {
          force: forced,
          now,
          ...(typeof commit.raw === 'string' ? { expectedRaw: commit.raw } : {}),
        })
        commitBackup = cleared.backup ?? null
      }
      // Always rename, never unlink: the recovered bytes stay auditable. The
      // plain port primitive is used because `renameWithRetry` has temp-file
      // semantics and unlinks its source on a terminal failure.
      let backup = null
      if (lock.record || stateUnreadable) {
        if (isCancelled(exec?.signal)) assertNotCancelled(exec.signal, { tool: 'lock.clearStale', phase: 'recovery' })
        backup = backupName(tower.paths.lock)
        try {
          await tower.deps.store.rename(tower.paths.lock, backup)
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            throw new TowerToolError(
              'state-locked',
              `the state lock at ${tower.paths.lock} could not be moved to ${backup} (${error?.message ?? error}); the commit mutex may already be cleared`,
              {
                retryable: true,
                nextAction: `inspect ${tower.paths.lock} and ${backup}, then retry tower_recover`,
                details: {
                  reason: 'state-lock-move-failed',
                  lockPath: tower.paths.lock,
                  backup,
                  commitBackup,
                  error: String(error?.message ?? error),
                },
              },
            )
          }
          // Released between the read and the rename: nothing is left to move.
          backup = null
        }
      }
      return {
        ok: true,
        action: RECOVERY_ACTION.clearStaleLock,
        stateLock,
        commitLock,
        cleared: backup !== null || commitBackup !== null,
        backup,
        commitBackup,
        forced,
      }
    },
  // Lock self-repair must observe and move the dead lock itself, before any implicit reclamation.
  }, { skipReconcile: true }))
}
