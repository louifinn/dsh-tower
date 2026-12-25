// Disposable detached survey sandboxes (#148 W2).
//
// A `survey.sandbox: 'detached'` survey reads in a detached git worktree with no
// branch. The checkout is disposable: completion, abandon and teardown remove it
// with a bounded retry. Cleanup is advisory — a removal failure leaves the
// recorded path and a visible diagnostic in state, and never fails or corrupts
// the transition that triggered it.
// @ts-check
import { validateState } from '../domain/state.js'
import { removeDisposableWorktree, SANDBOX_CLEANUP_ATTEMPTS, SANDBOX_RETRY_DELAY_MS } from './disposableCleanup.js'

export { SANDBOX_CLEANUP_ATTEMPTS, SANDBOX_RETRY_DELAY_MS }

/**
 * Remove one detached sandbox worktree through the manual, lock-owning path.
 * The physical retry/force/idempotent semantics live in the low-level
 * `removeDisposableWorktree` capability (#405); this wrapper keeps its original
 * behavior by taking the Git lock for each bounded attempt and returns the same
 * diagnostic fields (`ok`, `removed`, `attempts`, `error`) plus `outcome`.
 * @param {any} tower
 * @param {string} sandbox
 * @param {import('./disposableCleanup.js').DisposableRemovalOptions} [options]
 * @returns {Promise<import('./disposableCleanup.js').DisposableWorktreeRemoval>}
 */
export async function removeSandbox(tower, sandbox, options = {}) {
  return removeDisposableWorktree(tower, sandbox, {
    ...options,
    removeStep: async () => {
      await tower.deps.store.withGitLock(
        tower.paths,
        async () => {
          await tower.git(tower.root, ['worktree', 'remove', '--force', sandbox])
        },
        tower.gitMutexOptions({ phase: 'sandbox-cleanup' }),
      )
    },
  })
}

/**
 * Remove a mission's recorded sandbox and persist the outcome under a short
 * state lock. Success clears `mission.sandbox`; failure keeps it and records an
 * actionable `sandboxCleanupError` plus an activity entry, so the tower can see
 * the retained path and retry without the state contradicting the filesystem.
 *
 * Returns null when the mission has no sandbox (or no longer exists).
 * @param {any} tower
 * @param {string} missionId
 * @param {import('./disposableCleanup.js').DisposableRemovalOptions} [options]
 * @returns {Promise<(import('./disposableCleanup.js').DisposableWorktreeRemoval & { path: string }) | null>}
 */
export async function cleanupSandbox(tower, missionId, options = {}) {
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === missionId)
  const sandbox = mission && typeof /** @type {any} */ (mission).sandbox === 'string' ? /** @type {any} */ (mission).sandbox : null
  if (!sandbox) return null
  const removal = await removeSandbox(tower, sandbox, options)
  const now = Date.now()
  await tower.withStateLock(async (_paths, held) => {
    const fresh = await tower.load()
    const current = fresh.missions.find((entry) => entry.id === missionId)
    if (!current || /** @type {any} */ (current).sandbox !== sandbox) return
    const record = /** @type {any} */ (current)
    if (removal.ok) {
      delete record.sandbox
      delete record.sandboxCleanupError
      record.sandboxRemovedAt = now
    } else {
      record.sandboxCleanupError = removal.error
    }
    current.updatedAt = now
    fresh.revision += 1
    fresh.updatedAt = now
    validateState(fresh, tower.paths.state)
    await tower.writeState(fresh, held)
    await tower.appendActivity({
      at: now,
      type: 'sandbox',
      missionId,
      text: removal.ok
        ? `removed detached sandbox at ${sandbox}`
        : `sandbox cleanup failed after ${removal.attempts} attempt(s): ${removal.error}; path retained at ${sandbox} — remove it with "git worktree remove --force ${sandbox}" and call tower_teardown to retry the record`,
    }).catch(() => {})
  })
  return { ...removal, path: sandbox }
}
