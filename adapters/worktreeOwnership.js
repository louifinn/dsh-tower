// Worktree ownership verification.
//
// A stored worktree path is an identity claim, not a sandbox: before Tower
// trusts it (preflight/merge/review/diff), the path must still resolve to the
// same real directory, must not have been replaced by a symlink or junction,
// and must still be the Git worktree of the recorded branch in the recorded
// repository. Every mismatch is rejected with an actionable message; nothing
// is repaired or recreated here.
import { fs, fsp } from './store-fs.js'
import path from 'node:path'

import { git } from './git.js'

function fail(code, message) {
  /** @type {Error & {code?: string}} */
  const error = new Error(message)
  error.code = code
  throw error
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

// Path identity follows the injected platform's semantics so both branches are
// testable on any OS (#86); on the real platform this is exactly `path`.
export function compareKey(target, platform = process.platform) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix
  const resolved = pathImpl.resolve(target)
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

function nativeRealpath(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return path.resolve(target)
  }
}

function samePath(a, b) {
  return compareKey(nativeRealpath(a)) === compareKey(nativeRealpath(b))
}

async function realpathOrResolve(target) {
  try {
    return fs.realpathSync.native(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return path.resolve(target)
    throw error
  }
}

/**
 * Resolve a path to its canonical realpath. Requires an absolute path and an
 * existing target; a dangling target is reported as a missing path.
 */
export async function canonicalPath(target) {
  if (!isNonEmptyString(target)) fail('invalid-argument', 'path is required')
  if (!path.isAbsolute(target)) fail('invalid-argument', `path must be an absolute path: ${target}`)
  try {
    return fs.realpathSync.native(target)
  } catch (error) {
    if (error?.code === 'ENOENT') fail('invalid-transition', `path does not exist: ${path.resolve(target)}`)
    throw error
  }
}

async function gitTop(resolved, label) {
  try {
    return await git(resolved, ['rev-parse', '--show-toplevel'])
  } catch (error) {
    fail('invalid-transition', `${label} ${resolved} is not a Git worktree: ${error.message}`)
  }
}

/**
 * #349: prove the common, successful ownership case from filesystem facts
 * without three `git rev-parse` children per worktree. The `.git` entry at the
 * claimed root proves the top level, its HEAD proves the attached branch and
 * its `commondir` pointer proves the repository. Anything unusual or any
 * mismatch returns null so the original Git-backed path below runs unchanged
 * and produces its exact diagnostics.
 * @param {string} resolved
 * @param {string} realPath
 * @param {string} branch
 * @param {string} commonDir
 * @returns {Promise<{ path: string, realPath: string } | null>}
 */
async function fastOwnership(resolved, realPath, branch, commonDir) {
  const dotGit = path.join(resolved, '.git')
  let dotStat
  try {
    dotStat = fs.lstatSync(dotGit, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!dotStat || dotStat.isSymbolicLink()) return null
  let gitDir
  if (dotStat.isDirectory()) {
    gitDir = dotGit
  } else if (dotStat.isFile()) {
    let pointer
    try {
      pointer = fs.readFileSync(dotGit, 'utf8')
    } catch {
      return null
    }
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer)
    if (!match) return null
    gitDir = path.isAbsolute(match[1]) ? path.resolve(match[1]) : path.resolve(resolved, match[1])
  } else {
    return null
  }
  let gitDirStat
  try {
    gitDirStat = fs.statSync(gitDir, { throwIfNoEntry: false })
  } catch {
    return null
  }
  if (!gitDirStat?.isDirectory()) return null
  let head
  try {
    head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim()
  } catch {
    return null
  }
  if (!head.startsWith('ref: refs/heads/')) return null
  const actualBranch = head.slice('ref: '.length).trim().slice('refs/heads/'.length)
  if (actualBranch !== branch) return null
  let actualCommon = gitDir
  let commonRaw
  try {
    commonRaw = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim()
  } catch {
    commonRaw = ''
  }
  if (commonRaw.length > 0) actualCommon = path.resolve(gitDir, commonRaw)
  const expectedCommon = await realpathOrResolve(path.resolve(commonDir))
  const actualCommonReal = await realpathOrResolve(actualCommon)
  if (!samePath(actualCommonReal, expectedCommon)) return null
  if (!samePath(realPath, resolved)) return null
  return { path: resolved, realPath }
}

/**
 * Verify that a stored worktree still belongs to this repository, branch, and
 * mission.
 *
 * @param {object} input
 * @param {string} input.storedPath absolute worktree path recorded in state
 * @param {string} [input.storedRealPath] realpath recorded when the worktree was created
 * @param {string} input.branch expected branch
 * @param {string} input.commonDir expected Git common dir (shared by worktrees)
 * @param {string} [input.missionId] mission id, used in error messages
 * @returns {Promise<{path:string, realPath:string}>}
 */
export async function assertOwnership(input = /** @type {any} */ ({})) {
  const storedPath = input?.storedPath
  const storedRealPath = input?.storedRealPath
  const branch = input?.branch
  const commonDir = input?.commonDir
  const missionId = input?.missionId

  if (!isNonEmptyString(storedPath)) fail('invalid-argument', 'storedPath is required')
  if (!path.isAbsolute(storedPath)) fail('invalid-argument', `storedPath must be an absolute path: ${storedPath}`)
  if (!isNonEmptyString(branch)) fail('invalid-argument', 'branch is required')
  if (!isNonEmptyString(commonDir)) fail('invalid-argument', 'commonDir is required')
  if (!path.isAbsolute(commonDir)) fail('invalid-argument', `commonDir must be an absolute path: ${commonDir}`)
  if (missionId !== undefined && !isNonEmptyString(missionId)) {
    fail('invalid-argument', `missionId must be a non-empty string: ${JSON.stringify(missionId)}`)
  }
  if (storedRealPath !== undefined && storedRealPath !== null && storedRealPath !== '') {
    if (!isNonEmptyString(storedRealPath) || !path.isAbsolute(storedRealPath)) {
      fail('invalid-argument', `storedRealPath must be an absolute path: ${storedRealPath}`)
    }
  }

  const label = missionId ? `mission ${missionId} worktree` : 'worktree'
  const resolved = path.resolve(storedPath)

  let linkStat
  try {
    linkStat = await fsp.lstat(resolved)
  } catch (error) {
    if (error?.code === 'ENOENT') fail('invalid-transition', `${label} is missing: ${resolved}`)
    throw error
  }
  if (linkStat.isSymbolicLink()) {
    fail(
      'invalid-transition',
      `${label} ${resolved} is a symlink or junction; refusing to treat a redirected path as the owned worktree`,
    )
  }

  const realPath = await canonicalPath(resolved)
  const stat = await fsp.stat(realPath)
  if (!stat.isDirectory()) fail('invalid-transition', `${label} is not a directory: ${resolved}`)

  if (storedRealPath !== undefined && storedRealPath !== null && storedRealPath !== '' && !samePath(storedRealPath, realPath)) {
    fail(
      'invalid-transition',
      `${label} real path changed: expected ${path.resolve(storedRealPath)}, found ${realPath}; refusing to use a replaced worktree`,
    )
  }

  // #349: the common attached-branch case is proven from the checkout's own
  // `.git` entry/HEAD/commondir files. A mismatch or unusual layout falls
  // through to the original Git probes and their diagnostics.
  const fast = await fastOwnership(resolved, realPath, branch, commonDir)
  if (fast !== null) return fast

  const topRaw = await gitTop(resolved, label)
  const top = await canonicalPath(topRaw)
  if (!samePath(top, realPath)) {
    fail(
      'invalid-transition',
      `${label} path ${resolved} is not the Git worktree root (top-level is ${top}); refusing to trust a nested or redirected path`,
    )
  }

  let head
  try {
    head = await git(resolved, ['rev-parse', '--abbrev-ref', 'HEAD'])
  } catch (error) {
    fail('invalid-transition', `${label} ${resolved} has no readable HEAD: ${error.message}`)
  }
  const actualBranch = head === 'HEAD' ? null : String(head).trim()
  if (actualBranch !== branch) {
    fail(
      'invalid-transition',
      `${label} ${resolved} is on ${actualBranch ?? 'detached HEAD'}, expected ${branch}`,
    )
  }

  let commonRaw = ''
  try {
    commonRaw = await git(resolved, ['rev-parse', '--git-common-dir'])
  } catch (error) {
    fail('invalid-transition', `${label} ${resolved} has no readable Git common dir: ${error.message}`)
  }
  const actualCommon = path.isAbsolute(commonRaw) ? path.resolve(commonRaw) : path.resolve(resolved, commonRaw)
  const expectedCommon = await realpathOrResolve(path.resolve(commonDir))
  const actualCommonReal = await realpathOrResolve(actualCommon)
  if (!samePath(actualCommonReal, expectedCommon)) {
    fail(
      'invalid-transition',
      `${label} ${resolved} belongs to a different repository (common dir ${actualCommonReal}, expected ${expectedCommon})`,
    )
  }

  return { path: resolved, realPath }
}
