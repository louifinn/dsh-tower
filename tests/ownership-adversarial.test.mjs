// M374 / #455: adversarial cross-boundary integration closure matrix.
//
// Every scenario drives the real tower_script facade and/or the real scheduler
// tick against real temporary Git repositories and durable JSON state, with the
// existing injectable Host/catalog/cancellation/clock fakes. Nothing here
// pre-marks a success in durable state: authoritative state, actor/attempt
// audit, Host launch counts, preserved history and unchanged gates are asserted
// after each cross-boundary race/reopen. Focused property invariants live in
// tests/property/ownership-durability.prop.mjs; the mutation proofs are in
// docs/architecture/hot-edit-ownership-closure.md.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-adversarial-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects, script, workerRow, git } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { liveWorkerCapacityUsage } = await import('../domain/plan/ownership.js')
const { executeScheduledActions, claimScheduledAction } = await import('../app/scheduler.js')
const { canonicalPlanDigest } = await import('../domain/plan/revisions.js')
const { runtimeState } = await import('../host/tool-runtime.js')
const { Tower } = await import('../host/tower.js')
const { registerComponent } = await import('../host/capability-registry.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 3 } }
const REVIEW_CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'required' }, spawn: { maxLiveWorkers: 3 } }
const GATED_CONFIG = { scheduler: { enabled: true, autoMerge: true }, review: { mode: 'required' }, spawn: { maxLiveWorkers: 3 } }
const OLD = 1_700_000_000_000

async function withHarness(config, fn) {
  const harness = await makeTransferHarness(config)
  const previousClock = runtimeState.deps?.clock
  try {
    return await fn(harness)
  } finally {
    if (runtimeState.deps) runtimeState.deps.clock = previousClock
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

/** Controllable clock injected through Tower's existing deps.clock port. */
function installClock(harness, start = Date.now() + 5000) {
  let current = start
  const clock = { now: () => current }
  runtimeState.deps.clock = clock
  harness.tower.deps.clock = clock
  return { now: () => current, advance(ms) { current += ms }, set(value) { current = value } }
}

async function editState(tower, fn, now = Date.now()) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    fn(state, now)
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

async function load(harness) {
  return harness.tower.load({ persist: false })
}

function activityRows(harness) {
  const file = harness.tower.paths.activity
  if (!fs.existsSync(file)) return 0
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim().length > 0).length
}

function stateBytes(harness) {
  return fs.readFileSync(harness.tower.paths.state, 'utf8')
}

/**
 * Close the original Tower handle, open a brand-new Tower from the persisted
 * repository, load its state and assert the reopen/read itself wrote nothing.
 */
async function reopenAndInspect(harness, check) {
  const beforeState = stateBytes(harness)
  const beforeActivity = activityRows(harness)
  const reopened = await Tower.open(harness.repo)
  const state = await reopened.load({ persist: false })
  assert.equal(stateBytes(harness), beforeState, 'reopen/read leaves the durable state bytes untouched')
  assert.equal(activityRows(harness), beforeActivity, 'reopen/read appends no audit/activity row')
  assert.doesNotThrow(() => validateState(structuredClone(state)))
  await check(state)
  return state
}

async function spawnManual(harness, { missionId = 'M1', role = 'worker', name, reason = 'manual attempt for #455', exec = harness.exec } = {}) {
  harness.subagents.setHold(true)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId, role, reason, ...(name ? { name } : {}) })})`, exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await load(harness)
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(attempt, 'manual spawn registered a durable attempt')
  const row = state.roster.find((entry) => entry.planAttemptId === attempt.attemptId && entry.role === role)
  assert.ok(row, 'manual spawn registered the bound roster row')
  return { spawned, row, attempt, workerExec: execForAgent(harness, row.agentId) }
}

async function commitWork(harness, missionId = 'M1', relPath = 'src/a.js', content = 'export const a = 455\n', message = '#455 adversarial work') {
  const state = await load(harness)
  const worktree = state.missions.find((mission) => mission.id === missionId).worktree
  fs.writeFileSync(path.join(worktree.path, relPath), content)
  git(worktree.path, ['add', relPath])
  git(worktree.path, ['commit', '-m', message])
}

async function markTaskDone(harness, missionId, workerExec, task = 'a') {
  const updated = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId, taskDone: task })})`, workerExec)
  assert.equal(updated.ok, true, updated.output)
  return updated
}

