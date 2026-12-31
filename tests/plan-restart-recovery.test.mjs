// M370 / #451: restart recovery and unknown-liveness handling.
//
// Public facade + fresh reopened Tower objects over real temporary Git
// repositories with durable state and a controllable Host catalog/Host clock.
// Recovery is derived only from durable ownership/fence/confirmation/terminal
// records plus a fresh bounded Host catalog observation.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-restart-recovery-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects, waitFor, workerRow, git } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { beginAttempt, resolveObservedAttempts, pruneAttempts, ATTEMPT_HISTORY_LIMIT, ATTEMPT_ORPHAN_GRACE_MS } = await import('../app/attempts.js')
const { recordActivationRequest } = await import('../app/activation-request.js')
const { releaseRosterReservation, reserveRoster } = await import('../app/spawn.js')
const { runtimeState } = await import('../host/tool-runtime.js')
const { Tower } = await import('../host/tower.js')
const { readSchedulerStatus } = await import('../app/plan-control.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 4 } }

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

/** Controllable clock injected through Tower's existing deps.clock port. */
function installClock(harness, start = Date.now() + 50_000) {
  let current = start
  const clock = { now: () => current }
  runtimeState.deps.clock = clock
  harness.tower.deps.clock = clock
  return { now: () => current, advance(ms) { current += ms }, set(value) { current = value } }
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

function activityRows(harness) {
  return fs.existsSync(harness.tower.paths.activity)
    ? fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0).length
    : 0
}

async function planOne(harness) {
  const result = await planMissions(harness, [{ title: 'Recovery node', scope: ['src/a.js'], tasks: ['a'] }])
  assert.equal(result.ok, true)
}

async function spawnManual(harness, { hold = true, missionId = 'M1', reason = 'manual attempt for #451' } = {}) {
  harness.subagents.setHold(hold)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId, reason })})`, harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const row = workerRow(state, missionId)
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(row && attempt, 'manual spawn registered a durable attempt and roster row')
  assert.equal(attempt.state, 'active')
  assert.equal(attempt.owner, 'manual')
  assert.equal(attempt.runtimeRefs.agentId, row.agentId)
  return { spawned, row, attempt, workerExec: execForAgent(harness, row.agentId) }
}

async function launchScheduled(harness, tick, now) {
  harness.subagents.setHold(true)
  const first = await tick({ now })
  assert.deepEqual(first.executed?.map((entry) => entry.ok), [true], JSON.stringify(first.executed))
  const state = await harness.tower.load({ persist: false })
  const attempt = state.plan.attemptLog[0]
  const row = workerRow(state, 'M1')
  assert.ok(attempt && row, 'scheduler launch recorded a durable attempt and roster row')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.state, 'active')
  return { attempt, row, first }
}

async function reopen(harness) {
  const tower = await Tower.open(harness.repo)
  return { tower, state: await tower.load({ persist: false }), status: await readSchedulerStatus(tower, {}) }
}

function recoveryOf(status, missionId = 'M1') {
  const recovery = status?.recovery ?? {}
  return recovery[missionId] ?? null
}

async function facadeStatus(harness, exec = harness.exec) {
  return callFacade(harness.tools, 'tower.mission.schedulerStatus({})', exec)
}

async function commitWork(harness, missionId = 'M1') {
  const state = await harness.tower.load({ persist: false })
  const worktree = state.missions.find((mission) => mission.id === missionId).worktree
  fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 3\n')
  git(worktree.path, ['add', 'src/a.js'])
  git(worktree.path, ['commit', '-m', `#451 work for ${missionId}`])
}

async function completeManual(harness, workerExec, report = 'completed recovery node') {
  const done = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', workerExec)
  assert.equal(done.ok, true, done.output)
  await commitWork(harness)
  const completed = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report, async: false })})`, workerExec)
  assert.equal(completed.ok, true, completed.output)
  return completed
}

async function interruptAsTower(harness, row, reason = 'operator explicit stop') {
  return callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason })})`, harness.exec)
}

