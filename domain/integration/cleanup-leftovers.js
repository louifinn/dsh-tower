// #411: pure category-F rules for direct child directories of the effective
// worktree root that are either truly empty or hold only Tower-registered
// `node_modules` directory links whose resolved target identity matches the
// baseline link target recorded by Tower. Kept in its own pure module so the
// combined plan stays within the single-file budget. Nothing here reads the
// filesystem/Git/state file/locks/clocks, deletes or writes anything.
// @ts-check
import path from 'node:path'
import { expandReviewCheckoutAliasKeys } from './cleanup-review-checkout.js'

const CASE_INSENSITIVE = process.platform === 'win32'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {string} value @returns {string} */
function pathKey(value) {
  const resolved = path.resolve(value)
  return CASE_INSENSITIVE ? resolved.toLowerCase() : resolved
}

/** @param {unknown} value @returns {value is string} */
function isAbsolutePath(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value)
}

/** @param {string} root @param {string} candidate @returns {boolean} */
function isDirectChild(root, candidate) {
  const rootKey = pathKey(root)
  const candidateKey = pathKey(candidate)
  if (rootKey === candidateKey) return false
  return pathKey(path.dirname(candidateKey)) === rootKey
}

/**
 * Whether a normalized path key names `expected` directly or through the
 * configured-root <-> canonical-root alias pair. Pure path arithmetic only.
 * @param {string} candidateKey @param {Set<string>} expectedKeys @param {string} root @param {string | null} canonicalRoot
 */
function aliasKeyMatches(candidateKey, expectedKeys, root, canonicalRoot) {
  if (expectedKeys.has(candidateKey)) return true
  for (const expanded of expandReviewCheckoutAliasKeys(candidateKey, root, canonicalRoot)) {
    if (expectedKeys.has(expanded)) return true
  }
  return false
}

/**
 * Normalized path keys for one path under the configured-root <-> canonical-root
 * alias pair. Shared with the category-F physical helper so its just-before-
 * unlink identity check matches the pure plan's alias handling exactly.
 * @param {string} value @param {string} root @param {string | null} canonicalRoot
 * @returns {Set<string>}
 */
export function leftoverAliasKeys(value, root, canonicalRoot) {
  const keys = new Set([pathKey(value)])
  for (const expanded of expandReviewCheckoutAliasKeys(pathKey(value), root, canonicalRoot)) keys.add(expanded)
  return keys
}

/**
 * Whether `value` matches any normalized expected key directly or via an alias.
 * @param {string} value @param {Set<string>} expectedKeys @param {string} root @param {string | null} canonicalRoot
 * @returns {boolean}
 */
export function leftoverKeyMatches(value, expectedKeys, root, canonicalRoot) {
  return aliasKeyMatches(pathKey(value), expectedKeys, root, canonicalRoot)
}

/**
 * Pure normalization of Tower's recorded `worktree.nodeModulesLink` records.
 * Only records that name an absolute target and an absolute `<worktree>/node_modules`
 * link path are owner evidence; malformed/relative records authorize nothing.
 * Stamped worktrees are deliberately included: their released shell can still
 * carry the link Tower recorded before the checkout was removed, regardless of
 * mission status. Returns one record per mission worktree position.
 * @param {any} state
 * @returns {Array<{ owner: string, missionId: string | null, worktreePath: string, linkPath: string, target: string }>}
 */
export function registeredLeftoverLinks(state) {
  const links = []
  const missions = Array.isArray(state?.missions) ? state.missions : []
  for (let index = 0; index < missions.length; index += 1) {
    const mission = missions[index]
    if (!isObject(mission)) continue
    const worktree = mission.worktree
    if (!isObject(worktree) || !isAbsolutePath(worktree.path)) continue
    const record = worktree.nodeModulesLink
    if (!isObject(record) || !isAbsolutePath(record.target)) continue
    const rawLinkPath = typeof record.path === 'string' && record.path.length > 0
      ? record.path
      : path.join(worktree.path, 'node_modules')
    if (!isAbsolutePath(rawLinkPath)) continue
    const linkPath = path.resolve(rawLinkPath)
    if (path.basename(linkPath).toLowerCase() !== 'node_modules') continue
    const worktreePath = path.resolve(worktree.path)
    if (pathKey(path.dirname(linkPath)) !== pathKey(worktreePath)) continue
    links.push({
      owner: `worktree:${index}`,
      missionId: typeof mission.id === 'string' ? mission.id : null,
      worktreePath,
      linkPath,
      target: record.target,
    })
  }
  return links
}

/** @param {unknown} registration @param {any} reasons */
function registrationUnavailableReason(registration, reasons) {
  const reason = isObject(registration) ? registration.reason : null
  if (
    reason === reasons.gitUnavailable ||
    reason === reasons.gitTimeout ||
    reason === reasons.cancelled ||
    reason === reasons.worktreeListFailed
  ) return reason
  return reasons.worktreeListFailed
}

