// #410/#412: category-D automatic cleanup executor for still-recorded disposable
// review checkouts of merged missions and, only under the explicit
// `includeAbandoned` opt-in with the liveness gate and `includeReviewCheckouts`,
// of abandoned missions. Extracted from app/autoCleanup.js so each runtime
// module stays within the single-file architecture budget; the single debounced
// runtime owns scheduling and calls this executor for each shortlisted
// review-checkout candidate.
// @ts-check
import path from 'node:path'
import { validateState } from '../domain/state.js'
import { CLEANUP_PLAN_REASONS, cleanupReviewCheckoutRecordOwnership } from '../domain/integration/cleanup-plan.js'
import { abandonedMissionRosterKeys } from '../domain/integration/cleanup-abandoned.js'
import { CLEANUP_FAILURE_REASONS, buildCleanupActivity } from '../domain/integration/cleanup-activity.js'
import { removeDisposableReviewCheckout } from './disposableCleanup.js'
import { reservedCleanupKeys } from './cleanupFacts.js'
import { pathKey } from './reviewCheckout.js'

/**
 * #410/F342-1: collect read-only canonical claim keys for fresh persisted state
 * while the state write lock is held. The pure ownership recheck expands the
 * configured lexical root and canonical real root spellings itself; this seam
 * additionally normalizes a claim recorded through an unsupported third alias
 * (or an alias spelling of a worktree/sandbox/review claim) by canonicalizing
 * the existing path or its nearest existing ancestor. A failed/unknown
 * canonicalization contributes no extra key and never grants ownership.
 * Owner tokens mirror reviewCheckoutRecordOwnership's claim table exactly.
 * @param {any} deps @param {any} tower @param {any} state
 * @returns {Promise<Array<{ owner: string, key: string }>>}
 */
export async function canonicalFreshClaimKeys(deps, tower, state) {
  /** @type {Array<{ owner: string, key: string }>} */
  const extra = []
  if (typeof deps?.canonicalClaimKey !== 'function') return extra
  /** @param {string} owner @param {string} claimPath */
  const add = async (owner, claimPath) => {
    let key = null
    try {
      key = await deps.canonicalClaimKey(tower, claimPath)
    } catch {
      key = null
    }
    if (typeof key === 'string' && key.length > 0) extra.push({ owner, key })
  }
  const missions = Array.isArray(state?.missions) ? state.missions : []
  for (let missionIndex = 0; missionIndex < missions.length; missionIndex += 1) {
    const candidate = missions[missionIndex]
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const worktree = candidate.worktree
    if (
      worktree && !candidate.worktreeRemovedAt &&
      typeof worktree === 'object' && !Array.isArray(worktree) &&
      typeof worktree.path === 'string' && worktree.path.length > 0
    ) {
      await add(`worktree:${missionIndex}`, worktree.path)
    }
    if (typeof candidate.sandbox === 'string' && candidate.sandbox.length > 0) {
      await add(`sandbox:${missionIndex}`, candidate.sandbox)
    }
  }
  const roster = Array.isArray(state?.roster) ? state.roster : []
  for (let rosterIndex = 0; rosterIndex < roster.length; rosterIndex += 1) {
    const row = roster[rosterIndex]
    if (row !== null && typeof row === 'object' && !Array.isArray(row) && typeof row.reviewCheckout === 'string' && row.reviewCheckout.length > 0) {
      await add(`review:${rosterIndex}`, row.reviewCheckout)
    }
  }
  return extra
}

/**
 * #410: commit a successful D review-checkout removal/reconciliation under the
 * state lock after the physical checkout change already ran. Under the lock it
 * reopens fresh persisted state, rechecks that the merged mission still owns
 * the specific roster row (by unique name, mission id and recorded path), that
 * the row is still known-inactive and not reserved, and that neither the
 * recorded path nor canonical target gained a new claim/reservation
 * (`cleanupReviewCheckoutRecordOwnership`), then clears only `reviewCheckout`
 * on that row, bumps revision/updatedAt and commits once. One truthful
 * `category:"review-checkout"` success activity row (`removed` after a real
 * deletion, `reconciled` for a proven-missing directory) is appended
 * best-effort only after the state commit lands. Failure or lost ownership
 * writes no state and no success event; a real deletion whose accounting did
 * not land is reconciled as already-absent by the next normal trigger without
 * deleting again.
 * @param {any} deps round helpers supplied by autoCleanup (state/fresh plan/activity/logging/phase labels)
 * @param {any} tower
 * @param {{ missionId: string, rosterName: string, path: string, targetKey: string, root: string, canonicalRoot: string | null, abandoned?: boolean, allowedRosterKeys?: string[] }} capture
 * @param {'removed' | 'reconciled'} outcome
 * @param {number} at
 * @param {{ disposed: () => boolean, signal?: any, log?: any }} context
 */
