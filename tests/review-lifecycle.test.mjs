import './helpers/ptc-stub.mjs'
// M63 W2-B: one review resolver. "Latest review" is defined exactly once
// (`latestReview` in domain/integration/review.js): the highest round wins, and
// inside one round the most recently recorded verdict (highest `seq`) wins. The
// same rule has to drive submission admission, the merge gate, the status
// projection and the briefing, so an appended clean verdict supersedes an
// earlier non-clean verdict of the same round and a stale same-round verdict can
// never decide a moved tip.
//
// Drives the real `Tower` domain class against a temporary git repository; no
// DSH runtime and no model calls.
// Run with: node --test tests/review-lifecycle.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { latestReview, reviewsNewestFirst } from '../domain/integration/review.js'
import { foldReviewNotes, reviewAdmission, reviewRound } from '../domain/missions/review.js'
import { validateState } from '../domain/state.js'
import {
  modelLatestReview,
  modelRecordReview,
} from './property/model/state-machine-model.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seed(prefix) {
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

/** Seed a repo whose merge gate is on, then a completed mission ready to review. */
async function completedMission(prefix) {
  const { root, repo } = seed(prefix)
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({
    missions: [{ title: 'Review lifecycle', scope: ['src/**'], tasks: ['write file', 'commit'] }],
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

async function recordReviewer(tower, wt, branch, name, agentId) {
  return tower.recordSpawn({
    missionId: 'M1',
    name,
    role: 'reviewer',
    agentId,
    parentSessionId: 'parent-review',
    cwd: wt,
    branch,
    reviewCommit: git(wt, ['rev-parse', 'HEAD']),
  })
}

function routeInput(agentId, overrides = {}) {
  return {
    missionId: 'M1',
    agentId,
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'reviewed the diff',
    ...overrides,
  }
}

const BRANCH = 'tower/m1-review-lifecycle'
const TIP = 'a'.repeat(40)
const MOVED = 'b'.repeat(40)

/** One review row, with the recency keys under test. */
function row(overrides = {}) {
  return {
    id: 'R1',
    missionId: 'M1',
    branch: BRANCH,
    round: 1,
    seq: 1,
    status: 'p1-1items',
    mergeVerdict: 'fix-then-merge',
    reviewedCommit: TIP,
    ...overrides,
  }
}

test('latest review: highest round wins, then the most recently recorded verdict of that round', () => {
  const p1 = row()
  const clean = row({ id: 'R2', seq: 2, status: 'clean', mergeVerdict: 'merge' })

  // Submission sequence decides inside a round regardless of storage order.
  assert.equal(latestReview([p1, clean]).id, 'R2')
  assert.equal(latestReview([clean, p1]).id, 'R2')
  // A later round always outranks a higher sequence in an earlier round.
  const nextRound = row({ id: 'R3', round: 2, seq: 1, status: 'clean', mergeVerdict: 'merge' })
  assert.equal(latestReview([nextRound, clean, p1]).id, 'R3')
  // Equal round and equal sequence are the same age: the first stored row stays.
  assert.equal(latestReview([p1, row({ id: 'R2', status: 'clean', mergeVerdict: 'merge' })]).id, 'R1')
  assert.equal(latestReview([p1]).id, 'R1')
  assert.equal(latestReview([]), null)

  // The newest-first projection reads the same comparison.
  assert.deepEqual(reviewsNewestFirst([p1, clean]).map((review) => review.id), ['R2', 'R1'])
  assert.deepEqual(reviewsNewestFirst([clean, p1]).map((review) => review.id), ['R2', 'R1'])
})

test('latest review: the resolver and admission do not mutate their inputs', () => {
  const reviews = Object.freeze([
    Object.freeze(row()),
    Object.freeze(row({ id: 'R2', seq: 2, status: 'clean', mergeVerdict: 'merge' })),
  ])
  const before = JSON.stringify(reviews)

  assert.equal(latestReview(reviews).id, 'R2')
  const newestFirst = reviewsNewestFirst(reviews)
  assert.deepEqual(newestFirst.map((review) => review.id), ['R2', 'R1'])
  assert.notEqual(newestFirst, reviews, 'the projection returns a new array')
  assert.equal(JSON.stringify(reviews), before, 'the stored ledger row order is untouched')

  // Admission shares the resolver: with a clean row as the newest verdict the
  // cause names a moved tip, not a non-clean verdict that returned the mission
  // to active. Both storage orders must say the same thing.
  const p1 = row()
  const clean = row({ id: 'R2', seq: 2, status: 'clean', mergeVerdict: 'merge' })
  const mission = { id: 'M1', status: 'active' }
  for (const ordered of [
    [p1, clean],
    [clean, p1],
  ]) {
    assert.deepEqual(reviewAdmission({ mission, reviews: ordered, branch: BRANCH, tip: TIP }), {
      appended: true,
      round: 1,
    })
    assert.throws(
      () => reviewAdmission({ mission, reviews: ordered, branch: BRANCH, tip: MOVED }),
      (error) => {
        assert.match(error.message, /the reviewed tip moved/)
        assert.doesNotMatch(error.message, /returned it to active/)
        assert.match(error.message, /round 1/)
        return true
      },
    )
  }
})

test('reference model: latest review is the highest round, then the highest sequence', () => {
  // The state-machine property compares `modelLatestReview` with the domain
  // resolver. A round-only model keeps R1 in this ledger; the product's rule must
  // pick the newer same-round R2 in both storage orders (#F44).
  const model = {
    missions: new Map(),
    findings: new Map(),
    reviews: [
      {
        id: 'R1',
        missionId: 'M1',
        branch: BRANCH,
        round: 1,
        seq: 1,
        status: 'p1-1items',
        merge: 'hold',
        tip: TIP,
        at: 0,
        reviewer: 'reviewer-a',
      },
      {
        id: 'R2',
        missionId: 'M1',
        branch: BRANCH,
        round: 1,
        seq: 2,
        status: 'clean',
        merge: 'merge',
        tip: TIP,
        at: 0,
        reviewer: 'reviewer-b',
      },
    ],
  }
  assert.equal(modelLatestReview(model, BRANCH).id, 'R2')
  model.reviews.reverse()
  assert.equal(modelLatestReview(model, BRANCH).id, 'R2', 'storage order must not decide a same-round tie')

  // The property's recorded-row adapter predates `seq` on the model row and
  // passes only the persisted review. Recording must recover the submission
  // order from the ledger id, otherwise a same-round tie would silently revert
  // to "first stored row wins".
  const adapterModel = {
    missions: new Map([['M1', { id: 'M1', status: 'completed' }]]),
    findings: new Map(),
    reviews: [model.reviews[1]],
  }
  modelRecordReview(adapterModel, {
    id: 'R2',
    missionId: 'M1',
    branch: BRANCH,
    round: 1,
    status: 'clean',
    merge: 'merge',
    tip: TIP,
    at: 0,
    reviewer: 'reviewer-b',
  })
  assert.equal(adapterModel.reviews[1].seq, 2)
  assert.equal(modelLatestReview(adapterModel, BRANCH).id, 'R2')
})

test('legacy review rows without round or seq cannot produce a NaN round', async () => {
  // Schema v5 keeps rows that predate `round`/`seq` readable. Admission treats
  // the missing round as 0 and the round accounting opens the next positive
  // round, so a submission over such a row can never persist NaN or round 0.
  const legacy = {
    id: 'R0',
    missionId: 'M1',
    branch: BRANCH,
    reviewedCommit: TIP,
    status: 'p1-1items',
    mergeVerdict: 'hold',
    // Legacy record: a pre-#282 row stores prose findings; the store keeps it
    // readable and the round accounting must not choke on it.
    findings: 'legacy finding',
    checks: [],
    decision: 'legacy decision',
    reviewer: 'reviewer-legacy',
    reviewerRole: 'reviewer',
    at: 0,
  }
  assert.deepEqual(
    reviewAdmission({
      mission: { id: 'M1', status: 'active' },
      reviews: [legacy],
      branch: BRANCH,
      tip: TIP,
    }),
    { appended: true, round: 0 },
  )
  assert.equal(reviewRound({ reviews: [legacy], branch: BRANCH, reviewerName: 'reviewer-fresh', maxRoundsPerReviewer: 5, round: 0 }).round, 1)
  assert.equal(reviewRound({ reviews: [legacy], branch: BRANCH, reviewerName: 'reviewer-fresh', maxRoundsPerReviewer: 5 }).round, 1)

  // End to end: a completed mission whose only prior row predates the recency
  // keys opens round 1 and persists a state that validates.
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-legacy-')
  try {
    const tip = await tower.revParse(wt, 'HEAD')
    await tower.deps.store.withLock(tower.paths, async (_paths, held) => {
      const state = await tower.load()
      state.reviews = [...(state.reviews ?? []), { ...legacy, branch, reviewedCommit: tip }]
      state.reviewSeq = 1
      state.revision += 1
      await tower.writeState(state, held)
    })
    const seeded = await tower.load()
    assert.doesNotThrow(() => validateState(seeded, ''))
    assert.equal(seeded.reviews[0].round, undefined)

    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const submitted = await tower.submitReview(routeInput('agent-review-a'))
    assert.equal(submitted.appended, false)
    assert.equal(submitted.round, 1)
    assert.equal(submitted.review.id, 'R2')
    assert.equal(submitted.review.round, 1)
    const after = await tower.load()
    assert.doesNotThrow(() => validateState(after, ''))
    assert.deepEqual(after.reviews.map((review) => review.round), [undefined, 1])
  } finally {
    removeTemp(root)
  }
})

test('submission, gate, status and briefing agree on the newest same-round verdict', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-agree-')
  try {
    const tip = await tower.revParse(wt, 'HEAD')
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await recordReviewer(tower, wt, branch, 'reviewer-b', 'agent-review-b')

    const first = await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p1-1items',
        merge: 'hold',
        findings: [{ severity: 'p1', file: 'src/a.txt', requirement: 'route A found a P1' }],
        decision: 'route A: hold until fixed',
      }),
    )
    assert.equal(first.appended, false)
    assert.equal(first.round, 1)
    assert.equal(first.missionStatus, 'active')

    // Route B was spawned against the same tip: it appends to round 1 and
    // closes the open finding R1 recorded.
    const second = await tower.submitReview(
      routeInput('agent-review-b', {
        findings: [{ id: 'F1-1', status: 'fixed', note: 'route B verified the fix' }],
      }),
    )
    assert.equal(second.appended, true)
    assert.equal(second.round, 1)
    assert.equal(second.review.id, 'R2')
    assert.equal(second.review.seq, 2)
    assert.equal(second.review.reviewedCommit, tip)

    // The ledger keeps chronological append order; only the resolver reorders.
    const state = await tower.load()
    assert.deepEqual(state.reviews.map((review) => review.id), ['R1', 'R2'])
    assert.deepEqual(state.reviews.map((review) => review.seq), [1, 2])
    assert.deepEqual(state.reviews.map((review) => review.status), ['p1-1items', 'clean'])

    // The markdown board (tower_status format:"markdown" / MISSIONS.md artifact)
    // renders the shared latest verdict; a round-only reducer keeps the first
    // stored row of the round and would show the stale R1 here.
    const board = tower.boardMarkdown(state)
    // The board labels the row by round, not ledger id, so the status/verdict
    // text is what distinguishes the newest same-round verdict from the stale one.
    assert.ok(board.includes('R1 clean/merge'), 'board shows the newest same-round verdict')
    assert.doesNotMatch(board, /p1-1items/, 'board must not show the stale same-round verdict')
    assert.deepEqual(
      state.reviews.map((review) => review.id),
      ['R1', 'R2'],
      'projecting the board must not reorder the ledger',
    )

    // Status projection.
    const status = await tower.status({ missionIds: ['M1'] })
    assert.equal(status.missions[0].review.id, 'R2')
    assert.equal(status.missions[0].tipMoved, false)

    // Briefing projection: newest first means R2 before R1, not storage order.
    const context = await tower.missionContext('M1')
    assert.deepEqual(
      context.reviews.slice(0, 2).map((review) => review.id),
      ['R2', 'R1'],
    )

    // Re-completion re-arms the gate: the newest verdict is clean + merge, so the
    // stale p1 of the same round must not block.
    await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'addressed route A findings' })
    const gate = await tower.evaluateGate({ missionId: 'M1', action: 'preflight' })
    assert.equal(gate.review.id, 'R2')
    assert.equal(gate.review.reviewedCommit, tip)
    const codes = gate.blockers.map((blocker) => blocker.code)
    for (const stale of ['no-review', 'not-clean', 'review-hold', 'tip-moved']) {
      assert.equal(codes.includes(stale), false, `${stale} in ${JSON.stringify(gate.blockers)}`)
    }
    assert.equal(gate.ok, true, JSON.stringify(gate.blockers))

    // State semantics guard the two keys the resolver reads.
    const brokenRound = structuredClone(state)
    brokenRound.reviews[1].round = 0
    assert.throws(() => validateState(brokenRound, ''), /review R2 has invalid round 0/)
    const brokenSeq = structuredClone(state)
    brokenSeq.reviews[0].seq = -1
    assert.throws(() => validateState(brokenSeq, ''), /review R1 has invalid sequence -1/)
    // Legacy rows that never recorded the keys stay readable (schema v5).
    const missingKeys = structuredClone(state)
    delete missingKeys.reviews[0].seq
    delete missingKeys.reviews[0].round
    assert.doesNotThrow(() => validateState(missingKeys, ''))
  } finally {
    removeTemp(root)
  }
})

