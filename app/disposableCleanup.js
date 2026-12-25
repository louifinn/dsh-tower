// Low-level physical cleanup for disposable checkouts (#405).
//
// Survey sandboxes and review checkouts are disposable detached worktrees. This
// module owns their physical removal only: it never acquires the repository Git
// operation right (`withGitLock`), never writes state, and never appends
// activity. The caller must already hold that right (or inject a per-attempt
// `removeStep` from a lock-owning manual wrapper); afterward the caller decides
// how to record the outcome under its own locking and failure policy.
//
// The manual entry points (`removeSandbox`, `cleanupSandbox`,
// `removeReviewCheckout`, `cleanupReviewCheckout`) stay in `./sandbox.js` and
// `./reviewCheckout.js`: they still take the Git/state locks themselves and
// keep their existing success and failure records.
// @ts-check
import path from 'node:path'

/** Bounded cleanup attempts: a transient git lock or busy file is retried. */
export const SANDBOX_CLEANUP_ATTEMPTS = 3
export const SANDBOX_RETRY_DELAY_MS = 50

/**
 * Outcome of one physical disposable-checkout removal:
 * - `removed`: a registered checkout was removed and is confirmed unregistered;
 * - `already-gone`: the path was not a registered worktree (an idempotent no-op,
 *   including a review checkout whose registration was already gone);
 * - `refused`: Git rejected the removal on every bounded attempt (a non-zero
 *   Git exit, for example a locked working tree); `ok` is false and `error` is
 *   the final refusal;
 * - `failed`: removal could not be performed or confirmed for a non-Git reason
 *   (for example a cancellation, timeout, spawn error, or Git reporting success
 *   while the checkout is still present); `ok` is false and `error` is the final
 *   diagnostic.
 * @typedef {'removed' | 'already-gone' | 'refused' | 'failed'} DisposableCleanupOutcome
 */

/**
 * @typedef {object} DisposableRemovalOptions
 * @property {number} [attempts] bounded number of removal attempts (default 3)
 * @property {number} [delayMs] delay between attempts (default 50 ms)
 * @property {() => Promise<void>} [removeStep] optional physical removal step,
 *   retried by this capability. Lock-owning manual wrappers pass a step that
 *   acquires the Git lock for that one attempt; an already-authorized caller
 *   leaves it unset, so the default runs `git worktree remove --force` directly
 *   under the caller's authority.
 */

/**
 * @typedef {object} DisposableWorktreeRemoval
 * @property {boolean} ok whether the path is no longer a live registered checkout
 * @property {boolean} removed whether this call physically removed it
 * @property {number} attempts how many bounded attempts ran
 * @property {DisposableCleanupOutcome} outcome the structured result category
 * @property {string} [error] final diagnostic when `ok` is false (or a review shell step failed)
 */

/**
 * @typedef {DisposableWorktreeRemoval & { emptyDirectoryCheck?: { available: boolean, reason: string } }} DisposableReviewCheckoutRemoval
 */

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Canonicalize one Git registration entry path only (F341-1/F341-2). The
 * removal target itself is deliberately never canonicalized here: a symlink or
 * junction at the target is a redirect, not ownership, and must never turn a
 * raw target P into authorization to force-remove a different registered
 * worktree R. Auto callers pass the already validated canonical real target,
 * which equals this canonical entry spelling on aliased roots; a raw redirect
 * or foreign alias stays different and is treated as unregistered. When the
 * entry path is missing/unreadable or the ownership port is unavailable, the
 * normalized lexical entry path is the honest fallback.
 * @param {any} tower
 * @param {string} entryPath
 * @returns {Promise<string>}
 */
async function entryRegistrationLocationKey(tower, entryPath) {
  const resolved = path.resolve(entryPath)
  const canonicalPath = tower?.deps?.ownership?.canonicalPath
  if (typeof canonicalPath === 'function') {
    try {
      const real = await canonicalPath(resolved)
      if (typeof real === 'string' && real.length > 0 && path.isAbsolute(real)) return path.resolve(real)
    } catch {
      // A vanished or unreadable entry falls back to its normalized spelling.
    }
  }
  return resolved
}

/**
 * A registration read is tri-state: a failed `git worktree list` is not proof
 * that the path is unregistered. Keeping the error lets the caller report a
 * truthful failure instead of an idempotent `already-gone` success. The raw
 * normalized `target` is compared with canonicalized entry locations only
 * (F341-2); targets are never canonicalized through a link redirect.
 * @param {any} tower
 * @param {string} target
 * @returns {Promise<{ known: boolean, registered: boolean, error?: unknown }>}
 */
async function probeRegistration(tower, target) {
  try {
    const entries = await tower.deps.vcs.listWorktrees(tower.root)
    const targetKey = path.resolve(target)
    let registered = false
    for (const entry of entries) {
      if (!entry || !entry.path) continue
      if ((await entryRegistrationLocationKey(tower, entry.path)) === targetKey) {
        registered = true
        break
      }
    }
    return { known: true, registered }
  } catch (error) {
    return { known: false, registered: false, error }
  }
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
  return String(/** @type {{ message?: unknown } | null | undefined} */ (error)?.message ?? error).slice(0, 400)
}

