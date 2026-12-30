// M369 / #450: explicit failure choices and release controls for manual plan
// ownership. Public tower_script facade over a real temporary Git repository
// and Tower instance with controllable Host and scheduler fakes; assertions
// check durable audit/ownership relations and what must remain unchanged.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-manual-choices-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects, script, workerRow, git, waitFor } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { runtimeState } = await import('../host/tool-runtime.js')
const { Tower } = await import('../host/tower.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 3 } }
const CHOICES = ['returnForRetry', 'releaseWithoutRetry', 'releaseOwnership']
const ACTIONS = { returnForRetry: 'return-for-retry', releaseWithoutRetry: 'release-without-retry', releaseOwnership: 'release-ownership' }

async function withHarness(config, fn) {
  const harness = await makeTransferHarness(config)
  const previousClock = runtimeState.deps?.clock
  try {
    return await fn(harness)
  } finally {
    if (runtimeState.deps && previousClock) runtimeState.deps.clock = previousClock
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

/** Controllable clock injected through Tower's existing deps.clock port. */
function installClock(harness) {
  let current = Date.now() + 5000
  const clock = { now: () => current }
  runtimeState.deps.clock = clock
  harness.tower.deps.clock = clock
  return { now: () => current, advance(ms) { current += ms } }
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

async function planOne(harness, extra = []) {
  return planMissions(harness, [{ title: 'Explicit failure choice node', scope: ['src/a.js'], tasks: ['a'] }, ...extra])
}

async function spawnManual(harness, { missionId = 'M1', hold = true, reason = 'manual attempt for #450' } = {}) {
  harness.subagents.setHold(hold)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId, reason })})`, harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const row = workerRow(state, missionId)
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(row && attempt, 'manual spawn registered a durable attempt and roster row')
  return { spawned, row, attempt, workerExec: execForAgent(harness, row.agentId) }
}

async function failManual(harness, options = {}) {
  const priorEvents = new Set((await harness.tower.load({ persist: false })).events?.map((event) => event.id) ?? [])
  const spawned = await spawnManual(harness, { ...options, hold: false })
  // The spawn tool records its outcome from a detached activation-result
  // handler. The terminal attempt write and the follow-up automatic-event
  // wake marker are separate commits: wait for the new event's marker too,
  // so a "nothing changed" assertion cannot race the background flush.
  const state = await waitFor(async () => {
    const state = await harness.tower.load({ persist: false })
    const terminal = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId)?.state === 'terminal'
    const settled = (state.events ?? []).find((event) => !priorEvents.has(event.id) && event.type === 'subagent.settled')
    return terminal && settled?.wake != null ? state : null
  }, { label: 'manual attempt failed terminal and wake settled' })
  return { ...spawned, state, attempt: state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId) }
}

async function interruptBoundManual(harness, reason = 'Host reported the turn interrupted before any fence') {
  const spawned = await spawnManual(harness)
  const row = await harness.tower.recordInterrupt({ name: spawned.row.name, reason })
  assert.equal(row.state, 'interrupted')
  const state = await harness.tower.load({ persist: false })
  return { ...spawned, state, attempt: state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId) }
}

async function fenceManual(harness, { missionId = 'M1', reason = 'operator explicit stop of manual attempt' } = {}) {
  const spawned = await spawnManual(harness, { missionId })
  const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: spawned.row.name, reason })})`, harness.exec)
  assert.equal(stopped.ok, true, stopped.output)
  const state = await harness.tower.load({ persist: false })
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId)
  assert.equal(attempt.state, 'fenced')
  assert.equal(attempt.owner, 'manual')
  return { ...spawned, attempt }
}

