// #419: first-return reconciliation of merges that already landed in Git, and
// fail-closed pre-merge refusals when no merge commit exists. Real temporary
// repositories only; no runtime or adapter mocks. Run with:
//   node --test tests/merge-reconcile-landed.test.mjs
import './helpers/ptc-stub.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { validateState } from '../domain/state.js'
import { classifyMergeCommit } from '../domain/integration/merge.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function readActivity(tower) {
  if (!fs.existsSync(tower.paths.activity)) return []
  return fs.readFileSync(tower.paths.activity, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

async function reviewedMission(prefix) {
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

  const configFile = path.join(repo, '.git', 'dsh-tower', 'config.json')
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.writeFileSync(configFile, JSON.stringify({ review: { mode: 'required' } }))

  let tower
  try {
    tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({
      missions: [{ title: 'Merge reconcile landed', scope: ['src/**'], tasks: ['write file', 'commit'] }],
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
    const agentId = 'agent-merge-reconcile'
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-merge-reconcile',
      role: 'worker',
      agentId,
      parentSessionId: 'session-merge-reconcile',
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
      breakGlassReason: 'merge reconcile test has no independent reviewer',
    })
    return { root, repo, tower, wt, branch: provisioned.worktree.branch }
  } catch (error) {
    removeTemp(root)
    throw error
  }
}

test('#419 pure classification: verified landing records fresh, already-recorded is success without rewriting, and non-landed outcomes stay fail-closed', () => {
  const intent = { missionId: 'M1', baseTip: 'a'.repeat(40), branchTip: 'b'.repeat(40), gateTip: 'b'.repeat(40), startedAt: 1 }
  const recorded = { intent, intentRevision: 5 }
  const outcome = { kind: 'merged', newTip: 'c'.repeat(40), parents: ['a'.repeat(40), 'b'.repeat(40)] }
  const active = { revision: 5, mergeIntent: { ...intent } }
  const mission = { id: 'M1', status: 'completed', mergedCommit: null }

  assert.deepEqual(
    classifyMergeCommit({ state: active, mission, recorded, outcome }),
    { outcome: 'merged', intentActive: true, revisionChanged: false, reconciled: false, reconcile: 'normal' },
  )
  assert.deepEqual(
    classifyMergeCommit({ state: { ...active, revision: 6 }, mission, recorded, outcome }),
    { outcome: 'merged', intentActive: true, revisionChanged: true, reconciled: true, reconcile: 'record-fresh' },
  )
  assert.deepEqual(
    classifyMergeCommit({ state: { revision: 6, mergeIntent: null }, mission: { ...mission, status: 'merged', mergedCommit: 'c'.repeat(40) }, recorded, outcome }),
    { outcome: 'merged', intentActive: false, revisionChanged: true, reconciled: true, reconcile: 'already-recorded' },
  )
  assert.deepEqual(
    classifyMergeCommit({ state: { revision: 6, mergeIntent: null }, mission, recorded, outcome }),
    { outcome: 'merged', intentActive: false, revisionChanged: true, reconciled: false, reconcile: 'retry-landed' },
  )
  assert.deepEqual(
    classifyMergeCommit({ state: { revision: 6, mergeIntent: { ...intent } }, mission: { ...mission, status: 'merged', mergedCommit: 'd'.repeat(40) }, recorded, outcome }),
    { outcome: 'merged', intentActive: true, revisionChanged: true, reconciled: false, reconcile: 'retry-landed' },
  )
  const failed = { kind: 'merge-conflict', newTip: 'a'.repeat(40), parents: [] }
  assert.deepEqual(
    classifyMergeCommit({ state: { ...active, revision: 6 }, mission, recorded, outcome: failed }),
    { outcome: 'merge-conflict', intentActive: true, revisionChanged: true, reconciled: false, reconcile: 'blocked' },
  )
  const wrongShape = { kind: 'merged', newTip: 'c'.repeat(40), parents: ['x'.repeat(40), 'b'.repeat(40)] }
  assert.deepEqual(
    classifyMergeCommit({ state: { ...active, revision: 6 }, mission, recorded, outcome: wrongShape }),
    { outcome: 'merge-shape', intentActive: true, revisionChanged: true, reconciled: false, reconcile: 'blocked' },
  )
})

test('a state revision advanced after the merge commit landed is reconciled on the first call and preserves the concurrent write', async () => {
  const ctx = await reviewedMission('dsh-tower-m358-merge-bump-')
  try {
    const before = readState(ctx.tower)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const branchTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    const realGit = ctx.tower.git.bind(ctx.tower)
    let sawIntent = null
    let bumped = false
    ctx.tower.git = async (cwd, args, options) => {
      const output = await realGit(cwd, args, options)
      if (args[0] === 'merge' && args[1] === '--no-ff' && !bumped) {
        bumped = true
        // The merge intent and merge commit are already real; an independent
        // writer now advances the state revision before the final state write.
        sawIntent = readState(ctx.tower).mergeIntent
        const other = await Tower.open(ctx.repo)
        await other.mission({ id: 'M1', note: 'external update after merge landed' })
      }
      return output
    }

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(bumped, true)
    assert.ok(sawIntent, 'the real merge intent was recorded before Git ran')
    assert.equal(sawIntent.missionId, 'M1')
    assert.equal(sawIntent.baseTip, baseTip)
    assert.equal(sawIntent.branchTip, branchTip)

    const landedTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    assert.notEqual(landedTip, baseTip, 'the real --no-ff merge commit landed')
    assert.deepEqual(git(ctx.repo, ['rev-list', '--parents', '-n', '1', landedTip]).split(/\s+/).slice(1), [baseTip, branchTip])
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.mergedCommit, landedTip)
    assert.equal(result.baseTip, baseTip)
    assert.equal(result.branchTip, branchTip)
    assert.deepEqual(result.parents, [baseTip, branchTip])
    assert.equal(result.reconciled, true, 'the first call carries the reconciliation marker')
    assert.ok(Array.isArray(result.warnings) && result.warnings.some((line) => /recorded on the current state|revision advanced/i.test(line)), JSON.stringify(result.warnings))

    const after = readState(ctx.tower)
    validateState(after, ctx.tower.paths.state)
    assert.ok(after.revision > before.revision)
    assert.equal(after.mergeIntent ?? null, null, 'the consumed intent is cleared')
    const mission = after.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'merged')
    assert.equal(mission.mergedCommit, landedTip)
    assert.ok(mission.notes.includes('external update after merge landed'), 'the concurrent writer update survives the landing record')
    assert.ok(readActivity(ctx.tower).some((row) => row.type === 'merge' && row.missionId === 'M1' && row.text.includes(landedTip.slice(0, 7))), 'one merge activity row is appended')

    const again = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(again.ok, true, JSON.stringify(again))
    assert.equal(again.alreadyMerged, true)
    assert.equal(again.mergedCommit, landedTip)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), landedTip, 'a second call never creates another merge commit')
    assert.equal(readState(ctx.tower).revision, after.revision, 'the already-merged answer is a pure read')
  } finally {
    removeTemp(ctx.root)
  }
})