test('a moved tip is judged against the newest same-round verdict, never the stale one', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-moved-')
  try {
    const reviewedTip = await tower.revParse(wt, 'HEAD')
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await recordReviewer(tower, wt, branch, 'reviewer-b', 'agent-review-b')
    await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p2-1items',
        merge: 'fix-then-merge',
        findings: [{ severity: 'p2', requirement: 'route A found a P2' }],
        decision: 'route A: fix then merge',
      }),
    )
    const appended = await tower.submitReview(
      routeInput('agent-review-b', {
        findings: [{ id: 'F1-1', status: 'fixed', note: 'route B verified the fix' }],
      }),
    )
    assert.equal(appended.appended, true)
    assert.equal(appended.round, 1)

    // The branch moves after the clean appended verdict. A resolver that kept
    // the first row of the round would name the stale p2 and say it "returned
    // it to active"; the newest row is clean, so the cause is a moved tip.
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'b.txt'), 'b\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 b after review'])
    const movedTip = await tower.revParse(wt, 'HEAD')
    assert.notEqual(movedTip, reviewedTip)
    await recordReviewer(tower, wt, branch, 'reviewer-c', 'agent-review-c')

    await assert.rejects(
      () => tower.submitReview(routeInput('agent-review-c')),
      (error) => {
        assert.match(error.message, /the reviewed tip moved/)
        assert.doesNotMatch(error.message, /returned it to active/)
        assert.match(error.message, new RegExp(reviewedTip.slice(0, 7)))
        assert.match(error.message, new RegExp(movedTip.slice(0, 7)))
        assert.match(error.message, /completed/)
        return true
      },
    )

    const state = await tower.load()
    assert.deepEqual(state.reviews.map((review) => review.id), ['R1', 'R2'])
    assert.equal(state.missions[0].status, 'active')
  } finally {
    removeTemp(root)
  }
})

