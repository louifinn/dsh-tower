// Rebase use case.
//
// #51 two-phase: long git work runs outside the state lock (prepare -> intent
// -> act -> commit with revision revalidation). The durable `state.rebaseIntent`
// lets the next call reconcile a crash; `mission.rebase` keeps the reviewed-tip
// waiver the merge gate depends on.
//
// #311: the verdict is judged from the branch's real tip, never a recorded one.
// A disagreement reports `externalTip` with both shas and an `adoptTip` hint; a
// conflict records its paths and base/ours/theirs so a later call can continue
// or abort.
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import { assertActionSupported } from '../domain/shapes/index.js'
import { markBlocked, resolveBlockers } from '../domain/missions/lifecycle.js'
import { liveAgentFor } from '../domain/integration/liveness.js'
import { latestReview, reviewsForBranch } from '../domain/integration/review.js'
import {
  alreadyMergedRebaseResult, alreadyUpToDateResult, ambiguousRebaseIntentMessage, buildRebaseIntent,
  classifyRebaseIntent, clearedRebaseIntentActivityText, dirtyWorktreeResult, isRebaseConflictBlocker,
  malformedRebaseIntent, rebaseActivityText, rebaseConflictNote, rebaseConflictResult,
  rebaseContinuedNote,
  rebaseVanished,
  rebaseReconcileActivityText, rebaseReconcileNote, rebaseSuccessNote, rebaseSuccessResult,
  rebaseTipsMoved, rebaseTipsMovedDetail, STALE_ACT, STALE_PREPARE, shortTip, workerBusyResult,
} from '../domain/integration/rebase.js'
import { resolveBaseTip } from './landing.js'
import path from 'node:path'

const RECONCILE_ATTEMPTS = 5
/** The optional modes of tower_rebase (#311); at most one per call. */
const REBASE_MODES = Object.freeze(['externalTip', 'adoptTip', 'continue', 'abort'])

function fail(message, code = 'invalid-transition') {
  throw new TowerToolError(code, message)
}

function stale(message) {
  return new TowerToolError('stale-base', message)
}

function findMission(state, missionId) {
  return state.missions.find((entry) => entry.id === missionId)
}

/** Resolve the requested mode, refusing combinations before any read. */
function rebaseMode(input) {
  const requested = REBASE_MODES.filter((flag) => input[flag] === true)
  if (requested.length > 1) {
    throw new TowerToolError(
      'invalid-argument',
      `tower_rebase modes are mutually exclusive; got ${requested.join(', ')}; pass at most one of ${REBASE_MODES.join(', ')}`,
    )
  }
  return requested[0] ?? null
}

/** @param {string} missionId */
function adoptTipHint(missionId) {
  return (
    `the recorded tip and the branch tip disagree; inspect the branch, then re-record the real tip with ` +
    `tower_rebase({ missionId: "${missionId}", adoptTip: true }) and call again`
  )
}

/** Persisted last-rebase decision; a conflict record has `newTip: null`. */
function rebaseRecordOf(mission) {
  const record = mission.rebase
  return record && typeof record === 'object' && !Array.isArray(record) ? record : null
}

/** Normalize persisted conflict facts; an unknown shape reads as no record. */
function conflictFactsOf(record) {
  const conflict = record?.conflict
  if (!conflict || typeof conflict !== 'object' || !Array.isArray(conflict.paths)) return null
  return {
    paths: conflict.paths.filter((entry) => typeof entry === 'string'),
    ...(typeof conflict.base === 'string' ? { base: conflict.base } : { base: null }),
    ...(typeof conflict.ours === 'string' ? { ours: conflict.ours } : { ours: null }),
    ...(typeof conflict.theirs === 'string' ? { theirs: conflict.theirs } : { theirs: null }),
  }
}

