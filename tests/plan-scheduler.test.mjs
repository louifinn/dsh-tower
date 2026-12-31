// M326 (#263, ADR 0018): plan revisions, hot-edit editability/CAS matrix,
// autonomous mission-DAG scheduler acceptance and cross-cutting boundary.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { TowerToolError } from '../domain/errors.js'
import { resolveTowerConfig } from '../domain/config/schema.js'
import { applyHotEdit, editClassOf, HOT_EDIT_OPS } from '../domain/plan/edit.js'
import { planReadView, ensurePlanState, ensureSchedulerState, syncPlanState, SCHEDULER_QUEUE_LIMIT, SCHEDULER_STARVATION_TICKS } from '../domain/plan/state.js'
import { reconcileSchedulerDraft } from '../domain/plan/reconcile.js'
import { evaluateScheduler, topologicalRanks, dependencySatisfied } from '../domain/plan/scheduler.js'
import { validateState } from '../domain/state.js'
import { createPlanTower, createFakeSchedulerRuntime, settleFakeWorker } from './helpers/plan-harness.mjs'
import { tickScheduler, recordSchedulerActionFailure } from '../app/scheduler.js'
import { readPlanDag, readSchedulerStatus, hotEditPlan, pauseScheduler, resumeScheduler } from '../app/plan-control.js'
import { appendReviewVerdictEvidence } from '../domain/plan/evidence.js'

/** #445: record a reviewer verdict through the authoritative bound evidence path. */
function pushBoundReview(state, missionId, overrides) {
  const mission = state.missions.find((entry) => entry.id === missionId)
  const attempts = state.plan.attemptLog
  const worker = [...attempts].reverse().find((entry) => entry.missionId === missionId && entry.role === 'worker')
  const reviewer = [...attempts].reverse().find((entry) => entry.missionId === missionId && entry.role === 'reviewer')
  const row = {
    id: `r-${state.reviews.length + 1}`,
    missionId,
    branch: mission.worktree.branch,
    round: 1,
    reviewer: reviewer?.runtimeRefs?.rosterName ?? 'reviewer',
    reviewerAgentId: reviewer?.runtimeRefs?.agentId ?? null,
    status: 'clean',
    mergeVerdict: 'merge',
    reviewedCommit: 'c'.repeat(40),
    at: Date.now(),
    planRevision: worker.planRevision,
    inputDigest: worker.inputDigest,
    attemptId: worker.attemptId,
    ...(reviewer ? { reviewerAttemptId: reviewer.attemptId, reviewerInputDigest: reviewer.inputDigest } : {}),
    ...overrides,
  }
  state.reviews.push(row)
  appendReviewVerdictEvidence(state, row)
  return row
}

const CONFIG = resolveTowerConfig({})

function baseState(extra = {}) {
  return { schemaVersion: 5, revision: 1, base: 'main', towerAgentId: 'agent-tower', missions: [], roster: [], reviews: [], ...extra }
}

/** Assert a pure hot-edit refusal and that the input state stayed untouched. */
function refused(state, input, reason, pattern) {
  const before = JSON.stringify(state.missions ?? [])
  let error
  try {
    applyHotEdit(state, input, { now: 5000 })
  } catch (caught) {
    error = caught
  }
  assert.ok(error instanceof TowerToolError, `expected a TowerToolError (${reason})`)
  assert.equal(error.code, 'plan-edit-refused', error.message)
  assert.equal(error.details.reason, reason, error.message)
  if (pattern) assert.match(error.message, pattern)
  assert.equal(JSON.stringify(state.missions ?? []), before, 'refused edits never mutate the caller state')
  return error
}

function planned(extra = {}) {
  const state = baseState()
  const r = applyHotEdit(state, { expectedRevision: 0, operations: [
    { op: 'add', mission: { title: 'One', kind: 'build', scope: ['src/a.js'], tasks: ['a1'] } },
    { op: 'add', mission: { title: 'Two', kind: 'build', scope: ['src/b.js'], tasks: ['b1'], deps: ['M1'] } },
    { op: 'add', mission: { title: 'Three', kind: 'build', scope: ['src/c.js'], tasks: ['c1'] } },
    { op: 'add', mission: { title: 'Four', kind: 'build', scope: ['src/d.js'], tasks: ['d1'] } },
  ] }, { now: 1000 })
  return { ...r.state, ...extra }
}

