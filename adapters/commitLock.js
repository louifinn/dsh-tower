// The short-lived commit mutex that fences the serialise→rename→read-back
// window of one state commit (#F24, #228).
//
// It lives in its own adapter module because it is the one lock in the store
// that is a *durable write* in its own right: it is created and released around
// the state rename, so a full disk has to report it with the same catalogued
// shape as the state write itself instead of a bare errno. The lock kernel
// (`./lock.js`) keeps its raw contract; the translation to `state-io-failed`
// lives here, one layer up (#228).
import crypto from 'node:crypto'
import path from 'node:path'

import { TowerToolError } from '../domain/errors.js'
import { acquireLock, lockRecord, lockTiming, processAlive, readLock, releaseLock } from './lock.js'
import { appendJsonl, translateStateIo } from './persistence.js'
import { fs, fsp } from './store-fs.js'

/**
 * Wait budget for the commit mutex. The holder's critical section is one
 * temp-file write plus one rename (milliseconds), so a waiter that cannot get
 * the mutex in this window is told to retry rather than being allowed to wait
 * out the whole state-lock timeout.
 */
const COMMIT_LOCK_TIMEOUT_MS = 2000
const COMMIT_LOCK_POLL_MS = 10

/**
 * #459: how long a non-record `state.commit.lock` must be untouched before the
 * next state mutation may reap it automatically. The mutex covers one rename
 * (milliseconds), so 5 s is far beyond any live write yet lets a new session
 * recover promptly after a Host restart. Like the workspace-lock torn grace
 * (F87) this compares the file's wall-clock mtime, never an injected `now`, so
 * a test clock cannot make a live write look ancient.
 */
export const COMMIT_LOCK_TORN_GRACE_MS = 5000

/**
 * True when the raw commit-mutex bytes cannot be a lock record at all: empty,
 * whitespace only, a JSON parse error, or a non-object JSON value. A parseable
 * object is never torn, whatever its PID says; a record with a missing or live
 * PID is an unprovable/live holder and is never auto-reclaimed.
 * @param {string | null} text
 */
export function isTornCommitLockBytes(text) {
  if (typeof text !== 'string') return false
  if (text.trim() === '') return true
  try {
    const parsed = JSON.parse(text)
    return !parsed || typeof parsed !== 'object' || Array.isArray(parsed)
  } catch {
    return true
  }
}

/** Best-effort PID prefix in torn bytes, for the "no matching live process" check. */
function tornRecordPid(raw) {
  if (typeof raw !== 'string') return null
  const match = /"pid"\s*:\s*(-?\d+)/.exec(raw)
  if (!match) return null
  const value = Number(match[1])
  return Number.isInteger(value) && value > 0 ? value : null
}

/** File facts used by diagnostics and by the recovery CAS. */
async function commitLockFileFacts(lockPath) {
  try {
    const stat = await fsp.stat(lockPath)
    return {
      exists: true,
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
      mtime: new Date(stat.mtimeMs).toISOString(),
      error: null,
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, bytes: null, mtimeMs: null, mtime: null, error: null }
    return {
      exists: true,
      bytes: null,
      mtimeMs: null,
      mtime: null,
      error: String(error?.message ?? error),
    }
  }
}

function fileFactsText(facts) {
  const bytes = facts?.bytes === null || facts?.bytes === undefined ? 'unknown bytes' : `${facts.bytes} bytes`
  const when = facts?.mtime ? `mtime ${facts.mtime}` : 'mtime unknown'
  return `${bytes}, ${when}`
}

/** The exact operator recovery call named by every commit-mutex refusal. */
export const COMMIT_LOCK_RECOVERY_CALL = 'tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })'

/**
 * The fresh state lock this session holds, as the proof that no other Tower
 * writer can be inside the commit window. The caller passes the token issued by
 * `withLock`; the on-disk record must still carry that token for this PID, so a
 * forced takeover that moved our record aside invalidates the proof.
 * @param {{ lock: string }} paths
 * @param {string | null} token
 * @param {object} options
 */