async function commitReviewCheckoutCleanupSuccess(deps, tower, capture, outcome, at, context) {
  const { loadFreshState, logWarn, logDebug, errorText, appendCleanupActivityBestEffort } = deps
  const aborted = () => context.disposed() || context.signal?.aborted === true
  if (aborted()) return { committed: false, reason: 'disposed' }
  try {
    return await tower.withStateLock(async (_paths, held) => {
      if (aborted()) return { committed: false, reason: 'disposed' }
      const fresh = await loadFreshState(tower)
      if (aborted()) return { committed: false, reason: 'disposed' }
      const reservedKeys = reservedCleanupKeys(fresh, capture.root, capture.canonicalRoot)
      // F342-1: normalize fresh claim spellings (including unsupported third
      // aliases) before the pure ownership recheck, which itself expands the
      // configured-root <-> canonical-root pair for claims and reservations.
      const extraClaimKeys = await canonicalFreshClaimKeys(deps, tower, fresh)
      if (aborted()) return { committed: false, reason: 'disposed' }
      const ownership = cleanupReviewCheckoutRecordOwnership({
        state: fresh,
        missionId: capture.missionId,
        rosterName: capture.rosterName,
        expectedPath: capture.path,
        targetKey: capture.targetKey,
        root: capture.root,
        canonicalRoot: capture.canonicalRoot,
        reservedKeys,
        extraClaimKeys,
        // #412: an abandoned mission row is clearable only while the opt-in
        // that authorized it still applies and no fresh non-terminal roster
        // row appeared beyond those proven gone under Git authority.
        allowAbandoned: capture.abandoned === true,
        allowedRosterKeys: capture.allowedRosterKeys,
      })
      if (!ownership.ok) {
        logDebug(context.log, `auto-cleanup left review checkout of ${capture.missionId} uncleared: ${ownership.reason}`)
        return { committed: false, reason: ownership.reason }
      }
      if (aborted()) return { committed: false, reason: 'disposed' }
      const entry = ownership.entry
      // Only the owning roster field is cleared. The recorded reviewCommit is
      // durable review evidence and stays untouched, as on the manual path.
      delete entry.reviewCheckout
      fresh.revision = (Number(fresh.revision) || 0) + 1
      fresh.updatedAt = at
      validateState(fresh, tower.paths.state)
      try {
        // writeStateWithClosures invokes the cleanup runtime hook after the
        // durable commit; because this round is running, that only flags the
        // bounded queued rerun and never starts concurrent work.
        await tower.writeState(fresh, held)
      } catch (error) {
        logWarn(context.log, `auto-cleanup state commit failed for review checkout of ${capture.missionId}`, error)
        return { committed: false, reason: 'state-write-failed', error: errorText(error) }
      }
      const missionKind = capture.abandoned === true ? 'abandoned' : 'merged'
      const text = outcome === 'removed'
        ? `auto-cleanup removed review checkout for ${missionKind} mission ${capture.missionId} at ${capture.path}`
        : `auto-cleanup reconciled review checkout for ${missionKind} mission ${capture.missionId} (directory already gone) at ${capture.path}`
      const row = buildCleanupActivity({
        at,
        text,
        category: 'review-checkout',
        missionId: capture.missionId,
        path: capture.path,
        outcome,
      })
      await appendCleanupActivityBestEffort(tower, row, context.log)
      return { committed: true }
    }, { signal: context.signal ?? undefined, tool: deps.autoTool, phase: 'state-lock' })
  } catch (error) {
    logWarn(context.log, `auto-cleanup state commit failed for review checkout of ${capture.missionId}`, error)
    return { committed: false, reason: 'state-lock-failed', error: errorText(error) }
  }
}

/**
 * #410: execute one shortlisted category-D review-checkout candidate inside the
 * runtime's single repo round. The Git operation right is taken alone; fresh
 * persisted state, filesystem location and registration are re-read and the
 * pure plan must still choose `remove`/`reconcile` as `eligible` for this
 * merged mission's inactive, unreserved roster row. Real deletion uses the #405
 * lock-free `removeDisposableReviewCheckout` helper under that right (bounded
 * retry/force plus proven empty residual shell; no lock acquisition, no
 * state/activity write) and passes the validated canonical real checkout target
 * from fresh evidence, never an unvalidated recorded alias or redirect link.
 * Dirty files and detached HEAD never block; there is no branch deletion.
 * The Git right is released before the short state-write lock. A physical
 * failure/refusal/already-gone race appends only one truthful `failed`
 * review-checkout activity row and writes no state (so it cannot self-trigger);
 * a later ordinary trigger may retry or reconcile.
 * @param {any} engine round helpers supplied by autoCleanup (state/fresh plan/activity/logging/phase labels)
 * @param {any} tower
 * @param {{ category: string, missionId: string, path: string | null, action: string, reason: string }} candidate
 * @param {{ settings: any, now: () => number, disposed: () => boolean, signal?: any, probeOptions: any, removalOptions: any, log?: any, observeLiveness?: any }} context
 */
