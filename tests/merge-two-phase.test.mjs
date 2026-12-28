import './helpers/ptc-stub.mjs'
// #51 two-phase merge: prepare/reconcile outside the state lock, git under the
// repo-scoped git mutex, and a short state-lock commit that revalidates the
// recorded intent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { resolutionPlan } from '../domain/gate.js'
import { validateState } from '../domain/state.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

/** Number of state-lock acquisitions recorded so far (git-lock holds excluded). */
function stateLockHolds(tower) {
  const file = path.join(tower.paths.dir, 'lock-holds.jsonl')
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return 0
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((hold) => hold.kind !== 'git').length
}

/**
 * Instrument every git call the merge use case makes through the Tower port.
 * Each record captures whether `tower.paths.lock` (the state lock) existed at
 * the moment of the call: #51 requires that it never does, reconciliation
 * included. `onTryGit` may run a concurrent writer while a call is observed.
 */
function instrumentGitCalls(tower, onTryGit) {
  const calls = []
  const realGit = tower.git.bind(tower)
  const realTryGit = tower.tryGit.bind(tower)
  const record = (port, args) => {
    let intentStartedAt = null
    try {
      intentStartedAt = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).mergeIntent?.startedAt ?? null
    } catch {
      intentStartedAt = null
    }
    calls.push({ port, args: [...args], stateLock: fs.existsSync(tower.paths.lock), intentStartedAt })
  }
  tower.git = async (cwd, args, options) => {
    record('git', args)
    return realGit(cwd, args, options)
  }
  tower.tryGit = async (cwd, args, options) => {
    record('tryGit', args)
    if (onTryGit) await onTryGit(args, calls)
    return realTryGit(cwd, args, options)
  }
  return calls
}

function blockerFor(result, code) {
  return (result.blockers ?? []).find((blocker) => blocker.code === code) ?? null
}

/** Build a repository with one completed, clean-reviewed mission ready to merge. */
async function reviewedMission(prefix, { base = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  // F29: keep the seed README byte-stable on a Windows global core.autocrlf=true.
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  // #249 fixtures record a release branch as the base, then delete it.
  if (base) git(repo, ['checkout', '-b', base])

  const tower = await Tower.open(repo)
  await tower.init(base ? { base } : {})
  await tower.plan({
    missions: [{ title: 'Merge two phase', scope: ['src/**'], tasks: ['write file', 'commit'] }],
  })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])

  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-merge-two-phase'
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-merge-two-phase',
    role: 'worker',
    agentId,
    parentSessionId: 'session-two-phase',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'merge two-phase test has no independent reviewer',
  })
  return { root, repo, tower, wt, branch: provisioned.worktree.branch }
}

test('merge runs git outside the state lock with the intent already recorded', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-lock-')
  try {
    const realGit = ctx.tower.git.bind(ctx.tower)
    const atMerge = []
    ctx.tower.git = async (cwd, args, options) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        const state = readState(ctx.tower)
        atMerge.push({
          stateLock: fs.existsSync(ctx.tower.paths.lock),
          gitLock: fs.existsSync(ctx.tower.paths.gitLock),
          intent: state.mergeIntent,
          baseTip: git(ctx.repo, ['rev-parse', 'HEAD']),
          branchTip: git(ctx.wt, ['rev-parse', 'HEAD']),
        })
      }
      return realGit(cwd, args, options)
    }

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.parents.length, 2)
    assert.equal(result.baseTip, result.parents[0])
    assert.equal(result.branchTip, result.parents[1])

    assert.equal(atMerge.length, 1)
    assert.equal(atMerge[0].stateLock, false, 'state.lock must not be held while git merge runs')
    assert.equal(atMerge[0].gitLock, true, 'git merge must run under withGitLock')
    assert.equal(atMerge[0].intent.missionId, 'M1', 'the merge intent is recorded before git runs')
    assert.equal(atMerge[0].intent.baseTip, atMerge[0].baseTip)
    assert.equal(atMerge[0].intent.branchTip, atMerge[0].branchTip)

    const state = readState(ctx.tower)
    validateState(state, ctx.tower.paths.state)
    assert.equal(state.mergeIntent ?? null, null)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(state.missions[0].mergedCommit, result.mergedCommit)
  } finally {
    removeTemp(ctx.root)
  }
})