async function heldStateLockProof(paths, token, options = {}) {
  if (typeof token !== 'string' || token.length === 0) return null
  const state = await readLock(paths.lock, options)
  if ('error' in state || !state.record) return null
  if (state.record.token !== token) return null
  if (Number(state.record.pid) !== process.pid) return null
  if (state.alive !== true) return null
  const since = Number(state.record.since ?? state.record.at)
  if (!Number.isFinite(since)) return null
  return { token, pid: process.pid, since }
}

/**
 * #459: automatically reap a torn/unreadable `state.commit.lock` left behind by
 * a stopped Host. The record is moved to a `.recovered-<timestamp><tick>`
 * backup (never deleted) and one operator-visible `lock-recovered` activity row
 * is appended. Returns `{ recovered: false, reason }` without touching the
 * filesystem whenever any proof condition is missing:
 *
 *   1. this process holds the repository state lock: the on-disk record carries
 *      the caller's `stateLockToken` for this PID (lock order makes a commit
 *      holder also hold the state lock, so we cannot be inside its window);
 *   2. the commit record is torn/unreadable bytes, not a parseable lock record
 *      (a complete record is handled only by the kernel's dead-PID proof and a
 *      live/unprovable record is never auto-reclaimed);
 *   3. no PID recoverable from the torn bytes is alive;
 *   4. the record's wall-clock mtime is at least the torn grace old and predates
 *      the state lock acquisition (`since`), so it cannot be a half-written
 *      record created while this session held the lock;
 *   5. the bytes and mtime are re-checked immediately before the rename, so a
 *      newer record is never moved.
 *
 * @param {{ dir: string, lock: string, activity?: string, commitLock?: string }} paths
 * @param {{ stateLockToken?: string | null, commitLockTornGraceMs?: number, now?: number | (() => number) }} [options]
 */