export async function executeReviewCheckoutCandidate(engine, tower, candidate, context) {
  const { loadFreshState, readFreshPlan, appendCleanupActivityBestEffort, errorText, logWarn, autoPhase, autoTool } = engine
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
        (entry) => entry.category === 'review-checkout' && entry.missionId === candidate.missionId && entry.path === candidate.path,
      )
      if (
        !decision ||
        (decision.action !== 'remove' && decision.action !== 'reconcile') ||
        decision.reason !== CLEANUP_PLAN_REASONS.eligible ||
        typeof decision.path !== 'string'
      ) {
        return { phase: 'kept', reason: decision?.reason ?? 'no-longer-recorded' }
      }
      const roster = Array.isArray(fresh.roster) ? fresh.roster : []
      const rosterIndex = roster.findIndex(
        (entry) =>
          entry !== null &&
          typeof entry === 'object' &&
          entry.missionId === candidate.missionId &&
          typeof entry.reviewCheckout === 'string' &&
          pathKey(entry.reviewCheckout) === pathKey(decision.path),
      )
      if (rosterIndex < 0) return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
      const entry = roster[rosterIndex]
      if (typeof entry.name !== 'string' || entry.name.length === 0) {
        return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.ownershipUnclear }
      }
      const observation = evidence.reviewCheckouts?.[entry.name] ?? evidence.reviewCheckouts?.[rosterIndex]
      const rawTarget = decision.action === 'remove'
        ? observation?.location?.canonicalPath
        : observation?.location?.expectedCanonicalPath
      // F341-1/F341-2: physical removal must target the validated canonical real
      // checkout from fresh observation/plan evidence, never a recorded lexical
      // alias or a redirect link. probeRegistration in the helper canonicalizes
      // only Git entry paths and compares the raw normalized target.
      const validatedTarget = typeof rawTarget === 'string' && rawTarget.length > 0 && path.isAbsolute(rawTarget)
        ? path.resolve(rawTarget)
        : null
      if (decision.action === 'remove' && !validatedTarget) {
        return { phase: 'kept', reason: CLEANUP_PLAN_REASONS.directoryUnavailable }
      }
      const targetKey = pathKey(validatedTarget ?? entry.reviewCheckout)
      // #412: an abandoned mission's review checkout is cleared only while the
      // mission stays abandoned and no fresh non-terminal roster row appears;
      // capture the rows proven gone under Git authority for the state-lock recheck.
      const mission = Array.isArray(fresh.missions)
        ? fresh.missions.find((candidateMission) => candidateMission?.id === candidate.missionId)
        : null
      const abandoned = mission?.status === 'abandoned'
      const capture = {
        missionId: candidate.missionId,
        rosterName: entry.name,
        path: decision.path,
        targetPath: validatedTarget ?? path.resolve(decision.path),
        targetKey,
        root: evidence.root,
        canonicalRoot: evidence.canonicalRoot,
        abandoned,
        ...(abandoned ? { allowedRosterKeys: abandonedMissionRosterKeys(fresh, candidate.missionId) } : {}),
      }
      if (decision.action === 'reconcile') return { phase: 'review-checkout-reconciled', capture }
      // Category D live registered checkout (or residual empty shell): the same
      // caller-held-lock disposable capability as manual review cleanup; it
      // never reacquires the Git lock and never writes state/activity.
      const removal = await removeDisposableReviewCheckout(tower, capture.targetPath, removalOptions)
      if (!(removal.ok && removal.removed && removal.outcome === 'removed')) {
        return { phase: 'removal-failed', capture, removal }
      }
      return { phase: 'review-checkout-removed', capture, removal }
    }, tower.gitMutexOptions({ phase: autoPhase, signal: signal ?? undefined, tool: autoTool }))
  } catch (error) {
    logWarn(log, `auto-cleanup Git phase failed for review checkout of ${candidate.missionId}`, error)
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
      ? 'the review checkout was already gone before automatic cleanup could remove it'
      : (typeof removal.error === 'string' && removal.error.length > 0 ? removal.error : 'the review checkout removal did not complete')
    const at = now()
    const row = buildCleanupActivity({
      at,
      text: `auto-cleanup failed to remove review checkout for ${capture.abandoned === true ? 'abandoned' : 'merged'} mission ${capture.missionId} at ${capture.path}: ${reason}`,
      category: 'review-checkout',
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
  const outcome = phaseResult.phase === 'review-checkout-removed' ? 'removed' : 'reconciled'
  const capture = phaseResult.capture
  const at = now()
  const committed = await commitReviewCheckoutCleanupSuccess(engine, tower, capture, outcome, at, { disposed, signal, log })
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
