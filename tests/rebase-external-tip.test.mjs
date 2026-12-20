import './helpers/ptc-stub.mjs'
// #311: tower_rebase must judge the branch by its *real* tip and record what
// it saw. A branch moved outside Tower (a hand rebase, a cherry-pick, a reset)
// used to be answered with `alreadyUpToDate` from the stale recorded tip; these
// tests pin the three facts-based outcomes: externalTip (with both shas),
// adoptTip (one write, then a real comparison) and the conflict record
// (paths + base/ours/theirs, finishable through continue or abort).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { rebaseWaived } from '../domain/gate.js'
import { rebaseVanished } from '../domain/integration/rebase.js'

const HEX = /^[0-9a-f]{40}$/
const CONFLICT_NOTE = /rebase conflict onto/

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** Run a git command that is expected to fail and return its combined output. */
function failingGit(cwd, args) {
  try {
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    return `${String(error.stdout ?? '')}${String(error.stderr ?? '')}`
  }
  throw new Error(`expected git ${args.join(' ')} to fail`)
}

/** The blob id of one content string, for asserting the three stage shas. */
function blob(cwd, content) {
  return execFileSync('git', ['hash-object', '--stdin'], {
    cwd,
    input: content,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim()
}

/**
 * Seed a repository whose base already carries src/a.txt, so a later change on
 * both sides is a modify/modify conflict with all three stages present.
 */
function seed(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/** One mission whose branch changes src/a.txt from the seeded content. */
async function missionFixture(prefix, { reviewed = false } = {}) {
  const { root, repo } = seed(prefix)
  const tower = await Tower.open(repo)
  await tower.init({})
  await tower.plan({ missions: [{ title: 'External tip', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  const branch = provisioned.worktree.branch
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  if (!reviewed) return { root, repo, tower, wt, branch }

  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-worker-rebase-external'
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId,
    parentSessionId: 'session-rebase-external',
    cwd: wt,
    branch,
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
    breakGlassReason: 'rebase external-tip test has no independent reviewer',
  })
  return { root, repo, tower, wt, branch }
}

/** Advance the base with a non-conflicting file so a rebase is possible. */
function advanceBase(repo) {
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'base-only.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'advance base'])
}

/** Advance the base with a conflicting change to the mission's file. */
function conflictingBase(repo) {
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'conflicting\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'conflicting base change'])
}

/** Start a rebase by hand and leave it at the conflict (as an operator would). */
function startHandRebase(wt, baseTip) {
  const output = failingGit(wt, ['rebase', baseTip])
  assert.match(output, /CONFLICT|conflict/i, output)
}

/** Resolve the conflicting file and finish the hand rebase outside Tower. */
function finishHandRebase(wt, content = 'resolved\n') {
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), content)
  git(wt, ['add', 'src/a.txt'])
  git(wt, ['-c', 'core.editor=true', 'rebase', '--continue'])
}

test('a branch moved outside tower answers externalTip with both shas, never alreadyUpToDate', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-external-', { reviewed: true })
  try {
    const reviewedTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    const state = await ctx.tower.load()
    assert.equal(state.reviews.at(-1).reviewedCommit, reviewedTip)
    advanceBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    // The operator rebases by hand, outside Tower: the recorded tip is stale.
    git(ctx.wt, ['rebase', baseTip])
    const actualTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    assert.notEqual(actualTip, reviewedTip)

    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'externalTip')
    assert.equal(result.externalTip, true)
    assert.equal(result.recordedTip, reviewedTip)
    assert.equal(result.recordedBase, null)
    assert.equal(result.actualTip, actualTip)
    assert.equal(result.actualMergeBase, baseTip)
    assert.equal(result.baseTip, baseTip)
    assert.equal('alreadyUpToDate' in result, false, 'a stale record is never alreadyUpToDate')
    assert.match(result.hint, /adoptTip/)
    assert.equal((await ctx.tower.load()).missions[0].status, 'completed', 'reporting must not change status')
  } finally {
    removeTemp(ctx.root)
  }
})

test('adoptTip re-records the real tip and the next call compares for real', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-adopt-', { reviewed: true })
  try {
    const reviewedTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    advanceBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    git(ctx.wt, ['rebase', baseTip])
    const actualTip = git(ctx.wt, ['rev-parse', 'HEAD'])

    const adopted = await ctx.tower.rebase({ missionId: 'M1', adoptTip: true, activity: {} })
    assert.equal(adopted.ok, true)
    assert.equal(adopted.status, 'adopted')
    assert.equal(adopted.adopted, true)
    assert.equal(adopted.recordedTip, reviewedTip)
    assert.equal(adopted.actualTip, actualTip)
    assert.equal(adopted.newTip, actualTip)
    assert.equal(adopted.baseTip, baseTip)

    let state = await ctx.tower.load()
    assert.equal(state.missions[0].rebase.oldTip, reviewedTip)
    assert.equal(state.missions[0].rebase.newTip, actualTip)
    assert.equal(state.missions[0].rebase.baseTip, baseTip)
    assert.equal(state.missions[0].rebase.conflict ?? null, null)
    // The waiver now binds the tip the operator actually left behind.
    assert.equal(ctx.tower.rebaseWaived(state.missions[0], state.reviews.at(-1)), true)

    const second = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(second.ok, true)
    assert.equal(second.alreadyUpToDate, true)
    assert.equal(second.recordedTip, actualTip)
    assert.equal(second.actualTip, actualTip)
    assert.equal('externalTip' in second, false)

    // externalTip:true is the read-only form: it reports the agreement and
    // never rebases.
    const inspected = await ctx.tower.rebase({ missionId: 'M1', externalTip: true, activity: {} })
    assert.equal(inspected.status, 'externalTip')
    assert.equal(inspected.externalTip, false)
    assert.equal(inspected.alreadyUpToDate, true)
    assert.equal(inspected.actualTip, actualTip)
    assert.equal(git(ctx.wt, ['rev-parse', 'HEAD']), actualTip)
  } finally {
    removeTemp(ctx.root)
  }
})

