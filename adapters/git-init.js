// Authorized Git bootstrap and durable pending-authorization marker (#275).
//
// Adapters own filesystem and Git access for the host. `initializeGitRepositoryAtCwd`
// runs only after the host collected an explicit human `initialize` answer; it
// runs plain `git init` (respecting the user's init.defaultBranch), creates
// exactly one empty initial commit with the user's configured identity or the
// fixed dsh-tower fallback, and reports the initial commit. The pending marker
// is an atomic, owner-only (0600) JSON file under <git-common-dir>/dsh-tower/.
import crypto from 'node:crypto'
import path from 'node:path'
import { fs, fsp } from './store-fs.js'
import { git, resolveRepo, tryGit } from './git.js'
import { pathsFor } from './store.js'
import { renameWithRetry, translateStateIo } from './persistence.js'
import { TowerToolError } from '../domain/errors.js'
import { INIT_AUTHORIZATION_MARKER_FILE } from '../domain/authorization.js'

/** Fixed message of the single empty initial commit. */
export const INIT_COMMIT_MESSAGE = 'tower: initial empty commit'
/** Fixed fallback author used only when the user's Git config names nobody. */
export const INIT_FALLBACK_NAME = 'dsh-tower'
export const INIT_FALLBACK_EMAIL = 'dsh-tower@localhost'
/** Owner-only mode requested for the pending marker (POSIX bits; Windows ignores). */
export const INIT_AUTHORIZATION_MARKER_MODE = 0o600
/** Upper bound on counted entries in the cwd for the authorization dialog. */
const FILE_COUNT_VISIT_LIMIT = 20000

/** @param {string} commonDir */
export function initAuthorizationMarkerPath(commonDir) {
  return path.join(pathsFor(commonDir).dir, INIT_AUTHORIZATION_MARKER_FILE)
}

/**
 * Read one Git config value from the repository (after `git init` has run).
 * @param {string} cwd
 * @param {string} key
 * @returns {Promise<string | null>}
 */
async function configuredIdentity(cwd, key) {
  const out = await tryGit(cwd, ['config', '--get', key])
  if (typeof out !== 'string') return null
  const value = out.trim()
  return value.length > 0 ? value : null
}

/**
 * Run plain `git init` in the approved cwd, then create exactly one empty
 * initial commit. The commit uses the user's configured `user.name`/`user.email`
 * when present and the fixed `dsh-tower <dsh-tower@localhost>` fallback per
 * missing field. Existing files are never staged or committed.
 * @param {string} cwd canonical session cwd
 * @returns {Promise<{ root: string, commonDir: string, branch: string | null, headCommit: string, authorName: string, authorEmail: string }>}
 */
export async function initializeGitRepositoryAtCwd(cwd) {
  await git(cwd, ['init'])
  const repo = await resolveRepo(cwd)
  const authorName = (await configuredIdentity(repo.root, 'user.name')) ?? INIT_FALLBACK_NAME
  const authorEmail = (await configuredIdentity(repo.root, 'user.email')) ?? INIT_FALLBACK_EMAIL
  await git(repo.root, [
    '-c',
    `user.name=${authorName}`,
    '-c',
    `user.email=${authorEmail}`,
    'commit',
    '--allow-empty',
    '-m',
    INIT_COMMIT_MESSAGE,
  ])
  const headCommit = (await git(repo.root, ['rev-parse', 'HEAD'])).trim()
  if (!/^[0-9a-f]{40}$/.test(headCommit)) {
    throw new TowerToolError('git-failed', `git init at ${repo.root} did not produce an initial commit; the repository was kept without Tower state`)
  }
  return {
    root: repo.root,
    commonDir: repo.commonDir,
    branch: repo.branch ?? null,
    headCommit,
    authorName,
    authorEmail,
  }
}

/**
 * Count existing files under the approved cwd for the dialog's warning. Nested
 * `.git` directories are skipped (a nested repository is not initialized over),
 * unreadable directories are ignored, and the walk is bounded so a huge tree
 * cannot hold the dialog. Directories themselves are not files; symlinks count
 * as entries and are not followed.
 * @param {string} cwd
 * @returns {Promise<{ count: number, truncated: boolean }>}
 */
