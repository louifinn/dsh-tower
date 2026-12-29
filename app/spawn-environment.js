// #264 Phase 1: worker-context environment predicate, target validation and
// recreate checkout helpers. Split from app/spawn-context.js so both modules
// stay under the 800-line architecture ceiling.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import { ROSTER_INACTIVE_STATES, ROSTER_STATE } from '../domain/vocabulary.js'
import { isWorkerRole } from '../domain/roles.js'
import { isFullSha } from '../domain/missions/checkpoints.js'
import { worktreeBranch, worktreePath } from '../domain/integration/provision.js'
import { RESUME_DIFF_STAT_MAX_CHARS } from '../domain/collab/spawn-context.js'
import { duplicateAttemptTokenError, findAttemptByRequestId } from './attempt-tokens.js'
import { removeUnrecordedWorktree, resolveCheckoutRoot } from './provision.js'

/**
 * @param {string} message
 * @param {{ code?: string, reason: string, resumable: boolean, remedy: string, details?: Record<string, any> }} facts
 * @returns {TowerToolError}
 */
export function contextRefusal(message, facts) {
  /** @type {any} */
  const error = new TowerToolError(facts.code ?? 'invalid-transition', message, {
    nextAction: facts.remedy,
    details: { ...(facts.details ?? {}), reason: facts.reason, resumable: facts.resumable, remedy: facts.remedy },
  })
  error.resumable = facts.resumable
  error.remedy = facts.remedy
  return error
}

/**
 * Read-only early duplicate-token check so a deterministic retry refuses before
 * provisioning or any other write. The state lock inside beginAttempt/the reuse
 * claim is the final one-start guard for concurrent calls.
 * @param {any} tower
 * @param {string | null} requestId
 * @param {Record<string, any>} [requested]
 */
export async function assertAttemptTokenAvailable(tower, requestId, requested = {}) {
  if (typeof requestId !== 'string' || requestId.length === 0) return
  const state = await tower.load()
  const existing = findAttemptByRequestId(state, requestId)
  if (existing) throw duplicateAttemptTokenError(existing, { ...requested, requestId })
}

/**
 * Validate the named target row before any pre-flight write. Pure roster facts:
 * the row must belong to this mission, be a worker, be stopped (inactive state)
 * and name a recorded child. Running/unverified stop state is checked with the
 * authoritative observation in spawnWithWorkerContext.
 * @param {{ roster: any[], missionId: string, request: { target: string | null, contextLabel: string } }} input
 * @returns {any}
 */