test('a concurrent state bump during the merge preserves both the external write and the landed merge on the first call (#419)', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-concurrent-')
  try {
    const before = readState(ctx.tower)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const branchTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    // Slow the merge down with a successful pre-merge hook so the concurrent
    // writer really runs while the git subprocess is in flight.
    const hooks = path.join(ctx.repo, '.git', 'hooks')
    fs.mkdirSync(hooks, { recursive: true })
    const hook = path.join(hooks, 'pre-merge-commit')
    fs.writeFileSync(hook, '#!/bin/sh\nsleep 1\n')
    try {
      fs.chmodSync(hook, 0o755)
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }

    const realGit = ctx.tower.git.bind(ctx.tower)
    let bumped = false
    ctx.tower.git = async (cwd, args, options) => {
      if (args[0] === 'merge' && args[1] === '--no-ff' && !bumped) {
        bumped = true
        const bump = (async () => {
          await new Promise((resolve) => setTimeout(resolve, 250))
          // The merge call holds no state lock here, so an unrelated writer can
          // commit a state change while git is working.
          assert.equal(fs.existsSync(ctx.tower.paths.lock), false, 'no state lock while bumping state')
          const other = await Tower.open(ctx.repo)
          await other.mission({ id: 'M1', note: 'concurrent state bump' })
        })()
        try {
          return await realGit(cwd, args, options)
        } finally {
          await bump
        }
      }
      return realGit(cwd, args, options)
    }

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    const landedTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    assert.equal(bumped, true)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.mergedCommit, landedTip, 'the first call reports the commit it created')
    assert.equal(result.reconciled, true, 'the landed merge is recorded on the fresh state with a reconciliation marker')
    assert.equal(result.baseTip, baseTip)
    assert.equal(result.branchTip, branchTip)
    assert.deepEqual(result.parents, [baseTip, branchTip])

    // The landed commit must be recorded on the fresh state, not lost, and the
    // concurrent writer's update must survive.
    const after = readState(ctx.tower)
    validateState(after, ctx.tower.paths.state)
    assert.equal(after.missions[0].status, 'merged')
    assert.equal(after.missions[0].mergedCommit, landedTip)
    assert.ok(after.missions[0].notes.includes('concurrent state bump'))
    assert.equal(after.mergeIntent ?? null, null, 'the consumed intent is cleared')
    assert.ok(after.revision > before.revision)
    assert.notEqual(landedTip, baseTip, 'the merge commit did land')

    // A second call is the ordinary already-merged read: no new merge commit.
    const retried = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(retried.alreadyMerged, true)
    assert.equal(retried.mergedCommit, landedTip)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), landedTip, 'a retry must not create another merge commit')

    const final = readState(ctx.tower)
    validateState(final, ctx.tower.paths.state)
    assert.equal(final.mergeIntent ?? null, null)
    assert.equal(final.missions[0].status, 'merged')
    assert.equal(final.missions[0].mergedCommit, landedTip)
    assert.ok(final.missions[0].notes.includes('concurrent state bump'))
  } finally {
    removeTemp(ctx.root)
  }
})

test('pre-merge hook failure still classifies merge-hook-failed and leaves no intent', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-hook-')
  try {
    const hooks = path.join(ctx.repo, '.git', 'hooks')
    fs.mkdirSync(hooks, { recursive: true })
    const hook = path.join(hooks, 'pre-merge-commit')
    fs.writeFileSync(hook, '#!/bin/sh\necho "pre-merge hook failure" >&2\nexit 1\n')
    try {
      fs.chmodSync(hook, 0o755)
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }

    const before = git(ctx.repo, ['rev-parse', 'HEAD'])
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, false)
    assert.equal(result.blockers[0].code, 'merge-hook-failed')
    assert.equal(['aborted', 'aborted-after-lock-cleanup', 'none'].includes(result.blockers[0].cleanup), true)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), before, 'HEAD must be unchanged')
    assert.equal(git(ctx.repo, ['status', '--porcelain']), '', 'index/worktree must be restored')
    assert.equal(fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD')), false, 'MERGE_HEAD must be gone')

    const state = readState(ctx.tower)
    validateState(state, ctx.tower.paths.state)
    assert.equal(state.mergeIntent ?? null, null, 'a failed-before-commit merge must not leave an intent')
    assert.equal(state.missions[0].status, 'completed', 'mission must stay retryable')
  } finally {
    removeTemp(ctx.root)
  }
})

test('reconciliation runs every git read without the state lock held', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-reconcile-lock-')
  try {
    // A merge that landed outside Tower must be reconciled before anything else
    // is decided; the instrumentation proves those reads are lock-free too.
    git(ctx.repo, ['merge', '--no-ff', ctx.branch, '-m', 'manual merge'])
    const manualTip = git(ctx.repo, ['rev-parse', 'HEAD'])

    const calls = instrumentGitCalls(ctx.tower)
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.reconciled, true)
    assert.equal(result.alreadyLanded, true)
    assert.equal(result.mergedCommit, manualTip)
    assert.equal(result.parents.length, 2)
    assert.equal(result.review.status, 'clean')
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), manualTip, 'must not create a second merge commit')

    assert.ok(calls.length > 0, 'the merge must go through the Tower git port')
    const underLock = calls.filter((call) => call.stateLock)
    assert.deepEqual(underLock, [], `no git call may see tower.paths.lock: ${JSON.stringify(underLock)}`)
    // Prove the reconciliation itself was exercised through the instrumented port.
    assert.ok(
      calls.some((call) => call.args[0] === 'rev-list' && call.args[1] === '--merges'),
      'landed-merge reconciliation reads merge commits',
    )
    assert.ok(
      calls.some((call) => call.args[0] === 'merge-base' && call.args[1] === '--is-ancestor'),
      'landed-merge reconciliation checks ancestry',
    )

    const state = readState(ctx.tower)
    validateState(state, ctx.tower.paths.state)
    assert.equal(state.mergeIntent ?? null, null)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(state.missions[0].mergedCommit, manualTip)
  } finally {
    removeTemp(ctx.root)
  }
})