/**
 * Whether the final error is Git itself refusing the command: the adapter's
 * `GitError` with a numeric child exit code, not a timeout, cancellation or
 * non-Git failure. Bounded retry still ran for every attempt; this only labels
 * the exhausted result.
 * @param {unknown} error
 * @returns {boolean}
 */
function gitRefused(error) {
  const candidate = /** @type {{ name?: unknown, code?: unknown, timedOut?: unknown, cancelled?: unknown } | null} */ (error)
  return (
    candidate !== null &&
    typeof candidate === 'object' &&
    candidate.name === 'GitError' &&
    typeof candidate.code === 'number' &&
    candidate.timedOut !== true &&
    candidate.cancelled !== true
  )
}

/**
 * Physically remove one registered disposable worktree (a survey sandbox or a
 * detached review checkout), retrying a bounded number of times with
 * `worktree remove --force`. Never throws.
 *
 * The caller must already hold the repository Git operation right. This
 * function never calls `withGitLock`, writes no state, appends no activity and
 * sets no legacy cleanup-error fields. A path Git no longer registers is treated
 * as already removed, so a half-finished cleanup is an idempotent no-op.
 * @param {any} tower
 * @param {string} target absolute checkout path
 * @param {DisposableRemovalOptions} [options]
 * @returns {Promise<DisposableWorktreeRemoval>}
 */
export async function removeDisposableWorktree(tower, target, options = {}) {
  const attempts = Math.max(1, options.attempts ?? SANDBOX_CLEANUP_ATTEMPTS)
  const delayMs = options.delayMs ?? SANDBOX_RETRY_DELAY_MS
  const removeStep =
    typeof options.removeStep === 'function'
      ? options.removeStep
      : async () => {
          await tower.git(tower.root, ['worktree', 'remove', '--force', target])
        }
  /** @type {unknown} */
  let lastError = null
  /** A real removal failure outranks a later registration-read failure when
   * classifying the exhausted result (for example a Git refusal stays refused). */
  let removalError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const before = await probeRegistration(tower, target)
    if (!before.known) {
      lastError = removalError ?? new Error(`cannot read the Git worktree registration for ${target}: ${errorMessage(before.error)}`)
    } else if (!before.registered) {
      return { ok: true, removed: false, attempts: attempt, outcome: 'already-gone' }
    } else {
      /** @type {unknown} */
      let stepError = null
      try {
        await removeStep()
        // This attempt's removal succeeded. An earlier attempt's refusal must
        // not keep classifying a later, unconfirmed failure as that refusal.
        removalError = null
      } catch (error) {
        stepError = error
        removalError = error
      }

      let exists = null
      /** @type {unknown} */
      let existsError = null
      if (stepError === null) {
        try {
          exists = await tower.deps.store.exists(target)
        } catch (error) {
          existsError = error
        }
      }
      const after = await probeRegistration(tower, target)
      if (!after.known) {
        // A failed list is unprovable: never report an idempotent no-op or a
        // verified removal. Preserve a prior real removal error/classification.
        lastError =
          removalError ??
          new Error(`cannot read the Git worktree registration for ${target} after removal: ${errorMessage(after.error)}`)
      } else if (stepError !== null) {
        if (!after.registered) {
          return { ok: true, removed: false, attempts: attempt, outcome: 'already-gone' }
        }
        lastError = stepError
      } else if (existsError !== null) {
        lastError = existsError
      } else if (!after.registered && exists === false) {
        return { ok: true, removed: true, attempts: attempt, outcome: 'removed' }
      } else if (!after.registered) {
        lastError = new Error(`git unregistered ${target} but its directory still exists after worktree remove`)
      } else {
        lastError = new Error(`git still reports ${target} after worktree remove`)
      }
    }
    if (attempt < attempts && delayMs > 0) await delay(delayMs)
  }
  return {
    ok: false,
    removed: false,
    attempts,
    outcome: gitRefused(lastError) ? 'refused' : 'failed',
    error: errorMessage(lastError ?? 'sandbox cleanup failed'),
  }
}

// #214: directory enumeration and removal are optional StorePort filesystem
// capabilities (ports/store.js). The app layer feature-detects them and reports
// the limitation; a store exposing neither must never be read as "no shells".
export const DIRECTORY_SCAN_UNSUPPORTED = 'the store does not expose directory enumeration'
export const DIRECTORY_REMOVAL_UNSUPPORTED = 'the store does not expose empty-directory removal'

/**
 * Feature-detect the optional directory capabilities. A store may expose
 * neither, only enumeration, or both; each caller names the one it needs.
 * @param {any} store
 * @returns {{ readdir: ((dir: string) => Promise<string[]>) | null, rmdir: ((dir: string) => Promise<void>) | null }}
 */
