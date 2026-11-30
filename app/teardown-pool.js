// Bounded worktree-removal batch for `tower_teardown` (#261).
//
// The removal candidates are independent, so this module's batch runs them
// through a fixed four-lane pool instead of a serial loop or an unbounded
// `Promise.all`, and records every success in one state commit. It is split out
// of `app/teardown.js` because that file is already close to the architecture
// gate's 800-line ceiling; this module owns the retry helper both removal paths
// share, the pool, the per-candidate two-phase removal, and the single commit.
//
// Ordering is the contract: `mapBounded` returns results in input order and the
// batch applies decisions in that order, so completion order never reaches a
// caller and the decision list is identical to a serial run.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { observationFrom } from '../domain/integration/liveness.js'
import {
  revalidateTeardownCandidate,
  replaceDecision as setDecision,
  STALE_TEARDOWN as STALE,
  teardownActivityText,
  teardownDirtyDecision,
  teardownRemovedDecision,
} from '../domain/integration/teardown.js'
import { prepareLinkSafeRemoval, settleResidualWorktree } from './reviewCheckout.js'

// #184: retry a transient Windows lock with the bounded pattern used by
// sandbox/review-checkout cleanup; the attempt count is reported, and a
// permanent failure keeps the mission record instead of failing the call.
export const WORKTREE_CLEANUP_ATTEMPTS = 3
export const WORKTREE_RETRY_DELAY_MS = 50

/** The hard ceiling for the removal pool. Raising it needs the docs and the serial-equality test changed together. */
export const TEARDOWN_CONCURRENCY = 4

const TRANSIENT_WORKTREE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
// `adapters/git.js` keeps a spawn error's string code only in the message (a
// numeric exit status becomes `error.code`), so the text is matched as well.
const TRANSIENT_WORKTREE_MESSAGE =
  /EPERM|EBUSY|EACCES|permission denied|access is denied|being used by another process|resource busy/i

/** @param {unknown} error */
export function isTransientWorktreeRemoveError(error) {
  const code = typeof /** @type {any} */ (error)?.code === 'string' ? /** @type {any} */ (error).code.toUpperCase() : ''
  if (TRANSIENT_WORKTREE_CODES.has(code)) return true
  return TRANSIENT_WORKTREE_MESSAGE.test(String(/** @type {any} */ (error)?.message ?? error))
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Remove one worktree checkout with a bounded retry over transient failures.
 * Runs inside the caller's git-lock section. A checkout that disappears between
 * attempts is reported as removed: the retry loop is what released the handle.
 * @param {any} tower
 * @param {string} worktreePath
 * @param {{ dirty?: boolean, attempts?: number, delayMs?: number }} [options]
 * @returns {Promise<{ ok: boolean, attempts: number, repaired?: boolean, error?: string }>}
 */
export async function removeWorktree(tower, worktreePath, options = {}) {
  const attempts = Number.isInteger(options.attempts) && /** @type {number} */ (options.attempts) > 0 ? /** @type {number} */ (options.attempts) : WORKTREE_CLEANUP_ATTEMPTS
  const delayMs = Number.isInteger(options.delayMs) && /** @type {number} */ (options.delayMs) >= 0 ? /** @type {number} */ (options.delayMs) : WORKTREE_RETRY_DELAY_MS
  const args = ['worktree', 'remove', ...(options.dirty ? ['--force'] : []), worktreePath]
  let lastError = null
  let used = 0
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    used = attempt
    try {
      await tower.git(tower.root, args)
      return { ok: true, attempts: used }
    } catch (error) {
      lastError = error
      if (!(await tower.deps.store.exists(worktreePath))) return { ok: true, attempts: used, repaired: true }
      if (!isTransientWorktreeRemoveError(error)) break
      if (attempt < attempts) await delay(delayMs)
    }
  }
  return { ok: false, attempts: used, error: String(/** @type {any} */ (lastError)?.message ?? lastError).slice(0, 400) }
}