export async function countExistingFiles(cwd) {
  let count = 0
  let visited = 0
  let truncated = false
  const stack = [cwd]
  while (stack.length > 0) {
    const dir = /** @type {string} */ (stack.pop())
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited += 1
      if (visited > FILE_COUNT_VISIT_LIMIT) {
        truncated = true
        return { count, truncated }
      }
      if (entry.isDirectory()) {
        if (entry.name !== '.git') stack.push(path.join(dir, entry.name))
      } else {
        count += 1
      }
    }
  }
  return { count, truncated }
}

/**
 * Read the pending marker. A missing file is `exists:false`; an unreadable or
 * corrupt one reports `value:null` with a diagnostic and is never trusted.
 * @param {string} commonDir
 * @returns {Promise<{ exists: boolean, path: string, value: Record<string, any> | null, error: string | null }>}
 */
export async function readInitAuthorizationMarker(commonDir) {
  const file = initAuthorizationMarkerPath(commonDir)
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, path: file, value: null, error: null }
    return { exists: true, path: file, value: null, error: String(error?.message ?? error) }
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, path: file, value: null, error: 'marker is not a JSON object' }
    }
    return { exists: true, path: file, value: parsed, error: null }
  } catch (error) {
    return { exists: true, path: file, value: null, error: String(error?.message ?? error) }
  }
}

/**
 * Atomically write the pending marker: a synced temp file in the same directory
 * opened owner-only (0600), then a replace-rename. A failure before the rename
 * removes the temp file and leaves any previous marker untouched.
 * @param {string} commonDir
 * @param {Record<string, any>} record
 * @param {{ onBeforeRename?: (files: { file: string, tmp: string }) => Promise<void> | void }} [options]
 * @returns {Promise<string>} marker path
 */
export async function writeInitAuthorizationMarker(commonDir, record, options = {}) {
  const file = initAuthorizationMarkerPath(commonDir)
  const dir = path.dirname(file)
  const phase = 'init-authorization-marker'
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw translateStateIo(error, { path: file, phase, action: 'create the directory for', note: 'no authorization marker was written' })
  }
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${crypto.randomUUID()}`)
  let handle
  try {
    handle = await fsp.open(tmp, 'wx', INIT_AUTHORIZATION_MARKER_MODE)
  } catch (error) {
    throw translateStateIo(error, { path: file, phase, action: 'write', note: 'no authorization marker was written' })
  }
  try {
    await handle.writeFile(JSON.stringify(record, null, 2), 'utf8')
    await handle.sync()
  } catch (error) {
    await handle.close().catch(() => {})
    await fsp.unlink(tmp).catch(() => {})
    throw translateStateIo(error, { path: file, phase, action: 'write', note: 'the previous marker, if any, is unchanged' })
  }
  try {
    await handle.close()
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {})
    throw translateStateIo(error, { path: file, phase, action: 'write', note: 'the previous marker, if any, is unchanged' })
  }
  try {
    if (process.platform !== 'win32') await fsp.chmod(tmp, INIT_AUTHORIZATION_MARKER_MODE).catch(() => {})
    if (options.onBeforeRename) await options.onBeforeRename({ file, tmp })
    await renameWithRetry(tmp, file)
    if (process.platform !== 'win32') await fsp.chmod(file, INIT_AUTHORIZATION_MARKER_MODE).catch(() => {})
  } catch (error) {
    await fsp.unlink(tmp).catch(() => {})
    if (error instanceof TowerToolError) throw error
    throw translateStateIo(error, { path: file, phase, action: 'rename', note: 'the previous marker, if any, is unchanged' })
  }
  return file
}

/**
 * Remove the pending marker after a successful tower_init folded it into state.
 * @param {string} commonDir
 * @returns {Promise<boolean>} true when a marker was removed
 */
export async function deleteInitAuthorizationMarker(commonDir) {
  const file = initAuthorizationMarkerPath(commonDir)
  try {
    await fsp.unlink(file)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw translateStateIo(error, { path: file, phase: 'init-authorization-marker', action: 'remove', note: 'the authorization is already recorded in Tower state' })
  }
}

/** Test-only existence check that does not read the marker. @param {string} commonDir */
export function initAuthorizationMarkerExistsSync(commonDir) {
  return fs.existsSync(initAuthorizationMarkerPath(commonDir))
}
