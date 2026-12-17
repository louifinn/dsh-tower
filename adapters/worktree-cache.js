// #349: revision-correct cross-call cache for `git worktree list --porcelain`.
//
// The doctor used to pay one registry read per recorded worktree and every
// preflight/diff paid one just to prove a checkout is registered. The registry
// is a filesystem fact set: the main checkout's HEAD, every entry under
// `<commonDir>/worktrees` (its `gitdir` pointer and per-worktree HEAD) and the
// resolved ref object ids that `worktree list` prints as HEAD. A hit is
// returned only when all of those still match the stamp taken when Git last
// answered; adding, removing, pruning, moving, locking or switching a worktree
// changes the stamp and forces a fresh Git probe. Rework F293-4: the store
// compares a pre-probe stamp capture with the post-probe stamp and skips the
// answer on mismatch, so a registry change racing the probe never poisons the
// cache. Unusual layouts (bare or
// separate git dirs, malformed/missing pointers, unresolved refs) are simply
// not cached — Git remains the source of truth.
import path from 'node:path'
import { fs } from './store-fs.js'
import { inspectRepoFactsByFs } from './repo-cache.js'

const MAX_CACHED_WORKTREE_LISTS = 128
/** @type {Map<string, { raw: string, stamp: string }>} */
const WORKTREE_LISTS = new Map()
const stats = { hits: 0, misses: 0, stores: 0, skipped: 0 }
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

function statSafe(target) {
  try {
    return fs.statSync(target, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

function readTextSafe(target) {
  try {
    return fs.readFileSync(target, 'utf8')
  } catch {
    return null
  }
}

function resolveRefOid(commonDir, ref) {
  if (!ref.startsWith('refs/')) return null
  const segments = ref.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..' || /[\0\r\n\\]/.test(segment))) {
    return null
  }
  const loose = readTextSafe(path.join(commonDir, ...segments))
  if (typeof loose === 'string') {
    const value = loose.trim()
    return OBJECT_ID.test(value) ? value : null
  }
  const packed = readTextSafe(path.join(commonDir, 'packed-refs'))
  if (typeof packed !== 'string') return null
  for (const rawLine of packed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith('^')) continue
    const space = line.indexOf(' ')
    if (space === -1) continue
    if (line.slice(space + 1).trim() === ref) {
      const object = line.slice(0, space)
      if (OBJECT_ID.test(object)) return object
    }
  }
  return null
}

/** Describe one git dir's HEAD as the lines `git worktree list --porcelain` prints. */
function headStamp(commonDir, gitDir) {
  const raw = readTextSafe(path.join(gitDir, 'HEAD'))
  if (raw === null) return null
  const head = raw.trim()
  if (head.startsWith('ref: ')) {
    const ref = head.slice('ref: '.length).trim()
    if (!ref.startsWith('refs/heads/')) return null
    const oid = resolveRefOid(commonDir, ref)
    if (oid === null) return null
    return `branch:${ref.slice('refs/heads/'.length)}:${oid}`
  }
  if (OBJECT_ID.test(head)) return `detached:${head}`
  return null
}

/**
 * Compute the filesystem stamp for the worktree registry of `cwd`'s repository,
 * or null when the layout is not one this cache can prove.
 * @param {string} cwd
 */
export function worktreeListStamp(cwd) {
  const facts = inspectRepoFactsByFs(cwd)
  if (facts === null) return null
  const commonDir = facts.commonDir
  if (path.basename(commonDir) !== '.git') return null
  const mainRoot = path.resolve(path.dirname(commonDir))
  if (statSafe(mainRoot)?.isDirectory() !== true) return null
  const mainHead = headStamp(commonDir, commonDir)
  if (mainHead === null) return null
  const parts = [`main:${mainRoot}:${mainHead}`]
  const worktreesDir = path.join(commonDir, 'worktrees')
  let names
  try {
    const stat = statSafe(worktreesDir)
    if (stat === null) return parts.join('|')
    if (!stat.isDirectory()) return null
    names = fs.readdirSync(worktreesDir).slice().sort()
  } catch {
    return null
  }
  for (const name of names) {
    const entryDir = path.join(worktreesDir, name)
    if (statSafe(entryDir)?.isDirectory() !== true) continue
    // `locked` is printed by git as an extra line; let Git answer those.
    if (statSafe(path.join(entryDir, 'locked')) !== null) return null
    const pointerRaw = readTextSafe(path.join(entryDir, 'gitdir'))
    if (pointerRaw === null) continue
    const pointer = pointerRaw.trim()
    if (pointer.length === 0) return null
    const target = path.isAbsolute(pointer) ? path.resolve(pointer) : path.resolve(entryDir, pointer)
    if (path.basename(target) !== '.git') return null
    const checkout = path.dirname(target)
    const checkoutPresent = statSafe(checkout)?.isDirectory() === true
    const head = headStamp(commonDir, entryDir)
    if (head === null) return null
    parts.push(`wt:${name}:${target}:${checkoutPresent ? 'present' : 'missing'}:${head}`)
  }
  return parts.join('|')
}

/**
 * Return cached raw `worktree list --porcelain` output when its stamp is still
 * current. A changed or unreadable stamp drops the entry.
 * @param {string} cwd
 * @returns {string | null}
 */
export function lookupWorktreeList(cwd) {
  const key = path.resolve(cwd)
  const cached = WORKTREE_LISTS.get(key)
  if (cached === undefined) {
    stats.misses += 1
    return null
  }
  const stamp = worktreeListStamp(key)
  if (stamp === null || stamp !== cached.stamp) {
    WORKTREE_LISTS.delete(key)
    stats.misses += 1
    return null
  }
  WORKTREE_LISTS.delete(key)
  WORKTREE_LISTS.set(key, cached)
  stats.hits += 1
  return cached.raw
}

/**
 * Cache a successful raw Git answer only when the filesystem stamp captured
 * BEFORE the registry probe still equals the stamp AFTER it (Rework F293-4).
 * A worktree added/removed, HEAD switched or lock changed during the probe
 * makes them differ and the old answer is skipped instead of being stored
 * under the new stamp.
 * @param {string} cwd
 * @param {string} raw
 * @param {{ stampBefore?: string | null }} [options]
 */
export function rememberWorktreeList(cwd, raw, options = {}) {
  const key = path.resolve(cwd)
  const stamp = worktreeListStamp(key)
  const stampBefore = options.stampBefore
  if (stamp === null || typeof raw !== 'string' || typeof stampBefore !== 'string' || stampBefore !== stamp) {
    WORKTREE_LISTS.delete(key)
    stats.skipped += 1
    return
  }
  WORKTREE_LISTS.delete(key)
  WORKTREE_LISTS.set(key, { raw, stamp })
  stats.stores += 1
  while (WORKTREE_LISTS.size > MAX_CACHED_WORKTREE_LISTS) {
    const oldest = WORKTREE_LISTS.keys().next().value
    if (oldest === undefined) break
    WORKTREE_LISTS.delete(oldest)
  }
}

/** Test hook: clear all cached worktree lists and counters. */
export function __testResetWorktreeListCache() {
  WORKTREE_LISTS.clear()
  stats.hits = 0
  stats.misses = 0
  stats.stores = 0
  stats.skipped = 0
}

/** Read-only counters for deterministic cache tests. */
export function worktreeListCacheStats() {
  return { ...stats, size: WORKTREE_LISTS.size }
}
