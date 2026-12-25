// #411: category-F automatic cleanup executor for direct-root leftover shells
// (truly empty, or non-empty with only Tower-registered node_modules directory
// links whose resolved target identity matches the recorded baseline target).
// Extracted from app/autoCleanup.js so each runtime module stays within the
// single-file architecture budget; the one debounced runtime owns scheduling
// and calls this executor for each shortlisted leftover candidate.
//
// The caller (runCleanupRound) invokes this inside the repository Git operation
// right. Fresh persisted state and fresh filesystem/registration evidence are
// re-read and the pure plan must still choose `remove`/`eligible` for the exact
// child path; that plan is then immediately revalidated again before any unlink
// or rmdir. Only lstat-proven directory links whose canonical target identity
// still matches the recorded baseline target are unlinked, each just before its
// own unlink, and only a proved-empty directory is passed to non-recursive
// rmdir. No link target is ever traversed for removal, no mission/roster state
// is written, and physical failure/partial work never self-triggers: success
// appends exactly one truthful `category:"leftover"` `removed` activity, and a
// real failed/partial attempt appends exactly one truthful `failed` activity.
// Pure keeps and already-gone races append nothing.
// @ts-check
import path from 'node:path'
import {
  leftoverAliasKeys,
  leftoverKeyMatches,
  registeredLeftoverLinks,
} from '../domain/integration/cleanup-leftovers.js'
import { CLEANUP_PLAN_REASONS } from '../domain/integration/cleanup-plan.js'
import { CLEANUP_FAILURE_REASONS, buildCleanupActivity } from '../domain/integration/cleanup-activity.js'
import { linkTargetIdentity } from './dependency-links.js'
import { removeEmptyDirectory } from './disposableCleanup.js'
import { canonicalWorktreeRoot } from './cleanupFacts.js'
import { pathKey } from './reviewCheckout.js'

/** @param {unknown} error @returns {string} */
function errorText(error) {
  return String(/** @type {{ message?: unknown } | null} */ (error)?.message ?? error).slice(0, 400)
}

/** @param {unknown} error @returns {string} */
function errorCode(error) {
  return String(/** @type {any} */ (error)?.code ?? '')
}

/** @param {unknown} signal @returns {boolean} */
function aborted(signal) {
  return /** @type {any} */ (signal)?.aborted === true
}

/** @param {string} reason @param {number} linksUnlinked @param {string} [error] */
function failedOutcome(reason, linksUnlinked, error) {
  return {
    ok: false,
    removed: false,
    outcome: /** @type {const} */ ('failed'),
    attempted: true,
    linksUnlinked,
    keepReason: reason,
    ...(error ? { error } : {}),
  }
}

/**
 * Immediately-before-unlink validation of one recorded link path: lstat must
 * still prove a symbolic link/junction, following it only for a read-only stat
 * must prove a directory target, and canonical target identity must still equal
 * the recorded baseline target. A dangling/changed/unreadable link returns a
 * stable keep reason and is never unlinked.
 * @param {any} store @param {((value: string) => Promise<string>) | null | undefined} resolve
 * @param {string} entryPath @param {string} target @param {any} reasons
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
async function validateRecordedLink(store, resolve, entryPath, target, reasons) {
  let info
  try {
    info = await store.lstat(entryPath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return { ok: false, reason: reasons.leftoverLinkUnresolvable }
    return { ok: false, reason: reasons.leftoverUnknownEntry }
  }
  if (!info || typeof info.isSymbolicLink !== 'function') return { ok: false, reason: reasons.leftoverUnknownEntry }
  if (info.isSymbolicLink() !== true) {
    const isDirectory = typeof info.isDirectory === 'function' && info.isDirectory() === true
    return { ok: false, reason: isDirectory ? reasons.leftoverDirectory : reasons.leftoverFile }
  }
  let targetInfo = null
  try {
    targetInfo = await store.stat(entryPath)
  } catch {
    targetInfo = null
  }
  if (!targetInfo) return { ok: false, reason: reasons.leftoverLinkUnresolvable }
  if (typeof targetInfo.isDirectory !== 'function' || targetInfo.isDirectory() !== true) {
    return { ok: false, reason: reasons.leftoverLinkNotDirectory }
  }
  const identity = await linkTargetIdentity(resolve, entryPath, target)
  if (identity.status === 'mismatch') return { ok: false, reason: reasons.leftoverLinkMismatch }
  if (identity.status !== 'match') return { ok: false, reason: reasons.leftoverLinkUnresolvable }
  return { ok: true }
}

/**
 * Read-only validation of every current immediate entry of one candidate shell
 * against Tower's recorded link registrations. Never mutates anything: empty
 * names yield an empty validated list; any unregistered/ambiguous/real/dangling/
 * changed/unresolvable entry keeps the whole shell before the first unlink.
 * @param {{ store: any, resolve: any, candidatePath: string, candidateKeys: Set<string>, root: string, canonicalRoot: string, links: any[], signal: any, reasons: any }} input
 * @returns {Promise<{ aborted?: boolean, vanished?: boolean, keepReason?: string, names: string[], validated: Array<{ entryPath: string, record: string, name: string }> }>}
 */
