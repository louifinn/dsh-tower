// R424 rework regressions for the autonomous scheduler (M326, ADR 0018):
// durable reviewer holds, action revalidation, liveness reconciliation and
// atomic dependency removal.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlanTower, createFakeSchedulerRuntime, settleFakeWorker } from './helpers/plan-harness.mjs'
import { tickScheduler, executeScheduledActions, claimScheduledAction } from '../app/scheduler.js'
import { hotEditPlan } from '../app/plan-control.js'
import { runPlanReviewRound } from '../app/plan-review.js'
import { applyHotEdit } from '../domain/plan/edit.js'
import { validateState } from '../domain/state.js'
import { ensurePlanState, ensureSchedulerState, syncPlanState } from '../domain/plan/state.js'
import { addSchedulerHold, activeSchedulerHold } from '../domain/plan/reconcile.js'

async function adversarialHarness(overrides = {}) {
  const harness = await createPlanTower({
    review: { mode: 'required', ...(overrides.review ?? {}) },
    scheduler: { autoMerge: true, ...(overrides.scheduler ?? {}) },
    spawn: { maxLiveWorkers: 1, ...(overrides.spawn ?? {}) },
    ...(overrides.plan ? { plan: overrides.plan } : {}),
  })
  const rt = createFakeSchedulerRuntime()
  harness.tower.schedulerRuntime = rt
  harness.tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  return { ...harness, rt }
}

/** A tower with M1 completed and awaiting its first scheduled reviewer. */
async function awaitingReview() {
  const harness = await adversarialHarness()
  const { tower, rt } = harness
  let now = Date.now() + 5000
  const controls = {
    now: () => now,
    tick: async (extra = {}) => { now += 100; return tickScheduler(tower, { now, ...extra }) },
    advance: (ms) => { now += ms; return now },
  }
  await tower.plan({ missions: [{ title: 'Reviewed work', scope: ['src/a.js'], tasks: ['a'] }] })
  await controls.tick() // admit + execute worker spawn
  await controls.tick() // promote to running
  await settleFakeWorker(tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  return { ...harness, ...controls }
}

test('F326-1 reviewer spawn failure writes a durable hold; later ticks/unrelated edits never re-admit until explicit resume', async () => {
  const h = await awaitingReview()
  const { tower, rt } = h
  const originalSpawn = rt.spawnScheduledAgent.bind(rt)
  let failCalls = 0
  rt.spawnScheduledAgent = async () => { failCalls += 1; return { ok: false, error: { code: 'provider-capacity', message: 'no reviewer capacity' } } }
  let t = await h.tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}:${a.role}`), ['M1:spawn-reviewer:reviewer'])
  let state = await tower.load()
  const firstAction = t.actions[0].actionId
  const hold = state.scheduler.holds.find((entry) => entry.missionId === 'M1')
  assert.ok(hold, 'reviewer spawn failure records a durable hold')
  assert.equal(hold.kind, 'reviewer-spawn-failed')
  assert.equal(failCalls, 1)
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.running.filter((run) => run.role === 'reviewer').length, 0)
  assert.equal(state.scheduler.attempts.filter((a) => a.role === 'reviewer' && a.missionId === 'M1').length, 1)
  assert.equal(state.scheduler.attempts.find((a) => a.attemptId === firstAction).state, 'failed')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'reviewer-spawn-failed' && n.missionId === 'M1'), true)
  assert.equal(state.missions[0].status, 'completed', 'reviewer failure never rewrites completed history')
  // One reconcile tick reflects the hold in the projection; after that, held ticks are unchanged.
  t = await h.tick()
  assert.equal(t.actions.length, 0)
  state = await tower.load()
  const afterFailureRevision = state.revision
  for (let i = 0; i < 3; i += 1) {
    t = await h.tick()
    assert.equal(t.actions.length, 0, 'a held reviewer is not re-admitted on later ticks')
  }
  state = await tower.load()
  assert.equal(state.revision, afterFailureRevision, 'idle ticks under the hold make no unrelated state writes')
  assert.equal(failCalls, 1)
  assert.equal(state.scheduler.attempts.filter((a) => a.role === 'reviewer' && a.missionId === 'M1').length, 1)
  // Unrelated graph work (deferred M2) bumps the plan revision but does not clear M1's hold.
  await hotEditPlan(tower, { expectedRevision: 1, operations: [
    { op: 'add', mission: { title: 'Deferred other', kind: 'build', scope: ['src/b.js'], tasks: ['b'] } },
    { op: 'defer', missionId: 'M2', deferred: true },
  ] })
  state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.equal(state.scheduler.holds.some((entry) => entry.missionId === 'M1' && entry.kind === 'reviewer-spawn-failed'), true)
  t = await h.tick()
  assert.equal(t.actions.length, 0)
  assert.equal(failCalls, 1)
  // Explicit human/tower resume releases the hold; completed status/history stays intact.
  const resumed = await hotEditPlan(tower, { expectedRevision: 2, operations: [{ op: 'resume', missionId: 'M1' }] })
  assert.equal(resumed.planRevision, 3)
  state = await tower.load()
  assert.equal(state.missions.find((m) => m.id === 'M1').status, 'completed')
  assert.equal(state.scheduler.holds.some((entry) => entry.missionId === 'M1'), false)
  rt.spawnScheduledAgent = originalSpawn
  t = await h.tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}:${a.role}`), ['M1:spawn-reviewer:reviewer'])
  assert.notEqual(t.actions[0].actionId, firstAction, 'resume records a fresh attempt/action id')
  state = await tower.load()
  assert.equal(failCalls, 1, 'only the resumed action reached the runtime again')
  assert.equal(state.scheduler.attempts.filter((a) => a.role === 'reviewer' && a.missionId === 'M1').length, 2)
})

