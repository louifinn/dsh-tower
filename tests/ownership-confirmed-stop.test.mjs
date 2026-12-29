// M368 / #449: confirmed stop and safe attempt replacement.
//
// Public facade + Host boundary over real temporary Git repositories. The Host
// subagent catalog and Tower clock are controllable fakes; every confirmation
// is asserted as durable state/evidence relations and what must remain
// unchanged, not just as returned strings.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-confirmed-stop-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects, script, workerRow, git, waitFor } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { liveWorkerCapacityUsage } = await import('../domain/plan/ownership.js')
const { runtimeState } = await import('../host/tool-runtime.js')
const { Tower } = await import('../host/tower.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 3 } }

/** Real temp Git repository + public facade + controllable fake Host/catalog/clock. */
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
function installClock(harness, skewMs = 1000) {
  let skew = skewMs
  const clock = { now: () => Date.now() + skew }
  runtimeState.deps.clock = clock
  harness.tower.deps.clock = clock
  return {
    now: () => clock.now(),
    advance(ms) { skew += ms },
    setSkew(ms) { skew = ms },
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

async function spawnManual(harness, reason = 'manual attempt for #449', missionId = 'M1') {
  harness.subagents.setHold(true)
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

async function interruptAsTower(harness, row, reason = 'operator explicit stop') {
  try {
    return await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: row.name, reason })})`, harness.exec)
  } catch (error) {
    return { threw: true, message: String(error?.message ?? error), result: error?.result ?? null }
  }
}

async function confirmStop(harness, attemptId) {
  return callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId })})`, harness.exec)
}

async function planDag(harness, attemptId) {
  const input = { limit: 5, ...(attemptId ? { attemptId } : {}) }
  return callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify(input)})`, harness.exec)
}

/**
 * Compact public-read assertion for multi-node views that would exceed the
 * tower_script inspect budget if echoed whole. Still executes the real
 * mission.planDag facade and returns only the stop/attempt projection under test.
 */
async function planStopView(harness, attemptId = null) {
  const input = { limit: 5, ...(attemptId ? { attemptId } : {}) }
  const code = [
    `const v = await tower.mission.planDag(${JSON.stringify(input)})`,
    'inspect(JSON.stringify({',
    '  stopGates: Object.fromEntries(Object.entries(v.stopGates).map(([id, g]) => [id, { attemptId: g.attemptId, status: g.status, condition: g.condition, confirmed: g.confirmed, awaited: g.awaited, action: g.action, replacement: g.replacement }])),',
    '  entries: v.planAttempts.entries.map((e) => ({ attemptId: e.attemptId, state: e.state, stopState: e.stopState, confirmedStopped: e.confirmedStopped, confirmedStoppedAt: e.confirmedStoppedAt, confirmedStopSource: e.confirmedStopSource, confirmedStopOutcome: e.confirmedStopOutcome, terminalOutcome: e.terminalOutcome, terminalAt: e.terminalAt, terminalReceiptId: e.terminalReceiptId, quarantineCount: e.quarantineCount })),',
    '  planAttempt: v.planAttempt ? { available: v.planAttempt.available, attemptId: v.planAttempt.attemptId, state: v.planAttempt.state, stopState: v.planAttempt.stopState, terminalOutcome: v.planAttempt.terminalOutcome, terminalAt: v.planAttempt.terminalAt, confirmedStop: v.planAttempt.confirmedStop, cancellation: v.planAttempt.cancellation, fence: v.planAttempt.fence, ownershipHistory: v.planAttempt.ownershipHistory, runtimeRefs: v.planAttempt.runtimeRefs, inputSnapshot: v.planAttempt.inputSnapshot, inputDigest: v.planAttempt.inputDigest, planRevision: v.planAttempt.planRevision } : undefined,',
    '}))',
  ].join('\n')
  const result = await script(harness.tools, code, harness.exec)
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output.trim().split('\n')[0])
}

async function replacementSpawn(harness, reason = 'fresh replacement after confirmed stop') {
  harness.subagents.setHold(true)
  return callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason })})`, harness.exec)
}

async function snapshotState(harness) {
  const state = await harness.tower.load({ persist: false })
  return structuredClone(state)
}

function gitFacts(repo, relPath) {
  return {
    head: git(repo, ['rev-parse', 'HEAD']),
    status: git(repo, ['status', '--porcelain']),
    content: fs.readFileSync(path.join(repo, relPath), 'utf8'),
  }
}

