// #349: revision-correct cross-call cache for `git status --porcelain=v1 -z`
// (`worktreeChanges`).
//
// A status probe is the dominant cost of the dashboard's per-mission worktree
// diagnostics and of the doctor's worktree dirtiness check. The answer depends
// only on the checkout's HEAD commit, its index, git config/exclude files and
// the working-tree entries. This cache re-derives a stamp from exactly those
// filesystem facts on every hit; any modified/added/removed file, staged or
// committed change, or moved checkout changes the stamp and forces a fresh Git
// probe. Only ordinary non-bare repositories within a bounded entry count are
// cached; anything unusual returns null and keeps the plain Git path. It is
// read-only and never mutates the worktree or Git state.
import path from 'node:path'
import crypto from 'node:crypto'
import { fs } from './store-fs.js'

const MAX_CACHED_WORKTREES = 128
const MAX_SCANNED_ENTRIES = 10_000
/** @type {Map<string, { stamp: string, entries: any[] }>} */
const WORKTREE_CHANGES = new Map()
const stats = { hits: 0, misses: 0, stores: 0, skipped: 0 }
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

function statSafe(target) {
  try {
    return fs.statSync(target, { throwIfNoEntry: false }) ?? null
  } catch {
    return null
  }
}

function lstatSafe(target) {
  try {
    return fs.lstatSync(target, { throwIfNoEntry: false }) ?? null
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

function statKey(stat) {
  if (!stat) return 'absent'
  return [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino].map((value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '')).join(':')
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

/**
 * Compute the checkout fingerprint or null when the layout cannot be proven or
 * the tree is larger than the bounded scan.
 * @param {string} cwd
 * @returns {string | null}
 */
export function worktreeChangeStamp(cwd) {
  const root = path.resolve(cwd)
  if (statSafe(root)?.isDirectory() !== true) return null
  const dotGit = path.join(root, '.git')
  const dotStat = statSafe(dotGit)
  if (!dotStat) return null
  let gitDir
  if (dotStat.isDirectory()) {
    gitDir = dotGit
  } else if (dotStat.isFile()) {
    const pointer = readTextSafe(dotGit)
    if (pointer === null) return null
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)
    if (!match) return null
    gitDir = path.isAbsolute(match[1]) ? path.resolve(match[1]) : path.resolve(root, match[1])
    if (statSafe(gitDir)?.isDirectory() !== true) return null
  } else {
    return null
  }
  let commonDir = gitDir
  const commonRaw = readTextSafe(path.join(gitDir, 'commondir'))
  if (commonRaw !== null) {
    const trimmed = commonRaw.trim()
    if (trimmed.length === 0) return null
    commonDir = path.resolve(gitDir, trimmed)
    if (statSafe(commonDir)?.isDirectory() !== true) return null
  }
  const headRaw = readTextSafe(path.join(gitDir, 'HEAD'))
  if (headRaw === null) return null
  const head = headRaw.trim()
  let headKey
  if (head.startsWith('ref: ')) {
    const ref = head.slice('ref: '.length).trim()
    if (!ref.startsWith('refs/heads/')) return null
    const oid = resolveRefOid(commonDir, ref)
    if (oid === null) return null // unborn branch: let Git answer
    headKey = `${ref}:${oid}`
  } else if (OBJECT_ID.test(head)) {
    headKey = `detached:${head}`
  } else {
    return null
  }
  const hash = crypto.createHash('sha256')
  hash.update(`root:${root}\0gitdir:${gitDir}\0common:${commonDir}\0head:${headKey}\0`)
  hash.update(`index:${statKey(statSafe(path.join(gitDir, 'index')))}|`)
  hash.update(`config:${statKey(statSafe(path.join(commonDir, 'config')))}|`)
  hash.update(`repoConfig:${statKey(statSafe(path.join(gitDir, 'config.worktree')))}|`)
  hash.update(`exclude:${statKey(statSafe(path.join(commonDir, 'info', 'exclude')))}|`)
  // Walk the working tree, skipping every `.git` entry (its facts are above).
  // Include names, types, sizes and change timestamps; symlinks include target.
  let count = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (dir === undefined) continue
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    } catch {
      return null
    }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full)
      const st = lstatSafe(full)
      if (!st) return null
      count += 1
      if (count > MAX_SCANNED_ENTRIES) return null
      if (st.isDirectory()) {
        hash.update(`d:${rel}|`)
        stack.push(full)
      } else if (st.isSymbolicLink()) {
        let target
        try {
          target = fs.readlinkSync(full)
        } catch {
          return null
        }
        hash.update(`l:${rel}:${target}|`)
      } else if (st.isFile()) {
        hash.update(`f:${rel}:${statKey(st)}|`)
      } else {
        hash.update(`o:${rel}:${statKey(st)}|`)
      }
    }
  }
  return hash.digest('hex')
}

/**
 * Return a fresh copy of cached parsed status entries when the fingerprint is
 * unchanged; otherwise null after dropping the stale entry.
 * @param {string} cwd
 */
export function lookupWorktreeChanges(cwd) {
  const key = path.resolve(cwd)
  const cached = WORKTREE_CHANGES.get(key)
  if (cached === undefined) {
    stats.misses += 1
    return null
  }
  const stamp = worktreeChangeStamp(key)
  if (stamp === null || stamp !== cached.stamp) {
    WORKTREE_CHANGES.delete(key)
    stats.misses += 1
    return null
  }
  WORKTREE_CHANGES.delete(key)
  WORKTREE_CHANGES.set(key, cached)
  stats.hits += 1
  return cached.entries.map((entry) => ({ ...entry }))
}

/**
 * Store a successful Git answer when the fingerprint is identical before and
 * after the probe (a concurrent edit must not be cached under the old answer).
 * Rework F293-4: `stampBefore` MUST be the fingerprint captured BEFORE the Git
 * probe started (never a post-probe stamp); the entry is stored under the
 * identical post-probe stamp only when both captures agree.
 * @param {string} cwd
 * @param {string | null} stampBefore
 * @param {any[]} entries
 */
export function rememberWorktreeChanges(cwd, stampBefore, entries) {
  const key = path.resolve(cwd)
  if (stampBefore === null || !Array.isArray(entries)) {
    stats.skipped += 1
    return
  }
  const stampAfter = worktreeChangeStamp(key)
  if (stampAfter === null || stampAfter !== stampBefore) {
    WORKTREE_CHANGES.delete(key)
    stats.skipped += 1
    return
  }
  WORKTREE_CHANGES.delete(key)
  WORKTREE_CHANGES.set(key, { stamp: stampAfter, entries: entries.map((entry) => ({ ...entry })) })
  stats.stores += 1
  while (WORKTREE_CHANGES.size > MAX_CACHED_WORKTREES) {
    const oldest = WORKTREE_CHANGES.keys().next().value
    if (oldest === undefined) break
    WORKTREE_CHANGES.delete(oldest)
  }
}

/** Test hook: clear cached statuses and counters. */
export function __testResetWorktreeChangeCache() {
  WORKTREE_CHANGES.clear()
  stats.hits = 0
  stats.misses = 0
  stats.stores = 0
  stats.skipped = 0
}

/** Read-only counters for deterministic cache tests. */
export function worktreeChangeCacheStats() {
  return { ...stats, size: WORKTREE_CHANGES.size }
}