test('a clean rebase keeps the re-review waiver and only a truly equal tip answers alreadyUpToDate', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-clean-', { reviewed: true })
  try {
    const oldTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    advanceBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])

    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal(result.alreadyUpToDate ?? false, false)
    assert.equal(result.reviewWaived, true)
    assert.equal(result.oldTip, oldTip)
    assert.equal(result.baseTip, baseTip)
    const newTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    assert.equal(result.newTip, newTip)
    assert.notEqual(newTip, oldTip)

    const state = await ctx.tower.load()
    assert.equal(state.missions[0].rebase.oldTip, oldTip)
    assert.equal(state.missions[0].rebase.newTip, newTip)
    assert.equal(state.missions[0].rebase.conflict ?? null, null)
    assert.equal(ctx.tower.rebaseWaived(state.missions[0], state.reviews.at(-1)), true)

    // Only now — the recorded tip really is the branch tip and the base is
    // contained — is the answer alreadyUpToDate.
    const second = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(second.ok, true)
    assert.equal(second.alreadyUpToDate, true)
    assert.equal(second.oldTip, newTip)
    assert.equal(git(ctx.wt, ['rev-parse', 'HEAD']), newTip)
  } finally {
    removeTemp(ctx.root)
  }
})

test('a conflicting rebase reports the paths and the base/ours/theirs shas', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-conflict-facts-')
  try {
    conflictingBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const oldTip = git(ctx.wt, ['rev-parse', 'HEAD'])

    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, false)
    assert.equal(result.status, 'conflict')
    assert.deepEqual(result.conflict.paths, ['src/a.txt'])
    // Stage 1 is the seeded blob, stage 2 the base side, stage 3 the branch
    // side of the replay (git's own ours/theirs during a rebase).
    assert.equal(result.conflict.base, blob(ctx.repo, 'seed\n'))
    assert.equal(result.conflict.ours, blob(ctx.repo, 'conflicting\n'))
    assert.equal(result.conflict.theirs, blob(ctx.wt, 'a\n'))
    assert.match(result.conflict.base, HEX)
    assert.match(result.conflict.ours, HEX)
    assert.match(result.conflict.theirs, HEX)

    assert.equal(result.oldTip, oldTip)
    assert.equal(result.baseTip, baseTip)
    assert.match(result.hint, /continue: true/)
    assert.match(result.hint, /abort: true/)
    const blocker = result.blockers[0]
    assert.equal(blocker.code, 'rebase-conflict')
    assert.deepEqual(blocker.details.paths, ['src/a.txt'])
    assert.equal(blocker.details.base, result.conflict.base)
    assert.equal(blocker.details.ours, result.conflict.ours)
    assert.equal(blocker.details.theirs, result.conflict.theirs)

    const state = await ctx.tower.load()
    assert.equal(state.rebaseIntent ?? null, null)
    assert.equal(state.missions[0].status, 'blocked')
    assert.match(state.missions[0].blockers.at(-1), CONFLICT_NOTE)
    assert.equal(state.missions[0].rebase.newTip, null)
    assert.deepEqual(state.missions[0].rebase.conflict.paths, ['src/a.txt'])
    assert.equal(state.missions[0].rebase.conflict.base, result.conflict.base)
    assert.equal(git(ctx.wt, ['status', '--porcelain']), '', 'the tower-initiated conflict is aborted cleanly')
  } finally {
    removeTemp(ctx.root)
  }
})