/** The recorded values the verdict compares against: rebase newTip, else the latest review tip. */
function recordedFacts(state, mission, branch) {
  const record = rebaseRecordOf(mission)
  const reviewed = latestReview(reviewsForBranch(state.reviews, branch))
  const tip =
    typeof record?.newTip === 'string'
      ? record.newTip
      : typeof reviewed?.reviewedCommit === 'string'
        ? reviewed.reviewedCommit
        : null
  return {
    record,
    recordedTip: tip,
    recordedBase: typeof record?.baseTip === 'string' ? record.baseTip : null,
  }
}

/** Read the conflicted paths and the three stage shas while git holds the unmerged index. */
async function readConflictFacts(tower, worktreePath) {
  let paths = []
  try {
    const raw = String(await tower.git(worktreePath, ['diff', '--name-only', '-z', '--diff-filter=U']))
    paths = raw.split('\0').filter((entry) => entry.length > 0)
  } catch {
    paths = []
  }
  const first = paths[0]
  /** @param {number} stage */
  const stageSha = async (stage) => {
    if (!first) return null
    try {
      const sha = await tower.revParse(worktreePath, `:${stage}:${first}`)
      return typeof sha === 'string' && sha.length > 0 ? sha : null
    } catch {
      return null
    }
  }
  return { paths, base: await stageSha(1), ours: await stageSha(2), theirs: await stageSha(3) }
}

/** The facts every mode reports; recorded values are null when never recorded. */
function tipFacts(facts) {
  return {
    recordedTip: facts.recordedTip,
    recordedBase: facts.recordedBase,
    actualTip: facts.actualTip,
    actualMergeBase: facts.actualMergeBase,
    baseTip: facts.baseTip,
    ...(facts.baseSource ? { baseSource: facts.baseSource } : {}),
  }
}

/** The disagreement result (#311): machine-readable, never `alreadyUpToDate`. */
function externalTipResult({ missionId, facts, needsRebase }) {
  return {
    ok: true,
    status: 'externalTip',
    externalTip: true,
    ...tipFacts(facts),
    needsRebase,
    hint: adoptTipHint(missionId),
  }
}

/** Read-only form of the same comparison (`externalTip: true`). */
function externalTipReport({ facts, needsRebase, alreadyUpToDate }) {
  return {
    ok: true,
    status: 'externalTip',
    externalTip: false,
    ...tipFacts(facts),
    needsRebase,
    ...(alreadyUpToDate ? { alreadyUpToDate: true } : {}),
  }
}

/** The conflict result (#311): facts on the result and in `blockers[0].details`. */
function rebaseConflictOutcome({ missionId, detail, conflict, baseTip, oldTip, recordedTip }) {
  const base = rebaseConflictResult(detail)
  return {
    ...base,
    status: 'conflict',
    oldTip,
    baseTip,
    recordedTip,
    conflict,
    hint:
      `resolve the conflicted paths in the worktree (git rebase --continue), then ` +
      `tower_rebase({ missionId: "${missionId}", continue: true }); ` +
      `tower_rebase({ missionId: "${missionId}", abort: true }) restores the pre-rebase tip`,
    blockers: [{ ...base.blockers[0], details: { ...conflict, baseTip, oldTip, recordedTip } }],
  }
}

/** A replay is in progress only while HEAD is detached (`REBASE_HEAD` can outlive the rebase). */
async function rebaseInProgress(tower, worktreePath) {
  try {
    const detached = (await tower.tryGit(worktreePath, ['symbolic-ref', '--quiet', 'HEAD'])) === null
    if (!detached) return false
    return (await tower.tryGit(worktreePath, ['rev-parse', '--verify', '--quiet', 'REBASE_HEAD'])) !== null
  } catch {
    return false
  }
}

