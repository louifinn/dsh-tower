// #349: bounded, batched doctor worktree checks and cached git version.
//
// The pre-#349 doctor asked git for `worktree list` once per mission worktree
// through `Tower.assertWorktree`, then spawned `git status --porcelain` for each
// checkout in series. The worktree list is the same read for every mission in
// one doctor call, so it is fetched once and shared; the per-checkout status
// probes remain independent Git reads and are overlapped with a small
// concurrency cap. Every probe receives the doctor budget's abort signal and
// remaining time, and the loop stops before starting more work once the budget
// is spent. Normal inputs produce the exact checks and detail strings as
// before; a degraded result names how many worktrees were not inspected.
import { promisify } from 'node:util'
import { execFile } from '../adapters/vcs-git.js'
import { git } from '../adapters/git.js'
import { fsp } from '../adapters/store-fs.js'
import { isTerminal } from '../domain/shapes/index.js'
import { worktreeLinkIssue, worktreeLinksCheck } from './doctor-links.js'

const execFileAsync = promisify(execFile)
const WORKTREE_STATUS_CONCURRENCY = 6
let cachedGitVersion = null

/** `git --version`, cached after the first successful answer in this process. */
export async function gitVersion(execOptions = {}) {
  if (cachedGitVersion !== null) return cachedGitVersion
  try {
    const { stdout } = await execFileAsync('git', ['--version'], { windowsHide: true, ...execOptions })
    const version = String(stdout).trim()
    if (version.length > 0) cachedGitVersion = version
    return version
  } catch {
    return null
  }
}

/** Test hook: forget the cached git version string. */
export function __testResetDoctorGitVersion() {
  cachedGitVersion = null
}

async function exists(target) {
  try {
    return Boolean(await fsp.stat(target))
  } catch {
    return false
  }
}

/** Terminality without the shape resolver's throw for an unknown kind. */
function isTerminalMission(mission) {
  try {
    return isTerminal(mission.kind, mission.status)
  } catch {
    return true
  }
}

function check(id, status, detail, action) {
  return { id, status, detail, ...(action ? { action } : {}) }
}

function remainingOptions(budget) {
  const remaining = budget.remaining()
  return {
    signal: budget.signal,
    timeoutMs: Math.max(1, Math.min(remaining > 0 ? remaining : 1, 60_000)),
  }
}

/**
 * Inspect every recorded worktree and return the `worktrees` and
 * `worktree-links` checks. Read-only; never throws for one missing worktree.
 * @param {{ tower: any, state: any, liveMissionIds: Set<string>, budget: any }} input
 */