test('continue finishes a conflicted rebase the operator resolved', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-continue-')
  try {
    conflictingBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const conflict = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(conflict.status, 'conflict')

    // The operator starts the rebase by hand and asks tower to finish it.
    startHandRebase(ctx.wt, baseTip)
    const further = await ctx.tower.rebase({ missionId: 'M1', continue: true, activity: {} })
    assert.equal(further.ok, false)
    assert.equal(further.status, 'conflict')
    assert.deepEqual(further.conflict.paths, ['src/a.txt'])
    assert.match(further.conflict.ours, HEX)
    assert.match(further.conflict.theirs, HEX)
    assert.deepEqual(further.blockers[0].details.paths, ['src/a.txt'])

    finishHandRebase(ctx.wt)
    const continued = await ctx.tower.rebase({ missionId: 'M1', continue: true, activity: {} })
    assert.equal(continued.ok, true)
    assert.equal(continued.status, 'continued')
    assert.equal(continued.continued, true)
    assert.equal(continued.oldTip, conflict.oldTip)
    assert.equal(continued.baseTip, baseTip)
    const newTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    assert.equal(continued.newTip, newTip)
    assert.equal(continued.reviewWaived, false, 'the fixture has no review to waive')

    const state = await ctx.tower.load()
    assert.equal(state.missions[0].rebase.newTip, newTip)
    assert.equal(state.missions[0].rebase.oldTip, conflict.oldTip)
    assert.equal(state.missions[0].rebase.conflict ?? null, null)
    assert.equal(state.missions[0].status, 'active')
    assert.equal(git(ctx.wt, ['status', '--porcelain']), '')
    assert.equal(git(ctx.wt, ['rev-parse', '--abbrev-ref', 'HEAD']), ctx.branch)
  } finally {
    removeTemp(ctx.root)
  }
})

test('continue refuses when nothing was recorded and no rebase is in progress', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-continue-refused-')
  try {
    await assert.rejects(
      () => ctx.tower.rebase({ missionId: 'M1', continue: true, activity: {} }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.match(error.message, /no recorded rebase conflict to continue/)
        return true
      },
    )
    assert.equal((await ctx.tower.load()).missions[0].rebase ?? null, null)
  } finally {
    removeTemp(ctx.root)
  }
})

