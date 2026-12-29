// M366 / #447: live ownership transfer and explicit takeover through the
// public tower_script facade, with a real temporary Git repository, real
// internal tower_spawn dispatch and controllable fake Host/catalog services.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-transfer-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const {
  callFacade,
  facadeRejects,
  waitForWorkerSettled,
  workerRow,
  git,
} = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { canonicalPlanDigest } = await import('../domain/plan/revisions.js')
const { liveWorkerCapacityUsage, transferLivePlanAttemptInState } = await import('../domain/plan/ownership.js')
const { claimScheduledAction, executeScheduledActions } = await import('../app/scheduler.js')

after(() => removeTemp(home))

async function editState(tower, fn) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now()
    fn(state, now)
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

async function withHarness(config, fn) {
  const harness = await makeTransferHarness(config)
  try {
    return await fn(harness)
  } finally {
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

const DEFAULT_CONFIG = {
  scheduler: { enabled: true, autoMerge: false },
  review: { mode: 'off' },
  spawn: { maxLiveWorkers: 2 },
}

async function takeover(harness, args, exec = harness.exec) {
  return callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify(args)})`, exec)
}

test('authorized agent.takeover transfers a live scheduler-owned plan attempt in place with full audit and no new id, worker, stop, reservation or freed slot', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Live scheduled build', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: 1000 })
    assert.deepEqual(tick.executed.map((entry) => entry.ok), [true], JSON.stringify(tick.executed))
    const before = await harness.tower.load({ persist: true })
    assert.equal(before.plan.attemptLog.length, 1)
    const original = before.plan.attemptLog[0]
    assert.equal(original.owner, 'scheduler')
    assert.equal(original.source, 'scheduler')
    assert.equal(original.state, 'active')
    assert.equal(original.ownershipHistory.length, 1)
    const rowBefore = workerRow(before, 'M1')
    assert.equal(rowBefore.state, 'active')
    assert.equal(rowBefore.planAttemptId, original.attemptId)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(liveWorkerCapacityUsage(before), 1)

    const result = await takeover(harness, {
      missionId: 'M1',
      reason: 'operator takes the running build',
      callRef: 'call-447-live',
    })
    assert.equal(result.ok, true, result.output)
    assert.equal(result.fields.transferred, true)
    assert.equal(result.fields.planOwnershipAction, 'transfer')
    assert.equal(result.fields.planAttemptId, original.attemptId)
    assert.equal(result.fields.planOwner, 'manual')
    assert.equal(result.fields.previousOwner, 'scheduler')
    assert.equal(result.fields.planRevision, original.planRevision)
    assert.equal(result.fields.inputDigest, original.inputDigest)
    assert.equal(result.fields.ownershipAction.action, 'transfer')
    assert.equal(result.fields.ownershipAction.ref, 'call-447-live')
    assert.equal(result.fields.ownershipAction.reason, 'operator takes the running build')

    const after = await harness.tower.load({ persist: true })
    assert.equal(after.plan.attemptLog.length, 1, 'no new attempt was minted')
    assert.equal(after.plan.attemptSeq, before.plan.attemptSeq)
    const attempt = after.plan.attemptLog[0]
    assert.equal(attempt.attemptId, original.attemptId)
    assert.equal(attempt.seq, original.seq)
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.source, 'scheduler')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.planRevision, original.planRevision)
    assert.equal(attempt.inputDigest, original.inputDigest)
    assert.deepEqual(attempt.inputSnapshot, original.inputSnapshot, 'the frozen snapshot is unchanged by transfer')
    assert.deepEqual(attempt.runtimeRefs, original.runtimeRefs, 'the running worker references are unchanged')
    assert.equal(attempt.terminalOutcome, 'unknown')
    assert.equal(attempt.ownershipHistory.length, 2, 'history is append-only: acquire then transfer')
    assert.deepEqual(attempt.ownershipHistory[0], original.ownershipHistory[0], 'the original acquire action is immutable')
    const transfer = attempt.ownershipHistory[1]
    assert.equal(transfer.action, 'transfer')
    assert.equal(transfer.previousOwner, 'scheduler')
    assert.equal(transfer.owner, 'manual')
    assert.equal(transfer.actor, 'tower')
    assert.equal(transfer.role, 'tower')
    assert.equal(transfer.ref, 'call-447-live')
    assert.equal(transfer.reason, 'operator takes the running build')
    assert.equal(typeof transfer.at, 'number')
    assert.ok(transfer.at >= original.ownershipHistory[0].at)

    // The worker keeps running: same live roster row, no interruption, no new
    // reservation or Host activation, no send/steer, no slot release.
    assert.equal(after.roster.length, before.roster.length)
    const rowAfter = workerRow(after, 'M1')
    assert.deepEqual(rowAfter, rowBefore)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)
    assert.equal(harness.subagents.sendCalls.length, 0)
    assert.equal(harness.liveAgents.has(rowBefore.agentId), true)
    assert.equal(after.attempts.length, before.attempts.length)
    assert.equal(after.attempts.filter((entry) => entry.missionId === 'M1' && (entry.endedAt === undefined || entry.endedAt === null)).length, 1)
    assert.equal(after.missions[0].status, 'active')
    assert.equal(after.missions[0].owner, before.missions[0].owner)
    assert.equal(liveWorkerCapacityUsage(after), 1, 'the transferred live attempt still consumes the shared slot')
    assert.equal(after.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(after.scheduler.running.some((run) => run.missionId === 'M1'), false)
    assert.equal(after.scheduler.attempts.some((row) => row.missionId === 'M1' && (row.state === 'pending' || row.state === 'started')), false)
    assert.doesNotThrow(() => validateState(structuredClone(after)))

    // Operator replay read exposes the same durable owner and audit chain.
    const dag = await callFacade(harness.tools, `tower.mission.planDag({ attemptId: ${JSON.stringify(original.attemptId)} })`, harness.exec)
    assert.equal(dag.planAttempt.available, true)
    assert.equal(dag.planAttempt.attemptId, original.attemptId)
    assert.equal(dag.planAttempt.owner, 'manual')
    assert.equal(dag.planAttempt.source, 'scheduler')
    assert.deepEqual(dag.planAttempt.ownershipHistory, attempt.ownershipHistory)
    assert.equal(dag.planAttempts.entries[0].owner, 'manual')
    assert.equal(dag.planAttempts.entries[0].attemptId, original.attemptId)
  })
})

test('unauthorized callers and worker/reviewer self-transfer are refused without any state, ownership or Host change', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Owned build', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    await harness.tick({ now: 1500 })
    await editState(harness.tower, (state, now) => {
      state.roster.push({
        name: 'reviewer-m1',
        role: 'reviewer',
        agentId: 'reviewer-agent-1',
        missionId: 'M1',
        state: 'active',
        spawnedAt: now,
        revision: state.revision,
      })
    })
    const before = await harness.tower.load({ persist: true })
    const snapshot = JSON.stringify({
      plan: before.plan,
      roster: before.roster,
      missions: before.missions,
      scheduler: { pending: before.scheduler.pending, running: before.scheduler.running, attempts: before.scheduler.attempts },
    })
    const scheduledRow = workerRow(before, 'M1')
    for (const [label, exec] of [
      ['worker', execForAgent(harness, scheduledRow.agentId)],
      ['reviewer', execForAgent(harness, 'reviewer-agent-1')],
      ['anonymous stranger', execForAgent(harness, 'stranger-agent-9')],
    ]) {
      const refused = await facadeRejects(
        harness.tools,
        `tower.agent.takeover({ missionId: "M1", reason: "${label} self-transfer", callRef: "call-${label}" })`,
        exec,
      )
      assert.match(String(refused.output), /not-authorized|only the tower|authorised Tower|ownership/i, label)
    }
    const after = await harness.tower.load({ persist: false })
    assert.equal(after.revision, before.revision, 'refused callers wrote nothing')
    assert.equal(
      JSON.stringify({
        plan: after.plan,
        roster: after.roster,
        missions: after.missions,
        scheduler: { pending: after.scheduler.pending, running: after.scheduler.running, attempts: after.scheduler.attempts },
      }),
      snapshot,
      'ownership, attempt history, roster and scheduler state are untouched',
    )
    assert.equal(after.plan.attemptLog[0].owner, 'scheduler')
    assert.equal(after.plan.attemptLog[0].ownershipHistory.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)

    // Defense in depth at the durable authority itself: even if a non-operator
    // actor reaches the pure transfer transaction, it refuses without mutation.
    for (const actor of [{ name: 'worker-m1', role: 'worker' }, { name: 'reviewer-m1', role: 'reviewer' }, { name: 'unknown', role: 'unknown' }]) {
      const draft = structuredClone(after)
      assert.throws(
        () => transferLivePlanAttemptInState(draft, {
          missionId: 'M1',
          role: 'worker',
          actor,
          ref: 'self-transfer',
          at: Date.now(),
          config: harness.tower.config,
        }),
        (error) => error.code === 'not-authorized',
        `domain authority refuses ${actor.role}`,
      )
      assert.deepEqual(draft.plan.attemptLog, after.plan.attemptLog)
      assert.equal(draft.missions[0].status, after.missions[0].status)
    }
  })
})

test('a live attempt transferred during scheduler write-ahead is isolated, holds capacity and never gets a replacement from stale or fresh scheduling', async () => {
  await withHarness({ ...DEFAULT_CONFIG, spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    await planMissions(harness, [
      { title: 'Write-ahead node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Independent queued node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    harness.subagents.setHold(true)
    const firstTick = await harness.tick({ now: 3000, executeActions: false })
    assert.deepEqual(firstTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'], 'one slot admits M1; M2 stays queued')
    const actionM1 = firstTick.actions[0]
    // The scheduler claim commits the durable active attempt before Host dispatch.
    const claim = await claimScheduledAction(harness.tower, actionM1, { now: 3100 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    const before = await harness.tower.load({ persist: true })
    assert.equal(before.plan.attemptLog.length, 1)
    const original = before.plan.attemptLog[0]
    assert.equal(original.owner, 'scheduler')
    assert.equal(original.actionId, actionM1.actionId)
    assert.equal(original.state, 'active')
    assert.equal(original.runtimeRefs.agentId, 'unknown')
    assert.equal(before.missions.find((mission) => mission.id === 'M1').status, 'planned')
    assert.equal(before.roster?.length ?? 0, 0)

    // Takeover while the claimed attempt has no roster row or Host worker yet.
    const transferred = await takeover(harness, {
      missionId: 'M1',
      reason: 'take the claimed attempt before Host dispatch',
      callRef: 'call-447-prehost',
    })
    assert.equal(transferred.ok, true, transferred.output)
    assert.equal(transferred.fields.transferred, true)
    assert.equal(transferred.fields.planAttemptId, original.attemptId)
    assert.equal(transferred.fields.planOwner, 'manual')
    const afterTransfer = await harness.tower.load({ persist: true })
    assert.equal(afterTransfer.plan.attemptLog.length, 1)
    const attempt = afterTransfer.plan.attemptLog[0]
    assert.equal(attempt.attemptId, original.attemptId)
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.state, 'active')
    assert.deepEqual(attempt.inputSnapshot, original.inputSnapshot)
    assert.equal(attempt.ownershipHistory.length, 2)
    assert.equal(attempt.ownershipHistory[1].action, 'transfer')
    assert.equal(afterTransfer.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(afterTransfer.scheduler.running.some((run) => run.missionId === 'M1'), false)
    assert.equal(afterTransfer.missions.find((mission) => mission.id === 'M1').status, 'planned', 'transfer itself never fabricates a started worker')
    assert.equal(harness.subagents.activations.length, 0)

    // A fresh tick must not advance the manual-owned node, must not admit M2
    // behind the held slot, and must not launch a replacement worker.
    const tick = await harness.tick({ now: 3200 })
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M1'), false, 'scheduler never advances the manual-owned node')
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M2'), false, 'the live manual attempt reserves the only shared slot')
    assert.equal(harness.subagents.activations.length, 0)
    let state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    assert.deepEqual(state.plan.attemptLog[0].ownershipHistory, attempt.ownershipHistory)
    assert.equal(liveWorkerCapacityUsage(state), 1, 'an active manual attempt without a live roster row still occupies its slot')
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(state.scheduler.queue.some((entry) => entry.missionId === 'M2'), true, 'the independent node stays queued without a free slot')

    // Replaying the pre-transfer scheduler action is stale: no launch, no mint.
    const executed = await executeScheduledActions(harness.tower, [actionM1], { now: 3300, runtime: harness.scheduler.adapter })
    assert.equal(executed.length, 1)
    assert.equal(executed[0].ok, false)
    assert.equal(executed[0].stale, true)
    assert.equal(harness.subagents.activations.length, 0)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 1)

    // The already-in-flight scheduler dispatch finishing after the transfer
    // links to the SAME manual-owned attempt and starts exactly one worker.
    const dispatched = await harness.scheduler.adapter.spawnScheduledAgent(harness.tower, actionM1)
    assert.equal(dispatched.ok, true, JSON.stringify(dispatched.error ?? dispatched))
    assert.equal(harness.subagents.activations.length, 1)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 1)
    const linked = state.plan.attemptLog[0]
    assert.equal(linked.attemptId, original.attemptId)
    assert.equal(linked.owner, 'manual')
    assert.equal(linked.source, 'scheduler')
    assert.equal(linked.state, 'active')
    assert.equal(linked.ownershipHistory.length, 2, 'dispatch after transfer appends no second acquisition or attempt')
    const row = workerRow(state, 'M1')
    assert.equal(row.state, 'active')
    assert.equal(row.planAttemptId, original.attemptId)
    assert.equal(linked.runtimeRefs.rosterName, row.name)
    assert.equal(linked.runtimeRefs.agentId, row.agentId)
    assert.equal(linked.dispatchOutcome, 'accepted')
    assert.equal(state.missions.find((mission) => mission.id === 'M1').status, 'active')
    assert.equal(liveWorkerCapacityUsage(state), 1, 'now the live roster row and manual attempt still count once')

    // Once the worker is live, the scheduler still leaves that node alone and
    // the independent node waits behind the still-occupied slot.
    const settledTick = await harness.tick({ now: 3400 })
    assert.equal(settledTick.actions.length, 0)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1' && run.phase !== 'settled'), false)
    assert.equal(state.scheduler.queue.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(state.scheduler.queue.some((entry) => entry.missionId === 'M2'), true)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('a manual-owned planned node with free capacity is still never scheduled, while an independent ready node advances in the remaining slot', async () => {
  await withHarness({ ...DEFAULT_CONFIG, spawn: { maxLiveWorkers: 2 } }, async (harness) => {
    harness.subagents.setHold(true)
    await planMissions(harness, [{ title: 'Manual planned node', scope: ['src/a.js'], tasks: ['a'] }])
    const firstTick = await harness.tick({ now: 3500, executeActions: false })
    assert.deepEqual(firstTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'])
    const actionM1 = firstTick.actions[0]
    const claimed = await claimScheduledAction(harness.tower, actionM1, { now: 3510 })
    assert.equal(claimed.ok, true, JSON.stringify(claimed))
    const taken = await takeover(harness, { missionId: 'M1', reason: 'take the claimed attempt', callRef: 'call-447-free-slot' })
    assert.equal(taken.ok, true, taken.output)
    assert.equal(taken.fields.transferred, true)
    let state = await harness.tower.load({ persist: true })
    // #451 adds an additive liveness-observation overlay on active attempts;
    // ownership/frozen input/history remain immutable across the observation.
    const withoutRecoveryOverlay = (log) => JSON.stringify(log.map(({ recovery, ...attempt }) => attempt))
    const frozenAttemptLog = withoutRecoveryOverlay(state.plan.attemptLog)
    assert.equal(state.missions.find((mission) => mission.id === 'M1').status, 'planned')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    assert.equal(state.plan.attemptLog[0].state, 'active')
    assert.equal(liveWorkerCapacityUsage(state), 1, 'one of the two shared slots is occupied by the manual attempt')

    // A free second slot exists, but the scheduler must never advance the
    // manual-owned node while manual ownership lasts.
    const tick = await harness.tick({ now: 3520 })
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(harness.subagents.activations.length, 0, 'no replacement worker was launched for the manual-owned node')
    state = await harness.tower.load({ persist: true })
    assert.equal(withoutRecoveryOverlay(state.plan.attemptLog), frozenAttemptLog)
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    assert.equal(state.plan.attemptLog[0].state, 'active')
    assert.equal(state.plan.attemptLog[0].recovery?.outcome, 'unknown', 'the fresh observation records unknown liveness, never a fabricated death')
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)

    // An independent ready node still advances in the remaining slot.
    const edited = await callFacade(harness.tools, 'tower.mission.hotEdit({ expectedRevision: 1, operations: [{ op: "add", mission: { title: "Independent after transfer", kind: "build", scope: ["src/b.js"], tasks: ["b"] } }] })', harness.exec)
    assert.equal(edited.ok, true, edited.output)
    const nextTick = await harness.tick({ now: 3530 })
    assert.deepEqual(nextTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M2:spawn-worker'])
    assert.equal(harness.subagents.activations.length, 1)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 2)
    const m1Attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
    const m2Attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M2')
    assert.equal(m1Attempt.owner, 'manual')
    assert.equal(m1Attempt.state, 'active')
    assert.equal(m1Attempt.ownershipHistory.length, 2)
    assert.equal(m2Attempt.owner, 'scheduler')
    assert.equal(m2Attempt.role, 'worker')
    assert.equal(m2Attempt.state, 'active')
    assert.equal(state.missions.find((mission) => mission.id === 'M1').status, 'planned')
    assert.equal(workerRow(state, 'M2').state, 'active')
    assert.equal(liveWorkerCapacityUsage(state), 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('agent.takeover on an unstarted planned node registers a fresh manual-owned attempt and atomically supersedes all that node\'s unclaimed scheduler intents while independent nodes continue', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [
      { title: 'Taken before start', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Independent ready node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    harness.subagents.setHold(true)
    const firstTick = await harness.tick({ now: 4000, executeActions: false })
    assert.deepEqual(firstTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`).sort(), ['M1:spawn-worker', 'M2:spawn-worker'])
    const actionM1 = firstTick.actions.find((entry) => entry.missionId === 'M1')
    const actionM2 = firstTick.actions.find((entry) => entry.missionId === 'M2')
    // A second unclaimed intent for the target proves EVERY unclaimed intent
    // for that node is superseded, not only the spawn-worker one.
    await editState(harness.tower, (state, now) => {
      state.scheduler.pending.push({
        actionId: 'act-stale-review-M1',
        kind: 'spawn-reviewer',
        missionId: 'M1',
        role: 'reviewer',
        planRevision: state.plan.revision,
        createdAt: now,
        digest: state.plan.digest,
      })
      state.scheduler.attempts.push({ attemptId: 'act-stale-review-M1', missionId: 'M1', role: 'reviewer', state: 'pending', createdAt: now, planRevision: state.plan.revision })
      state.scheduler.running.push({
        missionId: 'M1',
        role: 'reviewer',
        actionId: 'act-stale-review-M1',
        attemptId: 'act-stale-review-M1',
        rosterName: null,
        agentId: null,
        startedAt: now,
        planRevision: state.plan.revision,
        phase: 'pending',
      })
    })
    const before = await harness.tower.load({ persist: true })
    assert.equal(before.scheduler.pending.filter((entry) => entry.missionId === 'M1').length, 2)
    assert.equal(before.scheduler.pending.filter((entry) => entry.missionId === 'M2').length, 1)

    // Public facade call: a fresh Tower instance per tower_script call reads
    // the persisted pending intents, so supersession is restart-safe.
    const taken = await takeover(harness, {
      missionId: 'M1',
      reason: 'operator takes the unstarted node',
      callRef: 'call-447-take',
    })
    assert.equal(taken.ok, true, taken.output)
    assert.equal(taken.fields.planAttemptId, 'plan-attempt-1-M1-worker')
    assert.equal(taken.fields.planOwner, 'manual')
    assert.equal(taken.fields.planRevision, 1)
    assert.notEqual(taken.fields.transferred, true, 'an unstarted node is acquired, not live-transferred')
    assert.equal(harness.subagents.activations.length, 1)

    let state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 1)
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.attemptId, 'plan-attempt-1-M1-worker')
    assert.equal(attempt.seq, 1)
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.source, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.planRevision, 1)
    assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
    assert.equal(taken.fields.inputDigest, attempt.inputDigest)
    assert.equal(attempt.inputSnapshot.id, 'M1')
    assert.deepEqual(attempt.inputSnapshot.tasks.map((task) => task.text), ['a'])
    assert.equal(attempt.ownershipHistory.length, 1, 'only the winner acquire action is recorded')
    const acquire = attempt.ownershipHistory[0]
    assert.equal(acquire.action, 'acquire')
    assert.equal(acquire.owner, 'manual')
    assert.equal(acquire.actor, 'tower')
    assert.equal(acquire.role, 'tower')
    assert.equal(acquire.ref, 'call-447-take')
    assert.equal(acquire.reason, 'operator takes the unstarted node')
    assert.equal(typeof acquire.at, 'number')
    const m1Row = workerRow(state, 'M1')
    assert.equal(m1Row.state, 'active')
    assert.equal(m1Row.planAttemptId, attempt.attemptId)

    // Every unclaimed M1 scheduler intent was atomically removed/cancelled;
    // M2's independent intent is untouched.
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1'), false)
    for (const actionId of [actionM1.actionId, 'act-stale-review-M1']) {
      const row = state.scheduler.attempts.find((entry) => entry.attemptId === actionId)
      assert.equal(row.state, 'cancelled', actionId)
      assert.equal(row.cause, 'superseded', actionId)
    }
    assert.deepEqual(state.scheduler.pending.filter((entry) => entry.missionId === 'M2').map((entry) => entry.actionId), [actionM2.actionId])
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M2'), true)
    assert.equal(state.scheduler.queue.some((entry) => entry.missionId === 'M1'), false)

    // Replaying the stale M1 action cannot launch a Host worker or mint an attempt.
    const staleExecuted = await executeScheduledActions(harness.tower, [actionM1], { now: 4100, runtime: harness.scheduler.adapter })
    assert.equal(staleExecuted.length, 1)
    assert.equal(staleExecuted[0].ok, false)
    assert.equal(staleExecuted[0].stale, true)
    assert.equal(harness.subagents.activations.length, 1)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 1)

    // The independent M2 node still advances through the same scheduler path
    // using the remaining slot while M1 stays manual-owned.
    const executedM2 = await executeScheduledActions(harness.tower, [actionM2], { now: 4200, runtime: harness.scheduler.adapter })
    assert.equal(executedM2.length, 1)
    assert.equal(executedM2[0].ok, true, JSON.stringify(executedM2[0]))
    state = await harness.tower.load({ persist: true })
    assert.equal(harness.subagents.activations.length, 2)
    assert.equal(state.plan.attemptLog.length, 2)
    const m1Attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
    const m2Attempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M2')
    assert.equal(m1Attempt.attemptId, 'plan-attempt-1-M1-worker')
    assert.equal(m1Attempt.owner, 'manual')
    assert.equal(m1Attempt.ownershipHistory.length, 1)
    assert.equal(m2Attempt.owner, 'scheduler')
    assert.equal(m2Attempt.role, 'worker')
    assert.equal(m2Attempt.state, 'active')
    assert.equal(workerRow(state, 'M1').state, 'active')
    assert.equal(workerRow(state, 'M1').planAttemptId, m1Attempt.attemptId)
    assert.equal(workerRow(state, 'M2').state, 'active')
    assert.equal(liveWorkerCapacityUsage(state), 2)
    // A steady tick settles M2's launch projection but admits/launches nothing
    // new: M1 stays manual-owned and both live workers fill the two slots.
    const steadyTick = await harness.tick({ now: 4300 })
    assert.equal(steadyTick.actions.length, 0)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(state.plan.attemptLog.find((entry) => entry.missionId === 'M1').owner, 'manual')
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M2'), false)
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1' && run.phase !== 'settled'), false)
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M2' && run.phase !== 'settled'), true)
    assert.equal(liveWorkerCapacityUsage(state), 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('terminal merged/abandoned nodes and completed nodes without a fresh revision refuse takeover without ownership or Host change', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [
      { title: 'Merged node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Abandoned node', scope: ['src/b.js'], tasks: ['b'] },
      { title: 'Completed node', scope: ['README.md'], tasks: ['c'] },
    ])
    await editState(harness.tower, (state, now) => {
      const merged = state.missions.find((mission) => mission.id === 'M1')
      merged.status = 'merged'
      merged.mergedAt = now
      merged.mergedCommit = 'f'.repeat(40)
      const abandoned = state.missions.find((mission) => mission.id === 'M2')
      abandoned.status = 'abandoned'
      abandoned.abandonedAt = now
      abandoned.abandonReason = 'operator abandoned'
      const completed = state.missions.find((mission) => mission.id === 'M3')
      completed.status = 'completed'
      completed.completedAt = now
    })
    const before = await harness.tower.load({ persist: true })
    for (const missionId of ['M1', 'M2', 'M3']) {
      const refused = await takeover(harness, { missionId, reason: 'terminal/completed takeover must refuse', callRef: `call-${missionId}` })
      assert.equal(refused.ok, false, missionId)
      assert.equal(refused.fields.code, 'invalid-transition', missionId)
      assert.match(refused.output, /merged|abandoned|terminal|completed|new revision|hotEdit/i, missionId)
    }
    const after = await harness.tower.load({ persist: true })
    assert.equal(after.revision, before.revision, 'terminal/completed refusals wrote nothing')
    assert.equal(after.plan.revision, before.plan.revision)
    assert.equal(after.plan.attemptLog?.length ?? 0, 0, 'no attempt ledger entry was created')
    assert.equal(after.plan.attemptSeq ?? 0, before.plan.attemptSeq ?? 0)
    assert.equal(after.roster?.length ?? 0, 0, 'no roster reservation was created')
    assert.equal(harness.subagents.activations.length, 0, 'no Host activation occurred')
    assert.equal(harness.subagents.interrupts.length, 0)
  })
})

