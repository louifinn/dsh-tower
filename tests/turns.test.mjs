import './helpers/ptc-stub.mjs'
// #295: every turn is recorded, so a resumed rework can be audited.
//
// A spawn and every accepted wake open one turn in `state.turns`; completion,
// death, interrupt and cancellation close it in the same state write as the
// roster/attempt ending. A close is idempotent, the ledger is capped by dropping
// only the oldest closed turn, and a state written before #295 (no `turns` key)
// keeps loading without a schema-version bump.
// Run with: node --test tests/turns.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { beginAttempt, recordAttemptDeath } from '../app/attempts.js'
import { reconcileWokenTurn, recordInterrupt, recordTurnInterrupt } from '../app/spawn.js'
import { TURN_HISTORY_LIMIT, closeOpenTurn, openTurn } from '../app/turns.js'
import { validateState } from '../domain/state.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-turns-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.mkdirSync(path.join(repo, 'src'))
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/** A real Tower with one planned build mission and no roster row yet. */
async function seeded(prefix = 'dsh-tower-turns-') {
  const { root, repo } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Turn ledger', scope: ['src/**'], tasks: ['write', 'commit'] }] })
  return { root, repo, tower }
}

/** The same, provisioned, with a commit on the mission branch and tasks done. */
async function completedWorthy(prefix = 'dsh-tower-turns-complete-') {
  const { root, repo, tower } = await seeded(prefix)
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'branch\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 work'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  return { root, repo, tower, wt, branch: provisioned.worktree.branch }
}

/** @param {any} state @param {string} agentId */
function openTurnCount(state, agentId) {
  return (state.turns ?? []).filter((turn) => turn.agentId === agentId && turn.closedAt == null).length
}

test('a spawn opens one turn and the recorded death closes it exactly once', async () => {
  const { root, repo, tower } = await seeded()
  try {
    await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1', agentId: 'agent-m1' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })

    let state = await tower.load()
    assert.equal(state.turns.length, 1, 'the activation wrote exactly one turn')
    const turn = state.turns[0]
    assert.equal(turn.reason, 'spawn')
    assert.equal(turn.missionId, 'M1')
    assert.equal(turn.agentId, 'agent-m1')
    assert.equal(turn.rosterName, 'worker-m1')
    assert.equal(turn.promptedBy, null)
    assert.equal(turn.tip, null, 'a spawn without a cwd records no tip')
    assert.equal(turn.closedAt, null)
    assert.equal(turn.outcome, null)
    assert.ok(/^turn-/.test(turn.id), 'the turn has a durable id')

    const ended = await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'worker-m1',
      agentId: 'agent-m1',
      cause: 'crash',
      code: null,
      signal: null,
      message: 'provider crashed',
    })
    assert.equal(ended.recorded, true)

    state = await tower.load()
    assert.equal(state.turns.length, 1, 'death does not add a turn')
    assert.equal(state.turns[0].outcome, 'died')
    assert.ok(state.turns[0].closedAt >= state.turns[0].openedAt, 'closedAt is not before openedAt')
    const closedAt = state.turns[0].closedAt

    // Idempotent by attemptId: the second death is a no-op and cannot close the
    // turn a second time.
    const duplicate = await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'worker-m1',
      agentId: 'agent-m1',
      cause: 'crash',
    })
    assert.equal(duplicate.duplicate, true)
    state = await tower.load()
    assert.equal(state.turns.length, 1)
    assert.equal(state.turns[0].closedAt, closedAt, 'the recorded ending is unchanged')
    assert.equal(state.turns[0].outcome, 'died')
    assert.equal(validateState(state, tower.paths.state), state, 'the state stays valid')
  } finally {
    removeTemp(root)
  }
})