// #291: the M205 sequence. A sibling merge moves the base, then this branch is
// merged with no manual rebase. Before the fix the gate said "run tower_rebase
// first", the rebase answered "alreadyMerged … call tower_merge", and the retry
// repeated the same refusal — the tools pointed at each other while the reviewed
// tip was already in the base.
test('#291: a landed branch behind a sibling merge names the record call, not a rebase', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-merge-two-phase-landed-'))
  try {
    const repo = path.join(root, 'repo')
    fs.mkdirSync(repo)
    git(repo, ['init'])
    git(repo, ['config', 'core.autocrlf', 'false'])
    git(repo, ['config', 'user.email', 'tower@test'])
    git(repo, ['config', 'user.name', 'Tower Test'])
    fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'seed'])
    // Review is required, as in a real repository: with the default mode the
    // landed mission would reconcile above the gate and the record channel
    // would never be the one that answers.
    const configDir = path.join(repo, '.git', 'dsh-tower')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))

    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-agent' })
    await tower.plan({
      missions: [{ title: 'Landed first', scope: ['src/**'], tasks: ['write file', 'commit'] }],
    })
    const first = await tower.provision({ missionId: 'M1' })
    const wt = first.worktree.path
    const branch = first.worktree.branch
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 a'])
    const tip = git(wt, ['rev-parse', 'HEAD'])
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', task_done: 'write file' })
    await tower.mission({ id: 'M1', task_done: 'commit' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-landed',
      role: 'worker',
      agentId: 'agent-landed',
      parentSessionId: 'session-landed',
      cwd: wt,
      branch,
    })
    await tower.complete({ missionId: 'M1', agentId: 'agent-landed', report: 'done' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'reviewer-landed',
      role: 'reviewer',
      agentId: 'agent-landed-review',
      parentSessionId: 'session-landed-review',
      cwd: wt,
      branch,
      reviewCommit: tip,
    })
    // The reviewer returns the tip on a P2, so the mission is active again: a
    // completed mission would reconcile above the gate and never reach #291.
    await tower.submitReview({
      missionId: 'M1',
      agentId: 'agent-landed-review',
      status: 'p2-1items',
      merge: 'fix-then-merge',
      findings: [{ severity: 'p2', file: 'src/a.txt', line: 1, requirement: 'names the wrong file' }],
      decision: 'fix it and merge',
    })
    // The tree merged the reviewed tip by hand before Tower could record it.
    git(repo, ['merge', '--no-ff', branch, '-m', 'land M1 by hand'])
    const landedTip = git(repo, ['rev-parse', 'HEAD'])

    // A sibling lands afterwards, so the base moves past the hand merge: the
    // branch is contained in the base, but the base no longer equals it.
    await tower.plan({ missions: [{ title: 'Sibling merge', scope: ['sib/**'], tasks: ['write sibling'] }] })
    const sibling = await tower.provision({ missionId: 'M2' })
    const sibWt = sibling.worktree.path
    const sibBranch = sibling.worktree.branch
    fs.mkdirSync(path.join(sibWt, 'sib'), { recursive: true })
    fs.writeFileSync(path.join(sibWt, 'sib', 'b.txt'), 'b\n')
    git(sibWt, ['add', '-A'])
    git(sibWt, ['commit', '-m', 'M2 b'])
    await tower.mission({ id: 'M2', status: 'active' })
    await tower.mission({ id: 'M2', task_done: 'write sibling' })
    await tower.recordSpawn({
      missionId: 'M2',
      name: 'worker-sibling',
      role: 'worker',
      agentId: 'agent-sibling',
      parentSessionId: 'session-sibling',
      cwd: sibWt,
      branch: sibBranch,
    })
    await tower.complete({ missionId: 'M2', agentId: 'agent-sibling', report: 'done' })
    await tower.submitReview({
      missionId: 'M2',
      agentId: 'reviewer-not-in-roster',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'single in-scope file',
      actor: { name: 'tower', role: 'tower' },
      breakGlassReason: 'merge two-phase test has no independent reviewer',
    })
    const siblingMerge = await tower.merge({ missionId: 'M2', activity: {} })
    assert.equal(siblingMerge.ok, true, JSON.stringify(siblingMerge))

    // No manual rebase: this is the call that used to dead-end.
    const blocked = await tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(blocked.ok, false, JSON.stringify(blocked))
    const stale = blockerFor(blocked, 'stale-base')
    assert.ok(stale, JSON.stringify(blocked))
    assert.deepEqual(stale.details, { landed: true })
    assert.ok(stale.detail.includes(`is already contained in base "${readState(tower).base}"`), stale.detail)
    assert.match(stale.detail, /the merge is unrecorded/)
    assert.match(stale.detail, /call tower_merge to record the landed merge/)
    assert.match(stale.detail, /tower_merge\(\{ missionId, record: \{ reason, commits \} \}\)/)
    assert.doesNotMatch(stale.detail, /run tower_rebase first/)

    // The preflight surface states the same fork: the gate carries the landed
    // fact, and the resolution plan records the merge instead of rebasing.
    const preflightGate = await tower.evaluateGate({ missionId: 'M1', action: 'preflight' })
    const preflightStale = preflightGate.blockers.find((blocker) => blocker.code === 'stale-base')
    assert.ok(preflightStale, JSON.stringify(preflightGate.blockers))
    assert.deepEqual(preflightStale.details, { landed: true })
    assert.match(preflightStale.detail, /call tower_merge to record the landed merge/)
    const plan = resolutionPlan({
      blockers: preflightGate.blockers,
      mission: readState(tower).missions.find((mission) => mission.id === 'M1'),
      missions: readState(tower).missions,
    })
    const resolved = plan.blockers.find((blocker) => blocker.code === 'stale-base')
    assert.deepEqual(resolved.resolution, [{ step: 1, action: 'record-landed-merge' }])
    assert.ok(plan.order.some((step) => step.action === 'record-landed-merge'))
    assert.equal(plan.order.some((step) => step.action === 'rebase'), false)

    // The rebase on the same state names the same next call and leaves the
    // reviewed tip alone, so the retry can still record what shipped.
    const rebase = await tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(rebase.ok, true, JSON.stringify(rebase))
    assert.equal(rebase.alreadyMerged, true)
    assert.match(rebase.note, /call tower_merge to record the landed merge/)
    assert.equal(git(wt, ['rev-parse', 'HEAD']), tip, 'the landed tip must stay untouched')

    // The retry succeeds through the record channel: the hand landing shipped
    // the reviewed tip, and the reviewer's last word was the P2 that sent it back.
    await tower.mission({ id: 'M1', status: 'completed', note: 'the hand landing shipped the reviewed tip' })
    const recorded = await tower.merge({
      missionId: 'M1',
      activity: {},
      record: { reason: 'the tree merged the reviewed tip by hand; no rebase was needed', commits: [tip] },
    })
    assert.equal(recorded.ok, true, JSON.stringify(recorded))
    assert.equal(recorded.recorded, true, JSON.stringify(recorded))
    assert.equal(recorded.alreadyLanded, true)
    assert.equal(recorded.basis, 'review-superseded')
    assert.equal(recorded.mergedCommit, landedTip)
    const state = readState(tower)
    validateState(state, tower.paths.state)
    const merged = state.missions.find((mission) => mission.id === 'M1')
    assert.equal(merged.status, 'merged')
    assert.equal(merged.mergedCommit, landedTip)
  } finally {
    removeTemp(root)
  }
})