test('#449 stop-request timeout then a later fresh bound Host confirmation permits a fresh replacement; old attempt stays immutable history', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Confirmed stop replacement', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const firstAttemptId = first.attempt.attemptId
    const firstRowName = first.row.name
    const firstRowAgent = first.row.agentId
    const firstSnapshotBefore = structuredClone(first.attempt)

    // Host cancellation transport times out after the durable fence committed.
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const stopped = await interruptAsTower(harness, first.row, 'stop the stuck attempt')
    assert.ok(stopped.threw === true || stopped.ok === false, `the timeout is surfaced truthfully: ${JSON.stringify(stopped)}`)
    let state = await harness.tower.load({ persist: false })
    let oldAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === firstAttemptId)
    assert.equal(oldAttempt.state, 'fenced')
    assert.equal(oldAttempt.owner, 'manual')
    assert.equal(oldAttempt.terminalOutcome, 'unknown')
    assert.equal(oldAttempt.terminalAt, 'unknown')
    assert.equal(oldAttempt.terminalReceipt, undefined)
    assert.equal(oldAttempt.cancellation.hostOutcome, 'error')
    assert.equal(oldAttempt.cancellation.hostCode, 'ETIMEDOUT')
    assert.equal(oldAttempt.confirmedStop, undefined, 'a timeout is never confirmed stop')
    assert.deepEqual(oldAttempt.fence.cancellation, { requested: true, at: oldAttempt.fence.at, ref: oldAttempt.fence.ref })
    assert.deepEqual(oldAttempt.inputSnapshot, firstSnapshotBefore.inputSnapshot)
    assert.equal(firstSnapshotBefore.state, 'active')
    const oldFencedSnapshot = structuredClone(oldAttempt)

    // The Host catalog now explicitly reports the child inactive, but nobody has
    // recorded the authoritative fact yet. Replacement is still refused.
    harness.subagents.setActivity(firstRowAgent, 'inactive')
    const beforeRefusal = await harness.tower.load({ persist: false })
    const revisionBeforeRefusal = beforeRefusal.revision
    const activationsBefore = harness.subagents.activations.length
    const rowsBefore = beforeRefusal.roster.length

    const premature = await replacementSpawn(harness, 'premature replacement before confirmation')
    assert.equal(premature.ok, false, premature.output)
    assert.equal(premature.fields.code, 'invalid-transition')
    assert.equal(premature.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(premature.fields.details.stopStatus, 'terminating-unconfirmed')
    assert.equal(premature.fields.details.awaitAction?.method ?? premature.fields.details.action?.method, 'agent.confirmStop')
    assert.match(premature.output, /agent\.confirmStop|fresh authoritative Host/i)

    const prematureTakeover = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'premature takeover' })})`, harness.exec)
    assert.equal(prematureTakeover.ok, false, prematureTakeover.output)
    assert.equal(prematureTakeover.fields.code, 'invalid-transition')
    assert.equal(prematureTakeover.fields.details.reason, 'plan-attempt-fenced')

    // Existing wake and warm-resume paths also must not create a replacement.
    const wake = await callFacade(harness.tools, `tower.agent.send(${JSON.stringify({ to: firstRowName, subject: 'wake', body: 'do not revive', wake: true })})`, harness.exec)
    assert.equal(wake.ok, false, wake.output)
    assert.equal(wake.fields.code, 'invalid-transition')
    assert.equal(wake.fields.details.reason, 'plan-attempt-fenced')
    const warm = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', context: `worker:${firstRowName}`, environment: 'reuse', attemptId: 'warm-before-confirm', reason: 'warm resume' })})`, harness.exec)
    assert.equal(warm.ok, false, warm.output)
    assert.equal(warm.fields.code, 'invalid-transition')
    assert.equal(warm.fields.details.reason, 'plan-attempt-fenced')

    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1, 'no replacement attempt was reserved or appended')
    assert.equal(state.revision, revisionBeforeRefusal, 'refusals leave durable state and revision unchanged')
    assert.equal(harness.subagents.activations.length, activationsBefore, 'no Host launch occurred')
    assert.equal(state.roster.length, rowsBefore, 'no roster reservation occurred')
    assert.equal(state.missions[0].status, 'active', 'a fenced/terminating node is never completed')

    // The operator-visible state exposes the awaited fact and the legal action.
    const viewBefore = await planStopView(harness, firstAttemptId)
    const entryBefore = viewBefore.entries.find((entry) => entry.attemptId === firstAttemptId)
    assert.equal(entryBefore.stopState, 'terminating-unconfirmed')
    assert.equal(entryBefore.confirmedStopped, undefined)
    const gateBefore = viewBefore.stopGates.M1
    assert.equal(gateBefore.attemptId, firstAttemptId)
    assert.equal(gateBefore.status, 'unconfirmed')
    assert.equal(gateBefore.condition, 'terminating/draining')
    assert.equal(gateBefore.confirmed, false)
    assert.match(gateBefore.awaited, /fresh authoritative Host/i)
    assert.deepEqual(gateBefore.action, { method: 'agent.confirmStop', args: { attemptId: firstAttemptId } })
    assert.equal(gateBefore.replacement.allowed, false)
    assert.equal(gateBefore.replacement.blockedBy, 'confirmed-stop-required')
    const tickBefore = await harness.tick({ now: Date.now() + 5000 })
    assert.equal(tickBefore.actions.some((action) => action.missionId === 'M1'), false)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'terminating')
    const attentionBefore = state.scheduler.needsHuman.find((row) => row.kind === 'plan-attempt-terminating' && row.missionId === 'M1')
    assert.ok(attentionBefore, 'terminating attention is durable/visible while confirmation is missing')
    assert.match(attentionBefore.reason, /agent\.confirmStop/)

    // Later, a fresh authoritative catalog observation bound to the attempt.
    clock.setSkew(2000)
    const confirmed = await confirmStop(harness, firstAttemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    assert.equal(confirmed.fields.duplicate, false)
    assert.equal(confirmed.fields.stopStatus, 'confirmed-stopped')
    assert.equal(confirmed.fields.attemptId, firstAttemptId)
    assert.equal(confirmed.fields.confirmedStop.attemptId, firstAttemptId)
    assert.equal(confirmed.fields.confirmedStop.missionId, 'M1')
    assert.equal(confirmed.fields.confirmedStop.action, 'confirmed-stop')
    assert.equal(confirmed.fields.confirmedStop.source, 'host.subagent-catalog.listDescendants')
    assert.equal(confirmed.fields.confirmedStop.outcome, 'stopped')
    assert.equal(confirmed.fields.confirmedStop.evidence, 'catalog-activity-inactive')
    assert.equal(confirmed.fields.confirmedStop.actor, 'tower')
    assert.equal(confirmed.fields.confirmedStop.role, 'tower')
    assert.equal(confirmed.fields.confirmedStop.identity.agentId, firstRowAgent)
    assert.equal(confirmed.fields.confirmedStop.identity.rosterName, firstRowName)
    assert.equal(confirmed.fields.confirmedStop.identity.parentSessionId, first.row.parentSessionId)
    assert.equal(typeof confirmed.fields.confirmedStop.observedAt, 'number')
    assert.equal(typeof confirmed.fields.confirmedStop.recordedAt, 'number')
    assert.ok(confirmed.fields.confirmedStop.observedAt >= oldAttempt.fence.at)
    assert.ok(confirmed.fields.confirmedStop.recordedAt >= confirmed.fields.confirmedStop.observedAt)
    assert.ok(confirmed.fields.confirmedStop.recordedAt - confirmed.fields.confirmedStop.observedAt <= 30_000)
    assert.equal(JSON.stringify(confirmed.fields.confirmedStop).includes('stop the stuck attempt'), false, 'confirmation evidence never copies prompts/reasons/output')

    state = await harness.tower.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    oldAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === firstAttemptId)
    assert.equal(oldAttempt.state, 'fenced', 'confirmed stop never unfences or terminalizes the old attempt')
    assert.equal(oldAttempt.terminalOutcome, 'unknown')
    assert.equal(oldAttempt.terminalAt, 'unknown')
    assert.equal(oldAttempt.terminalReceipt, undefined)
    assert.deepEqual(oldAttempt.confirmedStop, confirmed.fields.confirmedStop)
    assert.deepEqual(oldAttempt.fence, oldFencedSnapshot.fence, 'confirmation never rewrites the fence record')
    assert.deepEqual(oldAttempt.cancellation, oldFencedSnapshot.cancellation, 'confirmation never rewrites the observed cancellation outcome')
    assert.equal(oldAttempt.fence.owner, 'manual')
    assert.deepEqual(oldAttempt.ownershipHistory, firstSnapshotBefore.ownershipHistory)
    assert.deepEqual(oldAttempt.inputSnapshot, firstSnapshotBefore.inputSnapshot)
    assert.equal(state.roster.find((row) => row.agentId === firstRowAgent).state, 'interrupted', 'derived roster projection is reconciled after the authoritative confirmation')
    assert.equal(state.missions[0].status, 'active', 'confirmed stop is not successful completion')
    const revisionAfterConfirm = state.revision

    // A repeat confirmation is an idempotent no-op with no Host read or write.
    let catalogReads = 0
    const originalList = harness.subagents.listDescendants.bind(harness.subagents)
    harness.subagents.listDescendants = async (...args) => { catalogReads += 1; return originalList(...args) }
    const duplicate = await confirmStop(harness, firstAttemptId)
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.confirmed, true)
    assert.deepEqual(duplicate.fields.confirmedStop, oldAttempt.confirmedStop)
    assert.equal(catalogReads, 0, 'already-confirmed repeat performs no fresh Host observation')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterConfirm, 'duplicate confirmation writes nothing')
    harness.subagents.listDescendants = originalList

    // Advance the plan to a future revision while the old fenced attempt waits.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'annotate', missionId: 'M1', note: 'future revision note for replacement' }], note: 'advance revision before replacement' })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.revision, 2)
    oldAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === firstAttemptId)
    assert.equal(oldAttempt.inputSnapshot.planRevision, 1, 'hot edit never mutates the old frozen snapshot')
    const oldAfterConfirmAndEdit = structuredClone(oldAttempt)

    const auditBefore = await planStopView(harness, firstAttemptId)
    assert.equal(auditBefore.stopGates.M1.status, 'confirmed-stopped')
    assert.equal(auditBefore.stopGates.M1.condition, 'stopped')
    assert.equal(auditBefore.stopGates.M1.confirmed, true)
    assert.equal(auditBefore.stopGates.M1.awaited, null)
    assert.equal(auditBefore.stopGates.M1.action.method, 'agent.spawn')
    assert.equal(auditBefore.stopGates.M1.replacement.allowed, true)
    assert.equal(auditBefore.stopGates.M1.replacement.requires, 'new-attempt')
    assert.equal(auditBefore.entries.find((entry) => entry.attemptId === firstAttemptId).stopState, 'confirmed-stopped')
    assert.equal(auditBefore.entries.find((entry) => entry.attemptId === firstAttemptId).terminalOutcome, 'unknown')
    assert.equal(auditBefore.planAttempt.available, true)
    assert.equal(auditBefore.planAttempt.stopState, 'confirmed-stopped')
    assert.equal(auditBefore.planAttempt.terminalOutcome, 'unknown')
    assert.deepEqual(auditBefore.planAttempt.confirmedStop, oldAttempt.confirmedStop)

    // Confirmation permits an authorised replacement: new attempt id, current
    // revision snapshot, fresh owner/audit and one Host launch.
    const activationsBeforeReplace = harness.subagents.activations.length
    const replaced = await replacementSpawn(harness, 'fresh replacement after confirmed stop')
    assert.equal(replaced.ok, true, replaced.output)
    const secondAttemptId = replaced.fields.planAttemptId
    assert.notEqual(secondAttemptId, firstAttemptId)
    assert.equal(replaced.fields.planRevision, 2)
    state = await harness.tower.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    assert.equal(state.plan.attemptLog.length, 2)
    const oldNow = state.plan.attemptLog[0]
    const second = state.plan.attemptLog[1]
    assert.deepEqual(oldNow, oldAfterConfirmAndEdit, 'the old attempt record stays byte-identical history')
    assert.equal(oldNow.state, 'fenced')
    assert.equal(oldNow.inputSnapshot.planRevision, 1)
    assert.equal(second.attemptId, secondAttemptId)
    assert.equal(second.state, 'active')
    assert.equal(second.owner, 'manual')
    assert.equal(second.source, 'manual')
    assert.equal(second.planRevision, 2)
    assert.equal(second.inputSnapshot.planRevision, 2)
    assert.notEqual(second.inputDigest, oldNow.inputDigest, 'the digest covers the fresh revision snapshot')
    assert.notEqual(second.inputSnapshot, oldNow.inputSnapshot)
    assert.equal(second.ownershipHistory[0].action, 'acquire')
    assert.equal(second.ownershipHistory[0].actor, 'tower')
    assert.equal(second.ownershipHistory[0].role, 'tower')
    assert.equal(second.ownershipHistory[0].reason, 'fresh replacement after confirmed stop')
    assert.equal(second.ownershipHistory[0].ref, replaced.fields.requestId ?? second.ownershipHistory[0].ref)
    assert.equal(harness.subagents.activations.length, activationsBeforeReplace + 1, 'exactly one replacement Host launch')
    const activeRows = state.roster.filter((row) => row.missionId === 'M1' && row.role === 'worker' && row.state === 'active')
    assert.equal(activeRows.length, 1)
    assert.equal(activeRows[0].planAttemptId, secondAttemptId)
    assert.equal(activeRows[0].agentId, second.runtimeRefs.agentId)
    assert.notEqual(second.runtimeRefs.agentId, oldNow.runtimeRefs.agentId, 'replacement never reuses the confirmed-dead runtime identity')
    assert.equal(liveWorkerCapacityUsage(state), 1, 'confirmed-stopped old attempt frees its slot; only the live replacement occupies it')
    const viewAfter = await planStopView(harness, secondAttemptId)
    assert.equal(viewAfter.stopGates.M1, undefined, 'a live replacement is no longer a stop gate')
    assert.equal(viewAfter.entries.find((entry) => entry.attemptId === firstAttemptId).stopState, 'confirmed-stopped')
    assert.equal(viewAfter.entries.find((entry) => entry.attemptId === secondAttemptId).stopState, undefined)
    const tickAfter = await harness.tick({ now: Date.now() + 8000 })
    assert.equal(tickAfter.actions.some((action) => action.missionId === 'M1'), false, 'scheduler never launches a replacement automatically')
  })
})

