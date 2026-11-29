// Rebase use case.
//
// #51 two-phase: long git work runs outside the state lock.
//   prepare (lock-free reads) -> intent (short state lock) -> act (git lock)
//   -> commit (short state lock with revision revalidation).
// The durable `state.rebaseIntent` lets a crash between act and commit be
// reconciled by the next tower_rebase, and `mission.rebase` keeps the
// reviewed-tip waiver semantics the merge gate depends on.
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import { assertActionSupported } from '../domain/shapes/index.js'
import { markBlocked, resolveBlockers } from '../domain/missions/lifecycle.js'
import { liveAgentFor } from '../domain/integration/liveness.js'
import {
  alreadyMergedRebaseResult,
  alreadyUpToDateResult,
  ambiguousRebaseIntentMessage,
  buildRebaseIntent,
  classifyRebaseIntent,
  clearedRebaseIntentActivityText,
  dirtyWorktreeResult,
  isRebaseConflictBlocker,
  malformedRebaseIntent,
  rebaseActivityText,
  rebaseConflictNote,
  rebaseConflictResult,
  rebaseReconcileActivityText,
  rebaseReconcileNote,
  rebaseSuccessNote,
  rebaseSuccessResult,
  rebaseTipsMoved,
  rebaseTipsMovedDetail,
  STALE_ACT,
  STALE_PREPARE,
  workerBusyResult,
} from '../domain/integration/rebase.js'
import { resolveBaseTip } from './landing.js'

const RECONCILE_ATTEMPTS = 5

function fail(message, code = 'invalid-transition') {
  throw new TowerToolError(code, message)
}

function stale(message) {
  return new TowerToolError('stale-base', message)
}

function findMission(state, missionId) {
  return state.missions.find((entry) => entry.id === missionId)
}

/**
 * Phase 1 (#51): every read needed to decide the rebase — roster liveness,
 * worktree ownership, cleanliness, and both tips — happens without any lock.
 * Returns the snapshot the intent and the commit revalidate against.
 * @returns {Promise<
 *   | { early: object }
 *   | {
 *       stateRevision: number,
 *       missionId: string,
 *       worktree: { path: string, branch: string },
 *       base: string,
 *       baseAnchor: { baseCommit: string | null, baseTag: string | null },
 *       baseSource: { commit: string, source: 'base' | 'baseCommit' | 'baseTag' | 'origin', ref: string, base: string } | null,
 *       oldTip: string,
 *       baseTip: string,
 *       commits: number | null,
 *       early: null,
 *     }
 * >}
 */
async function prepareRebase(tower, input) {
  const state = await tower.load()
  const mission = findMission(state, input.missionId)
  if (!mission) fail(`unknown mission "${input.missionId}"`)
  assertActionSupported(mission, 'rebase')
  if (!mission.worktree) fail(`mission ${mission.id} has no worktree to rebase`)
  const activity = input.activity ?? {}
  const busy = liveAgentFor(state, mission.id, activity)
  if (busy) {
    return { early: workerBusyResult(busy) }
  }
  await tower.assertWorktree(mission.worktree)
  if (!(await tower.isClean(mission.worktree.path))) {
    return { early: dirtyWorktreeResult(mission.worktree.path) }
  }
  const oldTip = await tower.branchTip(mission)
  // #249: the recorded base is a branch name that release cleanup may delete;
  // the resolver falls back to the init anchor and reports which step answered.
  // When refs/heads/<base> exists the answer is identical to the old direct
  // `git rev-parse <base>`, so branch-present behaviour is unchanged.
  const baseResolution = await resolveBaseTip(tower, state)
  const baseTip = baseResolution.commit
  /** @type {{ commit: string, source: 'base' | 'baseCommit' | 'baseTag' | 'origin', ref: string, base: string } | null} */
  const baseSource = baseResolution.source !== 'base' ? baseResolution : null
  if (await tower.isAncestor(tower.root, oldTip, baseTip)) {
    // The branch is already contained in the base (manual merge, crashed
    // merge, earlier fast-forward). Rewriting the branch tip to the base
    // would destroy the reviewed tip and the ability to record the merge.
    return {
      early: {
        ...alreadyMergedRebaseResult({ oldTip, baseTip, base: state.base }),
        ...(baseSource ? { baseSource } : {}),
      },
    }
  }
  if (await tower.isAncestor(tower.root, baseTip, oldTip)) {
    return {
      early: { ...alreadyUpToDateResult({ oldTip, baseTip }), ...(baseSource ? { baseSource } : {}) },
    }
  }
  // Count the commits a successful rebase will replay. The count is recorded
  // with the intent so reconciliation can prove a crashed rebase finished
  // instead of guessing from a moved tip.
  let commits = null
  try {
    const count = Number.parseInt(String(await tower.git(mission.worktree.path, ['rev-list', '--count', `${baseTip}..${oldTip}`])).trim(), 10)
    commits = Number.isInteger(count) ? count : null
  } catch {
    commits = null
  }
  return {
    stateRevision: state.revision,
    missionId: mission.id,
    worktree: { path: mission.worktree.path, branch: mission.worktree.branch },
    base: state.base,
    // The anchor rides with the snapshot so phase 2 re-resolves the same
    // fallback chain without reading state under the git lock.
    baseAnchor: {
      baseCommit: typeof state.baseCommit === 'string' ? state.baseCommit : null,
      baseTag: typeof state.baseTag === 'string' ? state.baseTag : null,
    },
    baseSource,
    oldTip,
    baseTip,
    commits,
    early: null,
  }
}

