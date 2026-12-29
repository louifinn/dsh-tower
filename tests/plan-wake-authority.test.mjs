// M368 / #449 / R487 F368-1: a fenced plan identity is never woken again.
//
// Real temporary Git repository, real public facade, real Host job runtime and
// real automatic-event flush. The only fakes are the Host services (catalog,
// activations, live agent registry) and the worktree test's release gate.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-wake-authority-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, workerRow, git, waitFor } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { runtimeState } = await import('../host/tool-runtime.js')
const { Tower } = await import('../host/tower.js')
const { recordQuestionAnswer } = await import('../host/human-answer-events.js')
const { flushAutomaticEventWakes } = await import('../host/auto-event-wake.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 3 } }

/** Real temp Git repository + public facade + controllable fake Host services. */
async function withHarness(fn) {
  const harness = await makeTransferHarness(CONFIG)
  const previousClock = runtimeState.deps?.clock
  try {
    return await fn(harness)
  } finally {
    if (runtimeState.deps && previousClock) runtimeState.deps.clock = previousClock
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

/** A live Host agent double recording every automatic-event handoff it receives. */
function spyAgent(id, status) {
  const calls = []
  return {
    id,
    status,
    calls,
    followup(message) { calls.push({ delivery: 'followup', message }) },
    steer(message) { calls.push({ delivery: 'steer', message }) },
  }
}

async function spawnManual(harness, reason = 'manual attempt for wake authority') {
  harness.subagents.setHold(true)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason })})`, harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const row = workerRow(state, 'M1')
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(row && attempt, 'manual spawn registered a durable attempt and roster row')
  assert.equal(attempt.state, 'active')
  assert.equal(attempt.runtimeRefs.agentId, row.agentId)
  return { spawned, row, attempt, workerExec: execForAgent(harness, row.agentId) }
}

async function interruptAsTower(harness, row, reason) {
  try {
    return await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason })})`, harness.exec)
  } catch (error) {
    return { threw: true, message: String(error?.message ?? error), result: error?.result ?? null }
  }
}

async function confirmStop(harness, attemptId) {
  return callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId })})`, harness.exec)
}

async function replacementSpawn(harness, reason) {
  harness.subagents.setHold(true)
  return callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason })})`, harness.exec)
}

/** A deterministic worktree test: it cannot finish until the test releases its gate file. */
const GATED_TEST = [
  "import test from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import fs from 'node:fs'",
  "import path from 'node:path'",
  "import { fileURLToPath } from 'node:url'",
  "test('gated old-worker verify', async () => {",
  "  const release = path.join(path.dirname(fileURLToPath(import.meta.url)), '.tower-old-verify-release')",
  "  const deadline = Date.now() + 30000",
  "  while (!fs.existsSync(release)) {",
  "    if (Date.now() > deadline) throw new Error('the old verify gate was never released')",
  "    await new Promise((resolve) => setTimeout(resolve, 20))",
  "  }",
  "  assert.equal(1 + 1, 2)",
  "})",
  '',
].join('\n')