/** Ownership check that survives a hand-started rebase (detached HEAD). */
async function assertConflictWorktree(tower, worktree) {
  const inProgress = await rebaseInProgress(tower, worktree.path)
  try {
    await tower.assertWorktree(worktree)
    return
  } catch (error) {
    if (!inProgress) throw error
    if (!/is on detached HEAD, expected /.test(String(error?.message ?? error))) throw error
    const registered = await tower.deps.vcs.listWorktrees(tower.root)
    const expected = path.resolve(worktree.path).toLowerCase()
    if (!registered.some((entry) => path.resolve(String(entry.path)).toLowerCase() === expected)) throw error
  }
}

/**
 * Phase 1 (#51): every read the decision needs happens without a lock. Returns
 * the snapshot the intent and the commit revalidate against.
 */
async function prepareRebase(tower, input, mode) {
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
  await assertConflictWorktree(tower, mission.worktree)
  // #311: continue/abort handle an in-progress conflict, which leaves the
  // worktree dirty by definition; every other mode keeps the guard.
  const handlesConflict = mode === 'continue' || mode === 'abort'
  if (!handlesConflict && !(await tower.isClean(mission.worktree.path))) {
    return { early: dirtyWorktreeResult(mission.worktree.path) }
  }
  // #311: the branch ref is the real tip; the worktree HEAD is a replay position
  // during a conflict, and this read decides the rebase mode, never a review stamp.
  const actualTip = await tower.branchTip(mission)
  // #249: the recorded base may be a deleted branch; the resolver falls back to
  // the init anchor and reports which step answered.
  const baseResolution = await resolveBaseTip(tower, state)
  const baseTip = baseResolution.commit
  /** @type {{ commit: string, source: 'base' | 'baseCommit' | 'baseTag' | 'origin', ref: string, base: string } | null} */
  const baseSource = baseResolution.source !== 'base' ? baseResolution : null
  let actualMergeBase = null
  try {
    const mergeBase = String(await tower.git(mission.worktree.path, ['merge-base', actualTip, baseTip])).trim()
    actualMergeBase = mergeBase.length > 0 ? mergeBase : null
  } catch {
    actualMergeBase = null
  }
  const { record, recordedTip, recordedBase } = recordedFacts(state, mission, mission.worktree.branch)
  const conflict = conflictFactsOf(record)
  const conflictBlocked = (mission.blockers ?? []).some((blocker) => isRebaseConflictBlocker(blocker))
  const pendingConflict = conflict !== null && record.newTip === null && record.oldTip === actualTip
  const facts = tipFacts({ recordedTip, recordedBase, actualTip, actualMergeBase, baseTip, baseSource })

  // `adoptTip` re-records unconditionally, so it skips every verdict below.
  if (!handlesConflict && mode !== 'adoptTip') {
    if (await tower.isAncestor(tower.root, actualTip, baseTip)) {
      // Contained in the base (manual merge, crashed merge, earlier
      // fast-forward): rewriting the tip would destroy the reviewed commit.
      return {
        early: {
          ...alreadyMergedRebaseResult({ oldTip: actualTip, baseTip, base: state.base }),
          ...facts,
          ...(baseSource ? { baseSource } : {}),
        },
      }
    }
    if (pendingConflict) {
      return {
        early: rebaseConflictOutcome({
          missionId: mission.id,
          detail:
            `the recorded rebase of ${shortTip(actualTip)} onto ${state.base} @ ${shortTip(baseTip)} stopped on a conflict ` +
            'and the branch has not moved since; resolve it and call continue, or call abort',
          conflict,
          baseTip,
          oldTip: record.oldTip,
          recordedTip,
        }),
      }
    }
    const baseContained = await tower.isAncestor(tower.root, baseTip, actualTip)
    const recordedMoved = recordedTip !== null && recordedTip !== actualTip
    const recordedIsAncestor = recordedMoved ? await tower.isAncestor(tower.root, recordedTip, actualTip) : false
    // A record whose tip is not the branch tip is stale: the branch already
    // contains the base (a hand rebase) or it diverged (a rewrite). Both are
    // reported, never answered with `alreadyUpToDate`.
    const staleRecord = recordedMoved && (baseContained || !recordedIsAncestor)
    // #311 M222: a blocked mission whose record is gone but whose branch already
    // contains the base has moved outside tower too.
    const orphanedConflict = recordedTip === null && baseContained && conflictBlocked
    if (mode === 'externalTip' && !staleRecord && !orphanedConflict) {
      return {
        early: externalTipReport({ facts, needsRebase: !baseContained, alreadyUpToDate: baseContained && !conflictBlocked }),
      }
    }
    if (staleRecord || orphanedConflict) {
      return { early: externalTipResult({ missionId: mission.id, facts, needsRebase: !baseContained }) }
    }
    if (baseContained) {
      return {
        early: { ...alreadyUpToDateResult({ oldTip: actualTip, baseTip }), ...facts, ...(baseSource ? { baseSource } : {}) },
      }
    }
  }

  // Count the commits a rebase will replay so reconciliation can prove a crash
  // finished instead of guessing from a moved tip.
  let commits = null
  if (!handlesConflict && mode !== 'adoptTip') {
    try {
      const count = Number.parseInt(String(await tower.git(mission.worktree.path, ['rev-list', '--count', `${baseTip}..${actualTip}`])).trim(), 10)
      commits = Number.isInteger(count) ? count : null
    } catch {
      commits = null
    }
  }
  return {
    stateRevision: state.revision,
    missionId: mission.id,
    worktree: { path: mission.worktree.path, branch: mission.worktree.branch },
    base: state.base,
    // The anchor rides along so phase 2 re-resolves the same fallback chain.
    baseAnchor: {
      baseCommit: typeof state.baseCommit === 'string' ? state.baseCommit : null,
      baseTag: typeof state.baseTag === 'string' ? state.baseTag : null,
    },
    baseSource,
    oldTip: actualTip,
    baseTip,
    actualTip,
    actualMergeBase,
    recordedTip,
    recordedBase,
    record,
    conflict,
    conflictBlocked,
    commits,
    early: null,
  }
}

