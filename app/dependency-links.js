// #218/#345/#264: dependency-link identity and worktree node_modules linking.
// Extracted from app/spawn.js so the spawn ledger keeps room under the
// 800-line architecture ceiling; behavior is unchanged.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import { shapeFor } from '../domain/shapes/index.js'

/**
 * #345: canonical identity of the link at a recorded path against the recorded
 * target. Only `match` (same canonical path, case-folded on Windows) proves the
 * link is Tower's own; `mismatch` and `unverifiable` keep it, never unlink it.
 * @param {((value: string) => Promise<string>) | null | undefined} resolve @param {string} linkPath @param {string} target
 * @returns {Promise<{ status: 'match' | 'mismatch' | 'unverifiable', actual?: string, expected?: string, error?: string }>}
 */
export async function linkTargetIdentity(resolve, linkPath, target) {
  if (typeof resolve !== 'function') return { status: 'unverifiable', error: 'the canonical-path resolver is unavailable' }
  try {
    const [actual, expected] = await Promise.all([resolve(linkPath), resolve(target)])
    const a = path.resolve(actual)
    const b = path.resolve(expected)
    const same = process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
    return same ? { status: 'match', actual, expected } : { status: 'mismatch', actual, expected }
  } catch (error) {
    return { status: 'unverifiable', error: String(error?.message ?? error).slice(0, 160) }
  }
}

/** #345: why a recorded link whose target identity is not `match` is kept. */
export function linkTargetKeepReason(identity, target) {
  if (identity.status === 'mismatch') {
    return `retargeted node_modules link kept in place: it resolves to ${identity.actual} instead of the recorded target ${identity.expected ?? target}, so it is treated as unrecorded`
  }
  return `recorded node_modules link kept in place: its target could not be verified against the recorded target ${target} (${identity.error ?? 'canonical path unavailable'}), so it is treated as unrecorded`
}

/** lstat the recorded link path without following it; `known: false` means the store exposes no lstat (or refused the probe), so the caller falls back to `exists()`. @param {any} store @param {string} linkPath @returns {Promise<{ known: boolean, exists: boolean, link: boolean }>} */
async function inspectLinkEntry(store, linkPath) {
  if (typeof store.lstat !== 'function') return { known: false, exists: false, link: false }
  try {
    const info = await store.lstat(linkPath)
    return {
      known: true,
      exists: info !== null && info !== undefined,
      link: typeof info?.isSymbolicLink === 'function' && info.isSymbolicLink() === true,
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { known: true, exists: false, link: false }
    return { known: false, exists: false, link: false }
  }
}

/** @param {string} left @param {string} right @returns {boolean} */
function sameDependencyPath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * #395: whether the worktree still carries exactly Tower's recorded
 * `node_modules` link. Completion may excuse this one untracked entry only
 * when the record names `<worktree>/node_modules`, the path still exists as
 * a link (not a real directory or file), and its canonical target is the
 * recorded target directory. A missing, unrecorded, replaced, dangling, or
 * retargeted link, an unreadable store, or an unavailable canonical resolver
 * fails closed as not intact, so none of them can be exempted. Ownership is
 * read-only here: teardown and doctor keep using their own existing checks.
 * @param {any} tower @param {any} worktree @returns {Promise<boolean>}
 */
export async function recordedDependencyLinkIsIntact(tower, worktree) {
  const record = worktree?.nodeModulesLink
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false
  if (typeof record.target !== 'string' || record.target.length === 0) return false
  if (typeof worktree.path !== 'string' || worktree.path.length === 0) return false
  const linkPath = path.join(worktree.path, 'node_modules')
  if (record.path !== undefined) {
    if (typeof record.path !== 'string' || record.path.length === 0 || !sameDependencyPath(record.path, linkPath)) return false
  }
  const store = tower?.deps?.store
  if (!store) return false
  const entry = await inspectLinkEntry(store, linkPath)
  if (!entry.known || !entry.exists || !entry.link) return false
  const identity = await linkTargetIdentity(tower.deps?.ownership?.canonicalPath, linkPath, record.target)
  if (identity.status !== 'match') return false
  let targetInfo = null
  try {
    targetInfo = typeof store.stat === 'function' ? await store.stat(record.target) : null
  } catch {
    targetInfo = null
  }
  return targetInfo !== null && targetInfo !== undefined && targetInfo.isDirectory?.() === true
}

/**
 * Normalize either `vcs.worktreeChanges` structured entries or raw
 * `git status --porcelain` output into `{ status, path, origPath }` entries.
 * Anything not shaped like a complete status entry is rejected, never guessed.
 * @param {any} changes
 * @returns {Array<{ status: string, path: string, origPath: string | null }> | null}
 */
function completionStatusEntries(changes) {
  /** @type {Array<{ status: string, path: string, origPath: string | null }>} */
  const entries = []
  if (typeof changes === 'string') {
    for (const raw of changes.split('\n')) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line.length === 0) continue
      if (line.length < 4 || line.charAt(2) !== ' ') return null
      entries.push({ status: line.slice(0, 2), path: line.slice(3).trim(), origPath: null })
    }
    return entries
  }
  if (!Array.isArray(changes)) return null
  for (const entry of changes) {
    if (!entry || typeof entry !== 'object' || typeof entry.status !== 'string' || typeof entry.path !== 'string') return null
    if (entry.origPath !== undefined && entry.origPath !== null && typeof entry.origPath !== 'string') return null
    entries.push({ status: entry.status, path: entry.path, origPath: entry.origPath ?? null })
  }
  return entries
}