test('a stale merge intent is reconciled without any git call under the state lock', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-intent-lock-')
  try {
    // Simulate a crash after the intent was recorded but before any merge
    // commit existed: tower_merge must clear the intent and then merge.
    const statePath = ctx.tower.paths.state
    const crashed = readState(ctx.tower)
    crashed.mergeIntent = {
      missionId: 'M1',
      baseTip: git(ctx.repo, ['rev-parse', 'HEAD']),
      branchTip: git(ctx.wt, ['rev-parse', 'HEAD']),
      // Marker: lets the test prove the stale intent itself was observed before
      // it was cleared, not the fresh intent recorded for the merge that follows.
      startedAt: 1,
    }
    crashed.revision += 1
    fs.writeFileSync(statePath, JSON.stringify(crashed, null, 2))
    const locksBefore = stateLockHolds(ctx.tower)

    const calls = instrumentGitCalls(ctx.tower)
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.parents.length, 2)
    assert.equal(result.baseTip, result.parents[0])
    assert.equal(result.branchTip, result.parents[1])

    const underLock = calls.filter((call) => call.stateLock)
    assert.deepEqual(underLock, [], `no git call may see tower.paths.lock: ${JSON.stringify(underLock)}`)
    assert.ok(
      calls.some((call) => call.args[0] === 'rev-parse' && call.args[1] === 'HEAD'),
      'intent reconciliation reads HEAD',
    )
    assert.ok(
      calls.some((call) => call.intentStartedAt === 1),
      'the stale intent must be observed through the Tower git port before it is cleared under the lock',
    )

    const state = readState(ctx.tower)
    validateState(state, statePath)
    assert.equal(state.mergeIntent ?? null, null, 'the stale intent must be cleared')
    assert.equal(state.missions[0].status, 'merged')
    assert.ok(
      stateLockHolds(ctx.tower) - locksBefore >= 2,
      'state mutations must still be serialized by withLock even though git is not',
    )
  } finally {
    removeTemp(ctx.root)
  }
})