/**
 * Map over `items` with at most `limit` workers in flight (never more than
 * `TEARDOWN_CONCURRENCY`). Results keep input order regardless of completion
 * order. Once a worker rejects, no new item starts, the workers already running
 * settle, and the first rejection is rethrown — a failed worker never leaves a
 * sibling running unobserved.
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T, index: number) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
export async function mapBounded(items, limit, worker) {
  const width = Number.isInteger(limit) && limit > 0 ? Math.min(limit, TEARDOWN_CONCURRENCY) : TEARDOWN_CONCURRENCY
  /** @type {any[]} */
  const results = new Array(items.length)
  let next = 0
  /** @type {any} */
  let failure = null
  const lane = async () => {
    while (failure === null) {
      const index = next
      next += 1
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index], index)
      } catch (error) {
        failure ??= error
        throw error
      }
    }
  }
  const lanes = Array.from({ length: Math.min(width, items.length) }, lane)
  const settled = await Promise.allSettled(lanes)
  for (const entry of settled) {
    if (entry.status === 'rejected') throw entry.reason
  }
  return /** @type {R[]} */ (results)
}

/**
 * Short state lock: reject a stale candidate before any git mutation. The batch
 * turns a `stale` phase into one fail-closed error after every worker settles.
 * @param {any} tower
 * @param {{ missionId: string, worktree: any }} candidate
 * @param {number} expectedRevision
 * @param {ReturnType<typeof observationFrom>} observation
 * @param {any} input
 * @returns {Promise<{ phase: 'claimed' } | { phase: 'keep', reason: string } | { phase: 'stale', detail: string }>}
 */
async function claimRemoval(tower, candidate, expectedRevision, observation, input) {
  return tower.withStateLock(async () => {
    const state = await tower.load()
    if (state.revision !== expectedRevision) {
      return {
        phase: 'stale',
        detail: `state revision changed from ${expectedRevision} to ${state.revision} before the removal`,
      }
    }
    const current = revalidateTeardownCandidate(state, candidate, observation)
    return current.ok ? { phase: 'claimed' } : { phase: 'keep', reason: current.reason }
  }, { signal: input.signal, tool: 'tower_teardown', phase: 'state-lock' })
}

/**
 * One fail-closed `stale-base` error. It names every mission whose worktree the
 * batch had already removed physically, because no state write recorded them: a
 * rerun converges those records without touching a changed candidate (#F61).
 * @param {string} detail
 * @param {Array<{ missionId: string }>} removals
 * @returns {TowerToolError}
 */
function staleError(detail, removals) {
  const alreadyRemoved = removals.map((outcome) => outcome.missionId)
  const tail = alreadyRemoved.length === 0
    ? 'No worktree was removed.'
    : `No state was written; these worktrees were already removed and still need recording: ${alreadyRemoved.join(', ')}. Run tower_teardown again to record them.`
  return new TowerToolError('stale-base', `${STALE}: ${detail}. ${tail}`)
}

/**
 * The per-candidate worker: a short claim lock, then the irreversible git work
 * under the git lock after a fresh read proves the candidate is not stale. A
 * candidate failure returns a `keep` outcome instead of throwing, so one broken
 * checkout cannot abort its siblings.
 * @param {any} tower
 * @param {{ missionId: string, worktree: any }} candidate
 * @param {number} expectedRevision
 * @param {ReturnType<typeof observationFrom>} observation
 * @param {any} input
 * @returns {Promise<any>}
 */