/** #311 adoptTip: re-record the real tip in one state write and clear a stale conflict blocker. */
async function adoptTip(tower, prepared, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== prepared.stateRevision) throw stale(STALE_PREPARE)
    const mission = findMission(state, prepared.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${prepared.missionId}"`)
    const now = Date.now()
    mission.rebase = {
      at: now,
      oldTip: prepared.recordedTip ?? prepared.actualTip,
      newTip: prepared.actualTip,
      baseTip: prepared.baseTip,
    }
    const cleared = resolveBlockers(mission, isRebaseConflictBlocker, now)
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'rebase',
      missionId: mission.id,
      text: `adopted branch tip ${shortTip(prepared.actualTip)} (recorded ${prepared.recordedTip ? shortTip(prepared.recordedTip) : 'none'})`,
    })
    return {
      ok: true,
      status: 'adopted',
      adopted: true,
      alreadyUpToDate: false,
      ...tipFacts(prepared),
      oldTip: prepared.recordedTip ?? prepared.actualTip,
      newTip: prepared.actualTip,
      clearedConflictBlocker: cleared,
    }
  }, { signal: input.signal, tool: 'tower_rebase', phase: 'state-lock' })
}

/**
 * #311 continue: finish a recorded conflicted rebase, whether it is still in
 * progress (tower runs `git rebase --continue`) or was finished by hand.
 */
