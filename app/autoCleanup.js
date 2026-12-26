// #408/#409/#410/#411/#412: automatic cleanup executor for merged recorded main
// worktrees (A/B), finished surveys' disposable detached sandboxes (C), merged
// missions' still-recorded disposable review checkouts (D), direct-root
// leftover shells (F) and, only with the explicit includeAbandoned opt-in plus
// the existing liveness gate, abandoned A/B/D.
//
// One round is a sequence of independent candidates chosen by the SAME pure
// plan as the read-only `cleanup` view (`domain/integration/cleanup-plan.js`).
// Only a proven live merged A worktree (`remove`), proven missing merged B
// record (`reconcile`), a finished survey sandbox with no live owner and
// valid ownership/root (`remove` live registered checkout, `reconcile` proven
// absent directory), a merged mission's inactive/unreserved review checkout
// (`remove` live registered directory or empty shell, `reconcile` proven absent
// directory) or an opted-in abandoned A/B/D row that passed the same safety
// checks and a proven-gone liveness gate is executed; every keep, disabled,
// non-terminal or unavailable row is untouched. Category C uses the same
// caller-held-lock physical helper (`removeDisposableWorktree`, #405) and
// category D uses the #405 lock-free `removeDisposableReviewCheckout` helper
// (bounded retry/force plus proven empty residual shell); neither writes a
// legacy cleanup-error field on automatic failure and neither self-triggers a
// retry. D merged never requires clean/attached HEAD/branch or liveness;
// abandoned D requires opt-in, liveness gone and includeReviewCheckouts.
// Abandoned A is proven owned/registered/root/clean with no HEAD or merged-tip
// evidence requirement and dirty never forced; abandoned B is truly missing.
// Both only attempt safe `git branch -d` and stamp worktreeRemovedAt on success.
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
import { shapeFor } from '../domain/shapes/index.js'
import {
  CLEANUP_PLAN_REASONS,
  cleanupSandboxRecordOwnership,
  cleanupWorktreeRecordOwnership,
} from '../domain/integration/cleanup-plan.js'
import {
  CLEANUP_FAILURE_REASONS,
  buildCleanupActivity,
} from '../domain/integration/cleanup-activity.js'
import { removeDisposableWorktree } from './disposableCleanup.js'
import { executeLeftoverCandidate } from './leftoverCleanup.js'
import { canonicalFreshClaimKeys, executeReviewCheckoutCandidate } from './reviewCleanup.js'
import { abandonedMissionRosterKeys } from '../domain/integration/cleanup-abandoned.js'
import {
  canonicalStateClaimKey,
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

/** @param {any} mission @returns {boolean} */
function isSurveyMission(mission) {
  try {
    return Boolean(mission) && shapeFor(mission.kind).fields.sandbox === true
  } catch {
    return false
  }
}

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
 * @param {{ now?: () => number, observeLiveness?: any }} [liveness]
 */
async function readFreshPlan(tower, state, settings, options, liveness = {}) {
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
    observeLiveness: liveness?.observeLiveness ?? null,
    now: liveness?.now,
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
 * @param {{ missionId: string, path: string, branch: string, targetKey: string, root: string, canonicalRoot: string | null, abandoned?: boolean, allowedRosterKeys?: string[] }} capture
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
      const extraClaimKeys = await canonicalFreshClaimKeys({ canonicalClaimKey: canonicalStateClaimKey }, tower, fresh)
      if (aborted()) return { committed: false, reason: 'disposed' }
      const ownership = cleanupWorktreeRecordOwnership({
        state: fresh,
        missionId: capture.missionId,
        expectedPath: capture.path,
        expectedBranch: capture.branch,
        targetKey: capture.targetKey,
        root: capture.root,
        canonicalRoot: capture.canonicalRoot,
        reservedKeys,
        extraClaimKeys,
        // #412: an abandoned record is stampable only while the opt-in held and
        // no new non-terminal roster row appeared beyond the proven-gone set.
        allowAbandoned: capture.abandoned === true,
        allowedRosterKeys: capture.allowedRosterKeys,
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
      const missionKind = capture.abandoned === true ? 'abandoned' : 'merged'
      const text = outcome === 'removed'
        ? `auto-cleanup removed ${missionKind} worktree ${capture.missionId} at ${capture.path} (branch ${branchLabel})`
        : `auto-cleanup reconciled ${missionKind} worktree ${capture.missionId} (directory already gone) at ${capture.path} (branch ${branchLabel})`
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
 * #409: commit a successful C removal/reconciliation under the state lock
 * after the physical sandbox change already ran. Under the lock it reopens
 * fresh persisted state, rechecks that the terminal survey record still owns
 * the same sandbox path/target with no new claim or reservation
 * (`cleanupSandboxRecordOwnership`), then stamps `sandboxRemovedAt`, clears
 * `sandbox`/`sandboxCleanupError` and commits. One success activity row is
 * appended best-effort only after the commit. Failure writes no state and no
 * success event; a real removal whose accounting did not land is reconciled as
 * already-absent by the next normal trigger without deleting again.
 * @param {any} tower
 * @param {{ missionId: string, path: string, targetKey: string, root: string, canonicalRoot: string | null }} capture
 * @param {'removed' | 'reconciled'} outcome
 * @param {number} at
 * @param {{ disposed: () => boolean, signal?: any, log?: any }} context
 */
async function commitSandboxCleanupSuccess(tower, capture, outcome, at, context) {
  const aborted = () => context.disposed() || context.signal?.aborted === true
  if (aborted()) return { committed: false, reason: 'disposed' }
  try {
    return await tower.withStateLock(async (_paths, held) => {
      if (aborted()) return { committed: false, reason: 'disposed' }
      const fresh = await loadFreshState(tower)
      if (aborted()) return { committed: false, reason: 'disposed' }
      const reservedKeys = reservedCleanupKeys(fresh, capture.root, capture.canonicalRoot)
      const ownership = cleanupSandboxRecordOwnership({
        state: fresh,
        missionId: capture.missionId,
        expectedPath: capture.path,
        targetKey: capture.targetKey,
        root: capture.root,
        canonicalRoot: capture.canonicalRoot,
        reservedKeys,
      })
      if (!ownership.ok) {
        logDebug(context.log, `auto-cleanup left survey sandbox ${capture.missionId} unstamped: ${ownership.reason}`)
        return { committed: false, reason: ownership.reason }
      }
      if (aborted()) return { committed: false, reason: 'disposed' }
      const mission = ownership.mission
      mission.sandboxRemovedAt = at
      delete mission.sandbox
      delete mission.sandboxCleanupError
      mission.updatedAt = at
      fresh.revision = (Number(fresh.revision) || 0) + 1
      fresh.updatedAt = at
      validateState(fresh, tower.paths.state)
      try {
        await tower.writeState(fresh, held)
      } catch (error) {
        logWarn(context.log, `auto-cleanup state commit failed for survey sandbox ${capture.missionId}`, error)
        return { committed: false, reason: 'state-write-failed', error: errorText(error) }
      }
      const text = outcome === 'removed'
        ? `auto-cleanup removed survey sandbox ${capture.missionId} at ${capture.path}`
        : `auto-cleanup reconciled survey sandbox ${capture.missionId} (directory already gone) at ${capture.path}`
      const row = buildCleanupActivity({
        at,
        text,
        category: 'sandbox',
        missionId: capture.missionId,
        path: capture.path,
        outcome,
      })
      await appendCleanupActivityBestEffort(tower, row, context.log)
      return { committed: true }
    }, { signal: context.signal ?? undefined, tool: AUTO_CLEANUP_TOOL, phase: 'state-lock' })
  } catch (error) {
    logWarn(context.log, `auto-cleanup state commit failed for survey sandbox ${capture.missionId}`, error)
    return { committed: false, reason: 'state-lock-failed', error: errorText(error) }
  }
}

/**
 * #409: execute one shortlisted category-C survey sandbox candidate inside the
 * runtime's single repo round. The Git operation right is taken alone; fresh
 * persisted state, filesystem location, liveness and registration are re-read
 * and the pure plan must still choose `remove`/`reconcile` as `eligible`.
 * Real deletion uses the #405 lock-free `removeDisposableWorktree` helper under
 * that right (bounded retries/force, no lock acquisition, no state/activity).
 * The Git right is released before the short state-write lock. A physical
 * failure/refusal appends only one truthful `failed` sandbox activity row and
 * writes no state (so it cannot self-trigger); an already-gone race is reported
 * as `removal-already-gone` and converges on a later normal trigger.
 * @param {any} tower
 * @param {{ category: string, missionId: string, path: string | null, action: string, reason: string }} candidate
 * @param {{ settings: any, now: () => number, disposed: () => boolean, signal?: any, probeOptions: any, removalOptions: any, log?: any, observeLiveness?: any }} context
 */
async function executeSandboxCandidate(tower, candidate, context) {
  const { settings, now, disposed, signal, probeOptions, removalOptions, log, observeLiveness } = context
  /** @type {any} */
  let phaseResult
  try {
    phaseResult = await tower.deps.store.withGitLock(tower.paths, async () => {
      if (disposed() || signal?.aborted === true) return { phase: 'aborted' }
      const fresh = await loadFreshState(tower)
      const evidence = await readFreshPlan(tower, fresh, settings, probeOptions, { now, observeLiveness })
      if (disposed() || signal?.aborted === true) return { phase: 'aborted' }
      const decision = evidence.plan.decisions.find(
        (entry) => entry.category === 'sandbox' && entry.missionId === candidate.missionId && entry.path === candidate.path,
      )
      if (
        !decision ||
        (decision.action !== 'remove' && decision.action !== 'reconcile') ||
        decision.reason !== CLEANUP_PLAN_REASONS.eligible ||
        typeof decision.path !== 'string'
      ) {
        return { phase: 'kept', reason: decision?.reason ?? 'no-longer-recorded' }
      }
      const mission = Array.isArray(fresh.missions) ? fresh.missions.find((entry) => entry?.id === candidate.missionId) : null
      const sandbox = mission?.sandbox
      if (!isSurveyMission(mission) || typeof sandbox !== 'string' || sandbox.length === 0) {
        return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
      }
      const observation = evidence.sandboxes?.[candidate.missionId]
      const rawTarget = decision.action === 'remove'
        ? observation?.location?.canonicalPath
        : observation?.location?.expectedCanonicalPath
      // F341-1: physical removal must target the validated canonical real
      // checkout Git reports, never a recorded lexical alias through a
      // symlink/junction root. Otherwise probeRegistration would treat the live
      // checkout as unregistered and report a false already-gone failure.
      const validatedTarget = typeof rawTarget === 'string' && rawTarget.length > 0 && path.isAbsolute(rawTarget)
        ? path.resolve(rawTarget)
        : null
      if (decision.action === 'remove' && !validatedTarget) {
        return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.directoryUnavailable }
      }
      const targetKey = pathKey(validatedTarget ?? sandbox)
      const capture = {
        missionId: candidate.missionId,
        path: decision.path,
        targetPath: validatedTarget ?? path.resolve(decision.path),
        targetKey,
        root: evidence.root,
        canonicalRoot: evidence.canonicalRoot,
      }
      if (decision.action === 'reconcile') return { phase: 'sandbox-reconciled', capture }
      // Category C live checkout: the same caller-held-lock physical capability
      // as manual sandbox cleanup; it never reacquires the Git lock.
      const removal = await removeDisposableWorktree(tower, capture.targetPath, removalOptions)
      if (!(removal.ok && removal.removed && removal.outcome === 'removed')) {
        return { phase: 'removal-failed', capture, removal }
      }
      return { phase: 'sandbox-removed', capture, removal }
    }, tower.gitMutexOptions({ phase: AUTO_CLEANUP_PHASE, signal: signal ?? undefined, tool: AUTO_CLEANUP_TOOL }))
  } catch (error) {
    logWarn(log, `auto-cleanup Git phase failed for survey sandbox ${candidate.missionId}`, error)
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
      ? 'the survey sandbox was already gone before automatic cleanup could remove it'
      : (typeof removal.error === 'string' && removal.error.length > 0 ? removal.error : 'the survey sandbox removal did not complete')
    const at = now()
    const row = buildCleanupActivity({
      at,
      text: `auto-cleanup failed to remove survey sandbox ${capture.missionId} at ${capture.path}: ${reason}`,
      category: 'sandbox',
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
  const outcome = phaseResult.phase === 'sandbox-removed' ? 'removed' : 'reconciled'
  const capture = phaseResult.capture
  const at = now()
  const committed = await commitSandboxCleanupSuccess(tower, capture, outcome, at, { disposed, signal, log })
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
    ...(outcome === 'removed' && Number.isInteger(phaseResult.removal?.attempts) ? { attempts: phaseResult.removal.attempts } : {}),
  }
}

/**
 * Execute one shortlisted candidate. The Git phase and state phase never hold
 * both locks. Every failure is returned truthfully; a failed candidate does not
 * stop later candidates because the caller continues its loop.
 * @param {any} tower
 * @param {{ category: string, missionId: string, path: string | null, action: string, reason: string }} candidate
 * @param {{ settings: any, now: () => number, disposed: () => boolean, signal?: any, probeOptions: any, removalOptions: any, log?: any, observeLiveness?: any }} context
 */
async function executeCandidate(tower, candidate, context) {
  if (candidate.category === 'sandbox') return executeSandboxCandidate(tower, candidate, context)
  if (candidate.category === 'review-checkout') {
    return executeReviewCheckoutCandidate(
      { loadFreshState, readFreshPlan, appendCleanupActivityBestEffort, errorText, logWarn, logDebug, canonicalClaimKey: canonicalStateClaimKey, autoPhase: AUTO_CLEANUP_PHASE, autoTool: AUTO_CLEANUP_TOOL },
      tower,
      candidate,
      context,
    )
  }
  if (candidate.category === 'leftover') {
    return executeLeftoverCandidate(
      { loadFreshState, readFreshPlan, appendCleanupActivityBestEffort, errorText, logWarn, logDebug, autoPhase: AUTO_CLEANUP_PHASE, autoTool: AUTO_CLEANUP_TOOL },
      tower,
      candidate,
      context,
    )
  }
  const { settings, now, disposed, signal, probeOptions, removalOptions, log, observeLiveness } = context
  /** @type {any} */
  let phaseResult
  try {
    phaseResult = await tower.deps.store.withGitLock(tower.paths, async () => {
      if (disposed() || signal?.aborted === true) return { phase: 'aborted' }
      const fresh = await loadFreshState(tower)
      const evidence = await readFreshPlan(tower, fresh, settings, probeOptions, { now, observeLiveness })
      if (disposed() || signal?.aborted === true) return { phase: 'aborted' }
      const decision = evidence.plan.decisions.find(
        (entry) => entry.category === 'worktree' && entry.missionId === candidate.missionId && entry.path === candidate.path,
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
      // #412: abandoned A/B is authorized only under the explicit opt-in; the
      // rows proven gone under this Git right are captured for the state lock.
      const abandoned = mission?.status === 'abandoned'
      const observation = evidence.observations?.[candidate.missionId]
      const rawTarget = decision.action === 'remove'
        ? observation?.location?.canonicalPath
        : observation?.location?.expectedCanonicalPath
      // F341-1 (same defect path as C): remove the validated canonical real
      // worktree, never the recorded lexical alias that Git may not report as
      // the registration path under a symlink/junction root.
      const validatedTarget = typeof rawTarget === 'string' && rawTarget.length > 0 && path.isAbsolute(rawTarget)
        ? path.resolve(rawTarget)
        : null
      if (decision.action === 'remove' && !validatedTarget) {
        return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.directoryUnavailable }
      }
      const targetKey = pathKey(validatedTarget ?? worktree.path)
      const capture = {
        missionId: candidate.missionId,
        path: /** @type {string} */ (decision.path),
        targetPath: validatedTarget ?? path.resolve(/** @type {string} */ (decision.path)),
        branch: worktree.branch,
        targetKey,
        root: evidence.root,
        canonicalRoot: evidence.canonicalRoot,
        abandoned,
        ...(abandoned ? { allowedRosterKeys: abandonedMissionRosterKeys(fresh, candidate.missionId) } : {}),
      }
      if (decision.action === 'reconcile') {
        // Category B: proven absent directory, valid record/root/ownership and
        // available catalog evidence. No reconstruction, no registration
        // mutation; only safe branch deletion is attempted.
        const branch = await deleteBranchSafely(tower, capture.branch)
        return { phase: 'reconciled', capture, branch }
      }
      // Category A: the verified clean registered live worktree (merged at the
      // merge tip; abandoned without any HEAD proof). Invoke the #405 lock-free
      // physical helper under this Git right. Only safe `git branch -d` follows.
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
      text: `auto-cleanup failed to remove ${capture.abandoned === true ? 'abandoned' : 'merged'} worktree ${capture.missionId} at ${capture.path}: ${reason}`,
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
 * log?: { warn?, debug? }, removal?: { attempts?, delayMs? },
 * observeLiveness?: (tower, { missions, signal }) => Promise<{ activity,
 * parentStatus, parentAuthoritative } | null> }`. `removal` is an internal test
 * seam forwarded to the #405 helper; production leaves it unset (its bounded
 * 3-attempt/50 ms default). `observeLiveness` is the read-only catalog
 * observation capability shared by category C and #412 abandoned A/B/D; when
 * absent, any non-inactive roster row is kept `liveness-unavailable` rather
 * than assumed gone.
 * @param {any} tower
 * @param {{ now?: () => number, disposed?: () => boolean, signal?: any, log?: any, removal?: { attempts?: number, delayMs?: number }, observeLiveness?: any }} [context]
 */
export async function runCleanupRound(tower, context = {}) {
  const now = typeof context?.now === 'function' ? context.now : () => Date.now()
  const disposed = typeof context?.disposed === 'function' ? context.disposed : () => false
  const signal = context?.signal ?? null
  const log = context?.log ?? null
  const observeLiveness = typeof context?.observeLiveness === 'function' ? context.observeLiveness : null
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
    initial = await readFreshPlan(tower, state, settings, probeOptions, { now, observeLiveness })
  } catch (error) {
    logWarn(log, 'auto-cleanup could not gather cleanup facts', error)
    return { ...summary, error: errorText(error) }
  }
  if (disposed() || signal?.aborted === true) return { ...summary, skipped: 'disposed' }
  const shortlist = initial.plan.decisions.filter((decision) => {
    if (
      (decision.action !== 'remove' && decision.action !== 'reconcile') ||
      decision.reason !== CLEANUP_PLAN_REASONS.eligible ||
      typeof decision.path !== 'string' ||
      decision.path.length === 0
    ) return false
    // #411 F is a repository-root leftover with no mission dependency; A-E keep
    // their recorded mission identity requirement.
    if (decision.category === 'leftover') return decision.missionId === null || decision.missionId === undefined
    return typeof decision.missionId === 'string' && decision.missionId.length > 0
  })
  if (shortlist.length === 0) return { ...summary, skipped: 'no-candidates' }
  const roundContext = { settings, now, disposed, signal, probeOptions, removalOptions, log, observeLiveness }
  for (const candidate of shortlist) {
    if (disposed() || signal?.aborted === true) break
    const result = await executeCandidate(tower, candidate, roundContext)
    if (result) summary.results.push(result)
  }
  return summary
}
