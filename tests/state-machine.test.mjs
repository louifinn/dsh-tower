import './helpers/ptc-stub.mjs'
// Mission state machine: the documented transition table and the completion and
// merge entry points.
//
// Everything here drives the real `Tower` domain class against a real
// temporary git repository; no DSH runtime and no model calls.
// The former deterministic 200-step fuzz run now lives in
// tests/property/state-machine.prop.mjs, where fast-check can shrink a failing
// sequence instead of printing an unshrinkable loop.
// Run with: node --test tests/state-machine.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { MISSION_STATUSES } from '../app/tower.js'

// Independent copy of the documented table. Keep this explicit: the test must
// fail if the implementation quietly grows an extra transition. W3 (#149):
// `blocked` is derived from open blockers, so it is never a direct status patch
// target and its only direct move is `abandoned`; resuming is clear_blockers.
const EXPECTED_TRANSITIONS = {
  planned: ['active', 'paused', 'abandoned'],
  active: ['completed', 'paused', 'abandoned'],
  blocked: ['abandoned'],
  paused: ['active', 'planned', 'abandoned'],
  completed: ['active', 'abandoned'],
  merged: [],
  abandoned: [],
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-machine-') {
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

/** Drive one mission from `planned` to the requested non-terminal status. */
async function driveTo(tower, missionId, status) {
  const chains = {
    planned: [],
    active: [{ status: 'active' }],
    blocked: [{ status: 'active' }, { blocker: 'fixture blocker' }],
    paused: [{ status: 'active' }, { status: 'paused' }],
    completed: [{ status: 'active' }, { status: 'completed' }],
  }
  if (status === 'abandoned') {
    await tower.mission({ id: missionId, status: 'abandoned', note: 'terminal fixture' })
    return
  }
  for (const step of chains[status]) await tower.mission({ id: missionId, ...step })
}

/** Build one completed, clean-reviewed, merged mission and return its id. */
async function mergedMission(tower, repo, title) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const planned = await tower.plan({
    missions: [{ title, scope: [`${slug}/**`], tasks: ['work'] }],
  })
  const id = planned.missions[0].id
  const provisioned = await tower.provision({ missionId: id })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, slug), { recursive: true })
  fs.writeFileSync(path.join(wt, slug, 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', `${id} work`])
  await tower.mission({ id, status: 'active' })
  await tower.mission({ id, task_done: 'work' })
  await tower.recordSpawn({
    missionId: id,
    name: `worker-${id.toLowerCase()}`,
    role: 'worker',
    agentId: `agent-${id}`,
    parentSessionId: 'session-machine',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: id, agentId: `agent-${id}`, report: 'done' })
  await tower.submitReview({
    missionId: id,
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'fixture review',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'state-machine fixture has no independent reviewer',
  })
  const merged = await tower.merge({ missionId: id, activity: {} })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  return id
}

test('mission transitions: the full allowed/denied table matches the implementation', async () => {
  const { root, repo } = seedRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    const fromStatuses = ['planned', 'active', 'blocked', 'paused', 'completed']
    // One fresh mission per (from, to) pair, so an allowed transition can never
    // contaminate the next case.
    const pairs = []
    for (const from of fromStatuses) {
      for (const to of MISSION_STATUSES) pairs.push({ from, to })
    }
    const planned = await tower.plan({
      missions: pairs.map((pair, index) => ({
        title: `Case ${index}`,
        scope: [`case-${index}/**`],
      })),
    })
    const ids = planned.missions.map((mission) => mission.id)

    for (const [index, pair] of pairs.entries()) {
      const id = ids[index]
      await driveTo(tower, id, pair.from)
      const before = await tower.load()
      const beforeMission = before.missions.find((mission) => mission.id === id)
      assert.equal(beforeMission.status, pair.from, `${id} fixture status`)
      const beforeRevision = before.revision
      const allowed = EXPECTED_TRANSITIONS[pair.from].includes(pair.to)
      // Abandoning always needs a reason; supply it so the assertion is about
      // the transition, not about the note precondition.
      const patch = {
        id,
        status: pair.to,
        ...(pair.to === 'abandoned' ? { note: 'fuzz reason' } : {}),
        // #205: pausing a planned mission must carry the cause explicitly.
        ...(pair.from === 'planned' && pair.to === 'paused' ? { pause_cause: 'user' } : {}),
      }
      if (pair.to === 'blocked') {
        // Direct status "blocked" is always refused: the blockers are the state.
        await assert.rejects(
          () => tower.mission(patch),
          /blocked is derived from open blockers/,
          `${pair.from} -> blocked must name the blocker remedy`,
        )
        const afterDerived = await tower.load()
        assert.equal(afterDerived.missions.find((entry) => entry.id === id).status, pair.from)
        assert.equal(afterDerived.revision, beforeRevision)
        continue
      }
      if (allowed) {
        const updated = await tower.mission(patch)
        assert.equal(updated.mission.status, pair.to, `${pair.from} -> ${pair.to} must be allowed`)
      } else {
        await assert.rejects(
          () => tower.mission(patch),
          `expected ${pair.from} -> ${pair.to} to be rejected`,
        )
        const after = await tower.load()
        const mission = after.missions.find((entry) => entry.id === id)
        assert.equal(mission.status, pair.from, `denied ${pair.from} -> ${pair.to} must not change status`)
        assert.equal(after.revision, beforeRevision, `denied ${pair.from} -> ${pair.to} must not bump revision`)
      }
    }

    // Terminal statuses: merged and abandoned reject every direct patch.
    const mergedId = await mergedMission(tower, repo, 'Merged terminal')
    const abandoned = await tower.plan({ missions: [{ title: 'Abandoned terminal', scope: ['abandoned/**'] }] })
    const abandonedId = abandoned.missions[0].id
    await driveTo(tower, abandonedId, 'abandoned')
    for (const id of [mergedId, abandonedId]) {
      for (const to of MISSION_STATUSES) {
        await assert.rejects(() => tower.mission({ id, status: to }), `${id} is terminal; cannot move to ${to}`)
      }
    }
  } finally {
    removeTemp(root)
  }
})