export async function recoverTornCommitLock(paths, options = {}) {
  const lockPath = commitLockPath(paths)
  const rawGrace = Number(options.commitLockTornGraceMs ?? COMMIT_LOCK_TORN_GRACE_MS)
  const graceMs = Number.isFinite(rawGrace) && rawGrace >= 0 ? rawGrace : COMMIT_LOCK_TORN_GRACE_MS
  const base = {
    recovered: false,
    lockPath,
    reason: null,
    backup: null,
    bytes: null,
    mtime: null,
    mtimeMs: null,
    graceMs,
    automatic: true,
    holderPid: null,
  }
  const facts = await commitLockFileFacts(lockPath)
  if (!facts.exists) return { ...base, reason: 'missing' }
  if (facts.bytes === null) return { ...base, reason: 'unreadable-file', error: facts.error }
  const withFacts = { ...base, bytes: facts.bytes, mtime: facts.mtime, mtimeMs: facts.mtimeMs }
  let raw
  try {
    raw = await fsp.readFile(lockPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ...withFacts, reason: 'missing' }
    return { ...withFacts, reason: 'unreadable-file', error: String(error?.message ?? error) }
  }
  if (!isTornCommitLockBytes(raw)) return { ...withFacts, reason: 'not-torn' }
  const proof = await heldStateLockProof(paths, options.stateLockToken ?? null, options)
  if (!proof) return { ...withFacts, reason: 'no-state-lock-proof' }
  const pid = tornRecordPid(raw)
  if (pid !== null && processAlive(pid) === true) {
    return { ...withFacts, reason: 'holder-alive', holderPid: pid }
  }
  const ageMs = Date.now() - facts.mtimeMs
  if (!Number.isFinite(ageMs) || ageMs < graceMs) {
    return { ...withFacts, reason: 'torn-fresh', ageMs: Number.isFinite(ageMs) ? ageMs : null }
  }
  if (facts.mtimeMs > proof.since) {
    return { ...withFacts, reason: 'newer-than-state-lock', ageMs }
  }
  // Byte + mtime CAS right before the move: never move a record that changed
  // after it was classified, and re-prove the state lock is still ours.
  let recheckStat
  let recheckRaw
  try {
    recheckStat = await fsp.stat(lockPath)
    recheckRaw = await fsp.readFile(lockPath, 'utf8')
  } catch (error) {
    return { ...withFacts, reason: error?.code === 'ENOENT' ? 'missing' : 'changed' }
  }
  if (recheckRaw !== raw || recheckStat.size !== facts.bytes || Number(recheckStat.mtimeMs) !== Number(facts.mtimeMs)) {
    return { ...withFacts, reason: 'changed' }
  }
  if (!(await heldStateLockProof(paths, options.stateLockToken ?? null, options))) {
    return { ...withFacts, reason: 'no-state-lock-proof' }
  }
  const backup = `${lockPath}.recovered-${Date.now()}${process.hrtime.bigint()}`
  const pendingPath = pendingAuditPath(lockPath)
  const at = Date.now()
  const activityFile = paths.activity ?? path.join(paths.dir, 'activity.jsonl')
  const row = {
    at,
    type: 'lock-recovered',
    lockPath,
    backup,
    bytes: facts.bytes,
    mtime: facts.mtime,
    automatic: true,
    pid,
    text:
      `recovered torn state commit mutex at ${lockPath} (${facts.bytes} bytes, mtime ${facts.mtime}); ` +
      `preserved as ${backup}; proof: state lock pid ${proof.pid} (token ${proof.token}) held by this session ` +
      `and record older than the ${graceMs}ms commit grace`,
  }
  // #459 R1: the operator-visible audit row is made durable *with* the move.
  // The row is written first as a pending intent beside the backup, so a crash
  // or a failed append after the rename can never lose it: the next state
  // mutation flushes the intent (see `flushPendingCommitLockAudit`) before it
  // may commit anything. If the intent itself cannot be written, nothing is
  // moved and the recovery is declined (the torn record stays in place, so the
  // mutation fails closed on the ordinary busy refusal).
  try {
    await fsp.writeFile(pendingPath, JSON.stringify({ version: 1, lockPath, backup, bytes: facts.bytes, mtime: facts.mtime, activityFile, row }), {
      encoding: 'utf8',
      flag: 'wx',
    })
  } catch (error) {
    if (error?.code !== 'EEXIST') await fsp.unlink(pendingPath).catch(() => {})
    return {
      ...withFacts,
      reason: error?.code === 'EEXIST' ? 'audit-pending-exists' : 'audit-pending-failed',
      error: String(error?.message ?? error),
    }
  }
  try {
    await fsp.rename(lockPath, backup)
  } catch (error) {
    await fsp.unlink(pendingPath).catch(() => {})
    if (error?.code === 'ENOENT') return { ...withFacts, reason: 'missing' }
    return { ...withFacts, reason: 'move-failed', error: String(error?.message ?? error) }
  }
  const moved = await fsp.readFile(backup, 'utf8').catch(() => null)
  if (moved !== raw) {
    // The record changed while it was being moved: put the newer bytes back
    // with an exclusive create and fail closed, leaving the backup auditable.
    let restored = false
    try {
      await fsp.copyFile(backup, lockPath, fs.constants.COPYFILE_EXCL)
      restored = true
      await fsp.unlink(backup).catch(() => {})
    } catch {
      // A newer writer owns the path; the moved bytes stay at `backup`.
    }
    await fsp.unlink(pendingPath).catch(() => {})
    return {
      ...withFacts,
      recovered: false,
      reason: 'changed',
      backup: restored ? null : backup,
    }
  }
  try {
    await appendJsonl(activityFile, row, { phase: 'commit-lock-recovery' })
  } catch (error) {
    // Never downgrade a post-rename append failure: the backup and the pending
    // audit intent stay on disk, and the mutation fails closed. The next state
    // mutation flushes the pending row before it commits anything.
    throw commitLockAuditPendingError({ error, lockPath, backup, pendingPath, activityFile, bytes: facts.bytes, mtime: facts.mtime })
  }
  await fsp.unlink(pendingPath).catch(() => {})
  return {
    ...withFacts,
    recovered: true,
    reason: 'recovered',
    backup,
    ageMs,
    holderPid: pid,
    proof: { pid: proof.pid, token: proof.token, stateLockSince: proof.since },
  }
}