async function inspectRemovalEntries(input) {
  const { store, resolve, candidatePath, candidateKeys, root, canonicalRoot, links, signal, reasons } = input
  if (aborted(signal)) return { aborted: true, names: [], validated: [] }
  let names
  try {
    names = await store.readdir(candidatePath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return { vanished: true, names: [], validated: [] }
    return { keepReason: reasons.directoryUnavailable, names: [], validated: [] }
  }
  if (!Array.isArray(names)) return { keepReason: reasons.directoryUnavailable, names: [], validated: [] }
  names = [...names].map(String).sort()
  /** @type {Array<{ entryPath: string, record: string, name: string }>} */
  const validated = []
  for (const rawName of names) {
    if (aborted(signal)) return { aborted: true, names: [], validated: [] }
    const entryPath = path.join(candidatePath, rawName)
    const childKeys = leftoverAliasKeys(entryPath, root, canonicalRoot)
    const matches = links.filter(
      (link) =>
        leftoverKeyMatches(link.linkPath, childKeys, root, canonicalRoot) &&
        leftoverKeyMatches(link.worktreePath, candidateKeys, root, canonicalRoot),
    )
    if (matches.length === 0) return { keepReason: reasons.leftoverUnregisteredLink, names: [], validated: [] }
    if (matches.length > 1) return { keepReason: reasons.ownershipUnclear, names: [], validated: [] }
    const check = await validateRecordedLink(store, resolve, entryPath, matches[0].target, reasons)
    if (!check.ok) return { keepReason: check.reason, names: [], validated: [] }
    validated.push({ entryPath, record: matches[0].target, name: rawName })
  }
  return { names, validated }
}

/**
 * Physically remove one validated category-F candidate under the caller's Git
 * operation right. Revalidates root identity, direct-child membership, every
 * remaining entry's Tower registration and link target identity before any
 * destructive call, rechecks each link immediately before its own unlink, then
 * requires zero directory entries before non-recursive rmdir. Never recursively
 * deletes, never follows a link into its target, never retries beyond this one
 * bounded attempt, never writes state or activity and never acquires a lock.
 * @param {any} tower
 * @param {{ path: string, canonicalPath: string, root: string, canonicalRoot: string | null, state: any, signal?: any, recheck?: () => Promise<any> }} input
 */
export async function removeRegisteredLeftover(tower, input) {
  const reasons = CLEANUP_PLAN_REASONS
  const store = tower?.deps?.store
  const resolve = tower?.deps?.ownership?.canonicalPath
  const signal = input?.signal ?? null
  /** @param {string} reason */
  const keep = (reason) => ({ ok: true, removed: false, outcome: /** @type {const} */ ('kept'), attempted: false, linksUnlinked: 0, reason })
  const alreadyGone = () => ({ ok: true, removed: false, outcome: /** @type {const} */ ('already-gone'), attempted: false, linksUnlinked: 0, reason: 'already-gone' })
  if (!store || typeof store.readdir !== 'function' || typeof store.lstat !== 'function') return keep(reasons.directoryUnavailable)
  if (typeof input?.path !== 'string' || typeof input?.root !== 'string' || typeof input?.canonicalPath !== 'string' || typeof input?.canonicalRoot !== 'string') {
    return keep(reasons.rootUnavailable)
  }
  if (aborted(signal)) return { ok: false, removed: false, outcome: /** @type {const} */ ('aborted'), attempted: false, linksUnlinked: 0 }
  // 1. Root identity and candidate direct-child membership are re-proven from
  // fresh filesystem facts immediately before looking at candidate content.
  const currentRoot = await canonicalWorktreeRoot(tower, input.root)
  if (!currentRoot || pathKey(currentRoot) !== pathKey(input.canonicalRoot)) return keep(reasons.rootUnavailable)
  if (pathKey(path.dirname(path.resolve(input.path))) !== pathKey(input.root)) return keep(reasons.pathOutsideRoot)
  try {
    const info = await store.lstat(input.path)
    if (!info) return keep(reasons.directoryUnavailable)
    if (typeof info.isSymbolicLink !== 'function' || typeof info.isDirectory !== 'function') return keep(reasons.ownershipUnclear)
    if (info.isSymbolicLink() === true) return keep(reasons.ownershipUnclear)
    if (info.isDirectory() !== true) return keep(reasons.directoryUnavailable)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return alreadyGone()
    return keep(reasons.directoryUnavailable)
  }
  let actualCanonical
  try {
    actualCanonical = await resolve(input.path)
  } catch {
    return keep(reasons.directoryUnavailable)
  }
  if (typeof actualCanonical !== 'string' || actualCanonical.length === 0 || !path.isAbsolute(actualCanonical)) return keep(reasons.directoryUnavailable)
  if (pathKey(actualCanonical) !== pathKey(input.canonicalPath)) return keep(reasons.ownershipUnclear)
  if (pathKey(path.dirname(actualCanonical)) !== pathKey(input.canonicalRoot)) return keep(reasons.pathOutsideRoot)
  const candidatePath = path.resolve(actualCanonical)
  if (pathKey(candidatePath) === pathKey(input.canonicalRoot)) return keep(reasons.pathOutsideRoot)
  /** @type {Set<string>} */
  const candidateKeys = new Set()
  for (const key of leftoverAliasKeys(candidatePath, input.root, input.canonicalRoot)) candidateKeys.add(key)
  for (const key of leftoverAliasKeys(input.path, input.root, input.canonicalRoot)) candidateKeys.add(key)
  const abortedResult = () => ({ ok: false, removed: false, outcome: /** @type {const} */ ('aborted'), attempted: false, linksUnlinked: 0 })
  const inspectionInput = {
    store, resolve, candidatePath, candidateKeys, root: input.root, canonicalRoot: input.canonicalRoot, signal, reasons,
  }
  // 2. First pass validates every current entry before any mutation: any
  // unregistered/real/dangling/changed/ambiguous entry keeps the whole shell.
  const initial = await inspectRemovalEntries({ ...inspectionInput, links: registeredLeftoverLinks(input.state) })
  if (initial.aborted) return abortedResult()
  if (initial.vanished) return alreadyGone()
  if (initial.keepReason) return keep(initial.keepReason)
  if (aborted(signal)) return abortedResult()
  const recheck = typeof input.recheck === 'function' ? input.recheck : null
  /** @param {any} checked */
  const recheckAccepted = (checked) => {
    if (!checked || checked.aborted) return abortedResult()
    if (!checked.eligible) return keep(checked.reason ?? reasons.ownershipUnclear)
    if (typeof checked.canonicalPath !== 'string' || pathKey(checked.canonicalPath) !== pathKey(candidatePath)) return keep(reasons.ownershipUnclear)
    if (typeof checked.canonicalRoot !== 'string' || pathKey(checked.canonicalRoot) !== pathKey(input.canonicalRoot)) return keep(reasons.rootUnavailable)
    return null
  }
  if (initial.names.length === 0) {
    // Truly empty shape: fresh state/reference/reservation/plan revalidation
    // happens immediately before the non-recursive rmdir attempt.
    if (recheck) {
      const checked = await recheck()
      const refused = recheckAccepted(checked)
      if (refused) return refused
      const latest = await inspectRemovalEntries({ ...inspectionInput, links: registeredLeftoverLinks(checked.state) })
      if (latest.aborted) return abortedResult()
      if (latest.vanished) return alreadyGone()
      if (latest.keepReason) return keep(latest.keepReason)
      if (latest.names.length !== 0) return keep(reasons.leftoverUnknownEntry)
      if (aborted(signal)) return abortedResult()
    }
    const removal = await removeEmptyDirectory(store, candidatePath)
    if (!removal.available) return keep(reasons.directoryUnavailable)
    if (!removal.ok) return failedOutcome(reasons.leftoverUnknownEntry, 0, removal.error ?? 'the empty leftover directory could not be removed')
    if (!removal.removed) {
      try {
        const still = await store.lstat(candidatePath)
        if (!still) return alreadyGone()
        return keep(reasons.leftoverUnknownEntry)
      } catch (error) {
        if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return alreadyGone()
        return keep(reasons.leftoverUnknownEntry)
      }
    }
    return { ok: true, removed: true, outcome: /** @type {const} */ ('removed'), attempted: true, linksUnlinked: 0 }
  }
  // Link-only shape: fresh state/reference/reservation/plan and every current
  // entry are revalidated together immediately before the first unlink. A
  // shape change before any unlink is a pure keep with zero activity.
  let validated = initial.validated
  if (recheck) {
    const checked = await recheck()
    const refused = recheckAccepted(checked)
    if (refused) return refused
    const latest = await inspectRemovalEntries({ ...inspectionInput, links: registeredLeftoverLinks(checked.state) })
    if (latest.aborted) return abortedResult()
    if (latest.vanished) return alreadyGone()
    if (latest.keepReason) return keep(latest.keepReason)
    if (latest.names.length === 0) return keep(reasons.leftoverUnknownEntry)
    validated = latest.validated
    if (aborted(signal)) return abortedResult()
  }
  // 3. Second pass unlinks validated links only, each revalidated immediately
  // before its own unlink. A failure after an earlier unlink is a truthful
  // partial failure; a fresh normal trigger can classify the remaining shell.
  let linksUnlinked = 0
  for (const link of validated) {
    if (aborted(signal)) {
      return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, 'the leftover cleanup was aborted after partially unlinking its registered links')
    }
    const check = await validateRecordedLink(store, resolve, link.entryPath, link.record, reasons)
    if (!check.ok) {
      if (linksUnlinked === 0) return keep(check.reason)
      return failedOutcome(check.reason, linksUnlinked, `the registered link ${link.name} changed before it could be unlinked`)
    }
    try {
      await store.unlink(link.entryPath)
    } catch (error) {
      return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, `the registered link ${link.name} could not be unlinked: ${errorText(error)}`)
    }
    linksUnlinked += 1
  }
  // 4. Require the directory to be empty immediately before non-recursive rmdir.
  let remaining
  try {
    remaining = await store.readdir(candidatePath)
  } catch (error) {
    return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, `the leftover directory could not be re-read after unlinking: ${errorText(error)}`)
  }
  if (!Array.isArray(remaining) || remaining.length > 0) {
    return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, 'the leftover directory was not empty after its registered links were unlinked')
  }
  const removal = await removeEmptyDirectory(store, candidatePath)
  if (!removal.available) return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, removal.reason ?? 'empty-directory removal is unavailable')
  if (!removal.ok) return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, removal.error ?? 'the emptied leftover directory could not be removed')
  if (!removal.removed) return failedOutcome(reasons.leftoverUnknownEntry, linksUnlinked, 'the emptied leftover directory remained after link removal')
  return { ok: true, removed: true, outcome: /** @type {const} */ ('removed'), attempted: true, linksUnlinked }
}