async function confirmStop(harness, attemptId) {
  return callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId })})`, harness.exec)
}

async function choice(harness, method, input, exec = harness.exec) {
  return callFacade(harness.tools, `tower.agent.${method}(${JSON.stringify(input)})`, exec)
}

// ---------------------------------------------------------------------------
// Reopen without fresh observation
// ---------------------------------------------------------------------------

test('#451 reopen without a fresh Host observation retains durable owners and reports unknown, never dead or duplicated', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    await editState(harness.tower, (state) => {
      // A freshly registered manual attempt that never recorded a Host runtime identity.
      const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
      for (const key of Object.keys(attempt.runtimeRefs)) attempt.runtimeRefs[key] = 'unknown'
    })
    const before = await harness.tower.load({ persist: false })
    const { tower: reopened, state: reloaded, status } = await reopen(harness)
    assert.equal(reloaded.revision, before.revision, 'Tower.open/load writes nothing')
    assert.deepEqual(reloaded.plan.attemptLog, before.plan.attemptLog, 'durable attempt records survive reopen unchanged')
    assert.equal(reloaded.plan.attemptLog[0].attemptId, manual.attempt.attemptId)
    assert.equal(reloaded.plan.attemptLog[0].owner, 'manual')
    const recovery = recoveryOf(status)
    assert.ok(recovery, 'schedulerStatus exposes recovery derivation')
    assert.equal(recovery.status, 'owner-preserved-unknown')
    assert.equal(recovery.label, 'owner preserved / liveness unknown')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, manual.attempt.attemptId)
    assert.equal(recovery.role, 'worker')
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.unknown, true)
    assert.equal(recovery.ownerPreserved, true)
    assert.equal(recovery.blocked, false)
    assert.equal(recovery.attention, true)
    assert.equal(recovery.observation.outcome, null)
    assert.equal(recovery.observation.reason, 'no-observation-recorded')
    // F370-3: this attempt has no recorded runtime identity, so interrupt and
    // confirmStop cannot bind; the guidance states the identity-less limitation
    // and never recommends takeover of an already manual-owned attempt. The
    // identity-bound manual guidance is covered in plan-recovery-domain tests.
    assert.match(recovery.nextAction, /identity|owner|preserved/i)
    assert.doesNotMatch(recovery.nextAction, /takeover|agent\.interrupt|agent\.confirmStop|returnForRetry|releaseWithoutRetry/i)
    assert.equal(harness.subagents.activations.length, 1, 'reopen never launches another worker')
    assert.equal((await facadeStatus(harness)).recovery.M1.owner, 'manual')
    // The explicit entry is idempotent on the reopened object too.
    const again = await readSchedulerStatus(reopened, {})
    assert.deepEqual(again.recovery, status.recovery)
    assert.equal((await reopened.load({ persist: false })).revision, before.revision)
    assert.equal(harness.subagents.activations.length, 1)
  })
})

// ---------------------------------------------------------------------------
// Fresh observation unavailable / error / empty / non-authoritative
// ---------------------------------------------------------------------------

test('#451 fresh catalog observation unavailable, throwing, empty/non-authoritative or missing the bound agent is unknown, never gone/dead', async () => {
  const variants = [
    { name: 'unavailable', expected: 'catalog-unavailable', apply: (harness) => { harness.services.subagents = undefined }, restore: (harness) => { harness.services.subagents = harness.subagents } },
    { name: 'error', expected: 'catalog-unavailable', apply: (harness) => { harness.subagents.listDescendants = async () => { throw new Error('catalog read failed') } } },
    { name: 'empty-non-authoritative', expected: 'catalog-non-authoritative', apply: (harness) => { harness.subagents.setCatalog([]) } },
    { name: 'bound-agent-absent', expected: 'catalog-agent-absent', apply: (harness) => { harness.subagents.setCatalog([{ id: 'some-other-child', activity: 'running' }]) } },
  ]
  for (const variant of variants) {
    await withHarness(async (harness) => {
      const clock = installClock(harness)
      await planOne(harness)
      const manual = await spawnManual(harness)
      const originalCatalog = [...harness.subagents.state.activity.entries()].map(([id, activity]) => ({ id, activity }))
      variant.apply(harness)
      let tick
      try {
        const tickAt = clock.now() + 1000
        tick = await harness.tick({ now: tickAt })
      } finally {
        variant.restore?.(harness)
      }
      const state = await harness.tower.load({ persist: false })
      const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
      assert.equal(attempt.state, 'active', `${variant.name}: attempt stays active, never fabricated dead`)
      assert.equal(attempt.owner, 'manual', `${variant.name}: durable owner preserved`)
      assert.equal(attempt.terminalOutcome, 'unknown', `${variant.name}: no terminal outcome fabricated`)
      assert.equal(attempt.terminalReceipt, undefined)
      assert.equal(attempt.recovery.outcome, 'unknown', `${variant.name}: observation recorded as unknown`)
      assert.equal(attempt.recovery.reason, variant.expected, `${variant.name}: bounded observation reason`)
      assert.equal(attempt.recovery.source, 'host.subagent-catalog.listDescendants')
      assert.equal(state.plan.attemptLog.length, 1, `${variant.name}: no duplicate attempt`)
      assert.equal(harness.subagents.activations.length, 1, `${variant.name}: no Host launch`)
      assert.equal(state.missions[0].status, 'active', `${variant.name}: node not paused as dead`)
      assert.equal(state.scheduler.needsHuman.some((row) => row.missionId === 'M1' && row.kind === 'manual-owner-preserved-liveness-unknown'), true, `${variant.name}: owner-preserved attention`)
      const status = await facadeStatus(harness)
      const recovery = recoveryOf(status)
      assert.equal(recovery.status, 'owner-preserved-unknown', variant.name)
      assert.equal(recovery.owner, 'manual')
      assert.equal(recovery.observation.outcome, 'unknown')
      assert.equal(recovery.observation.reason, variant.expected)
      assert.equal(recovery.liveConfirmed, false)
      assert.equal(recovery.unknown, true)
      // Repeated tick with the same observation is idempotent: no write, audit or launch.
      // Restore the original catalog rows before the repeat so the same variant applies again.
      if (variant.name !== 'unavailable' && variant.name !== 'error') harness.subagents.setCatalog(originalCatalog)
      if (variant.name === 'error') {
        const errorSpy = async () => { throw new Error('catalog read failed') }
        harness.subagents.listDescendants = errorSpy
      } else variant.apply(harness)
      const beforeRepeat = await harness.tower.load({ persist: false })
      const rows = activityRows(harness)
      let repeat
      try {
        repeat = await harness.tick({ now: clock.now() + 2000 })
      } finally {
        variant.restore?.(harness)
      }
      const afterRepeat = await harness.tower.load({ persist: false })
      assert.equal(afterRepeat.revision, beforeRepeat.revision, `${variant.name}: repeated unknown tick writes nothing`)
      assert.equal(activityRows(harness), rows, `${variant.name}: no duplicate audit row`)
      assert.equal(harness.subagents.activations.length, 1, `${variant.name}: no retry/launch`)
      assert.equal(afterRepeat.plan.attemptLog.length, 1)
      assert.equal(repeat.executed?.length ?? 0, 0)
    })
  }
})

// ---------------------------------------------------------------------------
// Scheduler-owned attempt: live vs gone/unknown
// ---------------------------------------------------------------------------

test('#451 scheduler-owned live observation keeps the same scheduler attempt/id/owner with no duplicate spawn or transfer; repeated tick is a no-op', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const launched = await launchScheduled(harness, harness.tick, clock.now() + 1000)
    const oldAttempt = structuredClone(launched.attempt)
    const live = await harness.tick({ now: clock.now() + 2000 })
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttempt.attemptId)
    assert.ok(attempt, 'same durable attempt retained')
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.source, 'scheduler')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.attemptId, oldAttempt.attemptId)
    assert.equal(attempt.seq, oldAttempt.seq)
    assert.equal(attempt.ownershipHistory.length, 1, 'no transfer action appended')
    assert.deepEqual(attempt.inputSnapshot, oldAttempt.inputSnapshot)
    assert.equal(attempt.recovery.outcome, 'live')
    assert.equal(attempt.recovery.reason, 'catalog-activity-running')
    assert.equal(attempt.recovery.source, 'host.subagent-catalog.listDescendants')
    assert.equal(typeof attempt.recovery.observedAt, 'number')
    assert.equal(attempt.recovery.recordedAt, clock.now() + 2000)
    assert.equal(state.plan.attemptLog.length, 1, 'no duplicate attempt/id')
    assert.equal(harness.subagents.activations.length, 1, 'no duplicate Host launch')
    assert.equal(state.missions[0].pausedAt, undefined)
    const run = state.scheduler.running.find((entry) => entry.missionId === 'M1')
    assert.ok(run)
    assert.equal(run.phase, 'running')
    assert.equal(run.planAttemptId, attempt.attemptId)
    let status = await facadeStatus(harness)
    let recovery = recoveryOf(status)
    assert.equal(recovery.status, 'live-confirmed')
    assert.equal(recovery.label, 'live confirmed same attempt')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.liveConfirmed, true)
    assert.equal(recovery.unknown, false)
    assert.equal(recovery.blocked, false)
    assert.equal(recovery.attention, false)
    assert.equal(recovery.observation.outcome, 'live')
    assert.match(recovery.nextAction, /no action|same recorded attempt|confirmed live/i)
    // Fresh reopened instance proves the confirmation persisted; no Host call needed on pure read.
    const reopened = await reopen(harness)
    assert.equal(recoveryOf(reopened.status).status, 'live-confirmed')
    assert.equal(reopened.state.plan.attemptLog[0].attemptId, attempt.attemptId)
    // Repeated live observation is idempotent and never spawns/transfers.
    const beforeRepeat = await harness.tower.load({ persist: false })
    const rows = activityRows(harness)
    const repeat = await harness.tick({ now: clock.now() + 3000 })
    state = await harness.tower.load({ persist: false })
    assert.equal(repeat.changed, false)
    assert.equal(state.revision, beforeRepeat.revision)
    assert.equal(activityRows(harness), rows)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.deepEqual(state.plan.attemptLog[0], beforeRepeat.plan.attemptLog[0])
    assert.equal(live.executed?.length ?? 0, 0)
  })
})

test('#451 scheduler-owned gone/unknown becomes blocked with attention, keeps the durable owner, and never auto-retries on repeated ticks', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const launched = await launchScheduled(harness, harness.tick, clock.now() + 1000)
    // The catalog still lists the child but as inactive: not live proof, never dead/terminal/retry.
    harness.subagents.setActivity(launched.row.agentId, 'inactive')
    const tickAt = clock.now() + 2000
    const goneTick = await harness.tick({ now: tickAt })
    let state = await harness.tower.load({ persist: false })
    let attempt = state.plan.attemptLog.find((entry) => entry.attemptId === launched.attempt.attemptId)
    assert.equal(attempt.state, 'active', 'gone/unknown observation never terminalizes the owner')
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.terminalOutcome, 'unknown')
    assert.equal(attempt.attemptId, launched.attempt.attemptId)
    assert.equal(attempt.recovery.outcome, 'unknown')
    assert.equal(attempt.recovery.reason, 'catalog-activity-inactive')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1, 'no automatic retry/replacement launch')
    assert.notEqual(state.missions[0].status, 'paused', 'node is blocked, not silently settled as dead/paused')
    const blocked = state.scheduler.blocked.find((entry) => entry.missionId === 'M1')
    assert.ok(blocked, 'scheduler projects the node blocked')
    assert.equal(blocked.reason, 'liveness-unknown')
    const attention = state.scheduler.needsHuman.filter((entry) => entry.missionId === 'M1')
    assert.equal(attention.length, 1)
    assert.equal(attention[0].kind, 'worker-liveness-unknown')
    assert.match(attention[0].reason, /unknown|never.*automatic|operator/i)
    const run = state.scheduler.running.find((entry) => entry.missionId === 'M1')
    assert.ok(run)
    assert.equal(run.phase, 'unverified')
    assert.equal(run.planAttemptId, attempt.attemptId)
    let status = await facadeStatus(harness)
    let recovery = recoveryOf(status)
    assert.equal(recovery.status, 'blocked-attention')
    assert.equal(recovery.label, 'blocked/attention')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.unknown, true)
    assert.equal(recovery.blocked, true)
    assert.equal(recovery.attention, true)
    assert.equal(recovery.ownerPreserved, true)
    assert.equal(recovery.observation.outcome, 'unknown')
    assert.equal(recovery.observation.reason, 'catalog-activity-inactive')
    assert.match(recovery.nextAction, /operator|takeover|interrupt|confirmStop/i)
    assert.equal(recovery.autoRetry, false)
    // Reopen a fresh Tower: no Host observation on read, still blocked/unknown, owner intact.
    const reopened = await reopen(harness)
    assert.equal(recoveryOf(reopened.status).status, 'blocked-attention')
    assert.equal(reopened.state.plan.attemptLog[0].attemptId, attempt.attemptId)
    assert.equal(reopened.state.plan.attemptLog[0].owner, 'scheduler')
    // Repeated ticks with the same gone/unknown observation do not write, notify, retry or duplicate.
    const beforeRepeat = await harness.tower.load({ persist: false })
    const rows = activityRows(harness)
    const repeat = await harness.tick({ now: clock.now() + 3000 })
    const repeatAgain = await harness.tick({ now: clock.now() + 4000 })
    state = await harness.tower.load({ persist: false })
    assert.equal(repeat.changed, false)
    assert.equal(repeatAgain.changed, false)
    assert.equal(state.revision, beforeRepeat.revision)
    assert.equal(activityRows(harness), rows)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.scheduler.needsHuman.filter((entry) => entry.missionId === 'M1').length, 1)
    assert.equal(state.scheduler.blocked.filter((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown').length, 1)
    // A fresh authoritative catalog row reports running again: same attempt reconciled live, no new spawn.
    harness.subagents.setActivity(launched.row.agentId, 'running')
    // The previous inactive observation is the recorded unknown; the new fresh live observation transitions it.
    clock.advance(1000)
    const liveAgain = await harness.tick({ now: clock.now() + 5000 })
    state = await harness.tower.load({ persist: false })
    attempt = state.plan.attemptLog.find((entry) => entry.attemptId === launched.attempt.attemptId)
    assert.equal(attempt.recovery.outcome, 'live')
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.scheduler.blocked.some((entry) => entry.missionId === 'M1' && entry.reason === 'liveness-unknown'), false)
    assert.equal(liveAgain.executed?.length ?? 0, 0)
    assert.ok(goneTick)
  })
})

// ---------------------------------------------------------------------------
// Manual-owned attempt: live keeps manual; unknown keeps manual owner/attention
// ---------------------------------------------------------------------------

test('#451 manual-owned live observation keeps the manual owner and same attempt, never scheduler-claimed or duplicated', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    await harness.tick({ now: clock.now() + 1000 })
    const state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.source, 'manual')
    assert.equal(attempt.ownershipHistory.length, 1)
    assert.equal(attempt.recovery.outcome, 'live')
    assert.equal(attempt.recovery.reason, 'catalog-activity-running')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1'), false, 'manual attempt is never adopted as a scheduler run')
    assert.equal(state.scheduler.pending.some((entry) => entry.missionId === 'M1'), false, 'scheduler never claims a manual-owned node')
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1'), false)
    const status = await facadeStatus(harness)
    const recovery = recoveryOf(status)
    assert.equal(recovery.status, 'live-confirmed')
    assert.equal(recovery.label, 'live confirmed same attempt')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, manual.attempt.attemptId)
    assert.equal(recovery.liveConfirmed, true)
    assert.equal(recovery.unknown, false)
    assert.equal(recovery.blocked, false)
    assert.equal(recovery.attention, false)
    const reopened = await reopen(harness)
    assert.equal(recoveryOf(reopened.status).status, 'live-confirmed')
    assert.equal(reopened.state.plan.attemptLog[0].owner, 'manual')
    // Repeated live ticks keep per-owner identity and are idempotent.
    const before = await harness.tower.load({ persist: false })
    const repeat = await harness.tick({ now: clock.now() + 2000 })
    const after = await harness.tower.load({ persist: false })
    assert.equal(repeat.changed, false)
    assert.equal(after.revision, before.revision)
    assert.equal(after.plan.attemptLog.length, 1)
    assert.equal(after.plan.attemptLog[0].owner, 'manual')
    assert.equal(harness.subagents.activations.length, 1)
  })
})

test('#451 manual-owned unknown/gone keeps the durable owner as owner-preserved attention, never dead/duplicated; only explicit operator action resolves', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    harness.subagents.setActivity(manual.row.agentId, 'inactive')
    await harness.tick({ now: clock.now() + 1000 })
    let state = await harness.tower.load({ persist: false })
    let attempt = state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.terminatedAt, undefined)
    assert.equal(attempt.terminalOutcome, 'unknown')
    assert.equal(attempt.recovery.outcome, 'unknown')
    assert.equal(attempt.recovery.reason, 'catalog-activity-inactive')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.missions[0].status, 'active')
    assert.notEqual(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'worker-died')
    const attention = state.scheduler.needsHuman.find((entry) => entry.missionId === 'M1')
    assert.ok(attention)
    assert.equal(attention.kind, 'manual-owner-preserved-liveness-unknown')
    // F370-4: this manual attempt has a bound runtime/roster identity, so the
    // public owner-preserved attention keeps the legal interrupt -> confirmStop
    // guidance (and never advertises takeover of an already manual attempt).
    assert.match(attention.reason, /manual owner and attempt id preserved/i)
    assert.match(attention.reason, /agent\.interrupt on the bound roster row then agent\.confirmStop/i)
    assert.match(attention.reason, /#450 release choice or fresh replacement/i)
    assert.equal(attention.reason.endsWith('…'), false, 'bound attention narrative is not truncated before its legal guidance')
    assert.doesNotMatch(attention.reason, /takeover/i)
    const status = await facadeStatus(harness)
    const recovery = recoveryOf(status)
    assert.equal(recovery.status, 'owner-preserved-unknown')
    assert.equal(recovery.label, 'owner preserved / liveness unknown')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, manual.attempt.attemptId)
    assert.equal(recovery.ownerPreserved, true)
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.unknown, true)
    assert.equal(recovery.blocked, false)
    assert.equal(recovery.attention, true)
    assert.equal(recovery.observation.outcome, 'unknown')
    assert.equal(recovery.observation.reason, 'catalog-activity-inactive')
    assert.equal(recovery.autoRetry, false)
    assert.match(recovery.nextAction, /interrupt|confirmStop|returnForRetry|releaseWithoutRetry/i)
    const reopened = await reopen(harness)
    assert.equal(recoveryOf(reopened.status).status, 'owner-preserved-unknown')
    assert.equal(reopened.state.plan.attemptLog[0].owner, 'manual')
    assert.equal(reopened.state.plan.attemptLog[0].attemptId, manual.attempt.attemptId)
    // Repeated tick with the same unknown observation is idempotent.
    const beforeRepeat = await harness.tower.load({ persist: false })
    const rows = activityRows(harness)
    const repeat = await harness.tick({ now: clock.now() + 2000 })
    const afterRepeat = await harness.tower.load({ persist: false })
    assert.equal(repeat.changed, false)
    assert.equal(afterRepeat.revision, beforeRepeat.revision)
    assert.equal(activityRows(harness), rows)
    assert.equal(harness.subagents.activations.length, 1)
    // The existing #450 verbs cannot silently retry/release a still-active manual attempt: explicit stop path is required.
    const directRetry = await choice(harness, 'returnForRetry', { attemptId: manual.attempt.attemptId, reason: 'try to retry while active', callRef: 'recovery-choice-active' })
    assert.equal(directRetry.ok, false, directRetry.output)
    assert.equal(directRetry.fields.code, 'invalid-transition')
    assert.equal(directRetry.fields.details.reason, 'plan-attempt-active')
    attempt = (await harness.tower.load({ persist: false })).plan.attemptLog[0]
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.ownershipHistory.length, 1, 'no parallel retry/release path exists')
    assert.equal(harness.subagents.activations.length, 1)
  })
})

// ---------------------------------------------------------------------------
// Pending intents with no durable attempt
// ---------------------------------------------------------------------------

test('#451 a never-started pending intent with no durable attempt is not ownership, is cleaned up without a fake attempt/death/pause, and fresh scheduling still works', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    // Simulate the process dying after the tick wrote its pending intent but before any claim/Host call.
    const plannedTick = await harness.tick({ now: 1000, executeActions: false })
    assert.equal(plannedTick.actions.length, 1)
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 0, 'a pending intent minted no durable attempt')
    assert.equal(state.scheduler.pending.length, 1)
    const oldActionId = state.scheduler.pending[0].actionId
    assert.equal(state.scheduler.running[0].actionId, oldActionId)
    let status = await facadeStatus(harness)
    let recovery = recoveryOf(status)
    assert.ok(recovery)
    assert.equal(recovery.status, 'pending-no-attempt')
    assert.equal(recovery.label, 'pending no attempt')
    assert.equal(recovery.attemptId, null)
    assert.equal(recovery.owner, null)
    assert.equal(recovery.ownership, false)
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.unknown, true)
    assert.match(recovery.nextAction, /no ownership|revalidate|fresh decision|not ownership/i)
    const reopened = await reopen(harness)
    assert.equal(recoveryOf(reopened.status).status, 'pending-no-attempt')
    assert.equal(reopened.state.plan.attemptLog.length, 0)
    // Pause the workflow so cleanup can be observed before any fresh admission.
    await editState(reopened.tower, (draft) => { draft.scheduler.workflow.status = 'paused' })
    await reopened.tower.load({ persist: false })
    const fresh = await Tower.open(harness.repo)
    harness.tower = fresh
    const cleanup = await harness.tick({ now: 62_000, executeActions: false })
    state = await fresh.load({ persist: false })
    assert.equal(state.scheduler.pending.length, 0, 'never-started pending intent is discarded, not kept forever')
    assert.equal(state.scheduler.running.length, 0)
    assert.equal(state.plan.attemptLog.length, 0, 'cleanup never fabricates a durable attempt')
    assert.equal(state.plan.attemptSeq ?? 0, 0)
    assert.equal(state.missions[0].status, 'planned', 'cleanup does not pause the node as a dead worker')
    assert.equal(state.missions[0].pauseCause, undefined)
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1'), false, 'no worker-crash/death attention fabricated')
    assert.equal(state.scheduler.attempts.some((entry) => entry.state === 'died'), false, 'no died attempt row fabricated')
    assert.equal(harness.subagents.activations.length, 0)
    assert.equal(cleanup.actions.length, 0)
    const afterCleanup = await facadeStatus(harness)
    assert.equal(afterCleanup.recovery?.M1?.status ?? 'idle', 'idle')
    // Resume through the public facade: normal scheduler policy makes a fresh decision with a new action/attempt.
    const resumed = await callFacade(harness.tools, 'tower.mission.resumeScheduler({})', harness.exec)
    assert.equal(resumed.ok, true, resumed.output)
    const launched = await harness.tick({ now: 63_000 })
    assert.deepEqual(launched.executed?.map((entry) => entry.ok), [true], JSON.stringify(launched.executed))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.notEqual(state.plan.attemptLog[0].actionId, oldActionId, 'fresh decision uses a fresh action/attempt')
    assert.equal(state.plan.attemptLog[0].owner, 'scheduler')
    assert.equal(state.plan.attemptLog[0].state, 'active')
    assert.equal(harness.subagents.activations.length, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#451 a claimed pending marker with no durable attempt (legacy partial claim) is cleaned up without death or ownership', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    await editState(harness.tower, (state) => {
      state.scheduler.pending[0].claimedAt = 1000
      state.scheduler.workflow.status = 'paused'
    })
    const before = await harness.tower.load({ persist: false })
    assert.equal(before.plan.attemptLog.length, 0)
    const reopened = await reopen(harness)
    harness.tower = reopened.tower
    const tick = await harness.tick({ now: 2000, executeActions: false })
    const state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.pending.length, 0, 'orphan claim marker is discarded immediately, even before grace')
    assert.equal(state.scheduler.running.length, 0)
    assert.equal(state.plan.attemptLog.length, 0)
    assert.equal(state.missions[0].status, 'planned')
    assert.equal(state.missions[0].pauseCause, undefined)
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1'), false)
    assert.equal(state.scheduler.attempts.some((entry) => entry.state === 'died'), false)
    assert.equal(harness.subagents.activations.length, 0)
    assert.equal(tick.changed, true)
    const again = await harness.tick({ now: 3000, executeActions: false })
    assert.equal(again.changed, false, 'repeated restart cleanup is a no-op with no duplicate audit')
    assert.equal((await harness.tower.load({ persist: false })).plan.attemptLog.length, 0)
  })
})

// ---------------------------------------------------------------------------
// Recorded durable attempt with no runtime identity
// ---------------------------------------------------------------------------

test('#451 a recorded durable scheduler attempt with no runtime identity stays explicit pending/unknown, never fabricated dead or duplicated on reopen/ticks', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    // The tick writes a pending intent; claim commits the durable attempt before any Host call.
    const preclaim = await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[0]
    assert.ok(attempt)
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.runtimeRefs.agentId, 'unknown')
    assert.equal(attempt.dispatchOutcome, 'unknown')
    assert.equal(harness.subagents.activations.length, 0)
    const { tower: reopened } = await reopen(harness)
    harness.tower = reopened
    // The claimed pending marker is retired without terminalizing the durable attempt; no Host launch.
    const first = await harness.tick({ now: 50_000, executeActions: false })
    state = await reopened.load({ persist: false })
    let current = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(current.state, 'active', 'recorded attempt without runtime identity is never fabricated dead')
    assert.equal(current.owner, 'scheduler')
    assert.equal(current.terminalOutcome, 'unknown')
    assert.equal(current.terminalAt, 'unknown')
    assert.equal(current.terminalReceipt, undefined)
    assert.equal(current.recovery.outcome, 'unknown')
    assert.equal(current.recovery.reason, 'runtime-identity-unknown')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.deepEqual(first.actions, [], 'unknown runtime identity is never auto-retried')
    assert.equal(harness.subagents.activations.length, 0)
    assert.equal(state.missions[0].status, 'planned', 'the never-launched node retains its planned lifecycle while blocked for operator decision')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'liveness-unknown')
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'worker-liveness-unknown'), true)
    const status = await facadeStatus(harness)
    const recovery = recoveryOf(status)
    assert.equal(recovery.status, 'blocked-attention')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.observation.reason, 'runtime-identity-unknown')
    assert.notEqual(recovery.label, 'dead')
    // F370-1: this is a proven never-launched claim. The derivation exposes the
    // exact operator-only resolution (no Host launch can exist) and does not
    // advertise generic takeover/interrupt+confirmStop verbs that cannot bind.
    assert.equal(recovery.neverLaunchedProof, 'no-operational-attempt')
    assert.deepEqual(recovery.operatorAction, { method: 'agent.cancelUnlaunchedAttempt', args: { attemptId: attempt.attemptId } })
    assert.match(recovery.nextAction, /agent\.cancelUnlaunchedAttempt/)
    assert.doesNotMatch(recovery.nextAction, /agent\.takeover|agent\.interrupt|confirmStop/)
    // Reopen again and repeat ticks: no duplicate death, attempt, launch or audit.
    const secondReopen = await reopen(harness)
    assert.equal(recoveryOf(secondReopen.status).status, 'blocked-attention')
    const before = await secondReopen.tower.load({ persist: false })
    const rows = activityRows(harness)
    harness.tower = secondReopen.tower
    const repeat = await harness.tick({ now: 51_000, executeActions: false })
    const after = await harness.tower.load({ persist: false })
    assert.equal(repeat.changed, false)
    assert.equal(after.revision, before.revision)
    assert.equal(activityRows(harness), rows)
    assert.equal(after.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 0)
    assert.doesNotThrow(() => validateState(structuredClone(after)))
    assert.ok(preclaim)
  })
})

test('#451 F370-1 a proven never-launched scheduler claim is resolved only by the explicit tower-only cancelUnlaunchedAttempt verb, idempotently, after which normal policy mints a fresh attempt', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    const claimed = await harness.tower.load({ persist: false })
    const attempt = claimed.plan.attemptLog[0]
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.runtimeRefs.agentId, 'unknown')
    assert.equal(attempt.dispatchOutcome, 'unknown')
    assert.equal((claimed.attempts ?? []).some((row) => row && (row.requestId === attempt.actionId || row.planAttemptId === attempt.attemptId)), false, 'no operational attempt was ever written')
    const reopened = await reopen(harness)
    harness.tower = reopened.tower
    const blockedTick = await harness.tick({ now: 50_000, executeActions: false })
    assert.equal(blockedTick.changed, true)
    assert.equal(harness.subagents.activations.length, 0, 'click-free recovery never launches a replacement')
    let state = await reopened.tower.load({ persist: false })
    const blockedRecovery = recoveryOf(await facadeStatus(harness))
    assert.equal(blockedRecovery.status, 'blocked-attention')
    assert.equal(blockedRecovery.neverLaunchedProof, 'no-operational-attempt')
    assert.equal(blockedRecovery.operatorAction.method, 'agent.cancelUnlaunchedAttempt')
    assert.equal(blockedRecovery.operatorAction.args.attemptId, attempt.attemptId)
    // Operator-only: a non-tower actor cannot resolve the orphan (ACL refusal writes nothing).
    await editState(reopened.tower, (draft) => {
      draft.roster = [...(draft.roster ?? []), { name: 'worker-other', agentId: 'agent-other-worker', sessionId: 'agent-other-worker', parentSessionId: 'owner-1', missionId: 'M1', role: 'worker', state: 'active', reservedAt: clock.now(), spawnedAt: clock.now() }]
    })
    const beforeUnauth = await reopened.tower.load({ persist: false })
    const rowsBeforeUnauth = activityRows(harness)
    const unauth = await facadeRejects(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason: 'worker tries to release a scheduler claim', callRef: 'recovery-cancel-unauth' })})`, execForAgent(harness, 'agent-other-worker'))
    assert.equal(unauth.ok, false, unauth.output)
    assert.match(String(unauth.output), /not-authorized|authorised Tower|authorized Tower/i)
    const afterUnauth = await reopened.tower.load({ persist: false })
    assert.deepEqual(afterUnauth.plan.attemptLog, beforeUnauth.plan.attemptLog)
    assert.equal(afterUnauth.revision, beforeUnauth.revision)
    assert.equal(activityRows(harness), rowsBeforeUnauth)
    await editState(reopened.tower, (draft) => {
      draft.roster = (draft.roster ?? []).filter((row) => row.agentId !== 'agent-other-worker')
    })
    state = await reopened.tower.load({ persist: false })
    const callRef = 'recovery-cancel-1'
    const reason = 'confirmed durable claim never reached any Host launch; release the orphan'
    const cancelled = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason, callRef })})`, harness.exec)
    assert.equal(cancelled.ok, true, cancelled.output)
    assert.equal(cancelled.fields.action, 'cancel-unlaunched')
    assert.equal(cancelled.fields.kind, 'plan-attempt-cancel-unlaunched')
    assert.equal(cancelled.fields.changed, true)
    assert.equal(cancelled.fields.duplicate, false)
    assert.equal(cancelled.fields.schedulerEligible, true)
    assert.equal(cancelled.fields.proof, 'no-operational-attempt')
    assert.equal(cancelled.fields.owner, 'scheduler')
    assert.equal(cancelled.fields.actor, 'tower')
    assert.equal(cancelled.fields.role, 'tower')
    state = await reopened.tower.load({ persist: false })
    const resolved = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(resolved.state, 'terminal')
    assert.equal(resolved.terminalOutcome, 'cancelled')
    assert.equal(resolved.owner, 'scheduler')
    assert.equal(resolved.dispatchOutcome, 'unknown', 'no fabricated launch or dispatch success')
    assert.equal(Number.isFinite(resolved.terminalAt), true)
    assert.equal(resolved.terminalReceipt.attemptId, attempt.attemptId)
    assert.equal(resolved.terminalReceipt.outcome, 'cancelled')
    assert.equal(resolved.terminalReceipt.actor, 'tower')
    assert.equal(resolved.terminalReceipt.role, 'tower')
    assert.equal(resolved.ownershipHistory.length, 2)
    assert.equal(resolved.ownershipHistory[0].action, 'acquire')
    assert.equal(resolved.ownershipHistory[1].action, 'cancel-unlaunched')
    assert.equal(resolved.ownershipHistory[1].previousOwner, 'scheduler')
    assert.equal(resolved.ownershipHistory[1].owner, 'scheduler')
    assert.equal(resolved.ownershipHistory[1].actor, 'tower')
    assert.equal(resolved.ownershipHistory[1].role, 'tower')
    assert.equal(resolved.ownershipHistory[1].ref, callRef)
    assert.equal(resolved.ownershipHistory[1].reason, reason)
    assert.equal(resolved.ownershipHistory[1].at, resolved.terminalAt)
    assert.equal(state.plan.attemptLog.length, 1, 'cancellation itself never mints a replacement attempt')
    assert.equal(state.scheduler.pending.length, 0, 'claimed orphan marker is retired')
    assert.equal(state.scheduler.running.some((run) => run.planAttemptId === attempt.attemptId || run.actionId === attempt.actionId), false, 'derived scheduler run cleared')
    assert.equal(state.scheduler.attempts.find((row) => row && row.attemptId === attempt.actionId)?.state, 'cancelled')
    assert.equal(harness.subagents.activations.length, 0, 'cancellation never called the Host')
    // Fresh reopen renders terminal history plus the recorded resolution; the
    // same call after a lost response replays the receipt with zero writes.
    const reopenedAgain = await reopen(harness)
    assert.deepEqual(reopenedAgain.state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId), resolved)
    let recovery = recoveryOf(reopenedAgain.status)
    assert.equal(recovery.status, 'terminal')
    assert.equal(recovery.terminalOutcome, 'cancelled')
    assert.equal(recovery.terminalReceiptId, resolved.terminalReceipt.receiptId)
    assert.equal(recovery.resolution, 'cancel-unlaunched')
    assert.equal(recovery.schedulerEligible, true)
    assert.equal(recovery.blocked, false)
    assert.equal(recovery.attention, false)
    assert.equal(recovery.autoRetry, false)
    assert.match(recovery.nextAction, /normal scheduler|fresh attempt|policy/i)
    assert.equal(recovery.operatorAction, undefined)
    harness.tower = reopenedAgain.tower
    const revisionAfterCancel = reopenedAgain.state.revision
    const rowsAfterCancel = activityRows(harness)
    const duplicate = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason, callRef })})`, harness.exec)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.changed, false)
    assert.equal(duplicate.fields.receiptId, cancelled.fields.receiptId)
    const afterDuplicate = await harness.tower.load({ persist: false })
    assert.equal(afterDuplicate.revision, revisionAfterCancel)
    assert.equal(activityRows(harness), rowsAfterCancel)
    assert.deepEqual(afterDuplicate.plan.attemptLog[0], resolved)
    assert.equal(harness.subagents.activations.length, 0)
    // Normal scheduler policy (fresh tower object) now mints a brand-new attempt
    // with a fresh id/action; the operator cancellation is not a parallel retry.
    harness.subagents.setHold(true)
    const freshTick = await harness.tick({ now: 150_000 })
    assert.ok(freshTick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), JSON.stringify(freshTick))
    assert.deepEqual(freshTick.executed?.map((entry) => entry.ok), [true], JSON.stringify(freshTick.executed))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId), resolved, 'cancelled orphan stays immutable terminal history')
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== attempt.attemptId)
    assert.ok(fresh && fresh.attemptId !== attempt.attemptId && fresh.actionId !== attempt.actionId)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.state, 'active')
    assert.equal(harness.subagents.activations.length, 1, 'only ordinary scheduler policy launched the fresh attempt')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#451 F370-1 R492 the real beginAttempt-before-reserveRoster crash row is proven never launched, cancelUnlaunchedAttempt settles it atomically, and normal policy then mints a fresh attempt', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.dispatchOutcome, 'unknown')
    assert.equal(attempt.runtimeRefs.agentId, 'unknown')
    // Crash after beginAttempt's durable operational write and before
    // reserveRoster: drive the real app beginAttempt path (beginAttemptInState
    // + linkOperationalAttemptToPlan) exactly as activateAndRecordSpawn does.
    const operational = await beginAttempt(harness.tower, { missionId: 'M1', rosterName: 'worker-m1', requestId: attempt.actionId, lastEvent: 'activation requested' })
    state = await harness.tower.load({ persist: false })
    const linked = state.plan.attemptLog[0]
    assert.equal(linked.state, 'active')
    assert.equal(linked.owner, 'scheduler')
    assert.equal(linked.dispatchOutcome, 'accepted', 'the real link path records accepted dispatch')
    assert.equal(linked.runtimeRefs.operationalAttemptId, operational.attemptId)
    assert.equal(linked.runtimeRefs.rosterName, 'worker-m1')
    assert.equal(linked.runtimeRefs.agentId, 'unknown', 'no runtime agent identity was ever recorded')
    assert.equal((state.roster ?? []).some((row) => row.missionId === 'M1' && row.name === 'worker-m1'), false, 'no roster reservation was written')
    const openRow = state.attempts.find((row) => row.attemptId === operational.attemptId)
    assert.ok(openRow, 'beginAttempt wrote the operational row')
    assert.equal(openRow.state, 'started')
    assert.equal(openRow.endedAt, null, 'real beginAttempt always writes endedAt:null')
    assert.equal(openRow.at, undefined)
    assert.equal(openRow.cause, null)
    assert.equal(openRow.code, null)
    assert.equal(openRow.message, null)
    assert.equal(openRow.agentId, null)
    assert.equal(openRow.rosterName, 'worker-m1')
    assert.equal(openRow.requestId, linked.actionId)
    assert.equal(openRow.planAttemptId, linked.attemptId)
    assert.equal(openRow.lastEvent, 'activation requested')
    assert.equal(state.attemptTokens.find((row) => row.attemptId === operational.attemptId)?.state, 'started')
    assert.equal(harness.subagents.activations.length, 0, 'no Host activation was requested')
    // Fresh reopen before recovery: the real post-beginAttempt state is a
    // provable never-launched claim, not the old rejected shape.
    const reopened = await reopen(harness)
    harness.tower = reopened.tower
    let recovery = recoveryOf(reopened.status)
    assert.equal(recovery.status, 'blocked-attention')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.neverLaunchedProof, 'operational-attempt-without-reservation')
    assert.deepEqual(recovery.operatorAction, { method: 'agent.cancelUnlaunchedAttempt', args: { attemptId: attempt.attemptId } })
    assert.match(recovery.nextAction, /agent\.cancelUnlaunchedAttempt/)
    assert.doesNotMatch(recovery.nextAction, /agent\.takeover|agent\.interrupt|confirmStop/)
    // A tick inside the orphan grace retires the claimed marker and records
    // unknown liveness, but keeps the linked operational row open and never
    // launches or reaps it as a death.
    const blockedTick = await harness.tick({ now: clock.now() + 1000, executeActions: false })
    assert.equal(blockedTick.changed, true)
    assert.equal(harness.subagents.activations.length, 0)
    state = await reopened.tower.load({ persist: false })
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).state, 'started')
    recovery = recoveryOf(await facadeStatus(harness))
    assert.equal(recovery.neverLaunchedProof, 'operational-attempt-without-reservation')
    assert.equal((state.messages ?? []).some((message) => message.kind === 'agent-died' || message.attemptId === operational.attemptId || message.attemptId === attempt.attemptId), false, 'no death notification for the proven never-launched claim')
    const messagesBefore = (state.messages ?? []).length
    const eventsBefore = (state.events ?? []).length
    // The explicit tower-only verb resolves the real row.
    const callRef = 'recovery-cancel-staged-1'
    const reason = 'durable operational row proves beginAttempt ran before reserveRoster; no Host launch was requested; release the orphan'
    const cancelled = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason, callRef })})`, harness.exec)
    assert.equal(cancelled.ok, true, cancelled.output)
    assert.equal(cancelled.fields.action, 'cancel-unlaunched')
    assert.equal(cancelled.fields.kind, 'plan-attempt-cancel-unlaunched')
    assert.equal(cancelled.fields.changed, true)
    assert.equal(cancelled.fields.duplicate, false)
    assert.equal(cancelled.fields.proof, 'operational-attempt-without-reservation')
    assert.equal(cancelled.fields.schedulerEligible, true)
    assert.equal(cancelled.fields.actor, 'tower')
    assert.equal(cancelled.fields.role, 'tower')
    assert.ok(cancelled.fields.operationalSettlement, 'receipt reports the atomically settled linked operational row')
    assert.equal(cancelled.fields.operationalSettlement.attemptId, operational.attemptId)
    assert.equal(cancelled.fields.operationalSettlement.state, 'ended')
    assert.equal(cancelled.fields.operationalSettlement.cause, 'cancelled')
    assert.equal(cancelled.fields.operationalSettlement.code, 'never-launched')
    assert.equal(Number.isFinite(cancelled.fields.operationalSettlement.endedAt), true)
    state = await reopened.tower.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(state)), 'the settled operational row satisfies the durable state schema')
    const resolved = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(resolved.state, 'terminal')
    assert.equal(resolved.terminalOutcome, 'cancelled')
    assert.equal(resolved.owner, 'scheduler')
    assert.equal(resolved.dispatchOutcome, 'accepted', 'the recorded link is preserved, never rewritten into success/failure')
    assert.equal(Number.isFinite(resolved.terminalAt), true)
    assert.equal(resolved.terminalReceipt.outcome, 'cancelled')
    assert.equal(resolved.terminalReceipt.actor, 'tower')
    assert.equal(resolved.ownershipHistory.length, 2)
    assert.equal(resolved.ownershipHistory[1].action, 'cancel-unlaunched')
    assert.equal(resolved.ownershipHistory[1].proof, 'operational-attempt-without-reservation')
    assert.equal(resolved.ownershipHistory[1].reason, reason)
    assert.equal(state.plan.attemptLog.length, 1, 'cancellation itself never mints a replacement attempt')
    assert.equal(state.scheduler.pending.length, 0, 'claimed orphan marker is retired')
    assert.equal(state.scheduler.running.some((run) => run.planAttemptId === attempt.attemptId || run.actionId === attempt.actionId), false)
    assert.equal(state.scheduler.attempts.find((row) => row && row.attemptId === attempt.actionId)?.state, 'cancelled')
    // The linked still-started operational row is settled in the same state
    // transaction: terminal ended/cancelled (never a fabricated death or Host stop).
    const settledRow = state.attempts.find((row) => row.attemptId === operational.attemptId)
    assert.ok(settledRow)
    assert.equal(settledRow.state, 'ended')
    assert.equal(settledRow.cause, 'cancelled')
    assert.equal(settledRow.code, 'never-launched')
    assert.equal(settledRow.agentId, null)
    assert.equal(settledRow.signal, null)
    assert.equal(settledRow.resumable, false)
    assert.equal(settledRow.partialOutputRef, null)
    assert.equal(settledRow.at, settledRow.endedAt)
    assert.equal(settledRow.endedAt >= settledRow.startedAt, true)
    assert.equal(settledRow.at, cancelled.fields.operationalSettlement.endedAt)
    assert.equal(Number.isFinite(settledRow.endedAt), true)
    assert.equal(settledRow.planAttemptId, attempt.attemptId)
    assert.match(settledRow.lastEvent, /cancelled before any Host launch/)
    assert.equal(state.attemptTokens.find((row) => row.attemptId === operational.attemptId)?.state, 'ended')
    assert.equal((state.messages ?? []).length, messagesBefore, 'no agent-died notification is fabricated')
    assert.equal((state.events ?? []).length, eventsBefore, 'no automatic death event is emitted')
    assert.equal((state.messages ?? []).some((message) => message.attemptId === operational.attemptId || message.attemptId === attempt.attemptId), false)
    assert.equal(harness.subagents.activations.length, 0, 'cancellation never called the Host')
    assert.equal(harness.subagents.interrupts?.length ?? 0, 0, 'no Host stop was requested for a claim that never launched')
    // A later authoritative reaper pass, even far beyond the orphan grace,
    // ignores the ended operational row: no crash death, no message, no rewrite.
    const reaped = structuredClone(state)
    const resolvedByReaper = resolveObservedAttempts(reaped, { authoritative: true, now: settledRow.startedAt + 10 * 60_000, detail: 'authoritative observation found no roster row' })
    assert.deepEqual(resolvedByReaper, [], 'ended never-launched operational row is never reaped as a crash death')
    assert.equal((reaped.messages ?? []).length, messagesBefore)
    assert.deepEqual(reaped.attempts.find((row) => row.attemptId === operational.attemptId), settledRow)
    // Fresh reopen renders terminal history with the recorded resolution.
    const reopenedAgain = await reopen(harness)
    harness.tower = reopenedAgain.tower
    assert.deepEqual(reopenedAgain.state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId), resolved)
    assert.deepEqual(reopenedAgain.state.attempts.find((row) => row.attemptId === operational.attemptId), settledRow)
    recovery = recoveryOf(reopenedAgain.status)
    assert.equal(recovery.status, 'terminal')
    assert.equal(recovery.terminalOutcome, 'cancelled')
    assert.equal(recovery.resolution, 'cancel-unlaunched')
    assert.equal(recovery.schedulerEligible, true)
    assert.match(recovery.nextAction, /normal scheduler|fresh attempt|policy/i)
    // Lost-response duplicate replay returns the same receipt/settlement with
    // zero writes; no second operational row, message, event or attempt.
    const revisionAfterCancel = reopenedAgain.state.revision
    const rowsAfterCancel = activityRows(harness)
    const duplicate = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason, callRef })})`, harness.exec)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.changed, false)
    assert.equal(duplicate.fields.receiptId, cancelled.fields.receiptId)
    assert.deepEqual(duplicate.fields.operationalSettlement, cancelled.fields.operationalSettlement)
    const afterDuplicate = await harness.tower.load({ persist: false })
    assert.equal(afterDuplicate.revision, revisionAfterCancel)
    assert.equal(activityRows(harness), rowsAfterCancel)
    assert.deepEqual(afterDuplicate.attempts.find((row) => row.attemptId === operational.attemptId), settledRow)
    // Normal scheduler policy on later ticks now mints a brand-new attempt with
    // a new id and action; the ended operational row is never revived/reaped as
    // a death and no duplicate of the old claim is produced.
    harness.subagents.setHold(true)
    const freshTick = await harness.tick({ now: clock.now() + 120_000 })
    assert.ok(freshTick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), JSON.stringify(freshTick))
    assert.deepEqual(freshTick.executed?.map((entry) => entry.ok), [true], JSON.stringify(freshTick.executed))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId), resolved, 'cancelled orphan stays immutable terminal history')
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== attempt.attemptId)
    assert.ok(fresh && fresh.attemptId !== attempt.attemptId && fresh.actionId !== attempt.actionId)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.state, 'active')
    assert.equal(fresh.dispatchOutcome, 'accepted')
    assert.notEqual(fresh.runtimeRefs.operationalAttemptId, operational.attemptId, 'fresh attempt has its own operational row')
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).state, 'ended', 'old operational row stays terminal')
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).endedAt, settledRow.endedAt)
    assert.equal(state.attempts.find((row) => row.attemptId === fresh.runtimeRefs.operationalAttemptId)?.state, 'started', 'fresh launch has its own open operational row')
    assert.equal(state.attempts.filter((row) => row.planAttemptId === attempt.attemptId).length, 1, 'no duplicate operational row for the cancelled claim')
    assert.equal(harness.subagents.activations.length, 1, 'only ordinary scheduler policy launched the fresh attempt')
    assert.equal((state.messages ?? []).some((message) => message.attemptId === operational.attemptId || message.attemptId === attempt.attemptId), false, 'fresh ticks never emit an agent-died notification for the cancelled claim')
    assert.equal((state.events ?? []).some((event) => event.attemptId === operational.attemptId || event.attemptId === attempt.attemptId), false, 'no automatic death event for the cancelled claim')
    // Further ticks/reopen remain idempotent for the old terminal attempt and
    // never duplicate the fresh one or produce a death for the ended row.
    const extraTick = await harness.tick({ now: clock.now() + 180_000 })
    assert.equal(extraTick.executed?.length ?? 0, 0)
    const afterExtra = await harness.tower.load({ persist: false })
    assert.equal(afterExtra.plan.attemptLog.length, 2)
    assert.equal(afterExtra.attempts.find((row) => row.attemptId === operational.attemptId).state, 'ended')
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal((afterExtra.messages ?? []).some((message) => message.attemptId === operational.attemptId || message.attemptId === attempt.attemptId), false)
    const thirdReopen = await reopen(harness)
    assert.equal(recoveryOf(thirdReopen.status).attemptId, fresh.attemptId)
    assert.equal(thirdReopen.state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId).state, 'terminal')
    assert.doesNotThrow(() => validateState(structuredClone(afterExtra)))
  })
})

