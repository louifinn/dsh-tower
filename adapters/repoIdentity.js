// Canonical repository identity for the cwd-only workspace contract (#274).
//
// Adapters own filesystem and Git access. The host layer consumes these facts
// to decide whether a session cwd is the repository root that owns Tower state,
// whether a spawned child resolves to its parent's common dir, and whether a
// workspace-lock binding names the same repository. Paths are compared after
// realpath, trailing separators are stripped, and Windows comparisons fold case.
import path from 'node:path'
import { fs, fsp } from './store-fs.js'
import { hasHeadCommit, resolveRepo } from './git.js'
import { pathsFor } from './store.js'

/**
 * Canonical spellings differ by case only on case-insensitive platforms. Tests
 * may pass an explicit mode; production defaults the Windows fold.
 * @param {{ caseInsensitive?: boolean }} [options]
 */
function foldsCase(options = {}) {
  return options.caseInsensitive === true || (options.caseInsensitive === undefined && process.platform === 'win32')
}

/**
 * Strip trailing separators except the volume root and resolve `.`/`..`.
 * This is the fallback spelling for a path that does not exist yet; callers
 * still use {@link canonicalRepoPath} for realpath comparison when it does.
 * @param {unknown} target
 * @returns {string | null}
 */
export function normalizeRepoPath(target) {
  if (typeof target !== 'string' || target.trim().length === 0) return null
  return path.resolve(target.trim())
}

/**
 * Realpath when the target exists, otherwise the resolved spelling. The latter
 * is only for error messages and confirming a non-existent explicit path; a
 * real session/cwd identity requires {@link existingCanonicalDirectory}.
 * @param {unknown} target
 * @returns {Promise<string | null>}
 */
export async function canonicalRepoPath(target) {
  const resolved = normalizeRepoPath(target)
  if (resolved === null) return null
  try {
    return path.resolve(fs.realpathSync.native(resolved))
  } catch {
    return resolved
  }
}

/**
 * Canonical directory identity for an existing directory, or null when the
 * path is missing, relative/non-string, or not a directory.
 * @param {unknown} target
 * @returns {Promise<string | null>}
 */
export async function existingCanonicalDirectory(target) {
  const resolved = normalizeRepoPath(target)
  if (resolved === null) return null
  try {
    const stat = await fsp.stat(resolved)
    if (!stat.isDirectory()) return null
    return path.resolve(fs.realpathSync.native(resolved))
  } catch {
    return null
  }
}

/**
 * Compare two canonical path spellings under the contract's platform rule.
 * @param {unknown} left
 * @param {unknown} right
 * @param {{ caseInsensitive?: boolean }} [options]
 * @returns {boolean}
 */
