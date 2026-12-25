// #411: read-only category-F observation for the cleanup view and automatic
// runtime. It enumerates only direct child directories of the effective
// worktree root, inspects their immediate entries with lstat (never recursing
// through a link or nested directory) and resolves link/target identities for
// the pure rules in domain/integration/cleanup-leftovers.js. Nothing here acquires
// a lock, writes state/activity, deletes, or follows a link for removal.
// @ts-check
import path from 'node:path'
import { registeredLeftoverLinks } from '../domain/integration/cleanup-leftovers.js'

/** @param {unknown} signal @returns {boolean} */
function aborted(signal) {
  return /** @type {any} */ (signal)?.aborted === true
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} error @returns {string} */
function errorCode(error) {
  return String(/** @type {any} */ (error)?.code ?? '')
}

/** @returns {{ available: boolean, reason: string | null, entries: any[], registeredTargets: any[] }} */
function emptyObservation(available, reason) {
  return { available, reason, entries: [], registeredTargets: [] }
}

/**
 * Inspect one immediate child entry with lstat only. `unknown` is returned for
 * an unavailable/stale lstat result so the pure rule keeps the containing shell
 * instead of treating an unreadable child as proof of emptiness.
 * @param {any} store
 * @param {string} entryPath
 * @returns {Promise<{ vanished: boolean, info: any, state: 'link'|'directory'|'file'|'unknown' }>}
 */
async function classifyEntry(store, entryPath) {
  let info
  try {
    info = await store.lstat(entryPath)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return { vanished: true, info: null, state: 'unknown' }
    }
    return { vanished: false, info: null, state: 'unknown' }
  }
  if (info === null || info === undefined) return { vanished: false, info: null, state: 'unknown' }
  try {
    if (typeof info.isSymbolicLink !== 'function' || typeof info.isDirectory !== 'function') {
      return { vanished: false, info, state: 'unknown' }
    }
    if (info.isSymbolicLink() === true) return { vanished: false, info, state: 'link' }
    if (info.isDirectory() === true) return { vanished: false, info, state: 'directory' }
    return { vanished: false, info, state: 'file' }
  } catch {
    return { vanished: false, info, state: 'unknown' }
  }
}

/**
 * Observe one immediate child of a candidate directory. A symbolic link is
 * classified only by read-only identity probes: its canonical target (when it
 * resolves) and whether that target is an existing directory. A dangling or
 * unresolved link stays a `link` with no target; it is never guessed to be a
 * file or an owned link. Real directories are never descended into.
 * @param {any} tower
 * @param {string} entryPath
 * @param {string} name
 */
async function observeChild(tower, entryPath, name) {
  const store = tower.deps.store
  const classified = await classifyEntry(store, entryPath)
  if (classified.vanished) return null
  if (classified.state !== 'link') {
    return { name, path: entryPath, state: classified.state, targetCanonical: null, targetIsDirectory: false }
  }
  const resolve = tower.deps?.ownership?.canonicalPath
  let targetCanonical = null
  if (typeof resolve === 'function') {
    try {
      const resolved = await resolve(entryPath)
      if (typeof resolved === 'string' && resolved.length > 0 && path.isAbsolute(resolved)) targetCanonical = resolved
    } catch {
      targetCanonical = null
    }
  }
  let targetIsDirectory = false
  if (typeof store.stat === 'function') {
    try {
      const targetInfo = await store.stat(entryPath)
      targetIsDirectory = targetInfo !== null && targetInfo !== undefined && typeof targetInfo.isDirectory === 'function' && targetInfo.isDirectory() === true
    } catch {
      targetIsDirectory = false
    }
  }
  return { name, path: entryPath, state: 'link', targetCanonical, targetIsDirectory }
}

/**
 * Observe the immediate children of one candidate shell directory. `available`
 * is false when enumeration is unsupported/failed or the observation was
 * aborted; callers then keep the shell instead of assuming it is empty.
 * @param {any} tower
 * @param {string} dir
 * @param {any} signal
 */
