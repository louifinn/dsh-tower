// M365 / #446: manual spawn, wake and warm resume register durable
// manual-owned plan attempts; plain steering is ownership-neutral; lifecycle
// patches, completed/terminal/legacy nodes and over-budget calls fail closed.
// Real temp Git repos + real tower_script + fake Host/catalog services.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-manual-owner-home-'))
process.env.DSH_HOME = home
const {
  makeHarness,
  disposeHarness,
  callFacade,
  facadeRejects,
  waitFor,
  waitForWorkerSettled,
  workerRow,
  git,
} = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { canonicalPlanDigest } = await import('../domain/plan/revisions.js')
const { makeTransferHarness, execForAgent } = await import('./helpers/ownership-transfer-harness.mjs')
const { registerComponent } = await import('../host/capability-registry.js')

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

async function planOne(harness, missions = [{ title: 'Manual owned build', scope: ['src/a.js'], tasks: ['a'] }]) {
  const result = await callFacade(harness.tools, `tower.mission.plan({ missions: ${JSON.stringify(missions)} })`, harness.exec)
  assert.equal(result.ok, true, result.output)
  return result
}

async function spawn(harness, args, exec = harness.exec) {
  return callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify(args)})`, exec)
}

async function send(harness, args, exec = harness.exec) {
  return callFacade(harness.tools, `tower.agent.send(${JSON.stringify(args)})`, exec)
}

async function withHarness(config, fn) {
  const harness = await makeHarness(config)
  try {
    return await fn(harness)
  } finally {
    disposeHarness(harness)
    removeTemp(harness.root)
  }
}

async function withTransferHarness(config, fn) {
  const harness = await makeTransferHarness(config)
  try {
    return await fn(harness)
  } finally {
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

/** A stopped/ended manual worker on M1 with a globally paused campaign and one accepted wake. */
async function pausedCampaignWokenWorker(harness) {
  await planOne(harness, [
    { title: 'Manual rework node', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Independent scheduled node', scope: ['src/b.js'], tasks: ['b'] },
  ])
  harness.subagents.setHold(false)
  const first = await spawn(harness, { missionId: 'M1', reason: 'first manual attempt settles inactive' })
  assert.equal(first.ok, true, first.output)
  const settled = await waitForWorkerSettled(harness.tower, 'M1')
  await waitFor(async () => (await harness.tower.load({ persist: false })).plan.attemptLog[0]?.state === 'terminal', { label: 'first manual attempt terminal' })
  const paused = await callFacade(harness.tools, 'tower.mission.pauseScheduler({ reason: "campaign paused while a worker is woken manually" })', harness.exec)
  assert.equal(paused.ok, true, paused.output)
  let state = await harness.tower.load({ persist: false })
  assert.equal(state.scheduler.workflow.status, 'paused')
  assert.equal(state.missions.find((mission) => mission.id === 'M2').status, 'planned')
  const row = settled.row
  const woken = await send(harness, {
    to: row.name,
    subject: 'rework under a paused campaign',
    body: 'continue the rework',
    wake: true,
    reason: 'operator explicitly resumes the stopped worker while the scheduler is paused',
  })
  assert.equal(woken.ok, true, woken.output)
  assert.equal(woken.fields.deliveries[0].woke, true)
  assert.equal(woken.fields.deliveries[0].planOwner, 'manual')
  assert.equal(woken.fields.deliveries[0].planAttemptId, 'plan-attempt-2-M1-worker')
  state = await harness.tower.load({ persist: false })
  return { row, woken, state }
}

/** The woken worker is observed running in both the Host registry and the subagent catalog. */
function observeWokenWorkerRunning(harness, row) {
  harness.subagents.setActivity(row.agentId, 'running')
  harness.liveAgents.set(row.agentId, { id: row.agentId, status: 'running' })
}

/** The woken worker's turn ends and the authoritative catalog reports it idle. */
async function observeWokenWorkerIdle(harness, row) {
  harness.subagents.setActivity(row.agentId, 'inactive')
  harness.liveAgents.set(row.agentId, { id: row.agentId, status: 'idle' })
  return harness.tower.sweepRoster({ staleMs: 1000, activity: { [row.agentId]: 'inactive' }, authoritative: true })
}

test('manual spawn records a distinct manual-owned attempt with frozen input and audit before Host activation', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    harness.subagents.setHold(true)
    let observedBeforeActivation = null
    const activate = harness.subagents.startActivation.bind(harness.subagents)
    harness.subagents.startActivation = async (input) => {
      observedBeforeActivation = await harness.tower.load({ persist: false })
      return activate(input)
    }
    const spawned = await spawn(harness, { missionId: 'M1', reason: 'operator starts the manual attempt' })
    assert.equal(spawned.ok, true, spawned.output)
    assert.equal(spawned.fields.planAttemptId, 'plan-attempt-1-M1-worker')
    // The durable attempt existed before the Host launch call was made.
    assert.equal(observedBeforeActivation.plan.attemptLog.length, 1, 'manual attempt was committed before Host activation')
    assert.equal(harness.subagents.activations.length, 1)
    const state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.attemptId, 'plan-attempt-1-M1-worker')
    assert.equal(attempt.seq, 1)
    assert.equal(attempt.missionId, 'M1')
    assert.equal(attempt.role, 'worker')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.source, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.planRevision, 1)
    assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
    assert.equal(attempt.inputSnapshot.id, 'M1')
    assert.equal(attempt.inputSnapshot.tasks[0].text, 'a')
    assert.equal(attempt.inputDigest.length, 64)
    assert.equal(attempt.ownershipHistory.length, 1)
    const acquire = attempt.ownershipHistory[0]
    assert.equal(acquire.action, 'acquire')
    assert.equal(acquire.owner, 'manual')
    assert.equal(acquire.actor, 'tower')
    assert.equal(acquire.role, 'tower')
    assert.equal(acquire.reason, 'operator starts the manual attempt')
    assert.match(acquire.ref, /^attempt-/)
    assert.equal(typeof acquire.at, 'number')
    assert.equal(attempt.runtimeRefs.rosterName, workerRow(state, 'M1').name)
    assert.equal(attempt.runtimeRefs.operationalAttemptId.length > 0, true)
    assert.equal(workerRow(state, 'M1').planAttemptId, attempt.attemptId)
    assert.equal(state.missions.find((mission) => mission.id === 'M1').status, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    // Public read/replay surface exposes the manual owner and audit chain.
    const dag = await callFacade(harness.tools, 'tower.mission.planDag({ attemptId: "plan-attempt-1-M1-worker" })', harness.exec)
    assert.equal(dag.planAttempts.total, 1)
    assert.equal(dag.planAttempts.entries[0].owner, 'manual')
    assert.equal(dag.planAttempt.owner, 'manual')
    assert.equal(dag.planAttempt.ownershipHistory[0].actor, 'tower')
    assert.deepEqual(dag.planAttempt.inputSnapshot, attempt.inputSnapshot)
  })
})

test('manual reviewer spawn on a completed plan node freezes reviewer role and the durable worker subject', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    harness.subagents.setHold(false)
    const workerSpawn = await spawn(harness, { missionId: 'M1' })
    assert.equal(workerSpawn.ok, true, workerSpawn.output)
    await waitForWorkerSettled(harness.tower, 'M1')
    await waitFor(async () => (await harness.tower.load({ persist: false })).plan.attemptLog[0]?.state === 'terminal', { label: 'worker attempt terminal' })
    const workerAttempt = (await harness.tower.load({ persist: false })).plan.attemptLog[0]
    await editState(harness.tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = Date.now()
    })
    harness.subagents.setHold(true)
    const reviewer = await spawn(harness, { missionId: 'M1', role: 'reviewer', reason: 'operator requests manual review' })
    assert.equal(reviewer.ok, true, reviewer.output)
    assert.equal(reviewer.fields.planAttemptId, 'plan-attempt-2-M1-reviewer')
    const state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[1]
    assert.equal(attempt.role, 'reviewer')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.planRevision, 1)
    assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
    assert.deepEqual(attempt.inputSnapshot.review.subject, { attemptId: workerAttempt.attemptId, planRevision: 1, inputDigest: workerAttempt.inputDigest })
    assert.equal(attempt.ownershipHistory[0].actor, 'tower')
    assert.equal(attempt.ownershipHistory[0].reason, 'operator requests manual review')
    assert.equal(state.missions[0].status, 'completed', 'review execution never reopens the completed worker node')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('plain steering to a running owned attempt delivers without changing ownership, attempt identity, snapshot or revision', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    harness.subagents.setHold(true)
    const spawned = await spawn(harness, { missionId: 'M1' })
    assert.equal(spawned.ok, true, spawned.output)
    const row = workerRow(await harness.tower.load({ persist: false }), 'M1')
    await waitFor(async () => {
      const state = await harness.tower.load({ persist: false })
      return state.roster.some((entry) => entry.agentId === row.agentId && entry.state === 'active')
    }, { label: 'running worker row' })
    const before = await harness.tower.load({ persist: false })
    const bytes = JSON.stringify(before.plan.attemptLog)
    const owner = before.missions[0].owner
    const generation = before.missions[0].ownerGeneration
    for (const wake of [false, true]) {
      const delivered = await send(harness, { to: row.name, subject: 'steer', body: `steer ${wake}`, wake })
      assert.equal(delivered.ok, true, delivered.output)
      assert.equal(delivered.fields.deliveries.length, 1)
      assert.equal(delivered.fields.deliveries[0].pushed, true)
      assert.equal(delivered.fields.deliveries[0].woke, false)
    }
    const after = await harness.tower.load({ persist: false })
    assert.equal(JSON.stringify(after.plan.attemptLog), bytes, 'steering never mutates or adds an attempt')
    assert.equal(after.plan.revision, before.plan.revision)
    assert.equal(after.missions[0].owner, owner)
    assert.equal(after.missions[0].ownerGeneration, generation)
    assert.equal(harness.subagents.sendCalls.length, 2)
    assert.equal(harness.subagents.interrupts.length, 0)
  })
})

test('wake of a stopped/ended worker registers a fresh manual-owned attempt before Host delivery and links its turn', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    harness.subagents.setHold(false)
    const first = await spawn(harness, { missionId: 'M1' })
    assert.equal(first.ok, true, first.output)
    const settled = await waitForWorkerSettled(harness.tower, 'M1')
    await waitFor(async () => {
      const state = await harness.tower.load({ persist: false })
      return state.plan.attemptLog[0]?.state === 'terminal'
    }, { label: 'first manual attempt terminal' })
    const old = (await harness.tower.load({ persist: false })).plan.attemptLog[0]
    let duringHostCall = null
    harness.subagents.state.onSendMessage = async () => {
      duringHostCall = await harness.tower.load({ persist: false })
    }
    const row = settled.row
    const delivered = await send(harness, {
      to: row.name,
      subject: 'resume work',
      body: 'continue with a new owned attempt',
      wake: true,
      reason: 'operator explicitly resumes the stopped worker',
    })
    assert.equal(delivered.ok, true, delivered.output)
    assert.equal(delivered.fields.deliveries.length, 1)
    const receipt = delivered.fields.deliveries[0]
    assert.equal(receipt.pushed, true)
    assert.equal(receipt.woke, true)
    assert.equal(receipt.planAttemptId, 'plan-attempt-2-M1-worker')
    assert.equal(receipt.planOwner, 'manual')
    assert.equal(duringHostCall.plan.attemptLog.length, 2, 'the wake attempt was durable before sendMessage')
    const state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const second = state.plan.attemptLog[1]
    assert.notEqual(second.attemptId, old.attemptId)
    assert.equal(second.seq, 2)
    assert.equal(second.owner, 'manual')
    assert.equal(second.source, 'manual')
    assert.equal(second.planRevision, 1)
    assert.equal(second.inputDigest, canonicalPlanDigest(second.inputSnapshot))
    assert.deepEqual(second.inputSnapshot, old.inputSnapshot, 'unchanged plan input freezes to the same canonical snapshot')
    assert.equal(second.ownershipHistory[0].actor, 'tower')
    assert.equal(second.ownershipHistory[0].role, 'tower')
    assert.equal(second.ownershipHistory[0].reason, 'operator explicitly resumes the stopped worker')
    assert.equal(second.ownershipHistory[0].ref, receipt.messageId ?? state.messages.at(-1).id)
    assert.equal(second.runtimeRefs.turnId, state.turns.at(-1).id)
    assert.equal(state.turns.at(-1).planAttemptId, second.attemptId)
    assert.equal(state.roster.find((entry) => entry.name === row.name).planAttemptId, second.attemptId)
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].owner, row.name)
    assert.equal(state.missions[0].ownerGeneration, (old.ownershipHistory.length ? 1 : 0) + 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('completed node refuses wake and warm resume without a fresh accepted revision, then accepts wake after append-only hotEdit revision', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    harness.subagents.setHold(false)
    const first = await spawn(harness, { missionId: 'M1' })
    assert.equal(first.ok, true, first.output)
    const settled = await waitForWorkerSettled(harness.tower, 'M1')
    await waitFor(async () => (await harness.tower.load({ persist: false })).plan.attemptLog[0]?.state === 'terminal', { label: 'attempt terminal' })
    await editState(harness.tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = Date.now()
    })
    const before = await harness.tower.load({ persist: false })
    const refused = await send(harness, { to: settled.row.name, subject: 'wake completed', body: 'do more', wake: true })
    assert.equal(refused.ok, false)
    assert.equal(refused.fields.code, 'invalid-transition')
    assert.match(refused.output, /completed|new revision|mission\.hotEdit|retask/i)
    const afterRefusal = await harness.tower.load({ persist: false })
    assert.equal(afterRefusal.revision, before.revision, 'refused completed wake writes nothing')
    assert.equal(afterRefusal.plan.attemptLog.length, 1)
    assert.equal(afterRefusal.messages.length, before.messages.length)
    assert.equal(harness.subagents.sendCalls.length, 0)
    const warmRefused = await spawn(harness, { missionId: 'M1', context: `worker:${settled.row.name}` })
    assert.equal(warmRefused.ok, false)
    assert.equal((await harness.tower.load({ persist: false })).plan.attemptLog.length, 1)
    // A revision that only changes another node or annotates this one is not new work.
    const unrelated = await callFacade(harness.tools, `tower.mission.hotEdit({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'still no new work' }] })`, harness.exec)
    assert.equal(unrelated.ok, true, unrelated.output)
    const stillRefused = await send(harness, { to: settled.row.name, subject: 'wake annotated', body: 'no new work', wake: true })
    assert.equal(stillRefused.ok, false)
    assert.match(stillRefused.output, /completed|new revision|mission\.hotEdit|retask/i)
    // Append-only completed-node retask is the accepted future revision supplying new work.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit({ expectedRevision: 2, operations: [{ op: 'retask', missionId: 'M1', tasks: ['a', 'new appended task'] }], note: 'append future work' })`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 3)
    const woken = await send(harness, { to: settled.row.name, subject: 'wake with new work', body: 'execute appended task', wake: true, reason: 'new accepted revision supplies work' })
    assert.equal(woken.ok, true, woken.output)
    assert.equal(woken.fields.deliveries[0].woke, true)
    assert.equal(woken.fields.deliveries[0].planAttemptId, 'plan-attempt-2-M1-worker')
    const state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[1]
    assert.equal(attempt.planRevision, 3)
    assert.notEqual(attempt.attemptId, state.plan.attemptLog[0].attemptId)
    assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
    assert.deepEqual(attempt.inputSnapshot.tasks.map((task) => task.text), ['a', 'new appended task'])
    assert.equal(state.missions[0].status, 'active')
    assert.equal(harness.subagents.sendCalls.length, 1)
  })
})