// #219: a widen is not a status transition. It either keeps the receiver where
// it is (a planned edit, an active widen, or `keepStatus`) or moves a completed
// mission back to active so the fence can change — the table above stays the
// complete set of status edges.
test('#219 a widen changes the fence, never the status table', async () => {
  const { root, repo } = seedRepo('dsh-tower-machine-widen-')
  try {
    for (const file of ['src/a/a.txt', 'src/shared/s.txt', 'src/shared/deep/d.txt', 'other/o.txt']) {
      const target = path.join(repo, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, `${file}\n`)
    }
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'fixtures'])
    const tower = await Tower.open(repo)
    await tower.init({})
    const planned = await tower.plan({
      missions: [
        { title: 'Planned receiver', scope: ['src/a/**'] },
        { title: 'Neighbour', scope: ['src/shared/**'] },
        { title: 'Neighbour two', scope: ['src/shared/deep/**'] },
      ],
    })
    const [receiver, neighbour, neighbourTwo] = planned.missions.map((mission) => mission.id)

    // planned -> planned: an edit, not a transition.
    const edited = await tower.mission({ id: receiver, scope: ['src/**'], widen: { mode: 'defer-conflicts' } })
    assert.equal(edited.mission.status, 'planned')
    assert.equal(edited.mission.scopeGeneration, 2)
    assert.deepEqual(edited.widen.deferred, [neighbour, neighbourTwo])

    // active -> active: the widen starts nothing new.
    await tower.mission({ id: receiver, status: 'active' })
    const widened = await tower.mission({ id: receiver, scope: ['src/**', 'other/**'] })
    assert.equal(widened.mission.status, 'active')

    // completed -> active is the one edge a widen may take, and keepStatus skips it.
    await tower.mission({ id: receiver, status: 'completed' })
    const kept = await tower.mission({ id: receiver, scope: ['src/**', 'other/**', 'src/a/**'], widen: { keepStatus: true } })
    assert.equal(kept.mission.status, 'completed')
    assert.equal(kept.mission.scopeGeneration, 4)
    const resurfaced = await tower.mission({ id: receiver, scope: ['src/**', 'other/**', 'src/a/**', 'src/shared/**'] })
    assert.equal(resurfaced.mission.status, 'active', 'a completed widen without keepStatus returns to active')

    // Every edge a widen can take is either the same status or completed->active,
    // both of which the documented table already allows.
    for (const from of ['planned', 'active', 'completed']) {
      const to = from === 'completed' ? 'active' : from
      assert.ok(
        from === to || EXPECTED_TRANSITIONS[from].includes(to),
        `widen ${from}->${to} must not invent an edge`,
      )
    }
  } finally {
    removeTemp(root)
  }
})

