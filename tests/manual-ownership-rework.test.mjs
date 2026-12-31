// M365 / #446 rework regressions (review R481):
// F365-1 failed/timed-out wake settlement + gate preservation and retry,
// F365-2 row-bound interrupt settlement (never mission/role fallback),
// F365-3 revision-log-derived completed-node freshness,
// N481.1 accepted dispatch outcome binding and N481.2 own-attempt redaction.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-manual-rework-home-'))
process.env.DSH_HOME = home
const {
  makeHarness,
  disposeHarness,
  callFacade,
  waitFor,
  waitForWorkerSettled,
  workerRow,
  git,
} = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { canonicalPlanDigest } = await import('../domain/plan/revisions.js')
const { registerManualPlanAttempt } = await import('../app/plan-ownership.js')
const { settlePlanAttemptInState } = await import('../domain/plan/attempts.js')
const { liveWorkerCapacityUsage } = await import('../domain/plan/ownership.js')
const { SEND_DELIVERY_DEADLINE_MS } = await import('../tools/send.js')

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

async function hotEdit(harness, args) {
  return callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify(args)})`, harness.exec)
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

async function firstStoppedWorker(harness) {
  harness.subagents.setHold(false)
  const first = await spawn(harness, { missionId: 'M1' })
  assert.equal(first.ok, true, first.output)
  const settled = await waitForWorkerSettled(harness.tower, 'M1')
  await waitFor(async () => {
    const state = await harness.tower.load({ persist: false })
    return state.plan.attemptLog[0]?.state === 'terminal'
  }, { label: 'first manual attempt terminal' })
  return settled.row
}

async function completedRetasked(harness) {
  await planOne(harness)
  const row = await firstStoppedWorker(harness)
  await editState(harness.tower, (state, now) => {
    const mission = state.missions.find((entry) => entry.id === 'M1')
    mission.status = 'completed'
    mission.completedAt = now
  })
  const edited = await hotEdit(harness, {
    expectedRevision: 1,
    operations: [{ op: 'retask', missionId: 'M1', tasks: ['a', 'fresh accepted work'] }],
    note: 'accepted retask supplies fresh work for completed M1',
  })
  assert.equal(edited.ok, true, edited.output)
  assert.equal(edited.fields.planRevision, 2)
  return row
}

test('F365-1: Host rejection settles the wake attempt failed, preserves the paused gate and allows a clean retry', async () => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    await planOne(harness)
    const row = await firstStoppedWorker(harness)
    await editState(harness.tower, (state, now) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'paused'
      mission.pauseCause = 'failure'
      mission.updatedAt = now
      state.roster.find((entry) => entry.name === row.name).state = 'inactive'
    })
    harness.subagents.state.onSendMessage = async () => {
      const error = new Error('No supported continuation state for agent')
      error.code = 'NOT_RESUMABLE'
      throw error
    }
    const refused = await send(harness, {
      to: row.name,
      subject: 'try wake',
      body: 'resume work',
      wake: true,
      reason: 'operator tries a wake the Host rejects',
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.fields.code, 'agent-not-resumable')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const wakeAttempt = state.plan.attemptLog[1]
    assert.equal(wakeAttempt.owner, 'manual')
    assert.equal(wakeAttempt.state, 'terminal', 'a rejected wake must not stay active')
    assert.equal(wakeAttempt.terminalOutcome, 'failed')
    assert.equal(wakeAttempt.dispatchOutcome, 'failed')
    assert.match(wakeAttempt.terminalDetail ?? '', /wake|deliver|resum/i)
    const paused = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(paused.status, 'paused', 'a rejected wake never activates the node')
    assert.equal(paused.pauseCause, 'failure')
    const stopped = state.roster.find((entry) => entry.name === row.name)
    assert.equal(stopped.state, 'inactive', 'the stopped row stays untouched on a rejected wake')
    assert.notEqual(stopped.planAttemptId, wakeAttempt.attemptId, 'the failed attempt is unlinked from the row')
    assert.equal(liveWorkerCapacityUsage(state), 0, 'the failed attempt frees its shared slot')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    harness.subagents.state.onSendMessage = null
    const retried = await send(harness, {
      to: row.name,
      subject: 'retry wake',
      body: 'resume work now',
      wake: true,
      reason: 'operator retries after the Host recovers',
    })
    assert.equal(retried.ok, true, retried.output)
    assert.equal(retried.fields.deliveries[0].woke, true)
    assert.equal(retried.fields.deliveries[0].planAttemptId, 'plan-attempt-3-M1-worker')
    state = await harness.tower.load({ persist: false })
    const active = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(active.status, 'active')
    assert.equal(active.pauseCause, undefined)
    const retryAttempt = state.plan.attemptLog[2]
    assert.equal(retryAttempt.attemptId, 'plan-attempt-3-M1-worker')
    assert.equal(retryAttempt.state, 'active')
    assert.equal(retryAttempt.dispatchOutcome, 'accepted')
    assert.equal(retryAttempt.terminalOutcome, 'unknown')
    assert.equal(retryAttempt.runtimeRefs.turnId, state.turns.at(-1).id)
    assert.equal(state.turns.at(-1).planAttemptId, retryAttempt.attemptId)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('F365-1: a timed-out wake settles failed, leaves a blocked node retryable and clears blockers only after retry delivery', async (t) => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    await planOne(harness)
    const row = await firstStoppedWorker(harness)
    await editState(harness.tower, (state, now) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'blocked'
      mission.blockers = ['worker-died: previous attempt ended']
      mission.updatedAt = now
      state.roster.find((entry) => entry.name === row.name).state = 'inactive'
    })
    let startedResolve = null
    const started = new Promise((resolve) => { startedResolve = resolve })
    harness.subagents.state.onSendMessage = async () => {
      startedResolve()
      return new Promise(() => {})
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let timedOut = null
    try {
      const pending = send(harness, {
        to: row.name,
        subject: 'hung wake',
        body: 'the Host never answers',
        wake: true,
        reason: 'operator tries a wake against a silent Host',
      })
      await started
      t.mock.timers.tick(SEND_DELIVERY_DEADLINE_MS)
      timedOut = await pending
    } finally {
      t.mock.timers.reset()
    }
    assert.equal(timedOut.ok, true, timedOut.output)
    const receipt = timedOut.fields.deliveries[0]
    assert.equal(receipt.timedOut, true)
    assert.equal(receipt.woke, false)
    assert.equal(receipt.planAttemptId, undefined)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const wakeAttempt = state.plan.attemptLog[1]
    assert.equal(wakeAttempt.state, 'terminal', 'a timed-out wake must not stay active')
    assert.equal(wakeAttempt.terminalOutcome, 'failed')
    assert.equal(wakeAttempt.dispatchOutcome, 'failed')
    assert.equal(wakeAttempt.terminalCode, 'send-timeout')
    assert.match(wakeAttempt.terminalDetail ?? '', /timed out|deadline/i)
    const blocked = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(blocked.status, 'blocked')
    assert.deepEqual(blocked.blockers, ['worker-died: previous attempt ended'], 'the wake gate survives a failed wake unchanged')
    const stopped = state.roster.find((entry) => entry.name === row.name)
    assert.equal(stopped.state, 'inactive')
    assert.notEqual(stopped.planAttemptId, wakeAttempt.attemptId)
    assert.equal(liveWorkerCapacityUsage(state), 0)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    harness.subagents.state.onSendMessage = null
    const retried = await send(harness, {
      to: row.name,
      subject: 'retry blocked wake',
      body: 'now answer',
      wake: true,
      reason: 'operator retries after the Host answers',
    })
    assert.equal(retried.ok, true, retried.output)
    assert.equal(retried.fields.deliveries[0].planAttemptId, 'plan-attempt-3-M1-worker')
    state = await harness.tower.load({ persist: false })
    const active = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(active.status, 'active')
    assert.deepEqual(active.blockers, [])
    assert.equal(state.plan.attemptLog[2].state, 'active')
    assert.equal(state.plan.attemptLog[2].dispatchOutcome, 'accepted')
    assert.equal(state.plan.attemptLog[2].inputDigest, canonicalPlanDigest(state.plan.attemptLog[2].inputSnapshot))
  })
})

test('F365-2: interrupting an older predecessor row leaves a newer live manual attempt active and capacity held', async () => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    await planOne(harness, [
      { title: 'Predecessor node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Queued node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const oldAttempt = await registerManualPlanAttempt(harness.tower, {
      missionId: 'M1',
      role: 'worker',
      actor: { name: 'tower', role: 'tower' },
      ref: 'old-bound-ref',
      reason: 'older predecessor acquisition',
      source: 'wake',
      rosterName: 'old-predecessor',
      agentId: 'agent-old',
      linkRoster: false,
      config: harness.tower.config,
    })
    assert.equal(oldAttempt.owner, 'manual')
    await editState(harness.tower, (state, now) => {
      const settled = settlePlanAttemptInState(state, { attemptId: oldAttempt.attemptId, outcome: 'completed', at: now, detail: 'older predecessor attempt ended' })
      assert.equal(settled.changed, true)
    })
    const liveAttempt = await registerManualPlanAttempt(harness.tower, {
      missionId: 'M1',
      role: 'worker',
      actor: { name: 'tower', role: 'tower' },
      ref: 'new-live-ref',
      reason: 'newer live manual attempt',
      source: 'manual-spawn',
      rosterName: 'new-owner',
      agentId: 'agent-new',
      linkRoster: false,
      config: harness.tower.config,
    })
    assert.equal(liveAttempt.state, 'active')
    assert.notEqual(liveAttempt.attemptId, oldAttempt.attemptId)
    // One template row from the real spawn writer proves the roster shape; the
    // two historical rows are then bound to their own attempt identities.
    await harness.tower.recordSpawn({
      missionId: 'M1', name: 'template-row', role: 'worker', agentId: 'agent-template',
      parentSessionId: 'owner-1', cwd: harness.repo, branch: null,
    })
    await editState(harness.tower, (state, now) => {
      const template = state.roster.find((entry) => entry.name === 'template-row')
      assert.ok(template)
      state.roster = state.roster.filter((entry) => entry !== template)
      state.roster.push({
        ...template, name: 'old-predecessor', agentId: 'agent-old', state: 'active',
        planAttemptId: oldAttempt.attemptId, spawnedAt: now, revision: state.revision,
      })
      state.roster.push({
        ...template, name: 'new-owner', agentId: 'agent-new', state: 'stale',
        planAttemptId: liveAttempt.attemptId, spawnedAt: now, revision: state.revision,
      })
    })
    let state = await harness.tower.load({ persist: false })
    assert.equal(liveWorkerCapacityUsage(state), 2, 'live old row plus newer active attempt')
    await harness.tower.recordInterrupt({ name: 'old-predecessor', reason: 'quiet old predecessor still alive' })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.find((entry) => entry.name === 'old-predecessor').state, 'interrupted')
    assert.equal(state.roster.find((entry) => entry.name === 'new-owner').state, 'stale')
    const liveNow = state.plan.attemptLog.find((attempt) => attempt.attemptId === liveAttempt.attemptId)
    assert.equal(liveNow.state, 'active', 'interrupting the older row must not settle the newer live attempt')
    assert.equal(liveNow.terminalOutcome, 'unknown')
    assert.equal(liveNow.terminalAt, 'unknown')
    const oldNow = state.plan.attemptLog.find((attempt) => attempt.attemptId === oldAttempt.attemptId)
    assert.equal(oldNow.terminalOutcome, 'completed', 'the older terminal record is unchanged')
    assert.equal(liveWorkerCapacityUsage(state), 1, 'the newer live attempt keeps its shared slot')
    await assert.rejects(
      () => registerManualPlanAttempt(harness.tower, {
        missionId: 'M1', role: 'worker', actor: { name: 'tower', role: 'tower' }, ref: 'duplicate-new',
        source: 'manual-spawn', config: harness.tower.config,
      }),
      (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-active' && error.details?.attemptId === liveAttempt.attemptId,
    )
    await assert.rejects(
      () => registerManualPlanAttempt(harness.tower, {
        missionId: 'M2', role: 'worker', actor: { name: 'tower', role: 'tower' }, ref: 'over-budget',
        source: 'manual-spawn', config: harness.tower.config,
      }),
      (error) => error.code === 'worker-limit',
    )
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    // The positive control: interrupting the row actually bound to the live
    // attempt still settles that attempt as interrupted and frees its slot.
    await harness.tower.recordInterrupt({ name: 'new-owner', reason: 'stop the live owner' })
    state = await harness.tower.load({ persist: false })
    const stoppedNow = state.plan.attemptLog.find((attempt) => attempt.attemptId === liveAttempt.attemptId)
    assert.equal(stoppedNow.state, 'terminal')
    assert.equal(stoppedNow.terminalOutcome, 'interrupted')
    assert.equal(liveWorkerCapacityUsage(state), 0)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('F365-3: unrelated hotEdit plus generic taskAdd/scope/deferred/landing never reopens a completed node; a genuine hotEdit retask does', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness, [
      { title: 'Completed node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Neighbour node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const row = await firstStoppedWorker(harness)
    await editState(harness.tower, (state, now) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = now
    })
    const unrelated = await hotEdit(harness, {
      expectedRevision: 1,
      operations: [{ op: 'retitle', missionId: 'M2', title: 'Neighbour node unrelated revision' }],
      note: 'unrelated revision does not supply work for M1',
    })
    assert.equal(unrelated.ok, true, unrelated.output)
    assert.equal(unrelated.fields.planRevision, 2)
    const generic = [
      ['taskAdd', { missionId: 'M1', taskAdd: ['sneaky generic task'] }],
      ['scope', { missionId: 'M1', scope: { add: ['README.md'] } }],
      ['deferred', { missionId: 'M1', deferred: true }],
      ['landing', { missionId: 'M1', landing: 'pr' }],
    ]
    for (const [label, patch] of generic) {
      const result = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify(patch)})`, harness.exec)
      assert.equal(result.ok, false, `${label} must not mutate a completed plan node`)
    }
    let state = await harness.tower.load({ persist: false })
    const beforeRefusal = state.revision
    assert.equal(state.plan.revision, 2)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')
    assert.equal(state.plan.attemptLog.length, 1)
    const sendCallsBefore = harness.subagents.sendCalls.length
    const wakeRefused = await send(harness, {
      to: row.name, subject: 'wake stale completed node', body: 'do more', wake: true,
    })
    assert.equal(wakeRefused.ok, false)
    assert.equal(wakeRefused.fields.code, 'invalid-transition')
    assert.match(wakeRefused.output, /completed|new revision|mission\.hotEdit|retask/i)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, beforeRefusal, 'a refused completed wake writes nothing')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.sendCalls.length, sendCallsBefore)
    const warmRefused = await spawn(harness, { missionId: 'M1', context: `worker:${row.name}` })
    assert.equal(warmRefused.ok, false)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed')

    const edited = await hotEdit(harness, {
      expectedRevision: 2,
      operations: [{ op: 'retask', missionId: 'M1', tasks: ['a', 'genuinely accepted new work'] }],
      note: 'accepted future work for M1',
    })
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 3)
    const woken = await send(harness, {
      to: row.name, subject: 'wake genuinely retasked node', body: 'execute accepted work',
      wake: true, reason: 'accepted revision supplies new work for M1',
    })
    assert.equal(woken.ok, true, woken.output)
    assert.equal(woken.fields.deliveries[0].woke, true)
    assert.equal(woken.fields.deliveries[0].planAttemptId, 'plan-attempt-2-M1-worker')
    state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[1]
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.planRevision, 3)
    assert.equal(attempt.dispatchOutcome, 'accepted')
    assert.deepEqual(attempt.inputSnapshot.tasks.map((task) => task.text), ['a', 'genuinely accepted new work'])
    assert.equal(attempt.inputDigest, canonicalPlanDigest(attempt.inputSnapshot))
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('F365-3: mutable live mission drift outside accepted revisions never makes a completed node fresh', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    const row = await firstStoppedWorker(harness)
    await editState(harness.tower, (state, now) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = now
    })
    const unrelated = await hotEdit(harness, {
      expectedRevision: 1,
      operations: [{ op: 'annotate', missionId: 'M1', note: 'annotation only, no canonical input change' }],
      note: 'unrelated accepted revision',
    })
    assert.equal(unrelated.ok, true, unrelated.output)
    assert.equal(unrelated.fields.planRevision, 2)
    // Simulate any legacy/direct writer mutating plan-bearing mission fields
    // without an accepted plan revision. Freshness must inspect revisionLog,
    // never these mutable fields.
    await editState(harness.tower, (state, now) => {
      const mission = state.missions.find((entry) => entry.id === 'M1')
      mission.tasks.push({ text: 'sneaky live task', status: 'open' })
      mission.scope.push('src/b.js')
      mission.deferred = true
      mission.landing = 'pr'
      mission.title = 'live drift title'
      mission.updatedAt = now
    })
    const before = await harness.tower.load({ persist: false })
    const wakeRefused = await send(harness, {
      to: row.name, subject: 'wake drifted completed node', body: 'should stay refused', wake: true,
    })
    assert.equal(wakeRefused.ok, false)
    assert.equal(wakeRefused.fields.code, 'invalid-transition')
    assert.match(wakeRefused.output, /completed|new revision|mission\.hotEdit|retask/i)
    const warmRefused = await spawn(harness, { missionId: 'M1', context: `worker:${row.name}` })
    assert.equal(warmRefused.ok, false)
    const after = await harness.tower.load({ persist: false })
    assert.equal(after.plan.attemptLog.length, 1, 'no manual attempt was minted from mutable live fields')
    assert.equal(after.plan.revision, 2)
    assert.equal(after.revision, before.revision, 'both refused attempts wrote nothing')
    assert.equal(harness.subagents.sendCalls.length, 0)
    assert.equal(after.missions.find((entry) => entry.id === 'M1').status, 'completed')
    assert.doesNotThrow(() => validateState(structuredClone(after)))
  })
})