export function resolveWorkerContextTarget({ roster, missionId, request }) {
  const targetName = request.target
  const row = (Array.isArray(roster) ? roster : []).find((entry) => entry?.name === targetName)
  if (!row) {
    const remedy = `inspect tower_inspect view:"roster" or view:"status" missionId:"${missionId}" for a stopped worker name, or use context:"fresh"; no worker was started`
    throw contextRefusal(`tower_spawn context:"${request.contextLabel}" names no roster row "${targetName}"`, {
      code: 'invalid-argument',
      reason: 'unknown-worker-context-target',
      resumable: false,
      remedy,
      details: { context: request.contextLabel, missionId },
    })
  }
  if (row.missionId !== missionId) {
    const remedy = 'name a stopped worker row of this mission, or use context:"fresh"; no worker was started'
    throw contextRefusal(
      `tower_spawn context:"${request.contextLabel}" names roster row "${targetName}" of mission ${String(row.missionId ?? 'none')}, not this mission ${missionId}; worker context never crosses missions`,
      {
        code: 'invalid-argument',
        reason: 'worker-context-foreign-mission',
        resumable: false,
        remedy,
        details: { context: request.contextLabel, missionId, rowMissionId: row.missionId ?? null },
      },
    )
  }
  if (!isWorkerRole(row.role)) {
    const remedy = 'name a worker roster row, or use context:"fresh"; no worker was started'
    throw contextRefusal(
      `tower_spawn context:"${request.contextLabel}" targets roster row "${targetName}" with role ${String(row.role)}; worker context resumes only a stopped worker`,
      {
        code: 'invalid-argument',
        reason: 'worker-context-target-not-worker',
        resumable: false,
        remedy,
        details: { context: request.contextLabel, role: String(row.role) },
      },
    )
  }
  if (row.state === ROSTER_STATE.retired) {
    // A retired row was superseded by a newer worker row; warming its old child
    // could reactivate a stale agent on a checkout the current owner may reuse.
    const remedy = `"${targetName}" is retired and superseded; name the mission's current owner worker row from tower_inspect view:"roster", or start a fresh worker with context:"fresh"; no worker was started`
    throw contextRefusal(
      `roster row "${targetName}" is retired (superseded by a newer worker row); worker context never wakes or reuses a retired child`,
      {
        reason: 'worker-context-target-retired',
        resumable: true,
        remedy,
        details: { state: row.state, context: request.contextLabel },
      },
    )
  }
  if (!ROSTER_INACTIVE_STATES.includes(row.state)) {
    const remedy = `stop ${targetName} with tower_interrupt (or wait for it to finish and settle), then retry context:"worker:${targetName}"; no worker was started`
    throw contextRefusal(
      `roster row "${targetName}" is ${String(row.state)}; worker context resumes only a stopped row and never attaches to a running/active/reserved one`,
      {
        reason: 'worker-context-target-not-stopped',
        resumable: true,
        remedy,
        details: { state: String(row.state), context: request.contextLabel },
      },
    )
  }
  if (typeof row.agentId !== 'string' || row.agentId.length === 0) {
    const remedy = 'start a fresh worker with context:"fresh"; no worker was started'
    throw contextRefusal(
      `roster row "${targetName}" records no agent id to resume; a stopped worker with no recorded child cannot be resumed`,
      {
        reason: 'worker-context-no-agent-id',
        resumable: false,
        remedy,
        details: { context: request.contextLabel },
      },
    )
  }
  return row
}

/**
 * @param {string} left
 * @param {string} right
 */
function samePath(left, right) {
  const a = path.resolve(left)
  const b = path.resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/**
 * The reuse predicate. Returns `{ valid, reasons, worktree, headTip }` and never
 * writes state or wakes anything. Every failure is a reason, so explicit reuse
 * can refuse with the full list and auto can fall back to a checkpoint.
 * @param {any} tower
 * @param {{ mission: any, target: any, priorAttempt: any, recordedTip: string | null, exec: any }} input
 */
export async function evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec }) {
  /** @type {string[]} */
  const reasons = []
  const worktree = mission?.worktree ?? null
  let headTip = null
  if (!worktree || typeof worktree !== 'object') {
    reasons.push('mission records no worktree')
  } else {
    if (typeof worktree.path !== 'string' || worktree.path.length === 0) reasons.push('recorded worktree has no path')
    if (typeof worktree.branch !== 'string' || worktree.branch.length === 0) reasons.push('recorded worktree has no branch')
    if (target.branch !== worktree.branch) {
      reasons.push(`roster row branch ${String(target.branch ?? '(none)')} does not match recorded mission branch ${String(worktree.branch ?? '(none)')}`)
    }
    if (typeof target.cwd !== 'string' || target.cwd.length === 0) {
      reasons.push('roster row records no checkout path')
    } else if (typeof worktree.path === 'string' && worktree.path.length > 0) {
      try {
        const canonical = tower.deps?.ownership?.canonicalPath
        if (typeof canonical !== 'function') {
          reasons.push('canonical path resolver is unavailable')
        } else {
          const [targetReal, missionReal] = await Promise.all([canonical(target.cwd), canonical(worktree.path)])
          if (!samePath(targetReal, missionReal)) reasons.push(`roster checkout ${target.cwd} does not resolve to the recorded worktree ${worktree.path}`)
        }
      } catch (error) {
        reasons.push(`recorded checkout path cannot be canonicalized: ${String(error?.message ?? error).slice(0, 200)}`)
      }
    }
    const expectedParent = exec?.agent?.id === undefined ? '' : String(exec.agent.id)
    if (typeof target.parentSessionId !== 'string' || target.parentSessionId !== expectedParent) {
      reasons.push('recorded parent session does not match the live tower session')
    }
    // Ownership proves: canonical existing directory, not symlink/junction, same
    // realpath, top-level, attached recorded branch (not detached), same git commonDir, registered worktree.
    try {
      await tower.assertWorktree(worktree)
    } catch (error) {
      reasons.push(String(error?.message ?? error).slice(0, 400))
    }
    if (typeof worktree.path === 'string' && worktree.path.length > 0) {
      try {
        const raw = await tower.tryGit(worktree.path, ['rev-parse', 'HEAD'])
        const trimmed = typeof raw === 'string' ? raw.trim() : ''
        if (isFullSha(trimmed)) headTip = trimmed
        else reasons.push(`worktree HEAD is not a readable full commit${trimmed ? ` (${trimmed.slice(0, 40)})` : ''}`)
      } catch (error) {
        reasons.push(`worktree HEAD could not be read: ${String(error?.message ?? error).slice(0, 200)}`)
      }
    }
  }
  if (typeof recordedTip !== 'string' || !isFullSha(recordedTip)) {
    reasons.push('prior attempt records no start/checkpoint tip')
  } else {
    let recordedExists = false
    try {
      recordedExists = (await tower.tryGit(tower.root, ['cat-file', '-e', `${recordedTip}^{commit}`])) !== null
    } catch {
      recordedExists = false
    }
    if (!recordedExists) {
      reasons.push(`recorded attempt tip ${recordedTip} is not a retrievable commit`)
    } else if (headTip !== null && typeof worktree?.path === 'string') {
      try {
        const ancestor = (await tower.isAncestor(worktree.path, recordedTip, headTip)) === true
        if (!ancestor) reasons.push(`HEAD ${headTip.slice(0, 12)} does not descend from recorded attempt tip ${recordedTip.slice(0, 12)}`)
      } catch (error) {
        reasons.push(`HEAD ancestry could not be verified: ${String(error?.message ?? error).slice(0, 200)}`)
      }
    }
  }
  return { valid: reasons.length === 0, reasons, worktree, headTip }
}