// ---------------------------------------------------------------------------
// 1. Hot edit transaction and read view
// ---------------------------------------------------------------------------
test('hotEdit: one atomic transaction bumps revision and supports add/rewire/retitle/retask/defer/pause/resume/annotate/remove', () => {
  const state = baseState()
  const r1 = applyHotEdit(state, { expectedRevision: 0, operations: [
    { op: 'add', mission: { title: 'One', kind: 'build', scope: ['src/a.js'], tasks: ['a1'] } },
    { op: 'add', mission: { title: 'Two', kind: 'build', scope: ['src/b.js'], tasks: ['b1'], deps: ['M1'] } },
    { op: 'add', mission: { title: 'Three', kind: 'build', scope: ['src/c.js'], tasks: ['c1'] } },
  ] }, { now: 1000 })
  assert.equal(r1.planRevision, 1)
  assert.equal(r1.state.plan.revision, 1)
  assert.equal(state.plan, undefined, 'caller state is not mutated')
  assert.deepEqual(r1.state.plan.graph.nodes.map((node) => node.id), ['M1', 'M2', 'M3'])
  assert.deepEqual(r1.state.plan.graph.edges, [{ from: 'M1', to: 'M2' }])
  assert.equal(validateState({ ...r1.state, revision: 2 }).plan.revision, 1)

  const r2 = applyHotEdit(r1.state, { expectedRevision: 1, operations: [
    { op: 'add', mission: { title: 'Four', kind: 'build', scope: ['src/d.js'], tasks: ['d1'] } },
    { op: 'retitle', missionId: 'M3', title: 'Three renamed' },
    { op: 'retask', missionId: 'M3', tasks: ['c1 revised', 'c2'], context: 'extra context' },
    { op: 'rewire', missionId: 'M4', deps: ['M2'] },
    { op: 'defer', missionId: 'M3', deferred: true },
    { op: 'annotate', missionId: 'M2', note: 'kept for later' },
    { op: 'pause', missionId: 'M4', cause: 'resource' },
    { op: 'resume', missionId: 'M4' },
  ], note: 'one transaction' }, { now: 2000 })
  assert.equal(r2.planRevision, 2)
  assert.deepEqual(r2.applied.map((entry) => entry.op), ['add', 'retitle', 'retask', 'rewire', 'defer', 'annotate', 'pause', 'resume'])
  const m3 = r2.state.missions.find((m) => m.id === 'M3')
  assert.equal(m3.title, 'Three renamed')
  assert.deepEqual(m3.tasks, [{ text: 'c1 revised', status: 'open' }, { text: 'c2', status: 'open' }])
  assert.equal(m3.context, 'extra context')
  assert.equal(m3.deferred, true)
  const m2 = r2.state.missions.find((m) => m.id === 'M2')
  assert.match(m2.notes.at(-1), /\[plan r2\] kept for later/)
  const m4 = r2.state.missions.find((m) => m.id === 'M4')
  assert.equal(m4.status, 'planned', 'pause then resume returns to planned')
  assert.deepEqual(m4.deps, ['M2'])
  assert.equal(r2.state.plan.graph.edges.some((e) => e.from === 'M2' && e.to === 'M4'), true)
  assert.equal(validateState({ ...r2.state, revision: 3 }).plan.revision, 2)

  const r3 = applyHotEdit(r2.state, { expectedRevision: 2, operations: [
    { op: 'remove', missionId: 'M4' },
    { op: 'pause', missionId: 'M2', cause: 'user' },
    { op: 'defer', missionId: 'M3', deferred: false },
  ] }, { now: 3000 })
  assert.equal(r3.planRevision, 3)
  assert.equal(r3.state.missions.some((m) => m.id === 'M4'), false)
  assert.equal(r3.state.missions.find((m) => m.id === 'M2').status, 'paused')
  assert.equal(r3.state.missions.find((m) => m.id === 'M3').deferred, undefined)
  const r4 = applyHotEdit(r3.state, { expectedRevision: 3, operations: [{ op: 'resume', missionId: 'M2' }] }, { now: 4000 })
  assert.equal(r4.state.missions.find((m) => m.id === 'M2').status, 'planned')
  assert.deepEqual(HOT_EDIT_OPS, ['add', 'remove', 'rewire', 'retitle', 'retask', 'pause', 'resume', 'defer', 'annotate'])
})

test('hotEdit CAS and validation refusals are atomic and name conflicting neighbours, dependants and cycles', () => {
  const state = planned()
  // Revision CAS.
  assert.throws(() => applyHotEdit(state, { expectedRevision: 0, operations: [{ op: 'retitle', missionId: 'M3', title: 'x' }] }, { now: 1 }), (error) => {
    assert.equal(error.code, 'plan-revision-conflict')
    assert.equal(error.details.expectedRevision, 0)
    assert.equal(error.details.currentRevision, 1)
    return true
  })
  // Cycle names both nodes.
  const cycle = refused(state, { expectedRevision: 1, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M2'] }] }, 'cycle', /M1.*M2|M2.*M1/)
  assert.ok(cycle.details.cycle.includes('M1') && cycle.details.cycle.includes('M2'))
  assert.ok(cycle.details.neighbours.includes('M1') && cycle.details.neighbours.includes('M2'))
  // Missing dependency names the unknown id.
  const missing = refused(state, { expectedRevision: 1, operations: [{ op: 'rewire', missionId: 'M3', deps: ['M99'] }] }, 'missing-dependency', /M99/)
  assert.deepEqual(missing.details.missingDependencies, ['M99'])
  // Scope-conflicting add names the neighbour and is refused atomically.
  const conflict = refused(state, { expectedRevision: 1, operations: [
    { op: 'retitle', missionId: 'M3', title: 'should roll back' },
    { op: 'add', mission: { title: 'Overlap', kind: 'build', scope: ['src/b.js'], tasks: ['x'], deps: [] } },
  ] }, 'scope-conflict', /M2/)
  assert.deepEqual(conflict.details.neighbours.slice().sort(), ['M2', 'M5'])
  // A retask scope conflict names both existing neighbours.
  const retaskConflict = refused(state, { expectedRevision: 1, operations: [{ op: 'retask', missionId: 'M3', scope: ['src/b.js'] }] }, 'scope-conflict', /M2.*M3|M3.*M2/)
  assert.deepEqual(retaskConflict.details.neighbours.slice().sort(), ['M2', 'M3'])
  // Overlap ordered by a dependency path is valid (M5 depends on M2).
  const ordered = applyHotEdit(state, { expectedRevision: 1, operations: [
    { op: 'add', mission: { title: 'Ordered overlap', kind: 'build', scope: ['src/b.js'], tasks: ['x'], deps: ['M2'] } },
  ] }, { now: 100 })
  assert.equal(ordered.planRevision, 2)
  // Removing a node with dependants names them.
  const dep = refused(state, { expectedRevision: 1, operations: [{ op: 'remove', missionId: 'M1' }] }, 'has-dependants', /M2/)
  assert.deepEqual(dep.details.dependants, ['M2'])
  // Unknown mission / unknown op / malformed args.
  refused(state, { expectedRevision: 1, operations: [{ op: 'remove', missionId: 'M404' }] }, 'unknown-mission', /M404/)
  refused(state, { expectedRevision: 1, operations: [{ op: 'explode', missionId: 'M1' }] }, 'unknown-operation')
  assert.throws(() => applyHotEdit(state, { expectedRevision: 1, operations: [] }), /at least one operation/)
  assert.throws(() => applyHotEdit(state, { operations: [{ op: 'retitle', missionId: 'M1', title: 'x' }] }), /expectedRevision/)
  assert.throws(() => applyHotEdit(state, { expectedRevision: 1, operations: [{ op: 'add', mission: { title: 'X', kind: 'build', scope: ['src/x.js'], tasks: ['x'], deps: ['M1', 'M1'] } }, { op: 'add', mission: { title: 'Y', scope: ['src/y.js'], tasks: ['y'], deps: ['M99'] } }] }), (e) => e.code === 'plan-edit-refused' && /M99/.test(e.message))
  assert.equal(state.plan.revision, 1)
})

test('hotEdit editability matrix: in-progress immutable graph-wise; completed history append-only; merged/abandoned terminal', () => {
  const root = planned()
  // In-progress: active.
  const active = structuredClone(root)
  active.missions.find((m) => m.id === 'M1').status = 'active'
  active.missions.find((m) => m.id === 'M3').status = 'abandoned'
  active.missions.find((m) => m.id === 'M4').status = 'merged'
  assert.equal(editClassOf(active.missions[0]), 'in-progress')
  for (const op of [
    { op: 'rewire', missionId: 'M1', deps: [] },
    { op: 'retitle', missionId: 'M1', title: 'no' },
    { op: 'retask', missionId: 'M1', tasks: ['no'] },
    { op: 'remove', missionId: 'M1' },
    { op: 'defer', missionId: 'M1', deferred: true },
  ]) refused(active, { expectedRevision: 1, operations: [op] }, 'in-progress-immutable', /M1/)
  const inProg = applyHotEdit(active, { expectedRevision: 1, operations: [
    { op: 'annotate', missionId: 'M1', note: 'worker note' },
    { op: 'pause', missionId: 'M1' },
    { op: 'resume', missionId: 'M1' },
  ] }, { now: 10 })
  assert.equal(inProg.state.missions.find((m) => m.id === 'M1').status, 'active', 'scheduling pause never kills or changes the live mission')
  assert.equal(inProg.state.missions.find((m) => m.id === 'M1').pauseCause, undefined)
  assert.equal(inProg.state.plan.graph.nodes.find((n) => n.id === 'M1').paused, false)
  // Terminal merged/abandoned: fully immutable.
  for (const id of ['M3', 'M4']) {
    assert.equal(editClassOf(active.missions.find((m) => m.id === id)), 'terminal')
    refused(active, { expectedRevision: 1, operations: [{ op: 'annotate', missionId: id, note: 'x' }] }, 'terminal-immutable', new RegExp(id))
    refused(active, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: id, title: 'x' }] }, 'terminal-immutable', new RegExp(id))
    refused(active, { expectedRevision: 1, operations: [{ op: 'remove', missionId: id }] }, 'terminal-immutable', new RegExp(id))
  }
  // Completed: append notes/tasks only; no rewiring/title/scope/context/pause/remove.
  const completed = structuredClone(root)
  completed.missions.find((m) => m.id === 'M2').status = 'completed'
  assert.equal(editClassOf(completed.missions.find((m) => m.id === 'M2')), 'completed')
  const ok = applyHotEdit(completed, { expectedRevision: 1, operations: [
    { op: 'annotate', missionId: 'M2', note: 'history kept' },
    { op: 'retask', missionId: 'M2', tasks: ['b1', 'b2 appended'] },
  ] }, { now: 20 })
  assert.deepEqual(ok.state.missions.find((m) => m.id === 'M2').tasks, [{ text: 'b1', status: 'open' }, { text: 'b2 appended', status: 'open' }])
  for (const op of [
    { op: 'retask', missionId: 'M2', tasks: ['rewritten'] },
    { op: 'retask', missionId: 'M2', context: 'changed' },
    { op: 'retask', missionId: 'M2', scope: ['src/z.js'] },
    { op: 'rewire', missionId: 'M2', deps: [] },
    { op: 'retitle', missionId: 'M2', title: 'x' },
    { op: 'pause', missionId: 'M2' },
    { op: 'resume', missionId: 'M2' },
    { op: 'defer', missionId: 'M2', deferred: true },
    { op: 'remove', missionId: 'M2' },
  ]) refused(completed, { expectedRevision: 1, operations: [op] }, 'completed-history', /M2/)
  // Removing a completed mission is not allowed either (history preserved).
  refused(completed, { expectedRevision: 1, operations: [{ op: 'remove', missionId: 'M2' }] }, 'completed-history', /M2/)
})