async function completeAs(harness, workerExec, report, missionId = 'M1') {
  return callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId, report, async: false })})`, workerExec)
}

async function addOperator(harness, name = 'operator-adversarial-455', agentId = 'operator-agent-adversarial-455') {
  await editState(harness.tower, (state) => {
    if (!Array.isArray(state.roster)) state.roster = []
    state.roster.push({ name, role: 'tower', agentId, missionId: null, parentSessionId: 'owner-1', state: 'active', lastEvent: 'tower' })
  })
  return { operatorExec: execForAgent(harness, agentId), OPERATOR_ACTOR: name }
}

// ---------------------------------------------------------------------------
// 1. Concurrent edit vs claim/start — both serialised orderings.
// ---------------------------------------------------------------------------

test('#455 edit before claim supersedes the unstarted old-revision intent: no old worker launches, fresh dispatch freezes revision 2', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Edit wins race', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const proposal = await harness.tick({ now: 1000, executeActions: false })
    assert.deepEqual(proposal.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'], JSON.stringify(proposal))
    const oldAction = proposal.actions[0]
    let state = await load(harness)
    const pending = state.scheduler.pending.find((entry) => entry.actionId === oldAction.actionId)
    assert.ok(pending && pending.claimedAt === undefined, 'pending intent exists but has no claim or attempt yet')
    assert.equal(pending.planRevision, 1)
    assert.equal(state.plan.attemptLog?.length ?? 0, 0)
    const revisionOneBytes = JSON.stringify(state.plan.revisionLog[0])

    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'Edited before claim' }], note: 'edit wins the race' })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 2)
    state = await load(harness)
    assert.equal(state.plan.revision, 2)
    assert.equal(state.plan.revisionLog.length, 2)
    assert.equal(state.plan.revisionLog[1].previousRevision, 1)
    assert.equal(state.plan.revisionLog[1].snapshot.nodes.find((node) => node.id === 'M1').title, 'Edited before claim')
    assert.equal(JSON.stringify(state.plan.revisionLog[0]), revisionOneBytes, 'revision 1 snapshot is immutable')

    const executed = await executeScheduledActions(harness.tower, [oldAction], { now: 1100, runtime: harness.scheduler.adapter })
    assert.equal(executed.length, 1)
    assert.equal(executed[0].ok, false)
    assert.equal(executed[0].stale, true)
    assert.equal(executed[0].reason, 'plan-revision-changed')
    state = await load(harness)
    assert.equal(state.plan.attemptLog?.length ?? 0, 0, 'the superseded old intent minted no attempt')
    assert.equal(state.plan.attemptSeq ?? 0, 0)
    assert.equal(harness.subagents.activations.length, 0, 'the Host was never asked to launch the stale old revision')
    assert.equal(state.scheduler.pending.some((entry) => entry.actionId === oldAction.actionId), false, 'stale intent removed')
    assert.equal(state.scheduler.running.some((run) => run.actionId === oldAction.actionId && run.phase !== 'settled'), false)
    const cancelled = state.scheduler.attempts.find((entry) => entry.attemptId === oldAction.actionId)
    assert.ok(cancelled)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.cause, 'superseded')
    assert.match(String(cancelled.detail), /plan-revision-changed/)
    assert.equal(state.plan.revisionLog.length, 2, 'stale claim appends no revision/history')
    assert.equal(JSON.stringify(state.plan.revisionLog[0]), revisionOneBytes)

    const fresh = await harness.tick({ now: 1200 })
    assert.equal(fresh.actions.some((action) => action.missionId === 'M1' && action.kind === 'spawn-worker'), true, JSON.stringify(fresh))
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1, 'only the fresh current-revision action launched')
    const minted = state.plan.attemptLog[0]
    assert.equal(minted.seq, 1)
    assert.equal(minted.owner, 'scheduler')
    assert.equal(minted.state, 'active')
    assert.equal(minted.planRevision, 2)
    assert.equal(minted.inputSnapshot.title, 'Edited before claim')
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(liveWorkerCapacityUsage(state), 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#455 claim before edit serialises to one scheduler-owned old-snapshot attempt; content edit is refused, annotation is future-only and no duplicate launches', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Claim wins race', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const proposal = await harness.tick({ now: 2000, executeActions: false })
    const action = proposal.actions.find((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker')
    assert.ok(action)
    const executed = await executeScheduledActions(harness.tower, [action], { now: 2100, runtime: harness.scheduler.adapter })
    assert.deepEqual(executed.map((entry) => entry.ok), [true], JSON.stringify(executed))
    let state = await load(harness)
    const attempt = state.plan.attemptLog[0]
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.source, 'scheduler')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.planRevision, 1)
    assert.equal(typeof attempt.terminalAt, 'string')
    assert.equal(attempt.terminalAt, 'unknown')
    const snapshotBytes = JSON.stringify(attempt.inputSnapshot)
    const ownershipBytes = JSON.stringify(attempt.ownershipHistory)
    const attemptBytes = JSON.stringify(attempt)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(workerRow(state, 'M1').planAttemptId, attempt.attemptId)
    assert.equal(liveWorkerCapacityUsage(state), 1)

    const refused = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'Forbidden live rewrite' }], note: 'must not land' })})`, harness.exec)
    assert.equal(refused.ok, false, refused.output)
    assert.equal(refused.fields.code, 'plan-edit-refused')
    assert.equal(refused.fields.details.reason, 'in-progress-immutable')
    state = await load(harness)
    assert.equal(state.plan.revision, 1, 'refused content edit consumes no revision')
    assert.equal(state.plan.revisionLog.length, 1)
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), attemptBytes, 'refused edit leaves live attempt snapshot and owner byte-identical')
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].title, 'Claim wins race')
    assert.equal(harness.subagents.activations.length, 1)

    // Annotation is permitted while live as a future plan revision; it never
    // rewrites the running attempt's frozen snapshot or fences it.
    const annotated = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'allowed future annotation' }], note: 'annotation while live' })})`, harness.exec)
    assert.equal(annotated.ok, true, annotated.output)
    assert.equal(annotated.fields.planRevision, 2)
    state = await load(harness)
    const liveNow = state.plan.attemptLog[0]
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.revision, 2)
    assert.equal(state.plan.revisionLog.length, 2)
    assert.equal(state.plan.revisionLog[0].snapshot.nodes[0].title, 'Claim wins race')
    assert.equal(JSON.stringify(liveNow.inputSnapshot), snapshotBytes, 'old attempt keeps the revision-1 frozen input')
    assert.equal(liveNow.inputDigest, attempt.inputDigest)
    assert.equal(JSON.stringify(liveNow.ownershipHistory), ownershipBytes)
    assert.equal(liveNow.state, 'active')
    assert.equal(liveNow.owner, 'scheduler')
    assert.equal(liveNow.planRevision, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0, 'annotation is not a stop/fence')
    assert.equal(liveWorkerCapacityUsage(state), 1)

    const steady = await harness.tick({ now: 2300 })
    assert.equal(steady.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), false, JSON.stringify(steady))
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1, 'the live scheduler-owned attempt is never duplicated')
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.missions[0].status, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

// ---------------------------------------------------------------------------
// 2. Takeover vs unclaimed pending intent.
// ---------------------------------------------------------------------------

test('#455 takeover of an unstarted node atomically supersedes its unclaimed pending intents; a stale replay cannot launch and the independent node continues', async () => {
  await withHarness({ ...CONFIG, spawn: { maxLiveWorkers: 2 } }, async (harness) => {
    await planMissions(harness, [
      { title: 'Taken before start', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Independent ready node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    harness.subagents.setHold(true)
    const proposal = await harness.tick({ now: 3000, executeActions: false })
    assert.deepEqual(proposal.actions.map((entry) => `${entry.missionId}:${entry.kind}`).sort(), ['M1:spawn-worker', 'M2:spawn-worker'])
    const actionM1 = proposal.actions.find((entry) => entry.missionId === 'M1')
    const actionM2 = proposal.actions.find((entry) => entry.missionId === 'M2')
    // A second unclaimed M1 intent proves every unclaimed intent is superseded,
    // not just the spawn-worker one.
    await editState(harness.tower, (state, now) => {
      state.scheduler.pending.push({ actionId: 'act-stale-review-M1-455', kind: 'spawn-reviewer', missionId: 'M1', role: 'reviewer', planRevision: state.plan.revision, createdAt: now, digest: state.plan.digest })
      state.scheduler.attempts.push({ attemptId: 'act-stale-review-M1-455', missionId: 'M1', role: 'reviewer', state: 'pending', createdAt: now, planRevision: state.plan.revision })
    })
    let before = await load(harness)
    assert.equal(before.scheduler.pending.filter((entry) => entry.missionId === 'M1').length, 2)
    assert.equal(before.scheduler.pending.filter((entry) => entry.missionId === 'M2').length, 1)

    const taken = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'operator takes the unstarted node', callRef: 'call-455-takeover' })})`, harness.exec)
    assert.equal(taken.ok, true, taken.output)
    assert.equal(taken.fields.planOwnershipAction, 'acquire')
    assert.equal(taken.fields.planOwner, 'manual')
    assert.equal(taken.fields.planAttemptId, 'plan-attempt-1-M1-worker')
    assert.notEqual(taken.fields.transferred, true, 'unstarted takeover is acquisition, not live transfer')
    assert.equal(harness.subagents.activations.length, 1, 'only the manual takeover launched one Host activation')

    let state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.source, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.planRevision, 1)
    assert.equal(attempt.ownershipHistory.length, 1)
    assert.equal(attempt.ownershipHistory[0].action, 'acquire')
    assert.equal(attempt.ownershipHistory[0].actor, 'tower')
    assert.equal(attempt.ownershipHistory[0].role, 'tower')
    assert.equal(attempt.ownershipHistory[0].ref, 'call-455-takeover')
    assert.equal(attempt.ownershipHistory[0].reason, 'operator takes the unstarted node')
    assert.equal(workerRow(state, 'M1').planAttemptId, attempt.attemptId)
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false, 'all M1 unclaimed intents removed')
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1'), false)
    for (const actionId of [actionM1.actionId, 'act-stale-review-M1-455']) {
      const row = state.scheduler.attempts.find((entry) => entry.attemptId === actionId)
      assert.ok(row)
      assert.equal(row.state, 'cancelled')
      assert.equal(row.cause, 'superseded')
    }
    assert.deepEqual(state.scheduler.pending.filter((entry) => entry.missionId === 'M2').map((entry) => entry.actionId), [actionM2.actionId], 'M2 intent is untouched')
    assert.equal(state.scheduler.queue.some((entry) => entry.missionId === 'M1'), false)

    const staleReplay = await executeScheduledActions(harness.tower, [actionM1], { now: 3200, runtime: harness.scheduler.adapter })
    assert.equal(staleReplay.length, 1)
    assert.equal(staleReplay[0].ok, false)
    assert.equal(staleReplay[0].stale, true)
    assert.equal(harness.subagents.activations.length, 1, 'stale M1 intent never launches a second Host worker')
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    assert.equal(workerRow(state, 'M1').planAttemptId, attempt.attemptId)

    // Independent M2 continues through the same scheduler claim path using the
    // remaining shared slot; M1 stays manual-owned and is never advanced.
    const executedM2 = await executeScheduledActions(harness.tower, [actionM2], { now: 3300, runtime: harness.scheduler.adapter })
    assert.deepEqual(executedM2.map((entry) => entry.ok), [true], JSON.stringify(executedM2))
    state = await load(harness)
    assert.equal(harness.subagents.activations.length, 2)
    assert.equal(state.plan.attemptLog.length, 2)
    const m1Now = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
    const m2Now = state.plan.attemptLog.find((entry) => entry.missionId === 'M2')
    assert.equal(m1Now.attemptId, attempt.attemptId)
    assert.equal(m1Now.owner, 'manual')
    assert.equal(m1Now.ownershipHistory.length, 1)
    assert.equal(m2Now.owner, 'scheduler')
    assert.equal(m2Now.state, 'active')
    assert.equal(m2Now.planRevision, 1)
    assert.equal(liveWorkerCapacityUsage(state), 2)
    const steady = await harness.tick({ now: 3400 })
    assert.equal(steady.actions.length, 0, 'both slots are full and the manual-owned node is never duplicated')
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1').length, 1)
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    assert.equal(harness.subagents.activations.length, 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

// ---------------------------------------------------------------------------
// 3. Stop/fence vs terminal, review and merge submissions.
// ---------------------------------------------------------------------------

test('#455 fenced worker mutation rights are revoked before Host cancellation: late task/completion/evidence are refused and quarantined only, never merged', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Fence blocks worker terminal', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt, workerExec } = await spawnManual(harness, { reason: 'worker attempt for fence-vs-terminal' })
    await commitWork(harness, 'M1')
    const beforeFence = await load(harness)
    const observed = []
    const originalInterrupt = harness.subagents.interrupt.bind(harness.subagents)
    harness.subagents.interrupt = async (id, options) => {
      const persisted = JSON.parse(fs.readFileSync(harness.tower.paths.state, 'utf8'))
      const onDisk = persisted.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
      observed.push({ id, state: onDisk.state, confirmedStop: onDisk.confirmedStop, revision: persisted.revision })
      return originalInterrupt(id, options)
    }
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason: 'operator explicit stop before terminal reports' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.fields.fenced, true)
    assert.equal(observed.length, 1, 'Host cancellation was requested exactly once')
    assert.equal(observed[0].id, row.agentId)
    assert.equal(observed[0].state, 'fenced', 'durable fence was on disk before the Host cancellation call')
    assert.equal(observed[0].confirmedStop, undefined)
    assert.equal(harness.subagents.interrupts.length, 1)
    let state = await load(harness)
    let fenced = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(fenced.state, 'fenced')
    assert.equal(fenced.owner, 'manual')
    assert.equal(fenced.terminalOutcome, 'unknown')
    assert.equal(fenced.terminalAt, 'unknown')
    assert.equal(fenced.terminalReceipt, undefined)
    assert.equal(fenced.cancellation.hostOutcome, 'requested')
    assert.equal(fenced.fence.confirmedStop, undefined)
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.plan.revision, beforeFence.plan.revision)
    assert.equal(JSON.stringify(state.plan.revisionLog), JSON.stringify(beforeFence.plan.revisionLog), 'fence is not a plan edit')
    const afterFenceBytes = JSON.stringify(fenced)
    const afterFenceRevision = state.revision
    const beforeLateEvidenceLog = JSON.stringify(state.plan.evidenceLog ?? [])

    // Late worker completion is refused and retained only as quarantine metadata.
    const rawSentinel = 'RAW_LATE_WORKER_OUTPUT_SENTINEL_455'
    const lateComplete = await completeAs(harness, workerExec, `late completion ${rawSentinel}`)
    assert.equal(lateComplete.ok, false, lateComplete.output)
    assert.equal(lateComplete.fields.code, 'invalid-transition')
    assert.equal(lateComplete.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(lateComplete.fields.details.quarantined, true)
    state = await load(harness)
    fenced = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(state.revision, afterFenceRevision + 1, 'only the quarantine append wrote')
    assert.equal(fenced.state, 'fenced', 'late terminal never unfences or terminalizes')
    assert.equal(fenced.terminalOutcome, 'unknown')
    assert.equal(fenced.terminalReceipt, undefined)
    assert.deepEqual(fenced.fence, JSON.parse(afterFenceBytes).fence)
    assert.deepEqual(fenced.ownershipHistory, JSON.parse(afterFenceBytes).ownershipHistory)
    assert.equal(JSON.stringify(fenced.inputSnapshot), JSON.stringify(JSON.parse(afterFenceBytes).inputSnapshot))
    // The normal interrupt callback also settles the operational attempt row as
    // a quarantine-only late-interruption; every such entry is non-applying and
    // the late completion adds exactly one distinct quarantined record.
    assert.ok(fenced.quarantine.length >= 1)
    assert.equal(fenced.quarantine.every((entry) => entry.disposition === 'quarantined'), true)
    const lateRecord = fenced.quarantine.find((entry) => entry.kind === 'late-completion')
    assert.ok(lateRecord, JSON.stringify(fenced.quarantine))
    assert.equal(lateRecord.disposition, 'quarantined')
    assert.equal(lateRecord.actor, row.name)
    assert.equal(lateRecord.role, 'worker')
    assert.equal(JSON.stringify(fenced).includes(rawSentinel), false, 'raw late report/output never enters the ledger')
    assert.notEqual(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].completionReport, undefined)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), beforeLateEvidenceLog)
    assert.deepEqual(state.reviews ?? [], [])

    // Late test evidence from the old worker cannot enter authority.
    await assert.rejects(
      () => harness.tower.recordTestRun({
        missionId: 'M1',
        source: { by: row.name, role: 'worker', agentId: row.agentId },
        receipt: { ok: true, status: 'passed', name: 'late-old-check-455', kind: 'tests', tests: [{ name: 'late.test.mjs', status: 'passed' }], count: 1 },
      }),
      (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-fenced',
    )
    state = await load(harness)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), beforeLateEvidenceLog)
    assert.equal((state.missions[0].testRuns ?? []).length, 0)

    // Explicit merge submission is refused; gates are unchanged and no merge
    // authorization evidence or merged status is fabricated.
    const merge = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merge.ok, false, merge.output)
    state = await load(harness)
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].mergedAt, undefined)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), beforeLateEvidenceLog)
    const tick = await harness.tick({ now: Date.now() + 9000 })
    assert.equal(tick.actions.some((action) => action.missionId === 'M1'), false, 'scheduler never advances a terminating fenced node to review or merge')
    state = await load(harness)
    assert.equal(harness.subagents.activations.length, 1, 'no duplicate/review worker launch')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'terminating')
    assert.equal(state.missions[0].mergedAt, undefined)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#455 fenced reviewer cannot submit a late verdict; review/evidence/merge eligibility stay unchanged while other history is preserved', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Fence blocks reviewer verdict', scope: ['src/a.js'], tasks: ['a'] }])
    const worker = await spawnManual(harness, { reason: 'worker attempt for reviewer fence' })
    await markTaskDone(harness, 'M1', worker.workerExec, 'a')
    await commitWork(harness, 'M1')
    const completed = await completeAs(harness, worker.workerExec, 'accepted completion before reviewer fence')
    assert.equal(completed.ok, true, completed.output)
    const tick = await harness.tick({ now: 5200 })
    assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'], JSON.stringify(tick))
    let state = await load(harness)
    const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer')
    assert.ok(reviewerAttempt && reviewerAttempt.state === 'active')
    const reviewerRow = state.roster.find((entry) => entry.agentId === reviewerAttempt.runtimeRefs.agentId)
    assert.ok(reviewerRow)
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)
    const activationsBefore = harness.subagents.activations.length

    // Workers/reviewers cannot self-fence; no privilege escalation from a late submission.
    const selfFence = await facadeRejects(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: reviewerRow.name, reason: 'reviewer tries to self-fence' })})`, reviewerExec)
    assert.equal(selfFence.ok, false)

    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: reviewerRow.name, reason: 'operator stops reviewer before verdict' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.fields.fenced, true)
    state = await load(harness)
    const before = {
      revision: state.revision,
      reviews: JSON.stringify(state.reviews ?? []),
      evidence: JSON.stringify(state.plan.evidenceLog ?? []),
      reviewerAttempt: JSON.stringify(state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)),
      workerAttempt: JSON.stringify(state.plan.attemptLog.find((entry) => entry.attemptId === worker.attempt.attemptId)),
      activityRows: activityRows(harness),
    }
    assert.equal(JSON.parse(before.workerAttempt).state, 'terminal', 'accepted worker history remains untouched')

    const rawSentinel = 'RAW_LATE_REVIEW_DECISION_SENTINEL_455'
    const late = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify({ missionId: 'M1', status: 'clean', merge: 'merge', findings: [], checks: [], decision: `late clean verdict ${rawSentinel}` })})`, reviewerExec)
    assert.equal(late.ok, false, late.output)
    assert.equal(late.fields.code, 'invalid-transition')
    assert.equal(late.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(late.fields.details.quarantined, true)
    state = await load(harness)
    assert.equal(state.revision, before.revision + 1, 'only immutable quarantine was appended')
    const fencedReviewer = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)
    assert.equal(fencedReviewer.state, 'fenced')
    assert.equal(fencedReviewer.terminalOutcome, 'unknown')
    assert.equal(fencedReviewer.terminalReceipt, undefined)
    assert.ok(fencedReviewer.quarantine.length >= 1)
    assert.equal(fencedReviewer.quarantine.every((entry) => entry.disposition === 'quarantined'), true)
    const lateReviewRecord = fencedReviewer.quarantine.find((entry) => entry.kind === 'late-review-verdict')
    assert.ok(lateReviewRecord, JSON.stringify(fencedReviewer.quarantine))
    assert.equal(lateReviewRecord.role, 'reviewer')
    assert.equal(lateReviewRecord.disposition, 'quarantined')
    assert.equal(JSON.stringify(fencedReviewer).includes(rawSentinel), false, 'raw late reviewer decision never enters quarantine/ledger')
    assert.equal(JSON.stringify(state.reviews ?? []), before.reviews, 'no review row was accepted from the fenced reviewer')
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), before.evidence, 'no review-verdict evidence was added')
    assert.equal(JSON.stringify(state.plan.attemptLog.find((entry) => entry.attemptId === worker.attempt.attemptId)), before.workerAttempt)
    assert.equal(state.missions[0].status, 'completed', 'completed worker work is not rewritten')
    assert.equal(state.missions[0].mergedAt, undefined)
    assert.equal(activityRows(harness), before.activityRows, 'late verdict quarantine emits no audit/activity row')

    const merge = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merge.ok, false, merge.output)
    const nextTick = await harness.tick({ now: 5400 })
    assert.equal(nextTick.actions.some((action) => action.missionId === 'M1'), false, 'fenced reviewer holds scheduler review/merge advancement')
    state = await load(harness)
    assert.equal(harness.subagents.activations.length, activationsBefore)
    assert.equal(state.missions[0].mergedAt, undefined)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), before.evidence)
    assert.equal(state.plan.attemptLog.length, 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

// ---------------------------------------------------------------------------
// 4. Confirmed-stop + replacement vs late old-worker output, real Git + reopen.
// ---------------------------------------------------------------------------

test('#455 confirmed stop and fresh replacement against a real Git worktree: late old-worker output is quarantined and cannot move replacement commits, state or reopen', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Confirmed stop replacement race', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness, { reason: 'first manual attempt before stop' })
    const oldAttemptId = first.attempt.attemptId
    const oldSnapshotAtStart = JSON.stringify(first.attempt.inputSnapshot)
    const oldOwnershipAtStart = JSON.stringify(first.attempt.ownershipHistory)
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: first.row.name, reason: 'operator stops old attempt before replacement' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.fields.fenced, true)
    assert.equal(harness.subagents.interrupts.length, 1)

    // Fence alone is never confirmation; premature replacement is refused with
    // zero attempts/Host launches written.
    harness.subagents.setHold(true)
    const premature = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'premature replacement without confirmed stop' })})`, harness.exec)
    assert.equal(premature.ok, false, premature.output)
    assert.equal(premature.fields.code, 'invalid-transition')
    assert.equal(premature.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(premature.fields.details.stopStatus, 'terminating-unconfirmed')
    let state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.plan.attemptLog[0].confirmedStop, undefined)

    // Cold clock advance: fresh bound catalog inactive is the only accepted proof.
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    clock.advance(1000)
    const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: oldAttemptId })})`, harness.exec)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    assert.equal(confirmed.fields.stopStatus, 'confirmed-stopped')
    assert.equal(confirmed.fields.confirmedStop.action, 'confirmed-stop')
    assert.equal(confirmed.fields.confirmedStop.source, 'host.subagent-catalog.listDescendants')
    assert.equal(confirmed.fields.confirmedStop.evidence, 'catalog-activity-inactive')
    assert.equal(confirmed.fields.confirmedStop.outcome, 'stopped')
    assert.equal(confirmed.fields.confirmedStop.identity.agentId, first.row.agentId)
    assert.equal(JSON.stringify(confirmed.fields.confirmedStop).includes('operator stops old attempt'), false, 'confirmed-stop evidence never copies operator narrative')
    state = await load(harness)
    const oldConfirmed = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    assert.equal(oldConfirmed.state, 'fenced', 'confirmed stop never terminalizes or unfences')
    assert.equal(oldConfirmed.owner, 'manual')
    assert.equal(oldConfirmed.terminalOutcome, 'unknown')
    assert.equal(oldConfirmed.terminalReceipt, undefined)
    assert.equal(JSON.stringify(oldConfirmed.inputSnapshot), oldSnapshotAtStart)
    assert.equal(JSON.stringify(oldConfirmed.ownershipHistory), oldOwnershipAtStart)
    assert.equal(liveWorkerCapacityUsage(state), 0, 'confirmed old attempt frees its slot')
    const oldConfirmedBytes = JSON.stringify(oldConfirmed)

    // Reference count before/after Host read; duplicate confirmation writes nothing.
    const revisionAfterConfirm = state.revision
    const duplicateConfirm = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: oldAttemptId })})`, harness.exec)
    assert.equal(duplicateConfirm.ok, true, duplicateConfirm.output)
    assert.equal(duplicateConfirm.fields.duplicate, true)
    state = await load(harness)
    assert.equal(state.revision, revisionAfterConfirm, 'duplicate confirmation writes nothing')
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).confirmedStop, oldConfirmed.confirmedStop)

    // Advance the future plan revision; old confirmed snapshot stays frozen.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'future revision work for replacement attempt' }], note: 'advance future plan before replacement' })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 2)
    state = await load(harness)
    assert.equal(state.plan.revision, 2)
    assert.equal(JSON.stringify(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)), oldConfirmedBytes, 'old confirmed attempt record is byte-identical after later edit')

    const replaced = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'fresh replacement after confirmed stop' })})`, harness.exec)
    assert.equal(replaced.ok, true, replaced.output)
    const newAttemptId = replaced.fields.planAttemptId
    assert.notEqual(newAttemptId, oldAttemptId)
    assert.equal(replaced.fields.planRevision, 2)
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), oldConfirmedBytes, 'old attempt is immutable history beside its replacement')
    const replacement = state.plan.attemptLog[1]
    assert.equal(replacement.seq, 2)
    assert.equal(replacement.attemptId, newAttemptId)
    assert.equal(replacement.state, 'active')
    assert.equal(replacement.owner, 'manual')
    assert.equal(replacement.planRevision, 2)
    assert.notEqual(replacement.inputSnapshot.planRevision, oldConfirmed.inputSnapshot.planRevision)
    assert.equal(replacement.runtimeRefs.agentId !== oldConfirmed.runtimeRefs.agentId, true, 'replacement uses a fresh runtime identity')
    const newRow = workerRow(state, 'M1')
    assert.equal(newRow.planAttemptId, newAttemptId)
    assert.equal(state.roster.filter((row) => row.missionId === 'M1' && row.role === 'worker' && row.state === 'active').length, 1)
    assert.equal(harness.subagents.activations.length, 2, 'exactly one fresh replacement Host launch')
    assert.equal(harness.subagents.interrupts.length, 1, 'replacement never cancels or stops the old attempt again')
    assert.equal(liveWorkerCapacityUsage(state), 1)
    const newExec = execForAgent(harness, newRow.agentId)

    // Replacement owns real Git mutation rights in the shared worktree.
    await commitWork(harness, 'M1', 'src/a.js', 'export const a = 455455\n', '#455 replacement owns worktree')
    const worktree = state.missions.find((mission) => mission.id === 'M1').worktree.path
    const gitFacts = () => ({
      head: git(worktree, ['rev-parse', 'HEAD']),
      status: git(worktree, ['status', '--porcelain']),
      content: fs.readFileSync(path.join(worktree, 'src', 'a.js'), 'utf8'),
      subject: git(worktree, ['log', '-1', '--format=%s']),
    })
    const replacementGit = gitFacts()
    assert.match(replacementGit.content, /455455/)
    assert.equal(replacementGit.subject, '#455 replacement owns worktree')
    const beforeLate = await load(harness)
    const beforeLateRevision = beforeLate.revision
    const beforeLateActivity = activityRows(harness)
    const beforeLateEvidence = JSON.stringify(beforeLate.plan.evidenceLog ?? [])

    // Late old-worker task update is refused and writes nothing.
    const lateTask = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId: 'M1', taskDone: 'a' })})`, first.workerExec)
    assert.equal(lateTask.ok, false, lateTask.output)
    assert.equal(lateTask.fields.code, 'invalid-transition')
    assert.equal(lateTask.fields.details.reason, 'plan-attempt-fenced')
    state = await load(harness)
    assert.equal(state.revision, beforeLateRevision, 'refused late task writes nothing')
    assert.deepEqual(state.missions[0].tasks, beforeLate.missions[0].tasks)
    assert.equal(state.plan.attemptLog[1].state, 'active')

    // Late old-worker completion is quarantined on the old attempt only.
    const rawLate = 'RAW_LATE_OLD_WORKER_OUTPUT_SENTINEL_455'
    const lateComplete = await completeAs(harness, first.workerExec, `late old completion ${rawLate}`)
    assert.equal(lateComplete.ok, false, lateComplete.output)
    assert.equal(lateComplete.fields.code, 'invalid-transition')
    assert.equal(lateComplete.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(lateComplete.fields.details.quarantined, true)
    assert.equal(lateComplete.fields.details.attemptId, oldAttemptId)
    state = await load(harness)
    assert.equal(state.revision, beforeLateRevision + 1, 'only old-attempt quarantine wrote')
    const oldBeforeLate = beforeLate.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    const quarantineBeforeLate = (oldBeforeLate.quarantine ?? []).length
    const oldNow = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    const newNow = state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId)
    assert.equal(oldNow.state, 'fenced')
    assert.equal(oldNow.terminalOutcome, 'unknown')
    assert.equal(oldNow.terminalReceipt, undefined)
    assert.equal(oldNow.quarantine.length, quarantineBeforeLate + 1, 'exactly one new quarantined late-completion record on the old attempt')
    assert.equal(oldNow.quarantine.every((entry) => entry.disposition === 'quarantined'), true)
    const lateOldRecord = oldNow.quarantine.find((entry) => entry.kind === 'late-completion')
    assert.ok(lateOldRecord, JSON.stringify(oldNow.quarantine))
    assert.equal(lateOldRecord.disposition, 'quarantined')
    assert.equal(lateOldRecord.actor, first.row.name)
    assert.equal(JSON.stringify(oldNow).includes(rawLate), false, 'raw late report/output never enters ledger/quarantine')
    assert.deepEqual(oldNow.quarantine.slice(0, quarantineBeforeLate), oldBeforeLate.quarantine ?? [], 'prior quarantine history is preserved byte-identically')
    assert.deepEqual(newNow, beforeLate.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId), 'live replacement attempt is untouched')
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].completionReport, undefined)
    assert.deepEqual(state.missions[0].tasks, beforeLate.missions[0].tasks)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), beforeLateEvidence)
    assert.equal(activityRows(harness), beforeLateActivity, 'late old output emits no activity/audit action')
    assert.deepEqual(gitFacts(), replacementGit, 'real Git HEAD/index/worktree remain exactly the replacement commit')
    assert.equal(state.plan.revisionLog.length, 2)
    assert.equal(state.plan.revision, 2)

    // Replacement keeps exclusive mutation and terminal rights and finishes.
    const newTask = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId: 'M1', taskDone: 'a' })})`, newExec)
    assert.equal(newTask.ok, true, newTask.output)
    const newComplete = await completeAs(harness, newExec, 'replacement completed its own work')
    assert.equal(newComplete.ok, true, newComplete.output)
    state = await load(harness)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].completionReport.report, 'replacement completed its own work')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).state, 'fenced')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId).state, 'terminal')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId).terminalOutcome, 'completed')
    assert.equal(JSON.stringify(state.plan).includes(rawLate), false)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 2)
      const oldReloaded = reloaded.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
      assert.equal(oldReloaded.state, 'fenced')
      assert.deepEqual(oldReloaded.confirmedStop, oldConfirmed.confirmedStop)
      assert.equal(oldReloaded.quarantine.length, quarantineBeforeLate + 1)
      assert.ok(oldReloaded.quarantine.some((entry) => entry.kind === 'late-completion' && entry.disposition === 'quarantined'))
      assert.equal(oldReloaded.terminalReceipt, undefined)
      const newReloaded = reloaded.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId)
      assert.equal(newReloaded.state, 'terminal')
      assert.equal(newReloaded.terminalOutcome, 'completed')
      assert.notEqual(newReloaded.attemptId, oldAttemptId)
      assert.equal(reloaded.missions[0].status, 'completed')
      assert.equal(JSON.stringify(reloaded.plan).includes(rawLate), false)
      assert.equal(harness.subagents.activations.length, 2, 'reopen never launches another worker')
    })
  })
})