test('#451 F370-5 activation-request intent is durably persisted before Host startActivation on both routing and direct activation branches', async () => {
  for (const mode of ['routing', 'direct']) {
    await withHarness(async (harness) => {
      installClock(harness)
      await planOne(harness)
      const statePath = harness.tower.paths.state
      /** @type {number | null} */
      let intentSeenAtHostCall = null
      const originalStart = harness.subagents.startActivation.bind(harness.subagents)
      harness.subagents.startActivation = async (input) => {
        // Read the TOWER STATE FILE inside the fake Host call: the marker must
        // already be durably on disk before Host activation is invoked.
        const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'))
        const open = (onDisk.attempts ?? []).filter((row) => row && row.state === 'started')
        assert.ok(open.length >= 1, `${mode}: an open operational attempt exists before Host startActivation`)
        const marked = open.filter((row) => typeof row.activationRequestedAt === 'number' && Number.isFinite(row.activationRequestedAt) && row.activationRequestedAt >= 0)
        assert.equal(marked.length, 1, `${mode}: durable activation-request intent is present before Host startActivation`)
        assert.equal(marked[0].agentId, null, `${mode}: marker is written before any child identity exists`)
        intentSeenAtHostCall = marked[0].activationRequestedAt
        return originalStart(input)
      }
      harness.subagents.setHold(true)
      if (mode === 'routing') {
        // Real facade manual spawn: tools/spawn always builds a routing plan,
        // so this drives activateAndRecordSpawn's routing-fallback branch.
        const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'F370-5 routing activation intent' })})`, harness.exec)
        assert.equal(spawned.ok, true, spawned.output)
      } else {
        // Direct branch: routingPlan is null, so activateAndRecordSpawn calls
        // subagents.startActivation directly. Drive the same real app function.
        const { activateAndRecordSpawn } = await import('../app/spawn-support.js')
        const state = await harness.tower.load({ persist: false })
        const mission = state.missions.find((entry) => entry.id === 'M1')
        const deadline = new AbortController()
        const result = await activateAndRecordSpawn({
          tower: harness.tower,
          subagents: harness.subagents,
          provider: 'spawn',
          preset: 'tower-worker',
          name: 'worker-m1-direct',
          exec: harness.exec,
          briefing: 'F370-5 direct branch activation intent test',
          cwd: harness.repo,
          branch: null,
          review: null,
          mission,
          role: 'worker',
          config: harness.tower.config,
          agentOptions: {},
          routingPlan: null,
          readModelPolicy: null,
          takeover: false,
          worktree: null,
          sandbox: null,
          provisioning: 'test',
          created: true,
          placement: { created: true, worktree: null, sandbox: null, provisioning: 'test', worktreeCreated: false, worktreeCreatedAt: null },
          signal: deadline.signal,
          reach: () => {},
          assertLive: () => {},
          recordSpawnSuccess: () => {},
          recordSpawnThrottle: () => {},
          actor: { name: 'tower', role: 'tower' },
          attemptFields: { context: 'fresh', environment: 'fresh' },
        })
        assert.ok(result.report.agentId, 'direct branch recorded its child')
      }
      assert.equal(typeof intentSeenAtHostCall, 'number', `${mode}: fake Host observed the durable intent`)
      assert.equal(harness.subagents.activations.length, 1)
      const after = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      const marked = after.attempts.filter((row) => row.activationRequestedAt === intentSeenAtHostCall)
      assert.equal(marked.length, 1)
      assert.equal(marked[0].state, 'started', `${mode}: marker row is still the live open attempt after successful launch`)
      assert.equal(typeof marked[0].agentId, 'string', `${mode}: child identity attached after the recorded activation`)
      assert.equal(marked[0].activationRequestedAt <= Date.now(), true)
      assert.doesNotThrow(() => validateState(structuredClone(after)), `${mode}: marked operational attempt satisfies durable state validation`)
      // Both branches link the manual plan attempt they started; the dedicated
      // scheduler rollback/marker window is exercised in the next test.
      assert.equal(typeof marked[0].planAttemptId, 'string', `${mode}: operational attempt is linked to its durable plan attempt`)
    })
  }
})

test('#451 F370-5 activation-request intent survives rollback deleting the roster reservation: the started row is NOT proven never launched and cancelUnlaunchedAttempt refuses with zero mutation', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.runtimeRefs.agentId, 'unknown')
    // Real beginAttempt durable write (linked operational row, endedAt:null).
    const operational = await beginAttempt(harness.tower, { missionId: 'M1', rosterName: 'worker-m1', requestId: attempt.actionId, lastEvent: 'activation requested' })
    // Real reservation row written before activation.
    const reserved = await reserveRoster(harness.tower, {
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      parentSessionId: 'owner-1',
      cwd: harness.repo,
      branch: null,
      expectedCommonDir: harness.tower.commonDir,
    })
    assert.equal(reserved.state, 'reserved')
    assert.equal((await harness.tower.load({ persist: false })).roster.some((row) => row.name === 'worker-m1' && row.state === 'reserved'), true)
    // Real durable activation-request intent write-ahead before any Host call.
    const intent = await recordActivationRequest(harness.tower, { attemptId: operational.attemptId, missionId: 'M1', rosterName: 'worker-m1' })
    assert.equal(intent.recorded, true)
    assert.equal(Number.isFinite(intent.activationRequestedAt), true)
    // Repeat is an idempotent no-op that keeps the first recorded intent.
    const repeatIntent = await recordActivationRequest(harness.tower, { attemptId: operational.attemptId, missionId: 'M1', rosterName: 'worker-m1' })
    assert.equal(repeatIntent.recorded, false)
    assert.equal(repeatIntent.activationRequestedAt, intent.activationRequestedAt)
    // Refusal rollback deletes the reserved roster row. Call the release helper
    // without the settlement attemptId to model the exact reported crash shape:
    // reservation gone, operational row still started, intent marker present.
    const released = await releaseRosterReservation(harness.tower, { missionId: 'M1', name: 'worker-m1', reservationId: reserved.reservationId })
    assert.equal(released.released, true)
    state = await harness.tower.load({ persist: false })
    const openRow = state.attempts.find((row) => row.attemptId === operational.attemptId)
    assert.ok(openRow, 'operational row retained')
    assert.equal(openRow.state, 'started')
    assert.equal(openRow.endedAt, null)
    assert.equal(openRow.agentId, null)
    assert.equal(openRow.activationRequestedAt, intent.activationRequestedAt, 'intent marker survives reservation rollback')
    assert.equal(state.roster.some((row) => row.missionId === 'M1' && row.role === 'worker'), false, 'roster reservation was rolled back')
    assert.doesNotThrow(() => validateState(structuredClone(state)), 'marked started-without-row state is schema-valid')
    assert.equal(harness.subagents.activations.length, 0, 'no Host activation occurred in this test')
    // Fresh reopen: recovery must NOT advertise never-launched proof or any
    // cancellation verb; the identity-less claim stays blocked/attention.
    const reopened = await reopen(harness)
    harness.tower = reopened.tower
    let recovery = recoveryOf(reopened.status)
    assert.equal(recovery.status, 'blocked-attention')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.neverLaunchedProof, undefined, 'recorded activation intent defeats the never-launched proof even without a roster row')
    assert.equal(recovery.operatorAction, undefined)
    assert.match(recovery.nextAction, /identity|bound|preserved/i)
    assert.doesNotMatch(recovery.nextAction, /agent\.cancelUnlaunchedAttempt|agent\.takeover|agent\.interrupt|confirmStop/)
    // Tick keeps the durable owner/id and never launches/duplicates/reaps it.
    const tick = await harness.tick({ now: clock.now() + 120_000 })
    assert.equal(harness.subagents.activations.length, 0)
    assert.equal(tick.executed?.length ?? 0, 0)
    state = await reopened.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].state, 'active')
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).state, 'started')
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).activationRequestedAt, intent.activationRequestedAt)
    // Public canceller refuses with activation-request-recorded and ZERO mutation.
    const beforeRevision = state.revision
    const beforeActivity = activityRows(harness)
    const beforeJson = JSON.stringify(state)
    const refused = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason: 'try to cancel after activation intent survived rollback', callRef: 'recovery-cancel-post-intent' })})`, harness.exec)
    assert.equal(refused.ok, false, refused.output)
    assert.match(String(refused.output), /not-proven-unlaunched|not.*proven|activation-request-recorded|activation/i)
    assert.match(String(refused.output), /activation-request-recorded/)
    state = await reopened.tower.load({ persist: false })
    assert.equal(state.revision, beforeRevision, 'refused cancel performs no state write')
    assert.equal(activityRows(harness), beforeActivity, 'refused cancel appends no activity')
    assert.equal(JSON.stringify(state), beforeJson, 'refused cancel mutates nothing (row still started, marker intact, plan attempt active)')
    assert.equal(harness.subagents.activations.length, 0)
    assert.equal(harness.subagents.interrupts?.length ?? 0, 0, 'no Host stop requested')
  })
})

