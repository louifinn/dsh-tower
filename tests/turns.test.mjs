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
