// #408: automatic cleanup executor for merged recorded main worktrees (A/B).
//
// One round is a sequence of independent candidates chosen by the SAME pure
// plan as the read-only `cleanup` view (`domain/integration/cleanup-plan.js`).
// Only a proven live merged A worktree (`action:"remove"`) or a proven missing
// merged B record (`action:"reconcile"`) is executed; every keep, disabled,
// non-merged or unavailable row is untouched.
//
// Lock order and authority:
//  1. A cheap read-only plan shortlist runs outside every lock. No candidate ->
//     no lock, no write, no activity.
//  2. Per candidate, the repository Git operation right (`withGitLock`) is
//     taken alone. While held, persisted state, Git worktree
//     registration/HEAD/cleanliness and filesystem location are re-read fresh
//     (the effective `worktrees.autoCleanup` settings are snapshotted ONCE at
//     round start and reused under the lock), then the pure plan must STILL
//     choose `remove`/`reconcile` with `eligible`. Only then is the #405
//     lock-free physical helper called (`removeDisposableWorktree`); it never
//     acquires a lock itself. Safe `git branch -d` is the only branch command
//     (never `-D`). A config change during the debounce window or an in-flight
//     round applies to the next normal round, never mid-round.
//  3. The Git lock is released before a short state lock is taken. Under it the
//     original record's ownership is rechecked against fresh persisted state
//     (`cleanupWorktreeRecordOwnership`) so a new reservation/owner is never
//     overwritten, the existing fields are updated, state is validated and
//     committed, and one success activity row is appended best-effort after the
//     commit.
//
// Physical removal failure writes no state (so it cannot self-trigger) and
// appends exactly one `failed` activity row; pure keeps append nothing. If a
// physical deletion succeeds but the state commit cannot land (or the process
// stops between them), no removal stamp exists and the next normal trigger
// reclassifies the vanished directory as category B and reconciles it without
// deleting anything again.
// @ts-check
import path from 'node:path'
import { validateState } from '../domain/state.js'
import { CLEANUP_PLAN_REASONS, cleanupWorktreeRecordOwnership } from '../domain/integration/cleanup-plan.js'
import {
  CLEANUP_FAILURE_REASONS,
  buildCleanupActivity,
} from '../domain/integration/cleanup-activity.js'
import { removeDisposableWorktree } from './disposableCleanup.js'
import {
  cleanupAdvisoryFailureReason,
  cleanupSettings,
  gatherCleanupPlan,
  reservedCleanupKeys,
} from './cleanupFacts.js'
import { pathKey } from './reviewCheckout.js'
import { teardownWorktreeRoot } from './teardown.js'

/** Git/state lock phase labels used by lock diagnostics. */
export const AUTO_CLEANUP_PHASE = 'auto-cleanup'
/** Tool label recorded on lock waits; the runtime is internal, not a model tool. */
export const AUTO_CLEANUP_TOOL = 'auto-cleanup'

/** @param {unknown} error @returns {string} */
function errorText(error) {
  return String(/** @type {{ message?: unknown } | null} */ (error)?.message ?? error).slice(0, 400)
}

/** @param {any} log @param {string} message @param {unknown} [error] */
function logWarn(log, message, error) {
  try {
    if (log && typeof log.warn === 'function') log.warn(error === undefined ? message : `${message}: ${errorText(error)}`)
  } catch {
    // A logger never changes cleanup safety or outcome.
  }
}

/** @param {any} log @param {string} message */
function logDebug(log, message) {
  try {
    if (log && typeof log.debug === 'function') log.debug(message)
  } catch {
    // best effort
  }
}

/**
 * Force a fresh parse of persisted state. A stale in-memory memo is never
 * evidence under Git authority; the second candidate in a round must see the
 * first candidate's committed outcome.
 * @param {any} tower
 */
async function loadFreshState(tower) {
  tower.stateCache = null
  return tower.load({ persist: false })
}