test('two accepted wakes give two turns with the right promptedBy, and an interrupt closes one', async () => {
  const { root, tower } = await seeded('dsh-tower-turns-wake-')
  try {
    await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-wake', agentId: 'agent-wake' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-wake',
      role: 'worker',
      agentId: 'agent-wake',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
    // The first turn ends with the ordinary report ending: the child stopped, so
    // the wake below is a new turn, not a continuation.
    await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'worker-wake',
      agentId: 'agent-wake',
      cause: 'report',
      message: 'finished',
    })

    await reconcileWokenTurn(tower, { agentId: 'agent-wake', name: 'worker-wake', messageId: 'msg-wake-1' })
    let state = await tower.load()
    assert.equal(state.turns.length, 2)
    assert.equal(state.turns[1].reason, 'wake')
    assert.equal(state.turns[1].promptedBy, 'msg-wake-1', 'the wake message is the prompt')
    assert.equal(state.turns[1].closedAt, null)
    assert.equal(openTurnCount(state, 'agent-wake'), 1, 'at most one open turn per agent')

    // tower_interrupt closes the turn it stopped, in the same write.
    await recordInterrupt(tower, { agentId: 'agent-wake', reason: 'stop for review' })
    state = await tower.load()
    assert.equal(state.turns[1].outcome, 'interrupted')
    assert.ok(state.turns[1].closedAt >= state.turns[1].openedAt)

    await reconcileWokenTurn(tower, { agentId: 'agent-wake', name: 'worker-wake', messageId: 'msg-wake-2' })
    state = await tower.load()
    assert.equal(state.turns.length, 3)
    assert.deepEqual(
      state.turns.map((turn) => [turn.reason, turn.promptedBy, turn.outcome]),
      [
        ['spawn', null, 'died'],
        ['wake', 'msg-wake-1', 'interrupted'],
        ['wake', 'msg-wake-2', null],
      ],
    )
    assert.equal(openTurnCount(state, 'agent-wake'), 1)
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})

test('completion closes the turn in the completing write, with the branch tip', async () => {
  const { root, tower, wt, branch } = await completedWorthy()
  try {
    const agentId = 'agent-complete'
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-complete',
      role: 'worker',
      agentId,
      parentSessionId: 'tower-agent',
      cwd: wt,
      branch,
    })
    let state = await tower.load()
    assert.equal(state.turns.length, 1)
    assert.equal(state.turns[0].closedAt, null)
    const branchTip = git(wt, ['rev-parse', 'HEAD'])

    const completed = await tower.complete({
      missionId: 'M1',
      agentId,
      report: 'done',
      checks: [{ name: 'unit', command: 'npm test', exitCode: 0, evidence: 'green' }],
    })
    assert.equal(completed.mission.status, 'completed')

    state = await tower.load()
    assert.equal(state.turns.length, 1)
    const turn = state.turns[0]
    assert.equal(turn.outcome, 'completed')
    assert.ok(turn.closedAt >= turn.openedAt, 'the completing write stamped closedAt')
    assert.equal(turn.tip, branchTip, 'the turn records the commit the completion was prepared against')

    await assert.rejects(
      () => tower.complete({ missionId: 'M1', agentId, report: 'again' }),
      /already completed/,
      'a second completion is still refused with the historical message',
    )
    state = await tower.load()
    assert.equal(state.turns[0].closedAt, turn.closedAt, 'the refused second completion did not re-close the turn')
    assert.equal(state.turns[0].outcome, 'completed')
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})

