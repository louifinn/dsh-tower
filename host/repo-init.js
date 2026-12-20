// tower_init repository bootstrap and autoGitInit path (#274).
//
// The input is the already-resolved session cwd. autoGitInit (until #275 adds
// explicit human authorization) may initialize only that directory: it never
// accepts an arbitrary path, a broken .git, or an unborn repository, and it
// never runs git init where a .git marker already exists.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import { fsp } from '../adapters/store-fs.js'
import { git, hasAnyCommit, resolveRepo } from '../adapters/git.js'
import { inspectRepository } from '../adapters/repoIdentity.js'

/**
 * Resolve an existing repository or, when autoGitInit is enabled, initialize the
 * session cwd with git init plus one empty initial commit.
 * @param {string} repoRootInput canonical session cwd
 * @param {boolean} autoGitInit
 */
export async function ensureRepository(repoRootInput, autoGitInit) {
  try {
    return await resolveRepo(repoRootInput)
  } catch (error) {
    if (autoGitInit !== true) throw error
    if (typeof repoRootInput !== 'string' || !path.isAbsolute(repoRootInput)) {
      throw new TowerToolError('repo-invalid', `autoGitInit requires an absolute directory path: ${repoRootInput}`)
    }
    const resolved = path.resolve(repoRootInput)
    let stat = null
    try {
      stat = await fsp.stat(resolved)
    } catch {
      stat = null
    }
    if (!stat || !stat.isDirectory()) {
      throw new TowerToolError('repo-invalid', `autoGitInit requires an existing directory: ${resolved}`)
    }
    if (resolved === path.parse(resolved).root) {
      throw new TowerToolError('repo-invalid', 'autoGitInit refuses to initialize a filesystem root')
    }
    // A broken .git marker is not a plain non-Git directory: never overwrite it
    // with a fresh git init. inspectRepository distinguishes it from non-git.
    const identity = await inspectRepository(resolved)
    if (identity.kind === 'broken') {
      throw new TowerToolError(
        'repo-invalid',
        `tower_init refused: ${identity.diagnostic}; a broken .git is never treated as a plain non-Git directory and is never re-initialized automatically`,
        { nextAction: `repair or remove the broken .git metadata at ${resolved}, then retry tower_init` },
      )
    }
    if (identity.kind === 'git') {
      // Resolution failed for another reason; retry so the real diagnostic wins.
      return await resolveRepo(resolved)
    }
    await git(resolved, ['init'])
    const repo = await resolveRepo(resolved)
    if (!(await hasAnyCommit(repo.root))) {
      await git(repo.root, [
        '-c',
        'user.name=dsh-tower',
        '-c',
        'user.email=dsh-tower@localhost',
        'commit',
        '--allow-empty',
        '-m',
        'tower: initial empty commit',
      ])
    }
    return repo
  }
}