test('when the retained intent no longer matches a landed merge, the first call reports mergeLanded, the commit and the exact reconcile call; that call recovers without a second merge', async () => {
  const ctx = await reviewedMission('dsh-tower-m358-merge-retry-')
  try {
    const before = readState(ctx.tower)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const branchTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    const realGit = ctx.tower.git.bind(ctx.tower)
    let crashed = false
    ctx.tower.git = async (cwd, args, options) => {
      const output = await realGit(cwd, args, options)
      if (args[0] === 'merge' && args[1] === '--no-ff' && !crashed) {
        crashed = true
        // Simulate another actor clearing the intent and crashing before it
        // could record the mission as merged. The Git commit is already real.
        const other = await Tower.open(ctx.repo)
        await other.withStateLock(async (_paths, held) => {
          const state = await other.load()
          delete state.mergeIntent
          state.revision += 1
          state.updatedAt = Date.now()
          await other.writeState(state, held)
        })
      }
      return output
    }

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    const landedTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    assert.equal(crashed, true)
    assert.notEqual(landedTip, baseTip, 'the merge commit exists even though recording lost its intent')
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.mergeLanded, true)
    assert.equal(result.mergedCommit, landedTip)
    assert.equal(result.landedCommit, landedTip)
    assert.equal(result.newTip, landedTip)
    assert.equal(result.baseTip, baseTip)
    assert.equal(result.branchTip, branchTip)
    assert.equal(typeof result.reconcile, 'string')
    assert.ok(result.reconcile.includes('tower_merge({ missionId: "M1" })'), result.reconcile)
    const blocker = (result.blockers ?? []).find((entry) => entry.code === 'stale-base')
    assert.ok(blocker, JSON.stringify(result))
    assert.ok(blocker.detail.includes(landedTip.slice(0, 12)), blocker.detail)
    assert.ok(blocker.detail.includes('tower_merge({ missionId: "M1" })'), blocker.detail)
    assert.equal(blocker.details?.mergeLanded, true)
    assert.equal(blocker.details?.mergedCommit, landedTip)
    assert.equal(blocker.details?.landedCommit, landedTip)
    assert.equal(blocker.details?.reconcile, result.reconcile)
    assert.equal(blocker.details?.baseTip, baseTip)
    assert.equal(blocker.details?.branchTip, branchTip)
    const unrecorded = readState(ctx.tower)
    validateState(unrecorded, ctx.tower.paths.state)
    assert.ok(unrecorded.revision > before.revision)
    assert.equal(unrecorded.missions.find((entry) => entry.id === 'M1').status, 'completed', 'the retryable error never pretends the mission record landed')
    assert.equal(unrecorded.mergeIntent ?? null, null)

    // The exact reconcile call named by the error recovers on the first retry,
    // records the already-landed commit and never merges it a second time.
    const recovered = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(recovered.ok, true, JSON.stringify(recovered))
    assert.equal(recovered.reconciled, true)
    assert.equal(recovered.alreadyLanded, true)
    assert.equal(recovered.mergedCommit, landedTip)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), landedTip, 'no second merge commit was created')
    const recorded = readState(ctx.tower)
    validateState(recorded, ctx.tower.paths.state)
    assert.equal(recorded.mergeIntent ?? null, null)
    const mission = recorded.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'merged')
    assert.equal(mission.mergedCommit, landedTip)
  } finally {
    removeTemp(ctx.root)
  }
})