test('#449 callback return alone is not proof; running or absent catalog rows never confirm and never permit replacement', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Callback return is not stop evidence', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const attemptId = first.attempt.attemptId

    // The fake Host cancellation callback returns successfully.
    const stopped = await interruptAsTower(harness, first.row, 'operator stop with callback return')
    assert.equal(stopped.ok, true, stopped.output)
    assert.equal(stopped.fields.fenced, true)
    let state = await harness.tower.load({ persist: false })
    let attempt = state.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
    assert.equal(attempt.state, 'fenced')
    assert.equal(attempt.cancellation.hostOutcome, 'requested', 'callback return is only a Host outcome annotation')
    assert.equal(attempt.confirmedStop, undefined, 'callback return never records confirmed stop')
    assert.equal(attempt.terminalOutcome, 'unknown')
    assert.equal(harness.subagents.interrupts.length, 1)

    // Workers cannot confirm their own stop; only an authorised operator may.
    const revisionBeforeRoleCheck = state.revision
    const selfConfirm = await facadeRejects(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId })})`, first.workerExec)
    assert.match(String(selfConfirm.output), /not-authorized|only the tower|authorised Tower|unknown/i)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionBeforeRoleCheck, 'unauthorized confirm writes nothing')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)

    // The live catalog still says running: confirmation is refused, no write.
    const before = await harness.tower.load({ persist: false })
    const liveRefusal = await confirmStop(harness, attemptId)
    assert.equal(liveRefusal.ok, false, liveRefusal.output)
    assert.equal(liveRefusal.fields.code, 'invalid-transition')
    assert.equal(liveRefusal.fields.details.reason, 'execution-live')
    assert.equal(liveRefusal.fields.details.stopStatus, 'terminating-unconfirmed')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, before.revision, 'refused confirmation writes nothing')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)

    // An empty catalog is absence of evidence: not authoritative, not proof.
    harness.subagents.setCatalog([])
    const absentRefusal = await confirmStop(harness, attemptId)
    assert.equal(absentRefusal.ok, false, absentRefusal.output)
    assert.equal(absentRefusal.fields.code, 'invalid-transition')
    assert.ok(['catalog-not-authoritative', 'catalog-absence-not-proof'].includes(absentRefusal.fields.details.reason), JSON.stringify(absentRefusal.fields.details))
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, before.revision, 'catalog absence writes nothing')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)
    assert.equal(state.missions[0].status, 'active')

    // Even with the catalog row absent, roster absence and replacement refusal
    // remain explicit; nothing is upgraded to stopped.
    harness.subagents.setHold(true)
    const replacement = await replacementSpawn(harness, 'replacement while only absence exists')
    assert.equal(replacement.ok, false, replacement.output)
    assert.equal(replacement.fields.code, 'invalid-transition')
    assert.notEqual(replacement.fields.details.reason ?? '', 'plan-attempt-active', 'no replacement attempt may be created')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.revision, before.revision, 'refused replacement writes nothing')
  })
})

test('#449 unreadable catalog, restart and roster absence alone never confirm or permit replacement', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Unreadable and restart', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const attemptId = first.attempt.attemptId
    const stopped = await interruptAsTower(harness, first.row, 'stop before outage')
    assert.equal(stopped.ok, true, stopped.output)
    let state = await harness.tower.load({ persist: false })
    const revisionAfterFence = state.revision
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)

    // Unreadable catalog (thrown read) is never proof.
    const originalList = harness.subagents.listDescendants.bind(harness.subagents)
    harness.subagents.listDescendants = async () => { throw new Error('subagent catalog offline') }
    const unreadable = await confirmStop(harness, attemptId)
    assert.equal(unreadable.ok, false, unreadable.output)
    assert.equal(unreadable.fields.code, 'invalid-transition')
    assert.equal(unreadable.fields.details.reason, 'catalog-unavailable')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterFence)
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)
    harness.subagents.listDescendants = originalList

    // Restart/reopen preserves the unconfirmed record unchanged and never upgrades it.
    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.equal(reloaded.revision, revisionAfterFence)
    const persistedAttempt = reloaded.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
    assert.equal(persistedAttempt.state, 'fenced')
    assert.equal(persistedAttempt.confirmedStop, undefined)
    assert.equal(persistedAttempt.cancellation.hostOutcome, 'requested')
    assert.equal(reloaded.missions[0].status, 'active')

    // Still not confirmed after restart: replacement remains refused.
    harness.subagents.setCatalog([])
    const afterRestart = await replacementSpawn(harness, 'replacement after restart without fresh evidence')
    assert.equal(afterRestart.ok, false, afterRestart.output)
    assert.equal(afterRestart.fields.code, 'invalid-transition')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterFence)
    assert.equal(state.plan.attemptLog.length, 1)

    // Roster absence alone is not identity or stop evidence.
    await editState(harness.tower, (draft) => {
      draft.roster = draft.roster.filter((row) => row.agentId !== first.row.agentId)
    })
    const rosterAbsent = await confirmStop(harness, attemptId)
    assert.equal(rosterAbsent.ok, false, rosterAbsent.output)
    assert.equal(rosterAbsent.fields.code, 'invalid-transition')
    assert.equal(rosterAbsent.fields.details.reason, 'identity-unbound')
    state = await harness.tower.load({ persist: false })
    const afterRoster = state.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
    assert.equal(afterRoster.state, 'fenced')
    assert.equal(afterRoster.confirmedStop, undefined)
  })
})

test('#449 stale, unbound and mismatched Host evidence never confirm', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Evidence must be fresh and bound', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const attemptId = first.attempt.attemptId
    const stopped = await interruptAsTower(harness, first.row, 'fence before evidence checks')
    assert.equal(stopped.ok, true, stopped.output)
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    const baseline = await harness.tower.load({ persist: false })
    const revisionAfterFence = baseline.revision

    // Stale: the catalog read starts now but takes longer than the freshness window.
    const originalList = harness.subagents.listDescendants.bind(harness.subagents)
    harness.subagents.listDescendants = async (...args) => {
      const rows = await originalList(...args)
      clock.advance(60_000)
      return rows
    }
    const stale = await confirmStop(harness, attemptId)
    assert.equal(stale.ok, false, stale.output)
    assert.equal(stale.fields.code, 'invalid-transition')
    assert.equal(stale.fields.details.reason, 'observation-stale')
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, revisionAfterFence)
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)
    harness.subagents.listDescendants = originalList
    clock.setSkew(1000)

    // Unbound: the attempt lost its runtime agent identity. Even an explicit
    // inactive catalog row cannot be bound to it.
    await editState(harness.tower, (draft) => {
      const attempt = draft.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
      attempt.runtimeRefs.agentId = 'unknown'
    })
    const unbound = await confirmStop(harness, attemptId)
    assert.equal(unbound.ok, false, unbound.output)
    assert.equal(unbound.fields.code, 'invalid-transition')
    assert.equal(unbound.fields.details.reason, 'identity-unbound')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).confirmedStop, undefined)

    // Mismatched: the attempt names a different agent than its bound roster row;
    // an inactive row for the wrong identity must not confirm it.
    await editState(harness.tower, (draft) => {
      const attempt = draft.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
      attempt.runtimeRefs.agentId = 'agent-from-another-attempt'
    })
    harness.subagents.setCatalog([{ id: 'agent-from-another-attempt', activity: 'inactive' }])
    const mismatched = await confirmStop(harness, attemptId)
    assert.equal(mismatched.ok, false, mismatched.output)
    assert.equal(mismatched.fields.code, 'invalid-transition')
    assert.equal(mismatched.fields.details.reason, 'identity-mismatch')
    state = await harness.tower.load({ persist: false })
    const finalAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
    assert.equal(finalAttempt.state, 'fenced')
    assert.equal(finalAttempt.confirmedStop, undefined)
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.roster.some((row) => row.planAttemptId === attemptId && row.agentId === first.row.agentId), true)
  })
})

test('#449 replacement after confirmation cannot reuse the dead runtime identity through warm resume or wake', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Identity reuse refused', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const attemptId = first.attempt.attemptId
    const stopped = await interruptAsTower(harness, first.row, 'confirm replacement identity rule')
    assert.equal(stopped.ok, true, stopped.output)
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    const confirmed = await confirmStop(harness, attemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    const before = await harness.tower.load({ persist: false })
    const activationsBefore = harness.subagents.activations.length
    const sendBefore = harness.subagents.sendCalls.length

    // Warm in-place resume reuses the old roster row/agent id. That would make a
    // late old-attempt report indistinguishable from the replacement, so refuse
    // it with guidance to start a fresh replacement instead.
    const warm = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', context: `worker:${first.row.name}`, environment: 'reuse', attemptId: 'warm-after-confirm', reason: 'reuse dead identity' })})`, harness.exec)
    assert.equal(warm.ok, false, warm.output)
    assert.equal(warm.fields.code, 'invalid-transition')
    assert.equal(warm.fields.details.reason, 'plan-attempt-identity-reuse')
    assert.match(warm.output, /fresh replacement|new runtime identity|agent\.spawn/i)

    harness.subagents.setHold(false)
    const wake = await callFacade(harness.tools, `tower.agent.send(${JSON.stringify({ to: first.row.name, subject: 'wake dead identity', body: 'reuse old agent', wake: true })})`, harness.exec)
    assert.equal(wake.ok, false, wake.output)
    assert.equal(wake.fields.code, 'invalid-transition')
    assert.equal(wake.fields.details.reason, 'plan-attempt-identity-reuse')

    const after = await harness.tower.load({ persist: false })
    assert.equal(after.plan.attemptLog.length, 1)
    assert.equal(after.revision, before.revision, 'identity-reuse refusals write nothing')
    assert.equal(harness.subagents.activations.length, activationsBefore)
    assert.equal(harness.subagents.sendCalls.length, sendBefore)
  })
})