/**
 * #395: true only when a mission worktree's Git changes consist of the single
 * untracked entry for its intact recorded `node_modules` link. Accepts the
 * structured entries from the optional VCS `worktreeChanges` port reader, with raw
 * `git status --porcelain` text as the fallback for adapters without that
 * method. POSIX reports the symlink as `?? node_modules`; a Windows junction
 * can appear as `?? node_modules/`. Any other entry (staged, tracked,
 * renamed, untracked, or a different path), any additional untracked file, a
 * clean status, a sandbox cwd, or a non-intact link answers false. This is a
 * completion-only predicate; it never changes git's ignore rules or the
 * generic `isClean` check.
 * @param {any} tower @param {any} mission @param {string} cwd @param {any} changes @returns {Promise<boolean>}
 */
export async function onlyRecordedDependencyLinkUntracked(tower, mission, cwd, changes) {
  const worktree = mission?.worktree
  if (!worktree || typeof worktree.path !== 'string' || worktree.path.length === 0) return false
  if (typeof cwd !== 'string' || !sameDependencyPath(cwd, worktree.path)) return false
  const entries = completionStatusEntries(changes)
  if (entries === null || entries.length !== 1) return false
  const entry = entries[0]
  if (entry.status !== '??' || entry.origPath !== null) return false
  const listed = entry.path
  const relative = path.relative(worktree.path, path.join(worktree.path, 'node_modules')).split(path.sep).join('/')
  if (listed !== relative && listed !== `${relative}/`) return false
  return recordedDependencyLinkIsIntact(tower, worktree)
}

/** A retried spawn keeps a recorded link only while it still resolves to the recorded target; a missing link is recreated and anything else is refused, never adopted. @param {any} tower @param {string} linkPath @param {string} target @returns {Promise<boolean>} */
async function recordedLinkStillResolves(tower, linkPath, target) {
  const resolve = tower.deps?.ownership?.canonicalPath
  if (typeof resolve !== 'function') return true
  return (await linkTargetIdentity(resolve, linkPath, target)).status === 'match'
}

/**
 * #218/#345: `spawn.nodeModules: "link"` gives a worktree the baseline checkout's
 * installed dependencies without a second install; the junction is recorded as
 * `{target, path}` before the reservation commits so teardown/doctor can prove a
 * link is Tower's own. The target must already exist; a junction needs no
 * symlink privilege on Windows and survives the cross-volume case. The link
 * path is read with lstat, so a dangling or foreign link is refused as occupied
 * instead of being overwritten or adopted; a retried spawn keeps its recorded
 * link only while that exact link resolves to the recorded target.
 * @param {any} tower @param {any} state @param {any} mission @param {any} entry @param {number} now
 * @returns {Promise<{ target: string, path: string, createdAt: number } | null>}
 */
export async function linkWorktreeDependencies(tower, state, mission, entry, now) {
  if (tower.config?.spawn?.nodeModules !== 'link') return null
  const worktree = mission?.worktree
  if (!worktree || typeof worktree.path !== 'string' || worktree.path.length === 0) return null
  // Only a branch-worktree placement has a private checkout to link.
  if (shapeFor(mission.kind).spawn.provisioning !== 'branch-worktree') return null
  const store = tower.deps.store
  const baselineRoot = typeof state.repoRoot === 'string' && state.repoRoot.length > 0 ? state.repoRoot : tower.root
  const target = path.join(baselineRoot, 'node_modules')
  const linkPath = path.join(worktree.path, 'node_modules')
  let targetInfo = null
  try {
    targetInfo = await store.stat(target)
  } catch {
    targetInfo = null
  }
  if (!targetInfo || targetInfo.isDirectory() !== true) {
    throw new TowerToolError(
      'invalid-argument',
      `spawn.nodeModules is "link" but the baseline checkout has no installed dependencies at ${target}`,
      {
        nextAction: `install dependencies in ${baselineRoot} first (for example npm install), or set spawn.nodeModules to "none"`,
      },
    )
  }
  const entryNow = await inspectLinkEntry(store, linkPath)
  const registered = worktree.nodeModulesLink
  const recorded =
    registered && registered.target === target && registered.path === linkPath
      ? { target, path: linkPath, createdAt: registered.createdAt ?? now }
      : null
  if (recorded) {
    // A retried spawn may find the link it already created; keep the record
    // only while that link is still present and resolves to the recorded target.
    // A store without lstat keeps the recorded fact as before; otherwise a gone
    // link falls through and is created again, and any other occupant is refused.
    if (!entryNow.known || (entryNow.exists && entryNow.link && (await recordedLinkStillResolves(tower, linkPath, target)))) {
      entry.nodeModulesLink = recorded
      return entry.nodeModulesLink
    }
  }
  let occupied = entryNow.exists
  if (!entryNow.known) {
    try {
      occupied = await store.exists(linkPath)
    } catch {
      occupied = false
    }
  }
  if (occupied) {
    throw new TowerToolError(
      'invalid-argument',
      `spawn.nodeModules is "link" but ${linkPath} already exists and is not the link this repository recorded`,
      {
        nextAction: `remove ${linkPath} by hand (it may be a junction — delete the link, not its target), or set spawn.nodeModules to "none"`,
      },
    )
  }
  if (typeof store.symlink !== 'function') {
    throw new TowerToolError(
      'invalid-argument',
      'this store cannot create links, so spawn.nodeModules: "link" is unavailable here',
      { nextAction: 'set spawn.nodeModules to "none"' },
    )
  }
  await store.symlink(target, linkPath, 'junction')
  const record = { target, path: linkPath, createdAt: now }
  worktree.nodeModulesLink = record
  entry.nodeModulesLink = { ...record }
  return record
}