test('abort restores the pre-rebase tip and clears the conflict record and blocker', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-abort-')
  try {
    conflictingBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const conflict = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(conflict.status, 'conflict')
    const oldTip = conflict.oldTip
    startHandRebase(ctx.wt, baseTip)

    const aborted = await ctx.tower.rebase({ missionId: 'M1', abort: true, activity: {} })
    assert.equal(aborted.ok, true)
    assert.equal(aborted.status, 'aborted')
    assert.equal(aborted.aborted, true)
    assert.equal(aborted.tip, oldTip)
    assert.equal(aborted.newTip, oldTip)
    assert.equal(aborted.oldTip, oldTip)
    assert.equal(aborted.baseTip, baseTip)
    assert.equal(aborted.clearedConflictBlocker, true)

    const state = await ctx.tower.load()
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].rebase.conflict ?? null, null)
    assert.match(state.missions[0].rebase.baseTip, HEX)
    assert.equal(git(ctx.wt, ['rev-parse', 'HEAD']), oldTip)
    assert.equal(git(ctx.wt, ['status', '--porcelain']), '')
    assert.equal(git(ctx.wt, ['rev-parse', '--abbrev-ref', 'HEAD']), ctx.branch)
  } finally {
    removeTemp(ctx.root)
  }
})

test('the M222 shape: a blocked mission with no record reports externalTip with null recorded facts', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-m222-')
  try {
    conflictingBase(ctx.repo)
    const conflict = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(conflict.status, 'conflict')
    // M222 had no mission.rebase at all (the conflict was recorded by hand and
    // the branch was hand-rebased while the mission stayed blocked).
    await ctx.tower.withStateLock(async (_paths, held) => {
      const state = await ctx.tower.load()
      const mission = state.missions.find((entry) => entry.id === 'M1')
      delete mission.rebase
      state.revision += 1
      state.updatedAt = Date.now()
      await ctx.tower.writeState(state, held)
    })
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    startHandRebase(ctx.wt, baseTip)
    finishHandRebase(ctx.wt)
    const actualTip = git(ctx.wt, ['rev-parse', 'HEAD'])

    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'externalTip')
    assert.equal(result.externalTip, true)
    assert.equal(result.recordedTip, null)
    assert.equal(result.recordedBase, null)
    assert.equal(result.actualTip, actualTip)
    assert.equal(result.actualMergeBase, baseTip)
    assert.equal('alreadyUpToDate' in result, false)

    // adoptTip clears the abandoned conflict blocker exactly once.
    const adopted = await ctx.tower.rebase({ missionId: 'M1', adoptTip: true, activity: {} })
    assert.equal(adopted.status, 'adopted')
    assert.equal(adopted.clearedConflictBlocker, true)
    assert.equal(adopted.oldTip, actualTip, 'no recorded tip means the real tip is the old tip')
    const state = await ctx.tower.load()
    assert.equal(state.missions[0].status, 'active')
    assert.equal((state.missions[0].blockers ?? []).some((entry) => CONFLICT_NOTE.test(entry)), false)
    const again = await ctx.tower.rebase({ missionId: 'M1', adoptTip: true, activity: {} })
    assert.equal(again.clearedConflictBlocker, false)
  } finally {
    removeTemp(ctx.root)
  }
})


test('#311 R274: a conflict-resolved rebase never waives re-review', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-continue-waiver-', { reviewed: true })
  try {
    conflictingBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const conflict = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(conflict.status, 'conflict')
    startHandRebase(ctx.wt, baseTip)
    finishHandRebase(ctx.wt)

    const continued = await ctx.tower.rebase({ missionId: 'M1', continue: true, activity: {} })
    assert.equal(continued.status, 'continued')
    assert.equal(continued.reviewWaived, false, 'a hand-resolved replay changed code after the review')

    const state = await ctx.tower.load()
    const mission = state.missions[0]
    assert.equal(mission.rebase.conflictResolved, true)
    const review = state.reviews.filter((row) => row.missionId === 'M1').at(-1)
    assert.equal(review.reviewedCommit, conflict.oldTip)
    assert.equal(rebaseWaived(mission, review), false, 'the stale-tip gate still demands a new review')
    assert.match(mission.notes.at(-1), /a new review is required/)
    assert.doesNotMatch(mission.notes.at(-1), /conflict-free/)
  } finally {
    removeTemp(ctx.root)
  }
})

