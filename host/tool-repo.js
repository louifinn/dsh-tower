// cwd-only repository identity for every repo-scoped tool (#274).
//
// Tower state lives at <git-common-dir>/dsh-tower/state.json and belongs to the
// main checkout root (the parent of a standard `.git` common dir). A tool call
// is admitted only when the calling session's cwd is canonically that main
// checkout root. An explicit `repoRoot` or a workspace-lock binding may only
// CONFIRM the cwd identity; neither can select another repository.
//
// A spawned worker/reviewer is the one deliberate exception: its cwd is a
// mission worktree (or sandbox) whose Git common dir must equal the parent
// repository's common dir recorded on its roster row (`expectedCommonDir`).
// The comparison is the same for main sessions and children: canonical realpath
// spelling, trailing separators removed, Windows comparisons case-insensitive.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import {
  canonicalRepoPath,
  existingCanonicalDirectory,
  inspectRepository,
  readStateIdentityFile,
  sameRepoPath,
} from '../adapters/repoIdentity.js'
import { agentCwd, agentKey, modeState } from './mode-state.js'
import {
  __testResetRepoIdentity,
  globalChildExpectation,
  rememberChildRepo,
  rememberSessionRepo,
  sessionRepoExpectation,
} from './repo-expectations.js'

export { __testResetRepoIdentity, rememberChildRepo }

const REPO_ROOT = 'repoRoot'

/**
 * The explicit field, normalized. It is retained for confirmation and
 * compatibility only; #277 removes it from the schemas.
 * @param {any} args
 * @returns {string | null}
 */