test('F326-1/#451 reviewer liveness gone/unknown blocks with attention under its durable owner instead of fabricating a reviewer death/hold', async () => {
  const h = await awaitingReview()
  const { tower, rt } = h
  let t = await h.tick()
  const firstAction = t.actions[0].actionId
  t = await h.tick()
  let state = await tower.load()
  assert.equal(state.scheduler.running.find((run) => run.role === 'reviewer' && run.missionId === 'M1')?.phase, 'running')
  await settleFakeWorker(tower, 'reviewer-M1-2', { cause: 'crash', state: 'failed' })
  t = await h.tick()
  state = await tower.load()
  // #451: absent/ended derived observations never settle a durable active
  // attempt as died; the same scheduler-owned reviewer attempt stays active,
  // blocked with attention, and is never auto-respawned or replaced.
  const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer' && entry.missionId === 'M1')
  assert.ok(reviewerAttempt)
  assert.equal(reviewerAttempt.state, 'active')
  assert.equal(reviewerAttempt.owner, 'scheduler')
  assert.equal(reviewerAttempt.terminalOutcome, 'unknown')
  assert.equal(reviewerAttempt.recovery.outcome, 'unknown')
  assert.equal(state.scheduler.holds.some((entry) => entry.missionId === 'M1'), false, 'no reviewer-died hold fabricated from unknown liveness')
  assert.equal(state.scheduler.running.filter((run) => run.role === 'reviewer').length, 1)
  assert.equal(state.scheduler.running.find((run) => run.role === 'reviewer')?.phase, 'unverified')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'reviewer-died' && n.missionId === 'M1'), false)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'reviewer-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown'), true)
  const tracked = state.scheduler.attempts.find((a) => a.attemptId === firstAction)
  assert.notEqual(tracked.state, 'died')
  assert.equal(state.missions[0].status, 'completed')
  const heldRevision = state.revision
  const reviewerCalls = rt.spawned.filter((a) => a.role === 'reviewer').length
  for (let i = 0; i < 3; i += 1) {
    t = await h.tick()
    assert.equal(t.actions.length, 0)
  }
  state = await tower.load()
  assert.equal(state.revision, heldRevision, 'repeated unknown ticks make no unrelated state writes')
  assert.equal(rt.spawned.filter((a) => a.role === 'reviewer').length, reviewerCalls)
  assert.equal(state.plan.attemptLog.filter((entry) => entry.role === 'reviewer' && entry.missionId === 'M1').length, 1)
  // An annotation is not an operator ownership decision: it must not clear the
  // active unknown attempt or auto-spawn a replacement reviewer.
  await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'reviewer infrastructure restored; retry' }] })
  state = await tower.load()
  assert.equal(state.missions[0].status, 'completed')
  t = await h.tick()
  assert.deepEqual(t.actions, [], 'the recorded active reviewer attempt still blocks automatic replacement')
  state = await tower.load()
  assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).state, 'active')
  assert.equal(state.plan.attemptLog.filter((entry) => entry.role === 'reviewer' && entry.missionId === 'M1').length, 1)
  assert.equal(rt.spawned.filter((a) => a.role === 'reviewer').length, reviewerCalls)
})

test('F326-1/#451 reviewer crash between intent and record keeps the recorded attempt explicitly pending/unknown without a fabricated death/hold or auto-respawn', async () => {
  const h = await awaitingReview()
  const { tower, rt } = h
  const originalSpawn = rt.spawnScheduledAgent.bind(rt)
  rt.spawnScheduledAgent = async () => ({ ok: true })
  let t = await h.tick()
  const actionId = t.actions[0].actionId
  let state = await tower.load()
  assert.equal(state.scheduler.pending.length, 1)
  assert.equal(state.plan.attemptLog.filter((entry) => entry.role === 'reviewer' && entry.missionId === 'M1').length, 1, 'the claim committed its write-ahead durable reviewer attempt')
  t = await h.tick()
  assert.equal(t.actions.length, 0, 'no duplicate or fabricated death')
  t = await h.tick({ now: h.advance(61_000) })
  state = await tower.load()
  const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer' && entry.missionId === 'M1')
  assert.ok(reviewerAttempt)
  assert.equal(reviewerAttempt.state, 'active')
  assert.equal(reviewerAttempt.owner, 'scheduler')
  assert.equal(reviewerAttempt.terminalOutcome, 'unknown')
  assert.equal(reviewerAttempt.recovery.outcome, 'unknown')
  assert.equal(reviewerAttempt.recovery.reason, 'runtime-identity-unknown')
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.holds.some((entry) => entry.missionId === 'M1'), false, 'no reviewer-crash hold fabricated')
  assert.equal(state.scheduler.attempts.find((a) => a.attemptId === actionId)?.state === 'died', false, 'no scheduler death row fabricated')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'reviewer-crash-no-record'), false)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'reviewer-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.running.filter((run) => run.role === 'reviewer').length, 1)
  assert.equal(state.scheduler.running.find((run) => run.role === 'reviewer')?.phase, 'unverified')
  const pendingRevision = state.revision
  const pendingCalls = rt.spawned.filter((a) => a.role === 'reviewer').length
  for (let i = 0; i < 2; i += 1) {
    t = await h.tick()
    assert.equal(t.actions.length, 0)
  }
  state = await tower.load()
  assert.equal(state.revision, pendingRevision, 'repeated grace/pending ticks are idempotent')
  assert.equal(state.plan.attemptLog.filter((entry) => entry.role === 'reviewer' && entry.missionId === 'M1').length, 1)
  assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).state, 'active')
  assert.equal(rt.spawned.filter((a) => a.role === 'reviewer').length, pendingCalls)
  rt.spawnScheduledAgent = originalSpawn
})

