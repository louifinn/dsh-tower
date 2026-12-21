// tower_init repository resolution (#274/#275).
//
// This helper only resolves an existing repository for the already-resolved
// session cwd. It never runs `git init`: since #275 repository creation is
// possible only through the human-authorized flow in
// `host/git-init-authorization.js`, which runs after an explicit `initialize`
// answer collected by the Host through the userQuestions service.
import { resolveRepo } from '../adapters/git.js'

/**
 * Resolve the existing repository at the session cwd. `git init` is never run
 * here; a non-Git directory is refused with `repo-invalid`.
 * @param {string} repoRootInput canonical session cwd
 */
export async function ensureRepository(repoRootInput) {
  return resolveRepo(repoRootInput)
}