test('review and merge gates still apply to work from a transferred attempt', async () => {
  await withHarness({
    scheduler: { enabled: true, autoMerge: true },
    review: { mode: 'required' },
    spawn: { maxLiveWorkers: 2 },
  }, async (harness) => {
    await planMissions(harness, [{ title: 'Gated build', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    await harness.tick({ now: 5000 })
    const beforeTransfer = await harness.tower.load({ persist: true })
    const original = beforeTransfer.plan.attemptLog[0]
    const taken = await takeover(harness, { missionId: 'M1', reason: 'operator takes a gated build', callRef: 'call-447-gate' })
    assert.equal(taken.ok, true, taken.output)
    assert.equal(taken.fields.transferred, true)

    // The frozen attempt keeps its required-clean review policy; transfer did
    // not rewrite the snapshot or waive review/merge gates.
    let state = await harness.tower.load({ persist: true })
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.inputSnapshot.reviewPolicy, 'required-clean')
    assert.equal(attempt.ownershipHistory[1].action, 'transfer')
    assert.equal(attempt.owner, 'manual')

    // Accepted worker completion (through the real public facade with the
    // running worker's identity) settles the SAME manual-owned attempt once;
    // its work still has to earn its own clean review before merge.
    const workerExec = execForAgent(harness, workerRow(beforeTransfer, 'M1').agentId)
    const taskDone = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', workerExec)
    assert.equal(taskDone.ok, true, taskDone.output)
    const worktree = beforeTransfer.missions[0].worktree
    fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 2\n')
    git(worktree.path, ['add', 'src/a.js'])
    git(worktree.path, ['commit', '-m', 'transfer gate work'])
    const completed = await callFacade(harness.tools, 'tower.mission.complete({ missionId: "M1", report: "implemented the scoped change", async: false })', workerExec)
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.plan.attemptLog.length, 1, 'completion settles the transferred attempt and creates no new attempt')
    assert.equal(state.plan.attemptLog[0].attemptId, original.attemptId)
    // #448: accepted manual completion atomically releases manual ownership and
    // returns the node to normal scheduler gates (no lighter merge path).
    assert.equal(state.plan.attemptLog[0].owner, 'scheduler')
    assert.equal(state.plan.attemptLog[0].ownershipHistory.at(-1).action, 'release')
    assert.equal(state.plan.attemptLog[0].ownershipHistory.at(-1).previousOwner, 'manual')
    assert.equal(state.plan.attemptLog[0].terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(state.plan.attemptLog[0].state, 'terminal')
    assert.equal(state.plan.attemptLog[0].terminalOutcome, 'completed')

    const merged = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merged.ok, false, merged.output)
    assert.match(merged.output, /review|clean|gate|required|pending/i)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.missions[0].status, 'completed', 'no gate bypass merged the completed node')
    assert.equal(state.missions[0].mergedAt, undefined)

    // The scheduler returns to normal gated handling after completion: with
    // autoMerge on and no clean review yet it admits a reviewer, never a merge.
    const nextTick = await harness.tick({ now: 5100 })
    assert.deepEqual(nextTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'])
    state = await harness.tower.load({ persist: true })
    assert.equal(state.missions[0].status, 'completed', 'autoMerge did not bypass the missing clean review')
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(state.plan.attemptLog[1].role, 'reviewer')
    assert.equal(state.plan.attemptLog[1].owner, 'scheduler')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('non-plan legacy takeover still refuses a live worker and replaces a stopped entry without plan attempts', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Legacy mission', scope: ['src/a.js'], tasks: ['a'] }])
    await editState(harness.tower, (state) => {
      delete state.plan
      delete state.scheduler
    })
    harness.subagents.setHold(true)
    const spawned = await callFacade(harness.tools, 'tower.agent.spawn({ missionId: "M1" })', harness.exec)
    assert.equal(spawned.ok, true, spawned.output)
    const before = await harness.tower.load({ persist: true })
    assert.equal(before.plan, undefined)
    const oldRow = workerRow(before, 'M1')
    assert.equal(oldRow.state, 'active')
    assert.equal(before.missions[0].ownerGeneration, 1)

    const refused = await takeover(harness, { missionId: 'M1', reason: 'legacy live takeover', callRef: 'call-legacy-live' })
    assert.equal(refused.ok, false, refused.output)
    assert.equal(refused.fields.code, 'takeover-refused')
    assert.match(refused.output, /still running|interrupt|no longer running/i)
    let state = await harness.tower.load({ persist: true })
    assert.equal(state.plan, undefined)
    assert.equal(state.revision, before.revision, 'refused legacy live takeover wrote nothing')
    assert.equal(state.roster.length, before.roster.length)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)

    // Stop the old entry; legacy takeover replaces it with the usual new
    // roster row / ownerGeneration and still creates no durable plan attempt.
    harness.subagents.setActivity(oldRow.agentId, 'inactive')
    await editState(harness.tower, (draft) => {
      draft.roster.find((row) => row.name === oldRow.name).state = 'inactive'
    })
    const replaced = await takeover(harness, { missionId: 'M1', reason: 'legacy replacement', callRef: 'call-legacy-replace' })
    assert.equal(replaced.ok, true, replaced.output)
    assert.equal(harness.subagents.activations.length, 2)
    state = await harness.tower.load({ persist: true })
    assert.equal(state.plan, undefined, 'legacy replacement never initializes plan attempt ownership')
    assert.equal(state.missions[0].ownerGeneration, 2)
    assert.equal(state.roster.filter((row) => row.missionId === 'M1' && row.state === 'active').length, 1)
    assert.notEqual(state.roster.filter((row) => row.missionId === 'M1' && row.state === 'active')[0].name, oldRow.name)
    assert.notEqual(state.roster.find((row) => row.name === oldRow.name).state, 'active')
    assert.match(String(state.roster.find((row) => row.name === oldRow.name).state), /inactive|retired/)
  })
})

test('concurrent takeover attempts on a live attempt have one winner and a stable refusal for the loser', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Concurrent live', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    await harness.tick({ now: 6000 })
    const before = await harness.tower.load({ persist: true })
    const original = before.plan.attemptLog[0]
    const [first, second] = await Promise.all([
      takeover(harness, { missionId: 'M1', reason: 'operator A takes over', callRef: 'call-race-A' }),
      takeover(harness, { missionId: 'M1', reason: 'operator B takes over', callRef: 'call-race-B' }),
    ])
    const results = [first, second]
    const winners = results.filter((result) => result.ok === true)
    const losers = results.filter((result) => result.ok === false)
    assert.equal(winners.length, 1, 'exactly one concurrent takeover wins')
    assert.equal(losers.length, 1, 'the other concurrent takeover is refused')
    assert.equal(losers[0].fields.code, 'invalid-transition')
    const winnerRef = winners[0].fields.ownershipAction.ref
    assert.ok(winnerRef === 'call-race-A' || winnerRef === 'call-race-B')

    const after = await harness.tower.load({ persist: true })
    assert.equal(after.plan.attemptLog.length, 1)
    const attempt = after.plan.attemptLog[0]
    assert.equal(attempt.attemptId, original.attemptId)
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.ownershipHistory.length, 2)
    assert.equal(attempt.ownershipHistory[1].action, 'transfer')
    assert.equal(attempt.ownershipHistory[1].ref, winnerRef)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)
    assert.equal(after.roster.length, before.roster.length)

    // A later duplicate takeover gets the same stable refusal and mutates nothing.
    const snapshot = JSON.stringify({ plan: after.plan, roster: after.roster, scheduler: after.scheduler, missions: after.missions })
    const repeated = await takeover(harness, { missionId: 'M1', reason: 'duplicate takeover', callRef: 'call-race-C' })
    assert.equal(repeated.ok, false, repeated.output)
    assert.equal(repeated.fields.code, losers[0].fields.code)
    assert.equal(repeated.fields.details?.reason, losers[0].fields.details?.reason)
    assert.equal(repeated.output, losers[0].output)
    const finalState = await harness.tower.load({ persist: true })
    assert.equal(
      JSON.stringify({ plan: finalState.plan, roster: finalState.roster, scheduler: finalState.scheduler, missions: finalState.missions }),
      snapshot,
      'loser/duplicate refusals leave state untouched',
    )
    assert.doesNotThrow(() => validateState(structuredClone(finalState)))
  })
})