test('#311 R274: a record the branch merely advanced past rebases instead of reporting externalTip', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-diverged-', { reviewed: true })
  try {
    const recordedTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(ctx.wt, 'src', 'b.txt'), 'advanced\n')
    git(ctx.wt, ['add', '-A'])
    git(ctx.wt, ['commit', '-m', 'advance the branch'])
    advanceBase(ctx.repo)

    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal('externalTip' in result, false, 'a proper advance is not an outside move')
    assert.notEqual(result.newTip, recordedTip, 'the branch was really rebased')
  } finally {
    removeTemp(ctx.root)
  }
})

test('#311 R274: a continue whose rebase vanished is refused instead of recording an empty conflict', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-continue-vanished-')
  try {
    conflictingBase(ctx.repo)
    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const conflict = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(conflict.status, 'conflict')
    startHandRebase(ctx.wt, baseTip)
    const gitDir = git(ctx.wt, ['rev-parse', '--absolute-git-dir'])
    for (const name of ['rebase-merge', 'rebase-apply']) {
      fs.rmSync(path.join(gitDir, name), { recursive: true, force: true })
    }
    assert.equal(git(ctx.wt, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD', 'HEAD stays detached')

    await assert.rejects(
      () => ctx.tower.rebase({ missionId: 'M1', continue: true, activity: {} }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.match(error.message, /has not moved/)
        return true
      },
    )
    const state = await ctx.tower.load()
    assert.equal(state.missions[0].rebase.newTip, null, 'no empty conflict was recorded')
    assert.deepEqual(state.missions[0].rebase.conflict.paths, ['src/a.txt'])
  } finally {
    removeTemp(ctx.root)
  }
})

test('#311 R274: the vanished-rebase predicate accepts both git spellings', () => {
  assert.equal(rebaseVanished('fatal: no rebase in progress'), true)
  assert.equal(rebaseVanished('fatal: No rebase in progress?'), true)
  assert.equal(rebaseVanished('error: could not apply abc123; CONFLICT (content): merge conflict in src/a.txt'), false)
})

test('#311 R275: a proper-ancestor record with the base contained reports externalTip, never alreadyUpToDate', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-advanced-contained-', { reviewed: true })
  try {
    const recordedTip = git(ctx.wt, ['rev-parse', 'HEAD'])
    fs.writeFileSync(path.join(ctx.wt, 'src', 'b.txt'), 'advanced\n')
    git(ctx.wt, ['add', '-A'])
    git(ctx.wt, ['commit', '-m', 'advance the branch'])
    const advancedTip = git(ctx.wt, ['rev-parse', 'HEAD'])

    const result = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal(result.status, 'externalTip')
    assert.equal(result.externalTip, true)
    assert.equal(result.needsRebase, false, 'the base is already contained')
    assert.equal('alreadyUpToDate' in result, false, 'an advanced tip is still an outside move')
    assert.equal(result.recordedTip, recordedTip)
    assert.equal(result.actualTip, advancedTip)
    assert.match(result.hint, /adoptTip/)
  } finally {
    removeTemp(ctx.root)
  }
})
test('two modes in one call are refused as invalid-argument', async () => {
  const ctx = await missionFixture('dsh-tower-rebase-modes-')
  try {
    for (const [first, second] of [
      ['adoptTip', 'abort'],
      ['externalTip', 'continue'],
      ['continue', 'abort'],
    ]) {
      await assert.rejects(
        () => ctx.tower.rebase({ missionId: 'M1', [first]: true, [second]: true, activity: {} }),
        (error) => {
          assert.equal(error.code, 'invalid-argument')
          assert.match(error.message, /mutually exclusive/)
          return true
        },
      )
    }
    assert.equal((await ctx.tower.load()).missions[0].rebase ?? null, null)
  } finally {
    removeTemp(ctx.root)
  }
})