test('an unrelated branch move still refuses before Git runs and writes no merge intent or merged record', async () => {
  const ctx = await reviewedMission('dsh-tower-m358-merge-stale-branch-')
  try {
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const reviewedTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    // The reviewed branch moves outside Tower after the clean review.
    fs.writeFileSync(path.join(ctx.wt, 'src', 'after-review.txt'), 'moved\n')
    git(ctx.wt, ['add', '-A'])
    git(ctx.wt, ['commit', '-m', 'branch moved after review'])
    const movedTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    assert.notEqual(movedTip, reviewedTip)

    const gitCalls = []
    const realGit = ctx.tower.git.bind(ctx.tower)
    ctx.tower.git = async (cwd, args, options) => {
      gitCalls.push([...args])
      return realGit(cwd, args, options)
    }

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.mergedCommit ?? null, null)
    assert.equal(result.mergeLanded ?? false, false)
    const codes = (result.blockers ?? []).map((entry) => entry.code)
    assert.ok(codes.includes('tip-moved') || codes.includes('stale-base') || codes.includes('not-clean'), JSON.stringify(codes))
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), baseTip, 'HEAD is still the base tip; nothing merged')
    assert.equal(gitCalls.some((args) => args[0] === 'merge'), false, 'the refusal happens before any git merge command')
    const state = readState(ctx.tower)
    validateState(state, ctx.tower.paths.state)
    assert.equal(state.mergeIntent ?? null, null, 'a pre-merge refusal records no intent')
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'completed')
    assert.equal(mission.mergedCommit ?? null, null)
  } finally {
    removeTemp(ctx.root)
  }
})

test('a merge that created no commit and lost the revision race still refuses with stale-base and never reports success', async () => {
  const ctx = await reviewedMission('dsh-tower-m358-merge-hook-race-')
  try {
    const headBefore = git(ctx.repo, ['rev-parse', 'HEAD'])
    const hooks = path.join(ctx.repo, '.git', 'hooks')
    fs.mkdirSync(hooks, { recursive: true })
    const hook = path.join(hooks, 'pre-merge-commit')
    fs.writeFileSync(hook, '#!/bin/sh\necho "pre-merge hook failure" >&2\nexit 1\n')
    try {
      fs.chmodSync(hook, 0o755)
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }
    const realGit = ctx.tower.git.bind(ctx.tower)
    let bumped = false
    ctx.tower.git = async (cwd, args, options) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        try {
          return await realGit(cwd, args, options)
        } finally {
          if (!bumped) {
            bumped = true
            const other = await Tower.open(ctx.repo)
            await other.mission({ id: 'M1', note: 'external bump during failed merge' })
          }
        }
      }
      return realGit(cwd, args, options)
    }

    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(bumped, true)
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.mergeLanded ?? false, false)
    assert.equal(result.mergedCommit ?? null, null)
    assert.equal(result.blockers[0].code, 'stale-base')
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), headBefore, 'the failed merge created no commit')
    assert.equal(fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD')), false)
    const state = readState(ctx.tower)
    validateState(state, ctx.tower.paths.state)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'completed', 'no false merged record')
    assert.equal(mission.mergedCommit ?? null, null)
    assert.ok(mission.notes.includes('external bump during failed merge'), 'the concurrent writer update survives')
    assert.equal(state.mergeIntent.missionId, 'M1', 'the intent of the failed merge is retained for the next reconcile')
  } finally {
    removeTemp(ctx.root)
  }
})
