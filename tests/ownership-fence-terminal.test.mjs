// M367 / #448: fenced stop, first-wins terminal arbitration, quarantine-only
// late/conflicting submissions, and automatic return of manual completion to
// the scheduler under existing gates. Public facade + Host boundary with real
// temporary Git repositories and controllable fake Host cancellation/catalog.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-fence-terminal-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects, waitFor, workerRow, git } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { liveWorkerCapacityUsage } = await import('../domain/plan/ownership.js')
const { Tower } = await import('../host/tower.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 3 } }
const GATED_CONFIG = { scheduler: { enabled: true, autoMerge: true }, review: { mode: 'required' }, spawn: { maxLiveWorkers: 3 } }

async function withHarness(config, fn) {
  const harness = await makeTransferHarness(config)
  try {
    return await fn(harness)
  } finally {
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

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

async function spawnManual(harness, { hold = true } = {}) {
  harness.subagents.setHold(hold)
  const spawned = await callFacade(harness.tools, 'tower.agent.spawn({ missionId: "M1", reason: "manual attempt for #448" })', harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const row = workerRow(state, 'M1')
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(row && attempt, 'manual spawn registered a durable attempt and roster row')
  assert.equal(attempt.state, 'active')
  assert.equal(attempt.owner, 'manual')
  return { spawned, row, attempt, workerExec: execForAgent(harness, row.agentId) }
}

async function commitWork(harness, missionId = 'M1') {
  const state = await harness.tower.load({ persist: false })
  const worktree = state.missions.find((mission) => mission.id === missionId).worktree
  fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 3\n')
  git(worktree.path, ['add', 'src/a.js'])
  git(worktree.path, ['commit', '-m', `#448 work for ${missionId}`])
}

async function markTaskDone(harness, workerExec) {
  return callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', workerExec)
}

async function completeAs(harness, workerExec, report = 'implemented the scoped change for #448') {
  return callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report, async: false })})`, workerExec)
}

async function interruptAsTower(harness, row, reason = 'operator explicit stop') {
  return callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason })})`, harness.exec)
}

async function evidenceState(harness) {
  const state = await harness.tower.load({ persist: false })
  const activity = fs.existsSync(harness.tower.paths.activity) ? fs.readFileSync(harness.tower.paths.activity, 'utf8') : ''
  return {
    state,
    revision: state.revision,
    activityRows: activity.split('\n').filter((line) => line.trim().length > 0).length,
    reports: JSON.stringify(state.missions[0].completionReport ?? null),
    evidenceLog: JSON.stringify(state.plan.evidenceLog ?? []),
    evidenceSeq: state.plan.evidenceSeq ?? 0,
    reviews: JSON.stringify(state.reviews ?? []),
  }
}

test('#448 fence is durably committed under the state lock before the Host cancellation call; a fenced stop is repeat-idempotent and survives reload', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Fence ordering build', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt } = await spawnManual(harness)
    const observed = []
    const original = harness.subagents.interrupt.bind(harness.subagents)
    harness.subagents.interrupt = async (id, options) => {
      // Read the persisted durable document directly at the Host boundary:
      // the fence and cancellation intent must already be on disk.
      const persisted = JSON.parse(fs.readFileSync(harness.tower.paths.state, 'utf8'))
      const attemptOnDisk = persisted.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
      observed.push({ id, state: attemptOnDisk.state, fence: attemptOnDisk.fence, cancellation: attemptOnDisk.cancellation, revision: persisted.revision })
      return original(id, options)
    }
    const stopped = await interruptAsTower(harness, row, 'operator stops a runaway attempt')
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(observed.length, 1, 'Host cancellation was requested exactly once')
    assert.equal(observed[0].id, row.agentId)
    assert.equal(observed[0].state, 'fenced', 'Host observed the durable fenced state before cancellation')
    assert.equal(observed[0].fence.action, 'fence')
    assert.equal(observed[0].fence.actor, 'tower')
    assert.equal(observed[0].fence.role, 'tower')
    assert.equal(typeof observed[0].fence.at, 'number')
    assert.match(observed[0].fence.ref, /^interrupt:/)
    assert.equal(observed[0].fence.reason, 'operator stops a runaway attempt')
    assert.deepEqual({ previousState: observed[0].fence.previousState, state: observed[0].fence.state, previousOwner: observed[0].fence.previousOwner, owner: observed[0].fence.owner }, { previousState: 'active', state: 'fenced', previousOwner: 'manual', owner: 'manual' })
    assert.deepEqual(observed[0].cancellation, { intent: 'host-cancel', requested: true, at: observed[0].fence.at, ref: observed[0].fence.ref, hostOutcome: 'pending' })

    const state = await harness.tower.load({ persist: false })
    const fenced = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(fenced.state, 'fenced')
    assert.equal(fenced.terminalOutcome, 'unknown')
    assert.equal(fenced.terminalAt, 'unknown')
    assert.equal(fenced.terminalReceipt, undefined)
    assert.equal(fenced.owner, 'manual')
    assert.equal(fenced.cancellation.hostOutcome, 'requested', 'a returned Host call is recorded as an observation, never as confirmed stop')
    assert.equal(fenced.fence.confirmedStop, undefined)
    assert.equal(liveWorkerCapacityUsage(state), 1, 'a fenced attempt still occupies its shared worker slot until confirmed stop (#449)')
    assert.equal(state.missions[0].status, 'active', 'fencing does not mark the mission completed or merged')
    assert.equal(stopped.fields.fenced, true)
    assert.equal(stopped.fields.planAttemptReceipt.receiptId, 'plan-fence-1')
    assert.deepEqual(stopped.fields.planAttemptReceipt, stopped.fields.planFence)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    const activityLines = fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0)
    const fenceIndex = activityLines.findIndex((line) => line.includes('fenced before Host cancellation'))
    const interruptedIndex = activityLines.findIndex((line) => line.includes(`${row.name} interrupted`))
    assert.ok(fenceIndex >= 0, 'fence action is in the ordered activity log')
    assert.ok(interruptedIndex === -1 || fenceIndex < interruptedIndex, 'fence is logged before the Host-callback roster outcome')
    const revisionAfter = state.revision
    const interruptsBefore = harness.subagents.state.interrupts.length
    const repeat = await interruptAsTower(harness, row, 'duplicate stop')
    assert.equal(repeat.ok, true, repeat.output)
    assert.equal(repeat.fields.duplicate, true)
    assert.equal(repeat.fields.interrupted, false)
    assert.equal(repeat.fields.planAttemptReceipt.receiptId, 'plan-fence-1')
    assert.equal(harness.subagents.state.interrupts.length, interruptsBefore, 'repeat stop makes no second Host cancellation call')
    const afterRepeat = await harness.tower.load({ persist: false })
    assert.equal(afterRepeat.revision, revisionAfter, 'repeat stop performs no second state write or audit')
    const activityAfterRepeat = fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0)
    assert.equal(activityAfterRepeat.length, activityLines.length, 'repeat stop appends no second audit/activity row of any kind')

    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.equal(reloaded.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId).state, 'fenced', 'fence survives a restart/reload')
    assert.equal(reloaded.revision, revisionAfter)
  })
})