export function explicitRepoRoot(args) {
  const value = args?.[REPO_ROOT]
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/**
 * The root named by a workspace-lock binding, for diagnostics and cancellation
 * records. Identity checks compare the binding's commonDir, never trust this
 * derived root as a repository selector.
 * @param {any} agent
 * @returns {string | null}
 */
export function boundRepoRoot(agent) {
  const key = agentKey(agent)
  const commonDir = key ? modeState.get(key)?.lock?.commonDir : null
  if (typeof commonDir !== 'string' || commonDir.trim().length === 0) return null
  const root = path.resolve(path.dirname(path.resolve(commonDir)))
  return root === path.parse(root).root ? null : root
}

function repoInvalid(message, nextAction, details) {
  return new TowerToolError('repo-invalid', message, {
    ...(nextAction ? { nextAction } : {}),
    ...(details ? { details } : {}),
  })
}

function invalidArgument(message, details) {
  return new TowerToolError('invalid-argument', message, details ? { details } : {})
}

function agentIdOf(exec) {
  const id = exec?.agent?.id
  return id === undefined || id === null ? null : String(id)
}

function expectedRootForCommonDir(commonDir) {
  const root = path.dirname(commonDir)
  return root === path.parse(root).root ? commonDir : root
}

function childMismatch(name, identity, expectedCommonDir, expectedRoot) {
  const requiredRoot = expectedRoot ?? expectedRootForCommonDir(expectedCommonDir)
  const childRoot = identity.kind === 'git' ? identity.mainRoot ?? identity.root : identity.cwd ?? identity.raw ?? 'unknown'
  const childCommon = identity.kind === 'git' ? identity.commonDir : identity.cwd ?? identity.raw ?? 'unknown'
  const childCwd = identity.cwd ?? childRoot
  return repoInvalid(
    `${name} refused: this spawned child resolves to repository ${childRoot} (cwd ${childCwd}, commonDir ${childCommon}) but its parent repository is ${requiredRoot} (commonDir ${expectedCommonDir}); a worker or reviewer must resolve to the parent's common dir ${expectedCommonDir}`,
    `restart the spawned agent from a session whose cwd is the parent Tower repository root ${requiredRoot}; the child session must stay inside a checkout sharing ${expectedCommonDir}`,
    { expectedCommonDir, expectedRoot: requiredRoot, childCommonDir: childCommon, childRoot, childCwd },
  )
}

function stateMismatch(name, identity, stateInfo) {
  const raw = stateInfo.state ?? {}
  const stateRoot = typeof raw.repoRoot === 'string' && raw.repoRoot.trim() ? raw.repoRoot.trim() : null
  const stateCommon = typeof raw.commonDir === 'string' && raw.commonDir.trim() ? raw.commonDir.trim() : null
  return {
    raw,
    stateRoot,
    stateCommon,
    async check() {
      if (stateRoot !== null) {
        const canonical = await canonicalRepoPath(stateRoot)
        if (!sameRepoPath(canonical, identity.root)) {
          const required = canonical
          throw repoInvalid(
            `${name} refused: this session is in ${identity.root} (cwd ${identity.cwd}) but Tower state ${stateInfo.path} belongs to repository ${required} (commonDir ${stateCommon ?? 'unknown'}); use a session whose cwd is the Tower repository root ${required}, or initialize ${identity.root} with tower_init`,
            `start a session whose cwd is ${required}, or run tower_init at ${identity.root} after resolving the other repository's state`,
            { cwdRepo: identity.root, cwdCommonDir: identity.commonDir, stateRepoRoot: required, stateCommonDir: stateCommon ?? null },
          )
        }
      }
      if (stateCommon !== null) {
        const canonical = await canonicalRepoPath(stateCommon)
        if (!sameRepoPath(canonical, identity.commonDir)) {
          const requiredRoot = stateRoot === null ? identity.root : await canonicalRepoPath(stateRoot)
          throw repoInvalid(
            `${name} refused: this session is in ${identity.root} (commonDir ${identity.commonDir}) but Tower state ${stateInfo.path} records commonDir ${canonical} for repository ${requiredRoot}; use a session whose cwd is the Tower repository root ${requiredRoot}, or initialize ${identity.root} with tower_init`,
            `start a session whose cwd is ${requiredRoot}, or run tower_init at ${identity.root} after resolving the other repository's state`,
            { cwdRepo: identity.root, cwdCommonDir: identity.commonDir, stateRepoRoot: requiredRoot, stateCommonDir: canonical },
          )
        }
      }
    },
  }
}

async function assertBoundLock(name, agentId, identity) {
  if (agentId === null) return
  const lockCommonRaw = modeState.get(agentId)?.lock?.commonDir
  if (typeof lockCommonRaw !== 'string' || lockCommonRaw.trim().length === 0) return
  const lockCommon = await canonicalRepoPath(lockCommonRaw)
  if (!sameRepoPath(lockCommon, identity.commonDir)) {
    const lockRoot = await canonicalRepoPath(expectedRootForCommonDir(lockCommon))
    const required = identity.mainRoot ?? identity.root
    throw repoInvalid(
      `${name} refused: this session's workspace lock is bound to repository ${lockRoot} (commonDir ${lockCommon}) but the session cwd ${identity.cwd} resolves to repository ${identity.root} (commonDir ${identity.commonDir}); run /tower off in the locked session before switching repositories, then start a session whose cwd is the Tower repository root ${required}`,
      `run /tower off in the session holding ${lockCommon}, then start a session whose cwd is ${required}`,
      { lockCommonDir: lockCommon, lockRepoRoot: lockRoot, cwdRepo: identity.root, cwdCommonDir: identity.commonDir },
    )
  }
}

async function assertExplicitConfirm(name, explicit, identity, allowedRoots, init = false) {
  if (explicit === null) return
  if (!path.isAbsolute(explicit)) {
    const message = `${name} refused: explicit repoRoot must be an absolute path, got ${explicit}; the session cwd is ${identity.cwd}`
    throw init ? invalidArgument(message) : repoInvalid(message, `pass the absolute Tower repository root ${allowedRoots[0]} or omit repoRoot`)
  }
  const canonical = await canonicalRepoPath(explicit)
  const matches = allowedRoots.some((root) => sameRepoPath(canonical, root))
  if (matches) return
  const primary = allowedRoots[0]
  if (init) {
    throw invalidArgument(
      `${name} refused: repoRoot ${canonical} does not match this session's working directory ${identity.cwd}; tower_init initializes only the session cwd and an explicit repoRoot may only confirm that same canonical directory`,
      { repoRoot: canonical, cwd: identity.cwd },
    )
  }
  throw repoInvalid(
    `${name} refused: this session is in ${identity.root} (cwd ${identity.cwd}) but explicit repoRoot points to ${canonical}; explicit repoRoot can only confirm the cwd repository and never select another one — use a session whose cwd is the Tower repository root ${primary}`,
    `start a session whose cwd is ${primary} (or remove repoRoot so the session cwd is used)`,
    { cwdRepo: identity.root, cwdCommonDir: identity.commonDir, explicitRepoRoot: canonical, requiredRoot: primary },
  )
}

function nonGitError(name, identity) {
  return repoInvalid(
    `${name} refused: this session's working directory ${identity.cwd} is not a Git repository, so it cannot be the Tower repository root; run tower_init here to initialize this directory (tower_init({repoRoot:${JSON.stringify(identity.cwd)}})) and make an initial commit before using repo-scoped Tower tools`,
    `run tower_init in ${identity.cwd} to initialize this directory, then make an initial commit`,
    { cwd: identity.cwd },
  )
}

function invalidCwdError(name, identity) {
  const cwd = identity.cwd ?? '(none)'
  return repoInvalid(
    `${name} refused: ${identity.diagnostic}; start the session in the Tower repository root (or in a new directory and run tower_init there)`,
    `start a session whose cwd is the Tower repository root; for a new directory run tower_init here`,
    { cwd },
  )
}

function brokenRepoError(name, identity) {
  return repoInvalid(
    `${name} refused: ${identity.diagnostic}; the .git metadata at ${identity.cwd} is broken, not a plain non-Git directory — repair or remove the broken Git metadata, then retry (tower_init refuses a broken .git and never runs git init over it)`,
    `repair or remove the broken .git metadata at ${identity.cwd}, then retry`,
    { cwd: identity.cwd },
  )
}

function subdirError(name, identity) {
  const required = identity.linkedWorktree ? identity.mainRoot : identity.root
  const where = identity.linkedWorktree
    ? `is inside a linked worktree checkout (${identity.root}), which is not the Tower repository root; the main checkout root is ${required}`
    : `is a subdirectory of the repository root ${required}`
  return repoInvalid(
    `${name} refused: this session's working directory ${identity.cwd} ${where}; start a session whose cwd is the repository root ${required}`,
    `start a session whose cwd is the Tower repository root ${required}`,
    { cwd: identity.cwd, ...(identity.linkedWorktree ? { worktreeRoot: identity.root } : {}), requiredRoot: required },
  )
}

function linkedWorktreeError(name, identity) {
  const main = identity.mainRoot
  return repoInvalid(
    `${name} refused: this session's working directory ${identity.cwd} is a linked worktree checkout; the Tower repository root is the main checkout ${main}; start the main session at ${main} (only a spawned worker/reviewer may run inside a mission worktree)`,
    `start the session at the main checkout root ${main}`,
    { cwd: identity.cwd, worktreeRoot: identity.root, requiredRoot: main },
  )
}

function parentLineage(exec) {
  const header = exec?.agent?.session?.header
  const id = header?.parentSession ?? header?.parentSessionId ?? exec?.agent?.parentSessionId ?? null
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : null
}

function stateRosterRow(stateInfo, agentId) {
  if (agentId === null) return null
  const roster = Array.isArray(stateInfo.state?.roster) ? stateInfo.state.roster : []
  return roster.find((row) => row && (String(row.agentId ?? '') === agentId || String(row.sessionId ?? '') === agentId)) ?? null
}

async function enforceKnownChildBeforeRepoCheck(name, identity, exec) {
  const agentId = agentIdOf(exec)
  for (const expectedRaw of [globalChildExpectation(agentId), sessionRepoExpectation(parentLineage(exec))?.commonDir]) {
    if (typeof expectedRaw !== 'string' || expectedRaw.trim().length === 0) continue
    const expected = await canonicalRepoPath(expectedRaw)
    if (expected === null) continue
    if (identity.kind !== 'git' || !sameRepoPath(expected, identity.commonDir)) {
      throw childMismatch(name, identity, expected, expectedRootForCommonDir(expected))
    }
  }
}

/**
 * Decide whether this caller is a spawned child and whether it resolves to the
 * expected parent common dir. Returns `{mainRoot, expectedCommonDir}` for a
 * child or null for a main session.
 */
async function childIdentityFor(name, identity, exec, stateInfo) {
  const agentId = agentIdOf(exec)
  const row = stateRosterRow(stateInfo, agentId)
  if (row) {
    const rowExpected = typeof row.expectedCommonDir === 'string' && row.expectedCommonDir.trim()
      ? row.expectedCommonDir.trim()
      : null
    const stateCommonRaw = typeof stateInfo.state?.commonDir === 'string' && stateInfo.state.commonDir.trim()
      ? stateInfo.state.commonDir.trim()
      : null
    const expectedRaw = rowExpected ?? stateCommonRaw ?? identity.commonDir
    const expected = (await canonicalRepoPath(expectedRaw)) ?? path.resolve(expectedRaw)
    if (!sameRepoPath(expected, identity.commonDir)) {
      throw childMismatch(name, identity, expected, path.dirname(expected))
    }
    if (stateCommonRaw !== null) {
      const stateCommon = (await canonicalRepoPath(stateCommonRaw)) ?? path.resolve(stateCommonRaw)
      if (!sameRepoPath(stateCommon, identity.commonDir)) {
        throw childMismatch(name, identity, stateCommon, expectedRootForCommonDir(stateCommon))
      }
    }
    const stateRoot = typeof stateInfo.state?.repoRoot === 'string' && stateInfo.state.repoRoot.trim()
      ? await canonicalRepoPath(stateInfo.state.repoRoot.trim())
      : null
    if (stateRoot !== null && !sameRepoPath(stateRoot, identity.mainRoot ?? identity.root)) {
      throw childMismatch(name, identity, expected, stateRoot)
    }
    rememberChildRepo(agentId, expected)
    return { mainRoot: identity.mainRoot ?? identity.root, expectedCommonDir: expected }
  }

  const knownExpectedRaw = globalChildExpectation(agentId)
  if (knownExpectedRaw !== null) {
    const expected = (await canonicalRepoPath(knownExpectedRaw)) ?? path.resolve(knownExpectedRaw)
    if (!sameRepoPath(expected, identity.commonDir)) {
      throw childMismatch(name, identity, expected, path.dirname(expected))
    }
    return { mainRoot: identity.mainRoot ?? identity.root, expectedCommonDir: expected }
  }

  const parentId = parentLineage(exec)
  if (parentId !== null) {
    const parentExpected = sessionRepoExpectation(parentId)?.commonDir
      ?? modeState.get(parentId)?.lock?.commonDir
      ?? null
    if (typeof parentExpected === 'string' && parentExpected.trim().length > 0) {
      const expected = (await canonicalRepoPath(parentExpected)) ?? path.resolve(parentExpected)
      if (!sameRepoPath(expected, identity.commonDir)) {
        throw childMismatch(name, identity, expected, path.dirname(expected))
      }
      rememberChildRepo(agentId, expected)
      return { mainRoot: identity.mainRoot ?? identity.root, expectedCommonDir: expected }
    }
    const required = (await canonicalRepoPath(identity.commonDir)) ?? path.resolve(identity.commonDir)
    throw repoInvalid(
      `${name} refused: spawned child ${agentId} resolves to repository ${identity.root} (commonDir ${identity.commonDir}) but its parent session ${parentId} has no recorded repository identity to confirm the child uses the parent's common dir; restart the child from the Tower repository root`,
      `start the parent session in the Tower repository root and respawn the child so its expected common dir is recorded`,
      { childAgentId: agentId, parentSessionId: parentId, childCommonDir: required, childRoot: identity.root },
    )
  }
  return null
}

async function resolveInitTarget(args, exec, explicit, options = {}) {
  const rawCwd = agentCwd(exec?.agent)
  const cwd = await existingCanonicalDirectory(rawCwd)
  if (cwd === null) {
    const shown = typeof rawCwd === 'string' && rawCwd.trim() ? path.resolve(rawCwd) : '(no working directory)'
    throw repoInvalid(
      `tower_init refused: it requires an existing session working directory, got ${shown}; tower_init initializes only the session cwd — start a session at the directory you want to initialize`,
      'start a session in an existing directory and run tower_init there',
      { cwd: shown },
    )
  }
  if (explicit !== null) {
    if (!path.isAbsolute(explicit)) {
      throw invalidArgument(`tower_init refused: repoRoot must be absolute, got ${explicit}; the session cwd is ${cwd}`)
    }
    const explicitCanonical = await canonicalRepoPath(explicit)
    if (!sameRepoPath(explicitCanonical, cwd)) {
      throw invalidArgument(
        `tower_init refused: repoRoot ${explicitCanonical} does not match this session's working directory ${cwd}; tower_init initializes only the session cwd and an explicit repoRoot may only confirm that same canonical directory`,
        { repoRoot: explicitCanonical, cwd },
      )
    }
  }
  const identity = await inspectRepository(cwd, { ...options, probeUnborn: true })
  if (identity.kind === 'invalid-cwd') throw invalidCwdError('tower_init', identity)
  if (identity.kind === 'broken') throw brokenRepoError('tower_init', identity)
  if (identity.kind === 'non-git') {
    if (args?.op === 'adopt') {
      throw repoInvalid(
        `tower_init({op:"adopt"}) refused: this session's working directory ${identity.cwd} is not a Git repository; adopt requires the Tower repository root`,
        `start a session at the Tower repository root, or run tower_init({op:"init"}) here first`,
        { cwd: identity.cwd },
      )
    }
    return { repoRoot: identity.cwd, identity, stateInfo: null }
  }
  if (!identity.atRoot) throw subdirError('tower_init', identity)
  if (identity.linkedWorktree) throw linkedWorktreeError('tower_init', identity)
  if (identity.unbornHead) {
    throw repoInvalid(
      `tower_init refused: the Git repository at ${identity.cwd} has an unborn HEAD (no commits yet); make an initial commit first, then retry tower_init — Tower will not prompt or create an automatic commit here`,
      `make an initial commit in ${identity.cwd} first, then retry tower_init`,
      { cwd: identity.cwd },
    )
  }
  const stateInfo = await readStateIdentityFile(identity.commonDir)
  const mismatch = stateMismatch('tower_init', identity, stateInfo)
  await mismatch.check()
  await assertBoundLock('tower_init', agentIdOf(exec), identity)
  rememberSessionRepo(agentIdOf(exec), identity)
  return { repoRoot: identity.root, identity, stateInfo }
}

/**
 * Resolve the repository for one tool call from the session cwd only.
 * Returns null for `tower_reload` without an explicit confirmation, preserving
 * its documented no-repository escape hatch.
 * @param {string} name
 * @param {any} args
 * @param {any} exec
 * @returns {Promise<string | null>}
 */
export async function resolveToolRepoRoot(name, args, exec, options = {}) {
  const explicit = explicitRepoRoot(args)
  if (name === 'tower_init') {
    const target = await resolveInitTarget(args, exec, explicit, options)
    return target.repoRoot
  }
  if (name === 'tower_reload' && explicit === null) return null

  const rawCwd = agentCwd(exec?.agent)
  const agentId = agentIdOf(exec)
  const cwd = await existingCanonicalDirectory(rawCwd)
  if (cwd === null) {
    const identity = {
      kind: 'invalid-cwd',
      cwd: typeof rawCwd === 'string' && rawCwd.trim() ? path.resolve(rawCwd) : null,
      diagnostic: rawCwd === null || rawCwd === undefined || rawCwd === ''
        ? 'no session working directory is recorded'
        : `the session working directory is not an existing directory: ${path.resolve(rawCwd)}`,
    }
    await enforceKnownChildBeforeRepoCheck(name, identity, exec)
    throw invalidCwdError(name, identity)
  }

  const identity = await inspectRepository(cwd, options)
  if (identity.kind === 'invalid-cwd') throw invalidCwdError(name, identity)
  if (identity.kind !== 'git') {
    await enforceKnownChildBeforeRepoCheck(name, identity, exec)
    if (identity.kind === 'broken') throw brokenRepoError(name, identity)
    throw nonGitError(name, identity)
  }

  const stateInfo = await readStateIdentityFile(identity.commonDir)
  const child = await childIdentityFor(name, identity, exec, stateInfo)
  if (child) {
    if (explicit !== null) {
      await assertExplicitConfirm(name, explicit, identity, [child.mainRoot, identity.root])
    }
    await assertBoundLock(name, agentId, identity)
    return child.mainRoot
  }

  if (!identity.atRoot) throw subdirError(name, identity)
  if (identity.linkedWorktree) throw linkedWorktreeError(name, identity)
  if (explicit !== null) {
    await assertExplicitConfirm(name, explicit, identity, [identity.root])
  }
  const mismatch = stateMismatch(name, identity, stateInfo)
  await mismatch.check()
  await assertBoundLock(name, agentId, identity)
  rememberSessionRepo(agentId, identity)
  return identity.root
}