/**
 * Read fresh registration, filesystem and Git facts and ask the pure plan.
 * Never acquires a lock or writes anything; callers either hold only the Git
 * operation right or are doing a read-only shortlist outside every lock.
 * @param {any} tower
 * @param {any} state
 * @param {any} settings
 * @param {{ signal?: any, timeoutMs?: number }} options
 */
async function readFreshPlan(tower, state, settings, options) {
  const root = teardownWorktreeRoot(tower)
  const vcs = tower.deps?.vcs
  let registeredInput
  if (!vcs || typeof vcs.listWorktrees !== 'function') {
    registeredInput = { available: false, reason: CLEANUP_PLAN_REASONS.gitUnavailable, entries: [] }
  } else {
    try {
      const entries = await vcs.listWorktrees(tower.root, options)
      registeredInput = { available: true, reason: null, entries }
    } catch (error) {
      const reason = cleanupAdvisoryFailureReason(error, options?.signal ?? null)
      registeredInput = { available: false, reason, entries: [] }
    }
  }
  return gatherCleanupPlan({
    tower,
    state,
    settings,
    root,
    signal: options?.signal ?? null,
    options,
    vcs,
    registeredInput,
  })
}

/**
 * Delete the recorded mission branch only through safe `git branch -d`
 * (never `-D`). An absent branch needs no deletion and is reported deleted; a
 * refusal or Git failure keeps the branch and returns the bounded raw error.
 * Runs inside the caller's Git operation right.
 * @param {any} tower
 * @param {string} branch
 * @returns {Promise<{ name: string, outcome: 'deleted' | 'retained', error?: string }>}
 */
async function deleteBranchSafely(tower, branch) {
  try {
    // Only delete a branch that still exists; a prior repair may already have
    // removed it. `-d` keeps unmerged branches.
    const listed = (await tower.git(tower.root, ['branch', '--list', branch])).trim()
    if (listed) await tower.git(tower.root, ['branch', '-d', branch])
    return { name: branch, outcome: 'deleted' }
  } catch (error) {
    return { name: branch, outcome: 'retained', error: errorText(error).slice(0, 240) }
  }
}

/** @param {any} tower @param {any} row @param {any} log */
async function appendCleanupActivityBestEffort(tower, row, log) {
  try {
    await tower.appendActivity(row)
    return true
  } catch (error) {
    logWarn(log, 'cleanup activity append failed', error)
    return false
  }
}

/**
 * Commit a successful A removal or B reconciliation under the state lock,
 * rechecking record ownership against fresh persisted state after the physical
 * change already ran. Returns `{ committed:false, reason }` without writing
 * when disposed, when the original record no longer owns its path/branch, when
 * a new reservation/claim took the target, or when the state write itself fails.
 * Success activity is appended best-effort only after the state write landed.
 * @param {any} tower
 * @param {{ missionId: string, path: string, branch: string, targetKey: string, root: string, canonicalRoot: string | null }} capture
 * @param {'removed' | 'reconciled'} outcome
 * @param {number} at
 * @param {{ name: string, outcome: 'deleted' | 'retained', error?: string }} branch
 * @param {{ disposed: () => boolean, signal?: any, log?: any }} context
 */
