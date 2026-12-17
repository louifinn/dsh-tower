// #349: cross-call cache for immutable commit-range facts.
//
// `merge-base`, `diff --name-status <a>..<b>`, `log --oneline <a>..<b>` and the
// patch for a commit range are pure functions of the two immutable commit ids
// plus repository diff configuration. The range string itself contains the
// resolved ids — a branch that moved yields a different range and a fresh
// probe — so the cache is revision-correct by construction. The repository
// config/attributes signature is part of the validation stamp; a changed or
// unreadable config drops the entry. Failed probes are never cached, unusual
// layouts (detached/unresolvable HEAD) are not cached, and patches above the
// memory cap fall through untouched. Entries are bounded (LRU); all reads are
// filesystem-only and write nothing to the repository.
import path from 'node:path'
import { fs } from './store-fs.js'
import { inspectRepoFactsByFs } from './repo-cache.js'

const MAX_RANGE_FACTS = 256
const MAX_CACHED_PATCH_CHARS = 512 * 1024
/** @type {Map<string, { stamp: string, value: any }>} */
const RANGE_FACTS = new Map()
const stats = { hits: 0, misses: 0, stores: 0, skipped: 0 }

function statKey(target) {
  try {
    const stat = fs.statSync(target, { throwIfNoEntry: false })
    if (!stat) return 'absent'
    return [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino].map((value) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '')).join(':')
  } catch {
    return null
  }
}

/**
 * The repository configuration signature under which cached diff facts were
 * produced. Null means this checkout is not a cacheable ordinary layout.
 * @param {string} cwd
 */
export function rangeFactStamp(cwd) {
  const facts = inspectRepoFactsByFs(cwd)
  if (facts === null) return null
  const commonDir = facts.commonDir
  const config = statKey(path.join(commonDir, 'config'))
  const attributes = statKey(path.join(commonDir, 'info', 'attributes'))
  const exclude = statKey(path.join(commonDir, 'info', 'exclude'))
  if (config === null || attributes === null || exclude === null) return null
  return `${commonDir}|${config}|${attributes}|${exclude}`
}

function evictOverflow() {
  while (RANGE_FACTS.size > MAX_RANGE_FACTS) {
    const oldest = RANGE_FACTS.keys().next().value
    if (oldest === undefined) break
    RANGE_FACTS.delete(oldest)
  }
}

/**
 * @param {string} cwd
 * @param {string} key
 * @param {{ patch?: boolean }} [options]
 * @returns {any | null}
 */
export function lookupRangeFact(cwd, key, options = {}) {
  const stamp = rangeFactStamp(cwd)
  if (stamp === null) {
    stats.misses += 1
    return null
  }
  const mapKey = `${path.resolve(cwd)}\u0000${key}`
  const cached = RANGE_FACTS.get(mapKey)
  if (cached === undefined || cached.stamp !== stamp) {
    if (cached !== undefined) RANGE_FACTS.delete(mapKey)
    stats.misses += 1
    return null
  }
  if (options.patch && typeof cached.value === 'string' && cached.value.length > MAX_CACHED_PATCH_CHARS) {
    stats.misses += 1
    return null
  }
  RANGE_FACTS.delete(mapKey)
  RANGE_FACTS.set(mapKey, cached)
  stats.hits += 1
  return cached.value
}

/**
 * @param {string} cwd
 * @param {string} key
 * @param {any} value
 * @param {{ patch?: boolean }} [options]
 */
export function rememberRangeFact(cwd, key, value, options = {}) {
  const stamp = rangeFactStamp(cwd)
  if (stamp === null || typeof value !== 'string') {
    stats.skipped += 1
    return
  }
  if (options.patch && value.length > MAX_CACHED_PATCH_CHARS) {
    stats.skipped += 1
    return
  }
  const mapKey = `${path.resolve(cwd)}\u0000${key}`
  RANGE_FACTS.delete(mapKey)
  RANGE_FACTS.set(mapKey, { stamp, value })
  stats.stores += 1
  evictOverflow()
}

/**
 * Remember a structured `diffChanges` result (cloned by callers on lookup).
 * @param {string} cwd @param {string} key @param {any[]} entries
 */
export function rememberRangeEntries(cwd, key, entries) {
  const stamp = rangeFactStamp(cwd)
  if (stamp === null || !Array.isArray(entries)) {
    stats.skipped += 1
    return
  }
  const mapKey = `${path.resolve(cwd)}\u0000${key}`
  RANGE_FACTS.delete(mapKey)
  RANGE_FACTS.set(mapKey, { stamp, value: entries.map((entry) => ({ ...entry })) })
  stats.stores += 1
  evictOverflow()
}

/** Test hook: clear cached range facts and counters. */
export function __testResetRangeFactCache() {
  RANGE_FACTS.clear()
  stats.hits = 0
  stats.misses = 0
  stats.stores = 0
  stats.skipped = 0
}

/** Read-only counters for deterministic cache tests. */
export function rangeFactCacheStats() {
  return { ...stats, size: RANGE_FACTS.size }
}

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/**
 * True when both endpoints of `a..b` are already full lowercase commit ids.
 * A symbolic range (`base..HEAD`, branch names) is never cached: naming is not
 * a revision, and the same text can denote a different pair after a commit.
 * @param {unknown} range
 */
export function rangeUsesCommitIds(range) {
  if (typeof range !== 'string') return false
  const parts = range.split('..')
  return parts.length === 2 && OBJECT_ID.test(parts[0]) && OBJECT_ID.test(parts[1])
}

/**
 * Map one display-oriented read-only Git invocation to its pure range key, or
 * null when the invocation is not one of the immutable facts cached here.
 * @param {string[]} args
 * @returns {{ key: string, patch?: boolean } | null}
 */
export function rangeFactKey(args) {
  if (!Array.isArray(args) || args.length < 2 || typeof args[0] !== 'string') return null
  const [command, ...rest] = args
  if (command === 'merge-base' && rest.length === 2 && OBJECT_ID.test(rest[0]) && OBJECT_ID.test(rest[1])) {
    return { key: `merge-base\u0000${rest[0]}\u0000${rest[1]}` }
  }
  if (command === 'diff' && rest.length === 1 && rangeUsesCommitIds(rest[0])) {
    return { key: `diff-patch\u0000${rest[0]}`, patch: true }
  }
  if (command === 'diff' && rest.length === 2 && rest[0] === '--name-status' && rangeUsesCommitIds(rest[1])) {
    return { key: `diff-name-status\u0000${rest[1]}` }
  }
  if (command === 'diff' && rest.length === 2 && rest[0] === '--numstat' && rangeUsesCommitIds(rest[1])) {
    return { key: `diff-numstat\u0000${rest[1]}` }
  }
  if (command === 'log' && rest.length === 2 && rest[0] === '--oneline' && rangeUsesCommitIds(rest[1])) {
    return { key: `log-oneline\u0000${rest[1]}` }
  }
  return null
}