/** @param {any} entry @param {Set<string>} candidateKeys @param {string} root @param {string | null} canonicalRoot @returns {boolean} */
function registrationMatchesCandidate(entry, candidateKeys, root, canonicalRoot) {
  if (!isObject(entry)) return false
  if (isAbsolutePath(entry.canonicalPath) && aliasKeyMatches(pathKey(entry.canonicalPath), candidateKeys, root, canonicalRoot)) return true
  if (isAbsolutePath(entry.path) && aliasKeyMatches(pathKey(entry.path), candidateKeys, root, canonicalRoot)) return true
  return false
}

/**
 * Pure classification of one observed child entry inside a non-empty candidate
 * directory. Returns null only when the child is a Tower-registered
 * `node_modules` directory link whose resolved canonical target equals the
 * recorded baseline target, or a stable keep reason otherwise.
 * @param {any} child @param {Array<{ owner: string, worktreePath: string, linkPath: string, target: string }>} links
 * @param {Map<string, { canonicalPath: string | null, isDirectory: boolean }>} targetEvidence
 * @param {Set<string>} candidateKeys @param {string} root @param {string | null} canonicalRoot @param {any} reasons
 * @returns {string | null}
 */
function childKeepReason(child, links, targetEvidence, candidateKeys, root, canonicalRoot, reasons) {
  if (!isObject(child)) return reasons.leftoverUnknownEntry
  const state = typeof child.state === 'string' ? child.state : 'unknown'
  if (state === 'directory') return reasons.leftoverDirectory
  if (state === 'file' || state === 'other' || state === 'missing') return reasons.leftoverFile
  if (state !== 'link') return reasons.leftoverUnknownEntry
  if (!isAbsolutePath(child.path)) return reasons.leftoverUnknownEntry
  const childKeys = new Set([pathKey(child.path)])
  for (const expanded of expandReviewCheckoutAliasKeys(pathKey(child.path), root, canonicalRoot)) childKeys.add(expanded)
  const recordMatches = links.filter(
    (link) =>
      aliasKeyMatches(pathKey(link.linkPath), childKeys, root, canonicalRoot) &&
      aliasKeyMatches(pathKey(link.worktreePath), candidateKeys, root, canonicalRoot),
  )
  if (recordMatches.length === 0) return reasons.leftoverUnregisteredLink
  if (recordMatches.length > 1) return reasons.ownershipUnclear
  if (child.targetIsDirectory !== true) {
    return typeof child.targetCanonical === 'string' && child.targetCanonical.length > 0
      ? reasons.leftoverLinkNotDirectory
      : reasons.leftoverLinkUnresolvable
  }
  if (!isAbsolutePath(child.targetCanonical)) return reasons.leftoverLinkUnresolvable
  const expected = targetEvidence.get(recordMatches[0].target)
  if (!isObject(expected) || expected.isDirectory !== true || !isAbsolutePath(expected.canonicalPath)) {
    return reasons.leftoverLinkUnverifiable
  }
  if (pathKey(expected.canonicalPath) !== pathKey(child.targetCanonical)) return reasons.leftoverLinkMismatch
  return null
}

/**
 * Decide every observed direct child directory of the effective worktree root
 * for category F (#411). Only observations gathered from the live filesystem
 * produce rows; omitted observations produce none so the pure A-E slices stay
 * unchanged. Each returned row is `{ category:'leftover', missionId:null, path,
 * action, reason, advisories:[] }` in observation order. A directory claimed by
 * any live state record, reserved for an in-flight provision, registered as a
 * Git worktree (including advisory-only E orphans), nested/outside the root,
 * unreadable or holding anything other than valid registered links is kept with
 * a stable reason. Master/category switches only turn an otherwise eligible
 * `remove` into `auto-cleanup-disabled`/`category-disabled`. No input is
 * mutated and nothing is removed or written here.
 * @param {{ state?: any, claims?: any[], reservedKeys?: Set<string>, root?: string, canonicalRoot?: string | null, settings?: any, registered?: any, cancelled?: boolean, leftovers?: any, reasons?: any, category?: string }} input
 */
