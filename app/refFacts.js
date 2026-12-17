// #349: read-only loose/packed ref facts without spawning Git.
//
// Branch tips and the recorded base are ordinary direct refs (`refs/heads/...`
// or `refs/remotes/...`). Their value is already on disk in the shared git dir
// (`<commonDir>/refs/...` or `packed-refs`), so a hot read view can answer them
// with the StorePort's bounded read instead of one `git rev-parse` /
// `for-each-ref` process per view. Anything unusual — an absent or unreadable
// ref, a symbolic loose ref, an annotated tag or a store without readText —
// returns null and the caller keeps its existing Git command and error text.
// This module never writes and never caches across calls: the file is the
// revision fact, read fresh each call.
import path from 'node:path'

const DIRECT_REF_PREFIXES = ['refs/heads/', 'refs/remotes/']
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** Reject ref paths a Git refname could never contain before touching the store. */
function refPathSegments(ref) {
  if (typeof ref !== 'string' || ref.length === 0) return null
  if (!DIRECT_REF_PREFIXES.some((prefix) => ref.startsWith(prefix))) return null
  if (/[\0\r\n\\]/.test(ref)) return null
  const segments = ref.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return null
  return segments
}

/**
 * Resolve one direct branch/remote ref to its commit id, or null when the
 * filesystem cannot prove it (caller falls back to Git).
 * @param {any} tower
 * @param {string} ref
 * @returns {Promise<string | null>}
 */
export async function readRefCommit(tower, ref) {
  const segments = refPathSegments(ref)
  const commonDir = tower?.commonDir
  const store = tower?.deps?.store
  if (segments === null || typeof commonDir !== 'string' || commonDir.length === 0) return null
  if (!store || typeof store.readText !== 'function') return null
  let loose
  try {
    loose = await store.readText(path.join(commonDir, ...segments))
  } catch {
    loose = undefined
  }
  if (typeof loose === 'string') {
    const value = loose.trim()
    // A loose ref exists and is authoritative. A symbolic or malformed loose
    // value is not an ordinary direct branch; let Git resolve or report it.
    return OBJECT_ID.test(value) ? value : null
  }
  let packed
  try {
    packed = await store.readText(path.join(commonDir, 'packed-refs'))
  } catch {
    return null
  }
  if (typeof packed !== 'string') return null
  for (const rawLine of packed.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith('^')) continue
    const space = line.indexOf(' ')
    if (space === -1) continue
    const object = line.slice(0, space)
    const name = line.slice(space + 1).trim()
    if (name === ref && OBJECT_ID.test(object)) return object
  }
  return null
}

/**
 * The ref name for a mission branch, or null when it cannot be a direct ref.
 * @param {unknown} branch
 */
export function branchRefName(branch) {
  if (typeof branch !== 'string' || branch.length === 0) return null
  return `refs/heads/${branch}`
}