test('concurrent takeover attempts on an unstarted planned node have one winner, one Host activation and a stable refusal for the loser', async () => {
  await withHarness(DEFAULT_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Concurrent planned', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const [first, second] = await Promise.all([
      takeover(harness, { missionId: 'M1', reason: 'operator A acquires', callRef: 'call-plan-race-A' }),
      takeover(harness, { missionId: 'M1', reason: 'operator B acquires', callRef: 'call-plan-race-B' }),
    ])
    const results = [first, second]
    const winners = results.filter((result) => result.ok === true)
    const losers = results.filter((result) => result.ok === false)
    assert.equal(winners.length, 1, 'exactly one concurrent takeover acquires the node')
    assert.equal(losers.length, 1, 'the other concurrent takeover is refused')
    assert.equal(losers[0].fields.code, 'invalid-transition')
    assert.equal(harness.subagents.activations.length, 1, 'only the winner activated a Host worker')
    assert.equal(harness.subagents.interrupts.length, 0)

    const after = await harness.tower.load({ persist: true })
    assert.equal(after.plan.attemptLog.length, 1, 'exactly one manual attempt was registered')
    const attempt = after.plan.attemptLog[0]
    assert.equal(attempt.attemptId, 'plan-attempt-1-M1-worker')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.ownershipHistory.length, 1, 'the loser appended no acquire/transfer action')
    assert.equal(winners[0].fields.planOwnershipAction, 'acquire')
    assert.equal(attempt.ownershipHistory[0].ref, winners[0].fields.ownershipAction.ref)
    assert.ok(['call-plan-race-A', 'call-plan-race-B'].includes(attempt.ownershipHistory[0].ref))
    assert.equal(after.roster.filter((row) => row.missionId === 'M1').length, 1, 'no second roster reservation was created')
    assert.equal(after.scheduler.pending.some((entry) => entry.missionId === 'M1'), false)

    const snapshot = JSON.stringify({ plan: after.plan, roster: after.roster, scheduler: after.scheduler, missions: after.missions })
    const repeated = await takeover(harness, { missionId: 'M1', reason: 'duplicate acquire', callRef: 'call-plan-race-C' })
    assert.equal(repeated.ok, false, repeated.output)
    assert.equal(repeated.fields.code, losers[0].fields.code)
    assert.equal(repeated.fields.details?.reason, losers[0].fields.details?.reason)
    assert.equal(repeated.output, losers[0].output)
    const finalState = await harness.tower.load({ persist: true })
    assert.equal(
      JSON.stringify({ plan: finalState.plan, roster: finalState.roster, scheduler: finalState.scheduler, missions: finalState.missions }),
      snapshot,
      'loser/duplicate refusals leave state untouched',
    )
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(finalState)))
  })
})
