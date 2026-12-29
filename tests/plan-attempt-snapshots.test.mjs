// M364 / #445: scheduler-owned attempts with frozen plan input and evidence
// binding. Public-seam tests drive the real Tower services and durable state
// transitions through the existing injectable scheduler runtime / scripted VCS
// doubles, plus a real temporary Git repo + tower_script read projection test.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../app/tower.js'
import { tickScheduler } from '../app/scheduler.js'
import { hotEditPlan, pauseScheduler, readPlanDag, resumeScheduler } from '../app/plan-control.js'
import { runPlanReviewRound } from '../app/plan-review.js'
import { planReviewGate, planReviewProjection } from '../domain/plan/review.js'
import { canonicalPlanDigest, canonicalPlanInputSnapshot, planSnapshotDigest } from '../domain/plan/revisions.js'
import { evaluateReviewEvidence } from '../domain/plan/evidence.js'
import { validateState } from '../domain/state.js'
import { registerTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { openTower } from '../host/tool-runtime.js'
import { configureRuntime } from '../host/config.js'
import {
  createPlanTower,
  createFakeSchedulerRuntime,
  settleFakeWorker,
  PLAN_REPO_ROOT,
  PLAN_COMMON_DIR,
  PLAN_WORKTREES,
} from './helpers/plan-harness.mjs'

const CLEAN = { status: 'clean', merge: 'merge', findings: [], checks: [], decision: 'clean review, merge approved' }
const PASS = { verdict: 'pass', findings: [], reviseSuggestions: [], risks: [], questions: [] }

function ticker(tower, start = 10_000) {
  let now = start
  return () => tickScheduler(tower, { now: (now += 100) })
}

async function scaffold(overrides = {}, options = {}) {
  const harness = await createPlanTower(overrides, options)
  const rt = createFakeSchedulerRuntime()
  harness.tower.schedulerRuntime = rt
  return { ...harness, rt }
}

/**
 * #451: simulate a Host-confirmed ending of the real operational attempt (the
 * started row's endedAt is null before ending). An observation-only absent
 * roster/liveness signal is never a confirmed death; these snapshot tests need
 * a genuinely terminal failed attempt before editing future supply.
 */
async function settleFakeWorkerConfirmed(tower, name, outcome = {}) {
  await settleFakeWorker(tower, name, outcome)
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const row = (state.roster ?? []).find((entry) => entry.name === name)
    const started = (state.attempts ?? []).find((entry) => entry.rosterName === name && entry.state === 'started')
    if (started) {
      started.state = 'ended'
      started.cause = outcome.cause ?? 'crash'
      started.endedAt = Date.now()
      started.at = started.endedAt
      if (outcome.code) started.code = outcome.code
    }
    if (row && outcome.state) row.state = outcome.state
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

async function ensureFakeBranch(vcs, missionId) {
  const branch = `tower/${missionId}-fake`
  const worktree = `${PLAN_WORKTREES}/${missionId}`
  if (!vcs.branchTip(branch)) {
    await vcs.git(PLAN_REPO_ROOT, ['worktree', 'add', '-b', branch, worktree, 'main'])
  }
  return branch
}

function attachFakeMerge(rt, tower) {
  const merges = []
  rt.mergeScheduledAction = async (_tower, action) => {
    merges.push({ ...action })
    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const mission = state.missions.find((entry) => entry.id === action.missionId)
      mission.status = 'merged'
      mission.mergedAt = Date.now()
      state.revision += 1
      state.updatedAt = Date.now()
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
    })
    return { ok: true }
  }
  return merges
}

async function towerReview(tower, missionId, overrides = {}) {
  return tower.submitReview({
    missionId,
    agentId: 'agent-tower',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'test scenario: independent clean verdict through the public review seam',
    ...CLEAN,
    ...overrides,
  })
}

async function reviewerReview(tower, missionId, reviewerRow, overrides = {}) {
  return tower.submitReview({
    missionId,
    agentId: reviewerRow.agentId,
    actor: { name: reviewerRow.name, role: 'reviewer' },
    ...CLEAN,
    ...overrides,
  })
}

function workerRow(state, missionId) {
  const rows = (state.roster ?? []).filter((row) => row.missionId === missionId && row.role === 'worker')
  return rows[rows.length - 1]
}

function evidenceOfKind(state, kind) {
  return (state.plan.evidenceLog ?? []).filter((entry) => entry.kind === kind)
}

function attemptsOf(state, missionId) {
  return (state.plan.attemptLog ?? []).filter((entry) => entry.missionId === missionId)
}

// #446 refuses direct lifecycle status patches on plan-bearing nodes. These
// #445 evidence-binding scenarios need a paused/active fixture only to create a
// later accepted revision and attempt on the same node; write that fixture
// directly so the public status-patch refusal stays covered by its own suite.
async function fixtureMissionStatus(tower, missionId, status) {
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    const mission = draft.missions.find((entry) => entry.id === missionId)
    mission.status = status
    mission.updatedAt = Date.now()
    if (status !== 'paused') delete mission.pauseCause
    draft.revision += 1
    draft.updatedAt = Date.now()
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
  })
}

