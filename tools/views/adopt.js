// tower_init view: adopt — reconcile the roster with the subagent catalog.
import path from 'node:path'
import { TowerToolError } from '../../domain/errors.js'
import { reapStalledReservations } from '../../app/roster.js'
import { PARENT_STATUS_OK, ROSTER_STATE } from '../../domain/vocabulary.js'
import { clearStale, setRosterState } from '../../domain/collab/roster.js'
import { validateState } from '../../domain/state.js'
import { observationSummary, observeActivity } from '../../host/tool-observers.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'

/**
 * #286: the explicit operator confirmation the unreadable-catalog retirement
 * requires. The action deletes a row the catalog could not judge, so it must be
 * typed out, recorded on the row and in the activity log, and refused on a row
 * the catalog did prove (alive or absent).
 */
export const RETIRE_UNREADABLE_CONFIRM = 'RETIRE_UNREADABLE_CATALOG'

/** Parent-catalog status for a row whose parent reads were cancelled; never retirable evidence. */
const PARENT_STATUS_CANCELLED = 'unavailable: observation cancelled'

/**
 * Parent-catalog status for a non-empty answer: only then may an absent roster
 * row be counted as an absence. An empty answer is absence of evidence, not
 * evidence of absence (#F83): the same rule the watchdog applies to its
 * `parentAuthoritative` bit (#F73), because a just-spawned child or a catalog
 * race legitimately yields `[]`.
 */
const PARENT_STATUS_EMPTY = 'empty: the catalog returned no descendants'

/** Why a row without a parent session was left unjudged: nothing was probed. */
const PARENT_STATUS_NO_PARENT = 'no-parent: the row names no parent session'

/**
 * Parse `git status --porcelain` into destination paths, the fallback when the
 * vcs port has no structured change reader.
 * @param {string} raw
 * @returns {string[]}
 */
function parsePorcelainPaths(raw) {
  /** @type {string[]} */
  const paths = []
  for (const line of String(raw).split('\n')) {
    if (line.length < 4) continue
    let value = line.slice(3).trim()
    if (value.includes(' -> ')) value = value.slice(value.lastIndexOf(' -> ') + 4)
    if (value) paths.push(value.replace(/^"(.*)"$/, '$1'))
  }
  return paths
}

/**
 * Read-only residue report for one recorded mission worktree (#204). Adopt
 * never repairs anything: it classifies what is left behind and suggests the
 * next action. `countCommits` is the authoritative probe for unmerged work, so
 * a failing vcs degrades the whole entry to `unknown` instead of claiming the
 * checkout is clean.
 * @param {any} tower
 * @param {any} mission
 * @returns {Promise<any>}
 */
