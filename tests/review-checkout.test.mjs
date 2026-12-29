import './helpers/ptc-stub.mjs'
// #149 W3: a review is a read of a commit, not of a mutable worktree.
//
// A reviewer is spawned into a disposable detached checkout at the mission
// branch tip, the roster row records that commit, and the verdict is stamped
// with it. The checkout is removed when the verdict lands; a checkout that moved
// after it was recorded is refused instead of silently reviewed.
//
// Run with: node --test tests/review-checkout.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { reapStalledReservations, STALLED_RESERVATION_GRACE_MS } from '../app/roster.js'
import { beginAttempt } from '../app/attempts.js'
import { recordActivationRequest } from '../app/activation-request.js'
import { precheckWorkerOwnership } from '../app/spawn-prechecks.js'
import { runAdoptView } from '../tools/views/adopt.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'

/**
 * Test-only age for a reservation: the shell of a dispatch that never returned
 * ages in real time; tests backdate `reservedAt` instead of waiting. The window
 * itself is owned by `STALLED_RESERVATION_GRACE_MS`.
 */
const STALE_MS = STALLED_RESERVATION_GRACE_MS + 60_000

/** Backdate a reservation the way a dispatch that failed ages. */
async function ageReservation(tower, name, ageMs = STALE_MS) {
  const state = await tower.load()
  const row = (state.roster ?? []).find((entry) => entry.name === name)
  assert.ok(row, `reservation ${name} must exist before it can age`)
  row.reservedAt = Date.now() - ageMs
  fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seed(prefix = 'dsh-tower-review-checkout-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  // Deterministic fixture bytes on every platform (Windows defaults to CRLF).
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/** A completed mission with a real branch and one commit. */
async function completedMission(prefix, config = null) {
  const { root, repo } = seed(prefix)
  if (config) {
    const file = path.join(repo, '.git', 'dsh-tower', 'config.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(config))
  }
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Review evidence', scope: ['src/**'], tasks: ['write file'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId: 'agent-worker',
    parentSessionId: 'parent-1',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'done' })
  return { root, tower, wt, branch: provisioned.worktree.branch }
}

function reviewerInput(overrides = {}) {
  return {
    missionId: 'M1',
    agentId: 'agent-review',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'reviewed the recorded commit',
    ...overrides,
  }
}

/** The real adopt view body with its composition-root deps stubbed. */
function adopt(tower, repo) {
  const ctx = {
    get: (name) => (name === 'subagents' ? { listDescendants: async () => [] } : undefined),
  }
  const deps = {
    openTower: async () => tower,
    actorFor: async () => ({ name: 'tower', id: 'tower-agent', role: 'tower' }),
    requireTowerActor: () => {},
  }
  return runAdoptView(ctx, { [RESOLVED_REPO_ROOT]: repo }, { agent: { id: 'tower-agent' } }, deps)
}

test('a reviewer verdict is stamped with the recorded commit and the checkout is disposable', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-checkout-stamp-', {
    review: { mode: 'required' },
  })
  try {
    const tip = await tower.branchTip(await tower.load().then((state) => state.missions[0]))
    const review = await tower.provisionReviewCheckout({ missionId: 'M1', name: 'reviewer-a' })
    assert.equal(review.commit, tip)
    assert.equal(git(review.path, ['rev-parse', 'HEAD']), tip)
    assert.equal(git(review.path, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD', 'the checkout is detached')

    await tower.recordSpawn({
      missionId: 'M1',
      name: 'reviewer-a',
      role: 'reviewer',
      agentId: 'agent-review',
      parentSessionId: 'parent-review',
      cwd: review.path,
      branch,
      reviewCommit: tip,
      reviewCheckout: review.path,
    })

    // The reviewer's diff surface shows the recorded commit even after the
    // branch moves underneath it.
    fs.writeFileSync(path.join(wt, 'src', 'b.txt'), 'b\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 b after the reviewer was spawned'])
    const movedTip = await tower.branchTip((await tower.load()).missions[0])
    assert.notEqual(movedTip, tip)
    const diff = await tower.diff({ missionId: 'M1', actor: { role: 'reviewer', agentId: 'agent-review' } })
    assert.equal(diff.branchTip, tip)
    assert.equal(diff.reviewedCommit, tip)
    assert.ok(diff.files.some((entry) => entry.includes('src/a.txt')))
    assert.ok(!diff.files.some((entry) => entry.includes('src/b.txt')))

    const verdict = await tower.submitReview(reviewerInput())
    assert.equal(verdict.review.reviewedCommit, tip, 'the verdict is stamped with the recorded commit, not the moved tip')

    const state = await tower.load()
    const row = state.roster.find((entry) => entry.name === 'reviewer-a')
    assert.equal(row.reviewCommit, tip, 'the commit stamp is evidence and stays')
    assert.equal(row.reviewCheckout, undefined, 'the checkout path is cleared once it is removed')
    assert.equal(fs.existsSync(review.path), false, 'the checkout is removed after the verdict')
    assert.ok(
      !git(tower.root, ['worktree', 'list', '--porcelain']).includes(review.path),
      'the checkout is no longer a registered worktree',
    )

    // The existing tip-moved blocker reports the drift at merge time.
    const gate = await tower.evaluateGate({ missionId: 'M1' })
    assert.ok(gate.blockers.some((blocker) => blocker.code === 'tip-moved'), JSON.stringify(gate.blockers))
  } finally {
    removeTemp(root)
  }
})

test('a checkout that moved after it was recorded is refused', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-checkout-moved-')
  try {
    const review = await tower.provisionReviewCheckout({ missionId: 'M1', name: 'reviewer-a' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'reviewer-a',
      role: 'reviewer',
      agentId: 'agent-review',
      parentSessionId: 'parent-review',
      cwd: review.path,
      branch,
      reviewCommit: review.commit,
      reviewCheckout: review.path,
    })
    git(review.path, ['commit', '--allow-empty', '-m', 'drifted checkout'])
    await assert.rejects(
      () => tower.submitReview(reviewerInput()),
      (error) => {
        assert.match(error.message, /checkout is at/)
        assert.match(error.message, /recorded review commit/)
        assert.match(error.message, /spawn a fresh reviewer/)
        return true
      },
    )
    assert.equal((await tower.load()).reviews?.length ?? 0, 0)
  } finally {
    removeTemp(root)
  }
})

test('P2-1: reaping a stalled reviewer reservation removes its detached checkout', async () => {
  const { root, tower, branch } = await completedMission('dsh-tower-review-checkout-reap-')
  try {
    const review = await tower.provisionReviewCheckout({ missionId: 'M1', name: 'reviewer-a' })
    await tower.reserveRoster({
      missionId: 'M1',
      name: 'reviewer-a',
      role: 'reviewer',
      parentSessionId: 'parent-review',
      cwd: review.path,
      branch,
      reviewCommit: review.commit,
      reviewCheckout: review.path,
    })
    assert.equal(fs.existsSync(review.path), true)

    await ageReservation(tower, 'reviewer-a')
    const result = await reapStalledReservations(tower)
    assert.deepEqual(result.reaped.map((entry) => entry.name), ['reviewer-a'])
    assert.deepEqual(result.unreaped, [])

    // The row was the only record of the detached checkout's path, so deleting
    // it without removing the checkout leaked a live worktree registration.
    assert.equal(fs.existsSync(review.path), false, 'the detached checkout must not outlive its row')
    assert.ok(
      !git(tower.root, ['worktree', 'list', '--porcelain']).includes(review.path),
      'the checkout is no longer a registered worktree',
    )
    const state = await tower.load()
    assert.equal(
      state.roster.some((entry) => entry.name === 'reviewer-a'),
      false,
      'the stalled reservation is still reaped',
    )
  } finally {
    removeTemp(root)
  }
})

test('#451 F370-9 R495: a reviewer reservation with Host activation intent keeps its checkout and reports it', async () => {
  const { root, tower, branch } = await completedMission('dsh-tower-review-checkout-reap-marked-')
  const repo = path.join(root, 'repo')
  try {
    const review = await tower.provisionReviewCheckout({ missionId: 'M1', name: 'reviewer-a' })
    await tower.reserveRoster({
      missionId: 'M1',
      name: 'reviewer-a',
      role: 'reviewer',
      parentSessionId: 'parent-review',
      cwd: review.path,
      branch,
      reviewCommit: review.commit,
      reviewCheckout: review.path,
    })
    const attempt = await beginAttempt(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-a',
      lastEvent: 'activation requested',
    })
    const intent = await recordActivationRequest(tower, {
      attemptId: attempt.attemptId,
      missionId: 'M1',
      rosterName: 'reviewer-a',
    })
    assert.equal(intent.recorded, true)
    await ageReservation(tower, 'reviewer-a')

    const adopted = await adopt(tower, repo)
    assert.deepEqual(adopted.reaped, ['reviewer-a'], 'the stale reservation name is released')
    assert.deepEqual(adopted.preservedCheckouts, [review.path], 'the possibly-live checkout is reported, not removed')
    assert.equal(fs.existsSync(review.path), true, 'the reviewer checkout survives reaping')
    const registered = git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => path.resolve(line.slice('worktree '.length).trim()))
    assert.ok(
      registered.includes(path.resolve(review.path)),
      `the reviewer checkout remains a registered worktree (wanted ${path.resolve(review.path)}; saw ${registered.join(', ')})`,
    )
    const state = await tower.load()
    assert.equal(state.roster.some((entry) => entry.name === 'reviewer-a'), false, 'the stale row is removed')
    const open = state.attempts.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(open.state, 'started', 'the marked attempt stays open')
    assert.equal(open.activationRequestedAt, intent.activationRequestedAt)
    assert.equal(state.messages?.some((message) => message.kind === 'agent-died'), false, 'no death is fabricated')
    const activity = fs.readFileSync(tower.paths.activity, 'utf8')
    assert.match(activity, /review checkouts kept \(activation request outcome unknown\): .*M1-review-reviewer-a/)
  } finally {
    removeTemp(root)
  }
})