test('eligible wake on paused and blocked plan nodes registers manual attempts and clears only the scheduling gate state', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness, [
      { title: 'Paused work', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Blocked work', scope: ['src/b.js'], tasks: ['b'] },
    ])
    for (const [missionId, name, agentId] of [['M1', 'paused-worker', 'agent-paused'], ['M2', 'blocked-worker', 'agent-blocked']]) {
      await harness.tower.recordSpawn({
        missionId, name, role: 'worker', agentId, parentSessionId: 'owner-1', cwd: harness.repo, branch: null,
      })
      harness.subagents.setActivity(agentId, 'inactive')
    }
    await editState(harness.tower, (draft, now) => {
      const paused = draft.missions.find((entry) => entry.id === 'M1')
      paused.status = 'paused'
      paused.pauseCause = 'failure'
      paused.updatedAt = now
      draft.roster.find((entry) => entry.name === 'paused-worker').state = 'inactive'
      const blocked = draft.missions.find((entry) => entry.id === 'M2')
      blocked.status = 'blocked'
      blocked.blockers = ['worker-died: previous attempt ended']
      blocked.updatedAt = now
      draft.roster.find((entry) => entry.name === 'blocked-worker').state = 'inactive'
    })
    const pausedWake = await send(harness, { to: 'paused-worker', subject: 'resume paused', body: 'start', wake: true, reason: 'paused node operator resume' })
    assert.equal(pausedWake.ok, true, pausedWake.output)
    assert.equal(pausedWake.fields.deliveries[0].woke, true)
    assert.equal(pausedWake.fields.deliveries[0].planAttemptId, 'plan-attempt-1-M1-worker')
    const blockedWake = await send(harness, { to: 'blocked-worker', subject: 'resume blocked', body: 'start', wake: true, reason: 'blocked node operator resume' })
    assert.equal(blockedWake.ok, true, blockedWake.output)
    assert.equal(blockedWake.fields.deliveries[0].woke, true)
    assert.equal(blockedWake.fields.deliveries[0].planAttemptId, 'plan-attempt-2-M2-worker')
    const state = await harness.tower.load({ persist: false })
    const paused = state.missions.find((entry) => entry.id === 'M1')
    const blocked = state.missions.find((entry) => entry.id === 'M2')
    assert.equal(paused.status, 'active')
    assert.equal(paused.pauseCause, undefined)
    assert.equal(blocked.status, 'active')
    assert.deepEqual(blocked.blockers, [])
    assert.equal(state.plan.attemptLog.length, 2)
    assert.deepEqual(state.plan.attemptLog.map((attempt) => [attempt.missionId, attempt.owner, attempt.planRevision]), [['M1', 'manual', 1], ['M2', 'manual', 1]])
    assert.equal(harness.subagents.sendCalls.length, 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('terminal, legacy active-unowned, out-of-role and worker-caller attempts are refused with no partial attempt or Host side effect', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness, [
      { title: 'Work', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Terminal work', scope: ['src/b.js'], tasks: ['b'] },
    ])
    // Terminal node: no manual spawn and no attempt.
    await editState(harness.tower, (state) => {
      const mission = state.missions.find((entry) => entry.id === 'M2')
      mission.status = 'merged'
      mission.mergedAt = Date.now()
      mission.mergedCommit = 'f'.repeat(40)
    })
    const terminalSpawn = await spawn(harness, { missionId: 'M2' })
    assert.equal(terminalSpawn.ok, false)
    assert.match(terminalSpawn.output, /merged|terminal|abandoned|hotEdit|new node/i)
    assert.equal((await harness.tower.load({ persist: false })).plan.attemptLog.length, 0)
    assert.equal(harness.subagents.activations.length, 0)
    // Out-of-role: a reviewer cannot be spawned for a planned node.
    const reviewerSpawn = await spawn(harness, { missionId: 'M1', role: 'reviewer' })
    assert.equal(reviewerSpawn.ok, false)
    assert.match(reviewerSpawn.output, /reviewer|completed|prerequisite/i)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 0)
    assert.equal(state.roster?.length ?? 0, 0)
    assert.equal(harness.subagents.activations.length, 0)
    // Legacy active-unowned: raw active mission and stopped roster row, no durable attempt provenance.
    const legacy = await harness.tower.recordSpawn({
      missionId: 'M1', name: 'legacy-worker', role: 'worker', agentId: 'agent-legacy',
      parentSessionId: 'owner-1', cwd: harness.repo, branch: null,
    })
    await editState(harness.tower, (draft) => {
      const mission = draft.missions.find((entry) => entry.id === 'M1')
      mission.owner = legacy.name
      const row = draft.roster.find((entry) => entry.name === 'legacy-worker')
      row.state = 'inactive'
    })
    const beforeLegacy = await harness.tower.load({ persist: false })
    assert.equal(beforeLegacy.plan.attemptLog.length, 0)
    const legacyWake = await send(harness, { to: 'legacy-worker', subject: 'wake legacy', body: 'adopt?', wake: true })
    assert.equal(legacyWake.ok, false)
    assert.equal(legacyWake.fields.code, 'invalid-transition')
    assert.match(legacyWake.output, /active-unowned|legacy|provenance|explicit/i)
    assert.equal((await harness.tower.load({ persist: false })).revision, beforeLegacy.revision)
    assert.equal(harness.subagents.sendCalls.length, 0)
    const legacySpawn = await spawn(harness, { missionId: 'M1' })
    assert.equal(legacySpawn.ok, false)
    assert.match(legacySpawn.output, /active-unowned|legacy|provenance|explicit/i)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 0)
    assert.equal(harness.subagents.activations.length, 0)
    // A worker caller cannot acquire ownership by waking a stopped plan worker.
    await editState(harness.tower, (draft, now) => {
      draft.missions.find((entry) => entry.id === 'M1').status = 'paused'
      draft.roster.push({
        ...draft.roster.find((entry) => entry.name === 'legacy-worker'),
        name: 'worker-sender', agentId: 'agent-sender', state: 'active', spawnedAt: now,
      })
    })
    const beforeWorkerWake = await harness.tower.load({ persist: false })
    const workerExec = { agent: { id: 'agent-sender', session: { header: { cwd: harness.repo } } }, signal: new AbortController().signal }
    const workerWake = await facadeRejects(harness.tools, `tower.agent.send({ to: 'legacy-worker', subject: 'wake', body: 'take ownership', wake: true })`, workerExec)
    assert.match(String(workerWake.output), /not-authorized|authorised Tower|only the tower|ownership/i)
    const afterWorkerWake = await harness.tower.load({ persist: false })
    assert.equal(afterWorkerWake.revision, beforeWorkerWake.revision, 'unauthorized wake leaves state untouched')
    assert.equal(afterWorkerWake.plan.attemptLog.length, 0)
    assert.equal(afterWorkerWake.messages.length, beforeWorkerWake.messages.length)
    assert.equal(harness.subagents.sendCalls.length, 0)
  })
})

