// M364 / #445 property tests: frozen attempt input canonicalization/digest
// determinism and non-reused monotonic attempt identities. Public facade tests
// cover scheduler integration and evidence gates; these exhaustive pure
// invariants are cheap only at the canonical/ledger seam.
import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { applyHotEdit } from '../../domain/plan/edit.js'
import { validateState } from '../../domain/state.js'
import {
  canonicalPlanAttemptSnapshot,
  planAttemptSnapshotDigest,
  settlePlanAttemptInState,
} from '../../domain/plan/attempts.js'
import { appendScheduledPlanAttempt, transferLivePlanAttemptInState } from '../../domain/plan/ownership.js'
import { canonicalPlanDigest } from '../../domain/plan/revisions.js'

function baseState() {
  return { schemaVersion: 5, revision: 1, base: 'main', towerAgentId: 'agent-tower', missions: [], roster: [], reviews: [] }
}

function plannedState(input = {}) {
  const result = applyHotEdit(baseState(), {
    expectedRevision: 0,
    operations: [
      { op: 'add', mission: { title: input.title ?? 'Attempt one', kind: input.kind === 'survey' ? 'survey' : 'build', scope: ['src/a.js'], tasks: [input.task ?? 'do it'], context: input.context ?? 'ctx', references: ['docs/a.md'], priority: input.priority ?? 0 } },
    ],
  }, { now: 1000, read: { commit: 'a'.repeat(40), dirty: [] } })
  return result.state
}

test('property: canonical attempt snapshots are deterministic for equivalent input and sensitive to role, revision, priority and node content', () => {
  const textArb = fc.string({ minLength: 1, maxLength: 24 }).filter((text) => text.trim().length > 0 && /^[a-zA-Z0-9 _-]+$/.test(text))
  fc.assert(fc.property(textArb, textArb, textArb, fc.integer({ min: 1, max: 50 }), fc.integer({ min: 0, max: 9 }), (title, task, context, revision, priority) => {
    const stateA = plannedState({ title: title.trim(), task: task.trim(), context, priority })
    const mission = stateA.missions[0]
    stateA.plan.revision = revision
    // Equivalent content through different key insertion order, CRLF/NFD text
    // and runtime-only fields that never belong in frozen plan input.
    const reordered = {
      ...baseState(),
      missions: [{
        priority: undefined, notes: ['runtime note'], owner: 'runtime-worker', status: 'active', reviewExemptionReason: '', reviewPolicy: 'required-clean',
        references: ['docs/a.md'], deps: [], context: context.replace(/\n/g, '\r\n').normalize('NFD'),
        tasks: [{ status: 'open', text: task.trim() }], scope: ['src/a.js'], kind: 'build', title: title.trim(), id: mission.id,
      }],
      plan: { revision, graph: { nodes: [{ id: mission.id, priority }], edges: [] } },
    }
    const workerA = canonicalPlanAttemptSnapshot(stateA, mission.id, { role: 'worker' })
    const workerB = canonicalPlanAttemptSnapshot(reordered, mission.id, { role: 'worker' })
    assert.equal(JSON.stringify(workerB), JSON.stringify(workerA))
    assert.equal(planAttemptSnapshotDigest(workerA), canonicalPlanDigest(workerA))
    assert.equal(planAttemptSnapshotDigest(workerB), planAttemptSnapshotDigest(workerA))
    assert.deepEqual(Object.keys(workerA), [...Object.keys(workerA)].sort(), 'canonical snapshot keys are sorted')
    assert.equal(workerA.planRevision, revision)
    assert.equal(workerA.role, 'worker')
    assert.equal(workerA.review.policy, 'required-clean')
    assert.equal(Object.hasOwn(workerA, 'owner'), false)
    assert.equal(Object.hasOwn(workerA, 'notes'), false)
    // Role is part of the frozen input identity. Reviewer attempts freeze the
    // concrete subject worker-attempt tuple they examine and are never minted
    // with an unknown subject; a node with no durable worker attempt stays on
    // the legacy/unbound review path and produces no reviewer attempt.
    assert.throws(
      () => canonicalPlanAttemptSnapshot(stateA, mission.id, { role: 'reviewer' }),
      (error) => error instanceof TypeError && /requires a durable scheduler worker attempt/.test(error.message),
    )
    const withWorker = structuredClone(stateA)
    const launched = appendScheduledPlanAttempt(withWorker, { actionId: 'act-prop-worker', missionId: mission.id, role: 'worker', requestedAt: 1000 }, 1000)
    assert.equal(launched.created, true)
    const reviewer = canonicalPlanAttemptSnapshot(withWorker, mission.id, { role: 'reviewer' })
    assert.equal(reviewer.role, 'reviewer')
    assert.deepEqual(reviewer.review.subject, {
      attemptId: launched.attempt.attemptId,
      planRevision: launched.attempt.planRevision,
      inputDigest: launched.attempt.inputDigest,
    })
    assert.notEqual(planAttemptSnapshotDigest(reviewer), planAttemptSnapshotDigest(workerA))
    // A changed revision is a new input identity even when node content is same.
    const nextRevision = structuredClone({ ...stateA, plan: { ...stateA.plan, revision: revision + 1 } })
    assert.notEqual(planAttemptSnapshotDigest(canonicalPlanAttemptSnapshot(nextRevision, mission.id, { role: 'worker' })), planAttemptSnapshotDigest(workerA))
    // Changed node content changes the digest.
    const changed = structuredClone(stateA)
    changed.missions[0].title = `${title.trim()} changed`
    assert.notEqual(planAttemptSnapshotDigest(canonicalPlanAttemptSnapshot(changed, mission.id, { role: 'worker' })), planAttemptSnapshotDigest(workerA))
  }), { numRuns: 80 })
})

