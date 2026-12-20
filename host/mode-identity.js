// Mode-entry workspace identity (#274).
//
// Entering Tower mode does not touch the repository, so a plain non-Git cwd is
// allowed with an explicit tower_init notice. A subdirectory, linked worktree,
// broken .git, or a cwd whose Tower state/lock belongs to another repository is
// refused with repo-invalid before the mode entry is written.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import {
  canonicalRepoPath,
  existingCanonicalDirectory,
  inspectRepository,
  readStateIdentityFile,
  sameRepoPath,
} from '../adapters/repoIdentity.js'

function agentCwd(agent) {
  return agent?.session?.header?.cwd ?? agent?.cwd ?? null
}

function invalid(message, nextAction, details) {
  return new TowerToolError('repo-invalid', message, {
    ...(nextAction ? { nextAction } : {}),
    ...(details ? { details } : {}),
  })
}

/**
 * Validate the calling session's cwd for a mode entry or ownership takeover.
 * @param {any} agent
 * @param {{ boundCommonDir?: string | null }} [options]
 * @returns {Promise<{ kind: 'git' | 'non-git', cwd: string, root?: string, commonDir?: string, mainRoot?: string, notice: string | null }>}
 */
export async function assertModeEntryIdentity(agent, options = {}) {
  const rawCwd = agentCwd(agent)
  const cwd = await existingCanonicalDirectory(rawCwd)
  if (cwd === null) {
    const shown = typeof rawCwd === 'string' && rawCwd.trim() ? path.resolve(rawCwd) : '(no working directory)'
    throw invalid(
      `tower_mode refused: this session has no existing working directory (${shown}); start it at the Tower repository root, or in a directory you intend to initialize with tower_init`,
      'start the session at the Tower repository root, or in a new directory and run tower_init there',
      { cwd: shown },
    )
  }
  const identity = await inspectRepository(cwd)
  if (identity.kind === 'invalid-cwd') {
    throw invalid(
      `tower_mode refused: ${identity.diagnostic}; start the session at the Tower repository root`,
      'start the session at the Tower repository root, or in a new directory and run tower_init there',
      { cwd: identity.cwd },
    )
  }
  if (identity.kind === 'broken') {
    throw invalid(
      `tower_mode refused: ${identity.diagnostic}; the .git metadata at ${identity.cwd} is broken, not a plain non-Git directory — repair or remove it before entering Tower mode`,
      `repair or remove the broken .git metadata at ${identity.cwd}, then retry`,
      { cwd: identity.cwd },
    )
  }
  if (identity.kind === 'non-git') {
    if (typeof options.boundCommonDir === 'string' && options.boundCommonDir.trim()) {
      const expected = (await canonicalRepoPath(options.boundCommonDir)) ?? path.resolve(options.boundCommonDir)
      throw invalid(
        `tower_mode refused: this session's workspace lock is bound to repository ${path.dirname(expected)} (commonDir ${expected}) but the session cwd ${identity.cwd} is not a Git repository; run /tower off in the locked session and start a session at the main checkout root ${path.dirname(expected)}`,
        `run /tower off in the locked session, then start a session at ${path.dirname(expected)}`,
        { cwd: identity.cwd, lockCommonDir: expected },
      )
    }
    return {
      kind: 'non-git',
      cwd: identity.cwd,
      notice: `this directory (${identity.cwd}) is not a Git repository; run tower_init here to initialize it before repo-scoped Tower tools can use the repository`,
    }
  }
  if (!identity.atRoot) {
    const required = identity.linkedWorktree ? identity.mainRoot : identity.root
    const where = identity.linkedWorktree
      ? `is inside a linked worktree checkout (${identity.root}), which is not the Tower repository root; the main checkout root is ${required}`
      : `is a subdirectory of the repository root ${required}`
    throw invalid(
      `tower_mode refused: this session's working directory ${identity.cwd} ${where}; start a session whose cwd is the repository root ${required}`,
      `start a session whose cwd is the repository root ${required}`,
      { cwd: identity.cwd, ...(identity.linkedWorktree ? { worktreeRoot: identity.root } : {}), requiredRoot: required },
    )
  }
  if (identity.linkedWorktree) {
    throw invalid(
      `tower_mode refused: this session's working directory ${identity.cwd} is a linked worktree checkout; the Tower repository root is the main checkout ${identity.mainRoot}; start the session at ${identity.mainRoot}`,
      `start the session at the main checkout root ${identity.mainRoot}`,
      { cwd: identity.cwd, requiredRoot: identity.mainRoot },
    )
  }
  const stateInfo = await readStateIdentityFile(identity.commonDir)
  if (stateInfo.state) {
    const rawRoot = typeof stateInfo.state.repoRoot === 'string' && stateInfo.state.repoRoot.trim()
      ? stateInfo.state.repoRoot.trim()
      : null
    const rawCommon = typeof stateInfo.state.commonDir === 'string' && stateInfo.state.commonDir.trim()
      ? stateInfo.state.commonDir.trim()
      : null
    if (rawRoot !== null && !sameRepoPath(await canonicalRepoPath(rawRoot), identity.root)) {
      const required = await canonicalRepoPath(rawRoot)
      throw invalid(
        `tower_mode refused: this session is in ${identity.root} (cwd ${identity.cwd}) but Tower state ${stateInfo.path} belongs to another repository ${required}; use a session whose cwd is the Tower repository root ${required}, or initialize ${identity.root} with tower_init`,
        `start a session whose cwd is ${required}, or run tower_init at ${identity.root} after resolving the other repository's state`,
        { cwdRepo: identity.root, stateRepoRoot: required },
      )
    }
    if (rawCommon !== null && !sameRepoPath(await canonicalRepoPath(rawCommon), identity.commonDir)) {
      const requiredCommon = await canonicalRepoPath(rawCommon)
      const requiredRoot = rawRoot === null ? identity.root : await canonicalRepoPath(rawRoot)
      throw invalid(
        `tower_mode refused: this session is in ${identity.root} (commonDir ${identity.commonDir}) but Tower state ${stateInfo.path} records commonDir ${requiredCommon} for repository ${requiredRoot}; use a session whose cwd is the Tower repository root ${requiredRoot}`,
        `start a session whose cwd is ${requiredRoot}, or run tower_init at ${identity.root} after resolving the other repository's state`,
        { cwdRepo: identity.root, stateRepoRoot: requiredRoot, stateCommonDir: requiredCommon },
      )
    }
  }
  if (typeof options.boundCommonDir === 'string' && options.boundCommonDir.trim()) {
    const expected = (await canonicalRepoPath(options.boundCommonDir)) ?? path.resolve(options.boundCommonDir)
    if (!sameRepoPath(expected, identity.commonDir)) {
      const lockRoot = (await canonicalRepoPath(path.dirname(expected))) ?? path.dirname(expected)
      throw invalid(
        `tower_mode refused: this session's workspace lock is bound to repository ${lockRoot} (commonDir ${expected}) but the session cwd ${identity.cwd} resolves to repository ${identity.root} (commonDir ${identity.commonDir}); run /tower off in the locked session before switching repositories, then start a session whose cwd is ${identity.mainRoot}`,
        `run /tower off in the session holding ${expected}, then start a session whose cwd is ${identity.mainRoot}`,
        { lockCommonDir: expected, lockRepoRoot: lockRoot, cwdRepo: identity.root, cwdCommonDir: identity.commonDir },
      )
    }
  }
  return {
    kind: 'git',
    cwd: identity.cwd,
    root: identity.root,
    commonDir: identity.commonDir,
    mainRoot: identity.mainRoot,
    notice: null,
  }
}