test('the cap evicts only the oldest closed turn, never an open one', async () => {
  const { root, tower } = await seeded('dsh-tower-turns-cap-')
  try {
    const filler = Array.from({ length: TURN_HISTORY_LIMIT }, (_, index) => ({
      id: `turn-filler-${index}`,
      missionId: 'M1',
      agentId: `filler-${index}`,
      rosterName: `filler-${index}`,
      reason: 'spawn',
      openedAt: 1,
      closedAt: 2,
      outcome: 'died',
      tip: null,
      promptedBy: null,
    }))
    const state = await tower.load()
    state.turns = filler
    fs.writeFileSync(tower.paths.state, JSON.stringify(state))

    const opened = await openTurn(tower, { missionId: 'M1', agentId: 'agent-open', rosterName: 'worker-open', reason: 'spawn' })
    let after = await tower.load()
    assert.equal(after.turns.length, TURN_HISTORY_LIMIT, 'the ledger stays at the cap')
    assert.ok(!after.turns.some((turn) => turn.id === 'turn-filler-0'), 'the oldest closed turn was evicted')
    assert.equal(after.turns.at(-1).id, opened.id)
    assert.equal(after.turns.filter((turn) => turn.closedAt == null).length, 1)

    // An open turn is evidence: planting one and opening another turn still
    // evicts a closed record, not the open one.
    after.turns.push({
      id: 'turn-open-keep',
      missionId: 'M1',
      agentId: 'agent-keep',
      rosterName: 'worker-keep',
      reason: 'wake',
      openedAt: 3,
      closedAt: null,
      outcome: null,
      tip: null,
      promptedBy: 'msg-keep',
    })
    fs.writeFileSync(tower.paths.state, JSON.stringify(after))
    await openTurn(tower, { missionId: 'M1', agentId: 'agent-next', rosterName: 'worker-next', reason: 'spawn' })
    after = await tower.load()
    assert.equal(after.turns.length, TURN_HISTORY_LIMIT)
    assert.ok(after.turns.some((turn) => turn.id === 'turn-open-keep'), 'an open turn is never evicted')
    assert.equal(validateState(after, tower.paths.state), after)
  } finally {
    removeTemp(root)
  }
})

test('a legacy document without turns loads unchanged and the next writer creates the ledger', async () => {
  const { root, tower } = await seeded('dsh-tower-turns-legacy-')
  try {
    const before = await tower.load()
    assert.equal(before.turns, undefined, 'a state written before #295 has no turns key')
    assert.equal(validateState(before, tower.paths.state), before)

    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-legacy',
      role: 'worker',
      agentId: 'agent-legacy',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
    const after = await tower.load()
    assert.equal(after.turns.length, 1)
    assert.equal(after.turns[0].reason, 'spawn')
    assert.equal(after.schemaVersion, before.schemaVersion, 'the ledger did not bump the schema version')
  } finally {
    removeTemp(root)
  }
})

test('closeOpenTurn is idempotent: a second closing write is a no-op', async () => {
  const { root, tower } = await seeded('dsh-tower-turns-idempotent-')
  try {
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-idem',
      role: 'worker',
      agentId: 'agent-idem',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
    const closed = await closeOpenTurn(tower, { agentId: 'agent-idem', missionId: 'M1', outcome: 'completed' })
    assert.equal(closed.outcome, 'completed')
    const state = await tower.load()
    const first = state.turns[0].closedAt

    const again = await closeOpenTurn(tower, { agentId: 'agent-idem', missionId: 'M1', outcome: 'died' })
    assert.equal(again, null, 'a closed turn is never closed twice')
    const unchanged = await tower.load()
    assert.equal(unchanged.turns[0].closedAt, first)
    assert.equal(unchanged.turns[0].outcome, 'completed', 'the first ending wins')
  } finally {
    removeTemp(root)
  }
})