test('F365-4: rejected wake on a completed retasked node stays retryable; a started attempt at that revision blocks repeats', async () => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    const row = await completedRetasked(harness)
    harness.subagents.state.onSendMessage = async () => {
      const error = new Error('No supported continuation state for agent')
      error.code = 'NOT_RESUMABLE'
      throw error
    }
    const rejected = await send(harness, {
      to: row.name,
      subject: 'rejected wake after retask',
      body: 'execute the accepted retask',
      wake: true,
      reason: 'operator tries the accepted retask but the Host rejects the wake',
    })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.fields.code, 'agent-not-resumable')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const failed = state.plan.attemptLog[1]
    assert.equal(failed.state, 'terminal')
    assert.equal(failed.terminalOutcome, 'failed')
    assert.equal(failed.dispatchOutcome, 'failed')
    assert.equal(failed.planRevision, 2)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed', 'a rejected wake never changes the completed gate')
    assert.equal(liveWorkerCapacityUsage(state), 0)

    harness.subagents.state.onSendMessage = null
    const retried = await send(harness, {
      to: row.name,
      subject: 'retry rejected wake after retask',
      body: 'execute the accepted retask now',
      wake: true,
      reason: 'operator retries the same accepted retask after the Host recovers',
    })
    assert.equal(retried.ok, true, retried.output)
    assert.equal(retried.fields.deliveries[0].woke, true)
    assert.equal(retried.fields.deliveries[0].planAttemptId, 'plan-attempt-3-M1-worker')
    state = await harness.tower.load({ persist: false })
    const started = state.plan.attemptLog[2]
    assert.equal(started.state, 'active')
    assert.equal(started.planRevision, 2)
    assert.equal(started.dispatchOutcome, 'accepted')
    assert.deepEqual(started.inputSnapshot.tasks.map((task) => task.text), ['a', 'fresh accepted work'])
    assert.equal(started.runtimeRefs.turnId, state.turns.at(-1).id)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')

    // A genuine started execution at the retask revision consumes the fresh
    // work. Once it completes the node, a trivial repeat is still refused until
    // another accepted revision supplies new input.
    const startedId = started.attemptId
    await editState(harness.tower, (draft, now) => {
      const settled = settlePlanAttemptInState(draft, {
        attemptId: startedId,
        outcome: 'completed',
        at: now,
        detail: 'started execution at the accepted retask revision completed',
      })
      assert.equal(settled.changed, true)
      const mission = draft.missions.find((entry) => entry.id === 'M1')
      mission.status = 'completed'
      mission.completedAt = now
      mission.updatedAt = now
      draft.roster.find((entry) => entry.name === row.name).state = 'inactive'
    })
    const beforeRepeat = await harness.tower.load({ persist: false })
    const callsBeforeRepeat = harness.subagents.sendCalls.length
    const repeatWake = await send(harness, {
      to: row.name,
      subject: 'repeat started retask',
      body: 'do it again without a new revision',
      wake: true,
    })
    assert.equal(repeatWake.ok, false)
    assert.equal(repeatWake.fields.code, 'invalid-transition')
    assert.match(repeatWake.output, /completed|new revision|mission\.hotEdit|retask/i)
    const repeatSpawn = await spawn(harness, { missionId: 'M1' })
    assert.equal(repeatSpawn.ok, false)
    const afterRepeat = await harness.tower.load({ persist: false })
    assert.equal(afterRepeat.plan.attemptLog.length, 3, 'the started attempt at revision 2 consumed the accepted retask; no repeat attempt was minted')
    assert.equal(afterRepeat.revision, beforeRepeat.revision, 'refused repeats wrote nothing')
    assert.equal(harness.subagents.sendCalls.length, callsBeforeRepeat, 'refused repeats reach no Host delivery')
    assert.equal(afterRepeat.missions.find((entry) => entry.id === 'M1').status, 'completed')
    assert.doesNotThrow(() => validateState(structuredClone(afterRepeat)))
  })
})