async function missionResidue(tower, mission) {
  const worktree = mission.worktree
  const worktreePath = worktree.path
  const lastActivityAt = Number(mission.updatedAt ?? mission.startedAt ?? Date.now())
  const branch = worktree.branch ?? null
  const dirty = { files: 0, paths: [], sample: [] }
  try {
    const entries = await tower.deps.vcs.listWorktrees(tower.root)
    const resolved = path.resolve(worktreePath)
    const registered = entries.some((entry) => typeof entry?.path === 'string' && path.resolve(entry.path) === resolved)
    const exists = await tower.deps.store.exists(worktreePath)
    if (!exists) {
      return {
        id: mission.id,
        status: mission.status,
        branch,
        tip: null,
        lastCommit: null,
        worktreePath,
        dirty,
        lastActivityAt,
        class: 'missing',
        suggestedAction: 're-provision the mission worktree, or abandon the mission if its work is gone',
      }
    }
    if (!registered) {
      return {
        id: mission.id,
        status: mission.status,
        branch,
        tip: null,
        lastCommit: null,
        worktreePath,
        dirty,
        lastActivityAt,
        class: 'external',
        suggestedAction: 'a directory exists at the recorded worktree path but is not registered with git; remove it or re-provision the mission',
      }
    }
    // `worktreeChanges` is an optional VcsPort capability: read it through a
    // fully optional chain, then fall back to the porcelain parser when the
    // adapter does not provide it.
    const readChanges = tower.deps?.vcs?.worktreeChanges
    const changes = typeof readChanges === 'function'
      ? await readChanges(worktreePath)
      : parsePorcelainPaths(await tower.git(worktreePath, ['status', '--porcelain']))
    /** @type {string[]} */
    const paths = []
    for (const change of Array.isArray(changes) ? changes : []) {
      const value = typeof change?.path === 'string' ? change.path : ''
      if (value && !paths.includes(value)) paths.push(value)
    }
    const tip = await tower.revParse(worktreePath, 'HEAD')
    const base = worktree.baseCommit ?? mission.baseCommit ?? null
    const commits = base ? await tower.deps.vcs.countCommits(worktreePath, base) : 0
    const residue = { files: paths.length, paths: paths.slice(0, 20), sample: paths.slice(0, 5) }
    if (paths.length > 0) {
      return {
        id: mission.id,
        status: mission.status,
        branch,
        tip,
        lastCommit: { sha: tip, at: lastActivityAt },
        worktreePath,
        dirty: residue,
        lastActivityAt,
        class: 'dirty',
        suggestedAction: 'commit or discard the uncommitted changes in the mission worktree, then re-run adopt',
      }
    }
    if (commits > 0) {
      return {
        id: mission.id,
        status: mission.status,
        branch,
        tip,
        lastCommit: { sha: tip, at: lastActivityAt },
        worktreePath,
        dirty: residue,
        lastActivityAt,
        class: 'unmerged',
        suggestedAction: 'review the branch and run tower_merge for this mission',
      }
    }
    return {
      id: mission.id,
      status: mission.status,
      branch,
      tip,
      lastCommit: { sha: tip, at: lastActivityAt },
      worktreePath,
      dirty: residue,
      lastActivityAt,
      class: 'clean',
      suggestedAction: 'none',
    }
  } catch (error) {
    return {
      id: mission.id,
      status: mission.status,
      branch,
      tip: null,
      lastCommit: null,
      worktreePath,
      dirty,
      lastActivityAt,
      class: 'unknown',
      suggestedAction: `worktree probe failed: ${String(error?.message ?? error)}; inspect the checkout manually`,
    }
  }
}

/**
 * Every non-terminal mission with a recorded worktree, classified by the
 * residue it left behind. Missing/external entries are reported without a
 * probe; the rest are inspected once, in state order.
 * @param {any} tower
 * @returns {Promise<any[]>}
 */
async function missionResidues(tower) {
  const state = await tower.load()
  const pending = (Array.isArray(state.missions) ? state.missions : [])
    .filter((mission) => mission?.worktree?.path && mission.status !== 'merged' && mission.status !== 'abandoned')
  /** @type {any[]} */
  const missions = []
  for (const mission of pending) missions.push(await missionResidue(tower, mission))
  return missions
}