async function confirmManual(harness, row, attemptId, clock) {
  harness.subagents.setActivity(row.agentId, 'inactive')
  clock.advance(1000)
  const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId })})`, harness.exec)
  assert.equal(confirmed.ok, true, confirmed.output)
  assert.equal(confirmed.fields.confirmed, true)
  const state = await harness.tower.load({ persist: false })
  return state.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
}

async function choice(harness, method, input, exec = harness.exec) {
  return callFacade(harness.tools, `tower.agent.${method}(${JSON.stringify(input)})`, exec)
}

function activityRows(harness) {
  return fs.existsSync(harness.tower.paths.activity)
    ? fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0).length
    : 0
}

async function observableSnapshot(harness) {
  const state = await harness.tower.load({ persist: false })
  return {
    state: structuredClone(state),
    revision: state.revision,
    attemptLog: structuredClone(state.plan?.attemptLog ?? null),
    missions: structuredClone(state.missions),
    scheduler: structuredClone(state.scheduler),
    activityRows: activityRows(harness),
  }
}

async function planDagAttempt(harness, attemptId, exec = harness.exec) {
  const code = [
    `const v = await tower.mission.planDag(${JSON.stringify({ attemptId })})`,
    'inspect(JSON.stringify({',
    '  available: v.planAttempt?.available,',
    '  attemptId: v.planAttempt?.attemptId, owner: v.planAttempt?.owner, state: v.planAttempt?.state,',
    '  ownershipHistory: v.planAttempt?.ownershipHistory,',
    '}))',
  ].join('\n')
  const result = await script(harness.tools, code, exec)
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output.trim().split('\n')[0])
}

test('#450 failed manual attempt is held across ticks; returnForRetry audits and releases ownership without spawning, then normal scheduler policy creates a fresh attempt at the current revision', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failed = await failManual(harness)
    const old = failed.attempt
    assert.equal(old.state, 'terminal')
    assert.equal(old.terminalOutcome, 'failed')
    assert.equal(old.owner, 'manual')
    assert.equal(old.ownershipHistory.length, 1)
    assert.equal(old.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(failed.state.missions[0].status, 'active')

    const heldTick = await harness.tick({ now: clock.now() + 1000 })
    assert.equal(heldTick.actions.some((entry) => entry.missionId === 'M1'), false, 'no automatic retry of failed manual work')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'failed manual attempt is held, never auto-replaced')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'manual-attempt-held')
    assert.ok(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-attempt-held'))
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)

    // Advance the plan revision while the failed manual claim is still held.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'future retry revision' }], note: 'advance revision before explicit choice' })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 2)

    const beforeChoice = await observableSnapshot(harness)
    const reason = 'operator explicitly returns the failed attempt to normal scheduler policy'
    const chosenAt = clock.now()
    const chosen = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason, callRef: 'choice-return-1' })
    assert.equal(chosen.ok, true, chosen.output)
    assert.equal(chosen.fields.action, 'return-for-retry')
    assert.equal(chosen.fields.kind, 'plan-ownership-choice')
    assert.equal(chosen.fields.receiptId, `plan-choice-return-for-retry-${old.seq}`)
    assert.equal(chosen.fields.attemptId, old.attemptId)
    assert.equal(chosen.fields.missionId, 'M1')
    assert.equal(chosen.fields.duplicate, false)
    assert.equal(chosen.fields.schedulerEligible, true)
    assert.equal(chosen.fields.previousMissionStatus, 'active')
    assert.equal(chosen.fields.missionStatus, 'planned')

    state = await harness.tower.load({ persist: false })
    const returned = state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId)
    assert.ok(state.revision > beforeChoice.revision, 'the explicit choice committed a new durable state revision')
    assert.equal(returned.owner, 'scheduler', 'manual ownership was released')
    assert.equal(returned.state, 'terminal', 'the failed attempt stays terminal history')
    assert.equal(returned.terminalOutcome, 'failed')
    assert.deepEqual(returned.terminalReceipt, old.terminalReceipt, 'terminal receipt is immutable history')
    assert.equal(returned.ownershipHistory.length, 2)
    assert.deepEqual(returned.ownershipHistory[1], {
      action: 'return-for-retry',
      owner: 'scheduler',
      previousOwner: 'manual',
      actor: 'tower',
      role: 'tower',
      at: chosenAt,
      ref: 'choice-return-1',
      reason,
      previousState: 'terminal',
      state: 'terminal',
      previousMissionStatus: 'active',
      missionStatus: 'planned',
    })
    assert.equal(state.missions[0].status, 'planned', 'the node returns to normal scheduler eligibility')
    assert.equal(state.plan.revision, 2)
    assert.equal(state.plan.attemptLog.length, 1, 'returnForRetry itself mints no attempt')
    assert.equal(harness.subagents.activations.length, 1, 'returnForRetry itself spawns no worker')
    assert.equal(harness.subagents.state.sendCalls.length, 0)
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false, 'no bypass spawn intent was created by the choice')
    const oldAfterChoice = structuredClone(returned)

    // Operator replay shows the complete choice audit; own-attempt worker replay redacts operator narrative.
    const operatorReplay = await planDagAttempt(harness, old.attemptId)
    assert.equal(operatorReplay.available, true)
    assert.deepEqual(operatorReplay.ownershipHistory[1], returned.ownershipHistory[1])
    const workerReplay = await planDagAttempt(harness, old.attemptId, failed.workerExec)
    assert.equal(workerReplay.available, true)
    assert.deepEqual(workerReplay.ownershipHistory[1], { action: 'return-for-retry', owner: 'scheduler', actor: 'redacted', role: 'redacted', at: chosenAt })

    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: clock.now() + 1000 })
    assert.ok(tick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), `normal scheduler tick admits fresh work: ${JSON.stringify(tick.actions)}`)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== old.attemptId)
    assert.ok(fresh, 'later scheduler attempt exists')
    assert.notEqual(fresh.attemptId, old.attemptId, 'failed attempt id is never reused')
    assert.equal(fresh.seq, old.seq + 1)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.source, 'scheduler')
    assert.equal(fresh.state, 'active')
    assert.equal(fresh.planRevision, 2, 'fresh attempt freezes the current revision')
    assert.notEqual(fresh.inputDigest, old.inputDigest, 'fresh snapshot digest differs at the current revision')
    assert.equal(fresh.inputSnapshot.planRevision, 2)
    assert.equal(fresh.terminalOutcome, 'unknown')
    assert.equal(fresh.terminalReceipt, undefined)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId), oldAfterChoice, 'old failed attempt stays immutable history')
    assert.equal(harness.subagents.activations.length, 2, 'only the normal scheduler tick launched the fresh attempt')
    assert.equal((state.plan.evidenceLog ?? []).some((entry) => entry.attemptId === old.attemptId || entry.inputDigest === old.inputDigest), false, 'old attempt evidence is not carried into the fresh attempt')
    assert.equal(state.missions[0].status, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // Same-action repeat after a new attempt exists returns the existing receipt and launches nothing.
    const afterTick = await observableSnapshot(harness)
    const repeated = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason, callRef: 'choice-return-1' })
    assert.equal(repeated.ok, true, repeated.output)
    assert.equal(repeated.fields.duplicate, true)
    assert.equal(repeated.fields.changed, false)
    assert.equal(repeated.fields.receiptId, chosen.fields.receiptId)
    assert.equal(repeated.fields.action, 'return-for-retry')
    assert.equal(repeated.fields.at, chosenAt)
    assert.equal(repeated.fields.actor, 'tower')
    assert.equal(repeated.fields.reason, reason)
    const afterRepeat = await observableSnapshot(harness)
    assert.equal(afterRepeat.revision, afterTick.revision, 'idempotent repeat writes nothing')
    assert.deepEqual(afterRepeat.attemptLog, afterTick.attemptLog)
    assert.equal(afterRepeat.activityRows, afterTick.activityRows)
    assert.equal(harness.subagents.activations.length, 2)

    const conflict = await choice(harness, 'releaseWithoutRetry', { attemptId: old.attemptId, reason: 'conflicting second choice', callRef: 'choice-conflict' })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.fields.code, 'invalid-transition')
    assert.equal(conflict.fields.details.reason, 'plan-ownership-choice-conflict')
    assert.equal(conflict.fields.details.existingAction, 'return-for-retry')
    assert.equal(conflict.fields.details.requestedAction, 'release-without-retry')
    const afterConflict = await observableSnapshot(harness)
    assert.equal(afterConflict.revision, afterTick.revision)
    assert.deepEqual(afterConflict.attemptLog, afterTick.attemptLog)
    assert.equal(afterConflict.activityRows, afterTick.activityRows)
  })
})

test('#450 interrupted manual attempt is held; returnForRetry records the return under a paused campaign and schedules nothing until resume', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const interrupted = await interruptBoundManual(harness)
    const old = interrupted.attempt
    assert.equal(old.state, 'terminal')
    assert.equal(old.terminalOutcome, 'interrupted')
    assert.equal(old.owner, 'manual')
    assert.equal(old.ownershipHistory.length, 1)

    const held = await harness.tick({ now: clock.now() + 1000 })
    assert.equal(held.actions.some((entry) => entry.missionId === 'M1'), false)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'manual-attempt-held')
    assert.equal(state.plan.attemptLog.length, 1)

    const paused = await callFacade(harness.tools, 'tower.mission.pauseScheduler({ reason: "campaign pause is scheduling-only" })', harness.exec)
    assert.equal(paused.ok, true, paused.output)
    const chosen = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason: 'return interrupted manual work to normal policy', callRef: 'interrupted-return-1' })
    assert.equal(chosen.ok, true, chosen.output)
    assert.equal(chosen.fields.previousMissionStatus, 'active')
    assert.equal(chosen.fields.missionStatus, 'planned')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).owner, 'scheduler')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).ownershipHistory.at(-1).action, 'return-for-retry')
    assert.equal(state.scheduler.workflow.status, 'paused')
    assert.equal(state.missions[0].status, 'planned')
    assert.equal(harness.subagents.activations.length, 1)

    const blockedByCampaign = await harness.tick({ now: clock.now() + 2000 })
    assert.deepEqual(blockedByCampaign.actions, [], 'paused campaign schedules nothing after the durable choice')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'scheduler-paused')
    assert.equal(state.plan.attemptLog.length, 1)

    const resumed = await callFacade(harness.tools, 'tower.mission.resumeScheduler({ note: "resume normal eligibility after explicit return" })', harness.exec)
    assert.equal(resumed.ok, true, resumed.output)
    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: clock.now() + 3000 })
    assert.ok(tick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== old.attemptId)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.planRevision, 1)
    assert.equal(fresh.state, 'active')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).terminalOutcome, 'interrupted')
    assert.equal(harness.subagents.activations.length, 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 node-paused failure: returnForRetry records the return but schedules nothing until hot-edit resume; the later fresh attempt uses the current revision', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failed = await failManual(harness)
    const old = failed.attempt
    const paused = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'pause', missionId: 'M1', cause: 'user' }], note: 'pause node before retry choice' })})`, harness.exec)
    assert.equal(paused.ok, true, paused.output)
    assert.equal(paused.fields.planRevision, 2)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.graph.nodes.find((node) => node.id === 'M1').paused, true)

    const chosen = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason: 'return failed work while the node stays paused', callRef: 'node-paused-return-1' })
    assert.equal(chosen.ok, true, chosen.output)
    assert.equal(chosen.fields.previousMissionStatus, 'active')
    assert.equal(chosen.fields.missionStatus, 'planned')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.graph.nodes.find((node) => node.id === 'M1').paused, true, 'returnForRetry never clears the node scheduling pause')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).owner, 'scheduler')
    assert.equal(harness.subagents.activations.length, 1)

    const stillPaused = await harness.tick({ now: clock.now() + 1000 })
    assert.deepEqual(stillPaused.actions, [], 'paused node is not scheduled by the explicit return')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'paused')
    assert.equal(state.plan.attemptLog.length, 1)

    const resumed = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 2, operations: [{ op: 'resume', missionId: 'M1' }], note: 'explicit node resume after return choice' })})`, harness.exec)
    assert.equal(resumed.ok, true, resumed.output)
    assert.equal(resumed.fields.planRevision, 3)
    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: clock.now() + 2000 })
    assert.ok(tick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== old.attemptId)
    assert.equal(fresh.planRevision, 3, 'fresh attempt freezes the current revision after resume')
    assert.equal(fresh.inputSnapshot.planRevision, 3)
    assert.notEqual(fresh.inputDigest, old.inputDigest)
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).planRevision, 1, 'old attempt keeps its frozen revision')
    assert.equal(harness.subagents.activations.length, 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 returnForRetry obeys normal dependency and shared-capacity gates; there is no bypass launch while waiting or full', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [
      { title: 'Dependency-gated return', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Unsatisfied prerequisite', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const failed = await failManual(harness)
    const old = failed.attempt
    const returned = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason: 'return node for normal scheduler evaluation', callRef: 'dep-return-1' })
    assert.equal(returned.ok, true, returned.output)
    const rewired = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M2'] }], note: 'add unsatisfied normal dependency' })})`, harness.exec)
    assert.equal(rewired.ok, true, rewired.output)
    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: clock.now() + 1000 })
    assert.equal(tick.actions.some((entry) => entry.missionId === 'M1'), false, 'M1 must wait for its dependency; no bypass spawn')
    assert.ok(tick.actions.some((entry) => entry.missionId === 'M2' && entry.kind === 'spawn-worker'), 'independent ready node still follows normal scheduler policy')
    let state = await harness.tower.load({ persist: false })
    assert.match(String(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason), /^waiting-deps:M2/)
    assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1').length, 1, 'no fresh M1 attempt while the dependency gate is closed')
    assert.equal(harness.subagents.activations.filter((entry) => entry.label?.includes('worker-m1') || entry.name === 'worker-m1').length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })

  await withHarness({ ...CONFIG, spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [
      { title: 'Capacity-gated return', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Live manual slot holder', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const failed = await failManual(harness)
    const old = failed.attempt
    const holder = await spawnManual(harness, { missionId: 'M2', hold: true, reason: 'hold the one shared live slot' })
    assert.equal(holder.attempt.state, 'active')
    assert.equal(holder.attempt.owner, 'manual')

    const returned = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason: 'return work while shared worker capacity is full', callRef: 'capacity-return-1' })
    assert.equal(returned.ok, true, returned.output)
    const fullTick = await harness.tick({ now: clock.now() + 1000 })
    assert.equal(fullTick.actions.some((entry) => entry.missionId === 'M1'), false, 'capacity-full tick never starts M1')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1').length, 1)
    assert.match(String(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason), /worker-budget|worker-limit/)
    assert.equal(harness.subagents.activations.length, 2, 'only the failed manual attempt and the live holder were launched')

    // Free the shared slot through the normal fenced stop + confirmed-stop path.
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: holder.row.name, reason: 'free shared capacity after confirmed stop' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    await confirmManual(harness, holder.row, holder.attempt.attemptId, clock)
    harness.subagents.setHold(true)
    const afterFree = await harness.tick({ now: clock.now() + 2000 })
    assert.ok(afterFree.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), 'after the slot is authoritatively free, normal scheduler policy admits the fresh attempt')
    state = await harness.tower.load({ persist: false })
    const fresh = state.plan.attemptLog.find((entry) => entry.missionId === 'M1' && entry.attemptId !== old.attemptId)
    assert.ok(fresh)
    assert.notEqual(fresh.attemptId, old.attemptId)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.state, 'active')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).terminalOutcome, 'failed')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 releaseWithoutRetry is an audited idempotent no-retry disposition that parks the node and never schedules after resume/ticks/reopen', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failed = await failManual(harness)
    const old = failed.attempt
    const before = await observableSnapshot(harness)
    const reason = 'operator deliberately closes this failed claim without retry'
    const chosenAt = clock.now()
    const released = await choice(harness, 'releaseWithoutRetry', { attemptId: old.attemptId, reason, callRef: 'release-no-retry-1' })
    assert.equal(released.ok, true, released.output)
    assert.equal(released.fields.action, 'release-without-retry')
    assert.equal(released.fields.receiptId, `plan-choice-release-without-retry-${old.seq}`)
    assert.equal(released.fields.duplicate, false)
    assert.equal(released.fields.schedulerEligible, false)
    assert.equal(released.fields.previousMissionStatus, 'active')
    assert.equal(released.fields.missionStatus, 'paused')

    let state = await harness.tower.load({ persist: false })
    assert.ok(state.revision > before.revision, 'the release choice committed a new durable state revision')
    const parked = state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId)
    assert.equal(parked.owner, 'scheduler', 'the manual ownership claim was released')
    assert.equal(parked.state, 'terminal')
    assert.equal(parked.terminalOutcome, 'failed')
    assert.deepEqual(parked.terminalReceipt, old.terminalReceipt)
    assert.deepEqual(parked.ownershipHistory.at(-1), {
      action: 'release-without-retry',
      owner: 'scheduler',
      previousOwner: 'manual',
      actor: 'tower',
      role: 'tower',
      at: chosenAt,
      ref: 'release-no-retry-1',
      reason,
      previousState: 'terminal',
      state: 'terminal',
      previousMissionStatus: 'active',
      missionStatus: 'paused',
    })
    assert.equal(state.missions[0].status, 'paused', 'releaseWithoutRetry leaves the node parked for later planning')
    assert.equal(state.missions[0].pauseCause, 'user')
    assert.equal(state.plan.revision, 1, 'no plan revision or gate is rewritten by the release')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog.filter((entry) => entry.state === 'active').length, 0)
    assert.equal(harness.subagents.activations.length, 1, 'release itself schedules nothing')
    const parkedSnapshot = structuredClone(parked)

    for (const offset of [1000, 2000]) {
      const tick = await harness.tick({ now: clock.now() + offset })
      assert.deepEqual(tick.actions, [], 'ticks never retry a released-without-retry claim')
      state = await harness.tower.load({ persist: false })
      assert.equal(state.plan.attemptLog.length, 1)
      assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'released-without-retry')
      assert.ok(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-claim-released'))
      assert.equal(harness.subagents.activations.length, 1)
    }

    // Idempotent same-action repeat: exact same receipt, no second history entry, activity, revision or launch.
    const beforeRepeat = await observableSnapshot(harness)
    const repeated = await choice(harness, 'releaseWithoutRetry', { attemptId: old.attemptId, reason, callRef: 'release-no-retry-1' })
    assert.equal(repeated.ok, true, repeated.output)
    assert.equal(repeated.fields.duplicate, true)
    assert.equal(repeated.fields.changed, false)
    assert.equal(repeated.fields.receiptId, released.fields.receiptId)
    assert.equal(repeated.fields.action, 'release-without-retry')
    assert.equal(repeated.fields.at, chosenAt)
    assert.equal(repeated.fields.reason, reason)
    assert.equal(repeated.fields.ref, 'release-no-retry-1')
    const afterRepeat = await observableSnapshot(harness)
    assert.equal(afterRepeat.revision, beforeRepeat.revision)
    assert.deepEqual(afterRepeat.attemptLog, beforeRepeat.attemptLog)
    assert.deepEqual(afterRepeat.missions, beforeRepeat.missions)
    assert.equal(afterRepeat.activityRows, beforeRepeat.activityRows)
    assert.equal(harness.subagents.activations.length, 1)

    // Conflicting second choices are stable refusals and write nothing.
    for (const other of ['returnForRetry', 'releaseOwnership']) {
      const conflict = await choice(harness, other, { attemptId: old.attemptId, reason: `conflicting ${other}`, callRef: `conflict-${other}` })
      assert.equal(conflict.ok, false)
      assert.equal(conflict.fields.code, 'invalid-transition')
      assert.equal(conflict.fields.details.reason, 'plan-ownership-choice-conflict')
      assert.equal(conflict.fields.details.existingAction, 'release-without-retry')
      assert.equal(conflict.fields.details.requestedAction, ACTIONS[other])
      const afterConflict = await observableSnapshot(harness)
      assert.equal(afterConflict.revision, beforeRepeat.revision)
      assert.deepEqual(afterConflict.attemptLog, beforeRepeat.attemptLog)
      assert.deepEqual(afterConflict.missions, beforeRepeat.missions)
      assert.equal(afterConflict.activityRows, beforeRepeat.activityRows)
    }

    // Even an explicit hot-edit resume to planned plus campaign resume never replays/retries the released claim.
    const resumedNode = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'resume', missionId: 'M1' }], note: 'resume node for later planning only' })})`, harness.exec)
    assert.equal(resumedNode.ok, true, resumedNode.output)
    const resumedCampaign = await callFacade(harness.tools, 'tower.mission.resumeScheduler({ note: "campaign resume must not retry released work" })', harness.exec)
    assert.equal(resumedCampaign.ok, true, resumedCampaign.output)
    harness.subagents.setHold(true)
    const afterResumeTick = await harness.tick({ now: clock.now() + 5000 })
    assert.deepEqual(afterResumeTick.actions, [], 'resume/ticks never turn releaseWithoutRetry into retry')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'planned')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'released-without-retry')
    assert.equal(harness.subagents.activations.length, 1)

    // Durable choice survives reopen and a restarted Tower still schedules nothing.
    const revisionBeforeReopen = state.revision
    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.equal(reloaded.revision, revisionBeforeReopen, 'reopen writes nothing')
    assert.deepEqual(reloaded.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId), parkedSnapshot)
    assert.equal(reloaded.missions.find((mission) => mission.id === 'M1').status, 'planned')
    const afterReopenTick = await harness.tick({ now: clock.now() + 6000 })
    assert.deepEqual(afterReopenTick.actions, [])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'released-without-retry')
    assert.equal(harness.subagents.activations.length, 1)
    const afterReopenRepeat = await choice(harness, 'releaseWithoutRetry', { attemptId: old.attemptId, reason, callRef: 'release-no-retry-1' })
    assert.equal(afterReopenRepeat.ok, true, afterReopenRepeat.output)
    assert.equal(afterReopenRepeat.fields.duplicate, true)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 releaseOwnership releases only the claim label, leaves lifecycle/gates untouched, never schedules after resume/ticks/reopen, and is idempotent with stable conflicts', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failed = await failManual(harness)
    const old = failed.attempt
    const before = await observableSnapshot(harness)
    const reason = 'operator releases only the manual ownership label'
    const chosenAt = clock.now()
    const released = await choice(harness, 'releaseOwnership', { attemptId: old.attemptId, reason, callRef: 'release-ownership-1' })
    assert.equal(released.ok, true, released.output)
    assert.equal(released.fields.action, 'release-ownership')
    assert.equal(released.fields.receiptId, `plan-choice-release-ownership-${old.seq}`)
    assert.equal(released.fields.duplicate, false)
    assert.equal(released.fields.schedulerEligible, false)
    assert.equal(released.fields.previousMissionStatus, 'active')
    assert.equal(released.fields.missionStatus, 'active')

    let state = await harness.tower.load({ persist: false })
    assert.ok(state.revision > before.revision, 'the ownership-only release committed a new durable state revision')
    const releasedAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId)
    assert.equal(releasedAttempt.owner, 'scheduler')
    assert.equal(releasedAttempt.state, 'terminal')
    assert.equal(releasedAttempt.terminalOutcome, 'failed')
    assert.deepEqual(releasedAttempt.terminalReceipt, old.terminalReceipt)
    assert.deepEqual(releasedAttempt.ownershipHistory.at(-1), {
      action: 'release-ownership',
      owner: 'scheduler',
      previousOwner: 'manual',
      actor: 'tower',
      role: 'tower',
      at: chosenAt,
      ref: 'release-ownership-1',
      reason,
      previousState: 'terminal',
      state: 'terminal',
      previousMissionStatus: 'active',
      missionStatus: 'active',
    })
    const afterReleaseMission = state.missions[0]
    const beforeMission = before.missions[0]
    assert.equal(afterReleaseMission.status, 'active', 'releaseOwnership never parks, resumes, completes or reopens the node')
    assert.equal(afterReleaseMission.pauseCause, beforeMission.pauseCause)
    assert.deepEqual(afterReleaseMission.tasks, beforeMission.tasks)
    assert.deepEqual(afterReleaseMission.blockers, beforeMission.blockers)
    assert.deepEqual(afterReleaseMission.scope, beforeMission.scope)
    assert.deepEqual(afterReleaseMission.worktree, beforeMission.worktree)
    assert.equal(state.plan.revision, 1, 'plan revision and plan content are untouched')
    assert.equal(state.plan.digest, before.state.plan.digest)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1, 'releaseOwnership schedules nothing')
    const releasedSnapshot = structuredClone(releasedAttempt)

    const firstTick = await harness.tick({ now: clock.now() + 1000 })
    assert.deepEqual(firstTick.actions, [])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'ownership-released')
    assert.ok(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-claim-released'))
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)

    // Idempotent repeat and conflicting choices are stable and write nothing.
    const beforeRepeat = await observableSnapshot(harness)
    const repeated = await choice(harness, 'releaseOwnership', { attemptId: old.attemptId, reason, callRef: 'release-ownership-1' })
    assert.equal(repeated.ok, true, repeated.output)
    assert.equal(repeated.fields.duplicate, true)
    assert.equal(repeated.fields.changed, false)
    assert.equal(repeated.fields.receiptId, released.fields.receiptId)
    assert.equal(repeated.fields.action, 'release-ownership')
    assert.equal(repeated.fields.at, chosenAt)
    assert.equal(repeated.fields.reason, reason)
    assert.equal(repeated.fields.ref, 'release-ownership-1')
    const afterRepeat = await observableSnapshot(harness)
    assert.equal(afterRepeat.revision, beforeRepeat.revision)
    assert.deepEqual(afterRepeat.attemptLog, beforeRepeat.attemptLog)
    assert.deepEqual(afterRepeat.missions, beforeRepeat.missions)
    assert.equal(afterRepeat.activityRows, beforeRepeat.activityRows)
    for (const other of ['returnForRetry', 'releaseWithoutRetry']) {
      const conflict = await choice(harness, other, { attemptId: old.attemptId, reason: `conflicting ${other}`, callRef: `conflict-${other}` })
      assert.equal(conflict.ok, false)
      assert.equal(conflict.fields.code, 'invalid-transition')
      assert.equal(conflict.fields.details.reason, 'plan-ownership-choice-conflict')
      assert.equal(conflict.fields.details.existingAction, 'release-ownership')
      assert.equal(conflict.fields.details.requestedAction, ACTIONS[other])
      const afterConflict = await observableSnapshot(harness)
      assert.equal(afterConflict.revision, beforeRepeat.revision)
      assert.deepEqual(afterConflict.attemptLog, beforeRepeat.attemptLog)
      assert.deepEqual(afterConflict.missions, beforeRepeat.missions)
      assert.equal(afterConflict.activityRows, beforeRepeat.activityRows)
    }

    // Node pause/resume and campaign pause/resume do not make the released label eligible.
    const pausedNode = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'pause', missionId: 'M1', cause: 'user' }], note: 'pause active node schedule gate' })})`, harness.exec)
    assert.equal(pausedNode.ok, true, pausedNode.output)
    const pausedCampaign = await callFacade(harness.tools, 'tower.mission.pauseScheduler({ reason: "pause campaign around release" })', harness.exec)
    assert.equal(pausedCampaign.ok, true, pausedCampaign.output)
    const campaignResumed = await callFacade(harness.tools, 'tower.mission.resumeScheduler({ note: "resume campaign, never retry released label" })', harness.exec)
    assert.equal(campaignResumed.ok, true, campaignResumed.output)
    const nodeResumed = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 2, operations: [{ op: 'resume', missionId: 'M1' }], note: 'resume node gate after release' })})`, harness.exec)
    assert.equal(nodeResumed.ok, true, nodeResumed.output)
    harness.subagents.setHold(true)
    const afterResume = await harness.tick({ now: clock.now() + 2000 })
    assert.deepEqual(afterResume.actions, [], 'resume/ticks never schedule after releaseOwnership')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'active', 'lifecycle stayed untouched across pause/resume gates')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'ownership-released')
    assert.equal(harness.subagents.activations.length, 1)

    const revisionBeforeReopen = state.revision
    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.equal(reloaded.revision, revisionBeforeReopen)
    assert.deepEqual(reloaded.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId), releasedSnapshot)
    const afterReopenTick = await harness.tick({ now: clock.now() + 3000 })
    assert.deepEqual(afterReopenTick.actions, [])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'ownership-released')
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 unconfirmed fenced manual attempt refuses all choices with guidance and no writes; after confirmed stop returnForRetry releases ownership and a normal tick starts a fresh attempt while the old fenced record stays immutable', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const fenced = await fenceManual(harness)
    const old = fenced.attempt
    assert.equal(old.state, 'fenced')
    assert.equal(old.owner, 'manual')
    assert.equal(old.confirmedStop, undefined)
    const beforeRefusals = await observableSnapshot(harness)
    for (const method of CHOICES) {
      const refused = await choice(harness, method, { attemptId: old.attemptId, reason: `cannot choose ${method} before stop is confirmed`, callRef: `unconfirmed-${method}` })
      assert.equal(refused.ok, false, `${method} refuses an unconfirmed fence`)
      assert.equal(refused.fields.code, 'invalid-transition')
      assert.equal(refused.fields.details.reason, 'plan-attempt-fenced')
      assert.equal(refused.fields.details.stopStatus, 'terminating-unconfirmed')
      assert.equal(refused.fields.details.action.method, 'agent.confirmStop')
      assert.equal(refused.fields.details.replacement.allowed, false)
      assert.match(refused.output, /confirmStop|fresh authoritative Host|confirmed/i)
      const after = await observableSnapshot(harness)
      assert.equal(after.revision, beforeRefusals.revision)
      assert.deepEqual(after.attemptLog, beforeRefusals.attemptLog)
      assert.deepEqual(after.missions, beforeRefusals.missions)
      assert.equal(after.activityRows, beforeRefusals.activityRows)
    }
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.state.interrupts.length, 1, 'refused choices issue no Host cancellation')

    const confirmedOld = await confirmManual(harness, fenced.row, old.attemptId, clock)
    assert.equal(confirmedOld.state, 'fenced')
    assert.equal(confirmedOld.owner, 'manual')
    assert.ok(confirmedOld.confirmedStop)
    const tickBeforeChoice = await harness.tick({ now: clock.now() + 500 })
    assert.equal(tickBeforeChoice.actions.some((entry) => entry.missionId === 'M1'), false, 'confirmed stop alone never auto-retries or replaces')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'awaiting-replacement')
    assert.equal(state.plan.attemptLog.length, 1)

    // Advance the accepted plan revision while the confirmed-stopped attempt remains held history.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'future revision after confirmed stop' }], note: 'advance revision before returning for retry' })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 2)
    const reason = 'operator explicitly returns confirmed-stopped manual work under normal scheduler policy'
    const chosen = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason, callRef: 'fenced-return-1' })
    assert.equal(chosen.ok, true, chosen.output)
    assert.equal(chosen.fields.action, 'return-for-retry')
    assert.equal(chosen.fields.previousMissionStatus, 'active')
    assert.equal(chosen.fields.missionStatus, 'planned')
    state = await harness.tower.load({ persist: false })
    const releasedOld = state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId)
    assert.equal(releasedOld.state, 'fenced', 'the old fenced attempt never unfences or terminalizes')
    assert.equal(releasedOld.owner, 'scheduler', 'manual ownership released by explicit choice')
    assert.equal(releasedOld.terminalOutcome, 'unknown')
    assert.equal(releasedOld.terminalReceipt, undefined)
    assert.deepEqual(releasedOld.fence, old.fence, 'fence record stays immutable')
    assert.deepEqual(releasedOld.confirmedStop, confirmedOld.confirmedStop, 'confirmed-stop evidence stays immutable')
    assert.deepEqual(releasedOld.ownershipHistory.at(-1), {
      action: 'return-for-retry',
      owner: 'scheduler',
      previousOwner: 'manual',
      actor: 'tower',
      role: 'tower',
      at: clock.now(),
      ref: 'fenced-return-1',
      reason,
      previousState: 'fenced',
      state: 'fenced',
      previousMissionStatus: 'active',
      missionStatus: 'planned',
    })
    assert.equal(state.missions[0].status, 'planned')
    assert.equal(state.plan.attemptLog.length, 1, 'returnForRetry itself mints no attempt')
    assert.equal(harness.subagents.activations.length, 1, 'returnForRetry itself spawns no host worker')
    const oldAfterChoice = structuredClone(releasedOld)

    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: clock.now() + 1000 })
    assert.ok(tick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== old.attemptId)
    assert.notEqual(fresh.attemptId, old.attemptId)
    assert.equal(fresh.seq, old.seq + 1)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.state, 'active')
    assert.equal(fresh.planRevision, 2)
    assert.equal(fresh.inputSnapshot.planRevision, 2)
    assert.notEqual(fresh.inputDigest, old.inputDigest)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId), oldAfterChoice)
    assert.equal(harness.subagents.activations.length, 2)
    assert.equal(harness.subagents.interrupts.length, 1, 'the fresh attempt is a new execution, never a reviving of the fenced identity')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 confirmed-stopped manual attempt release choices never retry or schedule across ticks/reopen and keep the fenced history immutable', async () => {
  for (const method of ['releaseWithoutRetry', 'releaseOwnership']) {
    await withHarness(CONFIG, async (harness) => {
      const clock = installClock(harness)
      await planOne(harness)
      const fenced = await fenceManual(harness, { reason: `stop before ${method}` })
      const confirmedOld = await confirmManual(harness, fenced.row, fenced.attempt.attemptId, clock)
      const chosenAt = clock.now()
      const released = await choice(harness, method, { attemptId: fenced.attempt.attemptId, reason: `operator chooses ${method} after confirmed stop`, callRef: `fenced-${method}-1` })
      assert.equal(released.ok, true, released.output)
      assert.equal(released.fields.action, ACTIONS[method])
      assert.equal(released.fields.schedulerEligible, false)
      let state = await harness.tower.load({ persist: false })
      const old = state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attempt.attemptId)
      assert.equal(old.state, 'fenced')
      assert.equal(old.owner, 'scheduler')
      assert.equal(old.terminalOutcome, 'unknown')
      assert.equal(old.terminalReceipt, undefined)
      assert.deepEqual(old.fence, confirmedOld.fence)
      assert.deepEqual(old.confirmedStop, confirmedOld.confirmedStop)
      assert.deepEqual(old.ownershipHistory.at(-1), {
        action: ACTIONS[method],
        owner: 'scheduler',
        previousOwner: 'manual',
        actor: 'tower',
        role: 'tower',
        at: chosenAt,
        ref: `fenced-${method}-1`,
        reason: `operator chooses ${method} after confirmed stop`,
        previousState: 'fenced',
        state: 'fenced',
        previousMissionStatus: 'active',
        missionStatus: method === 'releaseWithoutRetry' ? 'paused' : 'active',
      })
      assert.equal(state.missions[0].status, method === 'releaseWithoutRetry' ? 'paused' : 'active')
      assert.equal(state.plan.attemptLog.length, 1)
      assert.equal(harness.subagents.activations.length, 1)

      harness.subagents.setHold(true)
      const tick = await harness.tick({ now: clock.now() + 1000 })
      assert.deepEqual(tick.actions, [], `${method} after confirmed stop never schedules a replacement or retry`)
      state = await harness.tower.load({ persist: false })
      const expectedBlock = method === 'releaseWithoutRetry' ? 'released-without-retry' : 'ownership-released'
      assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, expectedBlock)
      assert.ok(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-claim-released'))
      const dag = await callFacade(harness.tools, 'tower.mission.planDag({ limit: 5 })', harness.exec)
      assert.equal(dag.stopGates?.M1, undefined, 'the confirmed-stop gate is resolved by the explicit choice')
      assert.equal(dag.planAttempts.entries[0].ownershipChoice, ACTIONS[method])
      assert.equal(state.plan.attemptLog.length, 1)

      const revisionBeforeReopen = state.revision
      const reopened = await Tower.open(harness.repo)
      const reloaded = await reopened.load({ persist: false })
      assert.equal(reloaded.revision, revisionBeforeReopen)
      assert.deepEqual(reloaded.plan.attemptLog.find((entry) => entry.attemptId === fenced.attempt.attemptId), old)
      const afterReopen = await harness.tick({ now: clock.now() + 2000 })
      assert.deepEqual(afterReopen.actions, [])
      state = await harness.tower.load({ persist: false })
      assert.equal(state.plan.attemptLog.length, 1)
      assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, expectedBlock)
      assert.equal(harness.subagents.activations.length, 1)

      const repeated = await choice(harness, method, { attemptId: fenced.attempt.attemptId, reason: `operator chooses ${method} after confirmed stop`, callRef: `fenced-${method}-1` })
      assert.equal(repeated.ok, true, repeated.output)
      assert.equal(repeated.fields.duplicate, true)
      assert.equal(repeated.fields.receiptId, released.fields.receiptId)
      const afterRepeat = await observableSnapshot(harness)
      assert.equal(afterRepeat.revision, revisionBeforeReopen)
      assert.deepEqual(afterRepeat.attemptLog, state.plan.attemptLog)
      assert.doesNotThrow(() => validateState(structuredClone(state)))
    })
  }
})

test('#450 only authorised tower operators can choose; worker/reviewer/stranger and pure-domain non-operators are refused without writes; missing/empty/overlong reasons refuse', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failed = await failManual(harness)
    const old = failed.attempt
    // Add an unrelated reviewer roster row so the real facade resolves a reviewer actor.
    await editState(harness.tower, (state) => {
      state.roster.push({ name: 'reviewer-m1', role: 'reviewer', agentId: 'reviewer-agent-1', missionId: 'M1', parentSessionId: 'owner-1', state: 'inactive', lastEvent: 'reviewer' })
    })
    const before = await observableSnapshot(harness)
    const actors = [
      ['worker', failed.workerExec],
      ['reviewer', execForAgent(harness, 'reviewer-agent-1')],
      ['stranger', execForAgent(harness, 'stranger-agent-9')],
    ]
    for (const [label, exec] of actors) {
      for (const method of CHOICES) {
        const refused = await facadeRejects(harness.tools, `tower.agent.${method}(${JSON.stringify({ attemptId: old.attemptId, reason: `${label} tries ${method}`, callRef: `unauth-${label}-${method}` })})`, exec)
        assert.equal(refused.ok, false, `${label} cannot call ${method}`)
        assert.match(String(refused.output), /not-authorized|authorised Tower|authorized Tower/i, `${label}/${method}`)
        const after = await observableSnapshot(harness)
        assert.equal(after.revision, before.revision)
        assert.deepEqual(after.attemptLog, before.attemptLog)
        assert.deepEqual(after.missions, before.missions)
        assert.equal(after.activityRows, before.activityRows)
      }
    }
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)

    // Defense in depth: even reaching the pure state-draft authority refuses non-operators.
    const { applyManualOwnershipChoice } = await import('../domain/plan/choices.js')
    for (const actor of [{ name: 'worker-m1', role: 'worker' }, { name: 'reviewer-m1', role: 'reviewer' }, { name: 'unknown', role: 'unknown' }, {}]) {
      const draft = structuredClone(before.state)
      assert.throws(
        () => applyManualOwnershipChoice(draft, { attemptId: old.attemptId, action: 'return-for-retry', actor, reason: 'self-service choice', ref: 'domain-unauth', at: clock.now() }),
        (error) => error.code === 'not-authorized' && error.details?.reason === 'plan-ownership-unauthorized',
        `domain authority refuses ${JSON.stringify(actor)}`,
      )
      assert.deepEqual(draft.plan.attemptLog, before.attemptLog)
      assert.deepEqual(draft.missions, before.missions)
    }

    // Missing, empty, whitespace-only and overlong operator reasons are refused before any write.
    const missing = await facadeRejects(harness.tools, `tower.agent.returnForRetry(${JSON.stringify({ attemptId: old.attemptId, callRef: 'missing-reason' })})`, harness.exec)
    assert.equal(missing.ok, false)
    assert.match(String(missing.output), /reason|invalid-argument/i)
    const empty = await facadeRejects(harness.tools, `tower.agent.releaseWithoutRetry(${JSON.stringify({ attemptId: old.attemptId, reason: '', callRef: 'empty-reason' })})`, harness.exec)
    assert.equal(empty.ok, false)
    assert.match(String(empty.output), /reason|invalid-argument/i)
    const overlong = await facadeRejects(harness.tools, `tower.agent.releaseOwnership(${JSON.stringify({ attemptId: old.attemptId, reason: 'x'.repeat(401), callRef: 'long-reason' })})`, harness.exec)
    assert.equal(overlong.ok, false)
    assert.match(String(overlong.output), /reason|at most 400|invalid-argument/i)
    const whitespace = await choice(harness, 'returnForRetry', { attemptId: old.attemptId, reason: '   \t\n  ', callRef: 'whitespace-reason' })
    assert.equal(whitespace.ok, false)
    assert.equal(whitespace.fields.code, 'invalid-argument')
    assert.equal(whitespace.fields.details.reason, 'operator-reason-required')
    const afterReasons = await observableSnapshot(harness)
    assert.equal(afterReasons.revision, before.revision)
    assert.deepEqual(afterReasons.attemptLog, before.attemptLog)
    assert.deepEqual(afterReasons.missions, before.missions)
    assert.equal(afterReasons.activityRows, before.activityRows)
    assert.equal(harness.subagents.activations.length, 1)
  })
})

test('#450 active, scheduler-owned, unknown and stale attempts are refused without state/history mutation', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [
      { title: 'Active manual owner', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Scheduler owned attempt', scope: ['src/b.js'], tasks: ['b'] },
      { title: 'Stale manual history', scope: ['src/a.js'], tasks: ['c'] },
    ])
    const liveManual = await spawnManual(harness, { missionId: 'M1', hold: true })
    harness.subagents.setHold(true)
    const scheduledTick = await harness.tick({ now: clock.now() + 1000, executeActions: true })
    // M1 is manually held; M2 is admitted under the scheduler.
    let state = await harness.tower.load({ persist: false })
    const scheduled = state.plan.attemptLog.find((entry) => entry.missionId === 'M2' && entry.owner === 'scheduler')
    assert.ok(scheduled, `scheduler launched M2 while M1 stayed manual: ${JSON.stringify(scheduledTick.actions)}`)
    assert.equal(scheduled.state, 'active')
    assert.equal(liveManual.attempt.state, 'active')

    const beforeActive = await observableSnapshot(harness)
    for (const method of CHOICES) {
      const refused = await choice(harness, method, { attemptId: liveManual.attempt.attemptId, reason: `cannot ${method} a live manual attempt`, callRef: `active-${method}` })
      assert.equal(refused.ok, false)
      assert.equal(refused.fields.code, 'invalid-transition')
      assert.equal(refused.fields.details.reason, 'plan-attempt-active')
      const after = await observableSnapshot(harness)
      assert.equal(after.revision, beforeActive.revision)
      assert.deepEqual(after.attemptLog, beforeActive.attemptLog)
      assert.deepEqual(after.missions, beforeActive.missions)
      assert.equal(after.activityRows, beforeActive.activityRows)
    }
    const beforeSchedulerOwned = await observableSnapshot(harness)
    for (const method of CHOICES) {
      const refused = await choice(harness, method, { attemptId: scheduled.attemptId, reason: `cannot ${method} scheduler-owned work`, callRef: `scheduler-owned-${method}` })
      assert.equal(refused.ok, false)
      assert.equal(refused.fields.code, 'invalid-transition')
      assert.equal(refused.fields.details.reason, 'plan-attempt-not-manual')
      const after = await observableSnapshot(harness)
      assert.equal(after.revision, beforeSchedulerOwned.revision)
      assert.deepEqual(after.attemptLog, beforeSchedulerOwned.attemptLog)
      assert.deepEqual(after.missions, beforeSchedulerOwned.missions)
      assert.equal(after.activityRows, beforeSchedulerOwned.activityRows)
    }
    const missing = await choice(harness, 'returnForRetry', { attemptId: 'plan-attempt-999-M1-worker', reason: 'unknown id must refuse', callRef: 'missing-id' })
    assert.equal(missing.ok, false)
    assert.equal(missing.fields.code, 'invalid-transition')
    assert.equal(missing.fields.details.reason, 'plan-attempt-missing')
    const afterMissing = await observableSnapshot(harness)
    assert.equal(afterMissing.revision, beforeSchedulerOwned.revision)
    assert.deepEqual(afterMissing.attemptLog, beforeSchedulerOwned.attemptLog)
    assert.equal(harness.subagents.activations.length, 2, 'only manual M1 and scheduler M2 were launched')

    // A superseded failed manual attempt is stale once a newer manual attempt exists.
    const failedM3 = await failManual(harness, { missionId: 'M3' })
    const oldM3 = failedM3.attempt
    const freshM3 = await spawnManual(harness, { missionId: 'M3', hold: true, reason: 'newer explicit manual attempt on M3' })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M3').length, 2)
    assert.equal(freshM3.attempt.state, 'active')
    const beforeStale = await observableSnapshot(harness)
    for (const method of CHOICES) {
      const refused = await choice(harness, method, { attemptId: oldM3.attemptId, reason: `stale ${method} must refuse`, callRef: `stale-${method}` })
      assert.equal(refused.ok, false)
      assert.equal(refused.fields.code, 'invalid-transition')
      assert.equal(refused.fields.details.reason, 'plan-attempt-stale')
      const after = await observableSnapshot(harness)
      assert.equal(after.revision, beforeStale.revision)
      assert.deepEqual(after.attemptLog, beforeStale.attemptLog)
      assert.deepEqual(after.missions, beforeStale.missions)
      assert.equal(after.activityRows, beforeStale.activityRows)
    }
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#450 terminal and completed nodes refuse choices without writes and preserve the held ownership/history', async () => {
  for (const terminalStatus of ['merged', 'abandoned', 'completed']) {
    await withHarness(CONFIG, async (harness) => {
      const clock = installClock(harness)
      await planOne(harness)
      const failed = await failManual(harness)
      const old = failed.attempt
      await editState(harness.tower, (draft) => {
        draft.missions.find((mission) => mission.id === 'M1').status = terminalStatus
      })
      const before = await observableSnapshot(harness)
      for (const method of CHOICES) {
        const refused = await choice(harness, method, { attemptId: old.attemptId, reason: `cannot ${method} on ${terminalStatus} node`, callRef: `terminal-${terminalStatus}-${method}` })
        assert.equal(refused.ok, false, `${terminalStatus}/${method}`)
        assert.equal(refused.fields.code, 'invalid-transition')
        assert.equal(refused.fields.details.reason, terminalStatus === 'completed' ? 'plan-node-completed' : 'plan-node-terminal')
        const after = await observableSnapshot(harness)
        assert.equal(after.revision, before.revision)
        assert.deepEqual(after.attemptLog, before.attemptLog)
        assert.deepEqual(after.missions, before.missions)
        assert.equal(after.activityRows, before.activityRows)
      }
      assert.equal(before.state.plan.attemptLog[0].owner, 'manual')
      assert.equal(before.state.plan.attemptLog[0].ownershipHistory.length, 1)
      assert.equal(harness.subagents.activations.length, 1)
    })
  }
})

test('#450 non-plan legacy missions keep lifecycle updates and new controls are plan-only refusals; generic plan lifecycle patches cannot bypass held choices', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failed = await failManual(harness)
    const old = failed.attempt
    const before = await observableSnapshot(harness)
    const patches = [
      { missionId: 'M1', status: 'planned' },
      { missionId: 'M1', status: 'paused', pauseCause: 'user' },
      { missionId: 'M1', status: 'active' },
      { missionId: 'M1', status: 'blocked', blocker: 'trying to take over via status patch' },
      { missionId: 'M1', clearBlockers: true },
    ]
    for (const patch of patches) {
      const refused = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify(patch)})`, harness.exec)
      assert.equal(refused.ok, false, JSON.stringify(patch))
      assert.equal(refused.fields.code, 'invalid-transition')
      assert.match(refused.output, /plan-bearing|lifecycle|mission\.hotEdit|ownership/i)
      const after = await observableSnapshot(harness)
      assert.deepEqual(after.attemptLog, before.attemptLog)
      assert.deepEqual(after.missions, before.missions)
    }
    const batch = await callFacade(harness.tools, `tower.mission.updateMany({ missions: [{ missionId: 'M1', status: 'planned' }, { missionId: 'M1', note: 'must not apply atomically' }] })`, harness.exec)
    assert.equal(batch.ok, false)
    assert.equal(batch.fields.code, 'invalid-transition')
    const afterBatch = await observableSnapshot(harness)
    assert.deepEqual(afterBatch.attemptLog, before.attemptLog)
    assert.deepEqual(afterBatch.missions, before.missions)
    assert.equal(harness.subagents.activations.length, 1)
    const stillHeld = await harness.tick({ now: clock.now() + 1000 })
    assert.equal(stillHeld.actions.some((entry) => entry.missionId === 'M1'), false, 'refused generic patches did not bypass the held manual claim')
    const stillHeldState = await harness.tower.load({ persist: false })
    assert.equal(stillHeldState.plan.attemptLog[0].owner, 'manual')
    assert.equal(stillHeldState.plan.attemptLog[0].ownershipHistory.length, 1)
    assert.equal(stillHeldState.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'manual-attempt-held')

    // Remove the plan/scheduler slices: legacy non-plan behavior is unchanged.
    await editState(harness.tower, (draft) => {
      delete draft.plan
      delete draft.scheduler
      const mission = draft.missions.find((entry) => entry.id === 'M1')
      mission.status = 'planned'
      mission.owner = null
    })
    const legacyBefore = await observableSnapshot(harness)
    assert.equal(legacyBefore.state.plan, undefined)
    for (const method of CHOICES) {
      const refused = await choice(harness, method, { attemptId: old.attemptId, reason: `non-plan ${method} refused`, callRef: `nonplan-${method}` })
      assert.equal(refused.ok, false, `${method} is plan-only`)
      assert.equal(refused.fields.code, 'invalid-transition')
      assert.equal(refused.fields.details.reason, 'plan-node-not-plan')
      assert.match(refused.output, /plan/i)
      const after = await observableSnapshot(harness)
      assert.equal(after.revision, legacyBefore.revision)
      assert.equal(after.state.plan, undefined)
      assert.deepEqual(after.missions, legacyBefore.missions)
      assert.equal(after.activityRows, legacyBefore.activityRows)
    }
    const toActive = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", status: "active" })', harness.exec)
    assert.equal(toActive.ok, true, toActive.output)
    const toPaused = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", status: "paused", pauseCause: "user" })', harness.exec)
    assert.equal(toPaused.ok, true, toPaused.output)
    const reopenedLegacy = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", status: "active" })', harness.exec)
    assert.equal(reopenedLegacy.ok, true, reopenedLegacy.output)
    const legacyAfter = await harness.tower.load({ persist: false })
    assert.equal(legacyAfter.missions.find((mission) => mission.id === 'M1').status, 'active')
    assert.equal(legacyAfter.plan, undefined)
    assert.equal(legacyAfter.plan?.attemptLog, undefined)
    assert.equal(legacyAfter.plan?.attemptLog?.[0]?.ownershipHistory?.length, undefined)
    assert.equal(harness.subagents.activations.length, 1)
  })
})

