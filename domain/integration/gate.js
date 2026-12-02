// Pure preflight/gate blocker computation from state snapshots plus the Git
// facts the app already read (tips, changed files, checkout branch). The app
// performs every read and owns the result assembly.
// @ts-check
import { scopeFenceBlocker } from '../scope.js'
import { shapeFor } from '../shapes/index.js'

/** @typedef {import('../../types/index.js').Blocker} Blocker */
/** @typedef {import('../../types/index.js').Mission} Mission */
/** @typedef {import('../../types/index.js').TowerState} TowerState */

/**
 * @param {string} missionId
 * @returns {object}
 */
export function missingMissionGateResult(missionId) {
  return {
    ok: false,
    blockers: [{ code: 'mission-missing', detail: `unknown mission "${missionId}"` }],
    missionId,
    branchTip: null,
    baseTip: null,
    changedFiles: [],
    review: null,
  }
}

/**
 * @param {{ missionId: string, startedAt?: number }} mergeIntent
 * @returns {Blocker}
 */
export function mergeIntentPendingBlocker(mergeIntent) {
  return {
    code: 'merge-intent-pending',
    detail: `a merge intent for ${mergeIntent.missionId} was recorded at ${new Date(Number(mergeIntent.startedAt) || 0).toISOString()}; run tower_merge to reconcile it`,
  }
}

/**
 * @param {string} missionId
 * @returns {Blocker}
 */
export function noWorktreeBlocker(missionId) {
  return { code: 'branch-missing', detail: `mission ${missionId} has no worktree or branch` }
}

/**
 * The next call for a branch the base already contains (#291). The merge
 * blocker and the already-merged rebase note both end on this clause, so the
 * two tools cannot send a caller in different directions.
 */
export const LANDED_MERGE_NEXT_CALL = 'call tower_merge to record the landed merge'

/**
 * @param {object} input
 * @param {string} input.branch
 * @param {string} input.base
 * @param {string} input.baseTip
 * @param {boolean} [input.landed] the base already contains the branch (#291)
 * @returns {Blocker & { details?: { landed: true } }}
 */
export function staleBaseBlocker({ branch, base, baseTip, landed = false }) {
  if (landed === true) {
    // A rebase cannot help: the tip is already in the base, and tower_rebase
    // answers `alreadyMerged` and sends the caller back here. Only the record
    // channel closes the mission.
    return {
      code: 'stale-base',
      detail:
        `${branch} is already contained in base "${base}" ${baseTip.slice(0, 12)}; the merge is unrecorded — ` +
        `${LANDED_MERGE_NEXT_CALL}: tower_merge({ missionId, record: { reason, commits } })`,
      details: { landed: true },
    }
  }
  return {
    code: 'stale-base',
    detail: `${branch} does not contain base "${base}" tip ${baseTip.slice(0, 12)}; run tower_rebase first`,
  }
}

/**
 * The merge gate's scope fence. The shape (via `reach`) owns the permission
 * question; this enforcer only supplies the changed files and the checkout's
 * comparison mode.
 * @param {object} input
 * @param {Mission} input.mission
 * @param {string[]} input.changedFiles
 * @param {boolean} [input.caseInsensitive] the checkout's detected comparison mode
 * @returns {Blocker | null}
 */
export function outOfScopeBlocker({ mission, changedFiles, caseInsensitive = false }) {
  return scopeFenceBlocker({
    mission,
    reach: shapeFor(mission.kind).reach,
    changedFiles,
    caseInsensitive,
  })
}

/**
 * @param {string[]} changedFiles
 * @param {string[]} dirty
 * @returns {string[]}
 */
export function overwrittenPaths(changedFiles, dirty) {
  return changedFiles.filter((file) => dirty.includes(file))
}

/**
 * @param {string[]} wouldOverwrite
 * @returns {Blocker | null}
 */
export function baseDirtyBlocker(wouldOverwrite) {
  return wouldOverwrite.length > 0
    ? {
        code: 'base-dirty',
        detail: `main checkout has uncommitted changes this merge would overwrite: ${wouldOverwrite.slice(0, 8).join(', ')}`,
      }
    : null
}

/**
 * Whether a dependency already satisfies the gate. Each shape owns the answer:
 * a build dependency must be merged (or abandoned), a survey dependency is
 * terminal-success at `completed` (it has no branch to merge). Archived entries
 * carry `kind` for the same decision.
 * @param {{ kind?: string, status?: string } | null | undefined} dep
 * @returns {boolean}
 */
export function dependencySatisfied(dep) {
  if (!dep || typeof dep.status !== 'string') return false
  return shapeFor(dep.kind).dependencySatisfied(/** @type {any} */ (dep))
}

/**
 * @param {object} input
 * @param {string[]} input.deps
 * @param {TowerState} input.state
 * @param {Map<string, { status: string, kind?: string }>} [input.archived] compact archived missions (#73)
 * @returns {Blocker[]}
 */
export function dependencyBlockers({ deps = [], state, archived = new Map() }) {
  /** @type {Blocker[]} */
  const blockers = []
  for (const depId of deps) {
    const dep = state.missions.find((entry) => entry.id === depId) ?? archived.get(depId)
    if (!dependencySatisfied(dep)) {
      blockers.push({ code: 'deps-unmerged', detail: `${depId} is ${dep ? dep.status : 'missing'}` })
    }
  }
  return blockers
}

/**
 * @param {object} input
 * @param {string | null} input.checkoutBranch
 * @param {string} input.base
 * @returns {Blocker | null}
 */
export function baseWrongBranchBlocker({ checkoutBranch, base }) {
  return checkoutBranch !== base
    ? { code: 'base-wrong-branch', detail: `main checkout is on ${checkoutBranch ?? 'detached HEAD'}, expected "${base}"` }
    : null
}

/**
 * Append every blocker produced by a decision helper.
 * @param {Blocker[]} blockers
 * @param {Blocker | null} blocker
 * @returns {Blocker[]}
 */
export function pushBlocker(blockers, blocker) {
  if (blocker) blockers.push(blocker)
  return blockers
}

/**
 * @param {object} input
 * @param {object} input.mission full mission projection
 * @param {object | null} input.worktree
 * @param {string | null} input.branchTip
 * @param {string | null} input.baseTip
 * @param {string[]} input.changedFiles
 * @param {object | null} input.review
 * @param {Blocker[]} input.blockers
 * @returns {object}
 */
export function gateResult({ mission, worktree, branchTip, baseTip, changedFiles, review, blockers }) {
  return {
    ok: blockers.length === 0,
    blockers,
    mission,
    worktree,
    branchTip,
    baseTip,
    changedFiles,
    review,
  }
}