/** Inspect a durable intent with lock-free git reads. Never mutates. */
async function inspectRebaseIntent(tower, state, intent) {
  const mission = findMission(state, intent.missionId)
  const worktreePath =
    mission && mission.worktree && typeof mission.worktree.path === 'string' ? mission.worktree.path : null
  if (!worktreePath) {
    return classifyRebaseIntent({ intent, mission, tipReadable: false, baseIsAncestor: false })
  }
  let tip
  try {
    tip = await tower.revParse(worktreePath, 'HEAD')
  } catch {
    return classifyRebaseIntent({ intent, mission, tipReadable: false, baseIsAncestor: false })
  }
  if (tip === intent.oldTip) {
    return classifyRebaseIntent({ intent, mission, tip, tipReadable: true, baseIsAncestor: true })
  }
  if (!(await tower.isAncestor(tower.root, intent.baseTip, tip))) {
    return classifyRebaseIntent({ intent, mission, tip, tipReadable: true, baseIsAncestor: false })
  }
  let actualCommits = null
  if (intent.commits !== null && intent.commits !== undefined) {
    try {
      const raw = await tower.git(worktreePath, ['rev-list', '--count', `${intent.baseTip}..${tip}`])
      actualCommits = Number.parseInt(String(raw).trim(), 10)
    } catch {
      actualCommits = null
    }
  }
  return classifyRebaseIntent({ intent, mission, tip, tipReadable: true, baseIsAncestor: true, actualCommits })
}

/**
 * Reconcile a rebase intent left behind by a crash between act and commit.
 * The two unambiguous outcomes (the branch never moved, or the rebase landed
 * with the expected commit count) are committed; anything else keeps the
 * marker and refuses rather than guessing.
 */
async function reconcileRebaseIntent(tower, signal) {
  for (let attempt = 0; attempt < RECONCILE_ATTEMPTS; attempt += 1) {
    const snapshot = await tower.load()
    const intent = snapshot.rebaseIntent
    if (!intent) return
    if (malformedRebaseIntent(intent)) {
      throw stale('a rebase intent in tower state is malformed; inspect it and retry')
    }
    const inspection = await inspectRebaseIntent(tower, snapshot, intent)
    if (inspection.action === 'ambiguous') {
      throw stale(ambiguousRebaseIntentMessage(intent, inspection.tip))
    }
    const applied = await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      if (state.revision !== snapshot.revision) return false
      const current = state.rebaseIntent
      if (!current || current.token !== intent.token) return true
      const now = Date.now()
      const mission = findMission(state, intent.missionId)
      delete state.rebaseIntent
      state.revision += 1
      state.updatedAt = now
      if (inspection.action === 'record' && mission) {
        const tip = /** @type {string} */ (inspection.tip)
        mission.rebase = { at: now, oldTip: intent.oldTip, newTip: tip, baseTip: intent.baseTip }
        resolveBlockers(mission, isRebaseConflictBlocker, now)
        mission.notes.push(rebaseReconcileNote({ oldTip: intent.oldTip, newTip: tip, baseTip: intent.baseTip }))
        mission.updatedAt = now
      }
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'rebase',
        missionId: intent.missionId,
        text:
          inspection.action === 'record'
            ? rebaseReconcileActivityText({
                oldTip: intent.oldTip,
                newTip: /** @type {string} */ (inspection.tip),
                baseTip: intent.baseTip,
              })
            : clearedRebaseIntentActivityText(inspection.reason),
      })
      return true
    }, { signal, tool: 'tower_rebase', phase: 'state-lock' })
    if (applied) return
  }
  throw stale('tower state kept changing while reconciling a pending rebase intent; retry')
}