test('#450 R489/F369-1: release-choice operator actor, reason and callRef never leak to worker/reviewer/survey scheduler projections, activity, events or messages; tower receipt and full audit keep them', async () => {
  const OPERATOR_ACTOR = 'operator-sentinel-7731'
  const OPERATOR_REASON = 'OPERATOR-NARRATIVE-SENSITIVE-7731'
  const OPERATOR_REF = 'ref-secret-01'
  const sentinels = [OPERATOR_ACTOR, OPERATOR_REASON, OPERATOR_REF]
  for (const method of ['releaseWithoutRetry', 'releaseOwnership']) {
    await withHarness(CONFIG, async (harness) => {
      const clock = installClock(harness)
      await planOne(harness)
      const failed = await failManual(harness)
      const old = failed.attempt
      // A real tower-role roster actor distinct from the default 'tower' name, so
      // the actor sentinel is unambiguous in every serialized projection.
      await editState(harness.tower, (state) => {
        state.roster.push({ name: OPERATOR_ACTOR, role: 'tower', agentId: 'operator-agent-7731', missionId: null, parentSessionId: 'owner-1', state: 'active', lastEvent: 'tower' })
        state.roster.push({ name: 'reviewer-m1', role: 'reviewer', agentId: 'reviewer-agent-1', missionId: 'M1', parentSessionId: 'owner-1', state: 'inactive', lastEvent: 'reviewer' })
      })
      const operatorExec = execForAgent(harness, 'operator-agent-7731')
      const reviewerExec = execForAgent(harness, 'reviewer-agent-1')
      // The failed attempt's own worker, read through the survey preset projection.
      const surveyExec = execForAgent(harness, failed.row.agentId)
      surveyExec.agent.session.header.agentPreset = 'tower-survey'

      const chosenAt = clock.now()
      const chosen = await choice(harness, method, { attemptId: old.attemptId, reason: OPERATOR_REASON, callRef: OPERATOR_REF }, operatorExec)
      assert.equal(chosen.ok, true, chosen.output)
      assert.equal(chosen.fields.actor, OPERATOR_ACTOR, 'tower receipt names the operator')
      assert.equal(chosen.fields.actorRole, 'tower')
      assert.equal(chosen.fields.reason, OPERATOR_REASON)
      assert.equal(chosen.fields.ref, OPERATOR_REF)

      // One normal scheduler tick materializes the release gate, attention row,
      // automatic event and activity lines.
      const tick = await harness.tick({ now: clock.now() + 1000 })
      assert.deepEqual(tick.actions, [], `${method} never schedules anything`)
      const state = await harness.tower.load({ persist: false })
      const expectedBlock = method === 'releaseWithoutRetry' ? 'released-without-retry' : 'ownership-released'
      const blockedRow = state.scheduler.blocked.find((entry) => entry.missionId === 'M1')
      assert.equal(blockedRow?.reason, expectedBlock)
      assert.ok(blockedRow.detail, 'a neutral non-operator-safe blocked detail still exists')
      const attentionRow = state.scheduler.needsHuman.find((entry) => entry.missionId === 'M1' && entry.kind === 'manual-claim-released')
      assert.ok(attentionRow, 'the release attention row exists')
      assert.ok(attentionRow.reason, 'a neutral non-operator-safe needsHuman reason still exists')
      for (const sentinel of sentinels) {
        assert.equal(blockedRow.detail.includes(sentinel), false, `persisted blocked detail leaks ${sentinel}`)
        assert.equal(attentionRow.reason.includes(sentinel), false, `persisted needsHuman reason leaks ${sentinel}`)
        assert.equal(JSON.stringify(state.events ?? []).includes(sentinel), false, `events leak ${sentinel}`)
        assert.equal(JSON.stringify(state.messages ?? []).includes(sentinel), false, `messages leak ${sentinel}`)
        assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').includes(sentinel), false, `activity leaks ${sentinel}`)
      }

      // The tower-only audit retains actor, role, at, ref and the required reason.
      const audited = state.plan.attemptLog.find((entry) => entry.attemptId === old.attemptId).ownershipHistory.at(-1)
      assert.equal(audited.action, ACTIONS[method])
      assert.equal(audited.actor, OPERATOR_ACTOR)
      assert.equal(audited.role, 'tower')
      assert.equal(audited.at, chosenAt)
      assert.equal(audited.ref, OPERATOR_REF)
      assert.equal(audited.reason, OPERATOR_REASON)

      // The tower operator still reads scheduler status and the full attempt replay audit.
      const operatorStatus = await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', operatorExec)
      assert.equal(operatorStatus.blocked.find((entry) => entry.missionId === 'M1')?.reason, expectedBlock)
      const operatorReplay = await planDagAttempt(harness, old.attemptId, operatorExec)
      assert.equal(operatorReplay.available, true)
      assert.deepEqual(operatorReplay.ownershipHistory.at(-1), audited)
      assert.equal(operatorReplay.ownershipHistory.at(-1).actor, OPERATOR_ACTOR)
      assert.equal(operatorReplay.ownershipHistory.at(-1).reason, OPERATOR_REASON)
      assert.equal(operatorReplay.ownershipHistory.at(-1).ref, OPERATOR_REF)

      // Every non-tower read projection stays free of the operator narrative.
      const readers = [
        ['own failed worker', failed.workerExec],
        ['reviewer', reviewerExec],
        ['survey', surveyExec],
      ]
      const reads = [
        ['schedulerStatus', 'tower.mission.schedulerStatus({})'],
        ['planDag', 'tower.mission.planDag({ limit: 5 })'],
        ['planDag attempt replay', `tower.mission.planDag(${JSON.stringify({ attemptId: old.attemptId })})`],
      ]
      for (const [label, exec] of readers) {
        for (const [name, expression] of reads) {
          const read = await callFacade(harness.tools, expression, exec)
          const serialized = JSON.stringify(read)
          for (const sentinel of sentinels) {
            assert.equal(serialized.includes(sentinel), false, `${label} ${name} leaks operator sentinel ${sentinel}`)
          }
          if (name === 'schedulerStatus' || name === 'planDag') {
            const blocked = read.blocked?.find((entry) => entry.missionId === 'M1')
            assert.equal(blocked?.reason, expectedBlock, `${label} ${name} keeps the neutral release reason`)
            assert.ok(blocked?.detail && !sentinels.some((s) => blocked.detail.includes(s)), `${label} ${name} blocked detail is actor/reason-neutral`)
            const nh = read.needsHuman?.find((entry) => entry.kind === 'manual-claim-released')
            assert.ok(nh?.reason && !sentinels.some((s) => nh.reason.includes(s)), `${label} ${name} needsHuman reason is actor/reason-neutral`)
          }
        }
        // mission.get returns a large status envelope; project only its bounded
        // mission activity tail so the tower_script output limit is not hit.
        const activityRead = await script(harness.tools, [
          'const v = await tower.mission.get({ missionId: "M1" })',
          'const rows = (v.detail?.activity ?? v.activity ?? []).slice(-30)',
          'inspect(JSON.stringify(rows))',
          'return rows',
        ].join('\n'), exec)
        assert.equal(activityRead.ok, true, activityRead.output)
        for (const sentinel of sentinels) {
          assert.equal(String(activityRead.output).includes(sentinel), false, `${label} mission.get activity leaks operator sentinel ${sentinel}`)
        }
      }
      // Defense in depth: scheduler rows persisted by an older build with the
      // leaky wording are still sanitized for every non-operator reader.
      await editState(harness.tower, (draft) => {
        const blocked = draft.scheduler.blocked.find((entry) => entry.missionId === 'M1')
        blocked.detail = `legacy leak ${OPERATOR_ACTOR} ${OPERATOR_REF} ${OPERATOR_REASON}`
        const attention = draft.scheduler.needsHuman.find((entry) => entry.missionId === 'M1' && entry.kind === 'manual-claim-released')
        attention.reason = `legacy attention ${OPERATOR_ACTOR} ${OPERATOR_REF} ${OPERATOR_REASON}`
      })
      for (const [label, exec] of readers) {
        for (const expression of ['tower.mission.schedulerStatus({})', 'tower.mission.planDag({ limit: 5 })']) {
          const read = await callFacade(harness.tools, expression, exec)
          const serialized = JSON.stringify(read)
          for (const sentinel of sentinels) {
            assert.equal(serialized.includes(sentinel), false, `${label} legacy persisted scheduler row leaks operator sentinel ${sentinel}`)
          }
        }
      }
      const operatorLegacy = await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', operatorExec)
      assert.match(operatorLegacy.blocked.find((entry) => entry.missionId === 'M1').detail, /legacy leak/, 'tower-only read still sees the durable scheduler row verbatim')
      assert.equal(harness.subagents.activations.length, 1, 'only the original manual attempt ever launched')
      assert.doesNotThrow(() => validateState(structuredClone(state)))
    })
  }
})