/**
 * Post-authorization body of `tower_init({ op: 'adopt' })`.
 *
 * Adopt reaps stalled reservations first (#F57): a row that never received an
 * agent id has nothing the catalog could observe, and the catalog is keyed by
 * child id, so it cannot be reconciled like a started worker. The body then
 * reports, instead of throwing, any remaining row that has no agent id: the
 * observation counters are keyed by agent id, so a shared `null` key would retire
 * rows the catalog never saw, and the retirement write used to fail validation
 * and abort the whole adopt. `reaped` names the discarded reservations and
 * `unresolvable` names the id-less rows left for a manual fix. A stalled
 * reservation whose disposable review checkout could not be removed is kept and
 * reported in `unreaped` with the checkout path, so the leak is actionable
 * instead of silent.
 *
 * Only a parent catalog that answered with at least one descendant is
 * authoritative (#F83). An empty answer or a thrown error cannot prove a row is
 * gone, so those rows are neither present nor absent: they are reported in
 * `unjudged` with the reason, and `retire_missing` never sees them. Without that
 * rule two consecutive adopts against a momentarily empty catalog would retire a
 * live worker, whose later `tower_complete` would then be refused as retired.
 *
 * #286: the catalog read is the shared `observeActivity` reader (every parent
 * bounded by a deadline, at most four reads at once) instead of a private
 * unbounded loop. The reader is not restricted to live rows: adopt reads the
 * parent of every roster row (retired rows included), so the counted 64-parent allowance is
 * a ceiling only when the roster itself stays within `spawn.maxLiveWorkers`;
 * each parent read is still bounded by the 20000 ms deadline. A timed-out parent
 * is reported as `unavailable: observe-timeout`; it is never rewritten to the
 * empty status, so an unreadable catalog cannot look like an empty one. The
 * returned `counters` keep those categories visible, and the two phase lines
 * (`adopt: catalog`, `adopt: worktrees`) put the read's facts in the activity
 * log before the slow worktree probes begin.
 *
 * The bounded reader created one release gap: a dead row can now leave the gate
 * with `worker-status-unknown` and the old escape was hand-editing state.json.
 * `retireUnreadable` is the explicit operator action that closes it: it retires
 * only rows whose parent catalog could not be read *in this call*, requires the
 * `RETIRE_UNREADABLE_CONFIRM` string, refuses a row the catalog answered for,
 * and records `outcome`/`outcomeAt`/`retiredBy: 'tower'` plus one activity line
 * naming the parent and the failure. The action is declared in the Host input
 * schema (`InitInput`) and `tools/init.js` forwards it; the body accepts both
 * the camelCase and snake_case spellings.
 *
 * @param {any} ctx
 * @param {any} args
 * @param {any} exec
 * @param {{ openTower: any, actorFor: any, requireTowerActor: any, observeDeadlineMs?: number }} deps
 */