/**
 * Execute one shortlisted category-F leftover candidate inside the runtime's
 * single repo round. The Git operation right is taken alone. Fresh persisted
 * state and fresh facts are read and the pure plan must choose `remove` /
 * `eligible` for the exact direct-child path; the plan is re-read once more
 * immediately before any unlink/rmdir. Success writes no state and appends one
 * `category:"leftover"` `removed` activity row; a real failed/partial attempt
 * appends one truthful `failed` row; pure keeps and already-gone races append
 * nothing. No state hook fires, so neither success nor failure self-triggers.
 * @param {any} engine helpers supplied by autoCleanup (fresh state/plan/activity/logging/phase labels)
 * @param {any} tower
 * @param {{ category: string, missionId: string | null, path: string | null, action: string, reason: string }} candidate
 * @param {{ settings: any, now: () => number, disposed: () => boolean, signal?: any, probeOptions: any, removalOptions: any, log?: any, observeLiveness?: any }} context
 */
export async function executeLeftoverCandidate(engine, tower, candidate, context) {
  const { loadFreshState, readFreshPlan, appendCleanupActivityBestEffort, errorText: describeError, logWarn, autoPhase, autoTool } = engine
  const { settings, now, disposed, signal, probeOptions, log, observeLiveness } = context
  /** @type {any} */
  let phaseResult
  try {
    phaseResult = await tower.deps.store.withGitLock(tower.paths, async () => {
      if (disposed() || aborted(signal)) return { phase: 'aborted' }
      const fresh = await loadFreshState(tower)
      const initialEvidence = await readFreshPlan(tower, fresh, settings, probeOptions, { now, observeLiveness })
      if (disposed() || aborted(signal)) return { phase: 'aborted' }
      /** @param {any} planEvidence */
      const locateIn = (planEvidence) => {
        const decision = planEvidence.plan.decisions.find(
          (entry) => entry.category === 'leftover' && typeof entry.path === 'string' && pathKey(entry.path) === pathKey(candidate.path),
        )
        if (!decision || decision.action !== 'remove' || decision.reason !== CLEANUP_PLAN_REASONS.eligible || typeof decision.path !== 'string') {
          return { decision: null, observation: null, reason: decision?.reason ?? 'no-longer-present' }
        }
        const entries = Array.isArray(planEvidence.leftovers?.entries) ? planEvidence.leftovers.entries : []
        const observation = entries.find(
          (entry) => entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && pathKey(entry.path) === pathKey(decision.path),
        )
        return { decision, observation, reason: decision.reason }
      }
      const initial = locateIn(initialEvidence)
      if (!initial.decision || !initial.observation || typeof initial.observation.canonicalPath !== 'string') {
        return { phase: 'kept', reason: initial.decision ? initial.observation ? CLEANUP_PLAN_REASONS.directoryUnavailable : initial.decision.reason : initial.reason }
      }
      const capture = {
        path: initial.decision.path,
        canonicalPath: initial.observation.canonicalPath,
        root: initialEvidence.root,
        canonicalRoot: initialEvidence.canonicalRoot,
      }
      // Immediate pre-mutation revalidation supplied to the physical helper: it
      // re-reads fresh persisted state, the fresh pure plan and the pure
      // observation right before the first rmdir/unlink attempt, still inside
      // this repository Git operation right.
      const freshRecheck = async () => {
        if (disposed() || aborted(signal)) return { aborted: true }
        const state = await loadFreshState(tower)
        if (disposed() || aborted(signal)) return { aborted: true }
        const planEvidence = await readFreshPlan(tower, state, settings, probeOptions, { now, observeLiveness })
        if (disposed() || aborted(signal)) return { aborted: true }
        const found = locateIn(planEvidence)
        if (!found.decision || !found.observation || typeof found.observation.canonicalPath !== 'string') {
          return {
            aborted: false,
            eligible: false,
            reason: found.decision ? CLEANUP_PLAN_REASONS.directoryUnavailable : found.reason,
          }
        }
        return {
          aborted: false,
          eligible: true,
          state,
          canonicalPath: found.observation.canonicalPath,
          canonicalRoot: planEvidence.canonicalRoot,
          decision: found.decision,
        }
      }
      const removal = await removeRegisteredLeftover(tower, {
        path: capture.path,
        canonicalPath: capture.canonicalPath,
        root: capture.root,
        canonicalRoot: capture.canonicalRoot,
        state: fresh,
        recheck: freshRecheck,
        signal: signal ?? null,
      })
      if (removal.outcome === 'removed') return { phase: 'leftover-removed', capture, removal }
      if (removal.outcome === 'failed') return { phase: 'removal-failed', capture, removal }
      if (removal.outcome === 'aborted') return { phase: 'aborted' }
      if (removal.outcome === 'already-gone') return { phase: 'already-gone', capture }
      return { phase: 'kept', reason: removal.reason }
    }, tower.gitMutexOptions({ phase: autoPhase, signal: signal ?? undefined, tool: autoTool }))
  } catch (error) {
    // Lock/Git-authority errors before the physical step stay best-effort and
    // never create an activity row or self-trigger an extra round.
    logWarn(log, `auto-cleanup Git phase failed for leftover directory ${candidate.path}`, error)
    return { path: candidate.path, outcome: 'error', error: describeError(error) }
  }
  if (phaseResult?.phase === 'aborted') return { path: candidate.path, outcome: 'aborted' }
  if (phaseResult?.phase === 'leftover-removed') {
    // Success: no state write, exactly one removed leftover activity row. It is
    // emitted even if disposal raced after the physical deletion completed.
    const capture = phaseResult.capture
    const removal = phaseResult.removal
    const at = now()
    const linkCount = Number.isInteger(removal.linksUnlinked) ? removal.linksUnlinked : 0
    const linkNote = linkCount > 0
      ? ` (${linkCount} Tower-registered dependency link${linkCount === 1 ? '' : 's'} unlinked; targets untouched)`
      : ''
    const row = buildCleanupActivity({
      at,
      text: `auto-cleanup removed leftover directory at ${capture.path}${linkNote}`,
      category: 'leftover',
      path: capture.path,
      outcome: 'removed',
    })
    await appendCleanupActivityBestEffort(tower, row, log)
    return { path: capture.path, outcome: 'removed', linksUnlinked: linkCount }
  }
  if (phaseResult?.phase === 'removal-failed') {
    // Failure/partial: no state write, exactly one truthful failed activity row.
    const capture = phaseResult.capture
    const removal = phaseResult.removal
    if (removal.attempted !== true) return { path: capture.path, outcome: 'kept', reason: removal.keepReason ?? CLEANUP_PLAN_REASONS.ownershipUnclear }
    const reason = CLEANUP_FAILURE_REASONS.removalFailed
    const error = typeof removal.error === 'string' && removal.error.length > 0 ? removal.error : 'the leftover directory removal did not complete'
    const at = now()
    const linkCount = Number.isInteger(removal.linksUnlinked) ? removal.linksUnlinked : 0
    const row = buildCleanupActivity({
      at,
      text: `auto-cleanup failed to remove leftover directory at ${capture.path}: ${reason}${linkCount > 0 ? ` after unlinking ${linkCount} registered dependency link${linkCount === 1 ? '' : 's'}` : ''}`,
      category: 'leftover',
      path: capture.path,
      outcome: 'failed',
      reason,
      error,
    })
    await appendCleanupActivityBestEffort(tower, row, log)
    return {
      path: capture.path,
      outcome: 'failed',
      reason,
      error,
      ...(linkCount > 0 ? { linksUnlinked: linkCount } : {}),
    }
  }
  if (phaseResult?.phase === 'already-gone') return { path: phaseResult.capture?.path ?? candidate.path, outcome: 'kept', reason: 'already-gone' }
  if (phaseResult?.phase === 'kept') return { path: candidate.path, outcome: 'kept', reason: phaseResult.reason }
  if (disposed() || aborted(signal)) return { path: candidate.path, outcome: 'aborted' }
  return { path: candidate.path, outcome: 'kept', reason: phaseResult?.reason ?? CLEANUP_PLAN_REASONS.ownershipUnclear }
}