test('tower_complete and tower_merge enforce their own state preconditions', async () => {
  const { root, repo } = seedRepo('dsh-tower-machine-entry-')
  try {
    // This test asserts the mandatory-review gate; opt back into it explicitly
    // because review is optional by default.
    fs.mkdirSync(path.join(repo, '.git', 'dsh-tower'), { recursive: true })
    fs.writeFileSync(
      path.join(repo, '.git', 'dsh-tower', 'config.json'),
      JSON.stringify({ review: { mode: 'required' } }),
    )
    const tower = await Tower.open(repo)
    await tower.init({})
    const planned = await tower.plan({
      missions: [
        { title: 'Complete entry', scope: ['complete/**'], tasks: ['work'] },
        { title: 'Blocked entry', scope: ['blocked/**'] },
      ],
    })
    const [completeId, blockedId] = planned.missions.map((mission) => mission.id)

    const provisioned = await tower.provision({ missionId: completeId })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'entry work'])
    await tower.mission({ id: completeId, status: 'active' })
    await tower.mission({ id: completeId, task_done: 'work' })
    await tower.recordSpawn({
      missionId: completeId,
      name: 'worker-entry',
      role: 'worker',
      agentId: 'agent-entry',
      parentSessionId: 'session-machine',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    const completed = await tower.complete({ missionId: completeId, agentId: 'agent-entry', report: 'done' })
    assert.equal(completed.mission.status, 'completed')
    await assert.rejects(
      () => tower.complete({ missionId: completeId, agentId: 'agent-entry', report: 'again' }),
      /already completed/,
    )

    // A reviewer cannot report completion for a mission it did not work on.
    await tower.recordSpawn({
      missionId: completeId,
      name: 'reviewer-entry',
      role: 'reviewer',
      agentId: 'agent-reviewer-entry',
      parentSessionId: 'session-machine',
      cwd: null,
      branch: provisioned.worktree.branch,
      reviewCommit: git(wt, ['rev-parse', 'HEAD']),
    })
    await assert.rejects(
      () => tower.complete({ missionId: completeId, agentId: 'agent-reviewer-entry', report: 'nope' }),
      /not a worker/,
    )

    // A blocked mission with a worker cannot complete until it is active again.
    await tower.mission({ id: blockedId, status: 'active' })
    await tower.recordSpawn({
      missionId: blockedId,
      name: 'worker-blocked',
      role: 'worker',
      agentId: 'agent-blocked',
      parentSessionId: 'session-machine',
      cwd: null,
      branch: null,
    })
    await tower.mission({ id: blockedId, blocker: 'waiting on upstream' })
    await assert.rejects(
      () => tower.complete({ missionId: blockedId, agentId: 'agent-blocked', report: 'nope' }),
      /unresolved blockers: waiting on upstream; clear the blockers to resume it/,
    )
    await tower.mission({ id: blockedId, clear_blockers: true })

    // tower_merge: closed missions are idempotent, half-done missions return
    // blockers instead of merging.
    const merged = await tower.merge({ missionId: completeId, activity: {} })
    assert.equal(merged.ok, false)
    assert.ok(merged.blockers.some((blocker) => blocker.code === 'no-review'))
    const stillPlanned = await tower.plan({ missions: [{ title: 'Never merged', scope: ['never/**'] }] })
    const notReady = await tower.merge({ missionId: stillPlanned.missions[0].id, activity: {} })
    assert.equal(notReady.ok, false)
    assert.ok(notReady.blockers.some((blocker) => blocker.code === 'mission-not-completed'))
  } finally {
    removeTemp(root)
  }
})