test('generic mission.update/updateMany lifecycle patches on plan nodes are refused with guidance while metadata and hot edits still work; non-plan legacy is unchanged', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness, [
      { title: 'Primary work', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Neighbour metadata', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const before = await harness.tower.load({ persist: false })
    for (const patch of [
      { missionId: 'M1', status: 'active' },
      { missionId: 'M1', status: 'paused', pauseCause: 'user' },
      { missionId: 'M1', clearBlockers: true },
      { missionId: 'M1', blocker: 'hold execution' },
    ]) {
      const result = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify(patch)})`, harness.exec)
      assert.equal(result.ok, false, JSON.stringify(patch))
      assert.equal(result.fields.code, 'invalid-transition')
      assert.match(result.output, /plan-bearing|lifecycle|mission\.hotEdit|agent\.spawn|ownership/i)
    }
    const batch = await callFacade(harness.tools, `tower.mission.updateMany({ missions: [
      { missionId: 'M1', status: 'active' },
      { missionId: 'M2', note: 'must not apply atomically' }
    ] })`, harness.exec)
    assert.equal(batch.ok, false)
    assert.equal(batch.fields.code, 'invalid-transition')
    const refusedState = await harness.tower.load({ persist: false })
    assert.equal(refusedState.revision, before.revision, 'all refused updates wrote nothing')
    assert.equal(refusedState.missions.find((mission) => mission.id === 'M1').status, 'planned')
    assert.equal((refusedState.missions.find((mission) => mission.id === 'M2').notes ?? []).some((note) => /must not apply/.test(note)), false)
    // Generic metadata and task progress remain allowed.
    const metadata = await callFacade(harness.tools, `tower.mission.update({ missionId: 'M1', note: 'operator metadata note', taskStart: 'a' })`, harness.exec)
    assert.equal(metadata.ok, true, metadata.output)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'planned')
    assert.equal(state.missions[0].tasks[0].status, 'in_progress')
    assert.equal(state.missions[0].notes.some((note) => /operator metadata note/.test(note)), true)
    // Ordinary planning edits use hotEdit.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'planning annotation' }] })`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 2)
    // Legacy non-plan mission keeps the historical status patch behavior.
    await editState(harness.tower, (draft) => {
      delete draft.plan
      delete draft.scheduler
      const mission = draft.missions.find((entry) => entry.id === 'M1')
      mission.status = 'planned'
      mission.owner = null
    })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan, undefined)
    const legacy = await callFacade(harness.tools, `tower.mission.update({ missionId: 'M1', status: 'active' })`, harness.exec)
    assert.equal(legacy.ok, true, legacy.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.plan, undefined)
  })
})

test('manual attempt over budget is refused before Host activation or roster reservation; capacity is shared with scheduled attempts', async () => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    await planOne(harness, [
      { title: 'First manual', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Second manual', scope: ['src/b.js'], tasks: ['b'] },
    ])
    harness.subagents.setHold(true)
    const first = await spawn(harness, { missionId: 'M1' })
    assert.equal(first.ok, true, first.output)
    const before = await harness.tower.load({ persist: false })
    const second = await spawn(harness, { missionId: 'M2' })
    assert.equal(second.ok, false)
    assert.equal(second.fields.code, 'worker-limit')
    assert.match(second.output, /live worker limit|maxLiveWorkers/i)
    const after = await harness.tower.load({ persist: false })
    assert.equal(after.plan.attemptLog.length, 1)
    assert.equal(after.plan.attemptLog.filter((attempt) => attempt.missionId === 'M2').length, 0)
    assert.equal(after.roster.some((row) => row.missionId === 'M2'), false, 'no roster reservation was created')
    assert.equal(harness.subagents.activations.length, 1, 'no second Host launch')
    assert.equal(after.revision, before.revision, 'over-budget refusal writes nothing')
    assert.doesNotThrow(() => validateState(structuredClone(after)))
  })
})