// #221: reviews had only a binary channel — a p1/p2 (which reopens the mission
// and costs a rework round) or silence. The note channel records an observation
// next to the verdict without touching the verdict's meaning, so a clean review
// can still merge while carrying the polish items a release sweep must fold.
test('a clean verdict may carry non-blocking notes and the mission still merges', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-notes-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const notes = [
      'docs/zh/README.md:22 still advertises the old tool count',
      'the comment above line 9 repeats the function name',
    ]
    const submitted = await tower.submitReview(routeInput('agent-review-a', { notes }))

    // The verdict is unchanged by the notes: still clean/merge.
    assert.equal(submitted.review.status, 'clean')
    assert.equal(submitted.review.mergeVerdict, 'merge')
    assert.deepEqual(submitted.review.notes.map((note) => note.id), ['N1.1', 'N1.2'])
    assert.deepEqual(submitted.review.notes.map((note) => note.text), notes)
    assert.equal(submitted.review.notes[0].state, 'open')
    assert.equal(submitted.review.notes[0].round, 1)
    assert.equal(submitted.review.notes[0].reviewer, 'reviewer-a')

    const state = await tower.load()
    assert.equal(state.missions[0].status, 'completed')
    assert.doesNotThrow(() => validateState(state, ''))

    // Never blocking: a clean verdict carrying notes leaves the merge gate open.
    const gate = await tower.evaluateGate({ missionId: 'M1', action: 'preflight' })
    assert.equal(gate.ok, true, JSON.stringify(gate.blockers))
    assert.deepEqual(gate.blockers, [])

    // tower_inspect mission detail returns the whole review row (notes included)
    // while the paged rows keep the compact digest.
    const detail = await tower.missionDetail('M1')
    assert.deepEqual(detail.reviews[0].notes.map((note) => note.text), notes)
    const status = await tower.status({ missionIds: ['M1'] })
    assert.equal(status.missions[0].review.id, submitted.review.id)
    assert.equal(status.missions[0].review.notes, undefined)
  } finally {
    removeTemp(root)
  }
})