test('a state bump during reconciliation makes the prepare retry without losing the update', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-reconcile-cas-')
  try {
    git(ctx.repo, ['merge', '--no-ff', ctx.branch, '-m', 'manual merge'])
    const manualTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const before = readState(ctx.tower)
    let bumped = false

    const calls = instrumentGitCalls(ctx.tower, async (args) => {
      if (bumped || args[0] !== 'rev-list' || args[1] !== '--merges') return
      bumped = true
      // The observation phase holds no lock, so an unrelated writer can commit
      // a state change between the git read and the CAS write that follows it.
      assert.equal(fs.existsSync(ctx.tower.paths.lock), false, 'reconciliation observation must not hold the state lock')
      const other = await Tower.open(ctx.repo)
      await other.mission({ id: 'M1', note: 'concurrent reconcile bump' })
    })

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(bumped, true)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.reconciled, true)
    assert.equal(result.mergedCommit, manualTip)
    const underLock = calls.filter((call) => call.stateLock)
    assert.deepEqual(underLock, [], `no git call may see tower.paths.lock: ${JSON.stringify(underLock)}`)

    const after = readState(ctx.tower)
    validateState(after, ctx.tower.paths.state)
    assert.equal(after.mergeIntent ?? null, null)
    assert.equal(after.missions[0].status, 'merged')
    assert.equal(after.missions[0].mergedCommit, manualTip)
    assert.ok(
      after.missions[0].notes.includes('concurrent reconcile bump'),
      'the concurrent writer update must survive the reconciliation CAS',
    )
    assert.ok(after.revision >= before.revision + 2, 'both the bump and the reconcile must be reflected in the revision')
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), manualTip, 'retry must not create a second merge commit')
  } finally {
    removeTemp(ctx.root)
  }
})

// #249 — release cleanup deletes the branch `state.base` names after tagging.
// Before the fix every base read did `git rev-parse <state.base>` and the merge
// died with:
//   branch-missing: git rev-parse release/2.9.10 failed: fatal: ambiguous
//   argument 'release/2.9.10': unknown revision or path not in the working tree.
// The recorded baseCommit anchor is the durable answer; the branch stays first
// in the resolution order because while it exists it is the moving base tip.

/** Seed a repository on its default branch, before the release branch exists. */
function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

test('#249: a deleted base branch resolves through the recorded anchor instead of branch-missing', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-deleted-base-', { base: 'release/2.9.10' })
  try {
    const state = readState(ctx.tower)
    const anchor = state.baseCommit
    assert.match(anchor, /^[0-9a-f]{40}$/, 'tower_init records a 40-hex baseCommit')
    assert.equal(anchor, git(ctx.repo, ['rev-parse', 'refs/heads/release/2.9.10']))

    // Release cleanup: the tag survives, the branch and its checkout go away.
    git(ctx.repo, ['branch', 'next'])
    git(ctx.repo, ['symbolic-ref', 'HEAD', 'refs/heads/next'])
    git(ctx.repo, ['update-ref', '-d', 'refs/heads/release/2.9.10'])

    const gate = await ctx.tower.evaluateGate({ missionId: 'M1', action: 'merge' })
    assert.equal(blockerFor(gate, 'branch-missing'), null, 'the anchor keeps the gate reading the base')
    assert.equal(gate.baseTip, anchor)
    assert.deepEqual(gate.baseSource, {
      commit: anchor,
      source: 'baseCommit',
      ref: anchor,
      base: 'release/2.9.10',
    })
    // The fallback answers the base read; it does not pretend the checkout is
    // on the right branch, so the ordinary wrong-branch blocker still applies.
    assert.equal(blockerFor(gate, 'base-wrong-branch').code, 'base-wrong-branch')

    const after = readState(ctx.tower)
    assert.equal(after.base, 'release/2.9.10')
    assert.equal(after.baseCommit, anchor, 'resolving the base is a read and must not rewrite the anchor')
  } finally {
    removeTemp(ctx.root)
  }
})

test('#249: tower_merge still records the merged commit after the base branch is deleted', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-two-phase-deleted-base-merged-', { base: 'release/2.9.10' })
  try {
    const merged = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(merged.ok, true, JSON.stringify(merged))
    const anchor = readState(ctx.tower).baseCommit

    git(ctx.repo, ['branch', 'next'])
    git(ctx.repo, ['symbolic-ref', 'HEAD', 'refs/heads/next'])
    git(ctx.repo, ['update-ref', '-d', 'refs/heads/release/2.9.10'])

    const again = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(again.ok, true, JSON.stringify(again))
    assert.equal(again.alreadyMerged, true)
    assert.equal(again.mergedCommit, merged.mergedCommit)
    assert.equal(again.baseTip, anchor)
    assert.equal(again.baseSource.source, 'baseCommit')

    const state = readState(ctx.tower)
    assert.equal(state.missions[0].mergedCommit, merged.mergedCommit)
    assert.equal(state.baseCommit, anchor, 'the merge answer is a read and must not rewrite the anchor')
  } finally {
    removeTemp(ctx.root)
  }
})