async function removeCandidate(tower, candidate, expectedRevision, observation, input) {
  const claim = await claimRemoval(tower, candidate, expectedRevision, observation, input)
  if (claim.phase !== 'claimed') return { missionId: candidate.missionId, ...claim }

  let outcome
  try {
    // Phase 2 (#51): the irreversible git work runs under the git lock, never
    // under the state lock, after a fresh read proves the candidate is not stale.
    outcome = await tower.deps.store.withGitLock(tower.paths, async () => {
      let fresh
      try {
        fresh = await tower.load()
      } catch (error) {
        return { phase: 'stale', detail: String(error?.message ?? error) }
      }
      if (fresh.revision !== expectedRevision) {
        return {
          phase: 'stale',
          detail: `state revision changed from ${expectedRevision} to ${fresh.revision} before the removal`,
        }
      }
      const current = revalidateTeardownCandidate(fresh, candidate, observation)
      if (!current.ok) return { phase: 'skip', reason: current.reason }
      const mission = current.mission
      const worktree = mission.worktree
      if (!worktree) return { phase: 'skip', reason: 'worktree is already gone' }
      // #F61: converge a terminal mission whose checkout is gone, repeating the
      // existence check here where it protects the git mutation.
      let repaired = false
      let attempts = 0
      /** @type {any} */
      let nodeModulesLink = null
      /** @type {any[]} */
      let residuals = []
      if (await tower.deps.store.exists(worktree.path)) {
        let dirty = true
        try {
          dirty = !(await tower.isClean(worktree.path))
        } catch {
          dirty = true
        }
        const dirtyKeep = teardownDirtyDecision(dirty, input.force)
        if (dirtyKeep) return { phase: 'skip', reason: dirtyKeep.reason }
        // #218/F100: unlink the recorded node_modules link before the recursive
        // git removal; keep the checkout while an unrecorded link could be followed.
        const linkPlan = await prepareLinkSafeRemoval(tower, worktree)
        if (linkPlan.blocked) {
          return {
            phase: 'link-kept',
            reason: `no worktree was removed: ${linkPlan.kept.map((kept) => `${kept.name} — ${kept.reason}`).join('; ')}`,
            links: linkPlan.kept,
          }
        }
        nodeModulesLink = linkPlan.link
        const removal = await removeWorktree(tower, worktree.path, { dirty })
        if (!removal.ok) {
          return {
            phase: 'remove-failed',
            attempts: removal.attempts,
            reason: `remove failed after ${removal.attempts} attempt(s): ${removal.error}`,
          }
        }
        attempts = removal.attempts
        const residual = await settleResidualWorktree(tower, worktree.path, worktree)
        residuals = residual.decisions
        if (removal.repaired) {
          // The checkout vanished while the retry waited out a Windows handle.
          repaired = true
          try {
            await tower.git(tower.root, ['worktree', 'prune'])
          } catch {
            // nothing to remove: the directory is gone
          }
        }
      } else {
        // Best-effort prune of a stale registration; the checkout is already
        // gone, so recording the removal is the actual repair.
        repaired = true
        try {
          await tower.git(tower.root, ['worktree', 'remove', '--force', worktree.path])
        } catch {
          // nothing to remove: the directory is gone
        }
      }
      let branchDeleteError = null
      try {
        // Only delete a branch that still exists; a repaired mission may have
        // been deleted with its checkout. `-d` keeps unmerged branches.
        const listed = (await tower.git(tower.root, ['branch', '--list', worktree.branch])).trim()
        if (listed) await tower.git(tower.root, ['branch', '-d', worktree.branch])
      } catch (error) {
        branchDeleteError = String(error?.message ?? error).slice(0, 240)
      }
      return {
        phase: 'removed',
        branch: worktree.branch,
        branchDeleteError,
        repaired,
        attempts,
        ...(nodeModulesLink ? { nodeModulesLink } : {}),
        ...(residuals.length > 0 ? { residuals } : {}),
      }
    }, tower.gitMutexOptions({ phase: 'teardown', signal: input.signal, tool: 'tower_teardown' }))
  } catch (error) {
    // Lock and state-I/O failures are repository-wide, not per-item: rethrow so
    // the outer call fails closed instead of silently keeping one candidate. A
    // plain item failure (an adapter threw before it could report a phase) stays
    // with its own candidate.
    if (error instanceof TowerToolError) throw error
    return {
      missionId: candidate.missionId,
      phase: 'failed',
      reason: `removal failed: ${String(/** @type {any} */ (error)?.message ?? error).slice(0, 400)}`,
    }
  }
  return { missionId: candidate.missionId, ...outcome }
}