test('notes survive their round: a p1 keeps them and the next review appends its own', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-notes-rounds-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const first = await tower.submitReview(routeInput('agent-review-a', {
      status: 'p1-1items',
      merge: 'fix-then-merge',
      findings: [{ severity: 'p1', requirement: 'the copy change is wrong' }],
      decision: 'fix the copy, keep the notes',
      notes: ['surface-budget.md:133 still carries the old byte figure'],
    }))
    assert.equal(first.review.round, 1)
    const returned = await tower.load()
    assert.equal(returned.missions[0].status, 'active')
    assert.equal(returned.reviews[0].notes[0].state, 'open')

    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'fixed\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 fix the copy'])
    await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'fixed the copy' })

    await recordReviewer(tower, wt, branch, 'reviewer-b', 'agent-review-b')
    const second = await tower.submitReview(routeInput('agent-review-b', {
      findings: [{ id: 'F1-1', status: 'fixed', note: 'the copy is fixed' }],
      notes: ['one more wording nit'],
    }))
    assert.equal(second.review.round, 2)
    assert.equal(second.review.status, 'clean')

    // The earlier round's note is neither moved nor replaced: rounds append.
    const state = await tower.load()
    assert.deepEqual(state.reviews.map((review) => review.id), ['R1', 'R2'])
    assert.deepEqual(state.reviews.map((review) => review.round), [1, 2])
    assert.deepEqual(state.reviews[0].notes.map((note) => note.text), ['surface-budget.md:133 still carries the old byte figure'])
    assert.deepEqual(state.reviews[1].notes.map((note) => note.text), ['one more wording nit'])
    assert.equal(state.reviews[0].notes[0].state, 'open')
    assert.equal(state.missions[0].status, 'completed')
  } finally {
    removeTemp(root)
  }
})