test('planReadView is bounded, paginated and additive for legacy states', () => {
  const state = baseState()
  const ops = Array.from({ length: 30 }, (_, i) => ({ op: 'add', mission: { title: `Mission ${i + 1}`, kind: 'build', scope: [`src/f${i + 1}.js`], tasks: [`t${i + 1}`] } }))
  const r = applyHotEdit(state, { expectedRevision: 0, operations: ops }, { now: 10 })
  const view = planReadView(r.state, { config: CONFIG, limit: 10, offset: 5 })
  assert.equal(view.plan.revision, 1)
  assert.equal(view.graph.nodes.length, 10)
  assert.equal(view.graph.totalNodes, 30)
  assert.equal(view.graph.offset, 5)
  assert.equal(view.graph.truncated, true)
  assert.equal(view.graph.nodes[0].id, 'M6')
  assert.equal(view.graph.edges.length <= 40, true)
  const last = planReadView(r.state, { config: CONFIG, limit: 10, offset: 30 })
  assert.equal(last.graph.nodes.length, 0)
  assert.equal(last.graph.truncated, false)
  const small = planReadView(r.state, { config: CONFIG, limit: 3, includeGraph: false })
  assert.equal(small.graph.nodes.length, 0)
  assert.equal(small.graph.truncated, true)
  // Legacy state without plan/scheduler stays readable at revision 0 and idle.
  const legacy = planReadView(baseState({ missions: [{ id: 'M1', title: 'old', kind: 'build', status: 'planned', deps: [], scope: ['src/a.js'], tasks: [] }] }), { config: CONFIG })
  assert.equal(legacy.plan.revision, 0)
  assert.equal(legacy.plan.initialized, false)
  assert.equal(legacy.plan.workflow.status, 'idle')
  assert.equal(legacy.graph.nodes.length, 1)
})

// ---------------------------------------------------------------------------
// 2. Autonomous DAG acceptance in memory
// ---------------------------------------------------------------------------
async function dagTower(reviewMode = 'off') {
  const harness = await createPlanTower({ review: { mode: reviewMode }, scheduler: { autoMerge: true }, spawn: { maxLiveWorkers: 1 } })
  const rt = createFakeSchedulerRuntime()
  rt.mergeScheduledAction = async (tower, action) => {
    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const mission = state.missions.find((m) => m.id === action.missionId)
      mission.status = 'merged'
      mission.mergedAt = Date.now()
      state.revision += 1
      state.updatedAt = Date.now()
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
    })
    return { ok: true }
  }
  harness.tower.schedulerRuntime = rt
  harness.tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  return { ...harness, rt }
}