test('#249: a legacy state without an anchor resolves through base and reanchor backfills it', async () => {
  const { root, repo } = seedRepo('dsh-tower-merge-two-phase-anchor-backfill-')
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  const tower = await Tower.open(repo)
  try {
    // tower_init is the only writer of the anchor; simulate a state written
    // before #249 by deleting both fields.
    await tower.init({ base: 'release/2.9.10' })
    const tip = git(repo, ['rev-parse', 'refs/heads/release/2.9.10'])
    const legacy = readState(tower)
    delete legacy.baseCommit
    delete legacy.baseTag
    fs.writeFileSync(tower.paths.state, `${JSON.stringify(legacy, null, 2)}\n`)

    await tower.plan({ missions: [{ title: 'Legacy base read', scope: ['src/**'], tasks: ['provision'] }] })
    const provisioned = await tower.provision({ missionId: 'M1', includeDirtyBase: false })
    assert.equal(provisioned.worktree.baseCommit, tip, 'the base branch still answers for a legacy state')
    assert.equal(readState(tower).baseCommit, undefined, 'provisioning reads the base, it never writes the anchor')

    await tower.mission({ id: 'M1', status: 'abandoned', note: 'legacy state fixture cleanup' })
    const reanchored = await tower.init({ base: 'release/2.9.10', reanchor: true })
    assert.equal(reanchored.reanchored, true, 'same-name reanchor backfills a missing anchor')
    const state = readState(tower)
    assert.equal(state.base, 'release/2.9.10')
    assert.equal(state.baseCommit, tip)
  } finally {
    removeTemp(root)
  }
})

test('#249: a missing branch and missing anchor print only runnable recovery steps', async () => {
  const { root, repo } = seedRepo('dsh-tower-merge-two-phase-anchor-gone-')
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  const tower = await Tower.open(repo)
  try {
    await tower.init({ base: 'release/2.9.10' })
    await tower.plan({ missions: [{ title: 'Anchor gone', scope: ['src/**'], tasks: ['provision'] }] })
    const lost = 'f'.repeat(40)
    const state = readState(tower)
    state.baseCommit = lost
    delete state.baseTag
    fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
    git(repo, ['update-ref', '-d', 'refs/heads/release/2.9.10'])

    await assert.rejects(
      () => tower.provision({ missionId: 'M1', includeDirtyBase: false }),
      (error) => {
        assert.equal(error.code, 'git-failed')
        assert.match(error.message, /base "release\/2\.9\.10" cannot be resolved/)
        assert.match(error.message, new RegExp(`recorded baseCommit ${lost}`))
        assert.match(error.message, /recorded baseTag \(none\)/)
        // #249 review p2-1: the printed route must recreate refs/heads/<base>
        // first. `tower_init` alone cannot run here — app/init.js refuses an
        // explicit base that is not a local branch — so it must never be the
        // first (or alternative) step after the whole chain failed.
        assert.match(error.message, new RegExp(`git branch release/2\\.9\\.10 ${lost}`))
        assert.match(error.message, /git fetch origin \+release\/2\.9\.10:refs\/remotes\/origin\/release\/2\.9\.10/)
        assert.match(error.message, /git branch release\/2\.9\.10 refs\/remotes\/origin\/release\/2\.9\.10/)
        assert.match(error.message, /then re-record the base: tower_init\(\{ base: "release\/2\.9\.10", reanchor: true \}\)/)
        assert.doesNotMatch(error.message, /or re-run tower_init/)
        assert.doesNotMatch(error.message, /git fetch origin release\/2\.9\.10\)/)
        // The reanchor advice comes after the steps that make it runnable.
        assert.ok(
          error.message.indexOf('tower_init(') > error.message.indexOf('git branch release/2.9.10'),
          'tower_init is only printed after a step that recreates the branch',
        )
        assert.doesNotMatch(error.message, /ambiguous argument/)
        return true
      },
    )
  } finally {
    removeTemp(root)
  }
})

// #249 review p2-3: with no explicit base a reanchor reads `tower.branch`; if
// that name stopped resolving, recordBaseAnchor returned nulls and the write
// path deleted a valid durable anchor. The refusal keeps the anchor.
test('#249: a reanchor without an explicit base never nulls a valid anchor', async () => {
  const { root, repo } = seedRepo('dsh-tower-merge-two-phase-reanchor-null-')
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  const tower = await Tower.open(repo)
  try {
    await tower.init({ base: 'release/2.9.10' })
    const anchor = readState(tower).baseCommit
    assert.match(anchor, /^[0-9a-f]{40}$/)
    // Release cleanup deletes the branch; no tag and no origin ref survive, so
    // the only durable name left is the anchor itself.
    git(repo, ['update-ref', '-d', 'refs/heads/release/2.9.10'])

    await assert.rejects(
      () => tower.init({ reanchor: true }),
      (error) => {
        assert.equal(error.code, 'git-failed')
        assert.match(error.message, /base "release\/2\.9\.10" does not resolve to a local branch or annotated tag/)
        assert.match(error.message, /recorded anchor is unchanged/)
        assert.match(error.message, new RegExp(`git branch release/2\\.9\\.10 ${anchor}`))
        assert.match(error.message, /tower_init\(\{ base: "release\/2\.9\.10", reanchor: true \}\)/)
        return true
      },
    )

    const state = readState(tower)
    assert.equal(state.base, 'release/2.9.10')
    assert.equal(state.baseCommit, anchor, 'a refused reanchor never drops the durable anchor')
    assert.equal(state.baseTag, undefined)
  } finally {
    removeTemp(root)
  }
})

