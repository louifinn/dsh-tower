// Doctor's workspace-identity check (#274).
//
// Read-only: compares the calling session's canonical cwd, the loaded state's
// repoRoot/commonDir, and an active workspace-lock binding when one exists.
// Every disagreement is a fail with an actionable remedy; a missing session cwd
// (for example a direct read-only embedder) is a warn because no identity claim
// can be checked, never a fabricated pass.
import path from 'node:path'
import { canonicalRepoPath, existingCanonicalDirectory, inspectRepository, sameRepoPath } from '../adapters/repoIdentity.js'

function row(status, detail, action) {
  return { id: 'workspace-identity', status, detail, ...(action ? { action } : {}) }
}

function cwdOf(agent) {
  return agent?.session?.header?.cwd ?? agent?.cwd ?? null
}

/**
 * The roster row making this agent a spawned child. Only a matching row gets
 * the #274 child common-dir rule; a main session or unknown agent must still be
 * at the Tower repository root itself.
 * @param {any} state
 * @param {any} agent
 */
function rosterChildRow(state, agent) {
  const id = agent?.id
  if (id === undefined || id === null) return null
  const wanted = String(id)
  const roster = Array.isArray(state?.roster) ? state.roster : []
  return roster.find((entry) => entry && (String(entry.agentId ?? '') === wanted || String(entry.sessionId ?? '') === wanted)) ?? null
}

/**
 * @param {{ tower: any, state: any, agent?: any, lockCommonDir?: string | null }} input
 * @returns {Promise<{ id: string, status: 'pass' | 'warn' | 'fail', detail: string, action?: string }>}
 */