test('an unconfirmed turn stop records the request and leaves the turn open', async () => {
  const { root, repo, tower } = await seeded()
  try {
    await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1', agentId: 'agent-m1' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })

    // #287/R248: an unreadable catalog is not proof that the turn stopped, so
    // tower_send passes unconfirmed and the turn must survive the write.
    await recordTurnInterrupt(tower, {
      agentId: 'agent-m1',
      reason: 'tower_send: interrupt requested on an unknown catalog read',
      unconfirmed: true,
    })
    let state = await tower.load()
    const row = state.roster.find((entry) => entry.agentId === 'agent-m1')
    assert.ok(row.turnInterruptedAt >= state.turns[0].openedAt, 'the request is still recorded on the row')
    assert.equal(state.turns[0].closedAt, null, 'an unconfirmed stop cannot close the turn')
    assert.equal(openTurnCount(state, 'agent-m1'), 1)

    // A confirmed stop closes exactly once, as an interrupt.
    await recordTurnInterrupt(tower, { agentId: 'agent-m1', reason: 'tower_send: interrupt applied' })
    state = await tower.load()
    assert.notEqual(state.turns[0].closedAt, null, 'a confirmed stop closes the turn')
    assert.equal(state.turns[0].outcome, 'interrupted')
    assert.equal(openTurnCount(state, 'agent-m1'), 0)
    assert.equal(validateState(state, tower.paths.state), state)

    // Idempotent: a second confirmed stop cannot rewrite the recorded ending.
    const closedAt = state.turns[0].closedAt
    await recordTurnInterrupt(tower, { agentId: 'agent-m1', reason: 'tower_send: interrupt again' })
    state = await tower.load()
    assert.equal(state.turns[0].closedAt, closedAt, 'the recorded ending is unchanged')
  } finally {
    removeTemp(root)
  }
})

// #461: a reviewer submits its verdict through tower_review while its turn is
// still live, then ends its ordinary final report. That report used to close the
// turn as `died`; it must close as `completed` only when an accepted verdict
// was recorded in this same turn. No verdict, crash, quota, cancellation and
// interruption keep their non-completion outcomes, and workers do not move.

/** Seed a completed build mission whose merge gate requires a clean review. */
async function reviewable(prefix = 'dsh-tower-turns-review-') {
  const { root, repo } = seedRepo(prefix)
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Turn ledger review', scope: ['src/**'], tasks: ['write', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'branch\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 work'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId: 'agent-worker',
    parentSessionId: 'tower-agent',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'done' })
  return { root, tower, wt, branch: provisioned.worktree.branch }
}

async function recordReviewer(tower, wt, branch, name, agentId) {
  // The real spawn writes the operational attempt before activation; the
  // attempt ending is the writer that closes the reviewer turn.
  await beginAttempt(tower, { missionId: 'M1', rosterName: name, agentId })
  return tower.recordSpawn({
    missionId: 'M1',
    name,
    role: 'reviewer',
    agentId,
    parentSessionId: 'tower-agent',
    cwd: wt,
    branch,
    reviewCommit: git(wt, ['rev-parse', 'HEAD']),
  })
}

function cleanVerdict(agentId, overrides = {}) {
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

/** @param {any} state @param {string} agentId */
function turnsFor(state, agentId) {
  return (state.turns ?? []).filter((turn) => turn.agentId === agentId)
}

test('#461 an accepted reviewer verdict stays open until the ordinary report ending closes it completed', async () => {
  const { root, tower, wt, branch } = await reviewable('dsh-tower-turns-review-clean-')
  try {
    const agentId = 'agent-review-clean'
    await recordReviewer(tower, wt, branch, 'reviewer-clean', agentId)
    let state = await tower.load()
    assert.equal(turnsFor(state, agentId).length, 1, 'the reviewer spawn opens exactly one turn')
    assert.equal(state.turns[0].outcome, 'completed', 'the helper worker turn is already closed completed')
    assert.equal(turnsFor(state, agentId)[0].closedAt, null)
    assert.equal(turnsFor(state, agentId)[0].outcome, null)
    const schemaVersion = state.schemaVersion

    const submitted = await tower.submitReview(cleanVerdict(agentId))
    assert.equal(submitted.review.status, 'clean')
    state = await tower.load()
    assert.equal(state.reviews.length, 1, 'the accepted verdict is recorded')
    assert.equal(turnsFor(state, agentId).length, 1)
    assert.equal(turnsFor(state, agentId)[0].closedAt, null, 'submitting an accepted verdict does not close a live turn')
    assert.equal(turnsFor(state, agentId)[0].outcome, null)
    assert.equal(turnsFor(state, agentId)[0].acceptedReviewId, submitted.review.id, 'the open turn names the accepted verdict as evidence')
    assert.equal(validateState(state, tower.paths.state), state)

    const ended = await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-clean',
      agentId,
      cause: 'report',
      message: 'review complete',
    })
    assert.equal(ended.recorded, true)
    state = await tower.load()
    assert.equal(turnsFor(state, agentId).length, 1, 'the ordinary report closes the existing turn and adds none')
    const turn = turnsFor(state, agentId)[0]
    assert.equal(turn.outcome, 'completed', 'an accepted verdict followed by the ordinary report ends completed')
    assert.ok(turn.closedAt >= turn.openedAt, 'closedAt is the real report ending, not before openedAt')
    assert.ok(turn.closedAt >= state.reviews[0].at, 'the turn cannot close before the verdict it records')
    assert.equal(turn.acceptedReviewId, submitted.review.id)
    assert.equal(state.schemaVersion, schemaVersion, 'no schema migration')
    assert.equal(validateState(state, tower.paths.state), state)

    // Idempotent: a repeated ending is a no-op and cannot rewrite the ending.
    const closedAt = turn.closedAt
    const duplicate = await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-clean',
      agentId,
      cause: 'report',
    })
    assert.equal(duplicate.duplicate, true)
    state = await tower.load()
    assert.equal(turnsFor(state, agentId).length, 1)
    assert.equal(turnsFor(state, agentId)[0].closedAt, closedAt, 'the recorded ending is unchanged')
    assert.equal(turnsFor(state, agentId)[0].outcome, 'completed')
    assert.equal(turnsFor(state, agentId)[0].acceptedReviewId, submitted.review.id)
  } finally {
    removeTemp(root)
  }
})