export async function rebase(tower, input) {
  await reconcileRebaseIntent(tower, input.signal)
  const prepared = await prepareRebase(tower, input)
  // The early shape is the only one without `stateRevision`; the `in` test is
  // what narrows the union for every snapshot read below.
  if (!('stateRevision' in prepared)) return prepared.early
  const worktree = /** @type {{ path: string, branch: string }} */ (prepared.worktree)

  // Record the intent before touching Git: a crash between the rebase and the
  // commit leaves a durable marker instead of an unexplained moved branch.
  const token = tower.deps.ids.uuid()
  const startedAt = Date.now()
  const intentRevision = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== prepared.stateRevision) throw stale(STALE_PREPARE)
    const mission = findMission(state, prepared.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${prepared.missionId}"`)
    if (!mission.worktree) fail(`mission ${mission.id} has no worktree to rebase`)
    state.rebaseIntent = buildRebaseIntent({
      token,
      missionId: mission.id,
      base: prepared.base,
      oldTip: prepared.oldTip,
      baseTip: prepared.baseTip,
      commits: prepared.commits ?? null,
      startedAt,
    })
    state.revision += 1
    state.updatedAt = startedAt
    await tower.writeState(state, held)
    return state.revision
  }, { signal: input.signal, tool: 'tower_rebase', phase: 'state-lock' })

  // Phase 2 (#51): the long git work runs under the git lock and never under
  // the state lock. Re-verify the snapshot right before rewriting the branch.
  const outcome = await tower.deps.store.withGitLock(tower.paths, async () => {
    const currentTip = await tower.revParse(tower.root, `refs/heads/${worktree.branch}`)
    // #249: re-resolve the same fallback chain the prepare step used. The base
    // branch may have been deleted between the two phases; the anchor decides,
    // and a genuinely moved base is still reported as stale.
    const currentBase = (
      await resolveBaseTip(tower, { base: prepared.base, ...prepared.baseAnchor })
    ).commit
    if (rebaseTipsMoved({ oldTip: prepared.oldTip, baseTip: prepared.baseTip, currentTip, currentBase })) {
      return {
        phase: 'stale',
        detail: rebaseTipsMovedDetail({
          oldTip: prepared.oldTip,
          baseTip: prepared.baseTip,
          currentTip,
          currentBase,
        }),
      }
    }
    try {
      await tower.git(worktree.path, ['rebase', prepared.baseTip])
    } catch (error) {
      await tower.git(worktree.path, ['rebase', '--abort']).catch(() => {})
      return { phase: 'conflict', detail: String(error?.message ?? error) }
    }
    const newTip = await tower.revParse(tower.root, `refs/heads/${worktree.branch}`)
    return { phase: 'done', newTip }
  }, tower.gitMutexOptions({ phase: 'rebase', signal: input.signal, tool: 'tower_rebase' }))

  // Phase 3 (#51): re-read state and revalidate the revision computed by the
  // intent write; the lock only holds the state mutation, never a subprocess.
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== intentRevision) throw stale(STALE_ACT)
    const mission = findMission(state, prepared.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${prepared.missionId}"`)
    const intent = state.rebaseIntent
    if (!intent || intent.token !== token) throw stale(STALE_ACT)
    const now = Date.now()

    if (outcome.phase === 'stale') {
      delete state.rebaseIntent
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      throw stale(outcome.detail)
    }

    if (outcome.phase === 'conflict') {
      delete state.rebaseIntent
      markBlocked(mission, rebaseConflictNote(prepared.base, prepared.baseTip), now)
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({ at: now, type: 'rebase', missionId: mission.id, text: 'conflict' })
      return rebaseConflictResult(outcome.detail)
    }

    const { newTip } = outcome
    delete state.rebaseIntent
    mission.rebase = { at: now, oldTip: prepared.oldTip, newTip, baseTip: prepared.baseTip }
    resolveBlockers(mission, isRebaseConflictBlocker, now)
    mission.notes.push(
      rebaseSuccessNote({ oldTip: prepared.oldTip, newTip, baseTip: prepared.baseTip }),
    )
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'rebase',
      missionId: mission.id,
      // #249: name the fallback step when the base branch was gone.
      text:
        rebaseActivityText({ oldTip: prepared.oldTip, newTip, baseTip: prepared.baseTip }) +
        (prepared.baseSource ? ` (base from ${prepared.baseSource.source})` : ''),
    })
    return {
      ...rebaseSuccessResult({ oldTip: prepared.oldTip, newTip, baseTip: prepared.baseTip }),
      ...(prepared.baseSource ? { baseSource: prepared.baseSource } : {}),
    }
  }, { signal: input.signal, tool: 'tower_rebase', phase: 'state-lock' })
}