test('warm resume of a stopped worker on a plan node registers a fresh manual-owned attempt before sendMessage', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness, [{ title: 'Warm resume', scope: ['src/a.js'], tasks: ['do it'] }])
    harness.subagents.setHold(false)
    const first = await spawn(harness, { missionId: 'M1' })
    assert.equal(first.ok, true, first.output)
    const settled = await waitForWorkerSettled(harness.tower, 'M1')
    await waitFor(async () => (await harness.tower.load({ persist: false })).plan.attemptLog[0]?.state === 'terminal', { label: 'first attempt terminal' })
    const row = settled.row
    // Valid committed worker work makes the recorded checkout reusable in place.
    const worktree = (await harness.tower.load({ persist: false })).missions[0].worktree
    fs.writeFileSync(path.join(worktree.path, 'worked.txt'), 'committed work\n')
    git(worktree.path, ['add', 'worked.txt'])
    git(worktree.path, ['commit', '-m', 'worker progress'])
    harness.subagents.setCatalog([{ id: row.agentId, activity: 'inactive' }])
    let duringHostSend = null
    harness.subagents.state.onSendMessage = async () => {
      duringHostSend = await harness.tower.load({ persist: false })
    }
    const resumed = await spawn(harness, { missionId: 'M1', context: `worker:${row.name}`, environment: 'reuse', attemptId: 'warm-manual-1', reason: 'resume the stopped manual worker' })
    assert.equal(resumed.ok, true, resumed.output)
    assert.equal(resumed.fields.resumed, true)
    assert.equal(resumed.fields.planAttemptId, 'plan-attempt-2-M1-worker')
    assert.equal(duringHostSend.plan.attemptLog.length, 2, 'warm resume attempt was durable before Host sendMessage')
    const state = await harness.tower.load({ persist: false })
    const firstAttempt = state.plan.attemptLog[0]
    const second = state.plan.attemptLog[1]
    assert.notEqual(second.attemptId, firstAttempt.attemptId)
    assert.equal(second.owner, 'manual')
    assert.equal(second.source, 'manual')
    assert.equal(second.planRevision, 1)
    assert.equal(second.inputDigest, canonicalPlanDigest(second.inputSnapshot))
    assert.deepEqual(second.inputSnapshot, firstAttempt.inputSnapshot)
    assert.equal(second.ownershipHistory[0].actor, 'tower')
    assert.equal(second.ownershipHistory[0].role, 'tower')
    assert.equal(second.ownershipHistory[0].reason, 'resume the stopped manual worker')
    assert.equal(typeof second.ownershipHistory[0].at, 'number')
    assert.equal(second.runtimeRefs.rosterName, row.name)
    assert.equal(second.runtimeRefs.turnId, state.turns.at(-1).id)
    assert.equal(state.turns.at(-1).planAttemptId, second.attemptId)
    assert.equal(state.roster.find((entry) => entry.name === row.name).planAttemptId, second.attemptId)
    assert.equal(state.roster.find((entry) => entry.name === row.name).state, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#423 paused campaign: a manually woken stopped worker keeps ownership past attention ticks, triggers no scheduler action or interrupt, and its authoritative idle observation closes the wake turn truthfully', async () => {
  await withTransferHarness({ scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 2 } }, async (harness) => {
    const { row, state: afterWake } = await pausedCampaignWokenWorker(harness)
    const firstAttempt = afterWake.plan.attemptLog[0]
    const wakeAttempt = afterWake.plan.attemptLog[1]
    assert.equal(wakeAttempt.attemptId, 'plan-attempt-2-M1-worker')
    assert.equal(wakeAttempt.owner, 'manual')
    assert.equal(wakeAttempt.state, 'active')
    assert.equal(wakeAttempt.source, 'manual')
    assert.equal(wakeAttempt.runtimeRefs.agentId, row.agentId)
    const wakeTurn = afterWake.turns.find((turn) => turn.planAttemptId === wakeAttempt.attemptId)
    assert.ok(wakeTurn, 'the accepted wake opened and linked one turn to the manual attempt')
    assert.equal(wakeTurn.reason, 'wake')
    assert.equal(wakeTurn.closedAt, null)
    assert.equal(wakeTurn.outcome, null)
    let mission = afterWake.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active', 'the accepted wake cleared the scheduling gate and owns the live node')
    assert.equal(mission.owner, row.name)
    assert.equal(mission.ownerGeneration, 2)
    assert.equal(mission.pauseCause, undefined)
    assert.equal(afterWake.roster.find((entry) => entry.name === row.name).state, 'active')
    assert.equal(afterWake.roster.find((entry) => entry.name === row.name).planAttemptId, wakeAttempt.attemptId)
    assert.equal(afterWake.plan.attemptLog.length, 2)
    assert.equal(afterWake.scheduler.running.some((run) => run.missionId === 'M1'), false, 'a manual wake is never fabricated into a scheduler-owned run')
    assert.equal(afterWake.scheduler.needsHuman.some((entry) => entry.missionId === 'M1'), false)
    assert.doesNotThrow(() => validateState(structuredClone(afterWake)))

    // The worker keeps working longer than the default 30s attention tick.
    observeWokenWorkerRunning(harness, row)
    const tickTimes = [30_000, 60_000, 90_000].map((offset) => Date.now() + offset)
    let firstTick = null
    for (const now of tickTimes) {
      const tick = await harness.tick({ now })
      if (!firstTick) firstTick = tick
      const state = await harness.tower.load({ persist: false })
      assert.deepEqual(tick.actions, [], 'a globally paused campaign starts no DAG work')
      assert.equal((tick.attention ?? []).some((entry) => entry.missionId === 'M1' && /unowned|owner-preserved/.test(String(entry.kind))), false, 'no in-progress-unowned/active-unowned or owner-preserved attention for the live manual wake')
      assert.equal(state.scheduler.workflow.status, 'paused')
      assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1'), false)
      assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1'), false)
      assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1'), false, 'the live manual-owned node is not blocked or auto-paused')
      mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'active', 'global scheduler pause never auto-pauses the manually woken live worker')
      assert.equal(mission.pauseCause, undefined)
      assert.equal(mission.owner, row.name)
      assert.equal(mission.ownerGeneration, 2)
      assert.equal(state.missions.find((entry) => entry.id === 'M2').status, 'planned', 'the paused scheduler did not start the independent node')
      const liveAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttempt.attemptId)
      assert.equal(liveAttempt.state, 'active')
      assert.equal(liveAttempt.owner, 'manual')
      assert.equal(liveAttempt.recovery.outcome, 'live')
      assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, null, 'a running turn is not closed by an attention tick')
      assert.equal(harness.subagents.interrupts.length, 0, 'scheduler attention never interrupts the manually woken worker')
      assert.equal(harness.subagents.activations.length, 1, 'no second worker is spawned for the node')
      assert.equal(harness.subagents.sendCalls.length, 1, 'no scheduler steering is sent to the node')
      assert.equal(state.roster.filter((entry) => entry.role === 'worker').length, 1)
    }
    assert.equal(firstTick.changed, true, 'the first live observation records the attempt recovery outcome')
    const afterFirstLive = await harness.tower.load({ persist: false })
    const secondLive = await harness.tick({ now: tickTimes[1] + 1000 })
    assert.equal(secondLive.changed, false, 'a repeated live attention tick is a no-op')
    assert.equal((await harness.tower.load({ persist: false })).revision, afterFirstLive.revision, 'no revision churn from repeated attention ticks')

    // The worker ends its turn and the authoritative catalog reports it idle.
    const swept = await observeWokenWorkerIdle(harness, row)
    assert.deepEqual(swept.idled, [row.name])
    assert.deepEqual(swept.resolved, [wakeAttempt.attemptId], 'the idle observation resolves the wake-linked manual plan attempt, not a fabricated operational row')
    let state = await harness.tower.load({ persist: false })
    const idleRow = state.roster.find((entry) => entry.name === row.name)
    assert.equal(idleRow.state, 'inactive')
    const settledAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttempt.attemptId)
    assert.equal(settledAttempt.state, 'terminal')
    assert.equal(settledAttempt.terminalOutcome, 'failed', 'an idle turn that did not complete the mission is the ordinary report-without-completion ending')
    assert.equal(settledAttempt.owner, 'manual', 'failure keeps the durable manual owner; there is no silent release or retry')
    assert.equal(settledAttempt.ownershipHistory.some((entry) => entry.action === 'release'), false)
    assert.equal(settledAttempt.ownershipHistory.length, 1)
    assert.equal(settledAttempt.planRevision, wakeAttempt.planRevision)
    assert.equal(settledAttempt.inputDigest, wakeAttempt.inputDigest)
    assert.equal(state.plan.attemptLog[0].attemptId, firstAttempt.attemptId, 'the older attempt history is untouched')
    const closedTurn = state.turns.find((turn) => turn.id === wakeTurn.id)
    assert.notEqual(closedTurn.closedAt, null, 'the wake turn closes at the real idle observation instead of staying open forever')
    assert.ok(closedTurn.closedAt >= closedTurn.openedAt)
    assert.equal(closedTurn.outcome, 'died', 'the established ordinary report ending without mission completion')
    assert.equal(state.turns.filter((turn) => turn.agentId === row.agentId && turn.closedAt == null).length, 0, 'no turn is left open for the idle worker')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active', 'idle closure never pauses or completes the node')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').owner, row.name)
    assert.equal(state.scheduler.workflow.status, 'paused')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').completedAt, undefined)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // The next scheduler tick surfaces the truthful operator-held state, never
    // in-progress-unowned, owner-preserved unknown liveness or an auto-pause.
    const idleTick = await harness.tick({ now: tickTimes[2] + 30_000 })
    state = await harness.tower.load({ persist: false })
    assert.deepEqual(idleTick.actions, [], 'the paused campaign still starts nothing')
    assert.equal((idleTick.attention ?? []).some((entry) => entry.missionId === 'M1' && /unowned|owner-preserved/.test(String(entry.kind))), false)
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-owner-preserved-liveness-unknown'), false, 'an idle turn is an ended attempt, not unknown liveness of a live attempt')
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-attempt-held'), true, 'the failed manual attempt is visibly held for an explicit operator choice')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'manual-attempt-held')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').pauseCause, undefined)
    assert.equal(state.scheduler.workflow.status, 'paused')
    assert.equal(harness.subagents.interrupts.length, 0)
    assert.equal(harness.subagents.activations.length, 1)
    const closedAt = state.turns.find((turn) => turn.id === wakeTurn.id).closedAt

    // A repeated idle sweep is a no-op: the terminal attempt and closed turn never churn.
    const revisionAfterIdle = state.revision
    const sweepAgain = await observeWokenWorkerIdle(harness, row)
    assert.deepEqual(sweepAgain.idled, [])
    assert.deepEqual(sweepAgain.resolved, [])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterIdle)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, closedAt)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).outcome, 'died')

    // Repeated idempotent status:'active' updates neither append notes nor bump
    // state/revision; plan-node lifecycle patches stay refused with guidance.
    const beforeUpdates = await harness.tower.load({ persist: false })
    const activityBefore = fs.existsSync(harness.tower.paths.activity) ? fs.readFileSync(harness.tower.paths.activity, 'utf8') : ''
    for (let index = 0; index < 3; index += 1) {
      const update = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", status: "active" })', harness.exec)
      assert.equal(update.ok, false)
      assert.equal(update.fields.code, 'invalid-transition')
      assert.match(update.output, /plan-bearing|lifecycle|mission\.hotEdit|ownership/i)
    }
    const afterUpdates = await harness.tower.load({ persist: false })
    assert.equal(afterUpdates.revision, beforeUpdates.revision, 'refused idempotent status updates write no revision')
    assert.equal(afterUpdates.plan.revision, beforeUpdates.plan.revision)
    const missionAfter = afterUpdates.missions.find((entry) => entry.id === 'M1')
    const missionBefore = beforeUpdates.missions.find((entry) => entry.id === 'M1')
    assert.equal(missionAfter.status, 'active')
    assert.equal(missionAfter.owner, row.name)
    assert.equal(missionAfter.ownerGeneration, 2)
    assert.equal(missionAfter.updatedAt, missionBefore.updatedAt)
    assert.deepEqual(missionAfter.notes ?? [], missionBefore.notes ?? [], 'no redundant status=active note rows are appended')
    assert.equal((missionAfter.notes ?? []).some((note) => /status=active/.test(String(note))), false)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.subagents.interrupts.length, 0)
    const activityAfter = fs.existsSync(harness.tower.paths.activity) ? fs.readFileSync(harness.tower.paths.activity, 'utf8') : ''
    assert.equal(activityAfter, activityBefore, 'refused idempotent status updates append no activity rows')
    assert.equal(afterUpdates.scheduler.attentionKeys.some((key) => String(key).includes(`active-unowned:M1`)), false)
    assert.equal(afterUpdates.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && /unowned/.test(String(entry.kind))), false)
    assert.doesNotThrow(() => validateState(structuredClone(afterUpdates)))
  })
})