/**
 * Record every removed candidate in one short state lock: one revision bump, one
 * full `state.json` write, then one activity line per removal. The revision is
 * revalidated under the lock; if a writer landed while git ran, the batch fails
 * closed instead of clobbering the newer document.
 * @param {any} tower
 * @param {any[]} removals
 * @param {number} expectedRevision
 * @param {any} input
 * @returns {Promise<void>}
 */
async function commitRemovals(tower, removals, expectedRevision, input) {
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== expectedRevision) {
      throw staleError(`state revision changed from ${expectedRevision} to ${state.revision} before the batch commit`, removals)
    }
    const now = Date.now()
    /** @type {Array<{ mission: any, outcome: any }>} */
    const stamped = []
    for (const outcome of removals) {
      const mission = state.missions.find((entry) => entry.id === outcome.missionId)
      if (!mission) continue
      mission.worktreeRemovedAt = now
      mission.updatedAt = now
      if (outcome.branchDeleteError) mission.branchDeleteError = outcome.branchDeleteError
      else delete mission.branchDeleteError
      stamped.push({ mission, outcome })
    }
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    for (const { mission, outcome } of stamped) {
      await tower.appendActivity({
        at: now,
        type: 'teardown',
        missionId: mission.id,
        text: `${teardownActivityText(outcome.branch, outcome.branchDeleteError)}${outcome.repaired ? ' (checkout was already gone)' : ''}`,
      })
    }
  }, { signal: input.signal, tool: 'tower_teardown', phase: 'state-lock' })
}

/**
 * Remove every prepared candidate with a bounded pool, then record the batch in
 * one state commit. Each candidate keeps its own decision object; the decision
 * objects the caller already holds are updated in mission order after the commit
 * succeeds, so a caller sees the same list a serial loop produced.
 *
 * @param {any} tower
 * @param {Array<{ missionId: string, worktree: any, decision: any }>} candidates
 * @param {number} expectedRevision the revision `prepareTeardown` observed
 * @param {any} input
 * @param {{ concurrency?: number }} [options] `concurrency` is the test seam for
 *   the serial-equality proof; production leaves it unset, and `mapBounded`
 *   clamps it to `TEARDOWN_CONCURRENCY`.
 * @returns {Promise<{ removed: string[] }>}
 */
export async function runRemovalBatch(tower, candidates, expectedRevision, input, options = {}) {
  if (candidates.length === 0) return { removed: [] }
  const observation = observationFrom(input)
  const outcomes = await mapBounded(candidates, options.concurrency ?? TEARDOWN_CONCURRENCY, (candidate) =>
    removeCandidate(tower, candidate, expectedRevision, observation, input))

  const removals = outcomes.filter((outcome) => outcome.phase === 'removed')
  const stale = outcomes.find((outcome) => outcome.phase === 'stale')
  if (stale) throw staleError(stale.detail ?? 'candidate became stale', removals)
  if (removals.length > 0) await commitRemovals(tower, removals, expectedRevision, input)

  const removed = []
  for (let index = 0; index < outcomes.length; index += 1) {
    const candidate = candidates[index]
    const outcome = outcomes[index]
    if (outcome.phase === 'removed') {
      removed.push(candidate.missionId)
      setDecision(candidate.decision, {
        ...teardownRemovedDecision(outcome),
        ...(outcome.attempts > 0 ? { attempts: outcome.attempts } : {}),
        ...(outcome.nodeModulesLink ? { nodeModulesLink: outcome.nodeModulesLink } : {}),
        ...(outcome.residuals ? { residuals: outcome.residuals } : {}),
        ...(outcome.repaired
          ? { repaired: true, reason: 'worktree directory was already gone; the removal was recorded' }
          : {}),
      })
      continue
    }
    setDecision(candidate.decision, {
      action: 'keep',
      reason: outcome.reason,
      ...(outcome.links ? { links: outcome.links } : {}),
      ...(Number.isInteger(outcome.attempts) ? { attempts: outcome.attempts } : {}),
    })
  }
  return { removed }
}