export function decideLeftoverDecisions(input = {}) {
  const {
    state, claims, reservedKeys, root, canonicalRoot, settings, registered, cancelled, leftovers, reasons, category,
  } = input
  if (!isObject(leftovers)) return []
  const observedEntries = Array.isArray(leftovers.entries) ? leftovers.entries : []
  if (observedEntries.length === 0) return []
  const rootPath = typeof root === 'string' ? root : ''
  const canonical = typeof canonicalRoot === 'string' && canonicalRoot.length > 0 ? canonicalRoot : null
  const claimsList = Array.isArray(claims) ? claims : []
  const reserved = reservedKeys instanceof Set ? reservedKeys : new Set()
  const settingsBag = isObject(settings) ? settings : {}
  const links = registeredLeftoverLinks(state)
  /** @type {Map<string, { canonicalPath: string | null, isDirectory: boolean }>} */
  const targetEvidence = new Map()
  if (Array.isArray(leftovers.registeredTargets)) {
    for (const target of leftovers.registeredTargets) {
      if (!isObject(target) || typeof target.target !== 'string' || target.target.length === 0) continue
      if (!targetEvidence.has(target.target)) {
        targetEvidence.set(target.target, {
          canonicalPath: isAbsolutePath(target.canonicalPath) ? target.canonicalPath : null,
          isDirectory: target.isDirectory === true,
        })
      }
    }
  }
  const decisions = []
  for (const observed of observedEntries) {
    if (!isObject(observed)) continue
    const outPath = isAbsolutePath(observed.path)
      ? path.resolve(observed.path)
      : (typeof observed.name === 'string' && observed.name.length > 0 && rootPath.length > 0 ? path.resolve(path.join(rootPath, observed.name)) : null)
    /** @param {'remove'|'keep'} action @param {string} reason */
    const decide = (action, reason) => ({ category, missionId: null, path: outPath, action, reason, advisories: [] })
    /** @param {string} reason */
    const keep = (reason) => decide('keep', reason)
    const observedState = typeof observed.state === 'string' ? observed.state : 'unknown'
    if (observedState === 'unknown' || observedState === 'unavailable') {
      decisions.push(keep(observedState === 'unavailable' ? reasons.directoryUnavailable : reasons.leftoverUnknownEntry))
      continue
    }
    // The observer only submits real lstat directories; anything else is never F.
    if (observedState !== 'directory') continue
    if (cancelled) {
      decisions.push(keep(reasons.cancelled))
      continue
    }
    if (!canonical || rootPath.length === 0) {
      decisions.push(keep(reasons.rootUnavailable))
      continue
    }
    if (!isAbsolutePath(observed.canonicalPath)) {
      decisions.push(keep(reasons.directoryUnavailable))
      continue
    }
    const canonicalPath = path.resolve(observed.canonicalPath)
    if (!isDirectChild(canonical, canonicalPath)) {
      decisions.push(keep(reasons.pathOutsideRoot))
      continue
    }
    /** @type {Set<string>} */
    const candidateKeys = new Set([pathKey(canonicalPath)])
    if (outPath) {
      candidateKeys.add(pathKey(outPath))
      for (const expanded of expandReviewCheckoutAliasKeys(pathKey(outPath), rootPath, canonical)) candidateKeys.add(expanded)
    }
    for (const expanded of expandReviewCheckoutAliasKeys(pathKey(canonicalPath), rootPath, canonical)) candidateKeys.add(expanded)

    if (claimsList.some((claim) => isObject(claim) && typeof claim.key === 'string' && aliasKeyMatches(claim.key, candidateKeys, rootPath, canonical))) {
      decisions.push(keep(reasons.stateReferenced))
      continue
    }
    if ([...reserved].some((key) => aliasKeyMatches(String(key), candidateKeys, rootPath, canonical))) {
      decisions.push(keep(reasons.activeReservation))
      continue
    }
    if (!isObject(registered) || registered.available !== true) {
      decisions.push(keep(registrationUnavailableReason(registered, reasons)))
      continue
    }
    const entries = Array.isArray(registered.entries) ? registered.entries : []
    if (entries.some((entry) => registrationMatchesCandidate(entry, candidateKeys, rootPath, canonical))) {
      decisions.push(keep(reasons.registeredWorktree))
      continue
    }
    if (observed.childrenAvailable !== true || !Array.isArray(observed.children)) {
      decisions.push(keep(reasons.directoryUnavailable))
      continue
    }
    const children = [...observed.children].sort((left, right) => String(left?.name ?? '').localeCompare(String(right?.name ?? '')))
    let keepReason = null
    for (const child of children) {
      const reason = childKeepReason(child, links, targetEvidence, candidateKeys, rootPath, canonical, reasons)
      if (reason !== null) {
        keepReason = reason
        break
      }
    }
    if (keepReason !== null) {
      decisions.push(keep(keepReason))
      continue
    }
    if (settingsBag.enabled === false) {
      decisions.push(keep(reasons.autoCleanupDisabled))
      continue
    }
    if (settingsBag.includeLeftovers === false) {
      decisions.push(keep(reasons.categoryDisabled))
      continue
    }
    decisions.push(decide('remove', reasons.eligible))
  }
  return decisions
}
