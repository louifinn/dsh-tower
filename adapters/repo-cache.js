// #349: revision-correct cross-call repository-resolution cache.
//
// `resolveRepo` costs three Git processes on a cold call. The per-call frame
// memo (#240) removes duplicates inside one tool call, but every new call paid
// the three spawns again for the same unchanged repository. This cache keeps
// only successful resolutions and re-validates each hit from the filesystem
// facts that define the answer — the `.git` entry, its `commondir` pointer,
// its `HEAD` — before returning it. A changed checkout branch, a moved or
// deleted repository, a replaced worktree pointer or any unreadable fact is a
// miss: the entry is dropped and the caller resolves through Git again. Failed
// resolutions are never cached.
//
// It is read-only: only fs stat/read calls, no writes and no process spawns.
import path from 'node:path'
import { fs } from './store-fs.js'

const MAX_CACHED_REPOS = 256
/** @type {Map<string, { repo: { root: string, commonDir: string, branch: string | null }, stamp: string }>} */
const REPO_CACHE = new Map()
const stats = { hits: 0, misses: 0, stores: 0, skipped: 0 }

function statSafe(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

function readTextSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * Derive the three facts `resolveRepo` returns, plus a validation stamp, from
 * the filesystem alone. Returns null whenever the layout is not the ordinary
 * loose-refs shape this cache can prove; those inputs keep the Git probe.
 * @param {string} repoRoot
 */
export function inspectRepoFactsByFs(repoRoot) {
  let dir = path.resolve(repoRoot)
  if (!statSafe(dir)?.isDirectory()) return null
  /** @type {any} */
  let dotGit = null
  let dotStat = null
  while (true) {
    const candidate = path.join(dir, '.git')
    const entry = statSafe(candidate)
    if (entry !== null) {
      dotGit = candidate
      dotStat = entry
      break
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  const root = path.resolve(dir)
  let gitDir
  let kind
  if (dotStat.isDirectory()) {
    kind = 'dir'
    gitDir = dotGit
  } else if (dotStat.isFile()) {
    kind = 'file'
    const pointer = readTextSafe(dotGit)
    if (pointer === null) return null
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)
    if (!match) return null
    const gitDirRaw = match[1]
    gitDir = path.isAbsolute(gitDirRaw) ? path.resolve(gitDirRaw) : path.resolve(root, gitDirRaw)
    if (!statSafe(gitDir)?.isDirectory()) return null
  } else {
    return null
  }
  const headFile = path.join(gitDir, 'HEAD')
  if (!statSafe(headFile)?.isFile()) return null
  const headRaw = readTextSafe(headFile)
  if (headRaw === null) return null
  const head = headRaw.trim()
  if (!head.startsWith('ref: ')) return null
  const headRef = head.slice('ref: '.length).trim()
  if (!headRef.startsWith('refs/heads/')) return null
  const branch = headRef.slice('refs/heads/'.length)
  if (branch.length === 0) return null
  let commonDir = gitDir
  const commonPointer = path.join(gitDir, 'commondir')
  const commonStat = statSafe(commonPointer)
  if (commonStat?.isFile()) {
    const raw = readTextSafe(commonPointer)
    if (raw === null || raw.trim().length === 0) return null
    commonDir = path.resolve(gitDir, raw.trim())
    if (!statSafe(commonDir)?.isDirectory()) return null
  }
  const stamp = JSON.stringify([kind, root, gitDir, commonDir, head, branch])
  return { root, commonDir, branch, stamp }
}

/**
 * Return the cached resolution for `repoRoot` only when its filesystem stamp is
 * unchanged. Stale or unreadable entries are dropped eagerly.
 * @param {string} repoRoot
 * @returns {{ root: string, commonDir: string, branch: string | null } | null}
 */
export function lookupRepoResolution(repoRoot) {
  const key = path.resolve(repoRoot)
  const cached = REPO_CACHE.get(key)
  if (cached === undefined) {
    stats.misses += 1
    return null
  }
  const facts = inspectRepoFactsByFs(key)
  if (facts === null || facts.stamp !== cached.stamp) {
    REPO_CACHE.delete(key)
    stats.misses += 1
    return null
  }
  REPO_CACHE.delete(key)
  REPO_CACHE.set(key, cached)
  stats.hits += 1
  return cached.repo
}

/**
 * Cache one successful Git resolution when the filesystem facts agree with it
 * exactly. A resolution the filesystem cannot prove (unusual ref layout, path
 * spelling mismatch) is simply left uncached. Rework F293-4: `stampBefore` is
 * the fingerprint captured BEFORE the Git resolution probes; if a concurrent
 * checkout/branch/pointer change moved the post-probe facts to another stamp,
 * the old resolution is never stored under the new stamp.
 * @param {string} repoRoot
 * @param {{ root: string, commonDir: string, branch: string | null }} repo
 * @param {string | null} [stampBefore]
 */
export function rememberRepoResolution(repoRoot, repo, stampBefore = null) {
  const key = path.resolve(repoRoot)
  const facts = inspectRepoFactsByFs(key)
  if (
    facts === null ||
    typeof stampBefore !== 'string' ||
    facts.stamp !== stampBefore ||
    facts.branch !== (repo?.branch ?? null) ||
    path.resolve(String(repo?.root ?? '')) !== facts.root ||
    path.resolve(String(repo?.commonDir ?? '')) !== facts.commonDir
  ) {
    REPO_CACHE.delete(key)
    stats.skipped += 1
    return
  }
  const frozen = Object.freeze({ root: repo.root, commonDir: repo.commonDir, branch: repo.branch ?? null })
  REPO_CACHE.delete(key)
  REPO_CACHE.set(key, { repo: frozen, stamp: facts.stamp })
  stats.stores += 1
  while (REPO_CACHE.size > MAX_CACHED_REPOS) {
    const oldest = REPO_CACHE.keys().next().value
    if (oldest === undefined) break
    REPO_CACHE.delete(oldest)
  }
}

/** Drop one input path after an error; an error is never a cached answer. */
export function forgetRepoResolution(repoRoot) {
  REPO_CACHE.delete(path.resolve(repoRoot))
}

/** Test hook: clear every cached resolution and its counters. */
export function __testResetRepoResolutionCache() {
  REPO_CACHE.clear()
  stats.hits = 0
  stats.misses = 0
  stats.stores = 0
  stats.skipped = 0
}

/** Read-only counters for deterministic cache tests. */
export function repoResolutionCacheStats() {
  return { ...stats, size: REPO_CACHE.size }
}