async function continueRebase(tower, prepared, input) {
  const record = prepared.record
  if (!record || record.newTip !== null || !prepared.conflict) {
    fail(
      `mission ${prepared.missionId} has no recorded rebase conflict to continue; ` +
        'run tower_rebase without continue first, or use adoptTip to re-record the branch',
    )
  }
  const worktree = prepared.worktree
  const outcome = await tower.deps.store.withGitLock(tower.paths, async () => {
    const currentBase = (
      await resolveBaseTip(tower, { base: prepared.base, ...prepared.baseAnchor })
    ).commit
    const inProgress = await rebaseInProgress(tower, worktree.path)
    if (inProgress) {
      let continued = true
      try {
        await tower.git(worktree.path, ['rebase', '--continue'], { env: { GIT_EDITOR: 'true' } })
      } catch (error) {
        const detail = String(error?.message ?? error)
        // The rebase finished between the read and the command: judge the
        // branch like an outside finish instead of reporting a conflict that
        // does not exist.
        if (!rebaseVanished(detail)) {
          return {
            phase: 'conflict',
            conflict: await readConflictFacts(tower, worktree.path),
            detail,
            baseTip: currentBase,
          }
        }
        continued = false
      }
      if (continued) {
        const newTip = await tower.revParse(tower.root, `refs/heads/${worktree.branch}`)
        const baseTip = (await tower.isAncestor(tower.root, currentBase, newTip)) ? currentBase : record.baseTip
        return { phase: 'done', newTip, baseTip }
      }
    }
    // No rebase in progress: accept only a branch that really finished one.
    const actualTip = await tower.revParse(tower.root, `refs/heads/${worktree.branch}`)
    if (actualTip === record.oldTip) {
      return {
        phase: 'unfinished',
        detail:
          'no rebase is in progress and the branch tip has not moved; resolve the conflict in the worktree ' +
          '(git rebase --continue) and call continue again, or call abort',
        baseTip: currentBase,
      }
    }
    if (!(await tower.isAncestor(tower.root, currentBase, actualTip))) {
      return {
        phase: 'unfinished',
        detail:
          `the branch tip moved to ${shortTip(actualTip)} but does not contain base tip ${shortTip(currentBase)}; ` +
          'finish the rebase onto the current base, or call abort',
        baseTip: currentBase,
      }
    }
    return { phase: 'done', newTip: actualTip, baseTip: currentBase, outside: true }
  }, tower.gitMutexOptions({ phase: 'rebase', signal: input.signal, tool: 'tower_rebase' }))

  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== prepared.stateRevision) throw stale(STALE_ACT)
    const mission = findMission(state, prepared.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${prepared.missionId}"`)
    if (outcome.phase === 'unfinished') throw new TowerToolError('invalid-transition', outcome.detail)
    const now = Date.now()
    if (outcome.phase === 'conflict') {
      mission.rebase = {
        at: now,
        oldTip: record.oldTip,
        newTip: null,
        baseTip: outcome.baseTip,
        conflict: outcome.conflict,
      }
      markBlocked(mission, rebaseConflictNote(prepared.base, outcome.baseTip), now)
      mission.updatedAt = now
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'rebase',
        missionId: mission.id,
        text: 'rebase conflict after continue',
      })
      return rebaseConflictOutcome({
        missionId: mission.id,
        detail: outcome.detail,
        conflict: outcome.conflict,
        baseTip: outcome.baseTip,
        oldTip: record.oldTip,
        recordedTip: prepared.recordedTip,
      })
    }
    const { newTip, baseTip } = outcome
    // #311: the replay stopped on a conflict, so the resolution changed code
    // after the review. The record says so and the waiver below stays false.
    mission.rebase = { at: now, oldTip: record.oldTip, newTip, baseTip, conflictResolved: true }
    resolveBlockers(mission, isRebaseConflictBlocker, now)
    mission.notes.push(rebaseContinuedNote({ oldTip: record.oldTip, newTip, baseTip }))
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'rebase',
      missionId: mission.id,
      text: `continued a conflicted rebase ${shortTip(record.oldTip)} -> ${shortTip(newTip)} onto ${shortTip(baseTip)}`,
    })
    return {
      ok: true,
      status: 'continued',
      continued: true,
      alreadyUpToDate: false,
      oldTip: record.oldTip,
      newTip,
      baseTip,
      // A hand-resolved replay never waives re-review, whatever the review says.
      reviewWaived: false,
      conflictResolved: true,
    }
  }, { signal: input.signal, tool: 'tower_rebase', phase: 'state-lock' })
}