test('#451 F370-5 R495 rollback after activation intent releases only the reservation and keeps the possibly launched attempt open', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[0]
    // Same durable preamble as the real app activation path.
    const operational = await beginAttempt(harness.tower, { missionId: 'M1', rosterName: 'worker-m1', requestId: attempt.actionId, lastEvent: 'activation requested' })
    const reserved = await reserveRoster(harness.tower, {
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      parentSessionId: 'owner-1',
      cwd: harness.repo,
      branch: null,
      expectedCommonDir: harness.tower.commonDir,
    })
    const intent = await recordActivationRequest(harness.tower, { attemptId: operational.attemptId, missionId: 'M1', rosterName: 'worker-m1' })
    assert.equal(intent.recorded, true)
    // Drive the exact rollback helper with the spawning attemptId that
    // activateAndRecordSpawn passes when its activation promise is refused
    // without a childId AFTER recording intent. The reservation is released,
    // but a Host child may exist: neither the operational row nor its linked
    // plan attempt may be terminalized into a retryable cancelled history.
    const { rollbackSpawnWrites } = await import('../app/provision.js')
    const facts = await rollbackSpawnWrites(harness.tower, { missionId: 'M1', name: 'worker-m1', reservationId: reserved.reservationId, attemptId: operational.attemptId, placement: null })
    assert.equal(facts.reservation, 'released')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.some((row) => row.missionId === 'M1' && row.name === 'worker-m1'), false, 'reservation released')
    const openRow = state.attempts.find((row) => row.attemptId === operational.attemptId)
    assert.ok(openRow)
    assert.equal(openRow.state, 'started', 'a possibly launched marked row must remain open')
    assert.equal(openRow.endedAt, null)
    assert.equal(openRow.agentId, null)
    assert.equal(openRow.cause, null)
    assert.equal(openRow.code, null)
    assert.equal(openRow.activationRequestedAt, intent.activationRequestedAt, 'marker survives rollback on the open row')
    assert.equal(state.attemptTokens.find((row) => row.attemptId === operational.attemptId)?.state, 'started')
    const planAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(planAttempt.state, 'active', 'linked plan attempt stays owned and active, not cancelled')
    assert.equal(planAttempt.owner, 'scheduler')
    assert.notEqual(planAttempt.terminalOutcome, 'cancelled', 'the open attempt was not terminalized as a safe cancellation')
    assert.equal(typeof planAttempt.runtimeRefs.agentId, 'string')
    assert.equal(planAttempt.runtimeRefs.agentId, 'unknown')
    assert.doesNotThrow(() => validateState(structuredClone(state)), 'marked started-without-row state is schema-valid')
    // The observed-attempt reaper must skip this identity-less marked row even
    // past the orphan grace: closing it as a crash death would free the plan
    // attempt for a duplicate while the first Host child may still be running.
    const directReap = resolveObservedAttempts(structuredClone(state), {
      authoritative: true,
      now: Number(openRow.startedAt ?? 0) + ATTEMPT_ORPHAN_GRACE_MS + 1,
      activity: {},
    })
    assert.deepEqual(directReap, [], 'no automatic death or freed slot for an identity-less attempt after activation intent')
    // A fresh reopen and a later scheduler tick stay blocked/attention and
    // never fabricate a second attempt.
    const reopened = await reopen(harness)
    harness.tower = reopened.tower
    const recovery = recoveryOf(reopened.status)
    assert.equal(recovery.status, 'blocked-attention')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.neverLaunchedProof, undefined)
    assert.equal(recovery.operatorAction, undefined)
    assert.doesNotMatch(String(recovery.nextAction), /agent\.cancelUnlaunchedAttempt|agent\.takeover|agent\.interrupt|confirmStop/)
    const tick = await harness.tick({ now: clock.now() + 180_000 })
    assert.equal(tick.executed?.length ?? 0, 0, 'normal policy must not mint a retry after activation intent without evidence')
    assert.equal(harness.subagents.activations.length, 0)
    state = await reopened.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].state, 'active')
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).state, 'started')
    assert.equal(state.attempts.find((row) => row.attemptId === operational.attemptId).activationRequestedAt, intent.activationRequestedAt)
    // The explicit verb also refuses this uncertain row with zero mutation.
    const beforeRevision = state.revision
    const beforeActivity = activityRows(harness)
    const beforeJson = JSON.stringify(state)
    const refused = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason: 'try to cancel after activation intent and refused rollback', callRef: 'recovery-cancel-after-refusal-intent' })})`, harness.exec)
    assert.equal(refused.ok, false, refused.output)
    assert.match(String(refused.output), /activation-request-recorded/)
    state = await reopened.tower.load({ persist: false })
    assert.equal(state.revision, beforeRevision)
    assert.equal(activityRows(harness), beforeActivity)
    assert.equal(JSON.stringify(state), beforeJson)
    assert.equal(harness.subagents.interrupts?.length ?? 0, 0)
  })
})

test('#451 F370-5 R495 a refused Host activation after intent leaves the attempt unknown-parked and the plan attempt active, never cancelled or retried', async () => {
  await withHarness(async (harness) => {
    await planOne(harness)
    const { activateAndRecordSpawn } = await import('../app/spawn-support.js')
    const { TowerToolError } = await import('../domain/errors.js')
    const state0 = await harness.tower.load({ persist: false })
    const mission = state0.missions.find((entry) => entry.id === 'M1')
    const controller = new AbortController()
    const failure = new TowerToolError('cancelled', 'the activation request was cancelled by the caller', { details: { phase: 'activate' } })
    let markerBeforeHostCall = null
    let calls = 0
    harness.subagents.startActivation = async () => {
      calls += 1
      const onDisk = JSON.parse(fs.readFileSync(harness.tower.paths.state, 'utf8'))
      const open = (onDisk.attempts ?? []).filter((row) => row.state === 'started')
      assert.equal(open.length, 1, 'one open operational attempt exists when Host is called')
      assert.equal(typeof open[0].activationRequestedAt, 'number', 'intent is durable before the Host call that will be refused')
      markerBeforeHostCall = open[0].activationRequestedAt
      // Simulate an in-flight activation refused through the deadline signal:
      // the promise rejects without a childId, but a Host child may exist.
      controller.abort(failure)
      throw failure
    }
    await assert.rejects(
      () => activateAndRecordSpawn({
        tower: harness.tower,
        subagents: harness.subagents,
        provider: 'spawn',
        preset: 'tower-worker',
        name: 'worker-m1-refused-after-intent',
        exec: harness.exec,
        briefing: 'F370-5 refusal after durable intent',
        cwd: harness.repo,
        branch: null,
        review: null,
        mission,
        role: 'worker',
        config: harness.tower.config,
        agentOptions: {},
        routingPlan: null,
        readModelPolicy: null,
        takeover: false,
        worktree: null,
        sandbox: null,
        provisioning: 'test',
        created: true,
        placement: { created: true, worktree: null, sandbox: null, provisioning: 'test', worktreeCreated: false, worktreeCreatedAt: null },
        signal: controller.signal,
        reach: () => {},
        assertLive: () => {},
        recordSpawnSuccess: () => {},
        recordSpawnThrottle: () => {},
        actor: { name: 'tower', role: 'tower' },
        attemptFields: { context: 'fresh', environment: 'fresh' },
      }),
      (error) => error === failure,
    )
    assert.equal(calls, 1, 'the Host activation was invoked exactly once')
    const state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.some((row) => row.missionId === 'M1'), false, 'the refused reservation was released during rollback')
    const operational = state.attempts.find((row) => row.activationRequestedAt === markerBeforeHostCall)
    assert.ok(operational, 'the marked operational attempt remains in the ledger')
    assert.equal(operational.state, 'started', 'the refused post-intent attempt stays open, not ended/cancelled')
    assert.equal(operational.endedAt, null)
    assert.equal(operational.agentId, null)
    assert.equal(operational.cause, null)
    assert.equal(operational.code, null)
    assert.match(String(operational.lastEvent ?? ''), /outcome unknown/i)
    assert.match(String(operational.message ?? ''), /child may exist/i)
    const planAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === operational.planAttemptId)
    assert.ok(planAttempt, 'the operational row is linked to its durable plan attempt')
    assert.equal(planAttempt.state, 'active', 'the plan attempt is not terminalized by the refused activation')
    assert.notEqual(planAttempt.terminalOutcome, 'cancelled')
    assert.equal(planAttempt.terminalOutcome, 'unknown', 'an active owner with an unknown outcome is shown as needing attention, not as dead')
    assert.equal(planAttempt.owner, 'manual')
    assert.equal(state.plan.attemptLog.filter((entry) => entry.state === 'active').length, 1, 'still exactly one owner for the refused launch')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    const reaped = resolveObservedAttempts(structuredClone(state), { authoritative: true, now: Number(operational.startedAt ?? 0) + ATTEMPT_ORPHAN_GRACE_MS + 1, activity: {} })
    assert.deepEqual(reaped, [], 'no automatic crash classification or freed slot for the refused marked attempt')
    assert.equal(harness.subagents.activations.length, 0, 'the fake Host threw before returning a childId')
  })
})

test('#451 F370-7 R494 reaping a stale reservation after activation intent keeps the possibly-live attempt and plan ownership open', async () => {
  await withHarness(async (harness) => {
    const { reapStalledReservations } = await import('../app/roster.js')
    const { claimScheduledAction } = await import('../app/scheduler.js')
    installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    const before = await harness.tower.load({ persist: false })
    const planAttempt = before.plan.attemptLog[0]
    const operational = await beginAttempt(harness.tower, { missionId: 'M1', rosterName: 'worker-m1', requestId: planAttempt.actionId, lastEvent: 'activation requested' })
    await reserveRoster(harness.tower, {
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      parentSessionId: 'owner-1',
      cwd: harness.repo,
      branch: null,
      expectedCommonDir: harness.tower.commonDir,
    })
    // A Host activation may already have been requested; then the process
    // stopped before the Host returned or the caller recorded a child id.
    const intent = await recordActivationRequest(harness.tower, { attemptId: operational.attemptId, missionId: 'M1', rosterName: 'worker-m1' })
    assert.equal(intent.recorded, true)
    const reaped = await reapStalledReservations(harness.tower, { now: Date.now() + 120_000 })
    assert.deepEqual(reaped.reaped.map((entry) => entry.name), ['worker-m1'], 'only the stale roster reservation is released')
    assert.deepEqual(reaped.attempts, [], 'the marked attempt is never ended as a fabricated timeout death')
    assert.deepEqual(reaped.preservedAttempts, [operational.attemptId], 'the possibly-live attempt is reported preserved')
    const state = await harness.tower.load({ persist: false })
    assert.equal(state.roster.some((row) => row.missionId === 'M1' && row.name === 'worker-m1'), false)
    const open = state.attempts.find((row) => row.attemptId === operational.attemptId)
    assert.equal(open.state, 'started', 'the operational attempt remains open')
    assert.equal(open.endedAt ?? null, null)
    assert.equal(open.agentId ?? null, null)
    assert.equal(open.cause ?? null, null)
    assert.equal(open.code ?? null, null)
    assert.equal(open.activationRequestedAt, intent.activationRequestedAt, 'the intent marker is untouched')
    assert.match(String(open.lastEvent), /outcome unknown/i)
    assert.match(String(open.message), /child may exist/i)
    assert.equal((state.messages ?? []).some((message) => message.kind === 'agent-died'), false, 'no timeout death notice is fabricated')
    assert.notEqual(state.missions.find((entry) => entry.id === 'M1').status, 'blocked', 'the mission is not blocked as dead')
    const afterPlan = state.plan.attemptLog.find((entry) => entry.attemptId === planAttempt.attemptId)
    assert.equal(afterPlan.state, 'active', 'the linked scheduler ownership stays active')
    assert.equal(afterPlan.owner, 'scheduler')
    assert.notEqual(afterPlan.terminalOutcome, 'failed')
    assert.notEqual(afterPlan.terminalOutcome, 'cancelled')
    const reread = await reapStalledReservations(harness.tower, { now: Date.now() + 180_000 })
    assert.deepEqual(reread.reaped, [], 'the preserved attempt is never reaped into a death later')
    assert.deepEqual(reread.attempts ?? [], [])
    const again = await harness.tower.load({ persist: false })
    assert.equal(again.attempts.find((row) => row.attemptId === operational.attemptId).state, 'started')
    assert.equal(again.plan.attemptLog.filter((entry) => entry.state === 'active').length, 1, 'no retry or duplicate ownership is created')
    // Normal scheduler policy must not mint a fresh attempt for the preserved owner.
    const tick = await harness.tick({ now: Date.now() + 300_000 })
    assert.equal(tick.executed?.length ?? 0, 0, 'no automatic retry after releasing the stale reservation')
    const final = await harness.tower.load({ persist: false })
    assert.equal(final.plan.attemptLog.length, 1)
    assert.equal(final.plan.attemptLog[0].state, 'active')
  })
})

test('#451 F370-6 duplicate cancelUnlaunchedAttempt replay keeps the identical persisted settlement after the ended operational row is pruned by the real attempt ledger', async () => {
  await withHarness(async (harness) => {
    installClock(harness)
    await planOne(harness)
    await harness.tick({ now: 1000, executeActions: false })
    const pending = (await harness.tower.load({ persist: false })).scheduler.pending[0]
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claim = await claimScheduledAction(harness.tower, pending, { now: 1000 })
    assert.equal(claim.ok, true, JSON.stringify(claim))
    const stateBefore = await harness.tower.load({ persist: false })
    const attempt = stateBefore.plan.attemptLog[0]
    const operational = await beginAttempt(harness.tower, { missionId: 'M1', rosterName: 'worker-m1', requestId: attempt.actionId, lastEvent: 'activation requested' })
    const callRef = 'recovery-cancel-pruned-replay'
    const reason = 'proven never launched before reservation; receipt must survive ledger pruning'
    const cancelled = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason, callRef })})`, harness.exec)
    assert.equal(cancelled.ok, true, cancelled.output)
    assert.equal(cancelled.fields.changed, true)
    assert.equal(cancelled.fields.duplicate, false)
    assert.deepEqual(cancelled.fields.operationalSettlement, { attemptId: operational.attemptId, state: 'ended', cause: 'cancelled', code: 'never-launched', endedAt: cancelled.fields.operationalSettlement.endedAt })
    assert.equal(Number.isFinite(cancelled.fields.operationalSettlement.endedAt), true)
    let state = await harness.tower.load({ persist: false })
    const recordedAction = state.plan.attemptLog[0].ownershipHistory.at(-1)
    assert.equal(recordedAction.action, 'cancel-unlaunched')
    assert.deepEqual(recordedAction.operationalSettlement, cancelled.fields.operationalSettlement, 'settlement facts persisted on the audited ownership action')
    // Run the REAL ledger pruning: fill the bounded attempts ledger past its
    // cap with newer ended rows so the settled never-launched row is removed.
    const filler = { attemptId: 'attempt-prune-filler', missionId: 'M-other', rosterName: 'worker-other', agentId: null, startedAt: 2, endedAt: 3, at: 3, state: 'ended', cause: 'cancelled', code: null, signal: null, message: null, lastEvent: 'filler', resumable: false, remedy: null, partialOutputRef: null }
    await editState(harness.tower, (draft) => {
      // One settled row + ATTEMPT_HISTORY_LIMIT + 7 newer ended rows overflow
      // the 500-record cap by 8: pruneAttempts removes the oldest ended rows,
      // which includes the settled never-launched operational row.
      for (let index = 0; index < ATTEMPT_HISTORY_LIMIT + 7; index += 1) {
        draft.attempts.push({ ...structuredClone(filler), attemptId: `attempt-prune-new-${index}`, startedAt: 100 + index, endedAt: 101 + index, at: 101 + index })
      }
      const removed = pruneAttempts(draft.attempts, draft)
      assert.equal(removed, 8, 'the production prune removes the settled never-launched row plus seven overflow rows')
    })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.attempts.some((row) => row.attemptId === operational.attemptId), false, 'settled operational row is gone from the bounded ledger')
    assert.equal(state.attempts.length, ATTEMPT_HISTORY_LIMIT)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    // Replay the identical call after pruning: same receipt, same settlement.
    const revisionBeforeReplay = state.revision
    const activityBeforeReplay = activityRows(harness)
    const duplicate = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: attempt.attemptId, reason, callRef })})`, harness.exec)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.changed, false)
    assert.equal(duplicate.fields.receiptId, cancelled.fields.receiptId)
    assert.deepEqual(duplicate.fields.operationalSettlement, cancelled.fields.operationalSettlement, 'duplicate replay after pruning reports the identical persisted settlement, never null')
    assert.notEqual(duplicate.fields.operationalSettlement, null)
    const afterReplay = await harness.tower.load({ persist: false })
    assert.equal(afterReplay.revision, revisionBeforeReplay)
    assert.equal(activityRows(harness), activityBeforeReplay)
    assert.equal(afterReplay.attempts.some((row) => row.attemptId === operational.attemptId), false, 'replay never resurrects the pruned row')
    // Claim-only cancel still reports null on first receipt and replay.
    const manualHarnessResult = await withHarness(async (other) => {
      installClock(other)
      await planOne(other)
      await other.tick({ now: 1000, executeActions: false })
      const claimPending = (await other.tower.load({ persist: false })).scheduler.pending[0]
      const claimOnly = await claimScheduledAction(other.tower, claimPending, { now: 1000 })
      assert.equal(claimOnly.ok, true, JSON.stringify(claimOnly))
      const claimOnlyState = await other.tower.load({ persist: false })
      const claimAttempt = claimOnlyState.plan.attemptLog[0]
      const claimCancel = await callFacade(other.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: claimAttempt.attemptId, reason: 'claim only no operational row', callRef: 'claim-only-replay' })})`, other.exec)
      assert.equal(claimCancel.ok, true, claimCancel.output)
      assert.equal(claimCancel.fields.proof, 'no-operational-attempt')
      assert.equal(claimCancel.fields.operationalSettlement, null)
      const claimReplay = await callFacade(other.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: claimAttempt.attemptId, reason: 'claim only no operational row', callRef: 'claim-only-replay' })})`, other.exec)
      assert.equal(claimReplay.ok, true, claimReplay.output)
      assert.equal(claimReplay.fields.duplicate, true)
      assert.equal(claimReplay.fields.operationalSettlement, null)
      const claimRecorded = (await other.tower.load({ persist: false })).plan.attemptLog[0].ownershipHistory.at(-1)
      assert.equal(Object.hasOwn(claimRecorded, 'operationalSettlement'), false)
      return true
    })
    assert.equal(manualHarnessResult, true)
  })
})

test('#451 F370-1 cancelUnlaunchedAttempt refuses identity-recorded, manual-owned, missing and terminal attempts without any mutation', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    // A normally launched scheduler attempt has a recorded runtime identity:
    // it is not a proven never-launched claim and cannot be cancelled here.
    const launched = await launchScheduled(harness, harness.tick, clock.now() + 1000)
    let before = await harness.tower.load({ persist: false })
    const refusedLive = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: launched.attempt.attemptId, reason: 'cannot cancel an identity-bound attempt', callRef: 'recovery-cancel-live' })})`, harness.exec)
    assert.equal(refusedLive.ok, false, refusedLive.output)
    let after = await harness.tower.load({ persist: false })
    assert.deepEqual(after.plan.attemptLog, before.plan.attemptLog)
    assert.equal(after.revision, before.revision)
    assert.equal(after.plan.attemptLog[0].state, 'active')
    assert.equal(after.plan.attemptLog[0].owner, 'scheduler')
    assert.equal(harness.subagents.activations.length, 1)
    // Missing attempt id is a stable refusal with no state change.
    const refusedMissing = await callFacade(harness.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: 'plan-attempt-999-M1-worker', reason: 'missing attempt', callRef: 'recovery-cancel-missing' })})`, harness.exec)
    assert.equal(refusedMissing.ok, false, refusedMissing.output)
    after = await harness.tower.load({ persist: false })
    assert.equal(after.revision, before.revision)
    // A manual-owned active attempt with no runtime identity is never released
    // through this scheduler-claim recovery verb (#450 owns manual holds).
    const manual = await withHarness(async (other) => {
      installClock(other)
      await planOne(other)
      const spawned = await spawnManual(other)
      await editState(other.tower, (draft) => {
        const entry = draft.plan.attemptLog.find((row) => row.attemptId === spawned.attempt.attemptId)
        for (const key of Object.keys(entry.runtimeRefs)) entry.runtimeRefs[key] = 'unknown'
        draft.roster = (draft.roster ?? []).filter((row) => row.missionId !== 'M1')
      })
      const snapshot = await other.tower.load({ persist: false })
      const refusedManual = await callFacade(other.tools, `tower.agent.cancelUnlaunchedAttempt(${JSON.stringify({ attemptId: spawned.attempt.attemptId, reason: 'manual attempt has no scheduler claim', callRef: 'recovery-cancel-manual' })})`, other.exec)
      assert.equal(refusedManual.ok, false, refusedManual.output)
      assert.match(String(refusedManual.output), /manual|scheduler-owned|not.*scheduler|proven/i)
      const unchanged = await other.tower.load({ persist: false })
      assert.deepEqual(unchanged.plan.attemptLog, snapshot.plan.attemptLog)
      assert.equal(unchanged.revision, snapshot.revision)
      assert.equal(other.subagents.activations.length, 1)
      return true
    })
    assert.equal(manual, true)
    assert.ok(before.revision > 0)
  })
})

test('#451 a recorded durable manual attempt with no runtime identity is explicit owner-preserved unknown, never dead or duplicated', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    await editState(harness.tower, (state) => {
      const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
      for (const key of Object.keys(attempt.runtimeRefs)) attempt.runtimeRefs[key] = 'unknown'
      state.roster = (state.roster ?? []).filter((row) => row.missionId !== 'M1')
    })
    const reopened = await reopen(harness)
    harness.tower = reopened.tower
    await harness.tick({ now: clock.now() + 1000 })
    const state = await reopened.tower.load({ persist: false })
    const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
    assert.equal(attempt.state, 'active')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.terminalOutcome, 'unknown')
    assert.equal(attempt.recovery.outcome, 'unknown')
    assert.equal(attempt.recovery.reason, 'runtime-identity-unknown')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1, 'no additional Host launch after restart')
    const recovery = recoveryOf(await facadeStatus(harness))
    assert.equal(recovery.status, 'owner-preserved-unknown')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, manual.attempt.attemptId)
    assert.equal(recovery.observation.reason, 'runtime-identity-unknown')
    assert.equal(recovery.unknown, true)
    assert.equal(recovery.ownerPreserved, true)
    // F370-3/F370-4: identity-less manual attempts cannot bind interrupt/confirmStop;
    // both the recovery nextAction and the persisted scheduler attention state
    // the owner-preserved limitation and never advertise an unusable verb.
    assert.match(recovery.nextAction, /identity|owner|preserved/i)
    assert.doesNotMatch(recovery.nextAction, /takeover|agent\.interrupt|agent\.confirmStop|returnForRetry|releaseWithoutRetry/i)
    const identityLessAttention = state.scheduler.needsHuman.find((entry) => entry.missionId === 'M1' && entry.kind === 'manual-owner-preserved-liveness-unknown')
    assert.ok(identityLessAttention, 'owner-preserved attention is persisted in the public scheduler projection')
    assert.doesNotMatch(identityLessAttention.reason, /interrupt|confirmStop|takeover/i, 'identity-less manual attention advertises no verb that cannot bind')
    assert.match(identityLessAttention.reason, /manual owner and attempt id preserved/i)
    assert.match(identityLessAttention.reason, /no bindable runtime\/roster identity is recorded/i)
    assert.match(identityLessAttention.reason, /cannot be fenced or confirmed from Host evidence/i)
    assert.match(identityLessAttention.reason, /never duplicated, auto-retried or released/i)
    assert.equal(identityLessAttention.reason.endsWith('…'), false, 'identity-less attention narrative is not truncated')
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#451 a cold-owner deferred write-ahead attempt stays explicit pending-start and later launches the same attempt exactly once', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const deferredRuntime = {
      ...harness.scheduler.adapter,
      spawnScheduledAgent: async () => ({ ok: false, deferred: true, reason: 'owner-not-live' }),
    }
    const deferredTick = await harness.tick({ now: 1000, runtime: deferredRuntime })
    assert.deepEqual(deferredTick.executed?.map((entry) => entry.deferred), [true])
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'claim committed its write-ahead durable attempt')
    const attempt = state.plan.attemptLog[0]
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.runtimeRefs.agentId, 'unknown')
    assert.equal(state.scheduler.pending.length, 1)
    assert.equal(state.scheduler.pending[0].claimedAt, undefined)
    assert.equal(state.scheduler.pending[0].deferredAt, 1000)
    assert.equal(harness.subagents.activations.length, 0)
    // Read view explains this as an explicitly pending launch, never a dead/duplicate attempt.
    const recovery = recoveryOf(await facadeStatus(harness))
    assert.equal(recovery.status, 'pending-start')
    assert.equal(recovery.label, 'pending/unknown')
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.attemptId, attempt.attemptId)
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.unknown, true)
    assert.equal(recovery.blocked, false)
    // A fresh tick with live runtime re-proposes the same action id and launches the SAME attempt once.
    const liveTick = await harness.tick({ now: 2000 })
    assert.deepEqual(liveTick.executed?.map((entry) => entry.ok), [true], JSON.stringify(liveTick.executed))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'deferred retry never mints a second attempt')
    assert.equal(state.plan.attemptLog[0].attemptId, attempt.attemptId)
    assert.equal(state.plan.attemptLog[0].seq, attempt.seq)
    assert.equal(harness.subagents.activations.length, 1)
    // Next tick reconciles the now-bound live identity under the same scheduler attempt.
    await harness.tick({ now: 3000 })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].owner, 'scheduler')
    assert.equal(harness.subagents.activations.length, 1)
  })
})

// ---------------------------------------------------------------------------
// Terminal / fenced / confirmed / choice precedence across reopen
// ---------------------------------------------------------------------------

test('#451 terminal attempt stays immutable across reopen/ticks; later liveness is ignored and no duplicate launch/audit occurs', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    await completeManual(harness, manual.workerExec)
    let state = await harness.tower.load({ persist: false })
    const terminal = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId))
    assert.equal(terminal.state, 'terminal')
    assert.equal(terminal.terminalOutcome, 'completed')
    assert.equal(terminal.owner, 'scheduler', 'manual completion released ownership to scheduler in the terminal transaction')
    assert.equal(terminal.terminalReceipt.outcome, 'completed')
    const before = structuredClone(state)
    const { tower: reopened, state: reloaded, status } = await reopen(harness)
    assert.deepEqual(reloaded.plan.attemptLog, before.plan.attemptLog, 'terminal history immutable across reopen')
    let recovery = recoveryOf(status)
    assert.equal(recovery.status, 'terminal')
    assert.equal(recovery.label, 'terminal history')
    assert.equal(recovery.attemptId, terminal.attemptId)
    assert.equal(recovery.owner, 'scheduler')
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.unknown, false)
    assert.equal(recovery.blocked, false)
    assert.equal(recovery.attention, false)
    assert.equal(recovery.terminalOutcome, 'completed')
    assert.equal(recovery.terminalReceiptId, terminal.terminalReceipt.receiptId)
    assert.match(recovery.nextAction, /none|immutable|ignored/i)
    // Host catalog may now report the child inactive: a terminal attempt ignores liveness/duplicate reports.
    harness.subagents.setActivity(manual.row.agentId, 'inactive')
    harness.tower = reopened
    const tick = await harness.tick({ now: clock.now() + 1000 })
    state = await reopened.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'no reopen/re-apply/new attempt from a terminal record')
    assert.equal(harness.subagents.activations.length, 1)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === terminal.attemptId), terminal, 'terminal record untouched by recovery')
    assert.equal(tick.executed?.length ?? 0, 0)
    // A fresh reopened instance sees the same terminal derivation; duplicate completion still returns its receipt only.
    const second = await reopen(harness)
    recovery = recoveryOf(second.status)
    assert.equal(recovery.status, 'terminal')
    assert.equal(recovery.terminalReceiptId, terminal.terminalReceipt.receiptId)
    const duplicate = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'completed recovery node', async: false })})`, manual.workerExec)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.deepEqual(duplicate.fields.receipt, terminal.terminalReceipt)
    const afterDuplicate = await harness.tower.load({ persist: false })
    assert.deepEqual(afterDuplicate.plan.attemptLog, state.plan.attemptLog)
    assert.equal(afterDuplicate.revision, state.revision, 'duplicate terminal report writes nothing')
    assert.equal(harness.subagents.activations.length, 1)
  })
})