/** Sidecar holding the lock-recovered activity row until it is appended. */
function pendingAuditPath(lockPath) {
  return `${lockPath}.audit-pending.json`
}

/**
 * #459 R1: the catalogued refusal for a recovery whose mutex was moved to
 * `backup` but whose operator-visible `lock-recovered` activity row could not
 * be appended. It is always a thrown error: the mutation must not land until
 * the pending row is durable in the activity log.
 */
function commitLockAuditPendingError({ error, lockPath, backup, pendingPath, activityFile, bytes, mtime }) {
  const reason = String(error?.message ?? error)
  return new TowerToolError(
    'state-io-failed',
    `the torn state commit mutex at ${lockPath} was moved to ${backup}, but its operator-visible lock-recovered activity row could not be appended to ${activityFile} (${reason}); the state mutation was refused before any document was written, the backup is preserved and the audit row is pending at ${pendingPath}`,
    {
      cause: error,
      retryable: true,
      nextAction: `retry the same mutation: before committing anything, Tower appends the pending lock-recovered row from ${pendingPath} to ${activityFile} and keeps ${backup} as the auditable backup; if the activity path stays unwritable, free space or fix its permissions first`,
      details: {
        reason: 'commit-lock-recovery-audit-pending',
        phase: 'commit-lock-recovery',
        lockPath,
        backup,
        pendingAuditPath: pendingPath,
        activityFile,
        bytes: bytes ?? null,
        mtime: mtime ?? null,
        code: error?.code ?? null,
        stateWritten: false,
        pending: true,
      },
    },
  )
}

/**
 * #459 R1: append a `lock-recovered` activity row left pending by an earlier
 * automatic recovery and remove the intent. `acquireCommitLock` calls this
 * before it does anything else, so a mutation whose recovery moved the torn
 * mutex aside can never commit without the operator-visible row: if the append
 * still fails, the error is thrown and the mutation fails closed.
 *
 * A pending intent whose backup no longer exists records a move that never
 * happened (crash between writing the intent and the rename, or a restore);
 * it is dropped without inventing a row, and normal recovery classifies the
 * mutex again.
 *
 * @param {{ dir: string, lock: string, activity?: string, commitLock?: string }} paths
 * @returns {Promise<object | null>} the appended row, or null when nothing was pending
 */