test('tower_mission fold_notes folds open notes in one revision bump and one activity entry', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-fold-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const notes = ['README tool count is stale', 'drop the duplicated sentence']
    await tower.submitReview(routeInput('agent-review-a', { notes }))
    const before = await tower.load()
    const activityBefore = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').length

    const folded = await tower.mission({ id: 'M1', fold_notes: true })
    assert.equal(folded.revision, before.revision + 1)
    assert.equal(folded.mission.status, 'completed')

    const after = await tower.load()
    assert.equal(after.revision, before.revision + 1)
    assert.equal(after.reviews[0].notes.every((note) => note.state === 'folded'), true)
    assert.equal(after.reviews[0].notes.every((note) => Number.isFinite(note.foldedAt)), true)
    const foldedTasks = after.missions[0].tasks.filter((task) => task.text.startsWith('folded review note'))
    assert.deepEqual(foldedTasks.map((task) => task.status), ['done', 'done'])
    assert.match(foldedTasks[0].text, /^folded review note N1\.1: README tool count is stale$/)
    assert.match(foldedTasks[0].note, /folded from review R1 \(round 1\)/)

    // Exactly one activity entry for the whole fold, with the audit sentence.
    const entries = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n')
    assert.equal(entries.length, activityBefore + 1)
    const record = JSON.parse(entries[entries.length - 1])
    assert.equal(record.type, 'mission')
    assert.equal(record.missionId, 'M1')
    assert.match(record.text, /folded 2 review notes into the task list/)

    // A second fold has nothing left to claim and is refused, not silently a no-op.
    await assert.rejects(() => tower.mission({ id: 'M1', fold_notes: true }), /no open review notes to fold/)
    assert.equal((await tower.load()).revision, after.revision)

    // The folded task text is bounded at 200 characters and marks the cut with an
    // ellipsis, so a long note is clipped visibly instead of losing its tail.
    const long = `p2 wording nit ${'x'.repeat(400)}`
    const plan = foldReviewNotes({
      mission: { id: 'M1', worktree: { branch } },
      reviews: [
        {
          id: 'R7',
          seq: 7,
          missionId: 'M1',
          branch,
          round: 2,
          notes: [
            { id: 'N7.1', reviewId: 'R7', round: 2, reviewer: 'reviewer-a', at: 0, text: long, state: 'open' },
            { id: 'N7.2', reviewId: 'R7', round: 2, reviewer: 'reviewer-a', at: 0, text: 'short nit', state: 'open' },
          ],
        },
      ],
    })
    assert.equal(plan.tasks[0].text, `folded review note N7.1: ${long.slice(0, 199)}…`)
    assert.equal(plan.tasks[0].text.length, 'folded review note N7.1: '.length + 200)
    assert.equal(plan.tasks[1].text, 'folded review note N7.2: short nit')
    assert.equal(plan.change, 'folded 2 review notes into the task list')
  } finally {
    removeTemp(root)
  }
})