async function commitCleanupSuccess(tower, capture, outcome, at, branch, context) {
  const aborted = () => context.disposed() || context.signal?.aborted === true
  if (aborted()) return { committed: false, reason: 'disposed' }
  try {
    return await tower.withStateLock(async (_paths, held) => {
      if (aborted()) return { committed: false, reason: 'disposed' }
      const fresh = await loadFreshState(tower)
      if (aborted()) return { committed: false, reason: 'disposed' }
      const reservedKeys = reservedCleanupKeys(fresh, capture.root, capture.canonicalRoot)
      const ownership = cleanupWorktreeRecordOwnership({
        state: fresh,
        missionId: capture.missionId,
        expectedPath: capture.path,
        expectedBranch: capture.branch,
        targetKey: capture.targetKey,
        root: capture.root,
        canonicalRoot: capture.canonicalRoot,
        reservedKeys,
      })
      if (!ownership.ok) {
        logDebug(context.log, `auto-cleanup left ${capture.missionId} unstamped: ${ownership.reason}`)
        return { committed: false, reason: ownership.reason }
      }
      if (aborted()) return { committed: false, reason: 'disposed' }
      const mission = ownership.mission
      mission.worktreeRemovedAt = at
      mission.updatedAt = at
      if (branch.outcome === 'deleted') delete mission.branchDeleteError
      else mission.branchDeleteError = branch.error
      fresh.revision = (Number(fresh.revision) || 0) + 1
      fresh.updatedAt = at
      validateState(fresh, tower.paths.state)
      try {
        // writeStateWithClosures invokes the cleanup runtime hook after the
        // durable commit; because this round is running, that only flags the
        // bounded queued rerun and never starts concurrent work.
        await tower.writeState(fresh, held)
      } catch (error) {
        // State is the authority: no stamp, no success event. The next normal
        // trigger reclassifies the vanished directory as B and reconciles it.
        logWarn(context.log, `auto-cleanup state commit failed for ${capture.missionId}`, error)
        return { committed: false, reason: 'state-write-failed', error: errorText(error) }
      }
      const branchLabel = branch.outcome === 'retained' ? `${branch.name} retained` : `${branch.name} deleted`
      const text = outcome === 'removed'
        ? `auto-cleanup removed merged worktree ${capture.missionId} at ${capture.path} (branch ${branchLabel})`
        : `auto-cleanup reconciled merged worktree ${capture.missionId} (directory already gone) at ${capture.path} (branch ${branchLabel})`
      const row = buildCleanupActivity({
        at,
        text,
        category: 'worktree',
        missionId: capture.missionId,
        path: capture.path,
        outcome,
        branch,
      })
      await appendCleanupActivityBestEffort(tower, row, context.log)
      return { committed: true }
    }, { signal: context.signal ?? undefined, tool: AUTO_CLEANUP_TOOL, phase: 'state-lock' })
  } catch (error) {
    // Lock acquisition, validation or an unexpected store error: never write a
    // partial success and never let it escape as an unhandled rejection.
    logWarn(context.log, `auto-cleanup state commit failed for ${capture.missionId}`, error)
    return { committed: false, reason: 'state-lock-failed', error: errorText(error) }
  }
}

/**
 * Execute one shortlisted candidate. The Git phase and state phase never hold
 * both locks. Every failure is returned truthfully; a failed candidate does not
 * stop later candidates because the caller continues its loop.
 * @param {any} tower
 * @param {{ category: string, missionId: string, path: string | null, action: string, reason: string }} candidate
 * @param {{ settings: any, now: () => number, disposed: () => boolean, signal?: any, probeOptions: any, removalOptions: any, log?: any }} context
 */