export function sameRepoPath(left, right, options = {}) {
  const a = normalizeRepoPath(left)
  const b = normalizeRepoPath(right)
  if (a === null || b === null) return false
  return foldsCase(options) ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * Why a directory that Git refused has a `.git` marker. Walks up from cwd to
 * distinguish a genuine non-Git directory from broken/corrupt Git metadata.
 * @param {string} cwd canonical directory
 * @returns {{ broken: boolean, detail?: string }}
 */
function diagnoseGitMarker(cwd) {
  let dir = cwd
  for (;;) {
    const dotGit = path.join(dir, '.git')
    let info = null
    try {
      info = fs.lstatSync(dotGit)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
        return { broken: true, detail: `cannot inspect ${dotGit}: ${String(error?.message ?? error)}` }
      }
    }
    if (info !== null) {
      if (info.isDirectory()) {
        const head = path.join(dotGit, 'HEAD')
        const objects = path.join(dotGit, 'objects')
        if (!fs.existsSync(head) || !fs.existsSync(objects)) {
          return {
            broken: true,
            detail: `${dotGit} is a broken Git directory: HEAD or objects is missing; repair the repository metadata, then retry`,
          }
        }
        return { broken: true, detail: `${dotGit} could not be read by git; the repository metadata is corrupt or unreadable` }
      }
      if (info.isFile()) {
        let text = ''
        try {
          text = fs.readFileSync(dotGit, 'utf8')
        } catch (error) {
          return { broken: true, detail: `${dotGit} is unreadable: ${String(error?.message ?? error)}` }
        }
        const match = /^gitdir:\s*(.+?)\s*$/im.exec(text)
        if (!match) {
          return { broken: true, detail: `${dotGit} is a broken worktree pointer (missing gitdir:)` }
        }
        const target = path.resolve(dir, match[1].trim())
        let targetStat = null
        try {
          targetStat = fs.statSync(target)
        } catch (error) {
          return { broken: true, detail: `${dotGit} points to missing gitdir ${target}: ${String(error?.message ?? error)}` }
        }
        if (!targetStat.isDirectory() || !fs.existsSync(path.join(target, 'HEAD'))) {
          return { broken: true, detail: `${dotGit} points to an invalid gitdir ${target} (missing HEAD)` }
        }
        return { broken: true, detail: `${dotGit} points to ${target} but git could not read the repository; repair the Git metadata` }
      }
      return { broken: true, detail: `${dotGit} exists but is neither a Git directory nor a gitdir pointer file` }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return { broken: false }
    dir = parent
  }
}

/**
 * Inspect a session/candidate directory without reading Tower state.
 *
 * Returns one of:
 *   `{ kind: 'invalid-cwd', cwd, diagnostic }`
 *   `{ kind: 'non-git', cwd }`
 *   `{ kind: 'broken', cwd, diagnostic }`
 *   `{ kind: 'git', cwd, root, commonDir, mainRoot, linkedWorktree, atRoot, unbornHead }`
 *
 * @param {unknown} input
 * @param {{ resolveRepo?: (cwd: string) => Promise<{ root: string, commonDir: string }>, probeUnborn?: boolean }} [options]
 * @returns {Promise<Record<string, any>>}
 */
export async function inspectRepository(input, options = {}) {
  const raw = normalizeRepoPath(input)
  const canonicalCwd = await existingCanonicalDirectory(input)
  if (canonicalCwd === null) {
    return {
      kind: 'invalid-cwd',
      cwd: raw,
      diagnostic: raw === null ? 'no session working directory is recorded' : `the session working directory is not an existing directory: ${raw}`,
    }
  }
  try {
    const resolve = typeof options.resolveRepo === 'function' ? options.resolveRepo : resolveRepo
    const repo = await resolve(canonicalCwd)
    const root = await canonicalRepoPath(repo.root)
    const commonDir = await canonicalRepoPath(repo.commonDir)
    if (root === null || commonDir === null) throw new Error('git returned an empty repository path')
    const base = path.basename(commonDir)
    const mainRoot = base === '.git' ? await canonicalRepoPath(path.dirname(commonDir)) : root
    const linkedWorktree = !sameRepoPath(root, mainRoot)
    const atRoot = sameRepoPath(canonicalCwd, root)
    // Unborn-HEAD probing is needed only by tower_init; ordinary identity
    // checks avoid an extra git process on every tool call. Verify the current
    // HEAD specifically so an orphan branch with other refs is still refused.
    const unbornHead = options.probeUnborn === true ? !(await hasHeadCommit(root)) : null
    return {
      kind: 'git',
      cwd: canonicalCwd,
      root,
      commonDir,
      mainRoot,
      linkedWorktree,
      atRoot,
      unbornHead,
    }
  } catch (error) {
    const diagnosis = diagnoseGitMarker(canonicalCwd)
    if (diagnosis.broken) {
      return {
        kind: 'broken',
        cwd: canonicalCwd,
        diagnostic: `${diagnosis.detail}${error?.message ? ` (${String(error.message).split('\n')[0]})` : ''}`,
      }
    }
    return { kind: 'non-git', cwd: canonicalCwd }
  }
}

/**
 * Read only the identity fields of Tower state under a repository common dir.
 * Corrupt state is deliberately left to the normal loaded-state diagnostics; a
 * valid document whose repoRoot/commonDir contradict the cwd is seen here
 * before authorization or any writer opens it.
 * @param {string} commonDir
 * @returns {Promise<{ exists: boolean, path: string, state: Record<string, any> | null }>}
 */
export async function readStateIdentityFile(commonDir) {
  const statePath = pathsFor(commonDir).state
  let text = null
  try {
    text = await fsp.readFile(statePath, 'utf8')
  } catch {
    return { exists: false, path: statePath, state: null }
  }
  try {
    const parsed = JSON.parse(text)
    return { exists: true, path: statePath, state: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null }
  } catch {
    return { exists: true, path: statePath, state: null }
  }
}