test('acceptance: M1 -> M2 -> M3 advances without model turns; hot edit while M2 runs adds M5(dep M3) and removes planned M4 in one revision', async () => {
  const { tower, rt } = await dagTower()
  await tower.plan({ missions: [
    { title: 'M one', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'M two', scope: ['src/b.js'], tasks: ['b'], deps: ['M1'] },
    { title: 'M three', scope: ['src/c.js'], tasks: ['c'], deps: ['M2'] },
    { title: 'M four removable', scope: ['src/d.js'], tasks: ['d'], deps: ['M3'] },
  ] })
  let now = 10_000
  const tick = async () => tickScheduler(tower, { now: (now += 100) })
  let t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M1:spawn-worker'])
  t = await tick()
  assert.deepEqual((await tower.load()).scheduler.running.map((r) => `${r.missionId}:${r.role}:${r.phase}`), ['M1:worker:running'])
  // M1 completes -> merge gate -> merged -> M2 spawns.
  await settleFakeWorker(tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M1:merge'], JSON.stringify(t))
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M2:spawn-worker'], JSON.stringify(t))
  t = await tick()
  let state = await tower.load()
  assert.equal(state.missions.find((m) => m.id === 'M1').status, 'merged')
  assert.equal(state.missions.find((m) => m.id === 'M2').status, 'active')
  assert.equal(state.scheduler.running.find((r) => r.missionId === 'M2')?.phase, 'running')
  // Hot edit while M2 is in progress: editability refuses touching M2.
  await assert.rejects(() => hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M2', title: 'nope' }] }), (e) => e.code === 'plan-edit-refused' && e.details.reason === 'in-progress-immutable')
  const m2Before = structuredClone(state.missions.find((m) => m.id === 'M2'))
  const runningBefore = structuredClone(state.scheduler.running.find((r) => r.missionId === 'M2'))
  const attemptsBefore = state.scheduler.attempts.filter((a) => a.missionId === 'M2').length
  const edited = await hotEditPlan(tower, { expectedRevision: 1, operations: [
    { op: 'add', mission: { title: 'M five after three', kind: 'build', scope: ['src/e.js'], tasks: ['e'], deps: ['M3'] } },
    { op: 'remove', missionId: 'M4' },
  ], note: 'insert urgent follow-up, drop planned M4' })
  assert.equal(edited.planRevision, 2)
  state = await tower.load()
  assert.deepEqual(state.missions.map((m) => m.id), ['M1', 'M2', 'M3', 'M5'])
  assert.deepEqual(state.missions.find((m) => m.id === 'M5').deps, ['M3'])
  assert.equal(state.missions.find((m) => m.id === 'M5').priority, 1, 'hot-edit additions carry human-added default priority')
  assert.deepEqual(state.missions.find((m) => m.id === 'M2'), m2Before, 'M2 was never edited')
  // Same-revision effect: the next ticks do not respawn M2, and the plan revision is unchanged.
  t = await tick()
  t = await tick()
  state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.deepEqual(state.scheduler.running.find((r) => r.missionId === 'M2'), runningBefore, 'M2 is never respawned while running')
  assert.equal(state.scheduler.attempts.filter((a) => a.missionId === 'M2').length, attemptsBefore + 0)
  assert.equal(rt.spawned.filter((a) => a.missionId === 'M2').length, 1)
  // Complete M2, merge it, then M3 and finally M5 advance in topological order.
  await settleFakeWorker(tower, 'worker-M2-2', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M2:merge'], JSON.stringify(t))
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M3:spawn-worker'], JSON.stringify(t))
  t = await tick() // promote M3
  const m3row = (await tower.load()).roster.find((r) => r.missionId === 'M3' && r.role === 'worker')
  await settleFakeWorker(tower, m3row.name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M3:merge'], JSON.stringify(t))
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M5:spawn-worker'], JSON.stringify(t))
  state = await tower.load()
  assert.equal(state.scheduler.workflow.status, 'active', 'M5 is still open')
  assert.deepEqual(rt.spawned.map((a) => a.missionId), ['M1', 'M2', 'M3', 'M5'])
  assert.equal(state.missions.some((m) => m.id === 'M4'), false)
  // No duplicate spawn on rerunning the same tick/revision.
  const spawnedCount = rt.spawned.length
  t = await tick()
  assert.equal(rt.spawned.length, spawnedCount)
  assert.equal(t.actions.filter((a) => a.kind === 'spawn-worker').length, 0)
  assert.ok((await readPlanDag(tower, { limit: 2 })).graph.truncated)
  // Activity records decisions.
  const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 200)
  assert.ok(activity.some((entry) => entry.type === 'scheduler' && /admitted/.test(entry.text)), 'scheduler decisions append activity')
  assert.ok(activity.some((entry) => entry.type === 'plan.edit' && /hot edit r2/.test(entry.text)))
})

test('#451 crash between spawn intent and record keeps the recorded write-ahead attempt explicitly pending/unknown, never a fabricated death, pause or retry', async () => {
  const { tower, rt } = await dagTower()
  await tower.plan({ missions: [{ title: 'Crashy', scope: ['src/a.js'], tasks: ['a'] }] })
  // Simulate the process dying after the claim committed its durable attempt
  // but before the spawn handler recorded a runtime identity or roster row.
  rt.spawnScheduledAgent = async () => ({ ok: true })
  let t = await tickScheduler(tower, { now: 1000 })
  assert.deepEqual(t.actions.map((a) => a.kind), ['spawn-worker'])
  let state = await tower.load()
  assert.equal(state.scheduler.pending.length, 1)
  assert.equal(state.scheduler.attempts[0].state, 'pending')
  assert.equal(state.plan.attemptLog.length, 1, 'claim committed one durable active attempt before the Host call')
  assert.equal(state.plan.attemptLog[0].owner, 'scheduler')
  assert.equal(state.plan.attemptLog[0].state, 'active')
  assert.equal(state.plan.attemptLog[0].runtimeRefs.agentId, 'unknown')
  // The next tick retires the in-flight marker without death or retry.
  t = await tickScheduler(tower, { now: 2000 })
  assert.equal(t.actions.length, 0)
  state = await tower.load()
  assert.equal(rt.spawned.filter((a) => a.missionId === 'M1').length, 0, 'the fake runtime recorded nothing (crash window)')
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.plan.attemptLog.length, 1)
  assert.equal(state.plan.attemptLog[0].state, 'active')
  assert.equal(state.plan.attemptLog[0].terminalOutcome, 'unknown')
  assert.equal(state.plan.attemptLog[0].recovery.outcome, 'unknown')
  assert.equal(state.plan.attemptLog[0].recovery.reason, 'runtime-identity-unknown')
  assert.equal(state.missions[0].status, 'planned')
  assert.equal(state.missions[0].pauseCause, undefined)
  assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-crash-no-record'), false)
  assert.notEqual(state.scheduler.attempts.find((a) => a.missionId === 'M1').state, 'died')
  // Past the old grace window nothing is fabricated: same active attempt, blocked.
  t = await tickScheduler(tower, { now: 1000 + 61_000 })
  state = await tower.load()
  assert.equal(t.actions.length, 0)
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.plan.attemptLog.length, 1, 'no fabricated death or replacement attempt')
  assert.equal(state.plan.attemptLog[0].state, 'active')
  assert.equal(state.missions[0].status, 'planned')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-crash-no-record' && n.missionId === 'M1'), false)
  await hotEditPlan(tower, { expectedRevision: state.plan.revision, operations: [{ op: 'annotate', missionId: 'M1', note: 'operator note does not resolve active unknown ownership' }] })
  rt.spawnScheduledAgent = createFakeSchedulerRuntime().spawnScheduledAgent
  // First tick refreshes the projection for the new plan revision; the next is a no-op.
  t = await tickScheduler(tower, { now: 80_000 })
  state = await tower.load()
  assert.deepEqual(t.actions, [])
  const blockedRevision = state.revision
  t = await tickScheduler(tower, { now: 80_100 })
  state = await tower.load()
  assert.deepEqual(t.actions, [])
  assert.equal(t.changed, false)
  assert.equal(state.plan.attemptLog.length, 1, 'no automatic retry or replacement while unknown')
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(rt.spawned.length, 0)
  assert.equal(state.revision, blockedRevision, 'repeated blocked ticks are idempotent')
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('#451 absent roster/liveness without an authoritative terminal end keeps the durable worker attempt active and blocked with attention, never auto-retried', async () => {
  const { tower, rt } = await dagTower()
  await tower.plan({ missions: [{ title: 'Dies', scope: ['src/a.js'], tasks: ['a'] }] })
  let now = 5000
  const tick = async () => tickScheduler(tower, { now: (now += 100) })
  await tick()
  await tick()
  await settleFakeWorker(tower, 'worker-M1-1', { cause: 'crash', state: 'failed' })
  let t = await tick()
  let state = await tower.load()
  assert.equal(t.actions.length, 0)
  const attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
  assert.ok(attempt)
  assert.equal(attempt.state, 'active', 'derived roster/liveness absence never fabricates a terminal death')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.terminalOutcome, 'unknown')
  assert.equal(attempt.recovery.outcome, 'unknown')
  assert.equal(state.missions[0].status, 'active')
  assert.equal(state.missions[0].pauseCause, undefined)
  assert.equal(state.scheduler.running.length, 1)
  assert.equal(state.scheduler.running[0].phase, 'unverified')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-liveness-unknown' && n.missionId === 'M1'), true)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-died'), false)
  assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown'), true)
  assert.equal(state.events.filter((e) => e.type === 'scheduler.attention').length, 1)
  const unknownRevision = state.revision
  for (let i = 0; i < 3; i += 1) t = await tick()
  state = await tower.load()
  assert.equal(t.actions.length, 0, 'an unknown node is never retried silently')
  assert.equal(rt.spawned.length, 1)
  assert.equal(state.revision, unknownRevision, 'repeated unknown ticks make no state change')
  assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1').length, 1)
  assert.equal(state.scheduler.blocked.find((b) => b.missionId === 'M1').reason, 'liveness-unknown')
})