test('#461 a reviewer report without an accepted verdict stays died', async () => {
  const { root, tower, wt, branch } = await reviewable('dsh-tower-turns-review-none-')
  try {
    const agentId = 'agent-review-none'
    await recordReviewer(tower, wt, branch, 'reviewer-none', agentId)

    // A refused verdict records nothing: the turn stays open with no accepted
    // verdict evidence, so the later ordinary report is still a death ending.
    await assert.rejects(
      () => tower.submitReview(cleanVerdict(agentId, { status: 'p1-1items', merge: 'hold', findings: [], decision: 'refused' })),
      /at least one open finding/,
    )
    let state = await tower.load()
    assert.equal((state.reviews ?? []).length, 0, 'the refused verdict was not recorded')
    assert.equal(turnsFor(state, agentId)[0].closedAt, null)
    assert.equal(turnsFor(state, agentId)[0].acceptedReviewId, undefined)

    await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-none',
      agentId,
      cause: 'report',
      message: 'done without a verdict',
    })
    state = await tower.load()
    assert.equal(turnsFor(state, agentId).length, 1)
    assert.equal(turnsFor(state, agentId)[0].outcome, 'died', 'a reviewer report without an accepted verdict is not completed')
    assert.ok(turnsFor(state, agentId)[0].closedAt >= turnsFor(state, agentId)[0].openedAt)
    assert.equal(turnsFor(state, agentId)[0].acceptedReviewId, undefined)
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})