test('F326-6 removing a mission removes it from live dependency targets in the same atomic transaction', async () => {
  const { tower } = await createPlanTower()
  await tower.plan({ missions: [
    { title: 'Keep', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Removable', scope: ['src/b.js'], tasks: ['b'] },
  ] })
  let state = await tower.load()
  const revision = state.plan.revision
  const before = JSON.stringify({ missions: state.missions, plan: state.plan })
  const operations = [
    { op: 'remove', missionId: 'M2' },
    { op: 'add', mission: { title: 'Depends on removed', kind: 'build', scope: ['src/c.js'], tasks: ['c'], deps: ['M2'] } },
  ]
  await assert.rejects(() => hotEditPlan(tower, { expectedRevision: revision, operations }), (error) => error.code === 'plan-edit-refused' && error.details.reason === 'missing-dependency' && /M2/.test(error.message))
  state = await tower.load()
  assert.equal(JSON.stringify({ missions: state.missions, plan: state.plan }), before, 'refusal is atomic; M2 is not removed')
  await assert.rejects(() => hotEditPlan(tower, { expectedRevision: revision, operations: [
    { op: 'remove', missionId: 'M2' },
    { op: 'rewire', missionId: 'M1', deps: ['M2'] },
  ] }), (error) => error.code === 'plan-edit-refused' && error.details.reason === 'missing-dependency')
  state = await tower.load()
  assert.equal(JSON.stringify({ missions: state.missions, plan: state.plan }), before)
  const accepted = await hotEditPlan(tower, { expectedRevision: revision, operations: [
    { op: 'remove', missionId: 'M2' },
    { op: 'add', mission: { title: 'Survivor dependant', kind: 'build', scope: ['src/c.js'], tasks: ['c'], deps: ['M1'] } },
  ] })
  assert.equal(accepted.planRevision, revision + 1)
  state = await tower.load()
  assert.deepEqual(state.missions.map((m) => m.id), ['M1', 'M2'], 'the removed id is reused only by the newly added mission, never as a stale live dependency target')
  assert.equal(state.missions[1].title, 'Survivor dependant')
  assert.deepEqual(state.missions[1].deps, ['M1'])
  // Archived terminal ids remain valid dependency targets by design.
  const base = { schemaVersion: 5, revision: 1, base: 'main', towerAgentId: 'agent-tower', missions: [{ id: 'M1', title: 'One', kind: 'build', status: 'planned', scope: ['src/a.js'], tasks: [{ text: 'a', status: 'open' }], deps: [], notes: [], blockers: [], reviews: [], references: [], context: '', updatedAt: 1 }], roster: [], reviews: [] }
  ensurePlanState(base, 1)
  syncPlanState(base, 1)
  const withArchive = applyHotEdit(base, { expectedRevision: 0, operations: [{ op: 'add', mission: { title: 'Depends on archived', kind: 'build', scope: ['src/c.js'], tasks: ['c'], deps: ['M9'] } }] }, { now: 10, knownTerminalIds: ['M9'] })
  assert.deepEqual(withArchive.state.missions[1].deps, ['M9'])
})

test('F326-3 queued spawn is superseded by a hot edit under the lock: no worker side effect from the stale action', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower, rt } = harness
  tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  await tower.plan({ missions: [{ title: 'Race target', scope: ['src/a.js'], tasks: ['a'] }] })
  const now = Date.now() + 1000
  let t = await tickScheduler(tower, { now, executeActions: false })
  assert.deepEqual(t.actions.map((a) => `${a.kind}:${a.planRevision}`), ['spawn-worker:1'])
  assert.equal(rt.spawned.length, 0)
  let state = await tower.load()
  assert.equal(state.scheduler.pending.length, 1)
  assert.equal(state.scheduler.pending[0].claimedAt, undefined)
  // Plan-bearing hot edit after admission but before the runtime is invoked.
  const edited = await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'Edited before execution' }] })
  assert.equal(edited.planRevision, 2)
  const executed = await executeScheduledActions(tower, t.actions, { now: now + 50, runtime: rt })
  assert.equal(executed.length, 1)
  assert.equal(executed[0].ok, false)
  assert.equal(executed[0].stale, true)
  assert.equal(executed[0].superseded, true)
  assert.equal(executed[0].reason, 'plan-revision-changed')
  assert.equal(rt.spawned.length, 0, 'the stale queued action never reached the runtime spawn side effect')
  state = await tower.load()
  assert.equal(state.missions[0].status, 'planned')
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.running.length, 0)
  assert.equal((state.roster ?? []).length, 0)
  const cancelled = state.scheduler.attempts.find((a) => a.attemptId === t.actions[0].actionId)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.cause, 'superseded')
  // A fresh tick under the new revision admits and executes with a new action id.
  t = await tickScheduler(tower, { now: now + 100, runtime: rt })
  assert.equal(t.actions[0].actionId !== executed[0].actionId, true)
  assert.equal(t.actions[0].planRevision, 2)
  assert.equal(rt.spawned.length, 1)
  assert.equal(rt.spawned[0].planRevision, 2)
})

test('F326-3 queued action is superseded by same-revision digest drift and by a new durable hold', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower, rt } = harness
  await tower.plan({ missions: [{ title: 'Drift target', scope: ['src/a.js'], tasks: ['a'] }] })
  const now = Date.now() + 2000
  let t = await tickScheduler(tower, { now, executeActions: false })
  // Legacy mission.update style plan-bearing write: same plan.revision, no plan.digest sync.
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.missions[0].context = 'legacy mission.update changed context during the race'
    state.missions[0].updatedAt = now + 1
    state.revision += 1
    state.updatedAt = now + 1
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  let executed = await executeScheduledActions(tower, t.actions, { now: now + 20, runtime: rt })
  assert.equal(executed[0].reason, 'plan-content-changed')
  assert.equal(rt.spawned.length, 0)
  let state = await tower.load()
  assert.equal(state.missions[0].status, 'planned')
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.running.length, 0)
  // New intent, then a durable hold arrives before execution.
  const now2 = now + 200
  t = await tickScheduler(tower, { now: now2, executeActions: false })
  assert.equal(t.actions.length, 1)
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    draft.scheduler.holds.push({ missionId: 'M1', kind: 'worker-hold-test', reason: 'new durable hold arrived after admission', at: now2 + 10, planRevision: draft.plan.revision })
    draft.revision += 1
    draft.updatedAt = now2 + 10
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
  })
  executed = await executeScheduledActions(tower, t.actions, { now: now2 + 20, runtime: rt })
  assert.equal(executed[0].stale, true)
  assert.match(executed[0].reason, /^hold:/)
  assert.equal(rt.spawned.length, 0)
  state = await tower.load()
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.running.length, 0)
})

