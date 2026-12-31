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