export function directoryCapabilities(store) {
  return {
    readdir: typeof store?.readdir === 'function' ? (dir) => store.readdir(dir) : null,
    rmdir: typeof store?.rmdir === 'function' ? (dir) => store.rmdir(dir) : null,
  }
}

/**
 * Direct child directory names of `root`, sorted. A missing root has no
 * children; files are skipped so only directories are ever considered. A store
 * without `readdir` returns `available: false` with the reason; callers must
 * report that instead of reading the empty `directories` as "no shells".
 * @param {any} store
 * @param {string} root
 * @returns {Promise<{ available: boolean, reason: string | null, directories: string[] }>}
 */
export async function directChildDirectories(store, root) {
  const { readdir } = directoryCapabilities(store)
  if (!readdir) return { available: false, reason: DIRECTORY_SCAN_UNSUPPORTED, directories: [] }
  const names = await readdir(root)
  const directories = []
  for (const name of names) {
    try {
      const info = await store.stat(path.join(root, name))
      if (info?.isDirectory()) directories.push(name)
    } catch {
      // A child that vanished between the listing and the stat is not a shell.
    }
  }
  return { available: true, reason: null, directories: directories.sort() }
}

/**
 * Whether `dir` holds no entries. `readdir` rather than a cached stat keeps a
 * concurrent checkout from being mistaken for an empty shell. Without the
 * capability the answer is `available: false`, never "empty".
 * @param {any} store
 * @param {string} dir
 * @returns {Promise<{ available: boolean, reason: string | null, empty: boolean }>}
 */
export async function isEmptyDirectory(store, dir) {
  const { readdir } = directoryCapabilities(store)
  if (!readdir) return { available: false, reason: DIRECTORY_SCAN_UNSUPPORTED, empty: false }
  return { available: true, reason: null, empty: (await readdir(dir)).length === 0 }
}

/**
 * Remove one empty directory. A vanished or now-non-empty directory is a benign
 * keep (`ENOENT`/`ENOTEMPTY`/`EEXIST`): the caller re-checks both, and a busy
 * Windows handle is a retryable removal failure. Without the capability nothing
 * is attempted and the result says why.
 * @param {any} store
 * @param {string} dir
 * @returns {Promise<{ ok: boolean, removed: boolean, available: boolean, reason?: string, error?: string }>}
 */
export async function removeEmptyDirectory(store, dir) {
  const { rmdir } = directoryCapabilities(store)
  if (!rmdir) return { ok: false, removed: false, available: false, reason: DIRECTORY_REMOVAL_UNSUPPORTED }
  try {
    await rmdir(dir)
    return { ok: true, removed: true, available: true }
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code ?? '')
    if (code === 'ENOENT' || code === 'ENOTEMPTY' || code === 'EEXIST') {
      return { ok: true, removed: false, available: true }
    }
    return {
      ok: false,
      removed: false,
      available: true,
      error: String(/** @type {any} */ (error)?.message ?? error).slice(0, 240),
    }
  }
}

/**
 * Physically remove one disposable review checkout: the registered detached
 * worktree plus, when Git or an earlier cleanup already unregistered it, an
 * empty directory shell it left behind (#214). The caller must already hold the
 * repository Git operation right; this function never acquires it and writes no
 * state, activity or legacy cleanup-error fields.
 *
 * Advisory and bounded exactly like the manual wrapper: a failed removal is
 * returned, not thrown; a non-empty or uninspectable shell is kept with its
 * reason; a store without directory capabilities reports the limitation instead
 * of claiming the cleanup finished.
 * @param {any} tower
 * @param {string} checkout
 * @param {DisposableRemovalOptions} [options]
 * @returns {Promise<DisposableReviewCheckoutRemoval>}
 */
export async function removeDisposableReviewCheckout(tower, checkout, options = {}) {
  const removal = await removeDisposableWorktree(tower, checkout, options)
  // #214: git can unregister the checkout and delete its contents while the
  // directory itself survives (a handle, or a cleanup that stopped at the
  // `git worktree remove` step). The registration is already gone, so no
  // `git worktree list` row makes this shell visible; remove it here while the
  // roster row still names it. A non-empty directory is left to the operator.
  if (!removal.ok) return removal
  let inspection
  try {
    inspection = await isEmptyDirectory(tower.deps.store, checkout)
  } catch {
    return removal
  }
  // A store without directory enumeration cannot tell whether the shell is
  // empty. Report the limitation rather than claim the cleanup finished.
  if (!inspection.available) {
    return { ...removal, emptyDirectoryCheck: { available: false, reason: String(inspection.reason) } }
  }
  if (!inspection.empty) return removal
  const cleaned = await removeEmptyDirectory(tower.deps.store, checkout)
  if (!cleaned.available) {
    return { ...removal, emptyDirectoryCheck: { available: false, reason: String(cleaned.reason) } }
  }
  if (!cleaned.ok) return { ...removal, error: cleaned.error }
  const removed = removal.removed || cleaned.removed
  return { ...removal, removed, ...(removed ? { outcome: /** @type {DisposableCleanupOutcome} */ ('removed') } : {}) }
}