test('action failure (spawn refused) records attempt failure, pauses node and never loops; merge refusal holds without bypass', async () => {
  const { tower } = await dagTower()
  const rt = createFakeSchedulerRuntime()
  rt.spawnScheduledAgent = async () => ({ ok: false, error: { code: 'worker-limit', message: 'no provider capacity' } })
  tower.schedulerRuntime = rt
  await tower.plan({ missions: [{ title: 'A', scope: ['src/a.js'], tasks: ['a'] }] })
  const t = await tickScheduler(tower, { now: 1000 })
  assert.equal(t.executed[0].ok, false)
  let state = await tower.load()
  assert.equal(state.missions[0].status, 'paused')
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.attempts[0].state, 'failed')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'spawn-failed'), true)
  const rev = state.revision
  const again = await tickScheduler(tower, { now: 2000 })
  assert.equal(again.actions.length, 0)
  const after = await tower.load()
  assert.equal(after.missions[0].status, 'paused')
  assert.equal(after.scheduler.attempts.length, 1, 'no retry attempt is created')
  const stable = await tickScheduler(tower, { now: 3000 })
  assert.equal(stable.changed, false, 'a further idle tick writes nothing')
  assert.equal((await tower.load()).revision, after.revision)
  assert.ok(rev > 0)
  // Direct internal failure recorder is idempotent and recorded for merge too.
  const unknown = await recordSchedulerActionFailure(tower, { actionId: 'missing', error: new Error('x') })
  assert.equal(unknown.recorded, false)
})