async function executeCandidate(tower, candidate, context) {
  const { settings, now, disposed, signal, probeOptions, removalOptions, log } = context
  /** @type {any} */
  let phaseResult
  try {
    phaseResult = await tower.deps.store.withGitLock(tower.paths, async () => {
      if (disposed() || signal?.aborted === true) return { phase: 'aborted' }
      const fresh = await loadFreshState(tower)
      const evidence = await readFreshPlan(tower, fresh, settings, probeOptions)
      if (disposed() || signal?.aborted === true) return { phase: 'aborted' }
      const decision = evidence.plan.decisions.find(
        (entry) => entry.missionId === candidate.missionId && entry.path === candidate.path,
      )
      if (
        !decision ||
        (decision.action !== 'remove' && decision.action !== 'reconcile') ||
        decision.reason !== CLEANUP_PLAN_REASONS.eligible
      ) {
        return { phase: 'kept', reason: decision?.reason ?? 'no-longer-recorded' }
      }
      const mission = Array.isArray(fresh.missions) ? fresh.missions.find((entry) => entry?.id === candidate.missionId) : null
      const worktree = mission?.worktree
      if (!worktree || typeof worktree.branch !== 'string' || worktree.branch.trim().length === 0) {
        return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
      }
      const observation = evidence.observations?.[candidate.missionId]
      const target = decision.action === 'remove'
        ? observation?.location?.canonicalPath
        : observation?.location?.expectedCanonicalPath
      const targetKey = pathKey(typeof target === 'string' && target.length > 0 ? target : worktree.path)
      const capture = {
        missionId: candidate.missionId,
        path: /** @type {string} */ (decision.path),
        targetPath: path.resolve(/** @type {string} */ (decision.path)),
        branch: worktree.branch,
        targetKey,
        root: evidence.root,
        canonicalRoot: evidence.canonicalRoot,
      }
      if (decision.action === 'reconcile') {
        // Category B: proven absent directory, valid record/root/ownership and
        // available catalog evidence. No reconstruction, no registration
        // mutation; only safe branch deletion is attempted.
        const branch = await deleteBranchSafely(tower, capture.branch)
        return { phase: 'reconciled', capture, branch }
      }
      // Category A: the verified clean registered live worktree at the merge
      // tip. Invoke the #405 lock-free physical helper under this Git right.
      const removal = await removeDisposableWorktree(tower, capture.targetPath, removalOptions)
      if (!(removal.ok && removal.removed && removal.outcome === 'removed')) {
        return { phase: 'removal-failed', capture, removal }
      }
      const branch = await deleteBranchSafely(tower, capture.branch)
      return { phase: 'removed', capture, branch, removal }
    }, tower.gitMutexOptions({ phase: AUTO_CLEANUP_PHASE, signal: signal ?? undefined, tool: AUTO_CLEANUP_TOOL }))
  } catch (error) {
    // Lock/Git-authority errors are repository-wide for this attempt: never
    // write state or activity, let the runtime log it and keep the timer chain
    // alive for later normal triggers.
    logWarn(log, `auto-cleanup Git phase failed for ${candidate.missionId}`, error)
    return { missionId: candidate.missionId, path: candidate.path, outcome: 'error', error: errorText(error) }
  }
  if (disposed() || signal?.aborted === true || phaseResult?.phase === 'aborted') {
    return { missionId: candidate.missionId, path: candidate.path, outcome: phaseResult?.phase ?? 'aborted' }
  }
  if (phaseResult.phase === 'kept') {
    return { missionId: candidate.missionId, path: candidate.path, outcome: 'kept', reason: phaseResult.reason }
  }
  if (phaseResult.phase === 'removal-failed') {
    const removal = phaseResult.removal
    const capture = phaseResult.capture
    const refused = removal.outcome === 'refused'
    const alreadyGone = removal.outcome === 'already-gone'
    const reason = refused
      ? CLEANUP_FAILURE_REASONS.removalRefused
      : alreadyGone
        ? CLEANUP_FAILURE_REASONS.removalAlreadyGone
        : CLEANUP_FAILURE_REASONS.removalFailed
    const error = alreadyGone
      ? 'the worktree was already gone before automatic cleanup could remove it'
      : (typeof removal.error === 'string' && removal.error.length > 0 ? removal.error : 'the worktree removal did not complete')
    const at = now()
    const row = buildCleanupActivity({
      at,
      text: `auto-cleanup failed to remove merged worktree ${capture.missionId} at ${capture.path}: ${reason}`,
      category: 'worktree',
      missionId: capture.missionId,
      path: capture.path,
      outcome: 'failed',
      reason,
      error,
    })
    await appendCleanupActivityBestEffort(tower, row, log)
    return {
      missionId: capture.missionId,
      path: capture.path,
      outcome: 'failed',
      reason,
      error,
      ...(Number.isInteger(removal.attempts) ? { attempts: removal.attempts } : {}),
    }
  }
  // phase is 'removed' or 'reconciled': the physical outcome happened; commit
  // state under the state lock after the Git right was released.
  const outcome = phaseResult.phase === 'removed' ? 'removed' : 'reconciled'
  const capture = phaseResult.capture
  const branch = phaseResult.branch
  const at = now()
  const committed = await commitCleanupSuccess(tower, capture, outcome, at, branch, { disposed, signal, log })
  if (!committed.committed) {
    return {
      missionId: capture.missionId,
      path: capture.path,
      outcome,
      committed: false,
      reason: committed.reason,
      ...(committed.error ? { error: committed.error } : {}),
    }
  }
  return {
    missionId: capture.missionId,
    path: capture.path,
    outcome,
    committed: true,
    branch,
    ...(outcome === 'removed' && Number.isInteger(phaseResult.removal?.attempts) ? { attempts: phaseResult.removal.attempts } : {}),
  }
}