test('property: live transfer keeps attempt identity/frozen input and the owner chain is validated append-only', () => {
  const state = plannedState({ title: 'Transfer identity' })
  const launched = appendScheduledPlanAttempt(state, { actionId: 'act-prop-transfer', missionId: 'M1', role: 'worker', requestedAt: 1000 }, 2000)
  const beforeSnapshot = JSON.stringify(launched.attempt.inputSnapshot)
  const beforeDigest = launched.attempt.inputDigest
  const beforeRevision = launched.attempt.planRevision
  const transferred = transferLivePlanAttemptInState(state, {
    missionId: 'M1',
    role: 'worker',
    actor: { name: 'tower', role: 'tower', agentId: 'agent-tower' },
    ref: 'call-prop-transfer',
    reason: 'operator takes the live attempt',
    at: 2500,
    config: { plan: { autoReview: { enabled: false } } },
  })
  assert.equal(transferred.attempt.attemptId, launched.attempt.attemptId)
  assert.equal(transferred.attempt.seq, launched.attempt.seq)
  assert.equal(transferred.attempt.owner, 'manual')
  assert.equal(transferred.attempt.source, 'scheduler')
  assert.equal(transferred.attempt.state, 'active')
  assert.equal(transferred.attempt.planRevision, beforeRevision)
  assert.equal(transferred.attempt.inputDigest, beforeDigest)
  assert.equal(JSON.stringify(transferred.attempt.inputSnapshot), beforeSnapshot)
  assert.equal(transferred.attempt.ownershipHistory.length, 2)
  assert.equal(transferred.action.action, 'transfer')
  assert.equal(transferred.action.previousOwner, 'scheduler')
  assert.equal(transferred.action.owner, 'manual')
  assert.deepEqual(transferred.action, {
    action: 'transfer',
    owner: 'manual',
    previousOwner: 'scheduler',
    actor: 'tower',
    role: 'tower',
    at: 2500,
    ref: 'call-prop-transfer',
    reason: 'operator takes the live attempt',
  })
  assert.doesNotThrow(() => validateState(structuredClone(state)))
  // The authority refuses another transfer of the same already-manual live attempt.
  const before = JSON.stringify(state.plan.attemptLog)
  assert.throws(
    () => transferLivePlanAttemptInState(state, { missionId: 'M1', role: 'worker', actor: { name: 'tower', role: 'tower' }, ref: 'second', at: 2600, config: {} }),
    (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-already-manual',
  )
  assert.equal(JSON.stringify(state.plan.attemptLog), before)
  // Owner/history mismatches fail closed as state-corrupt on load/write.
  const missingTransfer = structuredClone(state)
  missingTransfer.plan.attemptLog[0].owner = 'manual'
  missingTransfer.plan.attemptLog[0].ownershipHistory.pop()
  assert.throws(() => validateState(missingTransfer), (error) => error.code === 'state-corrupt')
  const wrongPrevious = structuredClone(state)
  wrongPrevious.plan.attemptLog[0].ownershipHistory[1].previousOwner = 'manual'
  assert.throws(() => validateState(wrongPrevious), (error) => error.code === 'state-corrupt')
  const sameOwner = structuredClone(state)
  sameOwner.plan.attemptLog[0].ownershipHistory[1].owner = 'scheduler'
  assert.throws(() => validateState(sameOwner), (error) => error.code === 'state-corrupt')
  const missingRef = structuredClone(state)
  delete missingRef.plan.attemptLog[0].ownershipHistory[1].ref
  assert.throws(() => validateState(missingRef), (error) => error.code === 'state-corrupt')
  const unknownOwner = structuredClone(state)
  unknownOwner.plan.attemptLog[0].owner = 'other'
  assert.throws(() => validateState(unknownOwner), (error) => error.code === 'state-corrupt')
})

test('property: reviewer launches without a durable worker attempt are never minted, never mutate plan state and never consume ids', () => {
  const state = plannedState({ title: 'Reviewer without worker' })
  const before = structuredClone(state)
  const unbound = appendScheduledPlanAttempt(state, { actionId: 'act-prop-review-unbound', missionId: 'M1', role: 'reviewer', requestedAt: 1000 }, 2000)
  assert.equal(unbound.created, false)
  assert.equal(unbound.attempt, null)
  assert.deepEqual(state, before, 'an unbound legacy reviewer launch mints no attempt and does not initialize attempt ledgers/counters')
  // Once a durable worker attempt exists, the reviewer attempt freezes that
  // concrete subject and receives the next monotonic id.
  const worker = appendScheduledPlanAttempt(state, { actionId: 'act-prop-worker', missionId: 'M1', role: 'worker', requestedAt: 1000 }, 2000)
  assert.equal(worker.created, true)
  // #446: a reviewer attempt starts only after the worker attempt settles;
  // at most one active owner may exist on a node.
  settlePlanAttemptInState(state, { attemptId: worker.attempt.attemptId, outcome: 'completed', at: 2500 })
  const reviewer = appendScheduledPlanAttempt(state, { actionId: 'act-prop-review', missionId: 'M1', role: 'reviewer', requestedAt: 1001 }, 3000)
  assert.equal(reviewer.created, true)
  assert.equal(reviewer.attempt.seq, worker.attempt.seq + 1)
  assert.deepEqual(reviewer.attempt.inputSnapshot.review.subject, {
    attemptId: worker.attempt.attemptId,
    planRevision: worker.attempt.planRevision,
    inputDigest: worker.attempt.inputDigest,
  })
  assert.doesNotThrow(() => validateState(structuredClone(state)))
})

test('property: survey attempts freeze survey plan-bearing inputs with worker role and survey missionKind', () => {
  const textArb = fc.string({ minLength: 1, maxLength: 20 }).filter((text) => text.trim().length > 0 && /^[a-zA-Z0-9 _-]+$/.test(text))
  fc.assert(fc.property(textArb, (task) => {
    const state = {
      ...baseState(),
      missions: [{ id: 'M1', title: 'Survey read', kind: 'survey', status: 'planned', scope: [], tasks: [{ text: task.trim(), status: 'open' }], deps: [], context: 'ctx', references: ['docs/a.md'], reviewPolicy: 'required-clean', reviewExemptionReason: '', readCommit: 'a'.repeat(40), readDirty: [], notes: [], owner: 'runtime-only' }],
      plan: { revision: 3, graph: { nodes: [{ id: 'M1', priority: 0 }], edges: [] }, reviews: [], review: null },
    }
    const snapshot = canonicalPlanAttemptSnapshot(state, 'M1', { role: 'worker' })
    assert.equal(snapshot.role, 'worker')
    assert.equal(snapshot.kind, 'survey')
    assert.equal(snapshot.reviewPolicy, 'required-clean')
    assert.equal(snapshot.tasks[0].text, task.trim())
    assert.equal(Object.hasOwn(snapshot.tasks[0], 'status'), false, 'task progress status is never part of frozen plan-bearing input')
    assert.equal(planAttemptSnapshotDigest(snapshot), canonicalPlanDigest(snapshot))
    const progressed = structuredClone(state)
    progressed.missions[0].tasks[0].status = 'done'
    progressed.missions[0].status = 'completed'
    progressed.missions[0].owner = 'worker-1'
    assert.equal(
      planAttemptSnapshotDigest(canonicalPlanAttemptSnapshot(progressed, 'M1', { role: 'worker' })),
      planAttemptSnapshotDigest(snapshot),
      'task/mission progress never changes plan-input identity',
    )
  }), { numRuns: 50 })
})

test('property: scheduler attempts get unique monotonic ids/sequence and counters never decrement or get reused', () => {
  const countArb = fc.integer({ min: 1, max: 12 })
  fc.assert(fc.property(countArb, (count) => {
    const state = plannedState({ title: 'Monotonic' })
    const seenIds = new Set()
    for (let index = 1; index <= count; index += 1) {
      const actionId = `act-p1-t${index}-M1-w`
      const result = appendScheduledPlanAttempt(state, { actionId, missionId: 'M1', role: 'worker', requestedAt: 1000 + index }, 2000 + index)
      assert.equal(result.created, true)
      assert.equal(result.attempt.seq, index)
      assert.equal(result.attempt.attemptId, `plan-attempt-${index}-M1-worker`)
      assert.equal(seenIds.has(result.attempt.attemptId), false)
      seenIds.add(result.attempt.attemptId)
      assert.equal(state.plan.attemptSeq, index)
      // Re-claiming/replaying the same launch never mints a second id or advances the counter.
      const before = JSON.stringify(state.plan.attemptLog)
      const replay = appendScheduledPlanAttempt(state, { actionId, missionId: 'M1', role: 'worker', requestedAt: 1000 + index }, 9999)
      assert.equal(replay.created, false)
      assert.equal(replay.attempt.attemptId, result.attempt.attemptId)
      assert.equal(state.plan.attemptSeq, index)
      assert.equal(JSON.stringify(state.plan.attemptLog), before)
      // #446: at most one active owner per node; settle before the next launch.
      const settled = settlePlanAttemptInState(state, { attemptId: result.attempt.attemptId, outcome: 'failed', at: 3000 + index })
      assert.equal(settled.changed, true)
      assert.equal(state.plan.attemptLog[index - 1].state, 'terminal')
      assert.doesNotThrow(() => validateState(structuredClone(state)))
    }
    const intact = structuredClone(state)
    const decremented = structuredClone(state)
    decremented.plan.attemptSeq = state.plan.attemptSeq - 1
    assert.throws(() => validateState(decremented), (error) => error.code === 'state-corrupt' && /attemptSeq|decrement|reused/.test(error.message))
    const removed = structuredClone(state)
    removed.plan.attemptLog.splice(0, 1)
    assert.throws(() => validateState(removed), (error) => error.code === 'state-corrupt')
    assert.equal(JSON.stringify(state), JSON.stringify(intact), 'validation attempts never mutate durable state')
  }), { numRuns: 30 })
})