test('#423 paused campaign: a woken manual worker that completes records one completion and closes its wake turn completed; idle observation afterwards changes nothing', async () => {
  await withTransferHarness({ scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 2 } }, async (harness) => {
    const { row } = await pausedCampaignWokenWorker(harness)
    const workerExec = execForAgent(harness, row.agentId)
    // A real woken worker reads and acknowledges its inbox before reporting.
    const read = await callFacade(harness.tools, 'tower.inbox.list({})', workerExec)
    assert.equal(typeof read, 'object')
    const ack = await callFacade(harness.tools, 'tower.inbox.ack({})', workerExec)
    assert.equal(typeof ack, 'object')
    const task = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', workerExec)
    assert.equal(task.ok, true, task.output)
    const worktree = (await harness.tower.load({ persist: false })).missions.find((entry) => entry.id === 'M1').worktree
    fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 42\n')
    git(worktree.path, ['add', 'src/a.js'])
    git(worktree.path, ['commit', '-m', 'woken manual rework'])
    observeWokenWorkerRunning(harness, row)
    const completed = await callFacade(harness.tools, 'tower.mission.complete({ missionId: "M1", report: "woken manual rework completed", async: false })', workerExec)
    assert.equal(completed.ok, true, completed.output)
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === 'plan-attempt-2-M1-worker')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
    assert.equal(attempt.state, 'terminal')
    assert.equal(attempt.terminalOutcome, 'completed')
    assert.equal(attempt.owner, 'scheduler', 'accepted manual completion atomically returns ownership')
    assert.equal(attempt.source, 'manual')
    assert.equal(attempt.ownershipHistory.at(-1).action, 'release')
    assert.equal(attempt.ownershipHistory.at(-1).previousOwner, 'manual')
    const turn = state.turns.find((entry) => entry.planAttemptId === attempt.attemptId)
    assert.equal(turn.reason, 'wake')
    assert.notEqual(turn.closedAt, null)
    assert.equal(turn.outcome, 'completed', 'tower_complete closes the wake turn completed in the same write')
    assert.ok(turn.closedAt >= turn.openedAt)
    assert.equal(state.turns.filter((entry) => entry.agentId === row.agentId && entry.closedAt == null).length, 0)
    assert.equal(state.scheduler.workflow.status, 'paused')
    assert.equal(state.plan.attemptLog.length, 2)
    const closedAt = turn.closedAt

    // Idle observation after the accepted completion must not rewrite the
    // terminal attempt, the completed turn or mint another ending.
    const swept = await observeWokenWorkerIdle(harness, row)
    assert.deepEqual(swept.resolved, [])
    state = await harness.tower.load({ persist: false })
    const afterIdle = state.plan.attemptLog.find((entry) => entry.attemptId === 'plan-attempt-2-M1-worker')
    assert.equal(afterIdle.state, 'terminal')
    assert.equal(afterIdle.terminalOutcome, 'completed')
    assert.equal(afterIdle.owner, 'scheduler')
    assert.equal(state.turns.find((entry) => entry.id === turn.id).closedAt, closedAt)
    assert.equal(state.turns.find((entry) => entry.id === turn.id).outcome, 'completed')
    assert.equal(state.plan.attemptLog.length, 2)

    // A paused campaign schedules nothing; resuming continues from durable
    // state without rerunning the worker or minting a new worker attempt.
    const pausedTick = await harness.tick({ now: Date.now() + 30_000 })
    assert.deepEqual(pausedTick.actions, [])
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(harness.subagents.activations.length, 1)
    const resumed = await callFacade(harness.tools, 'tower.mission.resumeScheduler({ note: "resume after paused manual wake completion" })', harness.exec)
    assert.equal(resumed.ok, true, resumed.output)
    const resumedTick = await harness.tick({ now: Date.now() + 60_000 })
    assert.equal(resumedTick.actions.some((action) => action.missionId === 'M1'), false, 'the completed worker node is never rerun or re-advanced automatically under autoMerge off')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
    assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1').length, 2, 'M1 keeps exactly its first failed and one completed wake attempt')
    assert.equal(state.roster.filter((entry) => entry.missionId === 'M1' && entry.role === 'worker').length, 1, 'no replacement worker is created for the completed node')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#423 paused campaign: an explicit interrupt of the woken manual worker closes its wake turn interrupted and the later idle observation cannot rewrite it', async () => {
  await withTransferHarness({ scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 2 } }, async (harness) => {
    const { row } = await pausedCampaignWokenWorker(harness)
    observeWokenWorkerRunning(harness, row)
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason: 'operator stops the manually woken worker' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === 'plan-attempt-2-M1-worker')
    assert.equal(attempt.state, 'fenced', 'explicit stop fences the manual wake attempt before Host cancellation')
    assert.equal(attempt.owner, 'manual')
    const turn = state.turns.find((entry) => entry.planAttemptId === attempt.attemptId)
    assert.equal(turn.reason, 'wake')
    assert.notEqual(turn.closedAt, null)
    assert.equal(turn.outcome, 'interrupted', 'the real interruption closes the wake turn interrupted')
    assert.ok(turn.closedAt >= turn.openedAt)
    assert.equal(state.turns.filter((entry) => entry.agentId === row.agentId && entry.closedAt == null).length, 0)
    assert.equal(state.scheduler.workflow.status, 'paused')
    assert.equal(harness.subagents.interrupts.length, 1)
    const closedAt = turn.closedAt

    // The later catalog-idle observation is not an ending for an already fenced
    // attempt: it must not settle, rewrite the turn or mint a new attempt.
    const swept = await observeWokenWorkerIdle(harness, row)
    assert.deepEqual(swept.resolved, [])
    state = await harness.tower.load({ persist: false })
    const afterIdle = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(afterIdle.state, 'fenced')
    assert.equal(afterIdle.terminalOutcome, 'unknown')
    assert.equal(state.turns.find((entry) => entry.id === turn.id).closedAt, closedAt)
    assert.equal(state.turns.find((entry) => entry.id === turn.id).outcome, 'interrupted')
    assert.equal(state.plan.attemptLog.length, 2)
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#423 a weak stale/absent observation of a woken manual worker keeps owner-preserved unknown and never closes the wake turn', async () => {
  await withTransferHarness({ scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 2 } }, async (harness) => {
    const { row } = await pausedCampaignWokenWorker(harness)
    observeWokenWorkerRunning(harness, row)
    // The catalog loses the child entirely and the row is older than the stale window.
    harness.subagents.state.activity.delete(row.agentId)
    harness.liveAgents.delete(row.agentId)
    await editState(harness.tower, (draft) => {
      draft.roster.find((entry) => entry.name === row.name).spawnedAt = Date.now() - 60_000
    })
    const swept = await harness.tower.sweepRoster({ staleMs: 1000, activity: {}, authoritative: true })
    assert.deepEqual(swept.idled, [])
    assert.ok(swept.marked.includes(row.name), 'the absent catalog sighting marks the row stale, not idle')
    assert.deepEqual(swept.resolved, [], 'a weak stale observation never fabricates a wake ending')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.find((entry) => entry.name === row.name).state, 'stale')
    const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === 'plan-attempt-2-M1-worker')
    assert.equal(attempt.state, 'active', 'weak liveness keeps the durable manual owner and active attempt (#451)')
    assert.equal(attempt.owner, 'manual')
    const turn = state.turns.find((entry) => entry.planAttemptId === attempt.attemptId)
    assert.equal(turn.closedAt, null)
    assert.equal(turn.outcome, null)

    // The next tick with unknown liveness keeps the existing owner-preserved
    // attention path and never interrupts, pauses or duplicates the worker.
    const tick = await harness.tick({ now: Date.now() + 30_000 })
    state = await harness.tower.load({ persist: false })
    assert.deepEqual(tick.actions, [])
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-owner-preserved-liveness-unknown'), true)
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'manual-attempt-held'), false)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').pauseCause, undefined)
    assert.equal(state.scheduler.workflow.status, 'paused')
    assert.equal(state.turns.find((entry) => entry.id === turn.id).closedAt, null, 'unknown liveness is not an ending')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId).state, 'active')
    assert.equal(harness.subagents.interrupts.length, 0)
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#423 manual reviewer wake: an accepted verdict followed by authoritative idle closes the wake turn completed without mutating the terminal attempt; repeated idle sweeps are no-ops', async () => {
  await withTransferHarness({ scheduler: { enabled: true, autoMerge: false }, review: { mode: 'required' }, spawn: { maxLiveWorkers: 3 } }, async (harness) => {
    const { row: worker } = await pausedCampaignWokenWorker(harness)
    // The woken manual worker completes the node; tower_complete closes its wake
    // turn completed and settles its durable attempt as completed.
    const workerExec = execForAgent(harness, worker.agentId)
    const read = await callFacade(harness.tools, 'tower.inbox.list({})', workerExec)
    assert.equal(typeof read, 'object')
    const ack = await callFacade(harness.tools, 'tower.inbox.ack({})', workerExec)
    assert.equal(typeof ack, 'object')
    const task = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', workerExec)
    assert.equal(task.ok, true, task.output)
    let state = await harness.tower.load({ persist: false })
    const worktree = state.missions.find((entry) => entry.id === 'M1').worktree
    fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 423\n')
    git(worktree.path, ['add', 'src/a.js'])
    git(worktree.path, ['commit', '-m', 'manual worker change for reviewer wake'])
    observeWokenWorkerRunning(harness, worker)
    const completed = await callFacade(harness.tools, 'tower.mission.complete({ missionId: "M1", report: "manual worker completed the node", async: false })', workerExec)
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: false })
    const workerAttempt = state.plan.attemptLog.find((entry) => entry.role === 'worker' && entry.terminalOutcome === 'completed')
    assert.ok(workerAttempt)
    assert.equal(workerAttempt.state, 'terminal')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
    const settledWorkerSweep = await observeWokenWorkerIdle(harness, worker)
    assert.deepEqual(settledWorkerSweep.resolved, [], 'the completed worker wake leaves nothing open for the idle sweep')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.find((entry) => entry.name === worker.name).state, 'inactive')

    // A manual reviewer is spawned and settles inactive, then is explicitly woken.
    harness.subagents.setHold(false)
    const reviewerSpawn = await spawn(harness, { missionId: 'M1', role: 'reviewer', reason: 'manual reviewer that settles before being woken' })
    assert.equal(reviewerSpawn.ok, true, reviewerSpawn.output)
    const spawnedReviewerAttemptId = reviewerSpawn.fields.planAttemptId
    const settledReviewer = await waitFor(async () => {
      const current = await harness.tower.load({ persist: false })
      const row = current.roster.find((entry) => entry && entry.planAttemptId === spawnedReviewerAttemptId)
      const attempt = current.plan.attemptLog.find((entry) => entry && entry.attemptId === spawnedReviewerAttemptId)
      return row && row.state === 'inactive' && attempt && attempt.state === 'terminal' ? { row, attempt } : null
    }, { label: 'manual reviewer spawn settled inactive' })
    const reviewerRow = settledReviewer.row
    assert.equal(settledReviewer.attempt.terminalOutcome, 'failed')
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)
    const woken = await send(harness, {
      to: reviewerRow.name,
      subject: 'manual reviewer wake',
      body: 'review the completed node and submit your verdict',
      wake: true,
      reason: 'operator explicitly wakes the stopped reviewer',
    })
    assert.equal(woken.ok, true, woken.output)
    assert.equal(woken.fields.deliveries[0].woke, true)
    assert.equal(woken.fields.deliveries[0].planOwner, 'manual')
    const wakeAttemptId = woken.fields.deliveries[0].planAttemptId
    state = await harness.tower.load({ persist: false })
    const wakeAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.equal(wakeAttempt.role, 'reviewer')
    assert.equal(wakeAttempt.owner, 'manual')
    assert.equal(wakeAttempt.state, 'active')
    assert.equal(wakeAttempt.source, 'manual')
    const wakeTurn = state.turns.find((turn) => turn.planAttemptId === wakeAttemptId)
    assert.ok(wakeTurn, 'the accepted reviewer wake opened and linked one turn to the manual attempt')
    assert.equal(wakeTurn.reason, 'wake')
    assert.equal(wakeTurn.closedAt, null)
    assert.equal(wakeTurn.outcome, null)
    assert.equal(state.roster.find((entry) => entry.name === reviewerRow.name).state, 'active')
    assert.equal((state.attempts ?? []).some((entry) => entry && entry.planAttemptId === wakeAttemptId), false, 'a manual wake creates no operational attempt row')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // The woken reviewer records an accepted verdict: #461 keeps the turn open
    // for the real ending while binding arbitration settles the manual attempt
    // terminal/completed and releases ownership to the scheduler.
    const verdict = { missionId: 'M1', status: 'clean', merge: 'merge', findings: [], checks: [], decision: 'reviewed the scoped change after the manual wake' }
    const submitted = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, reviewerExec)
    assert.equal(submitted.ok, true, submitted.output)
    state = await harness.tower.load({ persist: false })
    const reviewId = state.reviews.at(-1).id
    assert.equal(state.reviews.at(-1).reviewerAttemptId, wakeAttemptId)
    const terminalAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.equal(terminalAttempt.state, 'terminal')
    assert.equal(terminalAttempt.terminalOutcome, 'completed')
    assert.equal(terminalAttempt.owner, 'scheduler', 'accepted completion returns ownership')
    assert.equal(terminalAttempt.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(terminalAttempt.terminalReceipt.role, 'reviewer')
    assert.equal(terminalAttempt.ownershipHistory.at(-1).action, 'release')
    const openTurn = state.turns.find((turn) => turn.id === wakeTurn.id)
    assert.equal(openTurn.closedAt, null, 'the accepted verdict is evidence, not the ending')
    assert.equal(openTurn.outcome, null)
    assert.equal(openTurn.acceptedReviewId, reviewId)
    const frozenAttempt = JSON.stringify(terminalAttempt)
    const attemptsBeforeIdle = state.plan.attemptLog.length

    // The reviewer ends its turn and the authoritative catalog reports it idle.
    harness.subagents.setActivity(reviewerRow.agentId, 'inactive')
    harness.liveAgents.set(reviewerRow.agentId, { id: reviewerRow.agentId, status: 'idle' })
    const swept = await harness.tower.sweepRoster({ staleMs: 1000, activity: { [reviewerRow.agentId]: 'inactive' }, authoritative: true })
    assert.deepEqual(swept.idled, [reviewerRow.name])
    assert.deepEqual(swept.resolved, [wakeAttemptId], 'the idle observation closes the leftover open wake turn of the terminal manual reviewer attempt')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.find((entry) => entry.name === reviewerRow.name).state, 'inactive')
    const closedTurn = state.turns.find((turn) => turn.id === wakeTurn.id)
    assert.notEqual(closedTurn.closedAt, null, 'the successful reviewer wake turn closes at the real idle ending')
    assert.ok(closedTurn.closedAt >= closedTurn.openedAt)
    assert.equal(closedTurn.outcome, 'completed')
    assert.equal(closedTurn.acceptedReviewId, reviewId)
    const afterAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.equal(JSON.stringify(afterAttempt), frozenAttempt, 'the already-terminal attempt is not mutated or reopened')
    assert.equal(state.plan.attemptLog.length, attemptsBeforeIdle, 'no new attempt is minted by the idle observation')
    assert.equal((state.attempts ?? []).some((entry) => entry && entry.planAttemptId === wakeAttemptId), false)
    assert.equal(state.turns.filter((turn) => turn.agentId === reviewerRow.agentId && turn.closedAt == null).length, 0, 'no reviewer turn is left open')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // A repeated idle sweep is a no-op: no new ending, attempt or revision churn.
    const revisionAfterIdle = state.revision
    const closedAt = closedTurn.closedAt
    const sweepAgain = await harness.tower.sweepRoster({ staleMs: 1000, activity: { [reviewerRow.agentId]: 'inactive' }, authoritative: true })
    assert.deepEqual(sweepAgain.idled, [])
    assert.deepEqual(sweepAgain.resolved, [], 'a closed wake turn is never resolved twice')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterIdle, 'repeated idle observation writes nothing')
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, closedAt)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).outcome, 'completed')
    assert.equal(JSON.stringify(state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)), frozenAttempt)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#423 archived completed campaign: an accepted manual reviewer wake closes its wake turn completed on authoritative idle after the scheduler archived the plan cycle', async () => {
  await withTransferHarness({ scheduler: { enabled: true, autoMerge: false }, review: { mode: 'required' }, spawn: { maxLiveWorkers: 3 } }, async (harness) => {
    // The real plugin mounts archive as the tower-archive component row; this
    // lightweight Host fixture mounts the same row explicitly so the scheduler
    // tick really archives and strips the completed campaign's plan cycle.
    registerComponent('tower-archive')
    // An unpaused campaign with a single build node: completing that node lets
    // the scheduler complete the workflow and archive/strip the plan cycle.
    await planOne(harness, [{ title: 'Manual rework node', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(false)
    const first = await spawn(harness, { missionId: 'M1', reason: 'first manual attempt settles inactive' })
    assert.equal(first.ok, true, first.output)
    const settled = await waitForWorkerSettled(harness.tower, 'M1')
    await waitFor(async () => (await harness.tower.load({ persist: false })).plan.attemptLog[0]?.state === 'terminal', { label: 'first manual attempt terminal' })
    const workerRow = settled.row
    const wokenWorker = await send(harness, {
      to: workerRow.name,
      subject: 'rework the only node of an unpaused campaign',
      body: 'continue the rework and complete the node',
      wake: true,
      reason: 'operator explicitly resumes the stopped worker while the scheduler is active',
    })
    assert.equal(wokenWorker.ok, true, wokenWorker.output)
    assert.equal(wokenWorker.fields.deliveries[0].planOwner, 'manual')
    const workerExec = execForAgent(harness, workerRow.agentId)
    const read = await callFacade(harness.tools, 'tower.inbox.list({})', workerExec)
    assert.equal(typeof read, 'object')
    const ack = await callFacade(harness.tools, 'tower.inbox.ack({})', workerExec)
    assert.equal(typeof ack, 'object')
    const task = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', workerExec)
    assert.equal(task.ok, true, task.output)
    let state = await harness.tower.load({ persist: false })
    const worktree = state.missions.find((entry) => entry.id === 'M1').worktree
    fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 423\n')
    git(worktree.path, ['add', 'src/a.js'])
    git(worktree.path, ['commit', '-m', 'manual worker change for archived reviewer wake'])
    observeWokenWorkerRunning(harness, workerRow)
    const completed = await callFacade(harness.tools, 'tower.mission.complete({ missionId: "M1", report: "manual worker completed the only node", async: false })', workerExec)
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
    const settledWorkerSweep = await observeWokenWorkerIdle(harness, workerRow)
    assert.deepEqual(settledWorkerSweep.resolved, [], 'the completed worker wake leaves nothing open for the idle sweep')

    // The unpaused campaign workflow is active on the completed node; no
    // scheduler tick runs yet, so no scheduler-owned reviewer is dispatched.
    assert.equal(state.scheduler.workflow.status, 'active')
    assert.equal(state.plan.cycle?.status, undefined, 'the open campaign still keeps its plan authority hot')

    // A manual reviewer is spawned and settles inactive on the completed node.
    harness.subagents.setHold(false)
    const reviewerSpawn = await spawn(harness, { missionId: 'M1', role: 'reviewer', reason: 'manual reviewer that settles before being woken on the completed campaign' })
    assert.equal(reviewerSpawn.ok, true, reviewerSpawn.output)
    const spawnedReviewerAttemptId = reviewerSpawn.fields.planAttemptId
    const settledReviewer = await waitFor(async () => {
      const current = await harness.tower.load({ persist: false })
      const row = current.roster.find((entry) => entry && entry.planAttemptId === spawnedReviewerAttemptId)
      const attempt = current.plan.attemptLog?.find((entry) => entry && entry.attemptId === spawnedReviewerAttemptId)
      return row && row.state === 'inactive' && attempt && attempt.state === 'terminal' ? { row, attempt } : null
    }, { label: 'manual reviewer spawn settled inactive on the completed campaign' })
    const reviewerRow = settledReviewer.row
    assert.equal(settledReviewer.attempt.terminalOutcome, 'failed')
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)

    // The operator wakes the stopped reviewer; the completed mission stays
    // completed and the workflow stays active on the still-unmerged node.
    const woken = await send(harness, {
      to: reviewerRow.name,
      subject: 'manual reviewer wake before the campaign is archived',
      body: 'review the completed node and submit your verdict',
      wake: true,
      reason: 'operator explicitly wakes the stopped reviewer of the completed campaign',
    })
    assert.equal(woken.ok, true, woken.output)
    assert.equal(woken.fields.deliveries[0].woke, true)
    assert.equal(woken.fields.deliveries[0].planOwner, 'manual')
    const wakeAttemptId = woken.fields.deliveries[0].planAttemptId
    state = await harness.tower.load({ persist: false })
    const wakeAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.equal(wakeAttempt.role, 'reviewer')
    assert.equal(wakeAttempt.owner, 'manual')
    assert.equal(wakeAttempt.state, 'active')
    assert.equal(wakeAttempt.source, 'manual')
    const wakeTurn = state.turns.find((turn) => turn.planAttemptId === wakeAttemptId)
    assert.ok(wakeTurn, 'the accepted reviewer wake opened and linked one turn to the manual attempt')
    assert.equal(wakeTurn.reason, 'wake')
    assert.equal(wakeTurn.closedAt, null)
    assert.equal(wakeTurn.outcome, null)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed', 'a manual reviewer wake never reopens the completed mission')
    assert.equal(state.scheduler.workflow.status, 'active')
    assert.equal((state.attempts ?? []).some((entry) => entry && entry.planAttemptId === wakeAttemptId), false, 'a manual wake creates no operational attempt row')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // The woken reviewer records an accepted verdict: #461 keeps the turn open
    // for the real ending while binding arbitration settles the manual attempt
    // terminal/completed and releases ownership to the scheduler.
    const verdict = { missionId: 'M1', status: 'clean', merge: 'merge', findings: [], checks: [], decision: 'reviewed the scoped change after the manual wake before archive' }
    const submitted = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, reviewerExec)
    assert.equal(submitted.ok, true, submitted.output)
    state = await harness.tower.load({ persist: false })
    const reviewId = state.reviews.at(-1).id
    assert.equal(state.reviews.at(-1).reviewerAttemptId, wakeAttemptId)
    const terminalAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.equal(terminalAttempt.state, 'terminal')
    assert.equal(terminalAttempt.terminalOutcome, 'completed')
    assert.equal(terminalAttempt.owner, 'scheduler', 'accepted completion returns ownership')
    assert.equal(terminalAttempt.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(terminalAttempt.terminalReceipt.role, 'reviewer')
    const openTurn = state.turns.find((turn) => turn.id === wakeTurn.id)
    assert.equal(openTurn.closedAt, null, 'the accepted verdict is evidence, not the ending')
    assert.equal(openTurn.outcome, null)
    assert.equal(openTurn.acceptedReviewId, reviewId)
    const frozenAttempt = JSON.stringify(terminalAttempt)
    const planCycleOne = path.join(harness.tower.paths.dir, 'archive', 'plan-cycles', 'plan-cycle-1.json')
    const planCycleTwo = path.join(harness.tower.paths.dir, 'archive', 'plan-cycles', 'plan-cycle-2.json')

    // The clean verdict clears the review gate. The operator merges the node
    // (autoMerge is off); the scheduler then completes the campaign and
    // archives/strips the hot authority before the reviewer's turn ends.
    const merged = await callFacade(harness.tools, 'tower.mission.merge({ missionId: "M1", async: false })', harness.exec)
    assert.equal(merged.ok, true, merged.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'merged')
    const afterMergeTick = await harness.tick({ now: Date.now() + 4000 })
    assert.equal(afterMergeTick.changed, true)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.workflow.status, 'completed')
    assert.equal(state.plan.cycle?.status, 'closed', 'the completed campaign archives its plan cycle after the merge')
    assert.equal(state.plan.attemptLog, undefined, 'the frozen terminal manual reviewer attempt is now only in the archive')
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, null, 'the scheduler tick never fabricates the turn ending')
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).outcome, null)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).acceptedReviewId, reviewId)
    assert.ok(fs.existsSync(planCycleOne), 'the real scheduler tick wrote the immutable plan-cycle-1 archive')
    assert.equal(fs.existsSync(planCycleTwo), false, 'the closing tick wrote only plan-cycle-1')
    const archivedBytes = fs.readFileSync(planCycleOne)
    const archivedAttempt = JSON.parse(archivedBytes.toString('utf8')).authority.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.equal(JSON.stringify(archivedAttempt), frozenAttempt, 'the archive keeps the frozen terminal manual reviewer attempt byte-identical')

    // R519 F383-3: the closed campaign still retains the idle plan-bound worker
    // row and the open linked wake turn of the still-running reviewer. Neither
    // is a resolvable manual-wake candidate, so an unrelated authoritative
    // roster sweep write must leave the closed cycle compact: no reopened
    // authority persisted hot and no duplicate plan-cycle-2 archive.
    await editState(harness.tower, (current, at) => {
      current.roster.push({
        name: 'unrelated-idle-worker',
        role: 'worker',
        missionId: 'M1',
        state: 'active',
        agentId: 'unrelated-idle-agent',
        parentSessionId: 'owner-1',
        reservedAt: at - 2000,
        spawnedAt: at - 1000,
      })
    })
    const unrelated = await harness.tower.sweepRoster({
      staleMs: 1000,
      activity: { [reviewerRow.agentId]: 'running', 'unrelated-idle-agent': 'inactive' },
      authoritative: true,
    })
    assert.deepEqual(unrelated.idled, ['unrelated-idle-worker'], 'the unrelated non-plan row idled in this sweep')
    assert.deepEqual(unrelated.resolved, [], 'no plan attempt was resolvable from this observation')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.find((entry) => entry.name === 'unrelated-idle-worker').state, 'inactive')
    assert.equal(state.plan.cycle?.status, 'closed', 'an unrelated sweep write keeps the archived cycle closed')
    assert.equal(state.plan.attemptLog, undefined, 'an unrelated sweep write persists no archived plan authority hot')
    assert.equal(fs.readFileSync(planCycleOne).equals(archivedBytes), true, 'the immutable plan-cycle-1 archive is untouched by the unrelated sweep')
    assert.equal(fs.existsSync(planCycleTwo), false, 'an unrelated sweep write creates no duplicate plan-cycle-2 archive')
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, null, 'the still-running reviewer wake turn stays open')

    // The reviewer ends its turn and the authoritative catalog reports it idle.
    harness.subagents.setActivity(reviewerRow.agentId, 'inactive')
    harness.liveAgents.set(reviewerRow.agentId, { id: reviewerRow.agentId, status: 'idle' })
    const swept = await harness.tower.sweepRoster({ staleMs: 1000, activity: { [reviewerRow.agentId]: 'inactive' }, authoritative: true })
    assert.deepEqual(swept.idled, [reviewerRow.name])
    assert.deepEqual(swept.resolved, [wakeAttemptId], 'the idle observation consults the archived authority read-only and closes the leftover open wake turn of the terminal manual reviewer attempt')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.cycle?.status, 'closed', 'terminal-only wake closure leaves the archived cycle compact and closed')
    assert.equal(state.plan.attemptLog, undefined, 'the archived terminal attempt is consulted read-only and never persisted hot')
    assert.equal(fs.readFileSync(planCycleOne).equals(archivedBytes), true, 'the plan-cycle-1 archive stays byte-identical after the idle closure')
    assert.equal(fs.existsSync(planCycleTwo), false, 'closing the wake turn creates no duplicate plan-cycle-2 archive')
    assert.equal(state.roster.find((entry) => entry.name === reviewerRow.name).state, 'inactive')
    const closedTurn = state.turns.find((turn) => turn.id === wakeTurn.id)
    assert.notEqual(closedTurn.closedAt, null, 'the successful reviewer wake turn closes at the real idle ending')
    assert.ok(closedTurn.closedAt >= closedTurn.openedAt)
    assert.equal(closedTurn.outcome, 'completed')
    assert.equal(closedTurn.acceptedReviewId, reviewId)
    const archivedAfterIdle = JSON.parse(fs.readFileSync(planCycleOne, 'utf8')).authority.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)
    assert.ok(archivedAfterIdle, 'the archived terminal attempt remains in the immutable archive')
    assert.equal(JSON.stringify(archivedAfterIdle), frozenAttempt, 'the archived terminal attempt is never mutated or reopened')
    assert.equal((state.attempts ?? []).some((entry) => entry && entry.planAttemptId === wakeAttemptId), false)
    assert.equal(state.turns.filter((turn) => turn.agentId === reviewerRow.agentId && turn.closedAt == null).length, 0, 'no reviewer turn is left open')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'merged')
    assert.equal(state.scheduler.workflow.status, 'completed')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // A repeated idle sweep is a no-op: no new ending, attempt or revision churn.
    const revisionAfterIdle = state.revision
    const closedAt = closedTurn.closedAt
    const sweepAgain = await harness.tower.sweepRoster({ staleMs: 1000, activity: { [reviewerRow.agentId]: 'inactive' }, authoritative: true })
    assert.deepEqual(sweepAgain.idled, [])
    assert.deepEqual(sweepAgain.resolved, [], 'a closed wake turn is never resolved twice')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterIdle, 'repeated idle observation writes nothing')
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, closedAt)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).outcome, 'completed')
    assert.equal(state.plan.cycle?.status, 'closed')
    assert.equal(state.plan.attemptLog, undefined)
    assert.equal(fs.readFileSync(planCycleOne).equals(archivedBytes), true, 'the repeated idle sweep leaves the archive byte-identical')
    assert.equal(fs.existsSync(planCycleTwo), false, 'the repeated idle sweep creates no duplicate archive')
    assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(planCycleOne, 'utf8')).authority.attemptLog.find((entry) => entry.attemptId === wakeAttemptId)), frozenAttempt)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // A follow-up scheduler tick on the still-closed cycle is a strict no-op:
    // the terminal-only turn closure appended no plan authority, so the tick
    // never re-archives the restored cycle as a duplicate plan-cycle-2.
    const settledText = fs.readFileSync(harness.tower.paths.state, 'utf8')
    const laterTick = await harness.tick({ now: Date.now() + 6000, executeActions: false })
    assert.equal(laterTick.changed, false, 'the follow-up tick on the closed archived campaign is a no-op')
    assert.equal(laterTick.skipped, 'plan-cycle-closed')
    assert.equal(fs.readFileSync(harness.tower.paths.state, 'utf8'), settledText, 'the follow-up tick rewrote no state')
    assert.equal(fs.existsSync(planCycleTwo), false, 'the follow-up tick creates no duplicate plan-cycle-2 archive')
    assert.equal(fs.readFileSync(planCycleOne).equals(archivedBytes), true, 'the follow-up tick leaves plan-cycle-1 byte-identical')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.cycle?.status, 'closed')
    assert.equal(state.plan.attemptLog, undefined)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).closedAt, closedAt)
    assert.equal(state.turns.find((turn) => turn.id === wakeTurn.id).outcome, 'completed')
  })
})