test('#449 two concurrent replacements after confirmed stop have at most one winner', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Concurrent replacements', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const attemptId = first.attempt.attemptId
    const stopped = await interruptAsTower(harness, first.row, 'stop before racing replacements')
    assert.equal(stopped.ok, true, stopped.output)
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    const confirmed = await confirmStop(harness, attemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    const before = await harness.tower.load({ persist: false })
    const oldSnapshot = structuredClone(before.plan.attemptLog[0])
    const activationsBefore = harness.subagents.activations.length
    harness.subagents.setHold(true)

    const [a, b] = await Promise.all([
      callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'concurrent replacement A', callRef: 'race-A' })})`, harness.exec),
      callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'concurrent replacement B', callRef: 'race-B' })})`, harness.exec),
    ])
    const winners = [a, b].filter((result) => result.ok === true)
    const losers = [a, b].filter((result) => result.ok !== true)
    assert.equal(winners.length, 1, `exactly one concurrent replacement wins: ${JSON.stringify({ a: a.ok, b: b.ok })}`)
    assert.equal(losers.length, 1)
    assert.equal(losers[0].fields.code, 'invalid-transition')
    const state = await harness.tower.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    assert.equal(state.plan.attemptLog.length, 2, 'one old fenced attempt plus exactly one new active attempt')
    assert.equal(state.plan.attemptLog.filter((entry) => entry.state === 'active').length, 1)
    const oldNow = state.plan.attemptLog[0]
    assert.deepEqual(oldNow, oldSnapshot, 'the old fenced attempt is unchanged by the race')
    const winner = state.plan.attemptLog[1]
    assert.equal(winner.state, 'active')
    assert.equal(winner.attemptId, winners[0].fields.planAttemptId)
    assert.equal(harness.subagents.activations.length, activationsBefore + 1, 'only the winner launched one Host activation')
    const activeRows = state.roster.filter((row) => row.missionId === 'M1' && row.role === 'worker' && !['inactive', 'interrupted', 'failed', 'retired', 'missing', 'stale'].includes(row.state))
    assert.equal(activeRows.length, 1)
    assert.equal(activeRows[0].planAttemptId, winner.attemptId)
    assert.equal(state.plan.attemptSeq, 2)
    assert.equal(liveWorkerCapacityUsage(state), 1)
  })
})