/** @param {any} tower @param {string} from @param {string} to */
export async function readDiffStat(tower, from, to) {
  if (!isFullSha(from) || !isFullSha(to) || from === to) return ''
  try {
    const stat = await tower.tryGit(tower.root, ['diff', '--stat', '--no-color', from, to])
    return typeof stat === 'string' ? stat.trim().slice(0, RESUME_DIFF_STAT_MAX_CHARS + 200) : ''
  } catch {
    return ''
  }
}

/** @param {any} tower @param {string} cwd */
export async function readDirtyCount(tower, cwd) {
  try {
    const raw = await tower.tryGit(cwd, ['status', '--porcelain'])
    if (typeof raw !== 'string') return null
    return raw.split('\n').filter((line) => line.length > 0).length
  } catch {
    return null
  }
}

/**
 * Resolve the next free roster name for a recreated worker: an explicit name must
 * be free, otherwise `<target>-2`, `<target>-3`, … (the reused row keeps its name).
 * @param {{ target: string, requested: string | undefined, roster: any[] }} input
 */
export function resolveRecreatedName({ target, requested, roster }) {
  if (typeof requested === 'string' && requested.trim().length > 0) {
    const name = requested.trim()
    if (roster.some((entry) => entry.name === name)) {
      throw contextRefusal(`roster name already used: ${name}; choose a different name for the recreated worker`, {
        code: 'invalid-argument',
        reason: 'roster-name-taken',
        resumable: true,
        remedy: 'omit name to let Tower pick the next free <target>-N, or pass an unused name; no worker was started',
        details: { name },
      })
    }
    return name
  }
  let suffix = 2
  while (roster.some((entry) => entry.name === `${target}-${suffix}`)) suffix += 1
  return `${target}-${suffix}`
}

/**
 * Create the recreated worker's own new branch and worktree at `baseTip`, never
 * touching the old checkout or any existing branch/path. Returns a fresh
 * MissionWorktree record.
 * @param {any} tower
 * @param {{ mission: any, baseTip: string, args: any }} input
 */