test('#423 idle wake closure resolves the terminal actor from the bound roster row, never the runtime-ref unknown sentinel (R517 N517.2)', async () => {
  const { resolveObservedIdleWakeAttemptsInState } = await import('../app/plan-ownership.js')
  const state = {
    missions: [{ id: 'M1', status: 'active' }],
    roster: [{ name: 'reviewer-bound', role: 'reviewer', agentId: 'agent-bound', missionId: 'M1', state: 'inactive', planAttemptId: 'plan-attempt-7-M1-reviewer' }],
    turns: [{ id: 'turn-wake-bound', missionId: 'M1', agentId: 'agent-bound', rosterName: 'reviewer-bound', reason: 'wake', openedAt: 100, closedAt: null, outcome: null }],
    attempts: [],
    plan: {
      attemptLog: [{
        attemptId: 'plan-attempt-7-M1-reviewer',
        seq: 7,
        missionId: 'M1',
        role: 'reviewer',
        owner: 'manual',
        source: 'manual',
        state: 'active',
        planRevision: 1,
        inputDigest: 'a'.repeat(64),
        runtimeRefs: { operationalAttemptId: 'unknown', rosterName: 'unknown', agentId: 'unknown', requestToken: 'unknown' },
        dispatchOutcome: 'accepted',
        ownershipHistory: [{ action: 'acquire', owner: 'manual', actor: 'tower', role: 'tower', at: 90, ref: 'call-bound' }],
      }],
    },
  }
  const resolved = resolveObservedIdleWakeAttemptsInState(state, { authoritative: true, activity: { 'agent-bound': 'inactive' } }, 200)
  assert.equal(resolved.length, 1)
  const settled = state.plan.attemptLog[0]
  assert.equal(settled.state, 'terminal')
  assert.equal(settled.terminalOutcome, 'failed')
  assert.equal(settled.terminalReceipt.actor, 'reviewer-bound', 'the audit actor is the bound roster row name, not the unknown sentinel')
  assert.notEqual(settled.terminalReceipt.actor, 'unknown')
  assert.equal(settled.owner, 'manual')
  assert.equal(state.turns[0].outcome, 'died')
  assert.notEqual(state.turns[0].closedAt, null)
})