test('gates and review modes stay hard gates: review required spawns one reviewer; clean review merges only when autoMerge is on; findings and blockers hold', async () => {
  // Runner A: autoMerge true, review required.
  const { tower, rt } = await dagTower('required')
  await tower.plan({ missions: [{ title: 'Reviewed', scope: ['src/a.js'], tasks: ['a'] }] })
  let now = 20_000
  const tick = async () => tickScheduler(tower, { now: (now += 100) })
  await tick(); await tick()
  await settleFakeWorker(tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  let t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}:${a.role}`), ['M1:spawn-reviewer:reviewer'])
  t = await tick()
  let state = await tower.load()
  assert.equal(state.scheduler.running.find((r) => r.missionId === 'M1' && r.role === 'reviewer')?.phase, 'running')
  // No second reviewer while one is live/completed without verdict.
  t = await tick()
  assert.equal(t.actions.length, 0)
  assert.equal(rt.spawned.filter((a) => a.role === 'reviewer').length, 1)
  // Clean review verdict recorded -> gate passes -> autoMerge true merges.
  await tower.withStateLock(async (_paths, held) => {
    const s = await tower.load()
    s.reviews = s.reviews ?? []
    pushBoundReview(s, 'M1', { id: 'r-1', status: 'clean', mergeVerdict: 'merge', reviewedCommit: 'c'.repeat(40) })
    s.revision += 1
    validateState(s, tower.paths.state)
    await tower.writeState(s, held)
  })
  await settleFakeWorker(tower, 'reviewer-M1-2', { cause: 'report', state: 'inactive' })
  t = await tick()
  assert.deepEqual(t.actions.map((a) => `${a.missionId}:${a.kind}`), ['M1:merge'], JSON.stringify(t))
  t = await tick()
  state = await tower.load()
  assert.equal(state.missions[0].status, 'merged')
  assert.equal(state.scheduler.workflow.status, 'completed')

  // Runner B: review findings block with no auto-loop; autoMerge false awaits human; gate blockers hold.
  const second = await createPlanTower({ review: { mode: 'required' }, scheduler: { autoMerge: true } })
  second.tower.schedulerRuntime = createFakeSchedulerRuntime()
  second.tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  await second.tower.plan({ missions: [{ title: 'Findings', scope: ['src/a.js'], tasks: ['a'] }] })
  now = 30_000
  const tick2 = async () => tickScheduler(second.tower, { now: (now += 100) })
  await tick2(); await tick2()
  await settleFakeWorker(second.tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  await tick2(); await tick2()
  await second.tower.withStateLock(async (_paths, held) => {
    const s = await second.tower.load()
    s.reviews = s.reviews ?? []
    pushBoundReview(s, 'M1', { id: 'r-bad', round: 1, status: 'p1-1items', mergeVerdict: 'fix-then-merge', reviewedCommit: 'c'.repeat(40), at: Date.now() })
    s.revision += 1
    validateState(s, second.tower.paths.state)
    await second.tower.writeState(s, held)
  })
  await settleFakeWorker(second.tower, 'reviewer-M1-2', { cause: 'report', state: 'inactive' })
  t = await tick2()
  state = await second.tower.load()
  assert.equal(t.actions.length, 0, 'review findings are never auto-merged')
  assert.match(state.scheduler.blocked.find((b) => b.missionId === 'M1').reason, /review-findings/)
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'review-findings'), true)
  const heldRev = state.revision
  t = await tick2()
  assert.equal(t.actions.length, 0)
  assert.equal((await second.tower.load()).revision, heldRev)

  const third = await createPlanTower({ review: { mode: 'off' }, scheduler: { autoMerge: false } })
  third.tower.schedulerRuntime = createFakeSchedulerRuntime()
  let blockedByGate = false
  third.tower.evaluateGate = async () => blockedByGate ? { ok: false, blockers: [{ code: 'tests-missing', detail: 'test receipt missing for tip' }] } : { ok: true, blockers: [] }
  await third.tower.plan({ missions: [{ title: 'Human gate', scope: ['src/a.js'], tasks: ['a'] }] })
  now = 40_000
  const tick3 = async () => tickScheduler(third.tower, { now: (now += 100) })
  await tick3(); await tick3()
  await settleFakeWorker(third.tower, 'worker-M1-1', { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  t = await tick3()
  let s3 = await third.tower.load()
  assert.equal(t.actions.length, 0, 'autoMerge defaults false: never auto-merges')
  assert.equal(s3.scheduler.blocked.find((b) => b.missionId === 'M1').reason, 'merge-awaiting-human')
  assert.equal(s3.scheduler.needsHuman.some((n) => n.kind === 'merge-awaiting-human'), true)
  assert.equal(s3.events.filter((e) => e.type === 'scheduler.attention').length, 1)
  t = await tick3()
  assert.equal((await third.tower.load()).events.filter((e) => e.type === 'scheduler.attention').length, 1, 'attention event is emitted once per condition')
  blockedByGate = true
  t = await tick3()
  s3 = await third.tower.load()
  assert.equal(t.actions.length, 0)
  assert.match(s3.scheduler.blocked.find((b) => b.missionId === 'M1').reason, /^gate:/)
  assert.equal(s3.missions[0].status, 'completed')
})

test('scheduler pause/resume controls and disabled config never bypass or spawn', async () => {
  const { tower, rt } = await dagTower()
  await tower.plan({ missions: [{ title: 'Held', scope: ['src/a.js'], tasks: ['a'] }] })
  const paused = await pauseScheduler(tower, { reason: 'waiting on design' })
  assert.equal(paused.paused, true)
  let t = await tickScheduler(tower, { now: 1000 })
  assert.equal(t.actions.length, 0)
  let state = await tower.load()
  assert.equal(state.scheduler.blocked.find((b) => b.missionId === 'M1').reason, 'scheduler-paused')
  assert.equal(rt.spawned.length, 0)
  const resumed = await resumeScheduler(tower, { note: 'go' })
  assert.equal(resumed.resumed, true)
  t = await tickScheduler(tower, { now: 2000 })
  assert.deepEqual(t.actions.map((a) => a.missionId), ['M1'])
  assert.equal(rt.spawned.length, 1)

  const disabled = await createPlanTower({ scheduler: { enabled: false } })
  disabled.tower.schedulerRuntime = createFakeSchedulerRuntime()
  await disabled.tower.plan({ missions: [{ title: 'Manual only', scope: ['src/a.js'], tasks: ['a'] }] })
  const before = await disabled.tower.load()
  t = await tickScheduler(disabled.tower, { now: 3000 })
  assert.equal(t.skipped, 'scheduler-disabled')
  assert.equal(t.actions.length, 0)
  assert.equal((await disabled.tower.load()).revision, before.revision)
  const status = await readSchedulerStatus(disabled.tower)
  assert.equal(status.scheduler.enabled, false)
})

// ---------------------------------------------------------------------------
// 3. Pure admission, fairness, starvation, queue and scope rules
// ---------------------------------------------------------------------------
function readyState(count, configOverrides = {}) {
  const missions = Array.from({ length: count }, (_, i) => ({
    id: `M${i + 1}`, title: `M${i + 1}`, kind: 'build', status: 'planned', scope: [`src/f${i + 1}.js`], tasks: [{ text: 't', status: 'open' }], deps: [], context: '', references: [], notes: [], blockers: [], reviews: [], updatedAt: 1,
  }))
  const state = baseState({ missions })
  ensurePlanState(state, 1)
  state.plan.revision = 1
  ensureSchedulerState(state, 1)
  state.scheduler.workflow = { status: 'active', startedAt: 1, pausedAt: null, pauseReason: null, campaignRevision: 1 }
  syncPlanState(state, 1)
  return { state, config: { ...CONFIG, ...configOverrides, spawn: { ...CONFIG.spawn, ...(configOverrides.spawn ?? {}) } } }
}

test('budget admission never exceeds spawn.maxLiveWorkers and queue wait age is persisted deterministically', () => {
  const { state, config } = readyState(5, { spawn: { maxLiveWorkers: 2 } })
  state.scheduler.workflow.status = 'active'
  const draft = structuredClone(state)
  const e1 = evaluateScheduler(draft, { config, now: 100 })
  assert.equal(e1.actions.length, 2, 'two free budget slots admit two workers')
  assert.deepEqual(e1.actions.map((a) => a.missionId), ['M1', 'M2'])
  assert.equal(draft.scheduler.queue.length, 3)
  assert.deepEqual(draft.scheduler.queue.map((q) => q.missionId), ['M3', 'M4', 'M5'])
  assert.equal(draft.scheduler.queue.every((q) => q.waitedTicks === 1), true)
  // The two pending intents hold both budget slots on the next tick (no duplicate).
  const e2 = evaluateScheduler(draft, { config, now: 200 })
  assert.equal(e2.actions.length, 0)
  assert.equal(draft.scheduler.queue.every((q) => q.waitedTicks === 2), true)
  const e3 = evaluateScheduler(draft, { config, now: 300 })
  assert.equal(e3.actions.length, 0)
  assert.equal(draft.scheduler.queue.every((q) => q.waitedTicks === SCHEDULER_STARVATION_TICKS), true)
  assert.equal(draft.scheduler.queue.every((q) => q.starved === true), true)
  // Validation still accepts the projection.
  assert.equal(validateState({ ...draft }).scheduler.queue.length, 3)
})

test('priority admission and starvation protection: a human-added high-priority node runs first, but a ready node cannot be postponed forever', () => {
  const { state, config } = readyState(5, { spawn: { maxLiveWorkers: 1 } })
  // M1..M4 plan nodes priority 0; M5 is a hot-added human-priority node and
  // M3 will later become a new high-priority arrival.
  state.plan.graph.nodes.find((n) => n.id === 'M5').priority = 9
  state.plan.graph.nodes.find((n) => n.id === 'M5').addedBy = 'edit'
  const draft = structuredClone(state)
  const e1 = evaluateScheduler(draft, { config, now: 1000 })
  assert.deepEqual(e1.actions.map((a) => a.missionId), ['M5'], 'higher priority admits first')
  assert.equal(draft.scheduler.queue.find((q) => q.missionId === 'M1').waitedTicks, 1)
  // Slots stay occupied by the pending M5; age the earlier-ready nodes to the
  // starvation threshold while a newer high-priority human-added arrival queues.
  evaluateScheduler(draft, { config, now: 1100 })
  const m3queued = draft.scheduler.queue.find((q) => q.missionId === 'M3')
  m3queued.enqueuedAt = 1200
  m3queued.waitedTicks = 0
  m3queued.starved = false
  draft.plan.graph.nodes.find((n) => n.id === 'M3').priority = 8
  draft.plan.graph.nodes.find((n) => n.id === 'M3').addedBy = 'edit'
  evaluateScheduler(draft, { config, now: 1200 })
  assert.equal(draft.scheduler.queue.find((q) => q.missionId === 'M1').starved, true)
  // Simulate M5 finishing and freeing the slot; high-priority M3 is waiting but not starved.
  draft.missions.find((m) => m.id === 'M5').status = 'merged'
  draft.scheduler.pending = []
  draft.scheduler.running = []
  draft.scheduler.attempts = []
  const e4 = evaluateScheduler(draft, { config, now: 1300 })
  assert.deepEqual(e4.actions.map((a) => a.missionId), ['M1'], 'starved earlier-ready node wins over newer priority nodes')
  // Free the slot again: the next starved earlier-ready node still wins over M3.
  draft.missions.find((m) => m.id === 'M1').status = 'merged'
  draft.scheduler.pending = []
  draft.scheduler.running = []
  draft.scheduler.attempts = []
  const e5 = evaluateScheduler(draft, { config, now: 1400 })
  assert.deepEqual(e5.actions.map((a) => a.missionId), ['M2'], 'starvation protection drains earlier-ready nodes first')
  // Priority still governs among non-starved ready nodes (fresh plan, M3 has priority 8).
  const fresh = readyState(4, { spawn: { maxLiveWorkers: 1 } })
  fresh.state.plan.graph.nodes.find((n) => n.id === 'M3').priority = 8
  const df = structuredClone(fresh.state)
  const ef = evaluateScheduler(df, { config: fresh.config, now: 5000 })
  assert.deepEqual(ef.actions.map((a) => a.missionId), ['M3'], 'priority order admits the high-priority node first')
  const next = evaluateScheduler(df, { config: fresh.config, now: 5100 })
  assert.equal(next.actions.length, 0, 'the pending high-priority spawn holds the only slot')
})

test('queue depth cap surfaces queue-full, topological ranks are deterministic, dependency satisfaction is merged/abandoned/completed-survey only', () => {
  const { state, config } = readyState(SCHEDULER_QUEUE_LIMIT + 6, { spawn: { maxLiveWorkers: 1 } })
  const draft = structuredClone(state)
  const e = evaluateScheduler(draft, { config, now: 100 })
  assert.equal(e.actions.length, 1)
  assert.equal(draft.scheduler.queue.length, SCHEDULER_QUEUE_LIMIT - 1, 'admitted node left the queue; never more than the cap')
  const overflow = draft.scheduler.blocked.filter((b) => b.reason === 'queue-full')
  assert.equal(overflow.length, 6, 'overflowing ready nodes are surfaced, never silently dropped')
  const ranks = topologicalRanks([
    { id: 'M3', deps: ['M2'] }, { id: 'M1', deps: [] }, { id: 'M2', deps: ['M1'] }, { id: 'M4', deps: [] },
  ])
  assert.deepEqual([...ranks.entries()].sort((a, b) => a[1] - b[1]).map(([id]) => id), ['M1', 'M2', 'M3', 'M4'], 'deterministic Kahn topological order with numeric-id tie break')
  const missions = [
    { id: 'M1', kind: 'build', status: 'merged' },
    { id: 'M2', kind: 'build', status: 'abandoned' },
    { id: 'M3', kind: 'survey', status: 'completed' },
    { id: 'M4', kind: 'build', status: 'completed' },
    { id: 'M5', kind: 'build', status: 'planned' },
  ]
  assert.equal(dependencySatisfied('M1', missions), true)
  assert.equal(dependencySatisfied('M2', missions), true)
  assert.equal(dependencySatisfied('M3', missions), true)
  assert.equal(dependencySatisfied('M4', missions), false)
  assert.equal(dependencySatisfied('M5', missions), false)
  assert.equal(dependencySatisfied('M-archived', missions), true)
})

test('pure classification: scope conflicts, blockers, deferred/paused, artifact acceptance and legacy idle workflows', () => {
  const { state, config } = readyState(2, { spawn: { maxLiveWorkers: 2 } })
  state.missions[0].status = 'active'
  state.missions[1].scope = ['src/f1.js'] // overlaps active M1 with no dependency ordering
  const draft = structuredClone(state)
  syncPlanState(draft, 100)
  const e = evaluateScheduler(draft, { config, now: 100 })
  assert.equal(e.actions.length, 0)
  assert.match(draft.scheduler.blocked.find((b) => b.missionId === 'M2').reason, /^scope-conflict:M1/)
  // Deferred / paused / blocked nodes are surfaced with reasons.
  const d2 = structuredClone(state)
  d2.missions[0].status = 'paused'
  d2.missions[0].pauseCause = 'user'
  d2.missions[1].scope = ['src/f2.js']
  d2.missions[1].deferred = true
  syncPlanState(d2, 100)
  evaluateScheduler(d2, { config, now: 100 })
  assert.equal(d2.scheduler.blocked.find((b) => b.missionId === 'M1').reason, 'paused')
  assert.equal(d2.scheduler.blocked.find((b) => b.missionId === 'M2').reason, 'deferred')
  // Artifact completed without human acceptance is blocked awaiting-acceptance.
  const art = { ...baseState(), missions: [{ id: 'M1', title: 'Art', kind: 'artifact', status: 'completed', scope: ['dist/**'], tasks: [], deps: [], artifacts: ['dist/report.txt'], notes: [], blockers: [], reviews: [] }], plan: { revision: 1, graph: { nodes: [], edges: [] }, reviews: [], reviewSeq: 0, editSeq: 0, review: null, digest: '' }, scheduler: { workflow: { status: 'active', startedAt: 1, pausedAt: null, pauseReason: null, campaignRevision: 1 }, ready: [], blocked: [], running: [], queue: [], attempts: [], pending: [], needsHuman: [], attentionKeys: [], lastDecision: null, tickSeq: 0 } }
  ensureSchedulerState(art, 1)
  syncPlanState(art, 1)
  const ea = evaluateScheduler(art, { config: { ...CONFIG, review: { ...CONFIG.review, mode: 'off' } }, now: 100, gates: { M1: { ok: false, blockers: [{ code: 'acceptance-missing', detail: 'needs human' }] } } })
  assert.equal(ea.actions.length, 0)
  assert.equal(art.scheduler.blocked.find((b) => b.missionId === 'M1').reason, 'awaiting-acceptance')
  assert.equal(art.scheduler.needsHuman.some((n) => n.kind === 'awaiting-acceptance'), true)
  // A legacy state with no plan never auto-advances via the app tick.
})

test('legacy state without plan is never auto-spawned on upgrade; first mission.plan initializes revision 1 and activates workflow', async () => {
  const { tower } = await createPlanTower({ review: { mode: 'off' } })
  const rt = createFakeSchedulerRuntime()
  tower.schedulerRuntime = rt
  // Simulate a pre-M326 state document with a planned mission but no plan record.
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.plan = undefined
    state.scheduler = undefined
    state.missions.push({ id: 'M1', title: 'Legacy manual', kind: 'build', status: 'planned', scope: ['src/old.js'], tasks: [{ text: 'old', status: 'open' }], deps: [], context: '', references: [], notes: [], blockers: [], reviews: [], reviewPolicy: 'required-clean', reviewExemptionReason: '', scopeGeneration: 1, createdAt: 1, updatedAt: 1 })
    state.revision += 1
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  let t = await tickScheduler(tower, { now: 10_000 })
  assert.equal(t.skipped, 'no-plan')
  assert.equal(rt.spawned.length, 0, 'an upgrade never auto-spawns pre-existing manual missions')
  const view = await readPlanDag(tower, { limit: 10 })
  assert.equal(view.plan.revision, 0)
  assert.equal(view.plan.initialized, false)
  // A new plan initializes the durable plan record at revision 1.
  await tower.plan({ missions: [{ title: 'Fresh plan', scope: ['src/new.js'], tasks: ['new'] }] })
  const state = await tower.load()
  assert.equal(state.plan.revision, 1)
  assert.equal(state.scheduler.workflow.status, 'active')
  assert.deepEqual(state.plan.graph.nodes.map((n) => n.id), ['M1', 'M2'])
  // The scheduler only spawns nodes it is allowed to advance; M1 (legacy) is
  // part of the plan as planned and is admitted by the new active revision.
  t = await tickScheduler(tower, { now: 20_000 })
  assert.deepEqual(t.actions.map((a) => a.missionId), ['M1', 'M2'])
})

// ---------------------------------------------------------------------------
// 4. Cross-cutting: internal-vs-model separation and no polling surface
// ---------------------------------------------------------------------------
test('one execution authority: scheduler engine calls internal services only, never tower_script or a facade dispatcher', () => {
  for (const file of ['app/scheduler.js', 'domain/plan/scheduler.js', 'domain/plan/reconcile.js', 'domain/plan/edit.js', 'host/scheduler-runtime.js']) {
    const source = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
    assert.equal(/tower_script|dispatchFacadeCall|facade-runtime/.test(source.replace(/\/\/[^\n]*/g, '')), false, `${file} never routes the scheduler through the model-facing facade`)
    assert.equal(/\b(wait|poll|sleep)\s*\(/.test(source), false, `${file} has no polling/wait loop`)
  }
  const facadeSource = fs.readFileSync(new URL('../domain/facade/acl.js', import.meta.url), 'utf8')
  for (const forbidden of ["'mission.wait'", "'mission.poll'", "'scheduler.wait'", "'plan.wait'"]) assert.equal(facadeSource.includes(forbidden), false)
})