// ---------------------------------------------------------------------------
// 5. Simultaneous duplicate/conflicting terminal reports.
// ---------------------------------------------------------------------------

test('#455 simultaneous terminal reports serialise to one accepted receipt: duplicates are pure no-ops, conflicting repeats only dedupe quarantine, no second audit', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Simultaneous terminal reports', scope: ['src/a.js'], tasks: ['a'] }])
    const { attempt, workerExec, row } = await spawnManual(harness, { reason: 'manual attempt for simultaneous terminals' })
    await markTaskDone(harness, 'M1', workerExec, 'a')
    await commitWork(harness, 'M1')
    const reportA = 'simultaneous accepted report A for #455'
    const reportB = 'simultaneous conflicting report B for #455'

    // Two real public completions race for the same active owning attempt.
    const [first, second] = await Promise.all([
      completeAs(harness, workerExec, reportA),
      completeAs(harness, workerExec, reportB),
    ])
    const accepted = [first, second].filter((result) => result.ok === true)
    const rejected = [first, second].filter((result) => result.ok === false)
    assert.equal(accepted.length, 1, `exactly one terminal report may win: ${JSON.stringify([first, second])}`)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].fields.code, 'invalid-transition')
    assert.equal(rejected[0].fields.details.reason, 'plan-attempt-terminal')
    assert.equal(rejected[0].fields.details.quarantined, true)
    const winner = accepted[0]
    const winnerReport = first.ok ? reportA : reportB
    const loserReport = first.ok ? reportB : reportA
    let state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    let settled = state.plan.attemptLog[0]
    assert.equal(settled.state, 'terminal')
    assert.equal(settled.terminalOutcome, 'completed')
    assert.equal(settled.terminalReceipt.receiptId, 'plan-terminal-1')
    assert.equal(settled.terminalReceipt.attemptId, attempt.attemptId)
    assert.equal(settled.terminalReceipt.actor, row.name)
    assert.equal(settled.terminalReceipt.role, 'worker')
    assert.equal(settled.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].completionReport.report, winnerReport, 'the accepted report matches the winning terminal write')
    assert.equal(state.plan.attemptLog.filter((entry) => entry.terminalReceipt).length, 1, 'at most one terminal receipt exists')
    assert.equal((state.plan.evidenceLog ?? []).filter((entry) => entry.kind === 'evidence-run' || entry.kind === 'review-verdict').length, 0)
    assert.equal(settled.ownershipHistory.filter((entry) => entry.action === 'release').length, 1)
    const winnerResult = winner
    assert.equal(winnerResult.fields.planAttemptReceipt, undefined, 'accepted completion keeps historical response shape')
    const afterRace = {
      revision: state.revision,
      attempt: JSON.stringify(settled),
      evidence: JSON.stringify(state.plan.evidenceLog ?? []),
      reports: JSON.stringify(state.missions[0].completionReport),
      activityRows: activityRows(harness),
      stateBytes: stateBytes(harness),
    }
    assert.equal(settled.quarantine?.length, 1, 'the rejected conflicting report is retained only as quarantine metadata')
    assert.equal(settled.quarantine[0].kind, 'conflicting-terminal')
    assert.equal(settled.quarantine[0].disposition, 'quarantined')
    assert.equal(JSON.stringify(settled).includes(loserReport), false, 'raw conflicting report body is never persisted in the ledger')

    // Identical duplicate retry returns the SAME receipt with zero writes,
    // zero new activity, zero evidence, zero second attempt/receipt.
    const duplicate = await completeAs(harness, workerExec, winnerReport)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.deepEqual(duplicate.fields.planAttemptReceipt, settled.terminalReceipt)
    assert.deepEqual(duplicate.fields.receipt, settled.terminalReceipt)
    state = await load(harness)
    assert.equal(state.revision, afterRace.revision, 'duplicate accepted report writes no state')
    assert.equal(stateBytes(harness), afterRace.stateBytes, 'duplicate leaves state.json byte-identical')
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), afterRace.attempt)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), afterRace.evidence)
    assert.equal(JSON.stringify(state.missions[0].completionReport), afterRace.reports)
    assert.equal(activityRows(harness), afterRace.activityRows, 'duplicate emits no second audit/activity row')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.missions[0].completionReport.report, winnerReport)

    // Repeating the same conflicting loser is also a quarantined no-op: first
    // terminal truth and quarantine history never grow a duplicate audit/record.
    const conflictAgain = await completeAs(harness, workerExec, loserReport)
    assert.equal(conflictAgain.ok, false, conflictAgain.output)
    assert.equal(conflictAgain.fields.code, 'invalid-transition')
    assert.equal(conflictAgain.fields.details.reason, 'plan-attempt-terminal')
    assert.equal(conflictAgain.fields.details.quarantined, true)
    state = await load(harness)
    assert.equal(state.revision, afterRace.revision, 'identical conflicting repeat dedupes quarantine and writes nothing')
    assert.equal(stateBytes(harness), afterRace.stateBytes)
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), afterRace.attempt)
    assert.equal(state.plan.attemptLog[0].quarantine.length, 1)
    assert.equal(state.plan.attemptLog[0].terminalOutcome, 'completed')
    assert.equal(state.plan.attemptLog[0].terminalReceipt.receiptId, 'plan-terminal-1')
    assert.equal(activityRows(harness), afterRace.activityRows)
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // Crash/reopen after the accepted terminal write preserves exactly one
    // receipt, one release, one quarantine record and no duplicate launch.
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      assert.equal(JSON.stringify(reloaded.plan.attemptLog[0]), afterRace.attempt)
      assert.equal(reloaded.missions[0].status, 'completed')
      assert.equal(reloaded.missions[0].completionReport.report, winnerReport)
      assert.equal(harness.subagents.activations.length, 1)
    })
  })
})