/** #311 abort: restore the pre-rebase tip, drop the conflict facts, clear the blocker. */
async function abortRebase(tower, prepared, input) {
  if (!prepared.conflict && !prepared.conflictBlocked) {
    fail(`mission ${prepared.missionId} has no rebase conflict to abort`)
  }
  const outcome = await tower.deps.store.withGitLock(tower.paths, async () => {
    // A no-op when no rebase is in progress: a stale conflict record can
    // outlive the rebase it described, and aborting it must still clear the
    // record instead of fabricating a failure.
    await tower.git(prepared.worktree.path, ['rebase', '--abort']).catch(() => {})
    const tip = await tower.revParse(tower.root, `refs/heads/${prepared.worktree.branch}`)
    return { tip }
  }, tower.gitMutexOptions({ phase: 'rebase', signal: input.signal, tool: 'tower_rebase' }))

  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== prepared.stateRevision) throw stale(STALE_ACT)
    const mission = findMission(state, prepared.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${prepared.missionId}"`)
    const now = Date.now()
    const record = rebaseRecordOf(mission)
    if (record && record.conflict) delete record.conflict
    const cleared = resolveBlockers(mission, isRebaseConflictBlocker, now)
    mission.updatedAt = now
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'rebase',
      missionId: mission.id,
      text: `aborted the rebase conflict; tip restored to ${shortTip(outcome.tip)}`,
    })
    return {
      ok: true,
      status: 'aborted',
      aborted: true,
      alreadyUpToDate: false,
      oldTip: typeof record?.oldTip === 'string' ? record.oldTip : null,
      newTip: outcome.tip,
      tip: outcome.tip,
      baseTip: typeof record?.baseTip === 'string' ? record.baseTip : prepared.baseTip,
      clearedConflictBlocker: cleared,
    }
  }, { signal: input.signal, tool: 'tower_rebase', phase: 'state-lock' })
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
  const mode = rebaseMode(input)
  await reconcileRebaseIntent(tower, input.signal)
  const prepared = /** @type {any} */ (await prepareRebase(tower, input, mode))
  // The early shape is the only one without `stateRevision`; the `in` test is
  // what narrows the union for every snapshot read below.
  if (!('stateRevision' in prepared)) return prepared.early
  if (mode === 'adoptTip') return adoptTip(tower, prepared, input)
  if (mode === 'continue') return continueRebase(tower, prepared, input)
  if (mode === 'abort') return abortRebase(tower, prepared, input)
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
      // #311: read the conflict facts while git still has the unmerged index;
      // the abort below restores the clean worktree the docs promise.
      const conflict = await readConflictFacts(tower, worktree.path)
      await tower.git(worktree.path, ['rebase', '--abort']).catch(() => {})
      return { phase: 'conflict', detail: String(error?.message ?? error), conflict }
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
      // #311: the durable record names the conflict facts so a later call can
      // continue or abort it, and the merge gate sees a rebase that has not
      // produced a new tip yet (`newTip: null`).
      mission.rebase = {
        at: now,
        oldTip: prepared.oldTip,
        newTip: null,
        baseTip: prepared.baseTip,
        conflict: outcome.conflict,
      }
      markBlocked(mission, rebaseConflictNote(prepared.base, prepared.baseTip), now)
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({ at: now, type: 'rebase', missionId: mission.id, text: 'conflict' })
      return rebaseConflictOutcome({
        missionId: mission.id,
        detail: outcome.detail,
        conflict: outcome.conflict,
        baseTip: prepared.baseTip,
        oldTip: prepared.oldTip,
        recordedTip: prepared.recordedTip,
      })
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