export async function flushPendingCommitLockAudit(paths) {
  const lockPath = commitLockPath(paths)
  const pendingPath = pendingAuditPath(lockPath)
  let text
  try {
    text = await fsp.readFile(pendingPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new TowerToolError(
      'state-io-failed',
      `cannot read the pending lock-recovered audit at ${pendingPath} (${String(error?.message ?? error)}); no state mutation was attempted and any recovered backup is preserved`,
      {
        cause: error,
        retryable: true,
        nextAction: `inspect ${pendingPath} and ${lockPath}.recovered-* backups, fix the filesystem error, then retry the mutation`,
        details: { reason: 'commit-lock-recovery-audit-unreadable', phase: 'commit-lock-recovery', lockPath, pendingAuditPath: pendingPath, code: error?.code ?? null },
      },
    )
  }
  const corrupt = (detail) =>
    new TowerToolError(
      'state-io-failed',
      `the pending lock-recovered audit at ${pendingPath} is unusable (${detail}); refusing to commit state until it is inspected`,
      {
        retryable: false,
        nextAction: `inspect ${pendingPath} (it should hold the lock-recovered activity row and the .recovered- backup path for ${lockPath}); preserve the backup and report the interrupted recovery`,
        details: { reason: 'commit-lock-recovery-audit-corrupt', phase: 'commit-lock-recovery', lockPath, pendingAuditPath: pendingPath },
      },
    )
  let pending
  try {
    pending = JSON.parse(text)
  } catch (error) {
    throw corrupt(`not valid JSON: ${String(error?.message ?? error)}`)
  }
  const row = pending?.row
  const backup = typeof pending?.backup === 'string' && pending.backup.length > 0 ? pending.backup : null
  if (!backup || !row || row.type !== 'lock-recovered' || row.backup !== backup || row.lockPath !== lockPath) {
    throw corrupt('missing the lock-recovered row, backup path or lock path')
  }
  const activityFile =
    typeof pending.activityFile === 'string' && pending.activityFile.length > 0
      ? pending.activityFile
      : paths.activity ?? path.join(paths.dir, 'activity.jsonl')
  try {
    await fsp.stat(backup)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // The move never happened: discard the intent and let normal recovery
      // classify the mutex again.
      await fsp.unlink(pendingPath).catch(() => {})
      return null
    }
    throw new TowerToolError(
      'state-io-failed',
      `cannot inspect ${backup} for the pending lock-recovered audit at ${pendingPath} (${String(error?.message ?? error)}); refusing to commit state`,
      {
        cause: error,
        retryable: true,
        nextAction: `inspect ${backup} and ${pendingPath}, fix the filesystem error, then retry the mutation`,
        details: { reason: 'commit-lock-recovery-audit-unreadable', phase: 'commit-lock-recovery', lockPath, backup, pendingAuditPath: pendingPath, code: error?.code ?? null },
      },
    )
  }
  try {
    await appendJsonl(activityFile, row, { phase: 'commit-lock-recovery' })
  } catch (error) {
    throw commitLockAuditPendingError({ error, lockPath, backup, pendingPath, activityFile, bytes: pending.bytes, mtime: pending.mtime })
  }
  await fsp.unlink(pendingPath).catch(() => {})
  return row
}

/** The commit-mutex path for `paths`; older paths objects may not carry it. */
export function commitLockPath(paths) {
  return paths.commitLock ?? path.join(paths.dir, 'state.commit.lock')
}

/**
 * The short-lived commit mutex that fences the serialise→rename→read-back
 * window of one state commit (#F24). It lives next to `state.json` and is
 * derived from `paths.dir` rather than stored on `paths`, so adding the fence
 * did not widen the `pathsFor` contract every store implementation mirrors.
 *
 * @param {{ dir: string, commitLock?: string }} paths
 * @returns {string}
 */
export function stateCommitLockPath(paths) {
  return commitLockPath(paths)
}

/**
 * #228: a create that failed after it landed the record's name must not leave a
 * record behind. `writeFile` with `flag:'wx'` creates the file and then writes
 * the payload, so a full or failing volume can fail the second step and leave
 * an empty or partial record that the next writer would report forever as
 * `state-commit-busy`. Only bytes that cannot belong to a live holder are
 * removed: an unreadable or empty record, or a record carrying *this* attempt's
 * token. A readable record with a foreign token is never touched — the fixed
 * lock order says its holder also holds the state lock, so it is a real
 * (possibly operator-recovered) holder. A missing path is already clean.
 *
 * @param {string} lockPath
 * @param {string} token
 * @returns {Promise<boolean>} true when this call removed the record
 */