test('P2-1: a checkout that cannot be removed keeps its row and is reported instead of leaked', async () => {
  const { root, tower, branch } = await completedMission('dsh-tower-review-checkout-reap-locked-')
  try {
    const review = await tower.provisionReviewCheckout({ missionId: 'M1', name: 'reviewer-a' })
    await tower.reserveRoster({
      missionId: 'M1',
      name: 'reviewer-a',
      role: 'reviewer',
      parentSessionId: 'parent-review',
      cwd: review.path,
      branch,
      reviewCommit: review.commit,
      reviewCheckout: review.path,
    })
    // A locked worktree is the deterministic stand-in for a checkout that git
    // refuses to remove: `git worktree remove --force` fails and the path stays.
    git(tower.root, ['worktree', 'lock', review.path])
    await ageReservation(tower, 'reviewer-a')

    const result = await reapStalledReservations(tower)
    assert.deepEqual(result.reaped, [])
    assert.equal(result.unreaped.length, 1)
    const [failure] = result.unreaped
    assert.equal(failure.name, 'reviewer-a')
    assert.equal(failure.missionId, 'M1')
    assert.equal(failure.role, 'reviewer')
    assert.equal(failure.checkout, review.path)
    assert.match(String(failure.error), /locked working tree/)

    let state = await tower.load()
    const row = state.roster.find((entry) => entry.name === 'reviewer-a')
    assert.equal(row.state, 'reserved', 'the row stays while its checkout is on disk')
    assert.equal(row.reviewCheckout, review.path, 'the path stays so a later retry can still remove it')
    assert.equal(fs.existsSync(review.path), true)

    // Adopt retries the cleanup and reports the retained checkout instead of
    // silently discarding the last record of it.
    const adopted = await adopt(tower, path.join(root, 'repo'))
    assert.deepEqual(adopted.reaped, [])
    assert.deepEqual(adopted.unreaped.map((entry) => entry.name), ['reviewer-a'])
    assert.equal(adopted.unreaped[0].checkout, review.path)
    assert.match(String(adopted.unreaped[0].error), /locked working tree/)
    assert.equal(
      (await tower.load()).roster.some((entry) => entry.name === 'reviewer-a'),
      true,
      'adopt must keep the row while its checkout is still on disk',
    )

    // A later spawn's ownership precheck (workers are the role it gates) must
    // report the retained reservation as an actionable roster error, not as a
    // live worker that takeover could never resolve.
    const view = await tower.rosterView()
    await assert.rejects(
      () =>
        precheckWorkerOwnership({
          role: 'worker',
          tower,
          ctx: {},
          view,
          missionId: 'M1',
          takeover: false,
          maxLiveWorkers: 4,
          budget: 4,
          observeActivity: async () => ({ activity: {}, parentStatus: {} }),
        }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.match(error.message, /reviewer-a/)
        assert.ok(error.message.includes(review.path))
        assert.match(error.message, /git worktree remove --force/)
        assert.doesNotMatch(error.message, /already has a live worker/)
        return true
      },
    )

    // Once the checkout can be removed, the retry reaps both row and checkout.
    git(tower.root, ['worktree', 'unlock', review.path])
    const second = await reapStalledReservations(tower)
    assert.deepEqual(second.reaped.map((entry) => entry.name), ['reviewer-a'])
    assert.deepEqual(second.unreaped, [])
    assert.equal(fs.existsSync(review.path), false)
    state = await tower.load()
    assert.equal(state.roster.some((entry) => entry.name === 'reviewer-a'), false)
  } finally {
    removeTemp(root)
  }
})