// ---------------------------------------------------------------------------
// 6. Crash/reopen at every write boundary.
// ---------------------------------------------------------------------------

test('#455 crash/reopen after every durable write boundary preserves exactly the committed authority and never duplicates launch or audit', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Reopen boundary node', scope: ['src/a.js'], tasks: ['a'] }])

    // Boundary 0: plan creation is durable before any worker exists.
    await reopenAndInspect(harness, (state) => {
      assert.equal(state.plan.revision, 1)
      assert.equal(state.plan.revisionLog.length, 1)
      assert.equal(state.plan.revisionLog[0].digest, canonicalPlanDigest(state.plan.revisionLog[0].snapshot))
      assert.equal(state.plan.attemptLog?.length ?? 0, 0)
      assert.equal(harness.subagents.activations.length, 0)
    })
    const firstEdit = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'committed edit before first launch' }], note: 'revision boundary' })})`, harness.exec)
    assert.equal(firstEdit.ok, true, firstEdit.output)
    await reopenAndInspect(harness, (state) => {
      assert.equal(state.plan.revision, 2)
      assert.equal(state.plan.revisionLog.length, 2)
      assert.equal(state.plan.revisionLog[1].previousRevision, 1)
      assert.equal(state.plan.attemptLog?.length ?? 0, 0)
    })

    // Boundary 1: scheduler claim mints the write-ahead attempt before Host launch.
    harness.subagents.setHold(true)
    const launchedTick = await harness.tick({ now: clock.now() })
    assert.deepEqual(launchedTick.executed.map((entry) => entry.ok), [true], JSON.stringify(launchedTick))
    const activationCountAfterClaim = harness.subagents.activations.length
    assert.equal(activationCountAfterClaim, 1)
    let state = await load(harness)
    const schedulerAttempt = state.plan.attemptLog[0]
    assert.equal(schedulerAttempt.owner, 'scheduler')
    assert.equal(schedulerAttempt.state, 'active')
    assert.equal(schedulerAttempt.planRevision, 2)
    const revisionAfterLaunch = state.revision
    const snapshotBeforeTransfer = JSON.stringify(schedulerAttempt.inputSnapshot)
    const digestBeforeTransfer = schedulerAttempt.inputDigest
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      assert.equal(reloaded.plan.attemptLog[0].attemptId, schedulerAttempt.attemptId)
      assert.equal(reloaded.plan.attemptLog[0].owner, 'scheduler')
      assert.equal(reloaded.plan.attemptLog[0].state, 'active')
      assert.equal(reloaded.revision, revisionAfterLaunch)
      assert.equal(harness.subagents.activations.length, activationCountAfterClaim)
    })
    const duplicateTick = await harness.tick({ now: clock.now() + 500 })
    assert.equal(duplicateTick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), false)
    assert.equal(harness.subagents.activations.length, activationCountAfterClaim, 'reopened/ticking a live scheduler attempt never auto-launches a duplicate')

    // Boundary 2: live ownership transfer updates the SAME attempt in place.
    const rowBeforeTransfer = workerRow(state, 'M1')
    const transferred = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'operator live transfer across restart boundary', callRef: 'call-455-boundary-transfer' })})`, harness.exec)
    assert.equal(transferred.ok, true, transferred.output)
    assert.equal(transferred.fields.transferred, true)
    assert.equal(transferred.fields.planAttemptId, schedulerAttempt.attemptId)
    assert.equal(harness.subagents.activations.length, activationCountAfterClaim)
    assert.equal(harness.subagents.interrupts.length, 0)
    const revisionAfterTransfer = (await load(harness)).revision
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      const attempt = reloaded.plan.attemptLog[0]
      assert.equal(attempt.attemptId, schedulerAttempt.attemptId)
      assert.equal(attempt.seq, 1)
      assert.equal(attempt.owner, 'manual')
      assert.equal(attempt.source, 'scheduler')
      assert.equal(attempt.state, 'active')
      assert.equal(JSON.stringify(attempt.inputSnapshot), snapshotBeforeTransfer)
      assert.equal(attempt.inputDigest, digestBeforeTransfer)
      assert.deepEqual(attempt.ownershipHistory.map((entry) => entry.action), ['acquire', 'transfer'])
      assert.equal(attempt.ownershipHistory[1].previousOwner, 'scheduler')
      assert.equal(attempt.ownershipHistory[1].owner, 'manual')
      assert.equal(attempt.ownershipHistory[1].actor, 'tower')
      assert.equal(attempt.ownershipHistory[1].role, 'tower')
      assert.equal(attempt.ownershipHistory[1].ref, 'call-455-boundary-transfer')
      assert.equal(attempt.ownershipHistory[1].reason, 'operator live transfer across restart boundary')
      assert.equal(attempt.runtimeRefs.agentId, rowBeforeTransfer.agentId)
      assert.equal(liveWorkerCapacityUsage(reloaded), 1, 'transfer keeps occupying the shared live-worker slot')
      assert.equal(reloaded.revision, revisionAfterTransfer)
      assert.equal(harness.subagents.activations.length, activationCountAfterClaim, 'reopen/transfer launches no second worker')
    })

    // Boundary 3: fence commit before Host cancellation; duplicate stop across reopen is pure no-op.
    const stop = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: rowBeforeTransfer.name, reason: 'operator fence across restart boundary' })})`, harness.exec)
    assert.equal(stop.ok, true, stop.output)
    assert.equal(stop.fields.fenced, true)
    assert.equal(harness.subagents.interrupts.length, 1)
    const revisionAfterFence = (await load(harness)).revision
    const activityAfterFence = activityRows(harness)
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      const attempt = reloaded.plan.attemptLog[0]
      assert.equal(attempt.state, 'fenced')
      assert.equal(attempt.owner, 'manual')
      assert.equal(attempt.terminalOutcome, 'unknown')
      assert.equal(attempt.terminalReceipt, undefined)
      assert.equal(attempt.confirmedStop, undefined, 'restart alone never fabricates confirmed stop')
      assert.equal(attempt.fence.action, 'fence')
      assert.equal(attempt.fence.actor, 'tower')
      assert.equal(attempt.fence.role, 'tower')
      assert.equal(attempt.fence.reason, 'operator fence across restart boundary')
      assert.equal(attempt.cancellation.requested, true)
      assert.equal(attempt.cancellation.hostOutcome, 'requested')
      assert.equal(JSON.stringify(attempt.inputSnapshot), snapshotBeforeTransfer)
      assert.equal(reloaded.revision, revisionAfterFence)
    })
    const repeatStop = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: rowBeforeTransfer.name, reason: 'duplicate stop after restart' })})`, harness.exec)
    assert.equal(repeatStop.ok, true, repeatStop.output)
    assert.equal(repeatStop.fields.duplicate, true)
    assert.equal(repeatStop.fields.planAttemptReceipt.receiptId, stop.fields.planAttemptReceipt.receiptId)
    assert.equal(harness.subagents.interrupts.length, 1, 'repeat stop never issues a second Host cancellation')
    state = await load(harness)
    assert.equal(state.revision, revisionAfterFence)
    assert.equal(activityRows(harness), activityAfterFence)

    // Boundary 4: confirmed-stop evidence commit; duplicate confirmation and reopen are read-only.
    harness.subagents.setActivity(rowBeforeTransfer.agentId, 'inactive')
    clock.advance(1000)
    const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: schedulerAttempt.attemptId })})`, harness.exec)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    assert.equal(confirmed.fields.stopStatus, 'confirmed-stopped')
    state = await load(harness)
    const revisionAfterConfirm = state.revision
    const activityAfterConfirm = activityRows(harness)
    const confirmedEvidence = structuredClone(state.plan.attemptLog[0].confirmedStop)
    const oldBeforeReplacement = JSON.stringify(state.plan.attemptLog[0])
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      const attempt = reloaded.plan.attemptLog[0]
      assert.equal(attempt.state, 'fenced')
      assert.equal(attempt.terminalOutcome, 'unknown')
      assert.equal(attempt.terminalReceipt, undefined)
      assert.deepEqual(attempt.confirmedStop, confirmedEvidence)
      assert.equal(attempt.confirmedStop.source, 'host.subagent-catalog.listDescendants')
      assert.equal(attempt.confirmedStop.evidence, 'catalog-activity-inactive')
      assert.equal(attempt.confirmedStop.outcome, 'stopped')
      assert.equal(attempt.confirmedStop.identity.agentId, rowBeforeTransfer.agentId)
      assert.equal(attempt.confirmedStop.actor, 'tower')
      assert.equal(attempt.confirmedStop.role, 'tower')
      assert.equal(reloaded.revision, revisionAfterConfirm)
      assert.equal(liveWorkerCapacityUsage(reloaded), 0, 'confirmed old attempt no longer occupies a live slot')
    })
    const duplicateConfirm = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: schedulerAttempt.attemptId })})`, harness.exec)
    assert.equal(duplicateConfirm.ok, true, duplicateConfirm.output)
    assert.equal(duplicateConfirm.fields.duplicate, true)
    assert.equal((await load(harness)).revision, revisionAfterConfirm)
    assert.equal(activityRows(harness), activityAfterConfirm)

    // Boundary 5: replacement registration gets a fresh non-reused attempt/snapshot.
    const replaced = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'replacement across restart boundary' })})`, harness.exec)
    assert.equal(replaced.ok, true, replaced.output)
    const replacementId = replaced.fields.planAttemptId
    assert.notEqual(replacementId, schedulerAttempt.attemptId)
    assert.equal(harness.subagents.activations.length, activationCountAfterClaim + 1)
    state = await load(harness)
    const replacement = state.plan.attemptLog[1]
    assert.equal(replacement.seq, 2)
    assert.equal(replacement.state, 'active')
    assert.equal(replacement.owner, 'manual')
    assert.equal(replacement.planRevision, 2)
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), oldBeforeReplacement, 'old confirmed/transferred/fenced record stays immutable beside replacement')
    const replacementRow = workerRow(state, 'M1')
    assert.equal(replacementRow.planAttemptId, replacementId)
    assert.equal(liveWorkerCapacityUsage(state), 1)
    const revisionAfterReplacement = state.revision
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 2)
      assert.equal(reloaded.plan.attemptLog[0].attemptId, schedulerAttempt.attemptId)
      assert.equal(reloaded.plan.attemptLog[0].state, 'fenced')
      assert.deepEqual(reloaded.plan.attemptLog[0].confirmedStop, confirmedEvidence)
      assert.equal(reloaded.plan.attemptLog[1].attemptId, replacementId)
      assert.equal(reloaded.plan.attemptLog[1].state, 'active')
      assert.equal(reloaded.plan.attemptLog[1].owner, 'manual')
      assert.equal(reloaded.plan.attemptSeq, 2)
      assert.equal(reloaded.revision, revisionAfterReplacement)
      assert.equal(harness.subagents.activations.length, activationCountAfterClaim + 1, 'reopen launches no duplicate replacement')
    })

    // Boundary 6: accepted terminal write releases manual ownership and records
    // one receipt; duplicate retry/reopen writes nothing and launches nothing.
    const newExec = execForAgent(harness, replacementRow.agentId)
    await markTaskDone(harness, 'M1', newExec, 'a')
    await commitWork(harness, 'M1')
    const terminal = await completeAs(harness, newExec, 'replacement completed across restart boundary')
    assert.equal(terminal.ok, true, terminal.output)
    state = await load(harness)
    assert.equal(state.missions[0].status, 'completed')
    const settledReplacement = state.plan.attemptLog[1]
    assert.equal(settledReplacement.state, 'terminal')
    assert.equal(settledReplacement.terminalOutcome, 'completed')
    assert.equal(settledReplacement.terminalReceipt.receiptId, 'plan-terminal-2')
    assert.equal(settledReplacement.owner, 'scheduler', 'accepted manual completion releases ownership in the same transaction')
    assert.equal(settledReplacement.ownershipHistory.at(-1).action, 'release')
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), oldBeforeReplacement)
    const revisionAfterTerminal = state.revision
    const activityAfterTerminal = activityRows(harness)
    const terminalAttemptBytes = JSON.stringify(settledReplacement)
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 2)
      assert.equal(reloaded.plan.attemptLog[0].state, 'fenced')
      assert.equal(reloaded.plan.attemptLog[0].terminalOutcome, 'unknown')
      assert.deepEqual(reloaded.plan.attemptLog[0].confirmedStop, confirmedEvidence)
      assert.equal(JSON.stringify(reloaded.plan.attemptLog[1]), terminalAttemptBytes)
      assert.equal(reloaded.missions[0].status, 'completed')
      assert.equal(reloaded.revision, revisionAfterTerminal)
      assert.equal(harness.subagents.activations.length, activationCountAfterClaim + 1)
    })
    const duplicateTerminal = await completeAs(harness, newExec, 'replacement completed across restart boundary')
    assert.equal(duplicateTerminal.ok, true, duplicateTerminal.output)
    assert.equal(duplicateTerminal.fields.duplicate, true)
    assert.equal(duplicateTerminal.fields.planAttemptReceipt.receiptId, 'plan-terminal-2')
    state = await load(harness)
    assert.equal(state.revision, revisionAfterTerminal)
    assert.equal(activityRows(harness), activityAfterTerminal)
    assert.equal(JSON.stringify(state.plan.attemptLog[1]), terminalAttemptBytes)
    assert.equal(harness.subagents.activations.length, activationCountAfterClaim + 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

// ---------------------------------------------------------------------------
// 7. Unknown liveness and unreadable catalogs.
// ---------------------------------------------------------------------------

test('#455 unreadable catalog and unknown liveness never forge confirmed stop, transfer ownership or permit replacement across reopen', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Unknown liveness manual node', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt } = await spawnManual(harness, { reason: 'manual attempt for unreadable catalog' })
    const snapshotBytes = JSON.stringify(attempt.inputSnapshot)
    const ownershipBytes = JSON.stringify(attempt.ownershipHistory)
    const originalList = harness.subagents.listDescendants.bind(harness.subagents)

    // Registry/catalog outage: recovery tick records explicit unknown only.
    harness.subagents.listDescendants = async () => { throw new Error('subagent catalog offline 455') }
    const outageTick = await harness.tick({ now: clock.now() + 1000 })
    assert.equal(outageTick.actions.some((entry) => entry.missionId === 'M1'), false)
    let state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    let current = state.plan.attemptLog[0]
    assert.equal(current.state, 'active')
    assert.equal(current.owner, 'manual', 'unknown liveness preserves the durable manual owner')
    assert.equal(current.attemptId, attempt.attemptId)
    assert.equal(current.terminalOutcome, 'unknown')
    assert.equal(current.terminalReceipt, undefined)
    assert.equal(current.confirmedStop, undefined)
    assert.equal(current.recovery?.outcome, 'unknown', 'unreadable/failed liveness is explicit unknown, never dead or live')
    assert.equal(typeof current.recovery.reason, 'string')
    assert.equal(JSON.stringify(current.inputSnapshot), snapshotBytes)
    assert.equal(JSON.stringify(current.ownershipHistory), ownershipBytes)
    assert.equal(harness.subagents.activations.length, 1, 'unknown liveness never duplicates the live attempt')
    assert.ok(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && /liveness-unknown|owner-preserved|unknown/.test(`${entry.kind} ${entry.reason}`)), 'attention is raised for unknown liveness')
    assert.equal(liveWorkerCapacityUsage(state), 1)

    // Fence then try to confirm while the catalog is unreadable: refused, zero writes.
    // Restore a readable catalog for the Host stop response (the huge liveness
    // envelope must stay within the tower_script output budget), then make the
    // confirmation observation unreadable again.
    harness.subagents.listDescendants = originalList
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason: 'operator stops during catalog outage' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.fields.fenced, true)
    harness.subagents.listDescendants = async () => { throw new Error('subagent catalog offline 455 on confirm') }
    state = await load(harness)
    const afterFenceBytes = stateBytes(harness)
    const revisionAfterFence = state.revision
    const unreadable = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: attempt.attemptId })})`, harness.exec)
    assert.equal(unreadable.ok, false, unreadable.output)
    assert.equal(unreadable.fields.code, 'invalid-transition')
    assert.equal(unreadable.fields.details.reason, 'catalog-unavailable')
    assert.equal(unreadable.fields.details.stopStatus, 'terminating-unconfirmed')
    assert.equal(stateBytes(harness), afterFenceBytes, 'unreadable catalog confirmation leaves state bytes unchanged')
    state = await load(harness)
    assert.equal(state.revision, revisionAfterFence)
    current = state.plan.attemptLog[0]
    assert.equal(current.state, 'fenced')
    assert.equal(current.owner, 'manual')
    assert.equal(current.confirmedStop, undefined, 'unreadable catalog is never stop proof')
    assert.equal(current.terminalOutcome, 'unknown')
    assert.equal(current.terminalReceipt, undefined)

    // Without confirmed stop replacement stays refused and launches nothing.
    const premature = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'replacement while catalog unreadable' })})`, harness.exec)
    assert.equal(premature.ok, false, premature.output)
    assert.equal(premature.fields.code, 'invalid-transition')
    assert.equal(premature.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(premature.fields.details.stopStatus, 'terminating-unconfirmed')
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.revision, revisionAfterFence)
    assert.equal(harness.subagents.activations.length, 1)

    // Reopen during outage: owner/fence remain, still unknown/unconfirmed, still no replacement.
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      const reloadedAttempt = reloaded.plan.attemptLog[0]
      assert.equal(reloadedAttempt.state, 'fenced')
      assert.equal(reloadedAttempt.owner, 'manual')
      assert.equal(reloadedAttempt.terminalOutcome, 'unknown')
      assert.equal(reloadedAttempt.confirmedStop, undefined)
      assert.equal(reloadedAttempt.recovery?.outcome, 'unknown')
      assert.equal(reloaded.revision, revisionAfterFence)
      assert.equal(JSON.stringify(reloadedAttempt.inputSnapshot), snapshotBytes)
    })

    // Restored readable catalog reporting the child still running is also not proof.
    harness.subagents.listDescendants = originalList
    harness.subagents.setActivity(row.agentId, 'running')
    clock.advance(1000)
    const running = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: attempt.attemptId })})`, harness.exec)
    assert.equal(running.ok, false, running.output)
    assert.equal(running.fields.details.reason, 'execution-live')
    state = await load(harness)
    assert.equal(state.revision, revisionAfterFence)
    assert.equal(state.plan.attemptLog[0].confirmedStop, undefined)
    assert.equal(state.plan.attemptLog[0].state, 'fenced')
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#455 scheduler-owned unknown/gone liveness blocks with attention, preserves the same attempt/owner and never auto-retries or duplicates', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Unknown liveness scheduler node', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const launched = await harness.tick({ now: clock.now() })
    assert.deepEqual(launched.executed.map((entry) => entry.ok), [true], JSON.stringify(launched))
    let state = await load(harness)
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.state, 'active')
    const row = workerRow(state, 'M1')
    assert.equal(row.planAttemptId, attempt.attemptId)
    assert.equal(harness.subagents.activations.length, 1)
    const snapshotBytes = JSON.stringify(attempt.inputSnapshot)

    // The bound catalog child is reported inactive (gone/idle), which is not
    // live proof and never death/retry permission.
    harness.subagents.setActivity(row.agentId, 'inactive')
    const goneTick = await harness.tick({ now: clock.now() + 2000 })
    assert.equal(goneTick.actions.some((entry) => entry.missionId === 'M1'), false)
    state = await load(harness)
    const observed = state.plan.attemptLog[0]
    assert.equal(observed.attemptId, attempt.attemptId)
    assert.equal(observed.owner, 'scheduler', 'durable owner stands on gone/unknown observation')
    assert.equal(observed.state, 'active', 'never terminalized or marked dead')
    assert.equal(observed.terminalOutcome, 'unknown')
    assert.equal(observed.terminalReceipt, undefined)
    assert.equal(observed.confirmedStop, undefined)
    assert.equal(observed.recovery?.outcome, 'unknown')
    assert.equal(observed.recovery.reason, 'catalog-activity-inactive')
    assert.equal(JSON.stringify(observed.inputSnapshot), snapshotBytes)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1, 'no automatic retry/replacement Host launch')
    assert.notEqual(state.missions[0].status, 'paused', 'the node is blocked, not silently settled dead')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'liveness-unknown')
    const attention = state.scheduler.needsHuman.find((entry) => entry.missionId === 'M1')
    assert.ok(attention)
    assert.equal(attention.kind, 'worker-liveness-unknown')
    assert.match(attention.reason, /unknown|never.*automatic|operator/i)

    const blockedState = JSON.stringify(state.plan.attemptLog[0])
    const revisionAfterBlocked = state.revision
    const repeatTick = await harness.tick({ now: clock.now() + 3000 })
    assert.equal(repeatTick.changed, false, 'identical unknown observation is idempotent')
    state = await load(harness)
    assert.equal(state.revision, revisionAfterBlocked)
    assert.equal(JSON.stringify(state.plan.attemptLog[0]), blockedState)
    assert.equal(harness.subagents.activations.length, 1)

    // Fresh reopen with no observation keeps the blocked/unknown authority.
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.attemptLog.length, 1)
      const reloadedAttempt = reloaded.plan.attemptLog[0]
      assert.equal(reloadedAttempt.attemptId, attempt.attemptId)
      assert.equal(reloadedAttempt.owner, 'scheduler')
      assert.equal(reloadedAttempt.state, 'active')
      assert.equal(reloadedAttempt.recovery?.outcome, 'unknown')
      assert.equal(reloadedAttempt.confirmedStop, undefined)
      assert.equal(JSON.stringify(reloadedAttempt.inputSnapshot), snapshotBytes)
      assert.equal(reloaded.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'liveness-unknown')
      assert.equal(reloaded.revision, revisionAfterBlocked)
    })
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