test('#249: reanchor moves the base and its anchor and clears a stale tag', async () => {
  const { root, repo } = seedRepo('dsh-tower-merge-two-phase-reanchor-anchor-')
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  // An annotated tag of the same name is the second durable name the anchor
  // records; a lightweight tag is not (it is just another name for the commit).
  git(repo, ['tag', '-a', 'release/2.9.10', '-m', 'release 2.9.10'])
  const tower = await Tower.open(repo)
  try {
    await tower.init({ base: 'release/2.9.10' })
    const releaseTip = git(repo, ['rev-parse', 'refs/heads/release/2.9.10'])
    let state = readState(tower)
    assert.equal(state.baseCommit, releaseTip)
    assert.equal(state.baseTag, 'release/2.9.10')

    // Reanchor to a branch with no tag: the anchor commit and the name move
    // together and the stale tag is cleared instead of kept.
    git(repo, ['branch', 'second', 'refs/heads/release/2.9.10'])
    const moved = await tower.init({ base: 'second', reanchor: true })
    assert.equal(moved.reanchored, true)
    const secondTip = git(repo, ['rev-parse', 'refs/heads/second'])
    state = readState(tower)
    assert.equal(state.base, 'second')
    assert.equal(state.baseCommit, secondTip)
    assert.equal(state.baseTag, undefined)

    // Moving the branch and reanchoring again refreshes baseCommit.
    git(repo, ['checkout', 'second'])
    fs.writeFileSync(path.join(repo, 'second.txt'), 'second\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'advance second'])
    const advanced = await tower.init({ base: 'second', reanchor: true })
    assert.equal(advanced.reanchored, true)
    state = readState(tower)
    assert.equal(state.base, 'second')
    assert.equal(state.baseCommit, git(repo, ['rev-parse', 'refs/heads/second']))
    assert.equal(state.baseTag, undefined)
  } finally {
    removeTemp(root)
  }
})

/**
 * A build mission whose branch and base both moved after provisioning: neither
 * tip contains the other, so `tower_rebase` has real work to plan.
 */
async function divergedMission(prefix) {
  const { root, repo } = seedRepo(prefix)
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  const tower = await Tower.open(repo)
  await tower.init({ base: 'release/2.9.10' })
  const anchor = readState(tower).baseCommit
  await tower.plan({
    missions: [{ title: 'Rebase after cleanup', scope: ['src/**'], tasks: ['write file'] }],
  })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  const branch = provisioned.worktree.branch
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  // Advance the base after the fork so a rebase cannot be a fast-forward.
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'advance release'])
  await tower.mission({ id: 'M1', status: 'active' })
  return { root, repo, tower, wt, branch, anchor }
}

/** Delete the release branch after detaching HEAD at the same commit. */
function deleteReleaseBranch(repo, branch = 'release/2.9.10') {
  git(repo, ['branch', 'next'])
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/next'])
  git(repo, ['update-ref', '-d', `refs/heads/${branch}`])
}

/**
 * A completed mission whose P2 review no longer covers its moved tip, whose
 * branch was hand-landed into the release branch, and whose anchor was moved to
 * the landed tip by a reanchor — then release cleanup deletes the branch. This
 * is the record/unrecorded shape of #249: the durable anchor is the only base
 * that still answers, and it contains the branch.
 */
async function recordableMission(prefix) {
  const { root, repo } = seedRepo(prefix)
  // Review is what makes the record path apply: an exempt mission reconciles
  // automatically, which would hide the #249 observation entirely.
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  const tower = await Tower.open(repo)
  await tower.init({ base: 'release/2.9.10', towerAgentId: 'tower-agent' })
  await tower.plan({
    missions: [{ title: 'Landed record after cleanup', scope: ['src/**'], tasks: ['write file', 'commit'] }],
  })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  const branch = provisioned.worktree.branch
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-merge-two-phase'
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-merge-two-phase',
    role: 'worker',
    agentId,
    parentSessionId: 'session-two-phase',
    cwd: wt,
    branch,
  })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'reviewer-merge-two-phase',
    role: 'reviewer',
    agentId: 'reviewer-merge-two-phase',
    parentSessionId: 'session-two-phase',
    cwd: wt,
    branch,
    reviewCommit: git(wt, ['rev-parse', 'HEAD']),
  })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-merge-two-phase',
    status: 'p2-1items',
    merge: 'fix-then-merge',
    findings: [{ severity: 'p2', file: 'src/a.txt', line: 1, requirement: 'wording' }],
    decision: 'fix then merge',
  })
  // The tower resolves the finding itself: the reviewed tip falls behind.
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'fixed\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a: resolve the P2'])
  await tower.mission({ id: 'M1', status: 'completed', note: 'tower resolved the P2 by hand' })
  const tip = git(wt, ['rev-parse', 'HEAD'])
  // Hand-land the branch, then reanchor at the landed tip so the durable anchor
  // names the base after the merge before the branch name disappears.
  git(repo, ['merge', '--no-ff', '-m', 'land M1 by hand', branch])
  const landing = git(repo, ['rev-parse', 'HEAD'])
  await tower.init({ base: 'release/2.9.10', reanchor: true })
  assert.equal(readState(tower).baseCommit, landing)
  deleteReleaseBranch(repo)
  return { root, repo, tower, wt, branch, tip, landing }
}