async function observeChildren(tower, dir, signal) {
  const store = tower.deps.store
  if (typeof store.readdir !== 'function') return { available: false, reason: 'directory-unavailable', children: [], cancelled: false }
  let names
  try {
    names = await store.readdir(dir)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return { available: false, reason: 'directory-unavailable', children: [], cancelled: false }
    return { available: false, reason: 'directory-unavailable', children: [], cancelled: false }
  }
  if (!Array.isArray(names)) return { available: false, reason: 'directory-unavailable', children: [], cancelled: false }
  const children = []
  for (const name of [...names].map(String).sort()) {
    if (aborted(signal)) return { available: false, reason: 'cancelled', children: [], cancelled: true }
    const observed = await observeChild(tower, path.join(dir, name), name)
    if (observed) children.push(observed)
  }
  return { available: true, reason: null, children, cancelled: false }
}

/**
 * Observe canonical identity evidence for every baseline link target recorded
 * by Tower. A target that cannot be canonicalized or is not a directory remains
 * explicit as null/false so the pure rule keeps matching links unverifiable.
 * @param {any} tower
 * @param {any} state
 * @param {any} signal
 */
async function observeRegisteredTargets(tower, state, signal) {
  const store = tower.deps.store
  const resolve = tower.deps?.ownership?.canonicalPath
  const targets = []
  const seen = new Set()
  for (const link of registeredLeftoverLinks(state)) {
    if (seen.has(link.target)) continue
    seen.add(link.target)
    if (aborted(signal)) break
    let canonicalPath = null
    if (typeof resolve === 'function') {
      try {
        const resolved = await resolve(link.target)
        if (typeof resolved === 'string' && resolved.length > 0 && path.isAbsolute(resolved)) canonicalPath = resolved
      } catch {
        canonicalPath = null
      }
    }
    let isDirectory = false
    if (typeof store.stat === 'function') {
      try {
        const info = await store.stat(link.target)
        isDirectory = info !== null && info !== undefined && typeof info.isDirectory === 'function' && info.isDirectory() === true
      } catch {
        isDirectory = false
      }
    }
    targets.push({ target: link.target, canonicalPath, isDirectory })
  }
  return targets
}

/**
 * Read-only scan of the effective worktree root for category F (#411). Returns
 * normalized observations only: root-level regular files and links are not
 * candidates, real child directories carry their canonical path and immediate
 * entries, and unknown/unreadable entries are reported as `unknown` so the pure
 * plan keeps them. No path is created, modified or removed; no lock is taken.
 * @param {{ tower: any, state: any, root: string, canonicalRoot: string | null, signal?: any }} input
 */
export async function observeLeftoverRoot(input) {
  const { tower, state, root, signal } = input
  const store = tower?.deps?.store
  if (!store || typeof store.readdir !== 'function' || typeof store.lstat !== 'function') {
    return emptyObservation(false, 'directory-unavailable')
  }
  if (aborted(signal)) return emptyObservation(false, 'cancelled')
  const registeredTargets = await observeRegisteredTargets(tower, state, signal)
  if (aborted(signal)) return emptyObservation(false, 'cancelled')
  let names
  try {
    names = await store.readdir(root)
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      return { available: true, reason: null, entries: [], registeredTargets }
    }
    return emptyObservation(false, 'directory-unavailable')
  }
  if (!Array.isArray(names)) return emptyObservation(false, 'directory-unavailable')
  const resolve = tower.deps?.ownership?.canonicalPath
  const entries = []
  for (const name of [...names].map(String).sort()) {
    if (aborted(signal)) return emptyObservation(false, 'cancelled')
    const entryPath = path.join(root, name)
    const classified = await classifyEntry(store, entryPath)
    if (classified.vanished) continue
    if (classified.state === 'unknown') {
      entries.push({ name, path: entryPath, state: 'unknown', canonicalPath: null, childrenAvailable: false, children: [] })
      continue
    }
    // Only real, non-symlink immediate directories are category-F candidates.
    if (classified.state !== 'directory') continue
    let canonicalPath = null
    if (typeof resolve === 'function') {
      try {
        const resolved = await resolve(entryPath)
        if (typeof resolved === 'string' && resolved.length > 0 && path.isAbsolute(resolved)) canonicalPath = resolved
      } catch {
        canonicalPath = null
      }
    }
    if (aborted(signal)) return emptyObservation(false, 'cancelled')
    const children = await observeChildren(tower, entryPath, signal)
    if (children.cancelled) return emptyObservation(false, 'cancelled')
    entries.push({
      name,
      path: entryPath,
      state: 'directory',
      canonicalPath,
      childrenAvailable: children.available,
      childrenReason: children.reason,
      children: children.children,
    })
  }
  return { available: true, reason: null, entries, registeredTargets }
}