async function removePartialCommitRecord(lockPath, token) {
  const current = await fsp.readFile(lockPath, 'utf8').catch(() => null)
  if (current === null) return false
  let removable
  try {
    removable = JSON.parse(current)?.token === token
  } catch {
    // Empty or torn: the exclusive create can only have left this from our own
    // failed attempt (a complete record is written by one `writeFile` call).
    removable = true
  }
  if (!removable) return false
  await fsp.unlink(lockPath).catch(() => {})
  return true
}

/**
 * Acquire the short-lived commit mutex that fences one state commit.
 *
 * Lock order is fixed: the state lock is taken first and the commit mutex only
 * while it is held (see `writeStateLocked`). Nothing may take the commit mutex
 * without the state lock, and nothing holding the commit mutex may wait for
 * the state lock; that ordering is what makes a deadlock impossible.
 *
 * Reclaim follows the same contract as every other lock in this kernel: a
 * record is moved aside only when its PID is provably dead. A live holder
 * (even a silent one) is never stolen, so an operator's forced recovery of the
 * *state* lock cannot hand a second writer this mutex while its holder is
 * still committing. The record needs no heartbeat: it is held for a single
 * rename, and a waiter's timeout surfaces the holder's PID/token instead.
 *
 * #228: the create is a durable write like every other seam. The kernel keeps
 * its raw contract (it rethrows a create failure unchanged), so the translation
 * lives here: a full disk reports one catalogued `state-io-failed` naming this
 * path and the `state-commit-lock` phase instead of a bare errno that becomes
 * `tool-internal`. `commitLockCreate`/`commitLockSleep` are the matching test
 * seams, forwarded to the kernel's `create`/`createSleep`.
 *
 * #459: before waiting, a torn/unreadable leftover is reaped automatically when
 * `recoverTornCommitLock` proves the previous writer is gone (the caller passes
 * the held state-lock token as `stateLockToken`). The reaping moves the bytes
 * to a `.recovered-<timestamp>` backup and appends one `lock-recovered`
 * activity row. When proof is unavailable the refusal names the lock path,
 * bytes and mtime, the exact `tower.lock.clearStale` recovery call, and why
 * automatic recovery declined.
 *
 * @param {{ state: string, lock: string, dir: string, commitLock?: string }} paths
 * @param {{ commitLockTimeoutMs?: number, commitLockPollMs?: number, now?: number | (() => number), commitLockCreate?: Function, commitLockSleep?: Function, stateLockToken?: string, commitLockTornGraceMs?: number }} [options]
 * @returns {Promise<{ lockPath: string, token: string }>}
 */