async function bounded(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function freshTower(harness) {
  return Tower.open(harness.repo, harness.tower.deps)
}

test('#449/R487 F368-1 old worker async verify -> fence -> confirmStop -> replacement -> old job settles: no followup/steer on the old identity, no old write, durable notice only', async () => {
  await withHarness(async (harness) => {
    await planMissions(harness, [{ title: 'Fenced identity wake containment', scope: ['src/a.js', 'tests/**'], tasks: ['a'] }])
    const first = await spawnManual(harness, 'old worker with an async verify job')
    const oldAttemptId = first.attempt.attemptId
    const oldAgentId = first.row.agentId
    const oldName = first.row.name
    let state = await harness.tower.load({ persist: false })
    const worktree = state.missions.find((mission) => mission.id === 'M1').worktree.path

    // The old worker has a real pending verify check in its worktree.
    fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'tests', 'gated-verify.test.mjs'), GATED_TEST)
    git(worktree, ['add', 'tests/gated-verify.test.mjs'])
    git(worktree, ['commit', '-m', '#449 old worker gated verify fixture'])
    const oldWorktreeHead = git(worktree, ['rev-parse', 'HEAD'])

    // The Host registry still holds the old idle/resumable agent. Without the
    // durable authority gate, settlement would call followup and resume it.
    const oldAgent = spyAgent(oldAgentId, 'idle')
    harness.liveAgents.set(oldAgentId, oldAgent)
    const runtime = runtimeState.jobsRuntime
    assert.ok(runtime && typeof runtime.waitForIdle === 'function')

    const accepted = await harness.tools.get('tower_verify').execute(
      { repoRoot: harness.repo, missionId: 'M1', checks: [{ kind: 'tests', files: ['tests/gated-verify.test.mjs'] }], async: true },
      first.workerExec,
    )
    assert.equal(accepted.accepted, true, JSON.stringify(accepted))
    const jobId = accepted.job.id
    await waitFor(async () => (await harness.tower.load({ persist: false })).jobs?.some((job) => job.id === jobId && job.status === 'running'), { label: 'old async verify job running' })
    state = await harness.tower.load({ persist: false })
    const runningJob = state.jobs.find((job) => job.id === jobId)
    assert.equal(runningJob.status, 'running')
    assert.equal(runningJob.agentId, oldAgentId)
    assert.equal(runningJob.agentName, oldName)

    // Fence while the old job is still gated. The Host stop transport times out,
    // leaving the roster row active and the old attempt durably fenced.
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const stopped = await interruptAsTower(harness, first.row, 'stop the old worker while its verify job is still running')
    assert.ok(stopped.threw === true || stopped.ok === false, `the timeout is surfaced truthfully: ${JSON.stringify(stopped)}`)
    state = await harness.tower.load({ persist: false })
    let oldAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    assert.equal(oldAttempt.state, 'fenced')
    assert.equal(oldAttempt.confirmedStop, undefined)
    assert.equal(workerRow(state, 'M1').state, 'active', 'the timed-out stop left the old roster row active')
    assert.equal(state.jobs.find((job) => job.id === jobId).status, 'running', 'the old job is still running when the fenced gate is exercised')
    assert.equal(oldAgent.calls.length, 0)

    // Fresh authoritative catalog evidence bound to the attempt confirms stop.
    harness.subagents.setActivity(oldAgentId, 'inactive')
    await new Promise((resolve) => setTimeout(resolve, 5))
    const confirmed = await confirmStop(harness, oldAttemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    assert.equal(confirmed.fields.confirmedStop.identity.agentId, oldAgentId)
    state = await harness.tower.load({ persist: false })
    oldAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    const oldConfirmedSnapshot = structuredClone(oldAttempt)

    // A fresh replacement attempt is now legal and gets a new runtime identity.
    const activationsBeforeReplace = harness.subagents.activations.length
    const replaced = await replacementSpawn(harness, 'fresh replacement while the old job is still running')
    assert.equal(replaced.ok, true, replaced.output)
    const newAttemptId = replaced.fields.planAttemptId
    assert.notEqual(newAttemptId, oldAttemptId)
    state = await harness.tower.load({ persist: false })
    const newAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId)
    assert.equal(newAttempt.state, 'active')
    const newAgentId = newAttempt.runtimeRefs.agentId
    assert.notEqual(newAgentId, oldAgentId, 'the replacement never reuses the confirmed-dead identity')
    const newRow = state.roster.find((row) => row.planAttemptId === newAttemptId)
    assert.equal(newRow.agentId, newAgentId)
    assert.equal(harness.subagents.activations.length, activationsBeforeReplace + 1, 'exactly one replacement Host launch')
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId), oldConfirmedSnapshot, 'the old confirmed attempt is immutable history after replacement')
    const beforeSettlement = structuredClone(state)
    const oldTestRuns = structuredClone(state.missions[0].testRuns ?? [])
    const oldEvidence = structuredClone(state.plan.evidenceLog ?? [])

    // The old idle agent is still present in the live registry. Release the
    // gated old verify job. It settles through the real job runtime: its late
    // receipt is refused (fenced attempt), the job fails truthfully, and the
    // job.settled automatic wake must not touch the old identity.
    assert.equal(harness.liveAgents.get(oldAgentId), oldAgent)
    fs.writeFileSync(path.join(worktree, 'tests', '.tower-old-verify-release'), 'release\n')
    await bounded(runtime.waitForIdle(), 30000, 'old worker verify job settlement')
    await new Promise((resolve) => setImmediate(resolve))

    state = await harness.tower.load({ persist: false })
    validateState(structuredClone(state))
    const settledJob = state.jobs.find((job) => job.id === jobId)
    assert.notEqual(settledJob.status, 'running', 'the old job settled')
    assert.equal(settledJob.status, 'failed', 'the fenced attempt cannot land its late verify receipt, so the old job fails truthfully')
    assert.equal(settledJob.error?.code, 'invalid-transition')
    assert.match(String(settledJob.error?.message ?? ''), /fenced/i)
    assert.equal(oldAgent.calls.length, 0, 'the late old job settlement caused no followup and no steer on the old identity')
    assert.equal(settledJob.notifiedAt, null, 'no wake attempt is marked for the authority-skipped old job')
    const jobEvent = state.events.find((event) => event.type === 'job.settled' && event.jobId === jobId)
    assert.ok(jobEvent, 'the job settlement event is durable')
    assert.equal(jobEvent.recipientAgentId, oldAgentId)
    assert.equal(jobEvent.wake, null, 'no followup/steer was attempted, so the old job event carries no wake marker')
    const jobNotice = state.messages.find((message) => message.id === settledJob.noticeId)
    assert.ok(jobNotice, 'the durable job notice remains for the inbox')
    assert.equal(jobNotice.to, oldName)

    // No old write: the failed old job left no authoritative evidence, task,
    // attempt, mission status or worktree change behind.
    assert.deepEqual(state.missions[0].testRuns ?? [], oldTestRuns)
    assert.deepEqual(state.plan.evidenceLog ?? [], oldEvidence)
    assert.deepEqual(state.missions[0].tasks, beforeSettlement.missions[0].tasks)
    assert.equal(state.missions[0].status, 'active')
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId), oldConfirmedSnapshot, 'the old attempt remains exactly the immutable fenced/confirmed record')
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId), beforeSettlement.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId), 'the replacement attempt is untouched by the old job')
    assert.deepEqual(state.roster.filter((row) => row.role === 'worker' && row.missionId === 'M1'), beforeSettlement.roster.filter((row) => row.role === 'worker' && row.missionId === 'M1'))
    assert.equal(git(worktree, ['rev-parse', 'HEAD']), oldWorktreeHead, 'the old verify job changed no real Git commit')
    assert.equal(fs.readFileSync(path.join(worktree, 'tests', 'gated-verify.test.mjs'), 'utf8'), GATED_TEST)
    assert.equal(runtime.errors.some((entry) => entry.phase === 'wake' || entry.phase === 'wake-mark'), false, 'no unexpected wake runtime errors')
  })
})