export async function runAdoptView(ctx, args, exec, deps) {
  const tower = await deps.openTower(resolvedRepoRoot(args))
  const actor = await deps.actorFor(tower, exec)
  deps.requireTowerActor(actor, 'adopt the roster')
  const subagents = ctx.get('subagents')
  if (!subagents) throw new TowerToolError('spawn-unavailable', 'subagents service is unavailable; cannot adopt')

  const { reaped, unreaped, preservedCheckouts = [] } = await reapStalledReservations(tower)
  const view = await tower.rosterView()

  // #286: one bounded read for every row the judge loop below considers. The
  // reader owns the concurrency cap and the per-parent deadline; adopt only
  // turns the facts into verdicts.
  const observed = await observeActivity(ctx, tower, {
    signal: exec?.signal,
    deadlineMs: deps.observeDeadlineMs,
  })
  /** @type {Record<string, string>} */
  const parentStatus = {}
  for (const [parent, status] of Object.entries(observed.parentStatus)) {
    // An answered parent with no descendants keeps the #F83 "empty" status, so
    // a reader can still tell it apart from a thrown or timed-out read.
    parentStatus[parent] =
      status === PARENT_STATUS_OK && !observed.parentAuthoritative[parent] ? PARENT_STATUS_EMPTY : status
  }
  const statuses = Object.values(parentStatus)
  const counters = {
    parents: observed.parents,
    deadlineMs: observed.deadlineMs,
    timedOut: observed.timedOut,
    unfinished: Array.isArray(observed.unfinished) ? observed.unfinished.length : 0,
    unreadable: statuses.filter((status) => status.startsWith('unavailable:') && status !== PARENT_STATUS_CANCELLED).length,
    cancelled: statuses.filter((status) => status === PARENT_STATUS_CANCELLED).length,
    empty: statuses.filter((status) => status === PARENT_STATUS_EMPTY).length,
    authoritative: statuses.filter((status) => status === PARENT_STATUS_OK).length,
  }
  await tower.appendActivity({
    at: Date.now(),
    type: 'adopt',
    text: `adopt: catalog: ${counters.parents} parent(s) read with a ${counters.deadlineMs}ms deadline each; ${counters.timedOut} timed out, ${counters.unreadable} unavailable, ${counters.cancelled} cancelled, ${counters.empty} empty, ${counters.authoritative} authoritative`,
  })

  const retiredCandidates = []
  const presentIds = []
  const absentIds = []
  const unresolvable = []
  const unjudged = []
  for (const entry of view.roster) {
    if (entry.state === ROSTER_STATE.retired) continue
    if (typeof entry.agentId !== 'string') {
      unresolvable.push({ name: entry.name, missionId: entry.missionId ?? null, state: entry.state ?? null })
      continue
    }
    const parent = entry.parentSessionId
    const status = parent ? parentStatus[parent] : undefined
    if (status !== PARENT_STATUS_OK) {
      // A non-authoritative catalog must not turn "I could not look" into
      // "it is gone": leave the row's observation counters untouched.
      unjudged.push({
        name: entry.name,
        missionId: entry.missionId ?? null,
        agentId: entry.agentId,
        reason: status ?? PARENT_STATUS_NO_PARENT,
      })
      continue
    }
    if (observed.activity[entry.agentId] !== undefined) {
      presentIds.push(entry.agentId)
    } else {
      absentIds.push(entry.agentId)
    }
  }

  // #286: the explicit, confirmed retirement of rows the catalog could not
  // judge in this call. It never runs implicitly and never takes a live row.
  const requested = args.retireUnreadable ?? args.retire_unreadable
  /** @type {{ requested: any, confirm: any, retired: any[] }} */
  const retireUnreadable = {
    requested: requested === undefined || requested === false ? null : requested,
    confirm: args.confirm ?? null,
    retired: [],
  }
  if (retireUnreadable.requested !== null) {
    if (requested !== true && typeof requested !== 'string') {
      throw new TowerToolError(
        'invalid-argument',
        'retireUnreadable must be true (every row whose parent catalog could not be read) or one roster name',
        { nextAction: 'pass retireUnreadable:true, or the name of one roster row whose parent catalog could not be read' },
      )
    }
    if (args.confirm !== RETIRE_UNREADABLE_CONFIRM) {
      throw new TowerToolError(
        'invalid-argument',
        `retireUnreadable requires confirm:"${RETIRE_UNREADABLE_CONFIRM}"; it retires a row the catalog could not judge, so it cannot run by accident`,
        {
          nextAction: `once the operator has read the per-parent failure in this result, resend the call with confirm:"${RETIRE_UNREADABLE_CONFIRM}"`,
        },
      )
    }
    /** @type {{ row: any, parent: string, reason: string }[]} */
    const targets = []
    if (typeof requested === 'string') {
      const named = view.roster.find((entry) => entry.name === requested)
      if (!named) throw new TowerToolError('invalid-argument', `unknown roster agent "${requested}"`)
      if (named.state === ROSTER_STATE.retired) {
        throw new TowerToolError('invalid-transition', `roster agent "${requested}" is already retired; nothing to retire`)
      }
      if (typeof named.agentId !== 'string') {
        throw new TowerToolError(
          'invalid-transition',
          `roster agent "${requested}" has no agent id, so no catalog read exists to retire it from; the adopt result lists it in unresolvable`,
        )
      }
      if (!named.parentSessionId) {
        throw new TowerToolError('invalid-transition', `roster agent "${requested}" has no parent session, so no catalog read was attempted for it`)
      }
      const status = parentStatus[named.parentSessionId]
      if (typeof status !== 'string' || !status.startsWith('unavailable:') || status === PARENT_STATUS_CANCELLED) {
        // The catalog answered (present or absent) or the read was cancelled:
        // this row is judgeable evidence, so the operator escape must not touch it.
        throw new TowerToolError(
          'invalid-transition',
          `refusing to retire "${requested}": the catalog answered for parent ${named.parentSessionId} with "${status ?? PARENT_STATUS_NO_PARENT}", so the row is observable and retire_missing or a live reproduction decides it, not the unreadable-catalog escape`,
          { nextAction: 're-run adopt without retireUnreadable; the row is judged by the answered catalog (or waits for the next authoritative read)' },
        )
      }
      targets.push({ row: named, parent: named.parentSessionId, reason: status })
    } else {
      for (const entry of view.roster) {
        if (entry.state === ROSTER_STATE.retired) continue
        if (typeof entry.agentId !== 'string') continue
        const parent = entry.parentSessionId
        if (!parent) continue
        const status = parentStatus[parent]
        if (typeof status !== 'string' || !status.startsWith('unavailable:') || status === PARENT_STATUS_CANCELLED) continue
        targets.push({ row: entry, parent, reason: status })
      }
    }
    if (targets.length > 0) {
      const now = Date.now()
      retireUnreadable.retired = await tower.withStateLock(async (_paths, held) => {
        const state = await tower.load()
        const byAgentId = new Map(targets.map((item) => [String(item.row.agentId), item]))
        /** @type {any[]} */
        const written = []
        for (const row of state.roster ?? []) {
          const target = byAgentId.get(String(row.agentId))
          if (!target) continue
          if (row.state === ROSTER_STATE.retired) continue
          setRosterState(row, ROSTER_STATE.retired, 'adopt retireUnreadable')
          clearStale(row)
          row.retiredAt = now
          // The auditable operator trail: who retired it, why, and when.
          row.retiredBy = 'tower'
          row.outcome = `retired by adopt: parent ${target.parent} catalog unreadable (${target.reason})`
          row.outcomeAt = now
          written.push({ name: row.name, agentId: String(row.agentId), parent: target.parent, reason: target.reason })
        }
        if (written.length > 0) {
          state.revision += 1
          for (const row of state.roster ?? []) {
            if (written.some((entry) => entry.agentId === String(row.agentId))) row.revision = state.revision
          }
          state.updatedAt = now
          validateState(state, tower.paths.state)
          await tower.writeState(state, held)
          await tower.appendActivity({
            at: now,
            type: 'adopt',
            text: `retired ${written
              .map((entry) => `${entry.name} (parent ${entry.parent}: ${entry.reason})`)
              .join('; ')} by operator confirmation ${RETIRE_UNREADABLE_CONFIRM}`,
          })
        }
        return written
      })
    }
  }

  const observations = await tower.recordRosterObservations({ present: presentIds, absent: absentIds, confirmations: 2 })
  retiredCandidates.push(...observations.candidates)
  const partial = observationSummary(observed)
  const retireMissing = args.retire_missing !== false
  const { retired } = retireMissing ? await tower.markRetired(retiredCandidates) : { retired: [] }
  const { missing } = retireMissing ? { missing: [] } : await tower.markMissing(retiredCandidates)
  await tower.appendActivity({
    at: Date.now(),
    type: 'adopt',
    text: 'adopt: worktrees: classifying the residue of non-terminal missions with a recorded worktree',
  })
  const missions = await missionResidues(tower)
  const after = await tower.rosterView()
  return {
    retired,
    missing,
    retireUnreadable,
    counters,
    missions,
    reaped: reaped.map((entry) => entry.name),
    preservedCheckouts,
    unreaped: unreaped.map((entry) => ({
      name: entry.name,
      missionId: entry.missionId,
      checkout: entry.checkout,
      error: entry.error,
      attempts: entry.attempts,
    })),
    unresolvable,
    unjudged,
    unconfirmed: absentIds.filter((agentId) => !retiredCandidates.includes(agentId)),
    skippedUnknownParents: Object.entries(parentStatus)
      .filter(([, status]) => status !== PARENT_STATUS_OK)
      .map(([parent]) => parent),
    roster: after.roster,
    parentStatus,
    ...(partial ? { observation: partial } : {}),
  }
}