test('#449 late old-attempt write/output after confirmation and replacement is quarantine-only; it cannot mutate real Git worktree results, evidence or gates', async () => {
  await withHarness(CONFIG, async (harness) => {
    await planMissions(harness, [{ title: 'Late old-attempt write', scope: ['src/a.js'], tasks: ['a'] }])
    const first = await spawnManual(harness)
    const oldAttemptId = first.attempt.attemptId
    // Stop transport times out after the durable fence; no operational callback
    // settlement occurs, so the only quarantine after this point is late old output.
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const stopped = await interruptAsTower(harness, first.row, 'confirm stop before late writes')
    assert.ok(stopped.threw === true || stopped.ok === false, `the timeout is surfaced truthfully: ${JSON.stringify(stopped)}`)
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    const confirmed = await confirmStop(harness, oldAttemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    const replacement = await replacementSpawn(harness, 'replacement owns mutation rights')
    assert.equal(replacement.ok, true, replacement.output)
    const newAttemptId = replacement.fields.planAttemptId
    assert.notEqual(newAttemptId, oldAttemptId)
    let state = await harness.tower.load({ persist: false })
    const secondRow = workerRow(state, 'M1')
    assert.equal(secondRow.planAttemptId, newAttemptId)
    const newExec = execForAgent(harness, secondRow.agentId)
    const worktree = state.missions.find((mission) => mission.id === 'M1').worktree.path

    // The replacement worker writes and commits in the real Git worktree.
    fs.writeFileSync(path.join(worktree, 'src', 'a.js'), 'export const a = 449\n')
    git(worktree, ['add', 'src/a.js'])
    git(worktree, ['commit', '-m', '#449 replacement work'])
    const replacementGit = gitFacts(worktree, 'src/a.js')
    assert.match(replacementGit.content, /449/)
    const beforeLate = await harness.tower.load({ persist: false })
    const beforeLateSnapshot = structuredClone(beforeLate)
    const beforeLateActivityRows = fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0).length

    // Late old-attempt task write is refused and changes no authoritative state.
    const lateTask = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId: 'M1', taskDone: 'a' })})`, first.workerExec)
    assert.equal(lateTask.ok, false, lateTask.output)
    assert.equal(lateTask.fields.code, 'invalid-transition')
    assert.equal(lateTask.fields.details.reason, 'plan-attempt-fenced')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, beforeLate.revision, 'refused late task write persists nothing')
    assert.deepEqual(state.missions[0].tasks, beforeLate.missions[0].tasks, 'tasks are unchanged by the old attempt')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId).state, 'active')

    // Late completion is quarantined on the old fenced attempt only.
    const rawSentinel = 'RAW_LATE_OLD_OUTPUT_SENTINEL_449'
    const lateComplete = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: `late completion from old attempt ${rawSentinel}`, async: false })})`, first.workerExec)
    assert.equal(lateComplete.ok, false, lateComplete.output)
    assert.equal(lateComplete.fields.code, 'invalid-transition')
    assert.equal(lateComplete.fields.details.reason, 'plan-attempt-fenced')
    assert.equal(lateComplete.fields.details.quarantined, true)
    assert.equal(lateComplete.fields.details.attemptId, oldAttemptId)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, beforeLate.revision + 1, 'only the quarantine append writes')
    const oldNow = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    const newNow = state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId)
    assert.equal(oldNow.state, 'fenced')
    assert.equal(oldNow.terminalOutcome, 'unknown')
    assert.equal(oldNow.terminalReceipt, undefined)
    assert.deepEqual(oldNow.confirmedStop, beforeLate.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).confirmedStop)
    assert.deepEqual(oldNow.ownershipHistory, beforeLate.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).ownershipHistory)
    assert.equal(oldNow.quarantine.length, 1)
    assert.equal(oldNow.quarantine[0].kind, 'late-completion')
    assert.equal(oldNow.quarantine[0].reportedOutcome, 'completed')
    assert.equal(oldNow.quarantine[0].disposition, 'quarantined')
    assert.equal(oldNow.quarantine[0].actor, first.row.name)
    assert.equal(JSON.stringify(oldNow).includes(rawSentinel), false, 'quarantine stores no raw report/output')
    assert.deepEqual(newNow, beforeLate.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId), 'the live replacement attempt is untouched by old output')
    assert.equal(state.missions[0].status, 'active', 'late old completion never completes the node')
    assert.equal(state.missions[0].completionReport, undefined)
    assert.deepEqual(state.missions[0].tasks, beforeLate.missions[0].tasks)
    assert.deepEqual(state.reviews ?? [], beforeLate.reviews ?? [])
    assert.deepEqual(state.plan.evidenceLog ?? [], beforeLate.plan.evidenceLog ?? [])
    const activityRowsAfterLate = fs.readFileSync(harness.tower.paths.activity, 'utf8').split('\n').filter((line) => line.trim().length > 0).length
    assert.equal(activityRowsAfterLate, beforeLateActivityRows, 'late output creates no audit activity or scheduler action')

    // Late evidence from the old worker cannot enter the authoritative ledger.
    await assert.rejects(
      () => harness.tower.recordTestRun({
        missionId: 'M1',
        source: { by: first.row.name, role: 'worker', agentId: first.row.agentId },
        receipt: { ok: true, status: 'passed', name: 'late-old-evidence', kind: 'tests', tests: [{ name: 'late.test.mjs', status: 'passed' }], count: 1 },
      }),
      (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-fenced',
    )
    state = await harness.tower.load({ persist: false })
    assert.deepEqual(state.plan.evidenceLog ?? [], beforeLate.plan.evidenceLog ?? [])
    assert.deepEqual(state.missions[0].testRuns ?? [], beforeLate.missions[0].testRuns ?? [])

    // Real Git worktree results are exactly the replacement's commit; old
    // output moved neither HEAD, index/status nor file content.
    assert.deepEqual(gitFacts(worktree, 'src/a.js'), replacementGit)
    assert.equal(git(worktree, ['log', '-1', '--format=%s']), '#449 replacement work')
    assert.equal(gitFacts(worktree, 'src/a.js').head, replacementGit.head)

    // The replacement still has exclusive mutation rights and can finish.
    const newTask = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId: 'M1', taskDone: 'a' })})`, newExec)
    assert.equal(newTask.ok, true, newTask.output)
    state = await harness.tower.load({ persist: false })
    assert.deepEqual(state.missions[0].tasks.find((task) => task.text === 'a').status, 'done')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).state, 'fenced')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId).terminalOutcome, 'unknown')

    const newComplete = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'replacement completed its own work', async: false })})`, newExec)
    assert.equal(newComplete.ok, true, newComplete.output)
    state = await harness.tower.load({ persist: false })
    const oldFinal = state.plan.attemptLog.find((entry) => entry.attemptId === oldAttemptId)
    const newFinal = state.plan.attemptLog.find((entry) => entry.attemptId === newAttemptId)
    assert.equal(oldFinal.state, 'fenced')
    assert.equal(oldFinal.terminalOutcome, 'unknown')
    assert.equal(oldFinal.quarantine.length, 1)
    assert.equal(newFinal.state, 'terminal')
    assert.equal(newFinal.terminalOutcome, 'completed')
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].completionReport.report, 'replacement completed its own work')
    const view = await planStopView(harness, oldAttemptId)
    const oldEntry = view.entries.find((entry) => entry.attemptId === oldAttemptId)
    const newEntry = view.entries.find((entry) => entry.attemptId === newAttemptId)
    assert.equal(view.stopGates.M1, undefined, 'the completed replacement is not a stop gate')
    assert.equal(view.planAttempt.state, 'fenced')
    assert.equal(view.planAttempt.confirmedStop.outcome, 'stopped')
    assert.equal(oldEntry.state, 'fenced')
    assert.equal(oldEntry.stopState, 'confirmed-stopped')
    assert.equal(oldEntry.terminalOutcome, 'unknown')
    assert.equal(oldEntry.quarantineCount, 1)
    assert.equal(newEntry.state, 'terminal')
    assert.equal(newEntry.terminalOutcome, 'completed')
    assert.equal(newEntry.stopState, undefined)
    assert.equal(newEntry.quarantineCount, undefined)
    assert.equal(JSON.stringify(view).includes(rawSentinel), false)
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // Once the replacement completed, the historical confirmed-stopped attempt
    // is not projected as a current stop gate or terminating node anymore.
    await harness.tick({ now: Date.now() + 9000 })
    state = await harness.tower.load({ persist: false })
    const blocked = state.scheduler.blocked.find((entry) => entry.missionId === 'M1')
    assert.notEqual(blocked?.reason, 'terminating')
    assert.notEqual(blocked?.reason, 'awaiting-replacement')
    assert.equal(state.scheduler.needsHuman.some((row) => row.missionId === 'M1' && (row.kind === 'plan-attempt-terminating' || row.kind === 'plan-attempt-stopped')), false)
  })
})