export async function workspaceIdentityCheck({ tower, state, agent = null, lockCommonDir = null }) {
  const stateRepoRoot = typeof state?.repoRoot === 'string' && state.repoRoot.trim() ? state.repoRoot.trim() : null
  const stateCommonDir = typeof state?.commonDir === 'string' && state.commonDir.trim() ? state.commonDir.trim() : null
  const towerRootRaw = typeof tower?.root === 'string' ? tower.root : null
  const towerCommonRaw = typeof tower?.commonDir === 'string' ? tower.commonDir : null
  const towerRoot = towerRootRaw === null ? null : await canonicalRepoPath(towerRootRaw)
  const towerCommon = towerCommonRaw === null ? null : await canonicalRepoPath(towerCommonRaw)
  if (state === null || state === undefined) {
    return row(
      'warn',
      `Tower state is not loaded, so workspace identity could not be verified against ${towerRoot ?? 'the repository root'}`,
      'restore or initialize Tower state in this repository, then re-run tower.repo.doctor({}) inside tower_script',
    )
  }
  if (stateRepoRoot === null || stateCommonDir === null) {
    return row(
      'fail',
      `Tower state is missing ${stateRepoRoot === null ? 'repoRoot' : ''}${stateRepoRoot === null && stateCommonDir === null ? ' and ' : ''}${stateCommonDir === null ? 'commonDir' : ''}; workspace identity cannot agree with ${towerRoot ?? 'the repository root'}`,
      `restore a state.json with repoRoot and commonDir matching the Tower repository root ${towerRoot ?? '(unknown)'} and its Git common dir ${towerCommon ?? '(unknown)'}`,
    )
  }
  const stateRootCanonical = await canonicalRepoPath(stateRepoRoot)
  const stateCommonCanonical = await canonicalRepoPath(stateCommonDir)
  if (towerRoot !== null && !sameRepoPath(towerRoot, stateRootCanonical)) {
    return row(
      'fail',
      `state repoRoot ${stateRootCanonical} does not match the opened repository root ${towerRoot}`,
      `start the session at the repository root ${stateRootCanonical}, or restore state.json under the common dir of ${towerRoot}`,
    )
  }
  if (towerCommon !== null && !sameRepoPath(towerCommon, stateCommonCanonical)) {
    return row(
      'fail',
      `state commonDir ${stateCommonCanonical} does not match the opened Git common dir ${towerCommon}`,
      `restore state.json under ${towerCommon} for repository ${stateRootCanonical}`,
    )
  }

  const rawCwd = cwdOf(agent)
  if (typeof rawCwd !== 'string' || rawCwd.trim().length === 0) {
    return row(
      'warn',
      `session cwd is unavailable; expected the Tower repository root ${stateRootCanonical} (commonDir ${stateCommonCanonical})`,
      `run tower.repo.doctor({}) inside tower_script from a session whose cwd is the Tower repository root ${stateRootCanonical}`,
    )
  }
  const cwd = await existingCanonicalDirectory(rawCwd)
  if (cwd === null) {
    return row(
      'fail',
      `session cwd ${path.resolve(rawCwd)} is not an existing directory; the Tower repository root is ${stateRootCanonical}`,
      `start a session whose cwd is the Tower repository root ${stateRootCanonical}`,
    )
  }
  const identity = await inspectRepository(cwd)
  if (identity.kind !== 'git') {
    const reason = identity.kind === 'broken'
      ? identity.diagnostic
      : identity.kind === 'non-git'
        ? `${cwd} is not a Git repository`
        : identity.diagnostic
    return row(
      'fail',
      `session cwd ${cwd} cannot be the Tower repository root ${stateRootCanonical}: ${reason}`,
      `start a session whose cwd is the Tower repository root ${stateRootCanonical} (for a non-Git directory run tower.repo.init({}) inside tower_script there first)`,
    )
  }
  // A sanctioned spawned worker/reviewer may run in its mission worktree,
  // review checkout or sandbox. Its cwd is validated by the same parent
  // common-dir rule as tool execution: expectedCommonDir from its roster row
  // when present, otherwise state.commonDir for legacy rows.
  const childRow = rosterChildRow(state, agent)
  if (childRow) {
    const rowExpectedRaw = typeof childRow.expectedCommonDir === 'string' && childRow.expectedCommonDir.trim().length > 0
      ? childRow.expectedCommonDir.trim()
      : stateCommonDir
    const expectedCommon = await canonicalRepoPath(rowExpectedRaw)
    const childRoot = identity.mainRoot ?? identity.root
    const childMismatches = []
    if (!sameRepoPath(expectedCommon, identity.commonDir)) {
      childMismatches.push(`spawned child cwd ${identity.cwd} resolves to repository ${childRoot} (commonDir ${identity.commonDir}) but its roster row expects parent commonDir ${expectedCommon}`)
    }
    if (!sameRepoPath(expectedCommon, stateCommonCanonical)) {
      childMismatches.push(`roster expectedCommonDir ${expectedCommon} does not match state commonDir ${stateCommonCanonical}`)
    }
    if (!sameRepoPath(identity.commonDir, stateCommonCanonical)) {
      childMismatches.push(`spawned child cwd ${identity.cwd} resolves to commonDir ${identity.commonDir} but parent state commonDir is ${stateCommonCanonical}`)
    }
    if (!sameRepoPath(childRoot, stateRootCanonical)) {
      childMismatches.push(`spawned child cwd ${identity.cwd} resolves to repository ${childRoot} but state repoRoot is ${stateRootCanonical}`)
    }
    let childLockCanonical = null
    if (typeof lockCommonDir === 'string' && lockCommonDir.trim().length > 0) {
      childLockCanonical = await canonicalRepoPath(lockCommonDir)
      if (!sameRepoPath(childLockCanonical, identity.commonDir) || !sameRepoPath(childLockCanonical, stateCommonCanonical)) {
        childMismatches.push(`workspace lock commonDir is ${childLockCanonical} but the spawned child/state repository commonDir is ${identity.commonDir}`)
      }
    }
    if (childMismatches.length > 0) {
      return row(
        'fail',
        `${childMismatches.join('; ')}; a spawned child must stay in a checkout sharing the parent repository commonDir ${stateCommonCanonical} (state repoRoot ${stateRootCanonical})`,
        `start the spawned child in a mission worktree, review checkout or sandbox that shares the parent repository commonDir ${stateCommonCanonical} with repository ${stateRootCanonical}; if its checkout belongs to another repository, respawn it from the Tower repository root ${stateRootCanonical}`,
      )
    }
    const childLockNote = childLockCanonical !== null ? `, workspace lock commonDir ${childLockCanonical}` : ''
    return row(
      'pass',
      `spawned child cwd ${identity.cwd} shares parent repository commonDir ${stateCommonCanonical} with state repoRoot ${stateRootCanonical}${childLockNote}`,
    )
  }

  const mismatches = []
  if (!sameRepoPath(identity.cwd, stateRootCanonical)) {
    mismatches.push(
      identity.linkedWorktree
        ? `session cwd ${identity.cwd} is in a linked worktree checkout (${identity.root}) whose main checkout root is ${identity.mainRoot}, not the Tower repository root ${stateRootCanonical}`
        : identity.atRoot
          ? `session cwd resolves to repository ${identity.root} (cwd ${identity.cwd}) but state repoRoot is ${stateRootCanonical}`
          : `session cwd ${identity.cwd} is not the repository root (it resolves inside ${identity.root}) and state repoRoot is ${stateRootCanonical}`,
    )
  }
  if (!sameRepoPath(identity.commonDir, stateCommonCanonical)) {
    mismatches.push(`session cwd commonDir is ${identity.commonDir} but state commonDir is ${stateCommonCanonical}`)
  }
  let lockCanonical = null
  if (typeof lockCommonDir === 'string' && lockCommonDir.trim().length > 0) {
    lockCanonical = await canonicalRepoPath(lockCommonDir)
    if (!sameRepoPath(lockCanonical, identity.commonDir) || !sameRepoPath(lockCanonical, stateCommonCanonical)) {
      mismatches.push(`workspace lock commonDir is ${lockCanonical} but the session/state repository commonDir is ${identity.commonDir}`)
    }
  }
  if (mismatches.length > 0) {
    return row(
      'fail',
      `${mismatches.join('; ')}; required session cwd is the Tower repository root ${stateRootCanonical}`,
      `start a session whose cwd is the Tower repository root ${stateRootCanonical}; if a workspace lock is bound to another commonDir, run /tower off in that session to release it, then re-run doctor`,
    )
  }
  const lockNote = lockCanonical !== null ? `, workspace lock commonDir ${lockCanonical}` : ''
  return row(
    'pass',
    `session cwd ${identity.cwd} matches state repoRoot ${stateRootCanonical} and commonDir ${stateCommonCanonical}${lockNote}`,
  )
}