test('#449/R487 F368-1 direct human.answer auto-events are never steered or followed up to a fenced identity before or after replacement, while an unfenced live replacement owner is still woken', async () => {
  await withHarness(async (harness) => {
    await planMissions(harness, [{ title: 'Human answer wake containment', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness, 'old worker with a pending human.answer')
    const oldAttemptId = first.attempt.attemptId
    const oldAgentId = first.row.agentId
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const stopped = await interruptAsTower(harness, first.row, 'fence before the human.answer wake')
    assert.ok(stopped.threw === true || stopped.ok === false, `the timeout is surfaced truthfully: ${JSON.stringify(stopped)}`)

    // Unconfirmed fenced identity, still busy: human.answer must not steer it.
    const oldAgent = spyAgent(oldAgentId, 'running')
    harness.liveAgents.set(oldAgentId, oldAgent)
    let fresh = await freshTower(harness)
    const answered = await recordQuestionAnswer(harness.ctx, fresh, { agent: { id: oldAgentId }, turnSignal: new AbortController().signal }, { questionId: 'old-unconfirmed', answer: 'proceed', binding: 'fenced-old-unconfirmed', missionId: 'M1' })
    assert.equal(answered.created, true)
    assert.equal(answered.event.type, 'human.answer')
    assert.equal(answered.event.recipientAgentId, oldAgentId)
    assert.equal(oldAgent.calls.length, 0, 'a fenced identity receives no steer into its old turn')
    let state = await harness.tower.load({ persist: false })
    let eventRow = state.events.find((event) => event.id === answered.event.id)
    assert.equal(eventRow.wake, null, 'an authority-skipped wake writes no wake marker')
    assert.ok(state.messages.some((message) => message.id === answered.notice.id), 'the durable notice remains')
    validateState(structuredClone(state))

    // Fresh authoritative catalog evidence confirms stop, then a fresh
    // replacement attempt with a new runtime identity is allowed.
    harness.subagents.setActivity(oldAgentId, 'inactive')
    await new Promise((resolve) => setTimeout(resolve, 5))
    const confirmed = await confirmStop(harness, oldAttemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    const replaced = await replacementSpawn(harness, 'fresh replacement owns wake authority')
    assert.equal(replaced.ok, true, replaced.output)
    const newAttemptId = replaced.fields.planAttemptId
    assert.notEqual(newAttemptId, oldAttemptId)
    state = await harness.tower.load({ persist: false })
    const newAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId)
    assert.equal(newAttempt.state, 'active')
    const newAgentId = newAttempt.runtimeRefs.agentId
    assert.notEqual(newAgentId, oldAgentId)

    // The old identity is now idle/resumable and superseded by a live
    // replacement. A late human.answer addressed to it must still never
    // followup the old agent.
    oldAgent.status = 'idle'
    fresh = await freshTower(harness)
    const lateAnswered = await recordQuestionAnswer(harness.ctx, fresh, { agent: { id: oldAgentId }, turnSignal: new AbortController().signal }, { questionId: 'old-replaced', answer: 'late answer for the old identity', binding: 'fenced-old-replaced', missionId: 'M1' })
    assert.equal(lateAnswered.created, true)
    assert.equal(lateAnswered.event.recipientAgentId, oldAgentId)
    assert.equal(oldAgent.calls.length, 0, 'a superseded fenced identity is never followed up after replacement')
    state = await harness.tower.load({ persist: false })
    eventRow = state.events.find((event) => event.id === lateAnswered.event.id)
    assert.equal(eventRow.wake, null)
    assert.ok(state.messages.some((message) => message.id === lateAnswered.notice.id))
    validateState(structuredClone(state))

    // Control: the unfenced live replacement owner is still woken normally.
    const newAgent = spyAgent(newAgentId, 'idle')
    harness.liveAgents.set(newAgentId, newAgent)
    fresh = await freshTower(harness)
    const liveAnswered = await recordQuestionAnswer(harness.ctx, fresh, { agent: { id: newAgentId }, turnSignal: new AbortController().signal }, { questionId: 'replacement-live', answer: 'go ahead', binding: 'replacement-live', missionId: 'M1' })
    assert.equal(liveAnswered.created, true)
    assert.equal(newAgent.calls.length, 1, 'an unfenced live owner still receives its automatic wake')
    assert.equal(newAgent.calls[0].delivery, 'followup')
    assert.equal(oldAgent.calls.length, 0)
    state = await harness.tower.load({ persist: false })
    eventRow = state.events.find((event) => event.id === liveAnswered.event.id)
    assert.equal(eventRow.wake.attempted, true)
    assert.equal(eventRow.wake.delivery, 'followup')
    validateState(structuredClone(state))
  })
})

test('#449/R487 F368-1 automatic flush skips a direct non-job event addressed to a fenced identity and reports a truthful skipped outcome without touching Host', async () => {
  await withHarness(async (harness) => {
    await planMissions(harness, [{ title: 'Non-job automatic event containment', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness, 'old worker for a non-job automatic event')
    const oldAttemptId = first.attempt.attemptId
    const oldAgentId = first.row.agentId
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const stopped = await interruptAsTower(harness, first.row, 'fence before the non-job automatic event')
    assert.ok(stopped.threw === true || stopped.ok === false, `the timeout is surfaced truthfully: ${JSON.stringify(stopped)}`)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).state, 'fenced')

    // Build a valid, persisted non-job automatic event addressed to the fenced
    // worker. `human.answer` is the catalog's real pattern for an event whose
    // recipient is a worker session rather than the tower.
    const { appendAutomaticEventInState } = await import('../domain/automatic-events.js')
    const now = Date.now()
    const answered = await freshTower(harness).then((tower) => tower.withStateLock(async (_paths, held) => {
      const draftState = await tower.load()
      const appended = appendAutomaticEventInState(draftState, {
        type: 'human.answer',
        key: `human:non-job-direct:${oldAgentId}:${now}`,
        recipient: first.row.name,
        recipientAgentId: oldAgentId,
        missionId: 'M1',
        questionId: 'non-job-direct',
        answer: 'please continue from the old worker',
        summary: 'human answered non-job-direct: please continue from the old worker',
      }, now)
      draftState.revision += 1
      draftState.updatedAt = now
      validateState(draftState, tower.paths.state)
      await tower.writeState(draftState, held)
      return appended
    }))
    assert.equal(answered.created, true)
    assert.equal(answered.event.type, 'human.answer')

    const spy = spyAgent(oldAgentId, 'idle')
    const agents = new Map([[oldAgentId, spy]])
    const ctx = { get(name) { return name === 'agents' ? { get(id) { return agents.get(id) } } : undefined } }
    const outcomes = await flushAutomaticEventWakes(ctx, harness.tower, { events: [answered.event], now: () => now + 1 })
    assert.equal(outcomes.length, 1)
    assert.equal(outcomes[0].eventId, answered.event.id)
    assert.equal(outcomes[0].attempted, false)
    assert.equal(outcomes[0].delivery, 'skipped')
    assert.equal(outcomes[0].reason, 'plan-attempt-fenced')
    assert.equal(outcomes[0].attemptId, oldAttemptId)
    assert.equal(outcomes[0].confirmedStop, false)
    assert.equal(outcomes[0].stopStatus, 'terminating-unconfirmed')
    assert.equal(spy.calls.length, 0, 'the Host agent followup/steer was never invoked')
    assert.deepEqual(await flushAutomaticEventWakes(ctx, harness.tower, { events: [answered.event], now: () => now + 2 }), [], 'the per-instance latch prevents a stale duplicate flush from re-evaluating or waking')
    assert.equal(spy.calls.length, 0)
    state = await harness.tower.load({ persist: false })
    const storedEvent = state.events.find((event) => event.id === answered.event.id)
    assert.equal(storedEvent.wake, null, 'no marker is recorded for a skipped, never-attempted wake')
    assert.ok(state.messages.some((message) => message.id === answered.notice.id), 'the durable notice stays')
    validateState(structuredClone(state))

    // The pure authority helper is the same rule used by the flush seam.
    const { planWakeAuthorityRefusal } = await import('../domain/plan/confirmed-stop.js')
    assert.equal(typeof planWakeAuthorityRefusal, 'function')
    const refusal = planWakeAuthorityRefusal(state, oldAgentId)
    assert.ok(refusal)
    assert.equal(refusal.reason, 'plan-attempt-fenced')
    assert.equal(refusal.attemptId, oldAttemptId)
    assert.equal(refusal.confirmedStop, false)
    assert.equal(planWakeAuthorityRefusal(state, 'some-other-agent'), null, 'an unrelated unfenced identity is not refused')
    assert.equal(planWakeAuthorityRefusal(state, 'unknown'), null)
    assert.equal(planWakeAuthorityRefusal({}, oldAgentId), null)
  })
})

test('#449/R487 F368-1 unreadable or missing durable plan authority fails closed with no Host call and no marker', async () => {
  const spy = spyAgent('agent-a', 'idle')
  let lookups = 0
  const agents = { get(id) { lookups += 1; return id === 'agent-a' ? spy : undefined } }
  const ctx = { get(name) { return name === 'agents' ? agents : undefined } }
  const event = { id: 'evt-1', seq: 1, type: 'human.answer', key: 'human:q:worker-a:1', at: 1, recipient: 'worker-a', recipientAgentId: 'agent-a', noticeId: 'msg-1', wake: null }
  const brokenTower = { async load() { throw new Error('state file unreadable') }, pendingAutoEvents: [] }
  const outcomes = await flushAutomaticEventWakes(ctx, brokenTower, { events: [event], now: () => 2 })
  assert.deepEqual(outcomes, [{ eventId: 'evt-1', attempted: false, delivery: 'skipped', reason: 'plan-authority-unavailable' }])
  assert.equal(lookups, 0, 'the Host registry was not even looked up')
  assert.equal(spy.calls.length, 0)
  assert.deepEqual(await flushAutomaticEventWakes(ctx, brokenTower, { events: [event], now: () => 3 }), [], 'the fail-closed skip is latched like every other skip')
  const noLoader = { pendingAutoEvents: [] }
  const missing = await flushAutomaticEventWakes(ctx, noLoader, { events: [{ ...event, id: 'evt-2', seq: 2 }], now: () => 4 })
  assert.deepEqual(missing, [{ eventId: 'evt-2', attempted: false, delivery: 'skipped', reason: 'plan-authority-unavailable' }])
  assert.equal(lookups, 0)
  assert.equal(spy.calls.length, 0)
})