test('#449 reopen preserves confirmed and unconfirmed fenced evidence unchanged; only the confirmed node can be replaced', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [
      { title: 'Reopen confirmed node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Reopen unconfirmed node', scope: ['src/b.js'], tasks: ['b'] },
    ])
    const first = await spawnManual(harness, 'attempt on confirmed node', 'M1')
    const second = await spawnManual(harness, 'attempt on unconfirmed node', 'M2')
    const stopM1 = await interruptAsTower(harness, first.row, 'stop M1')
    assert.equal(stopM1.ok, true, stopM1.output)
    const stopM2 = await interruptAsTower(harness, second.row, 'stop M2')
    assert.equal(stopM2.ok, true, stopM2.output)
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    const confirmed = await confirmStop(harness, first.attempt.attemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    const beforeReopen = await snapshotState(harness)
    const oldM1 = beforeReopen.plan.attemptLog.find((entry) => entry.attemptId === first.attempt.attemptId)
    const oldM2 = beforeReopen.plan.attemptLog.find((entry) => entry.attemptId === second.attempt.attemptId)
    assert.ok(oldM1.confirmedStop)
    assert.equal(oldM2.confirmedStop, undefined)
    const revisionBefore = beforeReopen.revision

    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(reloaded)))
    assert.equal(reloaded.revision, revisionBefore, 'reopen writes nothing')
    assert.deepEqual(reloaded.plan.attemptLog.find((entry) => entry.attemptId === oldM1.attemptId), oldM1, 'confirmed evidence survives reopen exactly')
    assert.deepEqual(reloaded.plan.attemptLog.find((entry) => entry.attemptId === oldM2.attemptId), oldM2, 'unconfirmed fenced evidence survives reopen exactly')
    assert.equal(reloaded.plan.attemptLog.find((entry) => entry.attemptId === oldM2.attemptId).confirmedStop, undefined)

    const view = await planStopView(harness)
    assert.equal(view.stopGates.M1.status, 'confirmed-stopped')
    assert.equal(view.stopGates.M1.confirmed, true)
    assert.equal(view.stopGates.M1.awaited, null)
    assert.equal(view.stopGates.M1.replacement.allowed, true)
    assert.equal(view.entries.find((entry) => entry.attemptId === oldM1.attemptId).stopState, 'confirmed-stopped')
    assert.equal(view.stopGates.M2.status, 'unconfirmed')
    assert.equal(view.stopGates.M2.confirmed, false)
    assert.equal(view.stopGates.M2.replacement.allowed, false)
    assert.deepEqual(view.stopGates.M2.action, { method: 'agent.confirmStop', args: { attemptId: oldM2.attemptId } })
    assert.equal(view.entries.find((entry) => entry.attemptId === oldM2.attemptId).stopState, 'terminating-unconfirmed')

    // The unconfirmed node still refuses confirmation/replacement after reopen.
    harness.subagents.setHold(true)
    const m2StillRunning = await confirmStop(harness, oldM2.attemptId)
    assert.equal(m2StillRunning.ok, false, m2StillRunning.output)
    assert.equal(m2StillRunning.fields.details.reason, 'execution-live')
    const m2Replace = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M2', reason: 'replace unconfirmed after reopen' })})`, harness.exec)
    assert.equal(m2Replace.ok, false, m2Replace.output)
    assert.equal(m2Replace.fields.code, 'invalid-transition')
    assert.equal(m2Replace.fields.details.reason, 'plan-attempt-fenced')

    // The confirmed node is replaceable after reopen through agent.takeover's
    // fresh-manual-attempt path, with a new attempt id/snapshot/owner.
    clock.setSkew(2000)
    harness.subagents.setHold(true)
    const m1Replace = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'replace confirmed after reopen' })})`, harness.exec)
    assert.equal(m1Replace.ok, true, m1Replace.output)
    assert.notEqual(m1Replace.fields.planAttemptId, oldM1.attemptId)
    assert.equal(m1Replace.fields.planOwner, 'manual')
    const after = await reopened.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(after)))
    assert.equal(after.plan.attemptLog.length, 3, 'M2 stays blocked; only M1 got one replacement')
    assert.deepEqual(after.plan.attemptLog.find((entry) => entry.attemptId === oldM1.attemptId), oldM1, 'old confirmed attempt is immutable after replacement')
    assert.deepEqual(after.plan.attemptLog.find((entry) => entry.attemptId === oldM2.attemptId), oldM2, 'unconfirmed fenced attempt is untouched')
    assert.equal(after.plan.attemptLog.find((entry) => entry.attemptId === oldM2.attemptId).confirmedStop, undefined)
  })
})

test('#449/R487 F368-2 scheduler-owned fenced attempt stays visibly terminating with attention while its live run survives, then awaits replacement only after confirmation, with no duplicate launch', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [{ title: 'Scheduler-owned fenced run visibility', scope: ['src/a.js'], tasks: ['a'] }])
    harness.subagents.setHold(true)
    const firstTick = await harness.tick({ now: clock.now() + 1000 })
    assert.deepEqual(firstTick.executed.map((entry) => entry.ok), [true], JSON.stringify(firstTick.executed))
    let state = await harness.tower.load({ persist: false })
    const attempt = state.plan.attemptLog[0]
    assert.ok(attempt, 'the scheduler launch minted a durable plan attempt')
    assert.equal(attempt.owner, 'scheduler')
    assert.equal(attempt.source, 'scheduler')
    assert.equal(attempt.state, 'active')
    const row = workerRow(state, 'M1')
    assert.equal(row.state, 'active')
    assert.equal(row.planAttemptId, attempt.attemptId)
    assert.equal(attempt.runtimeRefs.agentId, row.agentId)
    assert.equal(harness.subagents.activations.length, 1)
    assert.equal(harness.liveAgents.get(row.agentId)?.status, 'running', 'the Host registry still reports the worker live')

    // A normal next scheduler tick reconciles the fresh launch into an active
    // tracked run (the state a fenced attempt actually races in production).
    await waitFor(async () => workerRow(await harness.tower.load({ persist: false }), 'M1')?.state === 'active', { label: 'scheduler-owned roster row active' })
    clock.advance(1000)
    const reconcileTick = await harness.tick({ now: clock.now() + 1000 })
    assert.deepEqual(reconcileTick.actions, [], 'the active tracked run admits no second scheduler action')
    state = await harness.tower.load({ persist: false })
    const runBefore = state.scheduler.running.find((run) => run.missionId === 'M1')
    assert.ok(runBefore && runBefore.phase === 'running', 'the scheduler tracks the live worker run')
    assert.equal(runBefore.agentId, row.agentId)
    assert.equal(runBefore.rosterName, row.name)

    // The Host cancellation transport times out after the durable fence. The
    // roster row and the scheduler's running entry both survive while the Host
    // still reports the child live.
    harness.subagents.interrupt = () => {
      const error = new Error('Host cancellation transport timed out')
      error.code = 'ETIMEDOUT'
      throw error
    }
    const stopped = await interruptAsTower(harness, row, 'stop the scheduler-owned attempt')
    assert.ok(stopped.threw === true || stopped.ok === false, `the timeout is surfaced truthfully: ${JSON.stringify(stopped)}`)
    state = await harness.tower.load({ persist: false })
    let fenced = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(fenced.state, 'fenced')
    assert.equal(fenced.owner, 'scheduler')
    assert.equal(fenced.terminalOutcome, 'unknown')
    assert.equal(fenced.confirmedStop, undefined, 'a stop timeout is never confirmed stop')
    assert.equal(fenced.cancellation.hostOutcome, 'error')
    assert.equal(workerRow(state, 'M1').state, 'active', 'the timeout left the roster row active')
    assert.ok(state.scheduler.running.some((run) => run.missionId === 'M1' && run.phase === 'running'), 'the scheduler run survived the timed-out stop')
    assert.equal(harness.liveAgents.get(row.agentId)?.status, 'running', 'Host liveness still reports the fenced child live')
    assert.equal(harness.subagents.activations.length, 1)

    // The next scheduler tick must evaluate the fenced current attempt BEFORE
    // skipping the surviving running row: the node is visibly terminating with
    // actionable attention and no automatic retry/duplicate launch.
    clock.advance(1000)
    const tickWhileFenced = await harness.tick({ now: clock.now() + 1000 })
    assert.deepEqual(tickWhileFenced.actions, [], 'no scheduler action is admitted for a fenced node while its run survives')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'terminating', 'the fenced scheduler-owned node stays visibly terminating although its live run is still tracked')
    const terminatingAttention = state.scheduler.needsHuman.find((entry) => entry.missionId === 'M1' && entry.kind === 'plan-attempt-terminating')
    assert.ok(terminatingAttention, 'durable plan-attempt-terminating attention is projected for a scheduler-owned fenced attempt')
    assert.match(terminatingAttention.reason, /agent\.confirmStop/)
    assert.ok(state.scheduler.running.some((run) => run.missionId === 'M1' && run.phase === 'running'), 'the still-live run remains truthfully tracked while the node is terminating')
    assert.equal(harness.subagents.activations.length, 1, 'the scheduler never launches a duplicate worker for the fenced node')
    assert.equal(state.plan.attemptLog.length, 1, 'no attempt was minted or replaced automatically')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // A repeat tick while still unconfirmed keeps the same attention and adds no action.
    const repeatTick = await harness.tick({ now: clock.now() + 1500 })
    assert.deepEqual(repeatTick.actions, [])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'terminating')
    assert.equal(state.scheduler.needsHuman.filter((entry) => entry.missionId === 'M1' && entry.kind === 'plan-attempt-terminating').length, 1)
    assert.equal(harness.subagents.activations.length, 1)

    // A fresh authoritative catalog read later confirms the bound child stopped.
    harness.subagents.setActivity(row.agentId, 'inactive')
    clock.advance(2000)
    const confirmed = await confirmStop(harness, attempt.attemptId)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    state = await harness.tower.load({ persist: false })
    assert.ok(state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId).confirmedStop)
    assert.equal(state.roster.find((entry) => entry.agentId === row.agentId).state, 'interrupted')

    // The confirmed-stopped scheduler-owned node remains visibly parked awaiting
    // an explicit operator replacement and still never auto-retries or duplicates.
    const tickAfterConfirm = await harness.tick({ now: clock.now() + 1000 })
    assert.deepEqual(tickAfterConfirm.actions, [], 'confirmed stop is not completion and admits no automatic action')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.scheduler.blocked.find((entry) => entry.missionId === 'M1')?.reason, 'awaiting-replacement')
    const stoppedAttention = state.scheduler.needsHuman.find((entry) => entry.missionId === 'M1' && entry.kind === 'plan-attempt-stopped')
    assert.ok(stoppedAttention, 'durable plan-attempt-stopped attention is projected after confirmation')
    assert.equal(state.scheduler.needsHuman.some((entry) => entry.missionId === 'M1' && entry.kind === 'plan-attempt-terminating'), false, 'the terminating attention is replaced once stop is confirmed')
    assert.equal(harness.subagents.activations.length, 1, 'the scheduler never automatically retries or replaces the confirmed-stopped node')
    assert.equal(state.plan.attemptLog.length, 1)
    const oldAfter = state.plan.attemptLog.find((entry) => entry.attemptId === attempt.attemptId)
    assert.equal(oldAfter.state, 'fenced')
    assert.equal(oldAfter.confirmedStop.outcome, 'stopped')
    assert.equal(oldAfter.terminalOutcome, 'unknown')
    assert.equal(oldAfter.terminalReceipt, undefined)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})