test('#448 Host cancellation error after the fence never restores mutation rights: late task/completion/evidence output is refused and quarantined only', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Host error after fence', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt, workerExec } = await spawnManual(harness)
    await commitWork(harness)
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const refusedStop = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason: 'stop during Host outage' })})`, harness.exec).catch((error) => ({ threw: true, message: error.message }))
    assert.ok(refusedStop.threw === true || refusedStop.ok === false, `Host failure is surfaced truthfully: ${JSON.stringify(refusedStop)}`)
    let state = await harness.tower.load({ persist: false })
    let fenced = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(fenced.state, 'fenced', 'Host error never unfences the attempt')
    assert.equal(fenced.owner, 'manual')
    assert.equal(fenced.cancellation.hostOutcome, 'error')
    assert.equal(fenced.cancellation.hostCode, 'ETIMEDOUT')
    assert.equal(fenced.terminalReceipt, undefined)
    const before = await evidenceState(harness)

    // Late task state mutation from the fenced attempt is refused with no node/task write.
    const lateTask = await markTaskDone(harness, workerExec)
    assert.equal(lateTask.ok, false, lateTask.output)
    assert.equal(lateTask.fields.code, 'invalid-transition')
    assert.equal(lateTask.fields.details.reason, 'plan-attempt-fenced')
    let afterTask = await harness.tower.load({ persist: false })
    assert.equal(afterTask.revision, before.revision, 'refused late task patch writes nothing')
    assert.deepEqual(afterTask.missions[0].tasks, state.missions[0].tasks, 'tasks are unchanged')

    // Late completion is rejected and only a bounded quarantine record is appended.
    const lateComplete = await completeAs(harness, workerExec, 'late completion after fenced stop: RAW_SENTINEL_SHOULD_NOT_APPEAR')
    assert.equal(lateComplete.ok, false, lateComplete.output)
    assert.equal(lateComplete.fields.code, 'invalid-transition')
    assert.equal(lateComplete.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(lateComplete.fields.details.quarantined, true)
    assert.equal(lateComplete.fields.details.attemptId, attempt.attemptId)
    let after = await harness.tower.load({ persist: false })
    fenced = after.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(fenced.state, 'fenced')
    assert.equal(fenced.terminalOutcome, 'unknown')
    assert.equal(after.missions[0].status, 'active', 'late completion did not mark the node completed')
    assert.equal(after.missions[0].completionReport, undefined)
    assert.deepEqual(after.missions[0].tasks, state.missions[0].tasks)
    assert.equal(JSON.stringify(after.reviews ?? []), before.reviews)
    assert.equal(JSON.stringify(after.plan.evidenceLog ?? []), before.evidenceLog, 'no authoritative evidence/review/acceptance/merge record was added')
    const quarantine = fenced.quarantine ?? []
    assert.equal(quarantine.length, 1)
    assert.equal(quarantine[0].kind, 'late-completion')
    assert.equal(quarantine[0].reportedOutcome, 'completed')
    assert.equal(quarantine[0].disposition, 'quarantined')
    assert.equal(quarantine[0].actor, row.name)
    assert.equal(quarantine[0].role, 'worker')
    assert.match(quarantine[0].requestDigest, /^[0-9a-f]{64}$/)
    assert.equal(JSON.stringify(quarantine).includes('RAW_SENTINEL_SHOULD_NOT_APPEAR'), false, 'quarantine never stores raw report/output bodies')
    assert.equal(JSON.stringify(fenced).includes('RAW_SENTINEL_SHOULD_NOT_APPEAR'), false)
    assert.equal(after.revision, before.revision + 1, 'the refusal wrote quarantine history only once')

    // A second identical late report does not duplicate quarantine history.
    const repeatLate = await completeAs(harness, workerExec, 'late completion after fenced stop: RAW_SENTINEL_SHOULD_NOT_APPEAR')
    assert.equal(repeatLate.ok, false)
    after = await harness.tower.load({ persist: false })
    assert.equal(after.revision, before.revision + 1, 'identical late repeat appends no second quarantine record')
    assert.equal(after.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId).quarantine.length, 1)

    // Late test evidence from the fenced worker cannot enter the authoritative evidence ledger.
    await assert.rejects(
      () => harness.tower.recordTestRun({
        missionId: 'M1',
        source: { by: row.name, role: 'worker', agentId: row.agentId },
        receipt: { ok: true, status: 'passed', name: 'late-evidence', kind: 'tests', tests: [{ name: 'late.test.mjs', status: 'passed' }], count: 1 },
      }),
      (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-fenced',
    )
    after = await harness.tower.load({ persist: false })
    assert.equal(JSON.stringify(after.plan.evidenceLog ?? []), before.evidenceLog)
    assert.equal((after.missions[0].testRuns ?? []).length, 0)

    // Late output never makes the node mergeable or advances the scheduler.
    const merge = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merge.ok, false, merge.output)
    const tick = await harness.tick({ now: 50_000 })
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M1'), false, 'scheduler never advances a fenced node')
    after = await harness.tower.load({ persist: false })
    assert.equal(after.missions[0].status, 'active')
    assert.equal(after.missions[0].mergedAt, undefined)
    assert.deepEqual(after.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'terminating')
  })
})

test('#448 only the current owning unfenced attempt can commit: first write wins atomically, duplicate completion returns the same receipt with zero new writes, conflicting report quarantines only', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'First terminal write wins', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt, workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    const report = 'accepted completion report for #448'
    const first = await completeAs(harness, workerExec, report)
    assert.equal(first.ok, true, first.output)
    let state = await harness.tower.load({ persist: false })
    let completed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(state.missions[0].status, 'completed', 'node lifecycle committed with the terminal write')
    assert.equal(completed.state, 'terminal')
    assert.equal(completed.terminalOutcome, 'completed')
    assert.equal(typeof completed.terminalAt, 'number')
    assert.equal(completed.terminalReceipt.receiptId, 'plan-terminal-1')
    assert.equal(completed.terminalReceipt.attemptId, attempt.attemptId)
    assert.equal(completed.terminalReceipt.outcome, 'completed')
    assert.equal(completed.terminalReceipt.at, completed.terminalAt)
    assert.equal(completed.terminalReceipt.actor, row.name)
    assert.equal(completed.terminalReceipt.role, 'worker')
    assert.equal(completed.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(completed.terminalReceipt.planRevision, attempt.planRevision)
    assert.equal(completed.terminalReceipt.inputDigest, attempt.inputDigest)
    assert.ok(completed.terminalReceipt.evidenceRefs.includes('completion:M1'))
    assert.ok(completed.terminalReceipt.evidenceRefs.some((ref) => /^commits:\d+$/.test(ref)))
    assert.equal(first.fields.planAttemptReceipt, undefined, 'accepted completion keeps the historical response shape; the receipt is durable in the ledger and returned on idempotent repeats')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    const afterFirst = await evidenceState(harness)

    const duplicate = await completeAs(harness, workerExec, report)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.deepEqual(duplicate.fields.planAttemptReceipt, completed.terminalReceipt, 'duplicate returns the existing recorded receipt')
    assert.deepEqual(duplicate.fields.receipt, completed.terminalReceipt)
    assert.equal(duplicate.fields.commits, first.fields.commits)
    const afterDuplicate = await evidenceState(harness)
    assert.equal(afterDuplicate.revision, afterFirst.revision, 'duplicate accepted report writes no state')
    assert.equal(afterDuplicate.activityRows, afterFirst.activityRows, 'duplicate creates no second activity/audit row')
    assert.equal(afterDuplicate.evidenceLog, afterFirst.evidenceLog, 'duplicate adds no evidence')
    assert.equal(afterDuplicate.evidenceSeq, afterFirst.evidenceSeq)
    assert.equal(afterDuplicate.reports, afterFirst.reports, 'duplicate overwrites no completion report')
    assert.equal(afterDuplicate.reviews, afterFirst.reviews)
    assert.equal(afterDuplicate.state.plan.attemptLog.length, 1, 'duplicate creates no second attempt')

    const conflicting = await completeAs(harness, workerExec, 'a conflicting second completion report')
    assert.equal(conflicting.ok, false, conflicting.output)
    assert.equal(conflicting.fields.code, 'invalid-transition')
    assert.equal(conflicting.fields.details.reason, 'plan-attempt-terminal')
    assert.equal(conflicting.fields.details.quarantined, true)
    state = await harness.tower.load({ persist: false })
    completed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(state.revision, afterFirst.revision + 1, 'conflict wrote immutable quarantine history only')
    assert.equal(completed.terminalOutcome, 'completed', 'the first terminal outcome is immutable')
    assert.equal(completed.terminalAt, afterFirst.state.plan.attemptLog[0].terminalAt)
    assert.deepEqual(completed.terminalReceipt, afterFirst.state.plan.attemptLog[0].terminalReceipt)
    assert.equal(state.missions[0].completionReport.report, report, 'conflicting report never overwrites the accepted report')
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), afterFirst.evidenceLog)
    assert.equal(JSON.stringify(state.reviews ?? []), afterFirst.reviews)
    assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0).length, afterFirst.activityRows, 'quarantine emits no activity action')
    const quarantine = completed.quarantine ?? []
    assert.equal(quarantine.length, 1)
    assert.equal(quarantine[0].kind, 'conflicting-terminal')
    assert.equal(quarantine[0].reportedOutcome, 'completed')
    assert.equal(quarantine[0].disposition, 'quarantined')
    assert.equal(JSON.stringify(quarantine).includes('a conflicting second completion report'), false)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 a replaced (newer same-role) attempt submission is stale/non-owning: rejected and quarantined on the old attempt, never mutating the live successor', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Replaced attempt build', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const task = await markTaskDone(harness, first.workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    const accepted = await completeAs(harness, first.workerExec, 'first attempt done')
    assert.equal(accepted.ok, true, accepted.output)
    // Accepted future revision supplies fresh work; a new explicit manual spawn owns a new attempt.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'retask', missionId: 'M1', tasks: ['a', 'fresh successor work'] }], note: 'new work for successor attempt' })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    await editState(harness.tower, (draft) => {
      // The first worker's turn is over; mark its roster row inactive so the
      // explicit successor spawn is not refused as a duplicate live worker.
      draft.missions[0].status = 'paused'
      draft.roster.find((entry) => entry.agentId === first.row.agentId).state = 'inactive'
    })
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    harness.subagents.setHold(true)
    const second = await callFacade(harness.tools, 'tower.agent.spawn({ missionId: "M1", reason: "explicit successor attempt" })', harness.exec)
    assert.equal(second.ok, true, second.output)
    let state = await harness.tower.load({ persist: false })
    const attempts = state.plan.attemptLog
    assert.equal(attempts.length, 2)
    assert.notEqual(attempts[0].attemptId, attempts[1].attemptId)
    assert.equal(attempts[1].state, 'active')
    assert.equal(attempts[0].terminalOutcome, 'completed')
    const secondRow = workerRow(state, 'M1')
    assert.equal(secondRow.agentId, attempts[1].runtimeRefs.agentId)
    const before = await evidenceState(harness)

    // The old worker row still names attempt 1: its repeated completion is stale.
    const stale = await completeAs(harness, first.workerExec, 'first attempt done')
    assert.equal(stale.ok, false, stale.output)
    assert.equal(stale.fields.code, 'invalid-transition')
    assert.equal(stale.fields.details.reason, 'plan-attempt-stale', JSON.stringify(stale.fields))
    assert.equal(stale.fields.details.quarantined, true)
    state = await harness.tower.load({ persist: false })
    const oldNow = state.plan.attemptLog[0]
    const newNow = state.plan.attemptLog[1]
    assert.equal(oldNow.state, 'terminal')
    assert.equal(oldNow.terminalOutcome, 'completed')
    assert.equal(oldNow.quarantine.length, 1)
    assert.equal(oldNow.quarantine[0].kind, 'stale-or-non-owning')
    assert.equal(newNow.state, 'active', 'live successor attempt is untouched')
    assert.equal(newNow.quarantine, undefined)
    assert.equal(state.missions[0].completionReport.report, before.state.missions[0].completionReport.report)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), before.evidenceLog)
    assert.equal(state.revision, before.revision + 1, 'stale submission wrote quarantine on the old attempt only')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    // The successor still owns mutation rights and is not disturbed by the stale report.
    const successorTask = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "fresh successor work" })', execForAgent(harness, secondRow.agentId))
    assert.equal(successorTask.ok, true, successorTask.output)
  })
})

test('#448 accepted manual completion atomically releases manual ownership and returns the node to normal scheduler gates; paused completion records the return but waits for resume', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Manual completion returns to scheduler', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt, workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    // Pausing the campaign never fences/cancels the live attempt.
    const paused = await callFacade(harness.tools, 'tower.mission.pauseScheduler({ reason: "campaign pause is scheduling-only" })', harness.exec)
    assert.equal(paused.ok, true, paused.output)
    let state = await harness.tower.load({ persist: false })
    const live = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(live.state, 'active', 'pause does not fence')
    assert.equal(live.fence, undefined)
    assert.equal(harness.subagents.state.interrupts.length, 0, 'pause never emits Host cancellation')
    assert.equal(state.scheduler.workflow.status, 'paused')

    const completed = await completeAs(harness, workerExec, 'manual attempt completed while campaign paused')
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: false })
    const settled = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(settled.state, 'terminal')
    assert.equal(settled.terminalOutcome, 'completed')
    assert.equal(settled.owner, 'scheduler', 'manual ownership released in the same transaction as accepted completion')
    assert.equal(settled.source, 'manual', 'origin history is retained')
    assert.equal(settled.ownershipHistory.at(-1).action, 'release')
    assert.equal(settled.ownershipHistory.at(-1).previousOwner, 'manual')
    assert.equal(settled.ownershipHistory.at(-1).owner, 'scheduler')
    assert.equal(settled.ownershipHistory.at(-1).actor, 'scheduler')
    assert.equal(settled.ownershipHistory.at(-1).at, settled.terminalAt)
    assert.equal(settled.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(settled.terminalReceipt.actor, row.name)
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false, 'paused campaign has no automatic advancement yet')
    assert.deepEqual((await harness.tick({ now: 80_000 })).actions, [], 'durable ownership return waits for resume')

    const resumed = await callFacade(harness.tools, 'tower.mission.resumeScheduler({ note: "resume normal gates after manual completion" })', harness.exec)
    assert.equal(resumed.ok, true, resumed.output)
    const tick = await harness.tick({ now: 81_000 })
    assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'], 'the scheduler resumes with ordinary review gate, never a lighter merge path')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'completed', 'ordinary gates still require a clean review before merge')
    assert.equal(state.missions[0].mergedAt, undefined)
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(state.plan.attemptLog[1].role, 'reviewer')
    assert.equal(state.plan.attemptLog[1].owner, 'scheduler')
    const merge = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merge.ok, false, 'merge is still refused before clean review/acceptance gates')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 failed manual attempt stays owned and parked; scheduler never auto-retries and surfaces manual-attempt-held attention', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Failed manual attempt hold', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt } = await spawnManual(harness, { hold: false })
    await waitFor(async () => (await harness.tower.load({ persist: false })).plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)?.state === 'terminal', { label: 'manual attempt failed terminal' })
    let state = await harness.tower.load({ persist: false })
    const failed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(failed.terminalOutcome, 'failed')
    assert.equal(failed.owner, 'manual', 'a failed manual attempt stays visibly owned')
    assert.equal(failed.ownershipHistory.some((action) => action.action === 'release'), false, 'failure never auto-releases ownership')
    assert.equal(failed.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(failed.terminalReceipt.outcome, 'failed')
    assert.notEqual(state.missions[0].status, 'completed')
    assert.notEqual(state.missions[0].status, 'merged')
    assert.notEqual(state.missions[0].status, 'planned', 'failure never reopens the node as fresh automatic supply')
    assert.equal(state.plan.attemptLog.length, 1, 'no automatic retry attempt was created')
    assert.equal(row.name.length > 0, true)
    const tick = await harness.tick({ now: 200_000 })
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M1'), false, 'scheduler performs no automatic retry/review/merge for a failed manual attempt')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'ticks created no retry attempt')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'manual-attempt-held')
    assert.ok((state.events ?? []).some((entry) => entry.type === 'scheduler.attention' && String(JSON.stringify(entry)).includes('manual-attempt-held')), 'durable scheduler attention names the parked manual ownership')
    assert.notEqual(state.missions[0].status, 'completed')
    assert.notEqual(state.missions[0].status, 'merged')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 interrupted manual attempt settles owned/parked with no auto-retry; only an unfenced active owner may record that interruption and it creates no quiescent duplicate receipt', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Interrupted manual hold', scope: ['src/a.js'], tasks: ['a'] }])
    const { row, attempt } = await spawnManual(harness)
    // An unfenced operational interruption observation (Host-boundary writer);
    // the explicit tower interrupt path fences instead and never terminalizes.
    const interruptedRow = await harness.tower.recordInterrupt({ name: row.name, reason: 'Host reported the turn interrupted before any fence' })
    assert.equal(interruptedRow.state, 'interrupted')
    let state = await harness.tower.load({ persist: false })
    const interrupted = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(interrupted.state, 'terminal')
    assert.equal(interrupted.terminalOutcome, 'interrupted')
    assert.equal(interrupted.terminalAt, interrupted.terminalReceipt.at)
    assert.equal(interrupted.terminalReceipt.actor, row.name)
    assert.equal(interrupted.terminalReceipt.role, 'worker')
    assert.equal(interrupted.owner, 'manual', 'an interrupted manual attempt stays manually owned')
    assert.equal(interrupted.ownershipHistory.some((action) => action.action === 'release'), false)
    assert.notEqual(state.missions[0].status, 'completed')
    assert.notEqual(state.missions[0].status, 'merged')
    assert.equal(liveWorkerCapacityUsage(state), 0, 'terminal interruption releases the shared slot but not manual ownership')
    const tick = await harness.tick({ now: 210_000 })
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M1'), false, 'no automatic retry starts')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'manual-attempt-held')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 worker/reviewer cannot fence themselves; scheduler-owned normal completion remains owned by the scheduler with no release action and ordinary review gate follows', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Scheduler owned normal completion', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const firstTick = await harness.tick({ now: 1000 })
    assert.deepEqual(firstTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-worker'])
    let state = await harness.tower.load({ persist: false })
    const scheduled = state.plan.attemptLog[0]
    const row = workerRow(state, 'M1')
    assert.equal(scheduled.owner, 'scheduler')
    const workerExec = execForAgent(harness, row.agentId)
    // Workers cannot invoke the tower-only fenced stop.
    const workerFence = await facadeRejects(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason: 'worker tries to fence itself' })})`, workerExec)
    assert.equal(workerFence.ok, false)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog[0].state, 'active', 'unauthorized worker request did not fence the attempt')
    assert.equal(harness.subagents.state.interrupts.length, 0)

    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    const completed = await completeAs(harness, workerExec, 'scheduler-owned worker completed normally')
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: false })
    const settled = state.plan.attemptLog[0]
    assert.equal(settled.state, 'terminal')
    assert.equal(settled.terminalOutcome, 'completed')
    assert.equal(settled.owner, 'scheduler')
    assert.equal(settled.ownershipHistory.length, 1, 'scheduler completion appends no release action')
    assert.equal(settled.ownershipHistory[0].action, 'acquire')
    assert.equal(settled.terminalReceipt.ownerAtTerminal, 'scheduler')
    assert.equal(settled.terminalReceipt.actor, row.name)
    assert.equal(settled.terminalReceipt.role, 'worker')
    assert.equal(state.missions[0].status, 'completed')
    const nextTick = await harness.tick({ now: 2000 })
    assert.deepEqual(nextTick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog[1].role, 'reviewer')
    assert.equal(state.plan.attemptLog[1].owner, 'scheduler')
    assert.equal(state.missions[0].mergedAt, undefined, 'autoMerge still waits for the clean review')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 reviewer verdicts arbitrate first-wins: identical verdict returns the same receipt with no new audit/evidence; conflicting verdict quarantines only', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Reviewer terminal arbitration', scope: ['src/a.js'], tasks: ['a'] }])
    const { workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    const completed = await completeAs(harness, workerExec, 'manual completion for reviewer arbitration')
    assert.equal(completed.ok, true, completed.output)
    const tick = await harness.tick({ now: 5200 })
    assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'])
    let state = await harness.tower.load({ persist: false })
    const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer')
    assert.equal(reviewerAttempt.state, 'active')
    const reviewerRow = state.roster.find((entry) => entry.agentId === reviewerAttempt.runtimeRefs.agentId)
    assert.ok(reviewerRow, 'reviewer row exists for the scheduler attempt')
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)
    const verdict = { missionId: 'M1', status: 'clean', merge: 'merge', findings: [], checks: [], decision: 'verified the scoped change' }
    const first = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, reviewerExec)
    assert.equal(first.ok, true, first.output)
    state = await harness.tower.load({ persist: false })
    const reviewed = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)
    assert.equal(reviewed.state, 'terminal')
    assert.equal(reviewed.terminalOutcome, 'completed')
    assert.equal(reviewed.terminalReceipt.actor, reviewerRow.name)
    assert.equal(reviewed.terminalReceipt.role, 'reviewer')
    assert.equal(reviewed.terminalReceipt.ownerAtTerminal, 'scheduler')
    assert.ok(reviewed.terminalReceipt.evidenceRefs.some((ref) => ref.startsWith('review:')))
    assert.equal(first.fields.planAttemptReceipt.receiptId, reviewed.terminalReceipt.receiptId)
    assert.equal(state.reviews.length, 1)
    const reviewId = state.reviews[0].id
    assert.equal(state.reviews[0].reviewerAttemptId, reviewerAttempt.attemptId)
    assert.equal((state.plan.evidenceLog ?? []).filter((entry) => entry.kind === 'review-verdict').length, 1)
    const afterFirst = await evidenceState(harness)

    const duplicate = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, reviewerExec)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.planAttemptReceipt.receiptId, reviewed.terminalReceipt.receiptId)
    assert.equal(duplicate.fields.review.id, reviewId)
    const afterDuplicate = await evidenceState(harness)
    assert.equal(afterDuplicate.revision, afterFirst.revision, 'duplicate reviewer verdict writes nothing')
    assert.equal(afterDuplicate.activityRows, afterFirst.activityRows, 'duplicate emits no second audit/activity row')
    assert.equal(afterDuplicate.evidenceLog, afterFirst.evidenceLog, 'duplicate adds no evidence/verdict record')
    assert.equal(afterDuplicate.evidenceSeq, afterFirst.evidenceSeq)
    assert.equal(afterDuplicate.reviews, afterFirst.reviews, 'duplicate appends no second review row')
    assert.equal(afterDuplicate.state.plan.attemptLog.length, 2)

    const conflicting = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify({ ...verdict, merge: 'hold', decision: 'later conflicting verdict' })})`, reviewerExec)
    assert.equal(conflicting.ok, false, conflicting.output)
    assert.equal(conflicting.fields.code, 'invalid-transition')
    assert.equal(conflicting.fields.details.reason, 'plan-attempt-terminal')
    assert.equal(conflicting.fields.details.quarantined, true)
    state = await harness.tower.load({ persist: false })
    const afterConflict = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)
    assert.equal(state.revision, afterFirst.revision + 1, 'conflicting verdict wrote immutable quarantine only')
    assert.equal(afterConflict.terminalOutcome, 'completed')
    assert.deepEqual(afterConflict.terminalReceipt, afterFirst.state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).terminalReceipt)
    assert.equal(JSON.stringify(state.reviews), afterFirst.reviews, 'conflicting verdict never changes accepted review')
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), afterFirst.evidenceLog)
    assert.equal(state.reviews.length, 1)
    assert.equal(state.reviews[0].id, reviewId)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(afterConflict.quarantine.length, 1)
    assert.equal(afterConflict.quarantine[0].kind, 'conflicting-terminal')
    assert.equal(afterConflict.quarantine[0].role, 'reviewer')
    assert.equal(JSON.stringify(afterConflict.quarantine).includes('later conflicting verdict'), false)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 a fenced reviewer attempt cannot bind a late verdict to review acceptance, evidence or merge eligibility', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Fenced reviewer build', scope: ['src/a.js'], tasks: ['a'] }])
    const { workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    const completed = await completeAs(harness, workerExec, 'completed before reviewer fence scenario')
    assert.equal(completed.ok, true, completed.output)
    const tick = await harness.tick({ now: 6200 })
    assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'])
    let state = await harness.tower.load({ persist: false })
    const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer')
    const reviewerRow = state.roster.find((entry) => entry.agentId === reviewerAttempt.runtimeRefs.agentId)
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)
    // Reviewers cannot invoke the tower-only fenced stop either.
    const selfFence = await facadeRejects(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: reviewerRow.name, reason: 'reviewer tries to self-write' })})`, reviewerExec)
    assert.equal(selfFence.ok, false)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).state, 'active')

    const stopped = await interruptAsTower(harness, reviewerRow, 'operator stops the reviewer')
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.fields.fenced, true)
    const before = await evidenceState(harness)
    const late = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify({ missionId: 'M1', status: 'clean', merge: 'merge', findings: [], checks: [], decision: 'late clean verdict from fenced reviewer' })})`, reviewerExec)
    assert.equal(late.ok, false, late.output)
    assert.equal(late.fields.code, 'invalid-transition')
    assert.equal(late.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(late.fields.details.quarantined, true)
    state = await harness.tower.load({ persist: false })
    const fencedReviewer = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)
    assert.equal(fencedReviewer.state, 'fenced')
    assert.equal(fencedReviewer.terminalOutcome, 'unknown')
    assert.equal(fencedReviewer.quarantine.length >= 1, true)
    assert.equal(fencedReviewer.quarantine.some((entry) => entry.kind === 'late-review-verdict' && entry.role === 'reviewer'), true)
    assert.equal(state.revision, before.revision + 1, 'late verdict wrote quarantine history only')
    assert.equal(JSON.stringify(state.reviews ?? []), before.reviews, 'no review row was accepted from the fenced reviewer')
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), before.evidenceLog, 'no review-verdict or other authoritative evidence was added')
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].mergedAt, undefined)
    const merge = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merge.ok, false, merge.output)
    const nextTick = await harness.tick({ now: 6300 })
    assert.equal(nextTick.actions.some((entry) => entry.missionId === 'M1'), false, 'fenced reviewer blocks scheduler advancement/merge')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions[0].mergedAt, undefined)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 rework F367-1 accepted survey completion carrying result retries identically in sync mode with the recorded receipt and zero writes', async () => {
  await withHarness(CONFIG, async (harness) => {
    harness.services.agentPresets.list = async () => ['tower-worker', 'tower-reviewer', 'tower-survey', 'tower-survey-sandbox'].map((id) => ({ id }))
    await planMissions(harness, [{ title: 'Survey completion retry sync', kind: 'survey', tasks: ['read the sources'] }])
    const { attempt, workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    const payload = { missionId: 'M1', report: 'survey done', result: { notes: 'found sources', paths: ['src/a.js'] }, checks: [], async: false }
    const first = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify(payload)})`, workerExec)
    assert.equal(first.ok, true, first.output)
    let state = await harness.tower.load({ persist: false })
    let completed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(state.missions[0].kind, 'survey')
    assert.equal(state.missions[0].status, 'completed')
    assert.deepEqual(state.missions[0].result, { notes: 'found sources', paths: ['src/a.js'] })
    assert.equal(completed.state, 'terminal')
    assert.equal(completed.terminalOutcome, 'completed')
    assert.equal(completed.quarantine, undefined)
    const afterFirst = await evidenceState(harness)

    const retry = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify(payload)})`, workerExec)
    assert.equal(retry.ok, true, retry.output)
    assert.equal(retry.fields.duplicate, true, 'identical survey completion with result is a duplicate, not a conflict')
    assert.deepEqual(retry.fields.planAttemptReceipt, completed.terminalReceipt, 'duplicate returns the recorded terminal receipt')
    assert.deepEqual(retry.fields.receipt, completed.terminalReceipt)
    assert.equal(retry.fields.commits, first.fields.commits)
    const afterRetry = await evidenceState(harness)
    state = afterRetry.state
    completed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(afterRetry.revision, afterFirst.revision, 'duplicate survey completion writes no state/revision')
    assert.equal(afterRetry.activityRows, afterFirst.activityRows, 'duplicate creates no second activity/audit row')
    assert.equal(afterRetry.evidenceLog, afterFirst.evidenceLog, 'duplicate adds no evidence')
    assert.equal(afterRetry.reports, afterFirst.reports)
    assert.equal(state.plan.attemptLog.length, 1, 'duplicate creates no second attempt')
    assert.equal(completed.quarantine, undefined, 'identical survey retry appends no conflicting-terminal quarantine')
    assert.deepEqual(state.missions[0].result, { notes: 'found sources', paths: ['src/a.js'] }, 'accepted survey result is unchanged')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 rework F367-1 accepted survey completion carrying result retries identically in async mode with the recorded receipt and no job, quarantine, evidence or revision change', async () => {
  await withHarness(CONFIG, async (harness) => {
    harness.services.agentPresets.list = async () => ['tower-worker', 'tower-reviewer', 'tower-survey', 'tower-survey-sandbox'].map((id) => ({ id }))
    await planMissions(harness, [{ title: 'Survey completion retry async', kind: 'survey', tasks: ['read the sources'] }])
    const { attempt, workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    const payload = { missionId: 'M1', report: 'survey done', result: { notes: 'found sources', paths: ['src/a.js'] }, checks: [], async: true }
    const accepted = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify(payload)})`, workerExec)
    assert.equal(accepted.ok, true, accepted.output)
    const readActivity = () => (fs.existsSync(harness.tower.paths.activity) ? fs.readFileSync(harness.tower.paths.activity, 'utf8') : '')
    const settled = await waitFor(async () => {
      const state = await harness.tower.load({ persist: false })
      const job = (state.jobs ?? []).find((entry) => entry && entry.kind === 'complete' && entry.missionId === 'M1')
      if (!job || !['completed', 'failed', 'cancelled'].includes(job.status)) return null
      // The background job settles its row/notice, then appends its durable
      // activity line and marks notification in follow-up writes; wait until
      // those first-completion bookkeeping writes are quiet before snapshotting.
      const activity = readActivity()
      if (!activity.includes(`${job.id} ${job.kind} ${job.missionId} settled as ${job.status}`)) return null
      const before = JSON.stringify({ revision: state.revision, notifiedAt: job.notifiedAt ?? null, activity: activity.length })
      await new Promise((resolve) => setTimeout(resolve, 80))
      const quiet = await harness.tower.load({ persist: false })
      const quietJob = (quiet.jobs ?? []).find((entry) => entry && entry.id === job.id)
      const after = JSON.stringify({ revision: quiet.revision, notifiedAt: quietJob?.notifiedAt ?? null, activity: readActivity().length })
      return before === after ? { state: quiet, job: quietJob } : null
    }, { label: 'async survey completion job settles and quiesces' })
    assert.equal(settled.job.status, 'completed', JSON.stringify(settled.job))
    let state = settled.state
    let completed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(state.missions[0].kind, 'survey')
    assert.equal(state.missions[0].status, 'completed')
    assert.deepEqual(state.missions[0].result, { notes: 'found sources', paths: ['src/a.js'] })
    assert.equal(completed.state, 'terminal')
    assert.equal(completed.terminalOutcome, 'completed')
    assert.equal(completed.quarantine, undefined)
    const afterFirst = await evidenceState(harness)
    const jobsAfterFirst = afterFirst.state.jobs.length

    const retry = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify(payload)})`, workerExec)
    assert.equal(retry.ok, true, retry.output)
    assert.equal(retry.fields.duplicate, true, 'identical async survey admission returns the duplicate receipt')
    assert.deepEqual(retry.fields.planAttemptReceipt, completed.terminalReceipt, 'duplicate returns the recorded terminal receipt')
    assert.deepEqual(retry.fields.receipt, completed.terminalReceipt)
    const afterRetry = await evidenceState(harness)
    state = afterRetry.state
    completed = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(afterRetry.revision, afterFirst.revision, 'duplicate async survey completion writes no state/revision')
    assert.equal(afterRetry.activityRows, afterFirst.activityRows, 'duplicate creates no second activity/audit row')
    assert.equal(afterRetry.evidenceLog, afterFirst.evidenceLog, 'duplicate adds no evidence')
    assert.equal(afterRetry.reports, afterFirst.reports)
    assert.equal(state.jobs.length, jobsAfterFirst, 'duplicate async admission creates no second job row')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(completed.quarantine, undefined, 'identical async survey retry appends no conflicting-terminal quarantine')
    assert.deepEqual(state.missions[0].result, { notes: 'found sources', paths: ['src/a.js'] })
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#448 rework F367-2 a non-clean reviewer verdict with a new finding retries identically raw and with the assigned id: same receipt/review and zero writes; different or bogus submissions still refuse', async () => {
  await withHarness(GATED_CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Reviewer non-clean terminal retry', scope: ['src/a.js'], tasks: ['a'] }])
    const { workerExec } = await spawnManual(harness)
    const task = await markTaskDone(harness, workerExec)
    assert.equal(task.ok, true, task.output)
    await commitWork(harness)
    const completed = await completeAs(harness, workerExec, 'manual completion for non-clean reviewer retry')
    assert.equal(completed.ok, true, completed.output)
    const tick = await harness.tick({ now: 7200 })
    assert.deepEqual(tick.actions.map((entry) => `${entry.missionId}:${entry.kind}`), ['M1:spawn-reviewer'])
    let state = await harness.tower.load({ persist: false })
    const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'reviewer')
    const reviewerRow = state.roster.find((entry) => entry.agentId === reviewerAttempt.runtimeRefs.agentId)
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)
    const verdict = {
      missionId: 'M1',
      status: 'p1-1items',
      merge: 'hold',
      findings: [{ severity: 'p1', file: 'src/a.js', line: 1, requirement: 'must be fixed', status: 'open' }],
      checks: [],
      decision: 'found one issue',
    }
    const first = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, reviewerExec)
    assert.equal(first.ok, true, first.output)
    state = await harness.tower.load({ persist: false })
    const reviewed = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)
    assert.equal(reviewed.state, 'terminal')
    assert.equal(reviewed.terminalOutcome, 'completed')
    assert.equal(state.reviews.length, 1)
    const review = state.reviews[0]
    assert.equal(review.status, 'p1-1items')
    assert.equal(review.findings.length, 1)
    assert.equal(review.findings[0].id, 'F1-1', 'Tower assigned the finding id on acceptance')
    assert.equal(state.missions[0].status, 'active', 'a non-clean verdict returned the mission to active')
    assert.equal(first.fields.planAttemptReceipt.receiptId, reviewed.terminalReceipt.receiptId)
    const afterFirst = await evidenceState(harness)
    const quarantineAfterFirst = JSON.stringify(reviewed.quarantine ?? null)

    const rawRetry = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, reviewerExec)
    assert.equal(rawRetry.ok, true, rawRetry.output)
    assert.equal(rawRetry.fields.duplicate, true, 'raw identical retry without the assigned id is a duplicate')
    assert.deepEqual(rawRetry.fields.planAttemptReceipt, reviewed.terminalReceipt, 'duplicate returns the recorded reviewer receipt')
    assert.deepEqual(rawRetry.fields.receipt, reviewed.terminalReceipt)
    assert.deepEqual(rawRetry.fields.review, review, 'duplicate returns the recorded review row')
    assert.equal(rawRetry.fields.appended, false)
    const afterRaw = await evidenceState(harness)
    assert.equal(afterRaw.revision, afterFirst.revision, 'raw duplicate verdict writes no state/revision')
    assert.equal(afterRaw.activityRows, afterFirst.activityRows, 'raw duplicate emits no second audit/activity row')
    assert.equal(afterRaw.evidenceLog, afterFirst.evidenceLog, 'raw duplicate adds no evidence/verdict record')
    assert.equal(afterRaw.evidenceSeq, afterFirst.evidenceSeq)
    assert.equal(afterRaw.reviews, afterFirst.reviews, 'raw duplicate appends no second review row')
    assert.equal(afterRaw.state.plan.attemptLog.length, 2)
    assert.equal(JSON.stringify(afterRaw.state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).quarantine ?? null), quarantineAfterFirst, 'raw duplicate adds no quarantine')

    const echoed = { ...verdict, findings: [{ ...review.findings[0] }] }
    assert.equal(echoed.findings[0].id, 'F1-1')
    const echoRetry = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(echoed)})`, reviewerExec)
    assert.equal(echoRetry.ok, true, echoRetry.output)
    assert.equal(echoRetry.fields.duplicate, true, 'retry echoing the assigned finding id is a duplicate')
    assert.deepEqual(echoRetry.fields.planAttemptReceipt, reviewed.terminalReceipt)
    assert.deepEqual(echoRetry.fields.receipt, reviewed.terminalReceipt)
    assert.deepEqual(echoRetry.fields.review, review)
    const afterEcho = await evidenceState(harness)
    assert.equal(afterEcho.revision, afterFirst.revision, 'echoed-id duplicate writes no state/revision')
    assert.equal(afterEcho.activityRows, afterFirst.activityRows)
    assert.equal(afterEcho.evidenceLog, afterFirst.evidenceLog)
    assert.equal(afterEcho.reviews, afterFirst.reviews)
    assert.equal(JSON.stringify(afterEcho.state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId).quarantine ?? null), quarantineAfterFirst)

    // Validation is not bypassed for genuinely different submissions: an id
    // that was never assigned is still refused, and a conflicting verdict on
    // the terminal reviewer attempt is still refused and quarantined only.
    const bogus = { ...verdict, findings: [{ ...review.findings[0], id: 'F1-99' }] }
    const bogusRetry = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(bogus)})`, reviewerExec)
    assert.equal(bogusRetry.ok, false, bogusRetry.output)
    assert.equal(bogusRetry.fields.code, 'invalid-argument')
    assert.match(String(bogusRetry.output), /never assigned/)
    const afterBogus = await evidenceState(harness)
    assert.equal(afterBogus.revision, afterFirst.revision, 'refused bogus id writes nothing')
    assert.equal(afterBogus.reviews, afterFirst.reviews)
    assert.equal(afterBogus.evidenceLog, afterFirst.evidenceLog)

    const conflicting = { ...verdict, findings: [{ ...review.findings[0] }], decision: 'a genuinely different second verdict' }
    const conflict = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(conflicting)})`, reviewerExec)
    assert.equal(conflict.ok, false, conflict.output)
    assert.equal(conflict.fields.code, 'invalid-transition')
    assert.equal(conflict.fields.details.reason, 'plan-attempt-terminal')
    assert.equal(conflict.fields.details.quarantined, true)
    state = await harness.tower.load({ persist: false })
    const afterConflict = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerAttempt.attemptId)
    assert.equal(state.revision, afterFirst.revision + 1, 'conflict wrote immutable quarantine history only')
    assert.equal(afterConflict.terminalOutcome, 'completed')
    assert.deepEqual(afterConflict.terminalReceipt, reviewed.terminalReceipt)
    assert.equal(afterConflict.quarantine.length, 1)
    assert.equal(afterConflict.quarantine[0].kind, 'conflicting-terminal')
    assert.equal(JSON.stringify(state.reviews), afterFirst.reviews)
    assert.equal(JSON.stringify(state.plan.evidenceLog ?? []), afterFirst.evidenceLog)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})