test('F365-4: timed-out wake on a completed retasked node can be retried by warm in-place resume', async (t) => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    const row = await completedRetasked(harness)
    const worktree = (await harness.tower.load({ persist: false })).missions[0].worktree
    fs.writeFileSync(path.join(worktree.path, 'retask-progress.txt'), 'progress\n')
    git(worktree.path, ['add', 'retask-progress.txt'])
    git(worktree.path, ['commit', '-m', 'progress before timed-out wake'])
    let startedResolve = null
    const started = new Promise((resolve) => { startedResolve = resolve })
    harness.subagents.state.onSendMessage = async () => {
      startedResolve()
      return new Promise(() => {})
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let timedOut = null
    try {
      const pending = send(harness, {
        to: row.name,
        subject: 'timed-out wake after retask',
        body: 'execute the accepted retask but the Host never answers',
        wake: true,
        reason: 'operator tries the accepted retask against a silent Host',
      })
      await started
      t.mock.timers.tick(SEND_DELIVERY_DEADLINE_MS)
      timedOut = await pending
    } finally {
      t.mock.timers.reset()
    }
    assert.equal(timedOut.ok, true, timedOut.output)
    const receipt = timedOut.fields.deliveries[0]
    assert.equal(receipt.timedOut, true)
    assert.equal(receipt.woke, false)
    assert.equal(receipt.planAttemptId, undefined)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const failed = state.plan.attemptLog[1]
    assert.equal(failed.state, 'terminal')
    assert.equal(failed.terminalOutcome, 'failed')
    assert.equal(failed.dispatchOutcome, 'failed')
    assert.equal(failed.terminalCode, 'send-timeout')
    assert.equal(failed.planRevision, 2)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed', 'a timed-out wake never changes the completed gate')
    assert.equal(liveWorkerCapacityUsage(state), 0)

    harness.subagents.state.onSendMessage = null
    const resumed = await spawn(harness, {
      missionId: 'M1',
      context: `worker:${row.name}`,
      environment: 'reuse',
      attemptId: 'warm-retry-after-timeout',
      reason: 'operator retries the accepted retask by warm resume after the timed-out wake',
    })
    assert.equal(resumed.ok, true, resumed.output)
    assert.equal(resumed.fields.resumed, true)
    assert.equal(resumed.fields.planAttemptId, 'plan-attempt-3-M1-worker')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 3)
    const active = state.plan.attemptLog[2]
    assert.equal(active.state, 'active')
    assert.equal(active.owner, 'manual')
    assert.equal(active.planRevision, 2)
    assert.equal(active.dispatchOutcome, 'accepted')
    assert.deepEqual(active.inputSnapshot.tasks.map((task) => task.text), ['a', 'fresh accepted work'])
    assert.equal(active.runtimeRefs.turnId, state.turns.at(-1).id)
    assert.equal(state.turns.at(-1).planAttemptId, active.attemptId)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('F365-4: cancelled wake on a completed retasked node can be retried by fresh manual spawn', async () => {
  await withHarness({ spawn: { maxLiveWorkers: 1 } }, async (harness) => {
    const row = await completedRetasked(harness)
    let startedResolve = null
    const started = new Promise((resolve) => { startedResolve = resolve })
    harness.subagents.state.onSendMessage = async () => {
      startedResolve()
      return new Promise(() => {})
    }
    const controller = new AbortController()
    const exec = { ...harness.exec, signal: controller.signal }
    const pending = harness.tools.get('tower_send').execute({
      repoRoot: harness.repo,
      to: row.name,
      subject: 'cancelled wake after retask',
      body: 'execute the accepted retask but the caller cancels delivery',
      wake: true,
      reason: 'operator cancels the wake while it is in delivery',
    }, exec).then(() => null, (error) => error)
    await started
    controller.abort(new Error('caller went away'))
    const cancelError = await pending
    assert.ok(cancelError && typeof cancelError === 'object', 'the cancelled delivery rejects')
    assert.equal(cancelError.code, 'cancelled')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const failed = state.plan.attemptLog[1]
    assert.equal(failed.state, 'terminal')
    assert.equal(failed.terminalOutcome, 'failed')
    assert.equal(failed.dispatchOutcome, 'failed')
    assert.equal(failed.terminalCode, 'send-cancelled')
    assert.equal(failed.planRevision, 2)
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'completed', 'a cancelled wake never changes the completed gate')
    assert.equal(liveWorkerCapacityUsage(state), 0)

    harness.subagents.state.onSendMessage = null
    harness.subagents.setHold(true)
    const spawned = await spawn(harness, {
      missionId: 'M1',
      reason: 'operator retries the accepted retask with a fresh manual spawn after the cancelled wake',
    })
    assert.equal(spawned.ok, true, spawned.output)
    assert.equal(spawned.fields.planAttemptId, 'plan-attempt-3-M1-worker')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 3)
    const active = state.plan.attemptLog[2]
    assert.equal(active.state, 'active')
    assert.equal(active.owner, 'manual')
    assert.equal(active.planRevision, 2)
    assert.equal(active.dispatchOutcome, 'accepted')
    assert.deepEqual(active.inputSnapshot.tasks.map((task) => task.text), ['a', 'fresh accepted work'])
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('N481.1: warm in-place resume marks its plan attempt dispatchOutcome accepted and binds turn/roster refs', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness, [{ title: 'Warm accepted dispatch', scope: ['src/a.js'], tasks: ['do it'] }])
    const row = await firstStoppedWorker(harness)
    const worktree = (await harness.tower.load({ persist: false })).missions[0].worktree
    fs.writeFileSync(path.join(worktree.path, 'worked.txt'), 'committed work\n')
    git(worktree.path, ['add', 'worked.txt'])
    git(worktree.path, ['commit', '-m', 'worker progress'])
    harness.subagents.setCatalog([{ id: row.agentId, activity: 'inactive' }])
    const resumed = await spawn(harness, {
      missionId: 'M1', context: `worker:${row.name}`, environment: 'reuse', attemptId: 'warm-accepted-1',
      reason: 'resume the stopped manual worker',
    })
    assert.equal(resumed.ok, true, resumed.output)
    assert.equal(resumed.fields.resumed, true)
    const state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[1]
    assert.equal(attempt.attemptId, resumed.fields.planAttemptId)
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.dispatchOutcome, 'accepted', 'a delivered in-place resume is accepted, not unknown')
    assert.equal(attempt.runtimeRefs.turnId, state.turns.at(-1).id)
    assert.equal(attempt.runtimeRefs.rosterName, row.name)
    assert.equal(attempt.runtimeRefs.agentId, row.agentId)
    assert.equal(typeof attempt.runtimeRefs.operationalAttemptId, 'string')
    assert.notEqual(attempt.runtimeRefs.operationalAttemptId, 'unknown')
    assert.equal(state.turns.at(-1).planAttemptId, attempt.attemptId)
    assert.equal(state.roster.find((entry) => entry.name === row.name).planAttemptId, attempt.attemptId)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('N481.2: own-attempt replay redacts operator ownership narratives while operator replay keeps them', async () => {
  await withHarness({}, async (harness) => {
    await planOne(harness)
    harness.subagents.setHold(true)
    const secret = 'operator-secret-reason-do-not-leak-to-worker'
    const spawned = await spawn(harness, { missionId: 'M1', reason: secret })
    assert.equal(spawned.ok, true, spawned.output)
    const state = await harness.tower.load({ persist: false })
    const row = workerRow(state, 'M1')
    const attemptId = spawned.fields.planAttemptId
    assert.equal(state.plan.attemptLog[0].ownershipHistory[0].reason, secret)
    const operatorView = await callFacade(harness.tools, `tower.mission.planDag({ limit: 5, attemptId: ${JSON.stringify(attemptId)} })`, harness.exec)
    assert.equal(operatorView.planAttempt.available, true)
    assert.equal(operatorView.planAttempt.ownershipHistory[0].actor, 'tower')
    assert.equal(operatorView.planAttempt.ownershipHistory[0].reason, secret)
    const workerExec = { agent: { id: String(row.agentId), session: { header: { cwd: harness.repo } } }, signal: new AbortController().signal }
    const own = await callFacade(harness.tools, `tower.mission.planDag({ limit: 5, attemptId: ${JSON.stringify(attemptId)} })`, workerExec)
    assert.equal(own.planAttempt.available, true, 'the worker still sees its own attempt identity and frozen input')
    assert.equal(own.planAttempt.owner, 'manual')
    assert.equal(own.planAttempt.attemptId, attemptId)
    assert.deepEqual(own.planAttempt.inputSnapshot, state.plan.attemptLog[0].inputSnapshot)
    const serialized = JSON.stringify(own.planAttempt)
    assert.equal(serialized.includes(secret), false, 'operator reason must not leak to the worker replay')
    const history = own.planAttempt.ownershipHistory
    assert.ok(Array.isArray(history) && history.length === 1)
    assert.equal(history[0].action, 'acquire')
    assert.equal(history[0].owner, 'manual')
    assert.equal(typeof history[0].at, 'number')
    assert.notEqual(history[0].actor, 'tower')
    assert.notEqual(history[0].role, 'tower')
    assert.equal(history[0].reason, undefined)
    assert.equal(history[0].ref, undefined)
  })
})