test('fold_notes is tower-only, single-form only, and never claims another mission\'s notes', async () => {
  const { root, tower, wt, branch } = await completedMission('dsh-tower-review-lifecycle-fold-guard-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await tower.submitReview(routeInput('agent-review-a', { notes: ['keep me'] }))

    // A worker may report work, never decide that a note is folded.
    await assert.rejects(
      () => tower.mission({ id: 'M1', fold_notes: true, actor: { name: 'worker-m1', role: 'worker' } }),
      /only the tower can fold review notes/,
    )
    // The bulk form keeps a per-mission activity contract, so a fold is single.
    await assert.rejects(
      () => tower.mission({ missions: [{ id: 'M1', fold_notes: true }] }),
      /unknown field "fold_notes"/,
    )

    // A note recorded on the same branch under another mission is refused: a fold
    // may only claim the notes that mission's own reviews recorded.
    const seeded = await tower.load()
    seeded.reviews.push({
      id: 'R9',
      seq: 9,
      missionId: 'M9',
      branch,
      round: 1,
      status: 'clean',
      mergeVerdict: 'merge',
      reviewedCommit: seeded.reviews[0].reviewedCommit,
      findings: [],
      checks: [],
      decision: 'seeded neighbour',
      reviewer: 'reviewer-z',
      reviewerRole: 'reviewer',
      at: Date.now(),
      notes: [{ id: 'N9.1', reviewId: 'R9', round: 1, reviewer: 'reviewer-z', at: Date.now(), text: 'foreign note', state: 'open' }],
    })
    await tower.deps.store.withLock(tower.paths, async (_paths, held) => {
      seeded.revision += 1
      await tower.writeState(seeded, held)
    })
    await assert.rejects(
      () => tower.mission({ id: 'M1', fold_notes: true }),
      /review note N9\.1 belongs to mission M9, not M1/,
    )
    const untouched = await tower.load()
    assert.equal(untouched.reviews[0].notes[0].state, 'open')
  } finally {
    removeTemp(root)
  }
})