export async function createRecreatedWorktree(tower, { mission, baseTip, args }) {
  const root = resolveCheckoutRoot(tower, args ?? {})
  const canonicalBranch = worktreeBranch(mission)
  const store = tower.deps.store
  let chosen = null
  for (let n = 2; n <= 64; n += 1) {
    const branch = `${canonicalBranch}-r${n}`
    const wtPath = worktreePath(root, `${mission.id}-r${n}`)
    const exists = await store.exists(wtPath)
    const branchExists = (await tower.tryGit(tower.root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])) !== null
    if (!exists && !branchExists) {
      chosen = { branch, wtPath }
      break
    }
  }
  if (!chosen) {
    throw new TowerToolError('invalid-transition', `could not allocate a fresh branch/worktree for mission ${mission.id}: candidates r2..r64 are all occupied`, {
      nextAction: 'remove stale rN branches/worktrees of this mission or pass worktreeRoot; no worker was started',
      details: { reason: 'recreate-worktree-exhausted', missionId: mission.id },
    })
  }
  await store.ensureDir(root)
  return store.withGitLock(tower.paths, async () => {
    if (await store.exists(chosen.wtPath)) {
      throw new TowerToolError('invalid-transition', `recreated worktree path was taken concurrently: ${chosen.wtPath}; retry`, {
        details: { reason: 'recreate-worktree-race', path: chosen.wtPath },
      })
    }
    if ((await tower.tryGit(tower.root, ['show-ref', '--verify', '--quiet', `refs/heads/${chosen.branch}`])) !== null) {
      throw new TowerToolError('invalid-transition', `recreated branch was taken concurrently: ${chosen.branch}; retry`, {
        details: { reason: 'recreate-branch-race', branch: chosen.branch },
      })
    }
    let adding = false
    try {
      adding = true
      await tower.git(tower.root, ['worktree', 'add', '-b', chosen.branch, chosen.wtPath, baseTip])
      await tower.ensureExcluded(chosen.wtPath)
      const createdAt = Date.now()
      const realPath = await tower.deps.ownership.canonicalPath(chosen.wtPath)
      return { path: chosen.wtPath, branch: chosen.branch, baseCommit: baseTip, createdAt, realPath }
    } catch (error) {
      if (adding) {
        await removeUnrecordedWorktree(tower, {
          path: chosen.wtPath,
          branch: chosen.branch,
          baseCommit: baseTip,
        }).catch(() => {})
      }
      throw error
    }
  }, tower.gitMutexOptions({ phase: 'provision' }))
}

/**
 * Remove a recreated checkout this call created when it was never recorded on
 * the mission. If the mission does record this exact checkout, keep it.
 * @param {any} tower
 * @param {{ missionId: string, worktree: any }} input
 */
export async function cleanupUnrecordedRecreated(tower, { missionId, worktree }) {
  try {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    const recorded = mission?.worktree
    if (recorded && recorded.path === worktree.path && recorded.createdAt === worktree.createdAt) return
    // #451 F370-10 R495: an open attempt whose Host activation was requested may
    // already have a child in this unrecorded checkout. It is not safe cleanup.
    const possiblyLive = (state.attempts ?? []).some(
      (attempt) =>
        attempt?.missionId === missionId &&
        attempt.state === 'started' &&
        attempt.activationRequestedAt !== undefined &&
        attempt.activationRequestedAt !== null,
    )
    if (possiblyLive) return
    await tower.deps.store.withGitLock(tower.paths, async () => {
      await removeUnrecordedWorktree(tower, worktree)
    }, tower.gitMutexOptions({ phase: 'provision' }))
  } catch {
    // Best-effort rollback; the original refusal is what the caller needs.
  }
}


/**
 * @param {{ checkpoint: any | null, recordedTip: string | null, skipped: Array<{ id: string, reason: string }> }} selection
 * @param {string | null} recordedTip
 * @param {any} priorAttempt
 */
export function noCheckpointDetail(selection, recordedTip, priorAttempt) {
  if (!priorAttempt) return 'no prior attempt record exists to bound a checkpoint'
  if (!isFullSha(recordedTip)) return 'the prior attempt records no start/checkpoint tip to validate checkpoints against'
  if (!selection.recordedTip) return `recorded attempt tip ${recordedTip} is not a retrievable commit`
  if (!Array.isArray(selection.skipped) || selection.skipped.length === 0) return 'the mission has no recorded checkpoints'
  return selection.skipped.map((entry) => `${entry.id}: ${entry.reason}`).join('; ').slice(0, 600)
}