export async function inspectDoctorWorktrees({ tower, state, liveMissionIds, budget }) {
  let missingWorktrees = 0
  let terminalMissingWorktrees = 0
  let dirtyWorktrees = 0
  let removedWorktrees = 0
  let awaitingTeardown = 0
  const linkIssues = []
  const missions = (state.missions ?? []).filter((mission) => mission.worktree)
  let inspected = 0
  let truncated = false
  // One worktree registry read for the whole doctor call. A failure here is
  // not fatal: each assertWorktree below keeps its own error path.
  let registeredWorktrees = null
  if (missions.length > 0 && !budget.expired) {
    try {
      const listed = await tower.deps?.vcs?.listWorktrees?.(tower.root, remainingOptions(budget))
      if (Array.isArray(listed)) registeredWorktrees = listed
    } catch {
      if (budget.expired) {
        truncated = true
        budget.skip('worktrees')
      }
    }
  }
  const pending = [...missions]
  const runOne = async (mission) => {
    if (budget.expired) return { __budget: true }
    if (mission.worktreeRemovedAt) {
      removedWorktrees += 1
      inspected += 1
      return null
    }
    // #F61: a terminal mission whose checkout is already gone is teardown's job,
    // not a repository fault; a non-terminal mission still fails.
    if (!(await exists(mission.worktree.path)) && isTerminalMission(mission)) {
      terminalMissingWorktrees += 1
      inspected += 1
      return null
    }
    if (budget.expired) return { __budget: true }
    try {
      const options = { ...remainingOptions(budget), registeredWorktrees }
      await tower.assertWorktree(mission.worktree, options)
      // Dirtiness and "waiting for teardown" are independent signals: a dirty
      // terminal checkout is still a finished mission whose disk usage the
      // operator should reclaim, so it is counted in both places. #349: use
      // the VCS port's cached status probe when the adapter provides it.
      const probe = remainingOptions(budget)
      const vcs = tower.deps?.vcs
      if (vcs && typeof vcs.worktreeChanges === 'function') {
        const changes = await vcs.worktreeChanges(mission.worktree.path, probe)
        if (Array.isArray(changes) && changes.length > 0) dirtyWorktrees += 1
      } else if ((await git(mission.worktree.path, ['status', '--porcelain'], probe)).trim()) {
        dirtyWorktrees += 1
      }
      if (isTerminalMission(mission) && !liveMissionIds.has(mission.id)) awaitingTeardown += 1
      const linkIssue = await worktreeLinkIssue(mission.id, mission.worktree, tower.deps?.ownership?.canonicalPath)
      if (linkIssue) linkIssues.push(linkIssue)
      inspected += 1
      return null
    } catch {
      if (budget.expired) return { __budget: true }
      missingWorktrees += 1
      inspected += 1
      return null
    }
  }
  // Bounded pool: at most WORKTREE_STATUS_CONCURRENCY probes in flight.
  let next = 0
  const workers = Array.from({ length: Math.min(WORKTREE_STATUS_CONCURRENCY, pending.length) }, async () => {
    while (next < pending.length) {
      if (budget.expired) return { __budget: true }
      const mission = pending[next]
      next += 1
      const outcome = await runOne(mission)
      if (outcome?.__budget) return outcome
    }
    return null
  })
  const outcomes = await Promise.all(workers)
  if (outcomes.some((entry) => entry?.__budget)) truncated = true
  if (truncated || budget.expired) {
    budget.skip('worktrees')
    // Rework F293-2: the link audit runs inside the per-worktree inspection
    // loop, so an expired budget leaves it partial or not run at all. Name
    // that explicitly; the links row must never report a clean pass.
    budget.skip('worktree-links')
  }
  const removedNote = removedWorktrees > 0 ? ` (${removedWorktrees} removed by teardown)` : ''
  const terminalSummary = `${terminalMissingWorktrees} terminal mission worktree(s) are no longer on disk; in tower_script, run tower.repo.teardown({}) to repair the stale registration and record the removal`
  const awaitingSummary = `${awaitingTeardown} terminal mission worktree(s) awaiting teardown; in tower_script, run tower.repo.teardown({ dryRun: true }) to preview, then tower.repo.teardown({}) to remove them`
  const problems = [
    missingWorktrees > 0 ? `${missingWorktrees} mission worktree(s) are missing or invalid` : null,
    terminalMissingWorktrees > 0 ? terminalSummary : null,
    awaitingTeardown > 0 ? awaitingSummary : null,
    dirtyWorktrees > 0 ? `${dirtyWorktrees} worktree(s) have uncommitted changes` : null,
  ].filter((entry) => entry !== null)
  const problem = problems.length > 0 ? problems.join('; ') : null
  const action = missingWorktrees > 0 ? 'inspect the mission status, restore the worktree/branch, then re-run the environment health check' : terminalMissingWorktrees > 0 ? 'run tower.repo.teardown({}) inside tower_script; a terminal mission whose checkout is already gone is repaired by recording the removal, and nothing is lost' : awaitingTeardown > 0 ? 'in tower_script, run tower.repo.teardown({ dryRun: true }) to preview the worktree teardown for the finished mission, then tower.repo.teardown({}) to remove the finished checkout; nothing is removed automatically' : undefined
  const worktreesCheck = truncated
    ? check(
        'worktrees',
        'warn',
        `doctor budget exhausted after inspecting ${inspected} of ${missions.length} recorded worktree(s); the counts are partial${problem ? `: ${problem}` : ''}${removedNote}`,
        'retry the health check when the repository is quieter; this partial worktree inspection is not a clean pass',
      )
    : check('worktrees', missingWorktrees > 0 ? 'fail' : problem ? 'warn' : 'pass', `${problem ?? 'all registered worktrees are valid'}${removedNote}`, action)
  // Rework F293-2: only a completed audit may use the clean/pass renderer.
  // When the budget expired during worktree inspection the link audit did not
  // complete (or never started), so emit an explicit warn partial/not-checked
  // row that reports any issues already found among the checked checkouts.
  const linkBudgetExhausted = truncated || budget.expired
  const linkRemaining = Math.max(0, missions.length - inspected)
  const linkScope = `doctor budget expired after checking ${inspected} of ${missions.length} recorded worktree(s)${linkRemaining > 0 ? `; ${linkRemaining} worktree(s) were not link-checked` : ''}`
  const linksCheck = linkBudgetExhausted
    ? check(
        'worktree-links',
        'warn',
        linkIssues.length > 0
          ? `worktree link audit partial (not checked completely): ${linkScope}; ${linkIssues.length} link issue(s) found among the checked checkouts`
          : `worktree link audit not checked completely: ${linkScope}; the link audit is partial and not a clean pass`,
        'retry the health check when the repository is quieter; this partial link audit is not a clean pass',
      )
    : worktreeLinksCheck(linkIssues)
  return {
    checks: [worktreesCheck, linksCheck],
    truncated,
    inspected,
    total: missions.length,
  }
}