// ---------------------------------------------------------------------------
// 8. Mixed legacy/new cycles and explicit resolution.
// ---------------------------------------------------------------------------

test('#455 mixed legacy rc.4 records and new authoritative cycles stay labelled, refuse implicit adoption/edit, and resolve only through explicit audited attestation without synthetic attempts', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [
      { title: 'Legacy active node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Legacy completed node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    await editState(harness.tower, (state) => {
      const [m1, m2] = state.missions
      m1.status = 'active'
      m1.owner = 'legacy-worker'
      m1.updatedAt = OLD
      m2.status = 'completed'
      m2.owner = 'legacy-worker'
      m2.completedAt = OLD
      m2.updatedAt = OLD
      state.roster = []
      state.reviews = []
      state.attempts = []
      state.plan.updatedAt = OLD
      delete state.plan.revisionLog
      delete state.plan.attemptLog
      delete state.plan.attemptSeq
      delete state.plan.evidenceLog
      delete state.plan.evidenceSeq
      delete state.plan.legacyResolutions
      state.plan.digest = state.plan.digest ?? ''
    }, OLD + 1000)
    const legacyBytes = stateBytes(harness)
    const legacyView = await callFacade(harness.tools, 'tower.mission.planDag({ limit: 5, includeGraph: false })', harness.exec)
    assert.equal(legacyView.legacyProvenance.nodes.M1.provenance, 'legacy')
    assert.equal(legacyView.legacyProvenance.nodes.M1.label, 'legacy / unknown-provenance')
    assert.equal(legacyView.legacyProvenance.nodes.M1.classification, 'legacy-active-unowned')
    assert.equal(legacyView.legacyProvenance.nodes.M1.unresolved, true)
    assert.equal(legacyView.legacyProvenance.nodes.M1.operatorAction.method, 'agent.resolveLegacy')
    assert.equal(Object.hasOwn(legacyView.legacyProvenance.nodes.M1, 'attemptId'), false, 'no synthetic attempt/owner is invented for legacy records')
    assert.equal(legacyView.legacyProvenance.nodes.M2.classification, 'legacy-completed')
    assert.equal(Object.hasOwn(legacyView.legacyProvenance.nodes.M2, 'owner'), false)
    assert.equal(stateBytes(harness), legacyBytes, 'read-only legacy projection leaves persisted rc.4 bytes untouched')
    assert.equal(legacyView.plan.attemptLog ?? null, null, 'legacy read fabricates no durable attempt ledger')

    // Unresolved legacy active-unowned content edits and implicit adoption refuse with zero mutation.
    const contentEdit = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'rewritten legacy content' }], note: 'legacy edit must refuse' })})`, harness.exec)
    assert.equal(contentEdit.ok, false, contentEdit.output)
    assert.equal(contentEdit.fields.code, 'plan-edit-refused')
    assert.equal(contentEdit.fields.details.reason, 'in-progress-immutable')
    assert.equal(contentEdit.fields.details.legacyActiveUnowned, true)
    assert.match(contentEdit.output, /agent\.resolveLegacy/)
    assert.equal(stateBytes(harness), legacyBytes, 'legacy edit refusal leaves rc.4 bytes unchanged')
    const implicitSpawn = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'implicitly adopt legacy node' })})`, harness.exec)
    assert.equal(implicitSpawn.ok, false, implicitSpawn.output)
    assert.equal(implicitSpawn.fields.code, 'invalid-transition')
    assert.equal(implicitSpawn.fields.details.reason, 'legacy-active-unowned')
    assert.equal(stateBytes(harness), legacyBytes)
    assert.equal(harness.subagents.activations.length, 0)

    // A new authoritative node in the same mixed cycle is created by public hotEdit.
    const added = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'add', mission: { title: 'New authoritative node', kind: 'build', scope: ['src/c.js'], tasks: ['c'] } }], note: 'new work in mixed legacy cycle' })})`, harness.exec)
    assert.equal(added.ok, true, added.output)
    assert.equal(added.fields.planRevision, 2)
    let state = await load(harness)
    const newNode = state.missions.find((entry) => entry.title === 'New authoritative node')
    assert.equal(newNode.id, 'M3')
    assert.equal(state.plan.revision, 2)
    assert.equal(state.plan.revisionLog.length, 1, 'only the new prospective revision is authored; history is not fabricated')
    assert.equal(state.plan.revisionLog[0].revision, 2)
    assert.equal(state.plan.revisionLog[0].previousRevision, 1)
    assert.equal(state.plan.revisionLog[0].snapshot.nodes.length, 3)
    assert.equal(state.plan.attemptLog, undefined)
    assert.equal(state.plan.legacyResolutions, undefined)

    // New authoritative manual work registers normally while legacy labels remain.
    const fresh = await spawnManual(harness, { missionId: 'M3', reason: 'new authoritative manual work in mixed cycle' })
    assert.equal(fresh.attempt.missionId, 'M3')
    assert.equal(fresh.attempt.owner, 'manual')
    assert.equal(fresh.attempt.planRevision, 2)
    assert.equal(fresh.attempt.seq, 1)
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].missionId, 'M3')
    assert.equal(harness.subagents.activations.length, 1)
    const mixedView = await callFacade(harness.tools, 'tower.mission.planDag({ limit: 5, attemptLimit: 10, includeGraph: false })', harness.exec)
    assert.deepEqual(Object.keys(mixedView.legacyProvenance.nodes).sort(), ['M1', 'M2'], 'the new authoritative node/attempt is not legacy-labelled')
    assert.equal(mixedView.legacyProvenance.nodes.M1.classification, 'legacy-active-unowned')
    assert.equal(mixedView.legacyProvenance.nodes.M1.resolved, false)
    assert.equal(mixedView.planAttempts.total, 1)
    assert.equal(mixedView.planAttempts.entries[0].attemptId, fresh.attempt.attemptId)
    assert.equal(mixedView.planAttempts.entries[0].missionId, 'M3')
    assert.equal(state.plan.legacyResolutions, undefined)

    // Explicit resolution is the only path for legacy M1: audited attestation,
    // existing paused lifecycle, no synthetic attempt/owner/confirmed-stop.
    const resolved = await callFacade(harness.tools, `tower.agent.resolveLegacy(${JSON.stringify({ missionId: 'M1', outcome: 'stopped', reason: 'rc.4 legacy active node attested stopped by operator', callRef: 'call-455-resolve-legacy' })})`, harness.exec)
    assert.equal(resolved.ok, true, resolved.output)
    state = await load(harness)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'paused')
    assert.equal(state.plan.revision, 2, 'legacy resolution creates no plan revision')
    assert.equal(state.plan.revisionLog.length, 1)
    assert.equal(state.plan.attemptLog.length, 1, 'no synthetic attempt is created for the legacy node')
    assert.equal(state.plan.attemptLog[0].missionId, 'M3')
    assert.equal(state.plan.legacyResolutions.length, 1)
    const attestation = state.plan.legacyResolutions[0]
    assert.equal(attestation.missionId, 'M1')
    assert.equal(attestation.outcome, 'stopped')
    assert.equal(attestation.actor, 'tower')
    assert.equal(attestation.role, 'tower')
    assert.equal(attestation.reason, 'rc.4 legacy active node attested stopped by operator')
    assert.equal(attestation.ref, 'call-455-resolve-legacy')
    assert.equal(JSON.stringify(state).includes('"confirmedStop"'), false, 'legacy attestation is never confirmed-stop evidence')
    assert.equal(harness.subagents.activations.length, 1, 'legacy resolution launches nothing')
    const afterResolve = await callFacade(harness.tools, 'tower.mission.planDag({ limit: 5, attemptLimit: 10, includeGraph: false })', harness.exec)
    assert.equal(afterResolve.legacyProvenance.nodes.M1.classification, 'legacy-resolved')
    assert.equal(afterResolve.legacyProvenance.nodes.M1.resolved, true)
    assert.equal(Object.hasOwn(afterResolve.legacyProvenance.nodes.M1, 'confirmedStop'), false)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // Reopen preserves mixed history and the audited legacy resolution.
    await reopenAndInspect(harness, (reloaded) => {
      assert.equal(reloaded.plan.revision, 2)
      assert.equal(reloaded.plan.attemptLog.length, 1)
      assert.equal(reloaded.plan.attemptLog[0].missionId, 'M3')
      assert.equal(reloaded.plan.attemptLog[0].owner, 'manual')
      assert.deepEqual(reloaded.plan.legacyResolutions, state.plan.legacyResolutions)
      assert.equal(reloaded.missions.find((entry) => entry.id === 'M1').status, 'paused')
      assert.equal(reloaded.missions.find((entry) => entry.id === 'M2').status, 'completed')
      assert.equal(reloaded.missions.find((entry) => entry.id === 'M2').owner, 'legacy-worker', 'legacy records are never rewritten with invented provenance')
    })
  })
})

// ---------------------------------------------------------------------------
// 9. Archive close and legal extension.
// ---------------------------------------------------------------------------

test('#455 campaign close archives the complete hot authority and a legal extension reloads it before appending: no loss, duplicate, renumber or reused attempt id, archive immutable', async () => {
  await withHarness(CONFIG, async (harness) => {
    registerComponent('tower-archive')
    const clock = installClock(harness)
    await planMissions(harness, [
      { title: 'Archive completed node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Archive confirmed-stopped node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const annotated = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'revision retained through archive' }], note: 'retained revision before close' })})`, harness.exec)
    assert.equal(annotated.ok, true, annotated.output)
    assert.equal(annotated.fields.planRevision, 2)

    // M1: real accepted manual completion, terminal receipt and release.
    const first = await spawnManual(harness, { missionId: 'M1', reason: 'archive fixture completed attempt' })
    await markTaskDone(harness, 'M1', first.workerExec, 'a')
    await commitWork(harness, 'M1', 'src/a.js', 'export const a = 101\n', '#455 archive completed work')
    const completed = await completeAs(harness, first.workerExec, 'accepted archive fixture completion')
    assert.equal(completed.ok, true, completed.output)

    // M2: fence -> confirmed stop -> late old output quarantined.
    const second = await spawnManual(harness, { missionId: 'M2', reason: 'archive fixture fenced attempt' })
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: second.row.name, reason: 'operator stop archive fixture' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    harness.subagents.setActivity(second.row.agentId, 'inactive')
    clock.advance(1000)
    const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: second.attempt.attemptId })})`, harness.exec)
    assert.equal(confirmed.ok, true, confirmed.output)
    const late = await completeAs(harness, second.workerExec, 'LATE_ARCHIVE_RAW_SENTINEL_455 must only quarantine', 'M2')
    assert.equal(late.ok, false, late.output)
    assert.equal(late.fields.details.reason, 'plan-attempt-fenced')

    const preClose = structuredClone(await load(harness))
    assert.equal(preClose.plan.revisionLog.length, 2)
    assert.equal(preClose.plan.attemptLog.length, 2)
    assert.equal(preClose.plan.attemptLog[0].state, 'terminal')
    assert.equal(preClose.plan.attemptLog[1].state, 'fenced')
    assert.ok(preClose.plan.attemptLog[1].confirmedStop)
    const preCloseQuarantine = preClose.plan.attemptLog[1].quarantine
    assert.ok(preCloseQuarantine.length >= 1)
    assert.equal(preCloseQuarantine.every((entry) => entry.disposition === 'quarantined'), true)
    assert.ok(preCloseQuarantine.some((entry) => entry.kind === 'late-completion'), JSON.stringify(preCloseQuarantine))

    // Complete the existing campaign lifecycle, then close through the real scheduler tick.
    await editState(harness.tower, (state, now) => {
      for (const mission of state.missions) {
        mission.status = 'merged'
        mission.mergedAt = now
        mission.mergedCommit = 'a'.repeat(40)
        mission.updatedAt = now
      }
    })
    const closeNow = clock.now() + 10_000
    const closedTick = await harness.tick({ now: closeNow, executeActions: false })
    assert.equal(closedTick.changed, true, JSON.stringify(closedTick))
    const fresh = await Tower.open(harness.repo)
    const closed = await fresh.load({ persist: false })
    assert.equal(closed.scheduler.workflow.status, 'completed')
    assert.equal(closed.plan.cycle.status, 'closed')
    assert.equal(closed.plan.cycle.seq, 1)
    assert.equal(closed.plan.cycle.archiveId, 'plan-cycle-1')
    assert.equal(closed.plan.cycle.closedAt, closeNow)
    assert.match(closed.plan.cycle.archiveDigest, /^[0-9a-f]{64}$/)
    for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq', 'legacyResolutions']) {
      assert.equal(closed.plan[field], undefined, `${field} is moved out of hot state after archive commit`)
    }
    const hotText = stateBytes(harness)
    assert.equal(hotText.includes('LATE_ARCHIVE_RAW_SENTINEL_455'), false)
    const hotPlanText = JSON.stringify(closed.plan)
    assert.equal(hotPlanText.includes('accepted archive fixture completion'), false, 'hot plan no longer carries archived attempt/terminal records')
    assert.equal(hotPlanText.includes('operator stop archive fixture'), false, 'hot plan no longer carries archived ownership/fence narratives')
    assert.equal(hotPlanText.includes('late completion from old attempt'), false, 'hot plan no longer carries archived quarantine history')

    const archiveFile = path.join(fresh.paths.dir, 'archive', 'plan-cycles', 'plan-cycle-1.json')
    assert.equal(fs.existsSync(archiveFile), true, 'complete plan-cycle archive exists')
    const document = JSON.parse(fs.readFileSync(archiveFile, 'utf8'))
    assert.equal(document.archiveVersion, 1)
    assert.equal(document.kind, 'plan-cycle')
    assert.equal(document.archiveId, 'plan-cycle-1')
    assert.equal(document.cycleSeq, 1)
    assert.equal(document.planRevision, preClose.plan.revision)
    assert.equal(document.authorityDigest, closed.plan.cycle.archiveDigest)
    assert.equal(document.authority.planRevision, preClose.plan.revision)
    assert.deepEqual(document.authority.revisionLog, preClose.plan.revisionLog, 'archived revisions are identical to pre-close authority')
    assert.deepEqual(document.authority.attemptLog, preClose.plan.attemptLog, 'archived attempts/ownership/fence/confirmed-stop/terminal/quarantine are identical')
    assert.equal(document.authority.attemptSeq, preClose.plan.attemptSeq)
    assert.deepEqual(document.authority.evidenceLog ?? [], preClose.plan.evidenceLog ?? [])
    assert.equal(document.authority.evidenceSeq ?? 0, preClose.plan.evidenceSeq ?? 0)
    assert.equal(JSON.stringify(document).includes('LATE_ARCHIVE_RAW_SENTINEL_455'), false)
    const archivedBytes = fs.readFileSync(archiveFile)
    assert.doesNotThrow(() => validateState(structuredClone(closed)))

    // Public read resolves the verified archive for a closed cycle. Project the
    // bounded read inside tower_script so the complete response stays within
    // the Host output budget (the real facade call still executes in full).
    const readResult = await script(harness.tools, [
      'const v = await tower.mission.planDag({ limit: 5, revisionLimit: 10, attemptLimit: 10, includeGraph: false })',
      'inspect(JSON.stringify({ plan: { cycle: v.plan.cycle }, planRevisions: v.planRevisions, planAttempts: v.planAttempts, stopGates: v.stopGates }))',
      'return true',
    ].join('\n'), harness.exec)
    assert.equal(readResult.ok, true, readResult.output)
    const read = JSON.parse(readResult.output.trim().split('\n')[0])
    assert.equal(read.plan.cycle.status, 'closed')
    assert.equal(read.plan.cycle.archiveId, 'plan-cycle-1')
    assert.equal(read.planRevisions.total, preClose.plan.revisionLog.length)
    assert.equal(read.planRevisions.complete, true)
    assert.deepEqual(read.planRevisions.entries.map((entry) => entry.revision), [1, 2])
    assert.equal(read.planAttempts.total, preClose.plan.attemptLog.length)
    assert.equal(read.planAttempts.attemptSeq, preClose.plan.attemptSeq)
    assert.deepEqual(read.planAttempts.entries.map((entry) => entry.attemptId), preClose.plan.attemptLog.map((entry) => entry.attemptId))
    assert.equal(read.planAttempts.entries[0].terminalReceiptId, 'plan-terminal-1')
    assert.equal(read.planAttempts.entries[1].stopState, 'confirmed-stopped')
    assert.equal(read.planAttempts.entries[1].quarantineCount, preCloseQuarantine.length)
    assert.equal(read.stopGates.M2.status, 'confirmed-stopped')
    assert.deepEqual(read.stopGates.M2.confirmedStop, preClose.plan.attemptLog[1].confirmedStop)
    assert.equal(fs.readFileSync(archiveFile).equals(archivedBytes), true, 'public read never mutates the archive')

    // Legal extension reloads archived authority FIRST, reopens cycle seq 2,
    // and appends revision N+1 without renumbering or dropping any prior record.
    const extended = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: preClose.plan.revision, operations: [{ op: 'add', mission: { title: 'Extended after archive close', kind: 'build', scope: ['src/c.js'], tasks: ['c'] } }], note: 'legal extension after close' })})`, harness.exec)
    assert.equal(extended.ok, true, extended.output)
    assert.equal(extended.fields.planRevision, preClose.plan.revision + 1)
    let state = await load(harness)
    assert.equal(state.plan.cycle.status, 'open')
    assert.equal(state.plan.cycle.seq, 2)
    assert.equal(state.plan.cycle.reopenedFrom, 'plan-cycle-1')
    assert.equal(state.plan.cycle.archiveId, undefined)
    assert.equal(state.scheduler.workflow.status, 'active')
    assert.equal(state.scheduler.workflow.completedAt, null)
    assert.equal(state.plan.revisionLog.length, preClose.plan.revisionLog.length + 1)
    assert.deepEqual(state.plan.revisionLog.slice(0, preClose.plan.revisionLog.length), preClose.plan.revisionLog, 'reload restores every archived revision exactly once')
    const appended = state.plan.revisionLog.at(-1)
    assert.equal(appended.revision, preClose.plan.revision + 1)
    assert.equal(appended.previousRevision, preClose.plan.revision)
    assert.deepEqual(state.plan.attemptLog, preClose.plan.attemptLog, 'all attempts restored once with no duplicate/loss')
    assert.equal(state.plan.attemptSeq, preClose.plan.attemptSeq)
    assert.deepEqual(state.plan.evidenceLog ?? [], preClose.plan.evidenceLog ?? [])
    assert.equal(state.plan.evidenceSeq ?? 0, preClose.plan.evidenceSeq ?? 0)
    assert.equal(fs.readFileSync(archiveFile).equals(archivedBytes), true, 'closed epoch archive stays immutable after extension')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // Stale replay of the accepted extension is a CAS refusal and changes nothing.
    const beforeReplay = stateBytes(harness)
    const replay = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: preClose.plan.revision, operations: [{ op: 'add', mission: { title: 'Replay duplicate', kind: 'build', scope: ['src/d.js'], tasks: ['d'] } }] })})`, harness.exec)
    assert.equal(replay.ok, false, replay.output)
    assert.equal(replay.fields.code, 'plan-revision-conflict')
    assert.equal(stateBytes(harness), beforeReplay)
    assert.equal(fs.readFileSync(archiveFile).equals(archivedBytes), true)

    // A fresh scheduler claim after extension continues the attempt sequence
    // from the archived maximum and never reuses an archived attempt id.
    const proposed = await harness.tick({ now: closeNow + 2000, executeActions: false })
    const spawn = proposed.actions.find((action) => action.kind === 'spawn-worker' && action.missionId === 'M3')
    assert.ok(spawn, JSON.stringify(proposed))
    const claimed = await claimScheduledAction(harness.tower, spawn, { now: closeNow + 2010 })
    assert.equal(claimed.ok, true, JSON.stringify(claimed))
    assert.equal(claimed.attemptId, `plan-attempt-${preClose.plan.attemptSeq + 1}-M3-worker`)
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, preClose.plan.attemptLog.length + 1)
    assert.deepEqual(state.plan.attemptLog.slice(0, preClose.plan.attemptLog.length), preClose.plan.attemptLog)
    const freshAttempt = state.plan.attemptLog.at(-1)
    assert.equal(freshAttempt.seq, preClose.plan.attemptSeq + 1)
    assert.equal(freshAttempt.planRevision, preClose.plan.revision + 1)
    assert.equal(freshAttempt.missionId, 'M3')
    assert.equal(freshAttempt.owner, 'scheduler')
    assert.equal(freshAttempt.state, 'active')
    assert.equal(state.plan.attemptSeq, preClose.plan.attemptSeq + 1)
    assert.equal(new Set(state.plan.attemptLog.map((attempt) => attempt.attemptId)).size, state.plan.attemptLog.length, 'attempt ids remain unique after reload + append')
    assert.equal(fs.readFileSync(archiveFile).equals(archivedBytes), true, 'continuation after reload never rewrites the closed archive')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

// ---------------------------------------------------------------------------
// 10. Worker/reviewer role-redaction sentinels.
// ---------------------------------------------------------------------------

test('#455 role-redaction sentinels: operator audit sees the chain, worker/reviewer see only own attempt/digest/state, and credentials/raw prompts/transcripts never enter ledgers, role views, activity or doctor', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    const clock = installClock(harness)
    const { operatorExec, OPERATOR_ACTOR } = await addOperator(harness)
    await planMissions(harness, [
      { title: 'Worker owned sentinel node', scope: ['src/a.js'], tasks: ['a'], context: 'plan input metadata only' },
      { title: 'Other sentinel node', scope: ['src/b.js'], tasks: ['b'], context: 'other plan metadata only' },
    ])

    const CREDENTIAL = 'ghp_CREDENTIALSENTINEL455abcdefghijklmnop'
    const BEARER = 'sk-BEARERSENTINEL455abcdefgh'
    const RAW_PROMPT = 'RAW_RENDERED_PROMPT_SENTINEL_455'
    const RAW_TOOL_OUTPUT = 'RAW_TOOL_OUTPUT_BODY_SENTINEL_455'
    const RAW_TRANSCRIPT = 'RAW_TRANSCRIPT_MESSAGE_SENTINEL_455'
    const RAW_REASONING = 'RAW_HIDDEN_REASONING_SENTINEL_455'
    const RAW_REPORT = `REPORT-SENTINEL-455 ${RAW_PROMPT} ${RAW_TOOL_OUTPUT} ${RAW_TRANSCRIPT} ${RAW_REASONING} ${CREDENTIAL}`
    const PRIVATE_ACQUIRE_REASON = 'operator acquire private reason 455'
    const PRIVATE_REVIEWER_REASON = 'REVIEWER_ASSIGN_PRIVATE_REASON_455'
    const OTHER_REASON = 'OTHER_ATTEMPT_PRIVATE_REASON_455'

    // Operator acquire narrative contains credential sentinels; stored ledger is sanitized/bounded.
    const worker = await spawnManual(harness, {
      missionId: 'M1',
      hold: true,
      exec: operatorExec,
      reason: `${PRIVATE_ACQUIRE_REASON} ${CREDENTIAL} Authorization: Bearer ${BEARER}`,
    })
    const workerExec = worker.workerExec
    let state = await load(harness)
    assert.equal(JSON.stringify(state).includes(CREDENTIAL), false, 'credential sentinel never reaches serialized durable state')
    assert.equal(JSON.stringify(state).includes(BEARER), false, 'bearer sentinel never reaches serialized durable state')
    const storedAcquire = state.plan.attemptLog.find((entry) => entry.attemptId === worker.attempt.attemptId).ownershipHistory[0]
    assert.equal(storedAcquire.actor, OPERATOR_ACTOR)
    assert.equal(storedAcquire.role, 'tower')
    assert.match(storedAcquire.reason, /operator acquire private reason 455/)
    assert.match(storedAcquire.reason, /\[redacted\]/)
    assert.equal(storedAcquire.reason.length <= 400, true)
    const workerAcquireRef = storedAcquire.ref
    assert.equal(typeof workerAcquireRef, 'string')

    // Raw worker report remains only in the existing raw mission completion store;
    // the plan ledger/receipt stores bounded metadata/refs, never raw report/output.
    await commitWork(harness, 'M1', 'src/a.js', 'export const a = 77\n', '#455 sentinel worker work')
    await markTaskDone(harness, 'M1', workerExec, 'a')
    const completed = await completeAs(harness, workerExec, RAW_REPORT)
    assert.equal(completed.ok, true, completed.output)
    state = await load(harness)
    const rawMissionReport = String(state.missions.find((entry) => entry.id === 'M1').completionReport?.report ?? '')
    assert.match(rawMissionReport, /REPORT-SENTINEL-455/, 'positive control: the existing raw completion store holds the report sentinel')
    const planJson = JSON.stringify(state.plan)
    for (const sentinel of [CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455']) {
      assert.equal(planJson.includes(sentinel), false, `durable plan ledger serialization contains no ${sentinel}`)
    }
    assert.equal(activityRows(harness) > 0, true)
    const activityText = fs.readFileSync(harness.tower.paths.activity, 'utf8')
    for (const sentinel of [CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455']) {
      assert.equal(activityText.includes(sentinel), false, `activity/audit log contains no ${sentinel}`)
    }

    // Reviewer assignment and another node's manual attempt carry private operator reasons.
    const reviewerSpawn = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', role: 'reviewer', name: 'reviewer-adv-455', reason: `review assign ${PRIVATE_REVIEWER_REASON}`, callRef: 'call-455-reviewer-assign' })})`, operatorExec)
    assert.equal(reviewerSpawn.ok, true, reviewerSpawn.output)
    state = await load(harness)
    const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerSpawn.fields.planAttemptId)
    assert.ok(reviewerAttempt && reviewerAttempt.role === 'reviewer' && reviewerAttempt.state === 'active')
    const reviewerRow = state.roster.find((entry) => entry.planAttemptId === reviewerAttempt.attemptId)
    assert.ok(reviewerRow)
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)

    const other = await spawnManual(harness, { missionId: 'M2', hold: true, exec: operatorExec, reason: OTHER_REASON })
    state = await load(harness)
    assert.equal(state.plan.attemptLog.length, 3)
    assert.equal(state.plan.attemptSeq, 3)

    // Operator/Tower audit: complete chain visible with sanitized stores, no credentials/raw output.
    const opResult = await script(harness.tools, [
      'const v = await tower.mission.planDag({ includeGraph: false, auditOffset: 0, auditLimit: 10 })',
      'inspect(JSON.stringify({ ownershipAudit: v.ownershipAudit, planAttempts: v.planAttempts }))',
      'return true',
    ].join('\n'), operatorExec)
    assert.equal(opResult.ok, true, opResult.output)
    const opView = JSON.parse(opResult.output.trim().split('\n')[0])
    assert.equal(opView.ownershipAudit.scope, 'operator')
    assert.equal(opView.ownershipAudit.available, true)
    assert.equal(opView.ownershipAudit.totalAttempts, 3)
    assert.equal(opView.planAttempts.total, 3)
    const opJson = JSON.stringify(opView)
    for (const sentinel of [CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455']) {
      assert.equal(opJson.includes(sentinel), false, `operator audit/view contains no raw sentinel ${sentinel}`)
    }
    assert.equal(opJson.includes(PRIVATE_ACQUIRE_REASON), true, 'operator audit actually exposes the bounded, sanitized acquire reason (non-vacuous)')
    assert.equal(opJson.includes(PRIVATE_REVIEWER_REASON), true, 'operator audit exposes the reviewer assignment reason')
    assert.equal(opJson.includes(OTHER_REASON), true, 'operator audit exposes another attempt operator reason')
    const opWorkerEntry = opView.ownershipAudit.entries.find((entry) => entry.attemptId === worker.attempt.attemptId)
    assert.ok(opWorkerEntry)
    assert.deepEqual(opWorkerEntry.actions.entries.map((action) => action.action), ['acquire', 'terminal', 'release'])
    assert.equal(opWorkerEntry.actions.entries[0].actor, OPERATOR_ACTOR)
    assert.equal(opWorkerEntry.terminalReceipt.receiptId, 'plan-terminal-1')
    assert.equal(opWorkerEntry.terminalReceipt.actor, worker.row.name)
    assert.equal(opWorkerEntry.terminalReceipt.role, 'worker')
    assert.equal(opWorkerEntry.terminalReceipt.ownerAtTerminal, 'manual')

    // Worker own view: own attempt identity/frozen input/digest/minimal state only.
    const workerView = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ limit: 5, attemptLimit: 10, attemptId: worker.attempt.attemptId, includeGraph: false, revision: 1, auditOffset: 0, auditLimit: 10 })})`, workerExec)
    assert.equal(workerView.ownershipAudit.scope, 'own-attempts')
    assert.equal(workerView.ownershipAudit.available, false)
    assert.equal(workerView.planAttempts.scope, 'own-attempts')
    assert.equal(workerView.planAttempts.total, 1)
    assert.equal(workerView.planAttempts.entries[0].attemptId, worker.attempt.attemptId)
    assert.equal(workerView.planAttempt.available, true)
    assert.equal(workerView.planAttempt.attemptId, worker.attempt.attemptId)
    assert.equal(workerView.planAttempt.inputDigest, worker.attempt.inputDigest)
    assert.deepEqual(workerView.planAttempt.inputSnapshot, worker.attempt.inputSnapshot)
    assert.equal(workerView.planAttempt.audit, undefined, 'operator action stream is never included in an own-attempt view')
    assert.equal(workerView.planReplay.available, false)
    assert.equal(workerView.planReplay.reason, 'operator-only')
    assert.equal(Object.hasOwn(workerView.planReplay, 'snapshot'), false)
    assert.equal(workerView.planAttempt.runtimeRefs.requestToken, 'redacted')
    assert.equal(workerView.planAttempt.actionId, 'redacted')
    const workerJson = JSON.stringify(workerView)
    for (const sentinel of [PRIVATE_ACQUIRE_REASON, PRIVATE_REVIEWER_REASON, OTHER_REASON, 'call-455-reviewer-assign', CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455']) {
      assert.equal(workerJson.includes(sentinel), false, `worker own-attempt view leaks ${sentinel}`)
    }
    // Another attempt id is not visible to this worker and leaks no identity.
    const deniedOther = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ attemptId: other.attempt.attemptId, includeGraph: false })})`, workerExec)
    assert.equal(deniedOther.planAttempt.available, false)
    assert.equal(deniedOther.planAttempt.attemptId, other.attempt.attemptId)
    assert.equal(Object.hasOwn(deniedOther.planAttempt, 'inputSnapshot'), false)

    // Reviewer own view: only own reviewer attempt/digest/frozen snapshot; no
    // worker attempt reasons, no operator identities/call refs, no withdrawn content.
    const reviewerView = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ limit: 5, attemptLimit: 10, attemptId: reviewerAttempt.attemptId, includeGraph: false, revision: 1, auditOffset: 0, auditLimit: 10 })})`, reviewerExec)
    assert.equal(reviewerView.ownershipAudit.available, false)
    assert.equal(reviewerView.ownershipAudit.scope, 'own-attempts')
    assert.equal(reviewerView.planAttempts.scope, 'own-attempts')
    assert.equal(reviewerView.planAttempts.total, 1)
    assert.equal(reviewerView.planAttempts.entries[0].attemptId, reviewerAttempt.attemptId)
    assert.equal(reviewerView.planAttempt.available, true)
    assert.equal(reviewerView.planAttempt.attemptId, reviewerAttempt.attemptId)
    assert.equal(reviewerView.planAttempt.role, 'reviewer')
    assert.equal(reviewerView.planAttempt.inputDigest, reviewerAttempt.inputDigest)
    assert.deepEqual(reviewerView.planAttempt.inputSnapshot, reviewerAttempt.inputSnapshot)
    assert.equal(reviewerView.planAttempt.audit, undefined)
    assert.equal(reviewerView.planReplay.available, false)
    assert.equal(Object.hasOwn(reviewerView.planReplay, 'snapshot'), false)
    assert.equal(reviewerView.planAttempt.runtimeRefs.requestToken, 'redacted')
    const reviewerJson = JSON.stringify(reviewerView)
    for (const sentinel of [PRIVATE_ACQUIRE_REASON, PRIVATE_REVIEWER_REASON, OTHER_REASON, 'call-455-reviewer-assign', CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455']) {
      assert.equal(reviewerJson.includes(sentinel), false, `reviewer own-attempt view leaks ${sentinel}`)
    }
    const deniedWorker = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ attemptId: worker.attempt.attemptId, includeGraph: false })})`, reviewerExec)
    assert.equal(deniedWorker.planAttempt.available, false)

    // Scheduler status is equally role-projected and narrative-free for non-operators.
    const workerStatus = await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', workerExec)
    const workerStatusJson = JSON.stringify(workerStatus)
    for (const sentinel of [CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455', PRIVATE_REVIEWER_REASON, OTHER_REASON]) {
      assert.equal(workerStatusJson.includes(sentinel), false, `worker schedulerStatus leaks ${sentinel}`)
    }

    // Doctor reports rows without credentials/raw prompts/transcripts/operator narrative.
    const doctorResult = await script(harness.tools, [
      'const report = await tower.repo.doctor({ checks: true })',
      'inspect(JSON.stringify({ ok: report.ok, rows: report.checks.filter((row) => row.id === "plan-ownership") }))',
      'return true',
    ].join('\n'), operatorExec)
    assert.equal(doctorResult.ok, true, doctorResult.output)
    const doctorProjection = JSON.parse(doctorResult.output.trim().split('\n')[0])
    assert.equal(Array.isArray(doctorProjection.rows), true)
    const doctorJson = JSON.stringify(doctorProjection)
    for (const sentinel of [CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455', PRIVATE_ACQUIRE_REASON, PRIVATE_REVIEWER_REASON, OTHER_REASON]) {
      assert.equal(doctorJson.includes(sentinel), false, `doctor plan-ownership rows leak ${sentinel}`)
    }

    // The existing raw mission completion store is the only sentinel copy; all
    // other durable state fields (plan ledgers, roster, attempts, events) and
    // role views contain none of the credential/raw prompt/output/transcript.
    const allSentinelNames = [CREDENTIAL, BEARER, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-455']
    const sanitizedOtherState = structuredClone(state)
    for (const mission of sanitizedOtherState.missions) delete mission.completionReport
    const otherStateJson = JSON.stringify(sanitizedOtherState)
    for (const sentinel of allSentinelNames) {
      assert.equal(otherStateJson.includes(sentinel), false, `durable state outside the existing raw completion store contains no ${sentinel}`)
      assert.equal(planJson.includes(sentinel), false, `plan ledger serialization contains no ${sentinel}`)
    }
    assert.equal(JSON.stringify(state.plan).includes('REPORT-SENTINEL-455'), false, 'raw completion report sentinel never copied into plan ledgers')
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.plan.attemptLog.length, 3)
    assert.deepEqual(state.plan.attemptLog.map((entry) => entry.attemptId), [worker.attempt.attemptId, reviewerAttempt.attemptId, other.attempt.attemptId])
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})