test('F326-3 queued merge is superseded when a hot edit invalidates the plan-review pass that admitted it', async () => {
  const harness = await adversarialHarness({ plan: { autoReview: { enabled: true, maxRounds: 3, timeoutMs: 5000, reviewerModel: 'rev' } }, review: { mode: 'off' } })
  const { tower, rt } = harness
  tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  await tower.plan({ missions: [{ title: 'Merge race', scope: ['src/a.js'], tasks: ['a'] }] })
  let now = Date.now() + 3000
  const pass = { reviewer: { agentId: 'race-reviewer-1', name: 'race-reviewer', preset: 'tower-reviewer', model: 'review-model', route: { provider: 'review-p', model: 'review-model' } }, verdict: { verdict: 'pass', findings: [], reviseSuggestions: [], risks: [], questions: [] } }
  let reviewed = await runPlanReviewRound(tower, { now: now += 10, runner: async () => pass })
  assert.equal(reviewed.status, 'passed')
  // Spawn and complete the worker under the passed revision.
  let t = await tickScheduler(tower, { now: now += 10 })
  assert.equal(t.actions[0].kind, 'spawn-worker')
  await settleFakeWorker(tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  // Admit the merge without executing it.
  t = await tickScheduler(tower, { now: now += 100, executeActions: false })
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}:p${a.planRevision}`), ['M1:merge:p1'])
  let mergeCalls = 0
  rt.mergeScheduledAction = async () => { mergeCalls += 1; return { ok: true } }
  // A completed-mission annotation is a legal hot edit; it creates plan revision 2 and re-arms auto review.
  await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'late edit invalidates the review pass' }] })
  let state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.equal(state.plan.review.status, 'pending')
  const executed = await executeScheduledActions(tower, t.actions, { now: now += 100, runtime: rt })
  assert.equal(executed[0].stale, true)
  assert.equal(executed[0].reason, 'plan-revision-changed')
  assert.equal(mergeCalls, 0, 'the stale merge never reaches the merge side effect')
  state = await tower.load()
  assert.equal(state.missions[0].status, 'completed', 'mission was not merged by the stale action')
  assert.equal(state.scheduler.pending.length, 0)
  // Fresh review pass is required before a new merge admission.
  t = await tickScheduler(tower, { now: now += 100, executeActions: false })
  assert.equal(t.actions.length, 0)
  reviewed = await runPlanReviewRound(tower, { now: now += 10, runner: async () => ({ ...pass, reviewer: { ...pass.reviewer, agentId: 'race-reviewer-2' } }) })
  assert.equal(reviewed.status, 'passed')
  assert.equal(reviewed.planRevision, 2)
  t = await tickScheduler(tower, { now: now += 100, executeActions: false })
  assert.deepEqual(t.actions.map((a) => `${a.kind}:p${a.planRevision}`), ['merge:p2'])
})

test('F326-4/#451 worker gone/unknown with a stale active roster row becomes blocked/attention under its durable owner; verified live is kept', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower, rt } = harness
  await tower.plan({ missions: [{ title: 'Host liveness', scope: ['src/a.js'], tasks: ['a'] }] })
  let now = Date.now() + 4000
  await tickScheduler(tower, { now: now += 100 })
  await tickScheduler(tower, { now: now += 100 })
  let state = await tower.load()
  const run = state.scheduler.running.find((r) => r.missionId === 'M1')
  assert.equal(run.phase, 'running')
  assert.equal(run.agentId, 'agent-worker-M1-1')
  // Verified live: idle ticks keep the run and cause no state churn.
  const liveRevision = state.revision
  let t = await tickScheduler(tower, { now: now += 100 })
  state = await tower.load()
  assert.equal(t.changed, false)
  assert.equal(state.revision, liveRevision)
  assert.equal(state.scheduler.running[0].phase, 'running')
  // Host loses the agent while the durable roster row still says active/reserved.
  tower.__planFakeLiveAgents.delete(run.agentId)
  const staleRow = state.roster.find((row) => row.name === run.rosterName)
  assert.ok(['active', 'reserved'].includes(staleRow.state), 'roster row is deliberately stale')
  t = await tickScheduler(tower, { now: now += 100 })
  state = await tower.load()
  assert.equal(t.actions.length, 0)
  // #451: absent/gone liveness is never fabricated into death/pause/retry.
  const attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
  assert.equal(attempt.state, 'active')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.terminalOutcome, 'unknown')
  assert.equal(attempt.recovery.outcome, 'unknown')
  assert.equal(state.missions[0].status, 'active')
  assert.equal(state.missions[0].pauseCause, undefined)
  assert.equal(state.scheduler.running.length, 1)
  assert.equal(state.scheduler.running[0].phase, 'unverified')
  assert.notEqual(state.scheduler.attempts.find((a) => a.role === 'worker' && a.missionId === 'M1').state, 'died')
  assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-died'), false)
  assert.equal(state.roster.find((row) => row.name === run.rosterName).state, staleRow.state, 'a stale roster row is not required to change for liveness reconciliation')
  const unknownRevision = state.revision
  t = await tickScheduler(tower, { now: now += 100 })
  state = await tower.load()
  assert.equal(t.actions.length, 0)
  assert.equal(state.revision, unknownRevision, 'repeated unknown observation is never retried or rewritten')
  assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1').length, 1)
  assert.equal(rt.spawned.length, 1)
})

test('F326-4/#451 unknown/unavailable/absent liveness stays unverified and never live proof or a fabricated death', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower, rt } = harness
  await tower.plan({ missions: [{ title: 'Unknown liveness', scope: ['src/a.js'], tasks: ['a'] }] })
  let now = Date.now() + 5000
  await tickScheduler(tower, { now: now += 100 })
  await tickScheduler(tower, { now: now += 100 })
  let state = await tower.load()
  const agentId = state.scheduler.running[0].agentId
  let t = await tickScheduler(tower, { now: now += 100, liveness: { status: 'unavailable', reason: 'agents-registry-unavailable', agents: {} } })
  state = await tower.load()
  assert.equal(state.scheduler.running.length, 1)
  assert.equal(state.scheduler.running[0].phase, 'unverified')
  assert.equal(state.missions[0].status, 'active', 'unknown liveness is not fabricated into a death')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.attempts.find((a) => a.role === 'worker' && a.missionId === 'M1').state, 'started')
  const unknownRevision = state.revision
  t = await tickScheduler(tower, { now: now += 100, liveness: { status: 'unreadable', reason: 'agents-list-threw', agents: {} } })
  state = await tower.load()
  // #451 F370-1 note: an ongoing unknown streak keeps the freshest bounded
  // reason/source instead of pinning the first stale reason; it still never
  // duplicates attention, fabricates death or respawns.
  assert.equal(t.changed, true, 'a different unknown reason refreshes the bounded overlay')
  assert.equal(state.revision, unknownRevision + 1)
  assert.equal(state.plan.attemptLog.find((entry) => entry.missionId === 'M1').recovery.outcome, 'unknown')
  assert.equal(state.plan.attemptLog.find((entry) => entry.missionId === 'M1').recovery.reason, 'liveness-unreadable')
  assert.equal(state.scheduler.running.length, 1)
  assert.equal(state.scheduler.running[0].phase, 'unverified')
  assert.equal(state.scheduler.needsHuman.filter((n) => n.kind === 'worker-liveness-unknown' && n.missionId === 'M1').length, 1)
  assert.equal(state.missions[0].status, 'active')
  assert.equal(rt.spawned.length, 1, 'unknown liveness never causes respawn')
  t = await tickScheduler(tower, { now: now += 100, liveness: { status: 'unreadable', reason: 'agents-list-threw', agents: {} } })
  state = await tower.load()
  assert.equal(t.changed, false, 'identical unknown observation makes no state write')
  assert.equal(state.revision, unknownRevision + 1)
  // Observation recovers: same tracked run becomes verified live again and the alert resolves.
  t = await tickScheduler(tower, { now: now += 100, liveness: { status: 'available', agents: { [agentId]: { state: 'live', status: 'running' } } } })
  state = await tower.load()
  assert.equal(state.scheduler.running[0].phase, 'running')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-liveness-unknown'), false)
  // Later an available observation reports the agent absent: #451 never
  // fabricates death; the same active attempt stays blocked under its owner.
  t = await tickScheduler(tower, { now: now += 100, liveness: { status: 'available', agents: { [agentId]: { state: 'absent' } } } })
  state = await tower.load()
  assert.equal(state.scheduler.running.length, 1)
  assert.equal(state.scheduler.running[0].phase, 'unverified')
  assert.equal(state.missions[0].status, 'active')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-liveness-unknown'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-died'), false)
  const attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
  assert.equal(attempt.state, 'active')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.terminalOutcome, 'unknown')
  assert.equal(attempt.recovery.outcome, 'unknown')
  assert.equal(rt.spawned.length, 1)
})

test('F326-4/#451 stale active reviewer absent from Host stays tracked unverified with attention instead of a fabricated reviewer-died hold', async () => {
  const h = await awaitingReview()
  const { tower, rt } = h
  let t = await h.tick() // reviewer spawn
  t = await h.tick()
  let state = await tower.load()
  const reviewerRun = state.scheduler.running.find((run) => run.role === 'reviewer')
  assert.equal(reviewerRun.phase, 'running')
  tower.__planFakeLiveAgents.delete(reviewerRun.agentId)
  t = await h.tick()
  state = await tower.load()
  assert.equal(state.scheduler.running.filter((run) => run.role === 'reviewer').length, 1)
  assert.equal(state.scheduler.running.find((run) => run.role === 'reviewer').phase, 'unverified')
  assert.equal(state.scheduler.holds.some((hold) => hold.missionId === 'M1' && hold.kind === 'reviewer-died'), false)
  assert.notEqual(state.scheduler.attempts.find((a) => a.role === 'reviewer' && a.missionId === 'M1').state, 'died')
  const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer' && entry.missionId === 'M1')
  assert.equal(reviewerAttempt.state, 'active')
  assert.equal(reviewerAttempt.owner, 'scheduler')
  assert.equal(reviewerAttempt.recovery.outcome, 'unknown')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'reviewer-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown'), true)
  const revision = state.revision
  for (let i = 0; i < 2; i += 1) {
    t = await h.tick()
    assert.equal(t.actions.length, 0)
  }
  assert.equal((await tower.load()).revision, revision)
  assert.equal(rt.spawned.filter((a) => a.role === 'reviewer').length, 1)
})

test('F326-3 action gate keeps claim + runtime side effect atomic with a concurrent hot edit', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower, rt } = harness
  await tower.plan({ missions: [{ title: 'Serialized race', scope: ['src/a.js'], tasks: ['a'] }] })
  let enteredResolve
  const entered = new Promise((resolve) => { enteredResolve = resolve })
  let releaseResolve
  const release = new Promise((resolve) => { releaseResolve = resolve })
  const delayed = {
    ...rt,
    async spawnScheduledAgent(towerArg, action) {
      enteredResolve()
      await release
      return rt.spawnScheduledAgent(towerArg, action)
    },
  }
  const now = Date.now() + 1000
  const ticking = tickScheduler(tower, { now, runtime: delayed })
  await entered
  // The runtime side effect is in flight under the process action gate. A concurrent hot edit must wait.
  let editSettled = false
  const editPromise = hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'edited only after the in-flight side effect settled' }] }).then((value) => { editSettled = true; return value })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(editSettled, false, 'hot edit waits while the claimed side effect is executing')
  releaseResolve()
  const [tickResult, editResult] = await Promise.all([ticking, editPromise])
  assert.equal(tickResult.executed[0].ok, true)
  assert.equal(editResult.planRevision, 2)
  const state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.equal(state.missions[0].notes.some((note) => /in-flight side effect settled/.test(note)), true)
  assert.equal(rt.spawned.length, 1, 'the side effect started before the edit and is not applied twice')
  assert.equal(rt.spawned[0].planRevision, 1)
  assert.equal(state.scheduler.pending.length, 1, 'spawn record retires the intent on the next reconcile tick')
  // The run spawned before the edit is still tracked; the new revision is not spawned again for it.
  await tickScheduler(tower, { now: now + 100, runtime: rt })
  assert.equal(rt.spawned.length, 1)
  assert.equal((await tower.load()).scheduler.pending.length, 0)
})

test('F326-3 deferred cold-owner action releases its claim, stays pending without death, and re-executes once when a live runtime returns', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower, rt } = harness
  await tower.plan({ missions: [{ title: 'Deferred', scope: ['src/a.js'], tasks: ['a'] }] })
  let calls = 0
  const deferredRuntime = { async spawnScheduledAgent() { calls += 1; return { ok: false, deferred: true, reason: 'owner-not-live' } } }
  const now = Date.now() + 1000
  let t = await tickScheduler(tower, { now, runtime: deferredRuntime })
  assert.equal(t.executed[0].deferred, true)
  let state = await tower.load()
  assert.equal(state.scheduler.pending.length, 1)
  const actionId = state.scheduler.pending[0].actionId
  assert.equal(state.scheduler.pending[0].claimedAt, undefined, 'deferred intent releases its claim')
  assert.equal(state.scheduler.pending[0].deferredAt, now)
  assert.equal(state.missions[0].status, 'planned')
  assert.equal(state.scheduler.attempts.find((a) => a.attemptId === actionId).state, 'pending')
  // A later tick with a cold owner defers again without recording death or pausing the node.
  t = await tickScheduler(tower, { now: now + 70_000, runtime: deferredRuntime })
  state = await tower.load()
  assert.equal(calls, 2)
  assert.equal(state.missions[0].status, 'planned')
  assert.equal(state.scheduler.pending.length, 1)
  assert.equal(state.scheduler.pending[0].claimedAt, undefined)
  assert.equal(state.scheduler.attempts.find((a) => a.attemptId === actionId).state, 'pending')
  assert.equal(state.scheduler.needsHuman.some((n) => n.missionId === 'M1'), false)
  // Live runtime returns: the same durable intent is re-proposed, revalidated and executed exactly once.
  tower.schedulerRuntime = rt
  t = await tickScheduler(tower, { now: now + 70_200 })
  assert.equal(t.actions.length, 1)
  assert.equal(t.actions[0].actionId, actionId)
  assert.equal(t.executed[0].ok, true)
  state = await tower.load()
  assert.equal(rt.spawned.length, 1)
  assert.equal(state.scheduler.pending.length, 1, 'the executed intent is retired by the next reconcile tick')
  await tickScheduler(tower, { now: now + 70_300 })
  state = await tower.load()
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.attempts.find((a) => a.attemptId === actionId).state, 'started')
  assert.ok(state.scheduler.running.some((run) => run.missionId === 'M1' && run.actionId === actionId && run.phase === 'running'))
})

async function spawnRunningWorkerForOutcome() {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower } = harness
  await tower.plan({ missions: [{ title: 'Outcome', scope: ['src/a.js'], tasks: ['a'] }] })
  let now = Date.now() + 6000
  await tickScheduler(tower, { now: now += 100 })
  await tickScheduler(tower, { now: now += 100 })
  const state = await tower.load()
  const run = state.scheduler.running.find((r) => r.missionId === 'M1')
  const attempt = state.attempts.find((a) => a.requestId === run.actionId)
  assert.ok(attempt, 'the scheduled spawn created a durable state attempt keyed by requestId = action id')
  return { ...harness, now: () => now, advance: (ms) => { now += ms; return now }, run, attempt }
}

test('F326-8 real state attempt settlement: interrupted is classified as interruption, not died/crash', async () => {
  const h = await spawnRunningWorkerForOutcome()
  const { tower } = h
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const attempt = state.attempts.find((a) => a.attemptId === h.attempt.attemptId)
    attempt.cause = 'interrupted'
    attempt.state = 'ended'
    attempt.endedAt = h.now() + 20
    // Roster row already inactive: only the real attempt settlement tells us this was deliberate interruption.
    state.roster.find((row) => row.name === h.run.rosterName).state = 'inactive'
    state.revision += 1
    state.updatedAt = h.now() + 20
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  tower.__planFakeLiveAgents.delete(h.run.agentId)
  await tickScheduler(tower, { now: h.advance(100) })
  const state = await tower.load()
  const tracked = state.scheduler.attempts.find((a) => a.attemptId === h.run.actionId)
  assert.equal(tracked.state, 'cancelled')
  assert.equal(tracked.cause, 'interrupted')
  assert.equal(tracked.stateAttemptId, h.attempt.attemptId)
  assert.equal(state.missions[0].status, 'paused')
  assert.equal(state.missions[0].pauseCause, 'user')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-interrupted'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-died'), false)
})

test('F326-8 real state attempt settlement: report without mission completion is report-without-completion, not died/crash', async () => {
  const h = await spawnRunningWorkerForOutcome()
  const { tower } = h
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const attempt = state.attempts.find((a) => a.attemptId === h.attempt.attemptId)
    attempt.cause = 'report'
    attempt.state = 'ended'
    attempt.endedAt = h.now() + 20
    state.roster.find((row) => row.name === h.run.rosterName).state = 'inactive'
    state.revision += 1
    state.updatedAt = h.now() + 20
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  tower.__planFakeLiveAgents.delete(h.run.agentId)
  await tickScheduler(tower, { now: h.advance(100) })
  const state = await tower.load()
  const tracked = state.scheduler.attempts.find((a) => a.attemptId === h.run.actionId)
  assert.equal(tracked.state, 'died')
  assert.equal(tracked.cause, 'report-without-completion')
  assert.equal(state.missions[0].status, 'paused')
  assert.equal(state.missions[0].pauseCause, 'failure')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-settled-unfinished'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-died'), false)
})

test('F326-8 real state attempt settlement: crash cause is recorded as worker death/crash with no retry', async () => {
  const h = await spawnRunningWorkerForOutcome()
  const { tower } = h
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const attempt = state.attempts.find((a) => a.attemptId === h.attempt.attemptId)
    attempt.cause = 'crash'
    attempt.code = 'transport-lost'
    attempt.state = 'ended'
    attempt.endedAt = h.now() + 20
    state.roster.find((row) => row.name === h.run.rosterName).state = 'failed'
    state.revision += 1
    state.updatedAt = h.now() + 20
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  tower.__planFakeLiveAgents.delete(h.run.agentId)
  await tickScheduler(tower, { now: h.advance(100) })
  const state = await tower.load()
  const tracked = state.scheduler.attempts.find((a) => a.attemptId === h.run.actionId)
  assert.equal(tracked.state, 'died')
  assert.equal(tracked.cause, 'crash')
  assert.equal(tracked.stateAttemptId, h.attempt.attemptId)
  assert.equal(state.missions[0].status, 'paused')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-died'), true)
  assert.equal(h.rt.spawned.length, 1)
})

test('R425 F326-1 addSchedulerHold reuses only an active hold and replaces a stale same-kind hold', () => {
  const scheduler = {
    holds: [{ missionId: 'M1', kind: 'reviewer-died', reason: 'old inactive condition', at: 1000, planRevision: 1 }],
  }
  const replaced = addSchedulerHold(scheduler, { missionId: 'M1', kind: 'reviewer-died', reason: 'second failure', at: 2000, planRevision: 2, missionUpdatedAt: 1500 })
  assert.equal(replaced.at, 2000)
  assert.equal(replaced.reason, 'second failure')
  assert.equal(scheduler.holds.length, 1)
  assert.equal(scheduler.holds[0].at, 2000)
  // The stale replacement is now genuinely active for updatedAt=1500: a repeated
  // active same-kind condition preserves its original timestamp/attention key.
  const repeated = addSchedulerHold(scheduler, { missionId: 'M1', kind: 'reviewer-died', reason: 'third notification while active', at: 3000, planRevision: 2, missionUpdatedAt: 1500 })
  assert.equal(repeated, replaced)
  assert.equal(repeated.at, 2000)
  assert.equal(repeated.reason, 'second failure')
  assert.equal(scheduler.holds.length, 1)
  assert.equal(activeSchedulerHold(scheduler, { id: 'M1', updatedAt: 1500 })?.at, 2000)
  // Equality is still active; one tick later than the hold is stale and replaced.
  assert.equal(addSchedulerHold(scheduler, { missionId: 'M1', kind: 'reviewer-died', reason: 'same tick', at: 4000, planRevision: 2, missionUpdatedAt: 2000 }).at, 2000)
  const next = addSchedulerHold(scheduler, { missionId: 'M1', kind: 'reviewer-died', reason: 'after legacy update', at: 4000, planRevision: 2, missionUpdatedAt: 2001 })
  assert.equal(next.at, 4000)
  assert.equal(next.reason, 'after legacy update')
  assert.equal(scheduler.holds.length, 1)
})

test('R425 F326-1 legacy mission update releases a reviewer hold; a second same-kind failure creates a fresh active hold and stops re-admission', async () => {
  const harness = await adversarialHarness()
  const { tower, rt } = harness
  await tower.plan({ missions: [{ title: 'Legacy release', scope: ['src/a.js'], tasks: ['a'] }] })
  const originalSpawn = rt.spawnScheduledAgent.bind(rt)
  let t = await tickScheduler(tower, { now: Date.now() })
  assert.deepEqual(t.actions.map((a) => a.kind), ['spawn-worker'])
  await tickScheduler(tower, { now: Date.now() + 1 })
  await settleFakeWorker(tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  let failCalls = 0
  rt.spawnScheduledAgent = async () => { failCalls += 1; return { ok: false, error: { code: 'provider-capacity', message: 'no reviewer capacity' } } }
  // First reviewer spawn failure at a synthetic time just ahead of real time.
  const failureAt = Date.now() + 20
  t = await tickScheduler(tower, { now: failureAt })
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}:${a.role}`), ['M1:spawn-reviewer:reviewer'])
  let state = await tower.load()
  const firstAction = t.actions[0].actionId
  const firstHold = state.scheduler.holds.find((hold) => hold.missionId === 'M1')
  assert.equal(firstHold.at, failureAt)
  assert.equal(firstHold.kind, 'reviewer-spawn-failed')
  assert.equal(activeSchedulerHold(state.scheduler, state.missions[0]), firstHold)
  // Wait past the synthetic hold timestamp, then edit through the legacy
  // tower.mission/updateMission path (advances updatedAt; does not delete holds).
  await new Promise((resolve) => setTimeout(resolve, 45))
  await tower.mission({ id: 'M1', note: 'legacy mission update releases the reviewer hold' })
  state = await tower.load()
  assert.equal(state.missions[0].updatedAt > firstHold.at, true, 'legacy update advanced mission.updatedAt')
  assert.equal(state.scheduler.holds.some((hold) => hold.at === firstHold.at && hold.kind === firstHold.kind), true, 'legacy update leaves the stale hold row in place')
  assert.equal(activeSchedulerHold(state.scheduler, state.missions[0]), null, 'the stale hold is inactive for scheduling')
  // A second same-kind failure must replace the stale row with a fresh active hold.
  const secondAt = Date.now() + 1000
  t = await tickScheduler(tower, { now: secondAt })
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}:${a.role}`), ['M1:spawn-reviewer:reviewer'])
  assert.notEqual(t.actions[0].actionId, firstAction)
  assert.equal(failCalls, 2)
  state = await tower.load()
  const holds = state.scheduler.holds.filter((hold) => hold.missionId === 'M1')
  assert.equal(holds.length, 1)
  assert.equal(holds[0].at, secondAt, 'second failure recorded a fresh hold timestamp, not the stale first hold')
  assert.equal(holds[0].at > firstHold.at, true)
  assert.equal(holds[0].kind, 'reviewer-spawn-failed')
  assert.equal(activeSchedulerHold(state.scheduler, state.missions[0]), holds[0])
  assert.equal(state.scheduler.attempts.filter((a) => a.role === 'reviewer' && a.missionId === 'M1').length, 2)
  // The fresh active hold blocks re-admission on later ticks: no loop, no third failure.
  // The first tick reflects the hold in the projection; later idle ticks are unchanged.
  t = await tickScheduler(tower, { now: secondAt + 100 })
  assert.equal(t.actions.length, 0)
  state = await tower.load()
  const heldRevision = state.revision
  for (let i = 1; i <= 2; i += 1) {
    t = await tickScheduler(tower, { now: secondAt + 100 * (i + 1) })
    assert.equal(t.actions.length, 0)
  }
  state = await tower.load()
  assert.equal(failCalls, 2)
  assert.equal(state.scheduler.attempts.filter((a) => a.role === 'reviewer' && a.missionId === 'M1').length, 2)
  assert.equal(state.scheduler.running.filter((run) => run.role === 'reviewer').length, 0)
  assert.equal(state.revision, heldRevision, 'after the projection reflects the hold, idle ticks make no state writes')
  assert.equal(rt.spawned.filter((a) => a.role === 'reviewer').length, 0, 'only the original worker succeeded; reviewer runtime failures were not spawn records')
  rt.spawnScheduledAgent = originalSpawn
})

for (const cause of ['interrupted', 'cancelled']) {
  test(`R425 F326-8 running reviewer state attempt ${cause} closes cancelled/interrupted but keeps reviewer-died hold`, async () => {
    const h = await awaitingReview()
    const { tower } = h
    let t = await h.tick()
    const actionId = t.actions[0].actionId
    t = await h.tick()
    let state = await tower.load()
    const run = state.scheduler.running.find((entry) => entry.role === 'reviewer' && entry.missionId === 'M1')
    assert.equal(run?.phase, 'running')
    const attempt = state.attempts.find((entry) => entry.requestId === actionId)
    assert.ok(attempt, 'the reviewer spawn has a real durable state attempt')
    await tower.withStateLock(async (_paths, held) => {
      const draft = await tower.load()
      const stateAttempt = draft.attempts.find((entry) => entry.attemptId === attempt.attemptId)
      stateAttempt.cause = cause
      stateAttempt.state = 'ended'
      stateAttempt.endedAt = h.now() + 20
      draft.roster.find((row) => row.name === run.rosterName).state = cause === 'interrupted' ? 'interrupted' : 'inactive'
      draft.revision += 1
      draft.updatedAt = h.now() + 20
      validateState(draft, tower.paths.state)
      await tower.writeState(draft, held)
    })
    tower.__planFakeLiveAgents.delete(run.agentId)
    t = await h.tick()
    state = await tower.load()
    const tracked = state.scheduler.attempts.find((entry) => entry.attemptId === actionId)
    assert.equal(tracked.state, 'cancelled')
    assert.equal(tracked.cause, 'interrupted')
    assert.equal(tracked.stateAttemptId, attempt.attemptId)
    const hold = state.scheduler.holds.find((entry) => entry.missionId === 'M1')
    assert.equal(hold?.kind, 'reviewer-died', 'reviewer death hold is durable for deliberate interruption too')
    assert.equal(activeSchedulerHold(state.scheduler, state.missions[0]), hold)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.scheduler.running.filter((entry) => entry.role === 'reviewer').length, 0)
    assert.equal(state.scheduler.needsHuman.some((row) => row.kind === 'reviewer-died' && row.missionId === 'M1'), true)
    const heldRevision = state.revision
    t = await h.tick()
    assert.equal(t.actions.length, 0)
    assert.equal((await tower.load()).revision, heldRevision)
  })
}

test('R425 F326-8 running reviewer report state attempt without verdict maps report-without-completion and stays held', async () => {
  const h = await awaitingReview()
  const { tower } = h
  let t = await h.tick()
  const actionId = t.actions[0].actionId
  t = await h.tick()
  let state = await tower.load()
  const run = state.scheduler.running.find((entry) => entry.role === 'reviewer' && entry.missionId === 'M1')
  const attempt = state.attempts.find((entry) => entry.requestId === actionId)
  assert.ok(run && attempt)
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    const stateAttempt = draft.attempts.find((entry) => entry.attemptId === attempt.attemptId)
    stateAttempt.cause = 'report'
    stateAttempt.state = 'ended'
    stateAttempt.endedAt = h.now() + 20
    draft.roster.find((row) => row.name === run.rosterName).state = 'inactive'
    draft.revision += 1
    draft.updatedAt = h.now() + 20
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
  })
  tower.__planFakeLiveAgents.delete(run.agentId)
  t = await h.tick()
  state = await tower.load()
  const tracked = state.scheduler.attempts.find((entry) => entry.attemptId === actionId)
  assert.equal(tracked.state, 'died')
  assert.equal(tracked.cause, 'report-without-completion')
  assert.equal(tracked.stateAttemptId, attempt.attemptId)
  const hold = state.scheduler.holds.find((entry) => entry.missionId === 'M1')
  assert.equal(hold?.kind, 'reviewer-died')
  assert.equal(activeSchedulerHold(state.scheduler, state.missions[0]), hold)
  assert.equal(state.scheduler.running.filter((entry) => entry.role === 'reviewer').length, 0)
  assert.equal(state.scheduler.needsHuman.some((row) => row.kind === 'reviewer-died' && row.missionId === 'M1'), true)
  const heldRevision = state.revision
  t = await h.tick()
  assert.equal(t.actions.length, 0)
  assert.equal((await tower.load()).revision, heldRevision)
})

test('N425.5 manual worker adoption clears lingering active-unowned and manual-liveness attention rows', async () => {
  const harness = await adversarialHarness({ review: { mode: 'off' } })
  const { tower } = harness
  await tower.plan({ missions: [{ title: 'Manual adoption', scope: ['src/a.js'], tasks: ['a'] }] })
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.missions[0].status = 'active'
    state.missions[0].updatedAt = Date.now() - 1000
    state.roster = [{ name: 'manual-worker', role: 'worker', missionId: 'M1', state: 'active', agentId: 'agent-manual', parentSessionId: 'agent-tower' }]
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  let now = Date.now() - 500
  await tickScheduler(tower, { now, liveness: { status: 'unavailable', reason: 'agents-registry-unavailable', agents: {} } })
  let state = await tower.load()
  assert.equal(state.scheduler.needsHuman.some((row) => row.kind === 'active-unowned'), true)
  assert.equal(state.scheduler.needsHuman.some((row) => row.kind === 'agent-liveness-unknown'), true)
  tower.__planFakeLiveAgents = new Set(['agent-manual'])
  await tickScheduler(tower, { now: now + 100 })
  state = await tower.load()
  assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1' && run.source === 'manual' && run.phase === 'running'), true)
  assert.equal(state.scheduler.needsHuman.some((row) => row.kind === 'active-unowned'), false, 'adopted manual run resolves active-unowned')
  assert.equal(state.scheduler.needsHuman.some((row) => row.kind === 'agent-liveness-unknown'), false, 'live adoption resolves manual liveness attention')
})