test('#461 an accepted verdict from an earlier turn never completes a later woken turn that reports without one', async () => {
  const { root, tower, wt, branch } = await reviewable('dsh-tower-turns-review-wake-')
  try {
    const agentId = 'agent-review-wake'
    await recordReviewer(tower, wt, branch, 'reviewer-wake', agentId)
    const submitted = await tower.submitReview(cleanVerdict(agentId))
    await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-wake',
      agentId,
      cause: 'report',
      message: 'review complete',
    })
    let state = await tower.load()
    assert.equal(turnsFor(state, agentId).length, 1)
    assert.equal(turnsFor(state, agentId)[0].outcome, 'completed')

    await reconcileWokenTurn(tower, { agentId, name: 'reviewer-wake', messageId: 'msg-review-wake' })
    await beginAttempt(tower, { missionId: 'M1', rosterName: 'reviewer-wake', agentId })
    state = await tower.load()
    assert.equal(turnsFor(state, agentId).length, 2, 'the wake opens a fresh turn')
    const [first, second] = turnsFor(state, agentId)
    assert.equal(second.reason, 'wake')
    assert.equal(second.closedAt, null)
    assert.equal(second.acceptedReviewId, undefined, 'the earlier verdict belongs to the closed turn only')
    assert.equal(second.openedAt >= first.closedAt, true)
    assert.equal(first.acceptedReviewId, submitted.review.id)

    await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-wake',
      agentId,
      cause: 'report',
      message: 'woke for rework and reported without a new verdict',
    })
    state = await tower.load()
    const [closedFirst, closedSecond] = turnsFor(state, agentId)
    assert.equal(turnsFor(state, agentId).length, 2)
    assert.equal(closedFirst.outcome, 'completed', 'the first turn keeps its honest ending')
    assert.equal(closedSecond.outcome, 'died', 'a prior accepted verdict cannot complete a later turn')
    assert.ok(closedSecond.closedAt >= closedSecond.openedAt)
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})

test('#461 reviewer crash, quota, cancellation and interruption keep their non-completion outcomes after an accepted verdict', async () => {
  const { root, tower, wt, branch } = await reviewable('dsh-tower-turns-review-deaths-')
  try {
    const reviewers = [
      { name: 'reviewer-crash', agentId: 'agent-review-crash', cause: 'crash', expected: 'died' },
      { name: 'reviewer-quota', agentId: 'agent-review-quota', cause: 'quota', expected: 'died' },
      { name: 'reviewer-cancel', agentId: 'agent-review-cancel', cause: 'cancelled', expected: 'cancelled' },
      { name: 'reviewer-interrupt', agentId: 'agent-review-interrupt', cause: 'interrupted', expected: 'interrupted' },
    ]
    for (const reviewer of reviewers) {
      await recordReviewer(tower, wt, branch, reviewer.name, reviewer.agentId)
      const submitted = await tower.submitReview(cleanVerdict(reviewer.agentId))
      assert.equal(submitted.review.status, 'clean')
    }
    let state = await tower.load()
    assert.equal(state.turns.length, reviewers.length + 1, 'one helper worker turn plus one turn per reviewer')
    for (const reviewer of reviewers) {
      const [turn] = turnsFor(state, reviewer.agentId)
      assert.ok(turn, `turn exists for ${reviewer.name}`)
      assert.equal(turn.closedAt, null, `${reviewer.name} is still live after its verdict`)
      assert.equal(turn.outcome, null)
      assert.equal(typeof turn.acceptedReviewId, 'string', 'each live turn carries its accepted verdict evidence')
    }

    for (const reviewer of reviewers) {
      if (reviewer.cause === 'interrupted') {
        await recordInterrupt(tower, { agentId: reviewer.agentId, reason: 'stop reviewer for test' })
      } else {
        await recordAttemptDeath(tower, {
          missionId: 'M1',
          rosterName: reviewer.name,
          agentId: reviewer.agentId,
          cause: reviewer.cause,
          message: `reviewer ended: ${reviewer.cause}`,
        })
      }
    }
    state = await tower.load()
    assert.equal(state.turns.length, reviewers.length + 1, 'no ending adds a turn')
    for (const reviewer of reviewers) {
      const [turn] = turnsFor(state, reviewer.agentId)
      assert.ok(turn, `turn exists for ${reviewer.name}`)
      assert.equal(turn.outcome, reviewer.expected, `${reviewer.cause} keeps its truthful turn outcome`)
      assert.ok(turn.closedAt >= turn.openedAt, `${reviewer.cause} stamps a truthful closedAt`)
      assert.equal(typeof turn.acceptedReviewId, 'string', 'the accepted verdict evidence stays on the record')
    }
    const attempts = state.attempts ?? []
    const interrupted = attempts.find((attempt) => attempt.agentId === 'agent-review-interrupt')
    assert.equal(interrupted?.cause, 'interrupted')
    assert.equal(attempts.find((attempt) => attempt.agentId === 'agent-review-crash')?.cause, 'crash')
    assert.equal(attempts.find((attempt) => attempt.agentId === 'agent-review-quota')?.cause, 'quota')
    assert.equal(attempts.find((attempt) => attempt.agentId === 'agent-review-cancel')?.cause, 'cancelled')
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})

test('#461 worker completion stays completed and worker death stays died', async () => {
  const { root, tower, wt, branch } = await completedWorthy('dsh-tower-turns-worker-unchanged-')
  try {
    const agentId = 'agent-worker-unchanged'
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-unchanged',
      role: 'worker',
      agentId,
      parentSessionId: 'tower-agent',
      cwd: wt,
      branch,
    })
    const completed = await tower.complete({ missionId: 'M1', agentId, report: 'done' })
    assert.equal(completed.mission.status, 'completed')
    let state = await tower.load()
    let turn = turnsFor(state, agentId)[0]
    assert.equal(turn.outcome, 'completed', 'tower_complete still closes the worker turn completed')
    assert.equal(turn.acceptedReviewId, undefined, 'worker completion never gains reviewer verdict evidence')
    assert.equal(validateState(state, tower.paths.state), state)

    // Retire the completed row so a second worker can be recorded on the same
    // mission for the ordinary-report death ending.
    await recordInterrupt(tower, { agentId, reason: 'retire completed worker for the test' })
    state = await tower.load()
    assert.equal(turnsFor(state, agentId)[0].outcome, 'completed', 'a later interrupt cannot rewrite a completed turn')

    const dyingAgentId = 'agent-worker-died'
    await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-died', agentId: dyingAgentId })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-died',
      role: 'worker',
      agentId: dyingAgentId,
      parentSessionId: 'tower-agent',
      cwd: wt,
      branch,
    })
    await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'worker-died',
      agentId: dyingAgentId,
      cause: 'report',
      message: 'worker ended its ordinary report without completing',
    })
    state = await tower.load()
    turn = turnsFor(state, dyingAgentId)[0]
    assert.equal(turn.outcome, 'died', 'a worker report without tower_complete is still died')
    assert.equal(turn.acceptedReviewId, undefined)
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})