// #249 — `tower_rebase` prepared with `git rev-parse <state.base>`; after
// release cleanup the call died with the ambiguous-argument text. The recorded
// anchor answers instead and the early result names the fallback step.
test('#249: tower_rebase resolves a deleted base branch through the recorded anchor', async () => {
  const ctx = await divergedMission('dsh-tower-rebase-deleted-base-')
  try {
    const anchor = readState(ctx.tower).baseCommit
    assert.equal(anchor, ctx.anchor)
    deleteReleaseBranch(ctx.repo)
    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.alreadyUpToDate, true)
    assert.equal(result.baseTip, anchor)
    assert.deepEqual(result.baseSource, {
      commit: anchor,
      source: 'baseCommit',
      ref: anchor,
      base: 'release/2.9.10',
    })
  } finally {
    removeTemp(ctx.root)
  }
})

// #249 — the branch can also disappear between prepare and act. Phase 2 used to
// re-read `prepared.base` with `git rev-parse`; that failure is now the ordinary
// stale-base diagnosis (the anchor no longer matches the prepared tip) rather
// than git's ambiguous-argument prose.
test('#249: a base branch deleted between rebase phases is reported as stale-base, not branch-missing', async () => {
  const ctx = await divergedMission('dsh-tower-rebase-deleted-between-')
  try {
    const realRevParse = ctx.tower.revParse.bind(ctx.tower)
    let deleted = false
    ctx.tower.revParse = async (cwd, ref) => {
      if (!deleted && ref === `refs/heads/${ctx.branch}`) {
        if (readState(ctx.tower).rebaseIntent) {
          deleteReleaseBranch(ctx.repo)
          deleted = true
        }
      }
      return realRevParse(cwd, ref)
    }
    await assert.rejects(
      () => ctx.tower.rebase({ missionId: 'M1', activity: {} }),
      (error) => {
        assert.equal(error.code, 'stale-base', String(error?.message))
        assert.match(error.message, /tips moved after preparation/)
        assert.doesNotMatch(error.message, /ambiguous argument/)
        return true
      },
    )
    assert.equal(deleted, true, 'the fixture must delete the branch in phase 2')
  } finally {
    removeTemp(ctx.root)
  }
})

// #249 — the "work shipped, record did not" diagnosis resolved the base with a
// bare `git rev-parse` inside a catch, so a deleted branch silently turned the
// diagnosis off. It must resolve through the anchor and name the fallback.
test('#249: an unrecorded landing is still diagnosed after the base branch is deleted', async () => {
  const ctx = await recordableMission('dsh-tower-merge-two-phase-unrecorded-deleted-')
  try {
    const anchor = readState(ctx.tower).baseCommit
    assert.equal(anchor, ctx.landing)
    const diagnosed = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(diagnosed.ok, false)
    const blocker = blockerFor(diagnosed, 'landed-unrecorded')
    assert.ok(blocker, JSON.stringify(diagnosed))
    assert.match(blocker.detail, /the work shipped/i)
    assert.deepEqual(diagnosed.baseSource, {
      commit: ctx.landing,
      source: 'baseCommit',
      ref: ctx.landing,
      base: 'release/2.9.10',
    })
    assert.equal(readState(ctx.tower).missions[0].status, 'completed')
  } finally {
    removeTemp(ctx.root)
  }
})

// #249 — `record` observed the base with a bare `git rev-parse` inside a catch;
// with the branch gone the observation was null and the record was skipped.
test('#249: tower_merge records a landed merge after the base branch is deleted', async () => {
  const ctx = await recordableMission('dsh-tower-merge-two-phase-record-deleted-')
  try {
    const recorded = await ctx.tower.merge({
      missionId: 'M1',
      activity: {},
      record: {
        reason: 'release cleanup deleted the branch after the hand merge',
        commits: [ctx.tip],
      },
    })
    assert.equal(recorded.ok, true, JSON.stringify(recorded))
    assert.equal(recorded.recorded, true)
    assert.equal(recorded.mergedCommit, ctx.landing)
    assert.deepEqual(recorded.baseSource, {
      commit: ctx.landing,
      source: 'baseCommit',
      ref: ctx.landing,
      base: 'release/2.9.10',
    })
    const state = readState(ctx.tower)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(state.missions[0].mergedCommit, ctx.landing)
    assert.equal(state.baseCommit, ctx.landing, 'recording reads the anchor and never rewrites it')
  } finally {
    removeTemp(ctx.root)
  }
})