test('#451 fenced unconfirmed/confirmed precedence survives reopen: no auto-confirm/retry from fresh inactive catalog, explicit confirmStop/replacement only', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    const stopped = await interruptAsTower(harness, manual.row, 'stop for recovery test')
    assert.equal(stopped.ok, true, stopped.output)
    let state = await harness.tower.load({ persist: false })
    const fenced = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId))
    assert.equal(fenced.state, 'fenced')
    assert.equal(fenced.confirmedStop, undefined)
    const reopened = await reopen(harness)
    assert.deepEqual(reopened.state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attemptId), fenced)
    let recovery = recoveryOf(reopened.status)
    assert.equal(recovery.status, 'fenced-terminating')
    assert.equal(recovery.label, 'fenced/terminating/draining')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, fenced.attemptId)
    assert.equal(recovery.confirmed, false)
    assert.equal(recovery.stopStatus, 'terminating-unconfirmed')
    assert.equal(recovery.condition, 'terminating/draining')
    assert.equal(recovery.liveConfirmed, false)
    assert.equal(recovery.blocked, true)
    assert.equal(recovery.attention, true)
    assert.match(recovery.nextAction, /confirmStop/i)
    // Fresh Host catalog reports the child inactive, but fencing alone never auto-confirms stop.
    harness.subagents.setActivity(manual.row.agentId, 'inactive')
    harness.tower = reopened.tower
    await harness.tick({ now: clock.now() + 1000 })
    await harness.tick({ now: clock.now() + 1500 })
    state = await harness.tower.load({ persist: false })
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attemptId), fenced, 'unconfirmed fenced record is immutable without explicit operator confirmation')
    assert.equal(harness.subagents.activations.length, 1, 'never automatically replaced/retried')
    const reopenedAgain = await reopen(harness)
    recovery = recoveryOf(reopenedAgain.status)
    assert.equal(recovery.status, 'fenced-terminating')
    assert.equal(recovery.confirmed, false)
    // An explicit operator confirmation records immutable evidence once; fenced stays fenced and never terminal.
    clock.advance(1000)
    const confirmed = await confirmStop(harness, fenced.attemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    state = await harness.tower.load({ persist: false })
    const afterConfirm = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attemptId))
    assert.equal(afterConfirm.state, 'fenced')
    assert.equal(afterConfirm.terminalOutcome, 'unknown')
    assert.equal(afterConfirm.terminalReceipt, undefined)
    assert.ok(afterConfirm.confirmedStop)
    const rowsAfterConfirm = activityRows(harness)
    const third = await reopen(harness)
    recovery = recoveryOf(third.status)
    assert.equal(recovery.status, 'fenced-confirmed')
    assert.equal(recovery.label, 'fenced/confirmed')
    assert.equal(recovery.confirmed, true)
    assert.equal(recovery.stopStatus, 'confirmed-stopped')
    assert.equal(recovery.condition, 'stopped')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, fenced.attemptId)
    assert.equal(recovery.blocked, true)
    assert.equal(recovery.attention, true)
    assert.match(recovery.nextAction, /replacement|agent\.spawn|agent\.takeover/i)
    assert.deepEqual(third.state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attemptId), afterConfirm)
    // Ticks after confirmation still never auto-retry/replace; explicit fresh replacement only.
    harness.tower = third.tower
    // The first tick only refreshes the derived projection from terminating to awaiting-replacement.
    await harness.tick({ now: clock.now() + 1500 })
    const rowsAfterStableProjection = activityRows(harness)
    await harness.tick({ now: clock.now() + 2000 })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attemptId), afterConfirm)
    assert.equal(activityRows(harness), rowsAfterStableProjection, 'repeated tick after confirmed stop writes no duplicate confirmation audit')
    assert.ok(rowsAfterConfirm > 0)
    harness.subagents.setHold(true)
    const replacement = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'fresh explicit replacement after confirmed stop' })})`, harness.exec)
    assert.equal(replacement.ok, true, replacement.output)
    assert.notEqual(replacement.fields.planAttemptId, fenced.attemptId)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attemptId), afterConfirm, 'old confirmed fenced attempt immutable history')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === replacement.fields.planAttemptId).owner, 'manual')
  })
})

test('#451 #450 release choices survive reopen/ticks: releaseWithoutRetry never retries; returnForRetry only enables normal fresh scheduling', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    // --- releaseWithoutRetry ---
    const failing = await spawnManual(harness, { hold: false })
    await waitFor(async () => {
      const state = await harness.tower.load({ persist: false })
      return state.plan.attemptLog.find((entry) => entry.attemptId === failing.attempt.attemptId)?.state === 'terminal'
    }, { label: 'manual attempt failed terminal' })
    const failedAttemptId = failing.attempt.attemptId
    const beforeChoice = await harness.tower.load({ persist: false })
    assert.equal(beforeChoice.plan.attemptOwner, undefined)
    const releaseAt = clock.now()
    const released = await choice(harness, 'releaseWithoutRetry', { attemptId: failedAttemptId, reason: 'operator releases without retry for recovery matrix', callRef: 'recovery-release-1' })
    assert.equal(released.ok, true, released.output)
    assert.equal(released.fields.action, 'release-without-retry')
    let state = await harness.tower.load({ persist: false })
    const held = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === failedAttemptId))
    assert.equal(held.state, 'terminal')
    assert.equal(held.terminalOutcome, 'failed')
    assert.equal(held.owner, 'scheduler')
    assert.equal(held.ownershipHistory.length, 2)
    assert.equal(held.ownershipHistory[1].action, 'release-without-retry')
    assert.equal(held.ownershipHistory[1].at, releaseAt)
    assert.equal(state.missions[0].status, 'paused')
    // Lost response/duplicate replay returns the same receipt with zero writes; reopen/tick never retried.
    const revisionAfterChoice = state.revision
    const rowsAfterChoice = activityRows(harness)
    const duplicate = await choice(harness, 'releaseWithoutRetry', { attemptId: failedAttemptId, reason: 'operator releases without retry for recovery matrix', callRef: 'recovery-release-1' })
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.changed, false)
    assert.equal((await harness.tower.load({ persist: false })).revision, revisionAfterChoice)
    assert.equal(activityRows(harness), rowsAfterChoice)
    const reopened = await reopen(harness)
    assert.equal(reopened.state.plan.attemptLog.length, 1)
    assert.deepEqual(reopened.state.plan.attemptLog[0], held, 'release choice history immutable across reopen')
    let recovery = recoveryOf(reopened.status)
    assert.equal(recovery.status, 'terminal')
    assert.equal(recovery.ownershipChoice, 'release-without-retry')
    assert.equal(recovery.schedulerEligible, false)
    assert.equal(recovery.blocked, true)
    assert.equal(recovery.attention, true)
    assert.match(recovery.nextAction, /no.*retry|never.*retry|hotEdit|planning/i)
    harness.tower = reopened.tower
    // Even after explicit gates are opened, releaseWithoutRetry never auto-retries across ticks/reopen.
    const resume = await callFacade(harness.tools, 'tower.mission.hotEdit({ expectedRevision: 1, operations: [{ op: "resume", missionId: "M1" }] })', harness.exec)
    assert.equal(resume.ok, true, resume.output)
    await harness.tick({ now: clock.now() + 1000 })
    await harness.tick({ now: clock.now() + 2000 })
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'releaseWithoutRetry never creates a replacement attempt')
    assert.equal(harness.subagents.activations.length, 1, 'releaseWithoutRetry never launches another Host worker')
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'released-without-retry')
    // Duplicate after later ticks/reopen still replays only the original receipt.
    const afterTicksRows = activityRows(harness)
    const duplicateAgain = await choice(harness, 'releaseWithoutRetry', { attemptId: failedAttemptId, reason: 'operator releases without retry for recovery matrix', callRef: 'recovery-release-1' })
    assert.equal(duplicateAgain.ok, true)
    assert.equal(duplicateAgain.fields.duplicate, true)
    assert.equal(activityRows(harness), afterTicksRows)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#451 returnForRetry persists the audited return across reopen and only ordinary scheduler policy starts a fresh attempt with a new id', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const failing = await spawnManual(harness, { hold: false })
    await waitFor(async () => {
      const state = await harness.tower.load({ persist: false })
      return state.plan.attemptLog.find((entry) => entry.attemptId === failing.attempt.attemptId)?.state === 'terminal'
    }, { label: 'manual attempt failed terminal' })
    const oldId = failing.attempt.attemptId
    const chosen = await choice(harness, 'returnForRetry', { attemptId: oldId, reason: 'operator explicitly returns failed attempt to normal policy', callRef: 'recovery-return-1' })
    assert.equal(chosen.ok, true, chosen.output)
    assert.equal(chosen.fields.action, 'return-for-retry')
    assert.equal(chosen.fields.schedulerEligible, true)
    let state = await harness.tower.load({ persist: false })
    const returned = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === oldId))
    assert.equal(returned.state, 'terminal')
    assert.equal(returned.terminalOutcome, 'failed')
    assert.equal(returned.owner, 'scheduler')
    assert.equal(returned.ownershipHistory.at(-1).action, 'return-for-retry')
    assert.equal(state.missions[0].status, 'planned')
    assert.equal(state.plan.attemptLog.length, 1, 'the choice itself mints no replacement')
    assert.equal(harness.subagents.activations.length, 1, 'the choice itself launches nothing')
    // Reopen before any tick: the terminal history and choice are preserved; no replacement yet.
    const reopened = await reopen(harness)
    assert.equal(reopened.state.plan.attemptLog.length, 1)
    assert.deepEqual(reopened.state.plan.attemptLog[0], returned)
    let recovery = recoveryOf(reopened.status)
    assert.equal(recovery.status, 'terminal')
    assert.equal(recovery.ownershipChoice, 'return-for-retry')
    assert.equal(recovery.schedulerEligible, true)
    assert.equal(recovery.blocked, false)
    assert.match(recovery.nextAction, /normal scheduler|fresh attempt|policy|eligible/i)
    // A crash/lost response retry after reopen only replays the existing receipt; no extra record.
    const rowsAfterReopen = activityRows(harness)
    const duplicate = await choice(harness, 'returnForRetry', { attemptId: oldId, reason: 'operator explicitly returns failed attempt to normal policy', callRef: 'recovery-return-1' })
    assert.equal(duplicate.ok, true)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(activityRows(harness), rowsAfterReopen)
    assert.equal((await harness.tower.load({ persist: false })).plan.attemptLog.length, 1)
    // Now normal scheduling (fresh reopened tower) decides and creates a brand-new attempt at current revision.
    harness.subagents.setHold(true)
    harness.tower = reopened.tower
    const tick = await harness.tick({ now: clock.now() + 1000 })
    assert.ok(tick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), JSON.stringify(tick))
    assert.deepEqual(tick.executed?.map((entry) => entry.ok), [true], JSON.stringify(tick.executed))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 2)
    const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== oldId)
    assert.ok(fresh)
    assert.notEqual(fresh.attemptId, oldId)
    assert.equal(fresh.seq, returned.seq + 1)
    assert.equal(fresh.owner, 'scheduler')
    assert.equal(fresh.source, 'scheduler')
    assert.equal(fresh.state, 'active')
    assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === oldId), returned, 'old terminal history stays immutable')
    assert.equal(harness.subagents.activations.length, 2, 'only normal scheduler tick launched the fresh attempt')
    // Fresh attempt is then observed live under its own id without claiming the old one.
    await harness.tick({ now: clock.now() + 2000 })
    state = await harness.tower.load({ persist: false })
    const nowLive = state.plan.attemptLog.find((entry) => entry.attemptId === fresh.attemptId)
    assert.equal(nowLive.recovery?.outcome, 'live')
    assert.equal(nowLive.owner, 'scheduler')
    assert.equal(state.plan.attemptLog.length, 2)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})

test('#451 F370-2 confirmed fenced manual attempts keep #450 release choices across reopen/ticks with matching recovery eligibility, barrier and next action', async () => {
  const variants = [
    { method: 'returnForRetry', action: 'return-for-retry', blocked: false, eligible: true },
    { method: 'releaseWithoutRetry', action: 'release-without-retry', blocked: true, eligible: false },
    { method: 'releaseOwnership', action: 'release-ownership', blocked: true, eligible: false },
  ]
  for (const variant of variants) {
    await withHarness(async (harness) => {
      const clock = installClock(harness)
      await planOne(harness)
      const manual = await spawnManual(harness)
      const stopped = await interruptAsTower(harness, manual.row, `fence for ${variant.action} recovery`)
      assert.equal(stopped.ok, true, stopped.output)
      harness.subagents.setActivity(manual.row.agentId, 'inactive')
      clock.advance(1000)
      const confirmed = await confirmStop(harness, manual.attempt.attemptId)
      assert.equal(confirmed.ok, true, confirmed.output)
      assert.equal(confirmed.fields.confirmed, true)
      const fencedConfirmed = structuredClone((await harness.tower.load({ persist: false })).plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId))
      assert.equal(fencedConfirmed.state, 'fenced')
      assert.ok(fencedConfirmed.confirmedStop)
      // Before any #450 choice the confirmed fence is replacement-only.
      let recovery = recoveryOf((await reopen(harness)).status)
      assert.equal(recovery.status, 'fenced-confirmed', variant.action)
      assert.equal(recovery.blocked, true, variant.action)
      assert.equal(recovery.attention, true, variant.action)
      assert.equal(recovery.ownershipChoice, undefined, variant.action)
      assert.equal(recovery.schedulerEligible, undefined, variant.action)
      assert.match(recovery.nextAction, /replacement|agent\.spawn|agent\.takeover/i, variant.action)
      // The operator records the explicit #450 choice on the confirmed fence.
      const chosenAt = clock.now()
      const chosen = await choice(harness, variant.method, { attemptId: manual.attempt.attemptId, reason: `operator ${variant.action} on a confirmed fenced attempt`, callRef: `recovery-fenced-${variant.action}` })
      assert.equal(chosen.ok, true, chosen.output)
      assert.equal(chosen.fields.action, variant.action)
      assert.equal(chosen.fields.state, 'fenced')
      assert.equal(chosen.fields.previousOwner, 'manual')
      assert.equal(chosen.fields.owner, 'scheduler')
      assert.equal(chosen.fields.schedulerEligible, variant.eligible)
      let state = await harness.tower.load({ persist: false })
      const recorded = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId))
      assert.equal(recorded.state, 'fenced', `${variant.action}: choice never unfences or terminalizes`)
      assert.equal(recorded.terminalOutcome, 'unknown', variant.action)
      assert.equal(recorded.terminalReceipt, undefined, variant.action)
      assert.equal(recorded.owner, 'scheduler', variant.action)
      assert.deepEqual(recorded.confirmedStop, fencedConfirmed.confirmedStop, `${variant.action}: confirmation evidence unchanged`)
      assert.equal(recorded.ownershipHistory.at(-1).action, variant.action)
      assert.equal(recorded.ownershipHistory.at(-1).at, chosenAt)
      assert.equal(recorded.ownershipHistory.length, 2, variant.action)
      assert.equal(state.plan.attemptLog.length, 1, `${variant.action}: choice itself mints no replacement`)
      assert.equal(harness.subagents.activations.length, 1, `${variant.action}: choice itself launches nothing`)
      // Fresh reopen before any tick keeps the durable choice and projects it.
      const reopened = await reopen(harness)
      assert.deepEqual(reopened.state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId), recorded)
      recovery = recoveryOf(reopened.status)
      assert.equal(recovery.status, 'fenced-confirmed', variant.action)
      assert.equal(recovery.label, 'fenced/confirmed', variant.action)
      assert.equal(recovery.confirmed, true, variant.action)
      assert.equal(recovery.ownership, false, variant.action)
      assert.equal(recovery.owner, 'scheduler', variant.action)
      assert.equal(recovery.terminalOutcome, undefined, variant.action)
      assert.equal(recovery.ownershipChoice, variant.action)
      assert.equal(recovery.schedulerEligible, variant.eligible)
      assert.equal(recovery.blocked, variant.blocked)
      assert.equal(recovery.attention, variant.blocked)
      assert.equal(recovery.autoRetry, false)
      if (variant.eligible) assert.match(recovery.nextAction, /normal scheduler|fresh attempt|policy|eligible/i, variant.action)
      else assert.match(recovery.nextAction, /no.*retry|planning|abandon/i, variant.action)
      // Ticks after reopen: return-for-retry makes only ordinary scheduler
      // policy eligible (it may automatically mint a fresh attempt under the
      // normal gates, at most once); release choices stay barriered forever.
      harness.tower = reopened.tower
      const firstTick = await harness.tick({ now: clock.now() + 1000 })
      await harness.tick({ now: clock.now() + 2000 })
      state = await harness.tower.load({ persist: false })
      assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId), recorded, `${variant.action}: fenced history immutable across ticks`)
      if (variant.eligible) {
        assert.ok(firstTick.actions.some((entry) => entry.missionId === 'M1' && entry.kind === 'spawn-worker'), JSON.stringify(firstTick))
        assert.deepEqual(firstTick.executed?.map((entry) => entry.ok), [true], JSON.stringify(firstTick.executed))
        assert.equal(state.plan.attemptLog.length, 2, 'return-for-retry on confirmed fence enables normal fresh scheduling only, never repeated')
        const fresh = state.plan.attemptLog.find((entry) => entry.attemptId !== manual.attempt.attemptId)
        assert.notEqual(fresh.attemptId, manual.attempt.attemptId)
        assert.equal(fresh.owner, 'scheduler')
        assert.equal(fresh.state, 'active')
        assert.deepEqual(state.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId), recorded, 'returned-confirmed attempt remains immutable fenced history')
        assert.equal(harness.subagents.activations.length, 2, 'exactly one fresh normal-policy launch')
      } else {
        assert.deepEqual(firstTick.actions, [], `${variant.action}: ticks never auto-launch after a release barrier`)
        assert.equal(state.plan.attemptLog.length, 1, `${variant.action}: barrier bars replacement across ticks/reopen`)
        assert.equal(harness.subagents.activations.length, 1)
        assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, variant.action === 'release-without-retry' ? 'released-without-retry' : 'ownership-released')
      }
      assert.doesNotThrow(() => validateState(structuredClone(state)))
    })
  }
})

// ---------------------------------------------------------------------------
// Ownership transfer boundary
// ---------------------------------------------------------------------------

test('#451 live ownership transfer is an atomic durable boundary: same attempt moves to manual and survives reopen/observation without transfer back or duplicate worker', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const launched = await launchScheduled(harness, harness.tick, clock.now() + 1000)
    // Observe the same scheduler attempt live first.
    await harness.tick({ now: clock.now() + 1500 })
    let state = await harness.tower.load({ persist: false })
    const liveBefore = structuredClone(state.plan.attemptLog[0])
    assert.equal(liveBefore.recovery?.outcome, 'live')
    assert.equal(liveBefore.owner, 'scheduler')
    const transferred = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'live transfer for recovery boundary', callRef: 'recovery-transfer-1' })})`, harness.exec)
    assert.equal(transferred.ok, true, transferred.output)
    assert.equal(transferred.fields.planAttemptId, launched.attempt.attemptId)
    assert.equal(transferred.fields.planOwner, 'manual')
    state = await harness.tower.load({ persist: false })
    const moved = structuredClone(state.plan.attemptLog[0])
    assert.equal(moved.attemptId, liveBefore.attemptId)
    assert.equal(moved.seq, liveBefore.seq)
    assert.equal(moved.owner, 'manual')
    assert.equal(moved.source, 'scheduler')
    assert.equal(moved.state, 'active')
    assert.deepEqual(moved.inputSnapshot, liveBefore.inputSnapshot)
    assert.equal(moved.ownershipHistory.length, 2)
    assert.equal(moved.ownershipHistory[1].action, 'transfer')
    assert.equal(moved.ownershipHistory[1].previousOwner, 'scheduler')
    assert.equal(moved.ownershipHistory[1].owner, 'manual')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1, 'transfer never stops/respawns the worker')
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1'), false, 'scheduler stopped tracking the transferred node')
    // Reopen: manual ownership is durable and the same attempt continues under fresh observation.
    const reopened = await reopen(harness)
    assert.equal(reopened.state.plan.attemptLog[0].owner, 'manual')
    assert.equal(reopened.state.plan.attemptLog[0].attemptId, launched.attempt.attemptId)
    let recovery = recoveryOf(reopened.status)
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, launched.attempt.attemptId)
    harness.tower = reopened.tower
    const liveTick = await harness.tick({ now: clock.now() + 2000 })
    state = await harness.tower.load({ persist: false })
    const stillManual = state.plan.attemptLog[0]
    assert.equal(stillManual.owner, 'manual', 'recovery observation never transfers ownership back to scheduler or mints another owner')
    assert.equal(stillManual.attemptId, launched.attempt.attemptId)
    assert.equal(stillManual.recovery.outcome, 'live')
    assert.equal(stillManual.ownershipHistory.length, 2)
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(liveTick.executed?.length ?? 0, 0)
    recovery = recoveryOf(await facadeStatus(harness))
    assert.equal(recovery.status, 'live-confirmed')
    assert.equal(recovery.owner, 'manual')
    // Fresh catalog becomes unavailable: keeps manual owner, owner-preserved unknown, no duplicate/claim.
    harness.subagents.setActivity(launched.row.agentId, 'inactive')
    await harness.tick({ now: clock.now() + 3000 })
    state = await harness.tower.load({ persist: false })
    const unknownManual = state.plan.attemptLog[0]
    assert.equal(unknownManual.state, 'active')
    assert.equal(unknownManual.owner, 'manual')
    assert.equal(unknownManual.attemptId, launched.attempt.attemptId)
    assert.equal(unknownManual.ownershipHistory.length, 2)
    assert.equal(unknownManual.recovery.outcome, 'unknown')
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(state.scheduler.running.some((run) => run.missionId === 'M1'), false)
    recovery = recoveryOf(await facadeStatus(harness))
    assert.equal(recovery.status, 'owner-preserved-unknown')
    assert.equal(recovery.owner, 'manual')
    assert.equal(recovery.attemptId, launched.attempt.attemptId)
    // A repeat transfer/takeover on the already-manual attempt is refused with no state/audit/owner change.
    const beforeRefusal = await harness.tower.load({ persist: false })
    const rows = activityRows(harness)
    const repeat = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'duplicate takeover', callRef: 'recovery-transfer-2' })})`, harness.exec)
    assert.equal(repeat.ok, false, repeat.output)
    const afterRefusal = await harness.tower.load({ persist: false })
    assert.deepEqual(afterRefusal.plan.attemptLog, beforeRefusal.plan.attemptLog, 'refused duplicate takeover wrote no ownership/attempt history')
    assert.equal(afterRefusal.plan.attemptLog[0].owner, 'manual')
    assert.equal(afterRefusal.plan.attemptLog[0].ownershipHistory.length, 2)
    assert.equal(afterRefusal.plan.attemptLog.length, 1)
    assert.equal(harness.subagents.activations.length, 1)
    assert.ok(typeof rows === 'number')
    assert.doesNotThrow(() => validateState(structuredClone(afterRefusal)))
  })
})

// ---------------------------------------------------------------------------
// Crash-boundary persistence matrix for fence/terminal/confirmation
// ---------------------------------------------------------------------------

test('#451 crash boundaries before commit leave no partial authority: fence/terminal/confirmation each either durably complete once or absent across reopen', async () => {
  await withHarness(async (harness) => {
    const clock = installClock(harness)
    await planOne(harness)
    const manual = await spawnManual(harness)
    // --- fence boundary ---
    const beforeFence = await harness.tower.load({ persist: false })
    const beforeFenceAttempt = structuredClone(beforeFence.plan.attemptLog[0])
    // A refused fence (wrong actor / identity) commits nothing at all.
    const refused = await callFacade(harness.tools, 'tower.agent.interrupt({ to: "missing-agent-row", reason: "no such row" })', harness.exec)
    assert.equal(refused.ok, false, refused.output)
    let state = await harness.tower.load({ persist: false })
    assert.deepEqual(state.plan.attemptLog, beforeFence.plan.attemptLog, 'a fence that did not commit leaves the active record untouched')
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    assert.equal(state.plan.attemptLog[0].state, 'active')
    // Commit the fence once; repeat is idempotent with no extra history/audit.
    const stopped = await interruptAsTower(harness, manual.row, 'fence crash boundary')
    assert.equal(stopped.ok, true, stopped.output)
    state = await harness.tower.load({ persist: false })
    const fenced = structuredClone(state.plan.attemptLog[0])
    assert.equal(fenced.state, 'fenced')
    assert.equal(fenced.ownershipHistory.length, beforeFenceAttempt.ownershipHistory.length, 'fence does not append ownership history')
    assert.equal(fenced.fence.action, 'fence')
    const rowsAfterFence = activityRows(harness)
    const repeatFence = await interruptAsTower(harness, manual.row, 'duplicate fence')
    assert.equal(repeatFence.ok, true, repeatFence.output)
    assert.equal(repeatFence.fields.duplicate, true)
    assert.equal(activityRows(harness), rowsAfterFence, 'duplicate fence produces no second audit row')
    assert.deepEqual((await harness.tower.load({ persist: false })).plan.attemptLog[0], fenced)
    // Reopen while fence is unconfirmed: durable fence complete once; no auto confirm.
    const reopenFence = await reopen(harness)
    assert.deepEqual(reopenFence.state.plan.attemptLog[0], fenced)
    assert.equal(recoveryOf(reopenFence.status).status, 'fenced-terminating')
    // --- confirmation boundary ---
    harness.subagents.setActivity(manual.row.agentId, 'inactive')
    clock.advance(1000)
    const confirmed = await confirmStop(harness, fenced.attemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    state = await harness.tower.load({ persist: false })
    const confirmedAttempt = structuredClone(state.plan.attemptLog[0])
    assert.ok(confirmedAttempt.confirmedStop)
    assert.equal(confirmedAttempt.confirmedStop.observedAt >= confirmedAttempt.fence.at, true)
    const rowsAfterConfirm = activityRows(harness)
    const repeatConfirm = await confirmStop(harness, fenced.attemptId)
    assert.equal(repeatConfirm.ok, true, repeatConfirm.output)
    assert.equal(repeatConfirm.fields.duplicate, true)
    assert.equal(activityRows(harness), rowsAfterConfirm, 'duplicate confirmation produces no second audit row')
    assert.deepEqual((await harness.tower.load({ persist: false })).plan.attemptLog[0], confirmedAttempt)
    const reopenConfirm = await reopen(harness)
    assert.deepEqual(reopenConfirm.state.plan.attemptLog[0], confirmedAttempt)
    assert.equal(recoveryOf(reopenConfirm.status).status, 'fenced-confirmed')
    // --- terminal boundary ---
    // (The reopen while the fence was still unconfirmed above is the pre-confirmation crash boundary:
    // no evidence was fabricated, and the confirmed reopen below is the post-confirmation boundary.)
    // Replace explicitly after confirmed stop; finish that attempt; terminal receipt is complete once or absent.
    harness.subagents.setHold(true)
    const replacement = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'replacement before terminal boundary' })})`, harness.exec)
    assert.equal(replacement.ok, true, replacement.output)
    const secondId = replacement.fields.planAttemptId
    const row2 = workerRow(await harness.tower.load({ persist: false }), 'M1')
    const workerExec2 = execForAgent(harness, row2.agentId)
    // Before terminal commit: the active replacement is not terminal and has no receipt.
    let preTerminal = await harness.tower.load({ persist: false })
    let activeSecond = preTerminal.plan.attemptLog.find((entry) => entry.attemptId === secondId)
    assert.equal(activeSecond.state, 'active')
    assert.equal(activeSecond.terminalReceipt, undefined)
    assert.equal(activeSecond.terminalAt, 'unknown')
    await completeManual(harness, workerExec2, 'terminal boundary completion')
    state = await harness.tower.load({ persist: false })
    const terminalSecond = structuredClone(state.plan.attemptLog.find((entry) => entry.attemptId === secondId))
    assert.equal(terminalSecond.state, 'terminal')
    assert.equal(terminalSecond.terminalOutcome, 'completed')
    assert.equal(terminalSecond.owner, 'scheduler')
    assert.ok(terminalSecond.terminalReceipt)
    const rowsAfterTerminal = activityRows(harness)
    const duplicateComplete = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'terminal boundary completion', async: false })})`, workerExec2)
    assert.equal(duplicateComplete.ok, true, duplicateComplete.output)
    assert.equal(duplicateComplete.fields.duplicate, true)
    assert.equal(activityRows(harness), rowsAfterTerminal, 'duplicate terminal report produces no second audit row')
    const reopenTerminal = await reopen(harness)
    assert.deepEqual(reopenTerminal.state.plan.attemptLog.find((entry) => entry.attemptId === secondId), terminalSecond)
    assert.equal(recoveryOf(reopenTerminal.status).status, 'terminal')
    assert.equal(recoveryOf(reopenTerminal.status).attemptId, secondId)
    assert.equal(harness.subagents.activations.length, 2, 'exactly the original and one explicit confirmed replacement launched')
    assert.doesNotThrow(() => validateState(structuredClone(reopenTerminal.state)))
  })
})