test('#461 the report classification falls back to the accepted review ledger when a reviewer turn has no marker', async () => {
  const { root, tower, wt, branch } = await reviewable('dsh-tower-turns-review-fallback-')
  try {
    const agentId = 'agent-review-fallback'
    await recordReviewer(tower, wt, branch, 'reviewer-fallback', agentId)
    const submitted = await tower.submitReview(cleanVerdict(agentId))
    let state = await tower.load()
    const live = turnsFor(state, agentId)[0]
    assert.equal(live.acceptedReviewId, submitted.review.id)
    // Simulate an older/directly written document: only the accepted review
    // ledger row inside the open turn window remains as evidence.
    delete live.acceptedReviewId
    delete live.acceptedReviewAt
    fs.writeFileSync(tower.paths.state, JSON.stringify(state))

    await recordAttemptDeath(tower, {
      missionId: 'M1',
      rosterName: 'reviewer-fallback',
      agentId,
      cause: 'report',
      message: 'review complete without the additive marker',
    })
    state = await tower.load()
    assert.equal(turnsFor(state, agentId)[0].outcome, 'completed', 'the accepted review row inside the turn window is sufficient evidence')
    assert.equal(turnsFor(state, agentId)[0].acceptedReviewId, undefined, 'the fallback reads the ledger without inventing a marker')
    assert.equal(validateState(state, tower.paths.state), state)
  } finally {
    removeTemp(root)
  }
})