export async function acquireCommitLock(paths, options = {}) {
  const lockPath = commitLockPath(paths)
  const timeoutMs = Number(options.commitLockTimeoutMs ?? COMMIT_LOCK_TIMEOUT_MS)
  const pollMs = Number(options.commitLockPollMs ?? COMMIT_LOCK_POLL_MS)
  const token = crypto.randomUUID()
  const stateLockToken = typeof options.stateLockToken === 'string' && options.stateLockToken.length > 0 ? options.stateLockToken : null
  const attemptAcquire = () =>
    acquireLock(lockPath, {
      ...(typeof options.commitLockCreate === 'function' ? { create: options.commitLockCreate } : {}),
      ...(typeof options.commitLockSleep === 'function' ? { createSleep: options.commitLockSleep } : {}),
      token,
      record: lockRecord(token, { kind: 'state-commit' }, options),
      timeoutMs,
      pollMs,
      heartbeat: false,
      now: options.now,
    })
  const tryRecover = async () => {
    if (stateLockToken === null) return null
    try {
      return await recoverTornCommitLock(paths, { ...options, stateLockToken })
    } catch (error) {
      // #459 R1: a failed recovery is never downgraded into a reason the
      // mutation can ignore. In particular a post-rename activity-append
      // failure keeps the backup and the pending audit intent and must stop
      // this mutation until the row is recorded.
      if (error instanceof TowerToolError) throw error
      throw new TowerToolError(
        'state-io-failed',
        `automatic recovery of the torn state commit mutex at ${lockPath} failed before the mutation could proceed: ${String(error?.message ?? error)}; no state document was written`,
        {
          cause: error,
          retryable: true,
          nextAction: `retry the mutation; if it keeps failing, confirm no Tower writer is active and inspect ${lockPath} and ${pendingAuditPath(lockPath)}, or run ${COMMIT_LOCK_RECOVERY_CALL} inside tower_script`,
          details: { reason: 'commit-lock-recovery-error', phase: 'commit-lock-recovery', lockPath, pendingAuditPath: pendingAuditPath(lockPath), graceMs: COMMIT_LOCK_TORN_GRACE_MS },
        },
      )
    }
  }
  // #459 R1: a previous automatic recovery that moved the torn mutex aside but
  // could not append its operator-visible row left a pending audit intent. It
  // is flushed before anything else, so no mutation can land without the row;
  // if the append still fails, this throws and the mutation fails closed.
  await flushPendingCommitLockAudit(paths)
  // #459: reap a provable torn leftover before waiting on it. A complete record
  // (live or dead PID) is left to the kernel's normal liveness proof.
  /** @type {any} */
  let autoRecovery = await tryRecover()
  let held
  try {
    held = await attemptAcquire()
  } catch (error) {
    // Before the translation: a create that wrote part of the record and then
    // failed must not turn into a wedge the next writer reports.
    await removePartialCommitRecord(lockPath, token)
    throw translateStateIo(error, {
      path: lockPath,
      phase: 'state-commit-lock',
      action: 'create the Tower state commit mutex',
      note: 'the state document was not modified',
    })
  }
  if (held) return { lockPath, token }
  // A record that only became old enough during the wait is still recoverable
  // under the same proof; try once more before reporting the wedge.
  if (!autoRecovery?.recovered) {
    autoRecovery = await tryRecover()
    if (autoRecovery?.recovered) {
      try {
        held = await attemptAcquire()
      } catch (error) {
        await removePartialCommitRecord(lockPath, token)
        throw translateStateIo(error, {
          path: lockPath,
          phase: 'state-commit-lock',
          action: 'create the Tower state commit mutex',
          note: 'the state document was not modified',
        })
      }
      if (held) return { lockPath, token }
    }
  }
  const owner = await readLock(lockPath, options)
  const ownerError = 'error' in owner ? owner.error : null
  const facts = await commitLockFileFacts(lockPath)
  const timing = owner.record ? owner.timing ?? lockTiming(owner.record, options) : null
  const torn = typeof owner.raw === 'string' ? isTornCommitLockBytes(owner.raw) : Boolean(ownerError)
  const holder = owner.record
    ? `held by pid ${owner.record.pid ?? 'unknown'} for ${formatSeconds(timing?.ageMs)} (token ${owner.record.token ?? 'missing'})`
    : ownerError
      ? `unreadable: its bytes are not a complete lock record (${ownerError})`
      : 'the holder released it before it could be inspected'
  const refusalReason = autoRecovery && !autoRecovery.recovered && autoRecovery.reason !== 'missing' && autoRecovery.reason !== 'not-torn'
    ? `; automatic recovery not permitted (${autoRecovery.reason}${Number.isFinite(autoRecovery.graceMs) ? `, torn grace ${autoRecovery.graceMs}ms` : ''})`
    : ''
  throw new TowerToolError(
    'state-locked',
    `refusing to write ${paths.state}: another writer is committing tower state (the commit mutex at ${lockPath} is ${holder}; ${fileFactsText(facts)}${refusalReason}); the commit window is short, so retry`,
    {
      retryable: true,
      nextAction: `retry the mutation; if it keeps failing, confirm no Tower writer is active and run ${COMMIT_LOCK_RECOVERY_CALL} inside tower_script (or tower_recover clear-stale-lock with force:true and confirm:"CLEAR_STALE_LOCK") to move ${lockPath} to a backup`,
      details: {
        reason: 'state-commit-busy',
        lockPath,
        stateLockPath: paths.lock,
        bytes: facts.bytes ?? null,
        mtime: facts.mtime ?? null,
        mtimeMs: facts.mtimeMs ?? null,
        unreadable: torn || Boolean(ownerError),
        holderPid: owner.record?.pid ?? null,
        holderToken: owner.record?.token ?? null,
        heldMs: timing?.ageMs ?? null,
        waitMs: timeoutMs,
        recovery: COMMIT_LOCK_RECOVERY_CALL,
        autoRecovery: autoRecovery
          ? {
              attempted: true,
              recovered: autoRecovery.recovered === true,
              reason: autoRecovery.reason ?? null,
              graceMs: autoRecovery.graceMs ?? null,
              bytes: autoRecovery.bytes ?? null,
              mtime: autoRecovery.mtime ?? null,
              holderPid: autoRecovery.holderPid ?? null,
              error: autoRecovery.error ?? null,
            }
          : { attempted: false, recovered: false, reason: 'no-state-lock-proof' },
      },
    },
  )
}