/**
 * Run one automatic cleanup round for the repository behind `tower`.
 *
 * The runtime owns debounce, single-flight and disposal; this function owns
 * only one bounded round. It returns a structured summary and NEVER throws for
 * an ordinary candidate failure. Master-disabled returns before any lock,
 * state read/write or activity; no candidate returns without locks.
 *
 * Context: `{ now?: () => number, disposed?: () => boolean, signal?: AbortSignal,
 * log?: { warn?, debug? }, removal?: { attempts?, delayMs? } }`. `removal` is
 * an internal test seam forwarded to the #405 helper; production leaves it
 * unset (its bounded 3-attempt/50 ms default).
 * @param {any} tower
 * @param {{ now?: () => number, disposed?: () => boolean, signal?: any, log?: any, removal?: { attempts?: number, delayMs?: number } }} [context]
 */
export async function runCleanupRound(tower, context = {}) {
  const now = typeof context?.now === 'function' ? context.now : () => Date.now()
  const disposed = typeof context?.disposed === 'function' ? context.disposed : () => false
  const signal = context?.signal ?? null
  const log = context?.log ?? null
  /** @type {{ skipped: string | null, results: any[], error: any }} */
  const summary = { skipped: null, results: [], error: null }
  if (!tower) return { ...summary, skipped: 'no-tower' }
  // Effective worktrees.autoCleanup settings are snapshotted once at round
  // start (value semantics: a later config change affects the next normal
  // trigger). Master switch off: no locks, no state read/write, no activity.
  const settings = cleanupSettings(tower.config)
  if (settings.enabled !== true) return { ...summary, skipped: 'auto-cleanup-disabled' }
  if (disposed() || signal?.aborted === true) return { ...summary, skipped: 'disposed' }
  /** @type {{ signal?: any, timeoutMs?: number }} */
  const probeOptions = {}
  if (signal) probeOptions.signal = signal
  if (Number.isFinite(tower.config?.git?.timeoutMs)) probeOptions.timeoutMs = tower.config.git.timeoutMs
  const removalOptions = context?.removal && typeof context.removal === 'object' ? { ...context.removal } : {}
  let state
  try {
    state = await loadFreshState(tower)
  } catch (error) {
    logWarn(log, 'auto-cleanup could not read persisted state', error)
    return { ...summary, error: errorText(error) }
  }
  if (disposed() || signal?.aborted === true) return { ...summary, skipped: 'disposed' }
  let initial
  try {
    initial = await readFreshPlan(tower, state, settings, probeOptions)
  } catch (error) {
    logWarn(log, 'auto-cleanup could not gather cleanup facts', error)
    return { ...summary, error: errorText(error) }
  }
  if (disposed() || signal?.aborted === true) return { ...summary, skipped: 'disposed' }
  const shortlist = initial.plan.decisions.filter(
    (decision) =>
      (decision.action === 'remove' || decision.action === 'reconcile') &&
      decision.reason === CLEANUP_PLAN_REASONS.eligible &&
      typeof decision.missionId === 'string' &&
      decision.missionId.length > 0 &&
      typeof decision.path === 'string',
  )
  if (shortlist.length === 0) return { ...summary, skipped: 'no-candidates' }
  const roundContext = { settings, now, disposed, signal, probeOptions, removalOptions, log }
  for (const candidate of shortlist) {
    if (disposed() || signal?.aborted === true) break
    const result = await executeCandidate(tower, candidate, roundContext)
    if (result) summary.results.push(result)
  }
  return summary
}
