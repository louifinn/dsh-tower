// M365 / #446: shared live-worker capacity and duplicate-adoption guards at the
// durable scheduler/manual ownership boundary. Uses the shipped in-memory plan
// harness; the real-repository tower_script scenarios live in
// tests/manual-ownership-registration.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlanTower, createFakeSchedulerRuntime } from './helpers/plan-harness.mjs'
import { tickScheduler, executeScheduledActions } from '../app/scheduler.js'
import { registerManualPlanAttempt } from '../app/plan-ownership.js'
import { validateState } from '../domain/state.js'

const ACTOR = { name: 'tower', role: 'tower' }

async function manual(tower, missionId, ref = `manual-${missionId}`) {
  return registerManualPlanAttempt(tower, {
    missionId,
    role: 'worker',
    actor: ACTOR,
    ref,
    reason: 'operator starts manual work',
    config: tower.config,
  })
}

test('manual live attempt consumes the shared ceiling; scheduler isolates that node and admits only independent nodes within remaining slots', async () => {
  const { tower } = await createPlanTower({ spawn: { maxLiveWorkers: 2 }, review: { mode: 'off' }, scheduler: { enabled: true, autoMerge: false } })
  const rt = createFakeSchedulerRuntime()
  tower.schedulerRuntime = rt
  await tower.plan({ missions: [
    { title: 'Manual node', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Scheduled node', scope: ['src/b.js'], tasks: ['b'] },
    { title: 'Queued node', scope: ['src/c.js'], tasks: ['c'] },
  ] })
  const registered = await manual(tower, 'M1')
  assert.equal(registered.owner, 'manual')
  let tick = await tickScheduler(tower, { now: 1000 })
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M2:spawn-worker'], 'one slot remains after the manual attempt; M3 waits')
  assert.deepEqual(rt.spawned.map((entry) => entry.missionId), ['M2'])
  let state = await tower.load({ persist: true })
  assert.equal(state.plan.attemptLog.filter((attempt) => attempt.missionId === 'M1').length, 1, 'scheduler never mints a duplicate for the manual-owned node')
  assert.equal(state.plan.attemptLog.find((attempt) => attempt.missionId === 'M1').owner, 'manual')
  assert.equal(state.plan.attemptLog.find((attempt) => attempt.missionId === 'M2').owner, 'scheduler')
  assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
  tick = await tickScheduler(tower, { now: 1100 })
  assert.equal(tick.actions.some((entry) => entry.missionId === 'M3'), false, 'no free slot remains while manual + scheduled attempts are live')
  state = await tower.load({ persist: true })
  assert.equal(state.plan.attemptLog.filter((attempt) => attempt.missionId === 'M3').length, 0)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('scheduled live attempt drives the same ceiling and manual registration refuses over-budget or duplicate ownership without writes', async () => {
  const { tower } = await createPlanTower({ spawn: { maxLiveWorkers: 1 }, review: { mode: 'off' }, scheduler: { enabled: true, autoMerge: false } })
  const rt = createFakeSchedulerRuntime()
  tower.schedulerRuntime = rt
  await tower.plan({ missions: [
    { title: 'Scheduled owner', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Manual contender', scope: ['src/b.js'], tasks: ['b'] },
  ] })
  const tick = await tickScheduler(tower, { now: 2000 })
  assert.deepEqual(tick.actions.map((entry) => entry.missionId), ['M1'])
  assert.equal(rt.spawned.length, 1)
  const before = await tower.load()
  await assert.rejects(
    () => manual(tower, 'M2'),
    (error) => error.code === 'worker-limit' && error.details?.max === 1 && error.details?.reason === 'shared-live-worker-limit',
  )
  const afterCapacity = await tower.load()
  assert.equal(afterCapacity.revision, before.revision, 'over-budget manual registration wrote nothing')
  assert.equal(afterCapacity.plan.attemptLog.some((attempt) => attempt.missionId === 'M2'), false)
  assert.equal(afterCapacity.roster.some((row) => row.missionId === 'M2'), false)
  await assert.rejects(
    () => manual(tower, 'M1'),
    (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-active' && error.details?.attemptId === 'plan-attempt-1-M1-worker',
  )
  const state = await tower.load()
  assert.equal(state.plan.attemptLog.length, 1)
  assert.equal(state.plan.attemptLog[0].owner, 'scheduler')
  assert.equal(state.plan.attemptLog[0].actionId, tick.actions[0].actionId)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('manual registration atomically supersedes an unclaimed scheduler intent and its stale claim cannot launch a Host worker', async () => {
  const { tower } = await createPlanTower({ spawn: { maxLiveWorkers: 1 }, review: { mode: 'off' }, scheduler: { enabled: true, autoMerge: false } })
  const rt = createFakeSchedulerRuntime()
  tower.schedulerRuntime = rt
  await tower.plan({ missions: [{ title: 'Race node', scope: ['src/a.js'], tasks: ['a'] }] })
  const tick = await tickScheduler(tower, { now: 3000, executeActions: false })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  const pendingAction = tick.actions[0]
  const before = await tower.load({ persist: true })
  assert.equal(before.scheduler.pending.length, 1)
  assert.equal(before.scheduler.pending[0].actionId, pendingAction.actionId)
  const registered = await manual(tower, 'M1', 'manual-wins-race')
  assert.equal(registered.owner, 'manual')
  let state = await tower.load({ persist: true })
  assert.equal(state.scheduler.pending.length, 0, 'the competing unclaimed intent was removed in the same manual registration transaction')
  const cancelledRow = state.scheduler.attempts.find((row) => row.attemptId === pendingAction.actionId)
  assert.equal(cancelledRow.state, 'cancelled')
  assert.equal(cancelledRow.cause, 'superseded')
  assert.equal(state.scheduler.running.some((run) => run.actionId === pendingAction.actionId), false)
  assert.equal(state.plan.attemptLog.length, 1, 'no scheduler attempt was minted alongside the manual attempt')
  assert.equal(state.plan.attemptLog[0].attemptId, registered.attemptId)
  // Even replaying the old in-memory tick action cannot spawn or mint a second attempt.
  const executed = await executeScheduledActions(tower, [pendingAction], { now: 3100, runtime: rt })
  assert.equal(executed.length, 1)
  assert.equal(executed[0].ok, false)
  assert.equal(executed[0].stale, true)
  assert.equal(rt.spawned.length, 0, 'no Host/runtime launch for the superseded intent')
  state = await tower.load({ persist: true })
  assert.equal(state.plan.attemptLog.length, 1)
  assert.equal(state.plan.attemptLog[0].owner, 'manual')
  assert.equal(state.roster?.length ?? 0, 0)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})