test('a reviewer row without a recorded commit is refused, and teardown retries a leftover checkout', async () => {
  const { root, tower, branch } = await completedMission('dsh-tower-review-checkout-teardown-')
  try {
    await assert.rejects(
      () =>
        tower.recordSpawn({
          missionId: 'M1',
          name: 'reviewer-a',
          role: 'reviewer',
          agentId: 'agent-review',
          parentSessionId: 'parent-review',
          cwd: null,
          branch,
        }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /has no recorded review commit/)
        assert.match(error.message, /spawn reviewers through tower_spawn/)
        return true
      },
    )

    const review = await tower.provisionReviewCheckout({ missionId: 'M1', name: 'reviewer-a' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'reviewer-a',
      role: 'reviewer',
      agentId: 'agent-review',
      parentSessionId: 'parent-review',
      cwd: review.path,
      branch,
      reviewCommit: review.commit,
      reviewCheckout: review.path,
    })
    await tower.recordInterrupt({ name: 'reviewer-a' })

    const dry = await tower.teardown({ dryRun: true })
    assert.ok(
      dry.decisions.some(
        (decision) => decision.name === 'reviewer-a' && decision.action === 'remove' && decision.checkout === review.path,
      ),
      JSON.stringify(dry.decisions),
    )
    assert.equal(fs.existsSync(review.path), true, 'a dry run removes nothing')

    const done = await tower.teardown({})
    assert.ok(done.reviewCheckoutsRemoved.includes('reviewer-a'))
    assert.equal(fs.existsSync(review.path), false)
    const row = (await tower.load()).roster.find((entry) => entry.name === 'reviewer-a')
    assert.equal(row.reviewCheckout, undefined)
    assert.equal(row.reviewCommit, review.commit, 'the commit stamp survives teardown')
  } finally {
    removeTemp(root)
  }
})