/**
 * Release the commit mutex with the token CAS, so a record replaced by another
 * writer is never removed. It runs in a `finally`: an exception or a timeout
 * below the write must not leave the mutex behind.
 *
 * #228: the release renames the record to a quarantine and reads it back, so it
 * is a durable write too. A raw refusal here is translated, and the wording has
 * to be true for the situation the caller is in: this runs *after* the state
 * document may already have landed, so it must never borrow the "the previous
 * document is unchanged" note. `landed` says which of the two situations
 * applies; the catalogued error keeps `details.phase: 'state-commit-lock'` and
 * carries `details.released: false` plus the record path the next writer will
 * trip over.
 *
 * @param {{ lockPath: string, token: string } | null} commit
 * @param {{ landed?: boolean }} [options]
 */
export async function releaseCommitLock(commit, options = {}) {
  if (!commit) return
  try {
    await releaseLock(commit.lockPath, commit.token)
  } catch (error) {
    const translated = translateStateIo(error, {
      path: commit.lockPath,
      phase: 'state-commit-lock',
      action: 'release the Tower state commit mutex',
      note:
        options.landed === true
          ? `the state document was written, but the commit mutex could not be released, so the next writer reports state-commit-busy until ${commit.lockPath} is removed`
          : 'the state document was not written, and the commit mutex could not be released',
    })
    if (translated instanceof TowerToolError && translated.code === 'state-io-failed') {
      translated.details = { ...translated.details, released: false }
    }
    throw translated
  }
}

/**
 * Inspect the leftover commit mutex without touching it (#F71, #459).
 *
 * A normal waiter never needs this: `acquireCommitLock` reclaims a provably
 * dead PID on EEXIST and, since #459, automatically reaps a torn/unreadable
 * leftover once the held state lock and record age prove the previous writer is
 * gone. The record is reported here (with its `bytes`/`mtime`/`mtimeMs` file
 * facts) so `tower_recover` and `tower_inspect` can explain why a state write
 * fails with `state-commit-busy` instead of leaving an operator to delete a
 * file by hand.
 *
 * @param {{ dir: string, commitLock?: string }} paths
 * @param {{ now?: number | (() => number) }} [options]
 */
export async function readStateCommitLock(paths, options = {}) {
  const lockPath = commitLockPath(paths)
  const lock = await readLock(lockPath, options)
  const facts = await commitLockFileFacts(lockPath)
  return {
    ...lock,
    bytes: facts.bytes,
    mtime: facts.mtime,
    mtimeMs: facts.mtimeMs,
    ...(facts.error ? { statError: facts.error } : {}),
  }
}

function formatSeconds(ms) {
  if (!Number.isFinite(ms)) return 'an unknown time'
  return `${Math.max(0, Math.round(ms / 1000))} s`
}