test('scheduler claim records the durable scheduler-owned attempt with frozen canonical input before spawning; projections link to it', async () => {
  const { tower, rt } = await scaffold()
  await tower.plan({ missions: [{ title: 'Build one', scope: ['src/a.js'], tasks: ['t1', 't2'], context: 'ctx one', references: ['docs/a.md'] }] })
  let state = await tower.load()
  assert.deepEqual(state.plan.attemptLog, [])
  assert.equal(state.plan.attemptSeq, 0)
  const tick = await tickScheduler(tower, { now: 1000 })
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'])
  state = await tower.load()
  assert.equal(state.plan.attemptLog.length, 1)
  assert.equal(state.plan.attemptSeq, 1)
  const attempt = state.plan.attemptLog[0]
  assert.equal(attempt.attemptId, 'plan-attempt-1-M1-worker')
  assert.equal(attempt.seq, 1)
  assert.equal(attempt.actionId, 'act-p1-t1-M1-w')
  assert.equal(attempt.missionId, 'M1')
  assert.equal(attempt.role, 'worker')
  assert.equal(attempt.missionKind, 'build')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.source, 'scheduler')
  assert.deepEqual(attempt.ownershipHistory.map((entry) => [entry.action, entry.owner, entry.actor, entry.role]), [['acquire', 'scheduler', 'scheduler', 'scheduler']])
  assert.equal(attempt.state, 'active')
  assert.equal(attempt.planRevision, 1)
  assert.equal(attempt.terminalOutcome, 'unknown')
  assert.equal(attempt.terminalAt, 'unknown')
  assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
  assert.match(attempt.inputDigest, /^[0-9a-f]{64}$/)
  // The snapshot is plan-bearing execution input only: title/tasks/context/
  // scope/references/review policy + role/revision, never runtime state.
  const snapshot = attempt.inputSnapshot
  assert.equal(snapshot.planRevision, 1)
  assert.equal(snapshot.role, 'worker')
  assert.equal(snapshot.id, 'M1')
  assert.equal(snapshot.title, 'Build one')
  assert.deepEqual(snapshot.tasks, [{ text: 't1' }, { text: 't2' }], 'plan-bearing tasks freeze text only, never mutable progress status')
  assert.equal(snapshot.context, 'ctx one')
  assert.deepEqual(snapshot.scope, ['src/a.js'])
  assert.deepEqual(snapshot.references, ['docs/a.md'])
  assert.equal(snapshot.reviewPolicy, 'required-clean')
  assert.equal(snapshot.reviewExemptionReason, '')
  assert.deepEqual(snapshot.review, { policy: 'required-clean', exemptionReason: '' })
  assert.equal(snapshot.priority, 0)
  assert.equal(snapshot.deferred, false)
  assert.equal(Object.hasOwn(snapshot, 'owner'), false)
  assert.equal(Object.hasOwn(snapshot, 'notes'), false)
  assert.equal(Object.hasOwn(snapshot, 'status'), false)
  // The runtime receives the exact durable identity/digest/snapshot chosen by
  // the committed claim.
  assert.equal(rt.spawned.length, 1)
  assert.equal(rt.spawned[0].attemptId, attempt.attemptId)
  assert.equal(rt.spawned[0].planRevision, 1)
  assert.equal(rt.spawned[0].inputDigest, attempt.inputDigest)
  assert.deepEqual(rt.spawned[0].inputSnapshot, snapshot)
  // Operational attempt/roster/turn/scheduler projections link to the same id.
  const operational = state.attempts.find((entry) => entry.missionId === 'M1')
  assert.equal(operational.planAttemptId, attempt.attemptId)
  assert.equal(attempt.runtimeRefs.operationalAttemptId, operational.attemptId)
  assert.equal(attempt.runtimeRefs.rosterName, workerRow(state, 'M1').name)
  assert.equal(attempt.runtimeRefs.agentId, workerRow(state, 'M1').agentId)
  assert.equal(workerRow(state, 'M1').planAttemptId, attempt.attemptId)
  assert.equal(state.turns.find((entry) => entry.missionId === 'M1').planAttemptId, attempt.attemptId)
  assert.equal(attempt.runtimeRefs.turnId, state.turns.find((entry) => entry.missionId === 'M1').id)
  assert.equal(state.scheduler.running.find((entry) => entry.missionId === 'M1').planAttemptId, attempt.attemptId)
  assert.equal(state.scheduler.attempts.find((entry) => entry.missionId === 'M1').planAttemptId, attempt.attemptId)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('survey nodes receive scheduler-owned worker-role attempts frozen with survey plan input', async () => {
  const { tower } = await createPlanTower()
  tower.schedulerRuntime = { async spawnScheduledAgent() { return { ok: true } } }
  await tower.plan({ missions: [{ title: 'Survey the tree', kind: 'survey', tasks: ['read it'], context: 'survey ctx', references: ['docs/a.md'] }] })
  const tick = await tickScheduler(tower, { now: 1500 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  const state = await tower.load()
  const attempt = state.plan.attemptLog[0]
  assert.equal(attempt.role, 'worker')
  assert.equal(attempt.missionKind, 'survey')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.inputSnapshot.kind, 'survey')
  assert.equal(attempt.inputSnapshot.title, 'Survey the tree')
  assert.equal(attempt.inputSnapshot.role, 'worker')
  assert.equal(attempt.inputSnapshot.review.policy, 'required-clean')
  assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('no Host spawn occurs when the durable attempt write cannot commit; no attempt id or counter is consumed', async () => {
  let injected = false
  const harness = await createPlanTower({}, {
    storeHooks: {
      beforeCommit(entry) {
        if (!injected && Array.isArray(entry.value?.plan?.attemptLog) && entry.value.plan.attemptLog.length > 0) {
          injected = true
          throw new Error('simulated durable attempt write failure before commit')
        }
      },
    },
  })
  const { tower } = harness
  const rt = createFakeSchedulerRuntime()
  tower.schedulerRuntime = rt
  await tower.plan({ missions: [{ title: 'No write, no spawn', scope: ['src/a.js'], tasks: ['a'] }] })
  const tick = await tickScheduler(tower, { now: 2000 })
  assert.ok(injected, 'the hook intercepted the claim write carrying the new attempt')
  assert.equal(tick.executed[0].ok, false)
  assert.match(String(tick.executed[0].error), /simulated durable attempt write failure/)
  assert.equal(rt.spawned.length, 0, 'the Host/runtime spawn was never called')
  const state = await tower.load()
  assert.equal(state.plan.attemptLog.length, 0)
  assert.equal(state.plan.attemptSeq, 0)
  assert.equal((state.attempts ?? []).some((entry) => entry.missionId === 'M1'), false, 'no operational attempt either')
  assert.equal(state.missions[0].status, 'paused', 'the spawn failure is recorded fail-closed, never retried')
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('replay/recovery of the same launch reuses the attempt id; completion/failure keep it and restart preserves the ledger', async () => {
  const { tower, deps, config } = await scaffold({ review: { mode: 'off' } })
  const rt = createFakeSchedulerRuntime()
  const deferring = { async spawnScheduledAgent() { return { ok: false, deferred: true, reason: 'owner-not-live' } } }
  tower.schedulerRuntime = deferring
  await tower.plan({ missions: [{ title: 'Replayed', scope: ['src/a.js'], tasks: ['a'] }] })
  await tickScheduler(tower, { now: 3000 })
  let state = await tower.load()
  const first = structuredClone(state.plan.attemptLog[0])
  assert.equal(first.attemptId, 'plan-attempt-1-M1-worker')
  assert.equal(state.plan.attemptSeq, 1)
  assert.equal(state.plan.attemptLog[0].state, 'active')
  assert.equal(state.scheduler.pending[0].claimedAt, undefined, 'deferred claim is released for a later tick')
  // A later live tick re-attempts the SAME launch/action id. It must reuse the
  // durable attempt id/snapshot and never mint attempt-2 for one launch.
  tower.schedulerRuntime = rt
  await tickScheduler(tower, { now: 3100 })
  state = await tower.load()
  assert.equal(state.plan.attemptLog.length, 1)
  assert.equal(state.plan.attemptSeq, 1)
  assert.equal(state.plan.attemptLog[0].attemptId, first.attemptId)
  assert.equal(state.plan.attemptLog[0].inputDigest, first.inputDigest)
  assert.equal(rt.spawned.length, 1)
  assert.equal(rt.spawned[0].attemptId, first.attemptId)
  // Completion settles the linked attempt with its id and frozen revision.
  const row = workerRow(state, 'M1')
  await settleFakeWorker(tower, row.name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  await tickScheduler(tower, { now: 3200 })
  state = await tower.load()
  const completed = state.plan.attemptLog[0]
  assert.equal(completed.state, 'terminal')
  assert.equal(completed.terminalOutcome, 'completed')
  assert.equal(typeof completed.terminalAt, 'number')
  assert.equal(completed.planRevision, 1)
  assert.equal(completed.inputDigest, first.inputDigest)
  assert.equal(completed.attemptId, first.attemptId)
  // Process restart: a fresh Tower object over the persisted state keeps the
  // exact same authoritative history/counter and does not duplicate anything.
  const reopened = new Tower({ root: PLAN_REPO_ROOT, commonDir: PLAN_COMMON_DIR, branch: 'main' }, config, deps)
  reopened.schedulerRuntime = rt
  const reopenedState = await reopened.load({ persist: false })
  assert.deepEqual(reopenedState.plan.attemptLog, state.plan.attemptLog)
  assert.equal(reopenedState.plan.attemptSeq, 1)
  await tickScheduler(reopened, { now: 3300 })
  const afterRestart = await reopened.load({ persist: false })
  assert.equal(afterRestart.plan.attemptLog.length, 1)
  assert.equal(afterRestart.plan.attemptSeq, 1)
  // Failure also retains its id/revision: a second node whose spawn is refused.
  const failing = createFakeSchedulerRuntime()
  failing.spawnScheduledAgent = async () => ({ ok: false, error: { code: 'worker-limit', message: 'no provider capacity' } })
  reopened.schedulerRuntime = failing
  await reopened.plan({ missions: [{ title: 'Will fail', scope: ['src/b.js'], tasks: ['b'] }] })
  await tickScheduler(reopened, { now: 3400 })
  const failedState = await reopened.load({ persist: false })
  const failedAttempt = failedState.plan.attemptLog[1]
  assert.equal(failedAttempt.missionId, 'M2')
  assert.equal(failedAttempt.state, 'terminal')
  assert.equal(failedAttempt.terminalOutcome, 'failed')
  assert.equal(failedAttempt.terminalCode, 'worker-limit')
  assert.equal(failedAttempt.planRevision, 2)
  assert.equal(failedAttempt.attemptId, 'plan-attempt-2-M2-worker')
  assert.equal(failedAttempt.inputDigest, canonicalPlanDigest(failedAttempt.inputSnapshot))
  assert.equal(failedState.plan.attemptSeq, 2, 'counter advanced and never reused/decremented')
  assert.equal(failedState.plan.attemptLog[0].attemptId, first.attemptId)
})

test('later edits leave old attempt snapshots byte-identical; a new attempt from a later revision gets a fresh id/snapshot and never resumes the old instructions', async () => {
  const { tower, rt } = await scaffold()
  await tower.plan({ missions: [{ title: 'Original instructions', scope: ['src/a.js'], tasks: ['old task'], context: 'old context', references: ['docs/a.md'] }] })
  let tick = await tickScheduler(tower, { now: 4000 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  let state = await tower.load()
  const oldAttempt = structuredClone(state.plan.attemptLog[0])
  const oldSnapshotBytes = JSON.stringify(oldAttempt.inputSnapshot)
  const oldDigest = oldAttempt.inputDigest
  assert.equal(oldAttempt.planRevision, 1)
  // Worker dies -> node paused, attempt terminal failed with id/frozen revision.
  await settleFakeWorkerConfirmed(tower, workerRow(state, 'M1').name, { cause: 'crash', state: 'failed' })
  tick = await tickScheduler(tower, { now: 4100 })
  state = await tower.load()
  assert.equal(state.missions[0].status, 'paused')
  assert.equal(state.plan.attemptLog[0].state, 'terminal')
  assert.equal(state.plan.attemptLog[0].terminalOutcome, 'failed')
  assert.equal(state.plan.attemptLog[0].planRevision, 1)
  assert.equal(JSON.stringify(state.plan.attemptLog[0].inputSnapshot), oldSnapshotBytes, 'failure retained the exact frozen input snapshot')
  assert.equal(state.plan.attemptLog[0].inputDigest, oldDigest)
  const oldRecordBytes = JSON.stringify(state.plan.attemptLog[0])
  // Accepted hot edit changes future plan content and resumes the node as rev2.
  const edited = await hotEditPlan(tower, {
    expectedRevision: 1,
    operations: [
      { op: 'retitle', missionId: 'M1', title: 'New future instructions' },
      { op: 'retask', missionId: 'M1', tasks: ['new task one', 'new task two'], context: 'new context' },
      { op: 'resume', missionId: 'M1' },
    ],
    note: 'future supply changed',
  }, { now: 4200, actor: { name: 'tower', role: 'tower' } })
  assert.equal(edited.planRevision, 2)
  state = await tower.load()
  assert.equal(JSON.stringify(state.plan.attemptLog[0]), oldRecordBytes, 'historical attempt record/snapshot/digest/revision is byte-identical after edit')
  assert.equal(state.plan.attemptLog.length, 1)
  assert.equal(state.missions[0].status, 'planned')
  // Next scheduler launch is a fresh attempt with its own frozen rev2 input.
  tick = await tickScheduler(tower, { now: 4300 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  state = await tower.load()
  assert.equal(state.plan.attemptLog.length, 2)
  const fresh = state.plan.attemptLog[1]
  assert.equal(state.plan.attemptSeq, 2)
  assert.notEqual(fresh.attemptId, oldAttempt.attemptId)
  assert.equal(fresh.seq, 2)
  assert.equal(fresh.owner, 'scheduler')
  assert.equal(fresh.planRevision, 2)
  assert.equal(fresh.inputDigest, canonicalPlanDigest(fresh.inputSnapshot))
  assert.notEqual(fresh.inputDigest, oldAttempt.inputDigest)
  assert.equal(fresh.inputSnapshot.title, 'New future instructions')
  assert.deepEqual(fresh.inputSnapshot.tasks.map((task) => task.text), ['new task one', 'new task two'])
  assert.equal(fresh.inputSnapshot.context, 'new context')
  assert.equal(state.plan.attemptLog[0].state, 'terminal')
  assert.equal(JSON.stringify(state.plan.attemptLog[0]), oldRecordBytes, 'old attempt is never mutated/resumed under the new instructions')
  assert.equal(rt.spawned.length, 2)
  assert.equal(rt.spawned[1].attemptId, fresh.attemptId)
  assert.equal(rt.spawned[1].inputDigest, fresh.inputDigest)
  assert.equal(state.plan.revisionLog[0].snapshot.nodes.find((node) => node.id === 'M1').title, 'Original instructions')
  assert.equal(state.plan.revisionLog[1].snapshot.nodes.find((node) => node.id === 'M1').title, 'New future instructions')
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('reviewer attempt freezes its review policy/subject; a clean bound verdict authorizes merge only for that tuple and cannot be inherited by a later attempt/revision', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: false }, spawn: { maxLiveWorkers: 4 } })
  attachFakeMerge(rt, tower)
  // Bound-evidence merge eligibility is evaluated by the scheduler itself here;
  // the tasks/scope portion of the real merge gate is covered by existing suites.
  tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Reviewed node', scope: ['src/a.js'], tasks: ['a'], context: 'rev1 context' }] })
  let tick = await tickScheduler(tower, { now: 5000 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  // Promote the pending launch into its tracked running projection before the
  // worker settles (the same second tick normal scheduling performs).
  await tickScheduler(tower, { now: 5050 })
  let state = await tower.load()
  const workerA = structuredClone(state.plan.attemptLog[0])
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  // A clean verdict for worker attempt A at revision 1 is bound to A's tuple.
  const reviewA = await towerReview(tower, 'M1')
  assert.equal(reviewA.review.status, 'clean')
  await tickScheduler(tower, { now: 5080 })
  // Enable automatic merge only after the old worker run reconciled, so the
  // later clean verdict for the NEW attempt is what can authorize a merge.
  tower.config.scheduler.autoMerge = true
  state = await tower.load()
  const boundA = state.reviews[0]
  assert.equal(boundA.planRevision, 1)
  assert.equal(boundA.inputDigest, workerA.inputDigest)
  assert.equal(boundA.attemptId, workerA.attemptId)
  assert.equal(boundA.reviewedCommit, await tower.branchTip(state.missions[0]))
  const verdictA = evidenceOfKind(state, 'review-verdict')[0]
  assert.equal(verdictA.planRevision, 1)
  assert.equal(verdictA.inputDigest, workerA.inputDigest)
  assert.equal(verdictA.attemptId, workerA.attemptId)
  assert.equal(verdictA.reviewId, boundA.id)
  assert.equal(verdictA.reviewedCommit, boundA.reviewedCommit)
  const oldReviewBytes = JSON.stringify(boundA)
  const oldVerdictBytes = JSON.stringify(verdictA)
  // The node's input changes under a later accepted revision (future work is a
  // new plan revision with its own frozen input). Use the legacy lifecycle
  // update only to reach paused, then the accepted hot edit supplies rev2.
  await fixtureMissionStatus(tower, 'M1', 'paused')
  await hotEditPlan(tower, {
    expectedRevision: 1,
    operations: [
      { op: 'retitle', missionId: 'M1', title: 'Reviewed node v2' },
      { op: 'retask', missionId: 'M1', tasks: ['a', 'new scope'], context: 'rev2 context' },
      { op: 'resume', missionId: 'M1' },
    ],
    note: 'new input must earn new evidence',
  }, { now: 5100, actor: { name: 'tower', role: 'tower' } })
  state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.equal(JSON.stringify(state.reviews[0]), oldReviewBytes)
  assert.equal(JSON.stringify(evidenceOfKind(state, 'review-verdict')[0]), oldVerdictBytes)
  // Scheduler launches fresh worker attempt B at rev2 with a different input.
  tick = await tickScheduler(tower, { now: 5200 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  state = await tower.load()
  const workerB = structuredClone(state.plan.attemptLog[1])
  assert.notEqual(workerB.attemptId, workerA.attemptId)
  assert.equal(workerB.planRevision, 2)
  assert.notEqual(workerB.inputDigest, workerA.inputDigest)
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  // Old clean review A does NOT authorize merge of B; the scheduler asks for B's
  // own reviewer attempt (with frozen reviewer role + subject tuple) instead.
  tick = await tickScheduler(tower, { now: 5300 })
  state = await tower.load()
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'], 'old clean evidence never merges the new attempt; a new review is required')
  const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer')
  assert.ok(reviewerAttempt, 'the new review runs as its own scheduler attempt')
  assert.equal(reviewerAttempt.owner, 'scheduler')
  assert.equal(reviewerAttempt.planRevision, 2)
  assert.equal(reviewerAttempt.inputSnapshot.role, 'reviewer')
  assert.deepEqual(reviewerAttempt.inputSnapshot.review.subject, { attemptId: workerB.attemptId, planRevision: 2, inputDigest: workerB.inputDigest })
  assert.notEqual(reviewerAttempt.inputDigest, workerB.inputDigest)
  assert.equal(evidenceOfKind(state, 'merge-authorization').length, 0)
  assert.equal(state.missions[0].status, 'completed')
  // New clean verdict binds B's exact tuple; old A verdict remains historical.
  await settleFakeWorker(tower, reviewerAttempt.runtimeRefs.rosterName, { cause: 'report', state: 'inactive' })
  const reviewB = await towerReview(tower, 'M1')
  assert.equal(reviewB.review.status, 'clean')
  state = await tower.load()
  assert.equal(state.reviews.length, 2)
  assert.equal(JSON.stringify(state.reviews[0]), oldReviewBytes, 'old verdict row remains readable and unchanged')
  const boundB = state.reviews[1]
  assert.equal(boundB.planRevision, 2)
  assert.equal(boundB.inputDigest, workerB.inputDigest)
  assert.equal(boundB.attemptId, workerB.attemptId)
  assert.equal(boundB.reviewedCommit, boundA.reviewedCommit)
  assert.equal(JSON.stringify(evidenceOfKind(state, 'review-verdict')[0]), oldVerdictBytes, 'old immutable evidence record stays true history')
  assert.deepEqual(evidenceOfKind(state, 'review-verdict')[1].attemptId, workerB.attemptId)
  // Merge authorized now; authorization evidence binds B/revision2/digest/commit.
  tick = await tickScheduler(tower, { now: 5400 })
  state = await tower.load()
  assert.equal(evidenceOfKind(state, 'merge-authorization').length, 1, JSON.stringify({ tick, blocked: state.scheduler.blocked, running: state.scheduler.running, pending: state.scheduler.pending }))
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:merge'])
  assert.equal(state.missions[0].status, 'merged')
  const auth = evidenceOfKind(state, 'merge-authorization')
  assert.equal(auth.length, 1)
  assert.equal(auth[0].planRevision, 2)
  assert.equal(auth[0].inputDigest, workerB.inputDigest)
  assert.equal(auth[0].attemptId, workerB.attemptId)
  assert.equal(auth[0].reviewedCommit, boundB.reviewedCommit)
  assert.equal(auth[0].reviewId, boundB.id)
  assert.equal(auth[0].source, 'scheduler')
  // Reviewer attempt R completed by its verdict; worker attempts keep ids/revisions.
  assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).terminalOutcome, 'completed')
  assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === workerA.attemptId).terminalOutcome, 'completed')
  assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === workerB.attemptId).terminalOutcome, 'completed')
  assert.equal(state.plan.attemptSeq, 3)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('old clean evidence does not cover a completed node whose plan input changed; an unrelated edit leaves its evidence applicable', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: false }, spawn: { maxLiveWorkers: 4 } })
  attachFakeMerge(rt, tower)
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [
    { title: 'Reviewed node', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Other node', scope: ['src/b.js'], tasks: ['b'], deps: ['M1'] },
  ] })
  let tick = await tickScheduler(tower, { now: 6000 })
  assert.deepEqual(tick.actions.map((entry) => entry.missionId), ['M1'])
  await tickScheduler(tower, { now: 6050 })
  let state = await tower.load()
  const row1 = workerRow(state, 'M1')
  await settleFakeWorker(tower, row1.name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  const reviewA = await towerReview(tower, 'M1')
  assert.equal(reviewA.review.status, 'clean')
  await tickScheduler(tower, { now: 6070 })
  state = await tower.load()
  const workerA = structuredClone(attemptsOf(state, 'M1')[0])
  const reviewBytes = JSON.stringify(state.reviews.find((row) => row.missionId === 'M1'))
  // Unrelated edit to planned M2 at rev2 leaves M1's node input unchanged.
  await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M2', title: 'Other node retitled' }], note: 'unrelated edit' }, { now: 6100, actor: { name: 'tower', role: 'tower' } })
  state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.equal(state.missions.find((entry) => entry.id === 'M1').title, 'Reviewed node')
  const readAfterUnrelated = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(readAfterUnrelated.gateBindings.M1.mode, 'bound')
  assert.equal(readAfterUnrelated.gateBindings.M1.attemptCurrent, true, 'unrelated edit did not invalidate M1 attempt input coverage')
  assert.equal(readAfterUnrelated.gateBindings.M1.review.applicable, true)
  assert.equal(readAfterUnrelated.gateBindings.M1.review.reviewId, reviewA.review.id)
  assert.equal(state.reviews.find((row) => row.missionId === 'M1').planRevision, 1, 'historical verdict still names revision it examined')
  // Now append future work to the completed reviewed node itself: input changes.
  await hotEditPlan(tower, { expectedRevision: 2, operations: [{ op: 'retask', missionId: 'M1', tasks: ['a', 'appended scope'] }], note: 'expanded scope' }, { now: 6200, actor: { name: 'tower', role: 'tower' } })
  state = await tower.load()
  assert.equal(state.plan.revision, 3)
  const unchangedReview = state.reviews.find((row) => row.missionId === 'M1')
  assert.equal(JSON.stringify(unchangedReview), reviewBytes, 'old verdict remains intact as true history')
  assert.equal(evidenceOfKind(state, 'review-verdict').length, 1)
  const readChanged = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(readChanged.gateBindings.M1.attemptCurrent, false)
  assert.equal(readChanged.gateBindings.M1.review.applicable, false)
  assert.match(readChanged.gateBindings.M1.review.problem, /changed since worker attempt plan-attempt-1-M1-worker|old evidence does not cover/)
  // The real merge gate refuses to reuse the old clean verdict for the changed node.
  const gate = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gate.ok, false)
  const noReview = gate.blockers.find((entry) => entry.code === 'no-review')
  assert.ok(noReview, JSON.stringify(gate.blockers))
  assert.match(noReview.detail, /changed since worker attempt plan-attempt-1-M1-worker|old evidence|new attempt/i)
  // Scheduler refuses automatic advance and mints no new attempt by itself.
  tick = await tickScheduler(tower, { now: 6300 })
  state = await tower.load()
  assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
  assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'plan-input-changed')
  assert.equal(attemptsOf(state, 'M1').length, 1)
  assert.equal(state.plan.attemptLog[0].attemptId, workerA.attemptId)
})

test('artifact human acceptance binds attempt/revision/digest/tip and expanded future input cannot inherit it', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: true }, gates: { requireTests: false } })
  attachFakeMerge(rt, tower)
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Artifact deliverable', kind: 'artifact', scope: ['dist/**'], artifacts: ['dist/report.txt'], tasks: ['build report'] }] })
  let tick = await tickScheduler(tower, { now: 7000 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  let state = await tower.load()
  const workerA = structuredClone(state.plan.attemptLog[0])
  assert.equal(workerA.inputSnapshot.kind, 'artifact')
  assert.deepEqual(workerA.inputSnapshot.artifacts, ['dist/report.txt'])
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  state = await tower.load()
  const tip = await tower.branchTip(state.missions[0])
  const accepted = await tower.mission({ id: 'M1', accept: { tip, note: 'human accepted delivered artifact' } })
  assert.equal(accepted.mission.status, 'completed')
  state = await tower.load()
  const acceptance = state.missions[0].acceptance
  assert.equal(acceptance.by, 'human')
  assert.equal(acceptance.tip, tip)
  assert.equal(acceptance.planRevision, 1)
  assert.equal(acceptance.inputDigest, workerA.inputDigest)
  assert.equal(acceptance.attemptId, workerA.attemptId)
  const acceptanceEvidence = evidenceOfKind(state, 'acceptance')
  assert.equal(acceptanceEvidence.length, 1)
  assert.equal(acceptanceEvidence[0].planRevision, 1)
  assert.equal(acceptanceEvidence[0].inputDigest, workerA.inputDigest)
  assert.equal(acceptanceEvidence[0].attemptId, workerA.attemptId)
  assert.equal(acceptanceEvidence[0].reviewedCommit, tip)
  assert.equal(acceptanceEvidence[0].decidedBy, 'human')
  const acceptanceBytes = JSON.stringify(acceptance)
  const evidenceBytes = JSON.stringify(acceptanceEvidence[0])
  const gateBefore = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gateBefore.blockers.some((entry) => entry.code === 'acceptance-missing' || entry.code === 'acceptance-stale'), false, JSON.stringify(gateBefore.blockers))
  const readBefore = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(readBefore.gateBindings.M1.acceptance.applicable, true)
  assert.equal(readBefore.gateBindings.M1.acceptance.tip, tip)
  // Append a future task to the completed artifact node: its input changes but
  // the earlier human acceptance still truthfully records only what it examined.
  await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retask', missionId: 'M1', tasks: ['build report', 'follow-up deliverable'] }], note: 'appended future scope' }, { now: 7200, actor: { name: 'tower', role: 'tower' } })
  state = await tower.load()
  assert.equal(state.plan.revision, 2)
  assert.equal(JSON.stringify(state.missions[0].acceptance), acceptanceBytes)
  assert.equal(JSON.stringify(evidenceOfKind(state, 'acceptance')[0]), evidenceBytes, 'old acceptance record remains historical for its exact tuple')
  const gateAfter = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gateAfter.ok, false)
  const stale = gateAfter.blockers.find((entry) => entry.code === 'acceptance-stale')
  assert.ok(stale, JSON.stringify(gateAfter.blockers))
  assert.match(stale.detail, /plan input for M1 changed since worker attempt plan-attempt-1-M1-worker/i)
  const readAfter = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(readAfter.gateBindings.M1.attemptCurrent, false)
  assert.equal(readAfter.gateBindings.M1.acceptance.applicable, false)
  // No automatic merge or silent replacement attempt.
  tick = await tickScheduler(tower, { now: 7300 })
  state = await tower.load()
  assert.equal(state.missions[0].status, 'completed')
  assert.equal(attemptsOf(state, 'M1').length, 1)
  assert.equal(evidenceOfKind(state, 'merge-authorization').length, 0)
})

test('evidence/test runs bind to the examining attempt; a new attempt cannot inherit an old passing run and must earn its own', async () => {
  const { tower, rt, vcs } = await scaffold({ review: { mode: 'off' }, gates: { requireTests: true }, scheduler: { autoMerge: false } })
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Tested node', scope: ['src/a.js'], tasks: ['a'] }] })
  let tick = await tickScheduler(tower, { now: 8000 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  let state = await tower.load()
  const workerA = structuredClone(state.plan.attemptLog[0])
  const rowA = workerRow(state, 'M1')
  const tip = await tower.branchTip(state.missions[0])
  const runA = await tower.recordTestRun({
    missionId: 'M1',
    source: { by: rowA.name, role: 'worker', agentId: rowA.agentId },
    receipt: { ok: true, status: 'passed', name: 'tests', kind: 'tests', treeTip: tip, commands: [{ id: 'tests', command: 'node --test', exitCode: 0 }], tests: [{ name: 'a.test.mjs', status: 'passed' }], count: 1 },
  })
  assert.equal(runA.id, 'run-1')
  assert.equal(runA.planRevision, 1)
  assert.equal(runA.inputDigest, workerA.inputDigest)
  assert.equal(runA.attemptId, workerA.attemptId)
  assert.equal(runA.commit, await tower.branchTip(state.missions[0]))
  state = await tower.load()
  const runEvidenceA = evidenceOfKind(state, 'evidence-run')[0]
  assert.equal(runEvidenceA.runId, 'run-1')
  assert.equal(runEvidenceA.planRevision, 1)
  assert.equal(runEvidenceA.inputDigest, workerA.inputDigest)
  assert.equal(runEvidenceA.attemptId, workerA.attemptId)
  assert.equal(runEvidenceA.reviewedCommit, runA.commit)
  assert.equal(runEvidenceA.ok, true)
  const runABytes = JSON.stringify(runA)
  await settleFakeWorker(tower, rowA.name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  await tickScheduler(tower, { now: 8060 })
  const gateA = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gateA.blockers.some((entry) => entry.code === 'tests-missing'), false, JSON.stringify(gateA.blockers))
  // New revision + new worker attempt B on the same node.
  await fixtureMissionStatus(tower, 'M1', 'paused')
  await hotEditPlan(tower, {
    expectedRevision: 1,
    operations: [
      { op: 'retask', missionId: 'M1', tasks: ['a', 'new verification scope'], context: 'rev2 verification context' },
      { op: 'resume', missionId: 'M1' },
    ],
    note: 'new attempt must verify itself',
  }, { now: 8100, actor: { name: 'tower', role: 'tower' } })
  tick = await tickScheduler(tower, { now: 8200 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  state = await tower.load()
  const workerB = structuredClone(state.plan.attemptLog[1])
  assert.equal(workerB.planRevision, 2)
  assert.notEqual(workerB.attemptId, workerA.attemptId)
  assert.notEqual(workerB.inputDigest, workerA.inputDigest)
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  state = await tower.load()
  assert.equal(state.missions[0].testRuns.length, 1)
  assert.equal(JSON.stringify(state.missions[0].testRuns[0]), runABytes, 'old passing run remains readable with its original binding')
  const gateB = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gateB.ok, false)
  const missing = gateB.blockers.find((entry) => entry.code === 'tests-missing')
  assert.ok(missing, JSON.stringify(gateB.blockers))
  assert.match(missing.detail, /bound to attempt plan-attempt-1-M1-worker|not current worker attempt plan-attempt-2-M1-worker|new attempt/i)
  // B records its own evidence run; it binds B/revision2/digest and satisfies the gate.
  const rowB = workerRow(state, 'M1')
  const runB = await tower.recordTestRun({
    missionId: 'M1',
    source: { by: rowB.name, role: 'worker', agentId: rowB.agentId },
    receipt: { ok: true, status: 'passed', name: 'tests', kind: 'tests', treeTip: tip, commands: [{ id: 'tests', command: 'node --test', exitCode: 0 }], tests: [{ name: 'a.test.mjs', status: 'passed' }], count: 1 },
  })
  assert.equal(runB.id, 'run-2')
  assert.equal(runB.planRevision, 2)
  assert.equal(runB.inputDigest, workerB.inputDigest)
  assert.equal(runB.attemptId, workerB.attemptId)
  state = await tower.load()
  assert.equal(JSON.stringify(state.missions[0].testRuns[0]), runABytes, 'old run remains byte-identical history')
  const evidenceRows = evidenceOfKind(state, 'evidence-run')
  assert.equal(evidenceRows.length, 2)
  assert.equal(evidenceRows[0].attemptId, workerA.attemptId)
  assert.equal(evidenceRows[1].attemptId, workerB.attemptId)
  const gateBFresh = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gateBFresh.blockers.some((entry) => entry.code === 'tests-missing'), false, JSON.stringify(gateBFresh.blockers))
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('plan auto-review passes are immutable evidence for their exact revision and canonical plan digest; later revisions need a fresh pass', async () => {
  const { tower } = await createPlanTower({ scheduler: { enabled: false }, plan: { autoReview: { enabled: true, maxRounds: 3, timeoutMs: 5000 } } })
  await tower.plan({ missions: [{ title: 'Plan review target', scope: ['src/a.js'], tasks: ['a'] }] })
  let state = await tower.load()
  assert.deepEqual(state.plan.evidenceLog, [])
  assert.equal(state.plan.evidenceSeq, 0)
  const round1 = await runPlanReviewRound(tower, {
    now: 9000,
    runner: async () => ({ reviewer: { agentId: 'plan-child-1', name: 'plan-reviewer-1', preset: 'tower-reviewer', model: 'review-model' }, verdict: PASS }),
  })
  assert.equal(round1.status, 'passed')
  state = await tower.load()
  assert.equal(state.plan.evidenceLog.length, 1)
  const pass1 = structuredClone(state.plan.evidenceLog[0])
  const digest1 = planSnapshotDigest(canonicalPlanInputSnapshot(state))
  assert.equal(pass1.kind, 'plan-review')
  assert.equal(pass1.verdict, 'pass')
  assert.equal(pass1.decidedBy, 'reviewer')
  assert.equal(pass1.planRevision, 1)
  assert.equal(pass1.inputDigest, digest1)
  assert.equal(planReviewGate(state, tower.config).ok, true)
  assert.equal(planReviewProjection(state, tower.config).status, 'passed')
  const pass1Bytes = JSON.stringify(pass1)
  // Ordinary task progress is not plan-bearing input: it must not stale the pass.
  await tower.mission({ id: 'M1', task_start: 'a' })
  await tower.mission({ id: 'M1', task_done: 'a' })
  state = await tower.load()
  assert.equal(state.plan.revision, 1)
  assert.equal(planSnapshotDigest(canonicalPlanInputSnapshot(state)), digest1, 'task progress leaves the canonical plan-input digest unchanged')
  assert.equal(planReviewGate(state, tower.config).ok, true, 'task progress does not invalidate a plan auto-review pass')
  assert.equal(planReviewProjection(state, tower.config).status, 'passed')
  assert.equal(planReviewProjection(state, tower.config).stale, false)
  assert.equal(JSON.stringify(state.plan.evidenceLog[0]), pass1Bytes)
  // Accepted edit creates revision 2 with different canonical content/digest.
  await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'Plan review target revised' }], note: 'new revision requires own pass' }, { now: 9100, actor: { name: 'tower', role: 'tower' } })
  state = await tower.load()
  const digest2 = planSnapshotDigest(canonicalPlanInputSnapshot(state))
  assert.notEqual(digest2, digest1)
  assert.equal(state.plan.revision, 2)
  assert.equal(JSON.stringify(state.plan.evidenceLog[0]), pass1Bytes, 'old pass remains immutable historical evidence for revision 1/digest 1')
  assert.equal(state.plan.evidenceLog.length, 1)
  assert.equal(planReviewGate(state, tower.config).ok, false)
  assert.equal(planReviewProjection(state, tower.config).status, 'pending')
  assert.equal(state.plan.reviews.length, 1, 'old verdict display row stays readable')
  const round2 = await runPlanReviewRound(tower, {
    now: 9200,
    runner: async () => ({ reviewer: { agentId: 'plan-child-2', name: 'plan-reviewer-2', preset: 'tower-reviewer', model: 'review-model' }, verdict: PASS }),
  })
  assert.equal(round2.status, 'passed')
  state = await tower.load()
  assert.equal(state.plan.evidenceLog.length, 2)
  assert.equal(JSON.stringify(state.plan.evidenceLog[0]), pass1Bytes, 'appending the new pass never rewrites earlier evidence')
  const pass2 = state.plan.evidenceLog[1]
  assert.equal(pass2.kind, 'plan-review')
  assert.equal(pass2.verdict, 'pass')
  assert.equal(pass2.planRevision, 2)
  assert.equal(pass2.inputDigest, digest2)
  assert.equal(planReviewGate(state, tower.config).ok, true)
  assert.equal(planReviewProjection(state, tower.config).status, 'passed')
  // Same-revision content drift also invalidates the pass because canonical digest differs.
  state.missions[0].context = 'legacy drift without revision bump'
  state.revision += 1
  await tower.writeState(state)
  const drifted = await tower.load()
  assert.equal(planReviewGate(drifted, tower.config).ok, false)
  assert.equal(planReviewProjection(drifted, tower.config).status, 'stale')
  assert.equal(JSON.stringify(drifted.plan.evidenceLog[0]), pass1Bytes)
  assert.equal(drifted.plan.evidenceLog.length, 2, 'drift does not erase historical passes or create a pass')
  assert.doesNotThrow(() => validateState(structuredClone(drifted)))
})

test('planDag exposes role-projected attempt metadata/replay and opt-in evidence/bound gate state', async () => {
  const { tower, rt } = await scaffold()
  await tower.plan({ missions: [
    { title: 'Owned one', scope: ['src/a.js'], tasks: ['a'], context: 'context one' },
    { title: 'Owned two', scope: ['src/b.js'], tasks: ['b'], context: 'context two' },
  ] })
  let tick = await tickScheduler(tower, { now: 9500 })
  assert.equal(tick.actions.length, 2)
  let state = await tower.load()
  const m1 = attemptsOf(state, 'M1')[0]
  const m2 = attemptsOf(state, 'M2')[0]
  assert.notEqual(m1.attemptId, m2.attemptId)
  const row1 = workerRow(state, 'M1')
  // A bound evidence run gives the worker's own projection something to read.
  await tower.recordTestRun({
    missionId: 'M1',
    source: { by: row1.name, role: 'worker', agentId: row1.agentId },
    receipt: { ok: true, status: 'passed', name: 'tests', kind: 'tests', commands: [{ id: 'tests', command: 'node --test', exitCode: 0 }], tests: [{ name: 'a.test.mjs', status: 'passed' }], count: 1 },
  })
  state = await tower.load()
  const operator = await readPlanDag(tower, { limit: 5, attemptLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(operator.planAttempts.total, 2)
  assert.equal(operator.planAttempts.entries.length, 2)
  assert.equal(operator.planAttempts.entries[0].inputSnapshot, undefined, 'list metadata never carries snapshot bodies')
  assert.equal(operator.planAttempts.entries[0].owner, 'scheduler')
  assert.equal(operator.planAttempts.entries[0].planRevision, 1)
  assert.match(operator.planAttempts.entries[0].inputDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(operator.planAttempt, undefined)
  assert.equal(operator.planEvidence.total, 1)
  assert.equal(operator.planEvidence.omitted, true)
  assert.deepEqual(operator.planEvidence.entries, [], 'default planDag keeps evidence bodies opt-in for Host output budget')
  const operatorEvidence = await readPlanDag(tower, { limit: 5, evidenceOffset: 0, evidenceLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(operatorEvidence.planEvidence.omitted, false)
  assert.equal(operatorEvidence.planEvidence.entries.length, 1)
  assert.equal(operatorEvidence.planEvidence.entries[0].attemptId, m1.attemptId)
  assert.equal(operatorEvidence.planEvidence.entries[0].runId, 'run-1')
  const replayOp = await readPlanDag(tower, { limit: 5, attemptId: m2.attemptId }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(replayOp.planAttempt.available, true)
  assert.equal(replayOp.planAttempt.attemptId, m2.attemptId)
  assert.equal(replayOp.planAttempt.inputDigest, m2.inputDigest)
  assert.deepEqual(replayOp.planAttempt.inputSnapshot, m2.inputSnapshot)
  assert.equal(operator.gateBindings.M1.mode, 'bound')
  assert.equal(operator.gateBindings.M1.attemptId, m1.attemptId)
  assert.equal(operator.gateBindings.M1.evidence.applicable, true)
  // A worker actor sees only its own attempt/evidence/binding, never M2's.
  const workerActor = { role: 'worker', name: row1.name, agentId: row1.agentId, missionId: 'M1' }
  const own = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceLimit: 10, attemptId: m2.attemptId }, { actor: workerActor })
  assert.equal(own.planAttempts.total, 1)
  assert.equal(own.planAttempts.scope, 'own-attempts')
  assert.equal(own.planAttempts.entries[0].attemptId, m1.attemptId)
  assert.equal(own.planAttempt.available, false, 'another attempt id is not visible to a worker')
  assert.equal(own.planAttempt.reason, 'not-retained-or-not-visible')
  assert.equal(own.planEvidence.total, 1)
  assert.equal(own.planEvidence.entries[0].attemptId, m1.attemptId)
  assert.equal(own.planEvidence.entries[0].reviewerAttemptId, undefined)
  assert.deepEqual(Object.keys(own.gateBindings), ['M1'])
  const ownReplay = await readPlanDag(tower, { limit: 5, attemptId: m1.attemptId }, { actor: workerActor })
  assert.equal(ownReplay.planAttempt.available, true)
  assert.deepEqual(ownReplay.planAttempt.inputSnapshot, m1.inputSnapshot)
  const reviewerActor = { role: 'reviewer', name: 'reviewer-M1-x', agentId: 'agent-reviewer-x', missionId: 'M1' }
  const reviewerRead = await readPlanDag(tower, { limit: 5, attemptLimit: 10 }, { actor: reviewerActor })
  assert.equal(reviewerRead.planAttempts.total, 0, 'a reviewer has no own scheduler attempt yet and sees none of the workers attempts')
  assert.deepEqual(reviewerRead.gateBindings, {})
})

test('role redaction: a non-operator worker sees only its own attempt binding, never a successor attempt for the same node', async () => {
  const { tower } = await scaffold()
  await tower.plan({ missions: [{ title: 'Redacted node', scope: ['src/a.js'], tasks: ['a'], context: 'ctx' }] })
  await tickScheduler(tower, { now: 11_000 })
  let state = await tower.load()
  const workerA = attemptsOf(state, 'M1')[0]
  const rowA = workerRow(state, 'M1')
  const actorA = { role: 'worker', name: rowA.name, agentId: rowA.agentId, missionId: 'M1' }
  // While A is the current worker attempt it may see its own bound gate state.
  const before = await readPlanDag(tower, { limit: 5, attemptLimit: 10 }, { actor: actorA })
  assert.equal(before.gateBindings.M1.attemptId, workerA.attemptId)
  // A crashes; the node is paused; a later accepted revision reopens future work
  // and the scheduler mints a fresh successor attempt B.
  await settleFakeWorkerConfirmed(tower, rowA.name, { cause: 'crash', state: 'failed' })
  await tickScheduler(tower, { now: 11_100 })
  await hotEditPlan(tower, {
    expectedRevision: 1,
    operations: [
      { op: 'retitle', missionId: 'M1', title: 'Redacted node v2' },
      { op: 'resume', missionId: 'M1' },
    ],
    note: 'successor work',
  }, { now: 11_200, actor: { name: 'tower', role: 'tower' } })
  await tickScheduler(tower, { now: 11_300 })
  state = await tower.load()
  const workerB = attemptsOf(state, 'M1').find((entry) => entry.attemptId !== workerA.attemptId)
  assert.ok(workerB, 'successor attempt exists')
  assert.notEqual(workerB.inputDigest, workerA.inputDigest)
  // A's historical attempt remains its own, but the live bound gate tuple of B
  // must not be projected to the old worker through gateBindings.
  const afterA = await readPlanDag(tower, { limit: 5, attemptLimit: 10, attemptId: workerB.attemptId }, { actor: actorA })
  assert.equal(afterA.planAttempts.total, 1)
  assert.equal(afterA.planAttempts.entries[0].attemptId, workerA.attemptId)
  assert.equal(afterA.planAttempt.available, false)
  assert.equal(Object.hasOwn(afterA.gateBindings, 'M1'), false, JSON.stringify(afterA.gateBindings.M1))
  // The current worker B still sees its own binding.
  const rowB = workerRow(state, 'M1')
  const actorB = { role: 'worker', name: rowB.name, agentId: rowB.agentId, missionId: 'M1' }
  const afterB = await readPlanDag(tower, { limit: 5, attemptLimit: 10 }, { actor: actorB })
  assert.equal(afterB.gateBindings.M1.attemptId, workerB.attemptId)
  assert.equal(afterB.planAttempts.entries[0].attemptId, workerB.attemptId)
})

test('task progress is not plan-bearing input: task_start/stop/done/drop keep the frozen attempt and its review and merge gates applicable', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: false }, spawn: { maxLiveWorkers: 4 } })
  const merges = attachFakeMerge(rt, tower)
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Progress node', scope: ['src/a.js'], tasks: ['a', 'b', 'c'], context: 'progress ctx' }] })
  let tick = await tickScheduler(tower, { now: 13_000 })
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'])
  await tickScheduler(tower, { now: 13_050 })
  let state = await tower.load()
  const workerA = structuredClone(state.plan.attemptLog[0])
  const snapshotBytes = JSON.stringify(workerA.inputSnapshot)
  assert.equal(workerA.inputSnapshot.tasks.some((task) => Object.hasOwn(task, 'status')), false, 'frozen plan-bearing tasks carry text only, never mutable progress')
  const digestBeforeProgress = workerA.inputDigest
  // Ordinary worker task progress never edits the plan revision or plan-bearing input.
  await tower.mission({ id: 'M1', task_start: 'a' })
  await tower.mission({ id: 'M1', task_stop: 'a' })
  await tower.mission({ id: 'M1', task_start: 'a' })
  await tower.mission({ id: 'M1', task_done: 'a' })
  await tower.mission({ id: 'M1', task_start: 'b' })
  await tower.mission({ id: 'M1', task_done: 'b' })
  await tower.mission({ id: 'M1', task_drop: 'c', task_drop_reason: 'not needed' })
  state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === 'M1')
  assert.deepEqual(mission.tasks.map((task) => [task.text, task.status]), [['a', 'done'], ['b', 'done'], ['c', 'dropped']])
  assert.equal(state.plan.revision, 1)
  assert.equal(JSON.stringify(state.plan.attemptLog[0].inputSnapshot), snapshotBytes, 'task progress never mutates the frozen attempt snapshot')
  assert.equal(state.plan.attemptLog[0].inputDigest, digestBeforeProgress)
  assert.equal(workerA.inputSnapshot.tasks.map((task) => task.text).join(','), 'a,b,c')
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  await tickScheduler(tower, { now: 13_100 })
  // A human/tower clean verdict for the attempt still binds and passes the real gate.
  const review = await towerReview(tower, 'M1')
  assert.equal(review.review.status, 'clean')
  state = await tower.load()
  assert.equal(state.reviews.length, 1)
  const bound = state.reviews[0]
  assert.equal(bound.attemptId, workerA.attemptId)
  assert.equal(bound.planRevision, 1)
  assert.equal(bound.inputDigest, workerA.inputDigest)
  const read = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceLimit: 10 }, { actor: { role: 'tower', name: 'tower' } })
  assert.equal(read.gateBindings.M1.attemptCurrent, true, 'task progress is not a plan-input change')
  assert.equal(read.gateBindings.M1.review.applicable, true)
  assert.equal(read.gateBindings.M1.review.reviewId, review.review.id)
  const gate = await tower.evaluateGate({ missionId: 'M1', action: 'merge' })
  assert.equal(gate.ok, true, JSON.stringify(gate.blockers))
  assert.equal(gate.blockers.some((entry) => /plan-input|changed since worker attempt|acceptance-stale|review-stale/.test(`${entry.code} ${entry.detail}`)), false)
  // The scheduler still authorizes and records the merge for the same attempt.
  tower.config.scheduler.autoMerge = true
  tick = await tickScheduler(tower, { now: 13_200 })
  state = await tower.load()
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:merge'], JSON.stringify({ blocked: state.scheduler.blocked, running: state.scheduler.running, pending: state.scheduler.pending }))
  assert.equal(merges.length, 1)
  assert.equal(state.missions[0].status, 'merged')
  const auth = evidenceOfKind(state, 'merge-authorization')
  assert.equal(auth.length, 1)
  assert.equal(auth[0].attemptId, workerA.attemptId)
  assert.equal(auth[0].planRevision, 1)
  assert.equal(auth[0].inputDigest, workerA.inputDigest)
  assert.equal(state.plan.attemptLog[0].inputDigest, workerA.inputDigest)
  assert.equal(JSON.stringify(state.plan.attemptLog[0].inputSnapshot), snapshotBytes)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('an old reviewer attempt cannot bind a clean verdict or evidence run to a successor worker attempt', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: false }, spawn: { maxLiveWorkers: 4 }, review: { mode: 'required', maxRoundsPerReviewer: 5 } })
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Reviewer subject node', scope: ['src/a.js'], tasks: ['a'], context: 'rev1 context' }] })
  let tick = await tickScheduler(tower, { now: 14_000 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  await tickScheduler(tower, { now: 14_050 })
  let state = await tower.load()
  const workerA = structuredClone(state.plan.attemptLog[0])
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  // The scheduler launches reviewer attempt RA, which freezes worker A as its subject.
  tick = await tickScheduler(tower, { now: 14_100 })
  state = await tower.load()
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'], JSON.stringify({ blocked: state.scheduler.blocked, pending: state.scheduler.pending }))
  const reviewerAttemptA = state.plan.attemptLog.find((entry) => entry.role === 'reviewer')
  assert.ok(reviewerAttemptA)
  assert.deepEqual(reviewerAttemptA.inputSnapshot.review.subject, { attemptId: workerA.attemptId, planRevision: 1, inputDigest: workerA.inputDigest })
  // Give the fake reviewer row a usable recorded commit (no real checkout in the scripted VCS).
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    const row = draft.roster.find((entry) => entry.missionId === 'M1' && entry.role === 'reviewer' && entry.name === reviewerAttemptA.runtimeRefs.rosterName)
    assert.ok(row, 'reviewer roster row exists')
    row.reviewCommit = 'c'.repeat(40)
    delete row.reviewCheckout
    draft.revision += 1
    draft.updatedAt = Date.now()
    await tower.writeState(draft, held)
  })
  // RA ends without a verdict; its roster registration stays behind. Pause the
  // scheduler while reconciling so it does not immediately launch a replacement
  // for A before the successor revision exists.
  await settleFakeWorkerConfirmed(tower, reviewerAttemptA.runtimeRefs.rosterName, { cause: 'report', state: 'inactive' })
  await pauseScheduler(tower, { reason: 'reviewer ended without verdict; keep its registration for the successor scenario' })
  await tickScheduler(tower, { now: 14_110 })
  state = await tower.load()
  assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttemptA.attemptId).state, 'terminal')
  // New revision and successor worker attempt B exist; RA still remembers only A.
  await fixtureMissionStatus(tower, 'M1', 'paused')
  await hotEditPlan(tower, {
    expectedRevision: 1,
    operations: [
      { op: 'retitle', missionId: 'M1', title: 'Reviewer subject node v2' },
      { op: 'retask', missionId: 'M1', tasks: ['a', 'evidence'], context: 'rev2 context' },
      { op: 'resume', missionId: 'M1' },
    ],
    note: 'successor must earn its own reviewer attempt',
  }, { now: 14_200, actor: { name: 'tower', role: 'tower' } })
  await resumeScheduler(tower, { note: 'launch the successor worker attempt' })
  tick = await tickScheduler(tower, { now: 14_300 })
  state = await tower.load()
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'], JSON.stringify({ blocked: state.scheduler.blocked, pending: state.scheduler.pending }))
  const workerB = state.plan.attemptLog.filter((entry) => entry.role === 'worker').at(-1)
  assert.notEqual(workerB.attemptId, workerA.attemptId)
  assert.equal(workerB.planRevision, 2)
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  state = await tower.load()
  assert.equal((state.reviews ?? []).length, 0)
  const revisionBeforeOldReviewer = state.revision
  const rowA = state.roster.find((entry) => entry.name === reviewerAttemptA.runtimeRefs.rosterName)
  assert.ok(rowA, 'old reviewer roster row is still registered')
  await assert.rejects(
    () => reviewerReview(tower, 'M1', rowA),
    (error) => error.code === 'invalid-transition' && /examined worker attempt|current worker attempt|frozen subject/i.test(error.message),
  )
  state = await tower.load()
  assert.equal(state.revision, revisionBeforeOldReviewer, 'the refused verdict writes nothing')
  assert.equal((state.reviews ?? []).length, 0)
  assert.equal(evidenceOfKind(state, 'review-verdict').length, 0)
  assert.equal(state.missions[0].status, 'completed')
  // An old reviewer also cannot attach an evidence run to the successor attempt.
  await assert.rejects(
    () => tower.recordTestRun({
      missionId: 'M1',
      source: { by: rowA.name, role: 'reviewer', agentId: rowA.agentId },
      receipt: { ok: true, status: 'passed', name: 'old reviewer evidence', kind: 'tests', tests: [{ name: 'x', status: 'passed' }], count: 1 },
    }),
    (error) => error.code === 'invalid-transition' && /examined worker attempt|current worker attempt|frozen subject/i.test(error.message),
  )
  state = await tower.load()
  assert.equal((state.missions[0].testRuns ?? []).length, 0)
  assert.equal(evidenceOfKind(state, 'evidence-run').length, 0)
  // A fresh scheduler reviewer attempt for B freezes B as its subject and works legitimately.
  tick = await tickScheduler(tower, { now: 14_400 })
  state = await tower.load()
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'], JSON.stringify({ blocked: state.scheduler.blocked, pending: state.scheduler.pending }))
  const reviewerAttemptB = state.plan.attemptLog.filter((entry) => entry.role === 'reviewer').at(-1)
  assert.notEqual(reviewerAttemptB.attemptId, reviewerAttemptA.attemptId)
  assert.deepEqual(reviewerAttemptB.inputSnapshot.review.subject, { attemptId: workerB.attemptId, planRevision: 2, inputDigest: workerB.inputDigest })
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    const row = draft.roster.find((entry) => entry.missionId === 'M1' && entry.role === 'reviewer' && entry.name === reviewerAttemptB.runtimeRefs.rosterName)
    assert.ok(row, 'fresh reviewer roster row exists')
    row.reviewCommit = await tower.branchTip(draft.missions.find((entry) => entry.id === 'M1'))
    delete row.reviewCheckout
    draft.revision += 1
    draft.updatedAt = Date.now()
    await tower.writeState(draft, held)
  })
  state = await tower.load()
  // A worker-only run first proves the reviewer's own evidence page never leaks it.
  const rowBWorker = workerRow(state, 'M1')
  await tower.recordTestRun({
    missionId: 'M1',
    source: { by: rowBWorker.name, role: 'worker', agentId: rowBWorker.agentId },
    receipt: { ok: true, status: 'passed', name: 'worker-only-run', kind: 'tests', tests: [{ name: 'a', status: 'passed' }], count: 1 },
  })
  state = await tower.load()
  const rowB = state.roster.find((entry) => entry.name === reviewerAttemptB.runtimeRefs.rosterName)
  const reviewB = await reviewerReview(tower, 'M1', rowB)
  assert.equal(reviewB.review.status, 'clean')
  state = await tower.load()
  assert.equal(state.reviews.length, 1)
  assert.equal(state.reviews[0].attemptId, workerB.attemptId)
  assert.equal(state.reviews[0].inputDigest, workerB.inputDigest)
  assert.equal(state.reviews[0].reviewerAttemptId, reviewerAttemptB.attemptId)
  assert.equal(state.reviews[0].reviewerInputDigest, reviewerAttemptB.inputDigest)
  const verdicts = evidenceOfKind(state, 'review-verdict')
  assert.equal(verdicts.length, 1)
  assert.equal(verdicts[0].attemptId, workerB.attemptId)
  assert.equal(verdicts[0].reviewerAttemptId, reviewerAttemptB.attemptId)
  // The producing reviewer sees its own verdict row, without worker-only runs or operator fields.
  const reviewerActor = { role: 'reviewer', name: rowB.name, agentId: rowB.agentId, missionId: 'M1' }
  const reviewerRead = await readPlanDag(tower, { limit: 5, attemptLimit: 10, evidenceOffset: 0, evidenceLimit: 10 }, { actor: reviewerActor })
  assert.equal(reviewerRead.planEvidence.scope, 'own-attempts')
  assert.equal(reviewerRead.planEvidence.total, 1, JSON.stringify(reviewerRead.planEvidence))
  assert.equal(reviewerRead.planEvidence.entries[0].kind, 'review-verdict')
  assert.equal(reviewerRead.planEvidence.entries[0].reviewId, reviewB.review.id)
  assert.equal(reviewerRead.planEvidence.entries[0].reviewerAttemptId, undefined)
  assert.equal(reviewerRead.planEvidence.entries[0].producerAttemptId, undefined)
  assert.equal(JSON.stringify(reviewerRead.planEvidence).includes('worker-only-run'), false)
  // Defense in depth: even a ledger record whose producer is pointed at RA is refused.
  const tampered = structuredClone(state)
  const tamperedRecord = tampered.plan.evidenceLog.find((entry) => entry.kind === 'review-verdict')
  tamperedRecord.reviewerAttemptId = reviewerAttemptA.attemptId
  const tamperedRow = tampered.reviews.find((entry) => entry.id === reviewB.review.id)
  tamperedRow.reviewerAttemptId = reviewerAttemptA.attemptId
  tamperedRow.reviewerInputDigest = reviewerAttemptA.inputDigest
  const tamperedEvidence = evaluateReviewEvidence(tampered, tampered.missions.find((entry) => entry.id === 'M1'), tampered.missions[0].worktree.branch)
  assert.equal(tamperedEvidence.applicable, false)
  assert.match(String(tamperedEvidence.problem), /frozen subject|examined worker attempt|current worker attempt|inconsistent/i)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('an already-landed successor attempt with only an old clean verdict is not auto-reconciled and record cannot inherit it', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: false }, spawn: { maxLiveWorkers: 4 } })
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Landed successor', scope: ['src/a.js'], tasks: ['a'], context: 'rev1 context' }] })
  let tick = await tickScheduler(tower, { now: 15_000 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  let state = await tower.load()
  const workerA = structuredClone(state.plan.attemptLog[0])
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  const reviewA = await towerReview(tower, 'M1')
  assert.equal(reviewA.review.status, 'clean')
  await tickScheduler(tower, { now: 15_050 })
  state = await tower.load()
  const reviewABytes = JSON.stringify(state.reviews[0])
  // A later accepted revision and successor worker attempt B with no verdict of its own.
  await fixtureMissionStatus(tower, 'M1', 'paused')
  await hotEditPlan(tower, {
    expectedRevision: 1,
    operations: [
      { op: 'retitle', missionId: 'M1', title: 'Landed successor v2' },
      { op: 'retask', missionId: 'M1', tasks: ['a', 'b'], context: 'rev2 context' },
      { op: 'resume', missionId: 'M1' },
    ],
    note: 'successor work needs its own evidence',
  }, { now: 15_100, actor: { name: 'tower', role: 'tower' } })
  tick = await tickScheduler(tower, { now: 15_200 })
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'])
  state = await tower.load()
  const workerB = state.plan.attemptLog.filter((entry) => entry.role === 'worker').at(-1)
  assert.notEqual(workerB.attemptId, workerA.attemptId)
  assert.equal(workerB.planRevision, 2)
  assert.notEqual(workerB.inputDigest, workerA.inputDigest)
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  state = await tower.load()
  const branchTip = await tower.branchTip(state.missions[0])
  assert.equal(await tower.isAncestor(tower.root, branchTip, await tower.revParse(tower.root, 'HEAD')), true, 'the successor branch tip is already contained in base')
  assert.equal(state.missions[0].status, 'completed')
  // Without record: the old clean verdict for A must not reconcile landed successor B.
  const merged = await tower.merge({ missionId: 'M1', activity: {} })
  assert.equal(merged.ok, false, JSON.stringify(merged))
  assert.ok(merged.blockers.some((entry) => entry.code === 'no-review' || /bound to attempt|not current worker attempt|must earn its own review/i.test(entry.detail)), JSON.stringify(merged.blockers))
  state = await tower.load()
  assert.equal(state.missions[0].status, 'completed')
  assert.equal(state.missions[0].mergedCommit, undefined)
  assert.equal(evidenceOfKind(state, 'merge-authorization').length, 0)
  assert.equal(JSON.stringify(state.reviews[0]), reviewABytes)
  // With explicit record: the old clean verdict still cannot stand in for B's review.
  const recorded = await tower.merge({ missionId: 'M1', activity: {}, record: { reason: 'old clean verdict inherited for landed successor', commits: [branchTip] } })
  assert.equal(recorded.ok, false, JSON.stringify(recorded))
  assert.ok(recorded.blockers.some((entry) => entry.code === 'no-review' || /bound to attempt|not current worker attempt|must earn its own review/i.test(entry.detail)), JSON.stringify(recorded.blockers))
  state = await tower.load()
  assert.equal(state.missions[0].status, 'completed')
  assert.equal(state.missions[0].mergedCommit, undefined)
  assert.equal(evidenceOfKind(state, 'merge-authorization').length, 0)
  assert.equal(JSON.stringify(state.reviews[0]), reviewABytes)
  assert.equal(evidenceOfKind(state, 'review-verdict').length, 1)
  assert.equal(evidenceOfKind(state, 'review-verdict')[0].attemptId, workerA.attemptId)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('explicit human record reconciliation still works for a landed bound attempt whose own applicable verdict is not clean', async () => {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: false }, spawn: { maxLiveWorkers: 4 } })
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: 'Bound record node', scope: ['src/a.js'], tasks: ['a'], context: 'record ctx' }] })
  let tick = await tickScheduler(tower, { now: 15_500 })
  assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
  let state = await tower.load()
  const worker = structuredClone(state.plan.attemptLog[0])
  await settleFakeWorker(tower, workerRow(state, 'M1').name, { cause: 'report', state: 'inactive', missionStatus: 'completed' })
  const verdict = await towerReview(tower, 'M1', {
    status: 'p2-1items',
    merge: 'fix-then-merge',
    findings: [{ severity: 'p2', file: 'src/a.js', line: 1, requirement: 'human checked the follow-up fix' }],
    decision: 'fix first then land',
  })
  assert.equal(verdict.review.status, 'p2-1items')
  // The non-clean verdict returned the mission to active; the human resolved
  // the finding and re-completed it before recording the landed merge.
  await tower.mission({ id: 'M1', task_done: 'a' })
  await fixtureMissionStatus(tower, 'M1', 'completed')
  state = await tower.load()
  assert.equal(state.missions[0].status, 'completed')
  assert.equal(state.reviews[0].attemptId, worker.attemptId)
  const branchTip = await tower.branchTip(state.missions[0])
  assert.equal(await tower.isAncestor(tower.root, branchTip, await tower.revParse(tower.root, 'HEAD')), true)
  const recorded = await tower.merge({ missionId: 'M1', activity: {}, record: { reason: 'human resolved the P2 after the bound verdict; work already landed', commits: [branchTip] } })
  assert.equal(recorded.ok, true, JSON.stringify(recorded))
  assert.equal(recorded.recorded, true)
  assert.equal(recorded.basis, 'review-superseded')
  state = await tower.load()
  assert.equal(state.missions[0].status, 'merged')
  assert.equal(state.reviews[0].attemptId, worker.attemptId)
  assert.equal(state.reviews[0].inputDigest, worker.inputDigest)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('legacy passed plan auto-review marker survives unrelated evidence writes until an authoritative plan-review record exists', async () => {
  const { tower } = await createPlanTower({ scheduler: { enabled: true, autoMerge: false }, plan: { autoReview: { enabled: true, maxRounds: 3, timeoutMs: 5000 } }, review: { mode: 'off' } })
  const rt = createFakeSchedulerRuntime()
  tower.schedulerRuntime = rt
  await tower.plan({ missions: [{ title: 'Legacy reviewed plan', scope: ['src/a.js'], tasks: ['a'] }] })
  let state = await tower.load()
  // Downgrade to a pre-#445 legacy state with a valid passed marker and no evidence ledger.
  delete state.plan.evidenceLog
  delete state.plan.evidenceSeq
  state.plan.review = { revision: 1, status: 'passed', round: 1, startedAt: 9500, decidedAt: 9501, digest: state.plan.digest, reviewId: 'pr-1', passedBy: 'reviewer' }
  state.revision += 1
  state.updatedAt = Date.now()
  await tower.writeState(state)
  state = await tower.load()
  assert.equal(Object.hasOwn(state.plan, 'evidenceLog'), false)
  assert.equal(planReviewGate(state, tower.config).ok, true)
  assert.equal(planReviewProjection(state, tower.config).status, 'passed')
  // Existing plan auto-review admission still launches the worker.
  const tick = await tickScheduler(tower, { now: 16_000 })
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'])
  state = await tower.load()
  const row = workerRow(state, 'M1')
  await tower.recordTestRun({
    missionId: 'M1',
    source: { by: row.name, role: 'worker', agentId: row.agentId },
    receipt: { ok: true, status: 'passed', name: 'tests', kind: 'tests', tests: [{ name: 'a.test.mjs', status: 'passed' }], count: 1 },
  })
  state = await tower.load()
  assert.equal(state.plan.evidenceLog.some((entry) => entry.kind === 'evidence-run'), true)
  assert.equal(state.plan.evidenceLog.some((entry) => entry.kind === 'plan-review'), false)
  assert.equal(planReviewProjection(state, tower.config).status, 'passed')
  assert.equal(planReviewProjection(state, tower.config).stale, false)
  assert.equal(planReviewGate(state, tower.config).ok, true)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

// F364-5: a plan node that has no durable scheduler worker attempt (completed
// by a manually spawned worker or already completed in a pre-#445 legacy plan)
// must keep the legacy/unbound review path. The scheduler-spawned reviewer
// must not be minted as a subject-bound attempt frozen with "unknown" subject,
// which would permanently fail closed on verdict/evidence submission.
async function runUnboundReviewerScenario({ legacyPlan = false } = {}) {
  const { tower, rt, vcs } = await scaffold({ scheduler: { autoMerge: true }, spawn: { maxLiveWorkers: 4 } })
  const merges = attachFakeMerge(rt, tower)
  // Merge admission is checked at the evidence/scheduler seam here; the
  // existing suites cover task/scope gate requirements.
  tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  await ensureFakeBranch(vcs, 'M1')
  await tower.plan({ missions: [{ title: legacyPlan ? 'Legacy completed node' : 'Manual completed node', scope: ['src/a.js'], tasks: ['a'], context: 'completed without any scheduler worker attempt' }] })
  const now = legacyPlan ? 18_000 : 17_000
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    const mission = draft.missions.find((entry) => entry.id === 'M1')
    mission.status = 'completed'
    mission.worktree = { path: `${PLAN_WORKTREES}/M1`, branch: 'tower/M1-fake', baseCommit: 'a'.repeat(40) }
    mission.baseCommit = 'a'.repeat(40)
    mission.updatedAt = now
    if (legacyPlan) {
      delete draft.plan.attemptLog
      delete draft.plan.attemptSeq
      delete draft.plan.evidenceLog
      delete draft.plan.evidenceSeq
    }
    draft.revision += 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
  })
  let state = await tower.load()
  assert.equal(state.plan.attemptLog?.length ?? 0, 0, 'the completed node has no durable scheduler worker attempt')
  assert.equal(state.missions[0].status, 'completed')
  // Scheduler admits and claims the review. With no worker attempt to examine,
  // the launch stays legacy/unbound: no reviewer attempt / digest / counter is
  // minted and the existing action id remains the only idempotency token.
  let tick = await tickScheduler(tower, { now: now + 100 })
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'], JSON.stringify({ blocked: state.scheduler.blocked, pending: state.scheduler.pending }))
  state = await tower.load()
  assert.equal(state.plan.attemptLog?.length ?? 0, 0, 'no subject-less reviewer attempt is minted without a durable worker attempt')
  assert.equal(state.plan.attemptSeq ?? 0, 0, 'no attempt id or counter is consumed by the legacy reviewer launch')
  if (legacyPlan) {
    assert.equal(Object.hasOwn(state.plan, 'attemptLog'), false, 'the pre-#445 plan is not migrated by a legacy reviewer launch')
    assert.equal(Object.hasOwn(state.plan, 'evidenceLog'), false, 'the pre-#445 plan gets no fabricated evidence ledger')
  }
  const spawnedReviewer = rt.spawned.find((entry) => entry.role === 'reviewer')
  assert.ok(spawnedReviewer, 'the scheduler still launches the reviewer through its runtime seam')
  assert.equal(Object.hasOwn(spawnedReviewer, 'attemptId'), false, 'the legacy launch carries no fabricated plan attempt id')
  assert.equal(typeof spawnedReviewer.actionId, 'string')
  // Give the fake reviewer a usable recorded commit (no real checkout in the
  // scripted VCS), mirroring the existing bound reviewer tests.
  const reviewTip = await tower.branchTip(state.missions[0])
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    const row = draft.roster.find((entry) => entry.missionId === 'M1' && entry.role === 'reviewer')
    assert.ok(row, 'reviewer roster row exists')
    row.reviewCommit = reviewTip
    delete row.reviewCheckout
    draft.revision += 1
    draft.updatedAt = Date.now()
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
  })
  state = await tower.load()
  const reviewerRow = state.roster.find((entry) => entry.missionId === 'M1' && entry.role === 'reviewer')
  assert.ok(reviewerRow, 'reviewer roster row carries the recorded review commit')
  // The reviewer records examination evidence and submits a clean verdict;
  // both succeed on the legacy path without inheriting or fabricating bindings.
  const run = await tower.recordTestRun({
    missionId: 'M1',
    source: { by: reviewerRow.name, role: 'reviewer', agentId: reviewerRow.agentId },
    receipt: { ok: true, status: 'passed', name: 'reviewer checks', kind: 'checks', commit: reviewerRow.reviewCommit, tests: [{ name: 'manual-completed.test.mjs', status: 'passed' }], count: 1 },
  })
  assert.equal(run.id, 'run-1')
  assert.equal(run.attemptId, undefined, 'legacy unbound evidence does not fabricate a worker attempt binding')
  state = await tower.load()
  assert.equal(state.missions[0].testRuns.length, 1, 'the reviewer evidence receipt is recorded')
  assert.equal((state.plan.evidenceLog ?? []).some((entry) => entry.kind === 'evidence-run'), false)
  const review = await reviewerReview(tower, 'M1', reviewerRow)
  assert.equal(review.review.status, 'clean')
  state = await tower.load()
  assert.equal(state.reviews.length, 1)
  assert.equal(state.reviews[0].status, 'clean')
  assert.equal(state.reviews[0].attemptId, undefined, 'legacy review row stays unbound')
  assert.equal(state.reviews[0].reviewerAttemptId, undefined)
  assert.equal((state.plan.evidenceLog ?? []).some((entry) => entry.kind === 'review-verdict'), false)
  // The legacy clean verdict still authorizes the existing auto-merge path.
  await settleFakeWorker(tower, reviewerRow.name, { cause: 'report', state: 'inactive' })
  tick = await tickScheduler(tower, { now: now + 300 })
  state = await tower.load()
  assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:merge'], JSON.stringify({ blocked: state.scheduler.blocked, pending: state.scheduler.pending, review: state.reviews[0] }))
  state = await tower.load()
  assert.equal(state.missions[0].status, 'merged')
  assert.equal(merges.length, 1)
  assert.doesNotThrow(() => validateState(structuredClone(state)))
}

test('F364-5 regression: scheduler reviewer on a manually completed plan node (no worker attempt) records evidence and a clean verdict, then merges', async () => {
  await runUnboundReviewerScenario({ legacyPlan: false })
})

test('F364-5 regression: scheduler reviewer on a pre-#445 legacy completed plan node (no worker attempt, no ledgers) records evidence and a clean verdict, then merges', async () => {
  await runUnboundReviewerScenario({ legacyPlan: true })
})

// --- real temporary Git repo + tower_script facade ---------------------------
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-plan-attempts-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init', '-b', 'main'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.mkdirSync(path.join(repo, 'src'))
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed sources'])
  return { root, repo }
}

function makeFacadeCtx() {
  const tools = new Map()
  const disposers = []
  const services = {}
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} }
      return services[name]
    },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    logger: { warn() {} },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() { return () => {} },
    },
    systemPrompt: { section() {} },
  }
  return { ctx, tools, disposers, services }
}

async function script(tools, code, exec) {
  return tools.get('tower_script').execute({ code }, exec)
}

async function callJson(tools, expression, exec) {
  const result = await script(tools, `const result = await ${expression}; inspect(JSON.stringify(result)); return result`, exec)
  assert.equal(result.ok, true, `script failed: ${result.output}`)
  return JSON.parse(result.output.trim().split('\n')[0])
}

test('real temp Git repo + tower_script: scheduler attempt ledger persists, facade reads frozen attempt/replay and redacts a worker to its own attempt', { timeout: 30000 }, async () => {
  const { root, repo } = seedRepo()
  const { ctx, tools, disposers } = makeFacadeCtx()
  configureRuntime({
    scheduler: { enabled: true, autoMerge: false, fallbackIntervalMs: 300000 },
    review: { mode: 'off' },
    plan: { autoReview: { enabled: false } },
    worktrees: { root: path.join(root, 'worktrees') },
  })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const owner = { id: 'agent-owner', session: { header: { cwd: repo } } }
    const exec = { agent: owner, signal: new AbortController().signal }
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true, init.output)
    const planned = await callJson(tools, `tower.mission.plan({ missions: [{ title: 'Facade attempt', scope: ['src/a.js'], tasks: ['t1'], context: 'facade ctx', references: ['README.md'] }] })`, exec)
    assert.equal(planned.ok, true, planned.output ?? JSON.stringify(planned))
    const tower = await openTower(repo)
    tower.schedulerRuntime = createFakeSchedulerRuntime()
    const tick = await tickScheduler(tower, { now: 12_000 })
    assert.deepEqual(tick.actions.map((entry) => entry.kind), ['spawn-worker'])
    const diskState = validateState(JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')))
    assert.equal(diskState.plan.attemptLog.length, 1)
    const attempt = diskState.plan.attemptLog[0]
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.planRevision, 1)
    assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
    assert.equal(attempt.inputSnapshot.title, 'Facade attempt')
    const read = await callJson(tools, `tower.mission.planDag({ limit: 5, attemptLimit: 10, evidenceLimit: 10 })`, exec)
    assert.equal(read.planAttempts.total, 1)
    assert.equal(read.planAttempts.entries[0].attemptId, attempt.attemptId)
    assert.equal(read.planAttempts.entries[0].planRevision, 1)
    assert.equal(read.planAttempts.entries[0].inputDigest, attempt.inputDigest)
    assert.equal(read.planAttempts.entries[0].inputSnapshot, undefined)
    assert.equal(read.gateBindings.M1.mode, 'bound')
    assert.equal(read.gateBindings.M1.attemptId, attempt.attemptId)
    assert.equal(read.gateBindings.M1.attemptCurrent, true)
    assert.equal(read.planEvidence.omitted, false)
    const replay = await callJson(tools, `tower.mission.planDag({ limit: 5, attemptId: ${JSON.stringify(attempt.attemptId)} })`, exec)
    assert.equal(replay.planAttempt.available, true)
    assert.deepEqual(replay.planAttempt.inputSnapshot, attempt.inputSnapshot)
    assert.equal(replay.planAttempt.runtimeRefs.rosterName, attempt.runtimeRefs.rosterName)
    // Reopen the repository from disk: exact ledger survives process restart.
    const reopened = await openTower(repo)
    const reopenedState = await reopened.load({ persist: false })
    assert.deepEqual(reopenedState.plan.attemptLog, diskState.plan.attemptLog)
    assert.equal(reopenedState.plan.attemptSeq, 1)
    // A worker caller reads via tower_script with its own Host agent id: only
    // its own attempt is visible; another attempt id is refused.
    const workerId = attempt.runtimeRefs.agentId
    const workerExec = { agent: { id: workerId, session: { header: { cwd: repo } } }, signal: new AbortController().signal }
    const own = await callJson(tools, `tower.mission.planDag({ limit: 5, attemptLimit: 10 })`, workerExec)
    assert.equal(own.planAttempts.total, 1)
    assert.equal(own.planAttempts.scope, 'own-attempts')
    assert.equal(own.planAttempts.entries[0].attemptId, attempt.attemptId)
    const denied = await callJson(tools, `tower.mission.planDag({ limit: 5, attemptId: "plan-attempt-999-M2-worker" })`, workerExec)
    assert.equal(denied.planAttempt.available, false)
  } finally {
    configureRuntime({})
    for (const dispose of disposers) {
      try { dispose() } catch { /* cleanup */ }
    }
    removeTemp(root)
  }
})
