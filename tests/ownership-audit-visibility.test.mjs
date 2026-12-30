// M373 / #454: role-separated audit visibility, redaction boundary and
// operator/Tower ownership audit chain. Public facade + real temporary Git
// repositories, controllable fake Host/catalog/clock.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-audit-visibility-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects, script, workerRow, git, waitFor } = await import('./helpers/manual-ownership-harness.mjs')
const { runtimeState } = await import('../host/tool-runtime.js')
const { validateState } = await import('../domain/state.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 3 } }
const REVIEW_CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'required' }, spawn: { maxLiveWorkers: 3 } }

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

/** Real tower-role roster actor so operator attribution is unambiguous. */
async function addOperator(harness, name = 'operator-audit-454', agentId = 'operator-agent-454') {
  await editState(harness.tower, (state) => {
    if (!Array.isArray(state.roster)) state.roster = []
    state.roster.push({ name, role: 'tower', agentId, missionId: null, parentSessionId: 'owner-1', state: 'active', lastEvent: 'tower' })
  })
  return { operatorExec: execForAgent(harness, agentId), OPERATOR_ACTOR: name, OPERATOR_AGENT: agentId }
}

async function spawnManual(harness, { missionId = 'M1', hold = true, reason = 'manual attempt for #454', exec = harness.exec, role = 'worker', name } = {}) {
  harness.subagents.setHold(hold)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId, role, reason, ...(name ? { name } : {}) })})`, exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(attempt, 'manual spawn registered a durable attempt')
  const row = state.roster.find((entry) => entry.planAttemptId === attempt.attemptId && entry.role === role)
  assert.ok(row, 'manual spawn registered the bound roster row')
  const workerExec = execForAgent(harness, row.agentId)
  return { spawned, row, attempt, workerExec }
}

async function failManual(harness, options = {}) {
  const spawned = await spawnManual(harness, { ...options, hold: false })
  await waitFor(async () => {
    const state = await harness.tower.load({ persist: false })
    return state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId)?.state === 'terminal'
  }, { label: 'manual attempt became terminal' })
  const state = await harness.tower.load({ persist: false })
  return { ...spawned, state, attempt: state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId) }
}

async function markTaskDone(harness, missionId, workerExec, task = 'a') {
  const updated = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId, taskDone: task })})`, workerExec)
  assert.equal(updated.ok, true, updated.output)
  return updated
}

async function commitWork(harness, missionId = 'M1', content = 'export const a = 3\n') {
  const state = await harness.tower.load({ persist: false })
  const worktree = state.missions.find((mission) => mission.id === missionId).worktree
  fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), content)
  git(worktree.path, ['add', 'src/a.js'])
  git(worktree.path, ['commit', '-m', `#454 audit work for ${missionId}`])
}

/**
 * Operator read projected inside tower_script so a full multi-attempt graph +
 * audit response cannot overflow the 12k Host output budget; exercises the
 * real mission.planDag facade and returns its full audit/replay sections.
 */
async function operatorAuditView(harness, input, exec = harness.exec, fields = ['ownershipAudit', 'planAttempt']) {
  const pairs = fields.map((field) => `${JSON.stringify(field)}: v.${field}`).join(', ')
  const code = [
    `const v = await tower.mission.planDag(${JSON.stringify(input)})`,
    `inspect(JSON.stringify({ ${pairs} }))`,
    'return true',
  ].join('\n')
  const result = await script(harness.tools, code, exec)
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output.trim().split('\n')[0])
}

async function doctorRow(harness, exec = harness.exec) {
  const code = [
    'const report = await tower.repo.doctor({ checks: true })',
    'inspect(JSON.stringify({ ok: report.ok, rows: report.checks.filter((row) => row.id === "plan-ownership") }))',
    'return true',
  ].join('\n')
  const result = await script(harness.tools, code, exec)
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output.trim().split('\n')[0])
}

test('#454 operator ownershipAudit exposes the complete manual chain: acquire/fence/confirmed-stop/quarantine, ordered actions, freshness, pagination and required operator action', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    const { operatorExec, OPERATOR_ACTOR } = await addOperator(harness)
    await planMissions(harness, [
      { title: 'Fenced audit node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Release choice audit node', scope: ['src/b.js'], tasks: ['b'] },
      { title: 'Return choice audit node', scope: ['src/a.js'], tasks: ['a2'] },
    ])

    // M1: operator acquires, commits work, then fences and confirms stop.
    const first = await spawnManual(harness, { missionId: 'M1', hold: true, reason: 'acquire by operator for audit chain', exec: operatorExec })
    const firstId = first.attempt.attemptId
    const firstDigest = first.attempt.inputDigest
    await commitWork(harness, 'M1')
    const fenced = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: first.row.name, reason: 'operator fence reason 454' })})`, operatorExec)
    assert.equal(fenced.ok, true, fenced.output)
    assert.equal(fenced.fields.fenced, true)

    let view = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    assert.equal(view.ownershipAudit.scope, 'operator')
    assert.equal(view.ownershipAudit.available, true)
    assert.equal(view.ownershipAudit.omitted, false)
    assert.ok(view.ownershipAudit.total >= 3, 'all nodes are represented in the durable audit stream')
    assert.equal(view.ownershipAudit.totalAttempts, 1)
    assert.equal(view.ownershipAudit.totalNodes, 3)
    let entry = view.ownershipAudit.entries.find((item) => item.attemptId === firstId)
    assert.ok(entry, 'operator audit includes the attempt chain')
    assert.equal(entry.kind, 'attempt')
    assert.equal(entry.missionId, 'M1')
    assert.equal(entry.planRevision, 1)
    assert.equal(entry.inputDigest, firstDigest)
    assert.equal(entry.owner, 'manual')
    assert.equal(entry.currentOwner, 'manual')
    assert.equal(entry.source, 'manual')
    assert.equal(entry.state, 'fenced')
    assert.equal(entry.stopState, 'terminating-unconfirmed')
    assert.equal(entry.confirmedStopped, false)
    assert.equal(entry.confirmedStop, null)
    assert.equal(entry.requiredOperatorAction.required, true)
    assert.equal(entry.requiredOperatorAction.kind, 'confirm-stop')
    assert.deepEqual(entry.requiredOperatorAction.action, { method: 'agent.confirmStop', args: { attemptId: firstId } })
    const acquire = entry.actions.entries.find((action) => action.action === 'acquire')
    assert.equal(acquire.actor, OPERATOR_ACTOR)
    assert.equal(acquire.role, 'tower')
    assert.equal(typeof acquire.at, 'number')
    assert.ok(typeof acquire.ref === 'string' && acquire.ref.length > 0)
    assert.equal(acquire.reason, 'acquire by operator for audit chain')
    const fenceAction = entry.actions.entries.find((action) => action.action === 'fence')
    assert.equal(fenceAction.actor, OPERATOR_ACTOR)
    assert.equal(fenceAction.role, 'tower')
    assert.equal(fenceAction.ref, fenced.fields.planAttemptReceipt.ref)
    assert.equal(fenceAction.reason, 'operator fence reason 454')
    assert.equal(fenceAction.previousState, 'active')
    assert.equal(fenceAction.state, 'fenced')
    assert.equal(fenceAction.previousOwner, 'manual')
    assert.equal(fenceAction.owner, 'manual')
    assert.equal(entry.terminalReceipt, null)
    assert.equal(entry.terminalOutcome, 'unknown')
    assert.equal(entry.observation.recorded, false)
    assert.equal(entry.observation.freshness, 'unknown')

    // Operator replay exposes the same ordered actions through an explicit
    // bounded action page (opt-in); action pages never hide remaining authority.
    const page0 = await operatorAuditView(harness, { includeGraph: false, attemptId: firstId, actionOffset: 0, actionLimit: 1 }, operatorExec)
    const page1 = await operatorAuditView(harness, { includeGraph: false, attemptId: firstId, actionOffset: 1, actionLimit: 1 }, operatorExec)
    assert.equal(page0.planAttempt.available, true)
    assert.equal(page0.planAttempt.audit.actions.total, 2)
    assert.equal(page0.planAttempt.audit.actions.entries.length, 1)
    assert.equal(page0.planAttempt.audit.actions.entries[0].action, 'acquire')
    assert.equal(page0.planAttempt.audit.actions.truncated, true)
    assert.equal(page0.planAttempt.audit.actions.nextOffset, 1)
    assert.equal(page1.planAttempt.audit.actions.entries[0].action, 'fence')
    assert.equal(page1.planAttempt.audit.actions.truncated, false)
    assert.equal(page1.planAttempt.audit.actions.nextOffset, null)
    assert.equal(page1.planAttempt.audit.requiredOperatorAction.kind, 'confirm-stop')

    // Fresh authoritative Host evidence confirms stop; late old-worker output is quarantined.
    harness.subagents.setActivity(first.row.agentId, 'inactive')
    clock.advance(1000)
    const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: firstId })})`, operatorExec)
    assert.equal(confirmed.ok, true, confirmed.output)
    assert.equal(confirmed.fields.confirmed, true)
    const late = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'RAW_LATE_REPORT_SENTINEL_454 should never enter audit', async: false })})`, first.workerExec)
    assert.equal(late.ok, false)

    view = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    entry = view.ownershipAudit.entries.find((item) => item.attemptId === firstId)
    assert.equal(entry.state, 'fenced', 'confirmed stop never terminalizes or unfences')
    assert.equal(entry.stopState, 'confirmed-stopped')
    assert.equal(entry.confirmedStopped, true)
    assert.equal(entry.confirmedStop.action, 'confirmed-stop')
    assert.equal(entry.confirmedStop.source, 'host.subagent-catalog.listDescendants')
    assert.equal(entry.confirmedStop.evidence, 'catalog-activity-inactive')
    assert.equal(entry.confirmedStop.outcome, 'stopped')
    assert.equal(entry.confirmedStop.actor, OPERATOR_ACTOR)
    assert.equal(entry.confirmedStop.role, 'tower')
    assert.equal(typeof entry.confirmedStop.observedAt, 'number')
    assert.equal(typeof entry.confirmedStop.recordedAt, 'number')
    assert.equal(entry.confirmedStop.freshness, 'fresh')
    assert.equal(entry.terminalReceipt, null)
    assert.equal(entry.terminalOutcome, 'unknown')
    assert.ok(entry.quarantine.length >= 1)
    const lateQuarantine = entry.quarantine.find((record) => record.kind === 'late-completion')
    assert.ok(lateQuarantine, `late completion quarantine is retained: ${JSON.stringify(entry.quarantine)}`)
    assert.equal(lateQuarantine.disposition, 'quarantined')
    assert.equal(lateQuarantine.reportedOutcome, 'completed')
    for (const record of entry.quarantine) assert.equal(record.disposition, 'quarantined')
    assert.equal(entry.requiredOperatorAction.required, true)
    assert.equal(entry.requiredOperatorAction.kind, 'replacement')
    assert.ok(entry.requiredOperatorAction.actions.some((action) => action.method === 'agent.spawn'))
    assert.deepEqual(entry.actions.entries.slice(0, 4).map((action) => action.action), ['acquire', 'fence', 'confirmed-stop'])
    const confirmedAction = entry.actions.entries.find((action) => action.action === 'confirmed-stop')
    assert.equal(confirmedAction.actor, OPERATOR_ACTOR)
    assert.equal(confirmedAction.freshness, 'fresh')
    assert.equal(confirmedAction.source, 'host.subagent-catalog.listDescendants')
    assert.equal(JSON.stringify(entry).includes('RAW_LATE_REPORT_SENTINEL_454'), false, 'raw late report never enters the audit chain')

    // Freshness is read-time truth: after the freshness window the confirmed
    // stop evidence stays confirmed and durable, but is reported stale, not fresh.
    clock.advance(31_000)
    view = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    entry = view.ownershipAudit.entries.find((item) => item.attemptId === firstId)
    assert.equal(entry.confirmedStop.freshness, 'stale')
    assert.equal(entry.confirmedStopped, true)
    assert.equal(entry.stopState, 'confirmed-stopped')
    assert.equal(entry.actions.entries.find((action) => action.action === 'confirmed-stop').freshness, 'stale')

    // M2: failed manual attempt is held; operator audit shows terminal receipt
    // then the explicit release-without-retry action and no remaining action.
    const failedRelease = await failManual(harness, { missionId: 'M2', exec: operatorExec, reason: 'failed release attempt 454' })
    view = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    let releaseEntry = view.ownershipAudit.entries.find((item) => item.attemptId === failedRelease.attempt.attemptId)
    assert.equal(releaseEntry.state, 'terminal')
    assert.equal(releaseEntry.owner, 'manual')
    assert.ok(releaseEntry.terminalReceipt && releaseEntry.terminalReceipt.receiptId === `plan-terminal-${releaseEntry.seq}`)
    assert.equal(releaseEntry.requiredOperatorAction.required, true)
    assert.equal(releaseEntry.requiredOperatorAction.kind, 'manual-ownership-choice')
    assert.deepEqual(releaseEntry.requiredOperatorAction.actions.map((action) => action.method), ['agent.returnForRetry', 'agent.releaseWithoutRetry', 'agent.releaseOwnership'])
    const releaseChoice = await callFacade(harness.tools, `tower.agent.releaseWithoutRetry(${JSON.stringify({ attemptId: failedRelease.attempt.attemptId, reason: 'release without retry 454', callRef: 'call-release-454' })})`, operatorExec)
    assert.equal(releaseChoice.ok, true, releaseChoice.output)
    view = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    releaseEntry = view.ownershipAudit.entries.find((item) => item.attemptId === failedRelease.attempt.attemptId)
    assert.equal(releaseEntry.owner, 'scheduler')
    assert.equal(releaseEntry.previousOwner, 'manual')
    assert.equal(releaseEntry.terminalReceipt.outcome, failedRelease.attempt.terminalOutcome)
    assert.deepEqual(releaseEntry.actions.entries.map((action) => action.action), ['acquire', 'terminal', 'release-without-retry'])
    const releaseAction = releaseEntry.actions.entries.at(-1)
    assert.equal(releaseAction.actor, OPERATOR_ACTOR)
    assert.equal(releaseAction.role, 'tower')
    assert.equal(releaseAction.ref, 'call-release-454')
    assert.equal(releaseAction.reason, 'release without retry 454')
    assert.equal(releaseAction.previousOwner, 'manual')
    assert.equal(releaseAction.owner, 'scheduler')
    assert.equal(releaseEntry.requiredOperatorAction.required, false)

    // M3: failed manual attempt returned for retry keeps its terminal receipt
    // and ordered return action, then normal scheduler policy creates fresh id.
    const failedRetry = await failManual(harness, { missionId: 'M3', exec: operatorExec, reason: 'failed retry attempt 454' })
    const retryChoice = await callFacade(harness.tools, `tower.agent.returnForRetry(${JSON.stringify({ attemptId: failedRetry.attempt.attemptId, reason: 'return for retry 454', callRef: 'call-retry-454' })})`, operatorExec)
    assert.equal(retryChoice.ok, true, retryChoice.output)
    view = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    const retryEntry = view.ownershipAudit.entries.find((item) => item.attemptId === failedRetry.attempt.attemptId)
    assert.deepEqual(retryEntry.actions.entries.map((action) => action.action), ['acquire', 'terminal', 'return-for-retry'])
    assert.equal(retryEntry.actions.entries.at(-1).ref, 'call-retry-454')
    assert.equal(retryEntry.actions.entries.at(-1).reason, 'return for retry 454')
    assert.equal(retryEntry.requiredOperatorAction.required, false)

    // Bounded pagination never hides authority: total/truncated/nextOffset
    // stay explicit and every page resolves a distinct retained entry.
    const pageA = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 2 }, operatorExec)
    const pageB = await operatorAuditView(harness, { includeGraph: false, auditOffset: 2, auditLimit: 2 }, operatorExec)
    assert.equal(pageA.ownershipAudit.entries.length, 2)
    assert.equal(pageA.ownershipAudit.truncated, view.ownershipAudit.total > 2)
    assert.equal(pageA.ownershipAudit.nextOffset, 2)
    assert.equal(pageB.ownershipAudit.offset, 2)
    assert.equal(pageA.ownershipAudit.total, view.ownershipAudit.total)
    assert.equal(pageA.ownershipAudit.totalAttempts, 3)
    assert.ok(pageA.ownershipAudit.totalActions > 0)
    const idsA = new Set(pageA.ownershipAudit.entries.map((item) => `${item.kind}:${item.attemptId ?? item.missionId}`))
    assert.equal(pageB.ownershipAudit.entries.some((item) => idsA.has(`${item.kind}:${item.attemptId ?? item.missionId}`)), false)
    // Default planDag stays byte-budget compatible: the new audit body is
    // opt-in via auditOffset/auditLimit (existing callers unaffected).
    const defaultView = await operatorAuditView(harness, { includeGraph: false }, operatorExec)
    assert.equal(defaultView.ownershipAudit, undefined)
    const state = await harness.tower.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    const doctor = await doctorRow(harness, operatorExec)
    assert.equal(JSON.stringify(doctor).includes('RAW_LATE_REPORT_SENTINEL_454'), false)
  })
})

test('#454 operator audit sees scheduler acquire then operator live transfer; worker/reviewer views stay least-privilege and withdrawn plan content is operator-only', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    const clock = installClock(harness)
    const { operatorExec, OPERATOR_ACTOR } = await addOperator(harness, 'operator-role-454', 'operator-agent-role-454')
    await planMissions(harness, [
      { title: 'Worker owned node', scope: ['src/a.js'], tasks: ['a'], context: 'worker input context 454' },
      { title: 'Withdrawn title WITHDRAWN_PLAN_SENTINEL_454', scope: ['src/b.js'], tasks: ['b'], context: 'other context', deps: ['M1'] },
    ])

    // Scheduler claims M1: authoritative acquire action by scheduler.
    harness.subagents.setHold(true)
    const tick = await harness.tick({ now: 1000 })
    assert.ok(tick.executed.length >= 1, JSON.stringify(tick))
    let state = await harness.tower.load({ persist: false })
    const schedulerAttempt = state.plan.attemptLog.find((entry) => entry.missionId === 'M1')
    assert.ok(schedulerAttempt)
    assert.equal(schedulerAttempt.owner, 'scheduler')
    assert.equal(schedulerAttempt.source, 'scheduler')
    assert.equal(schedulerAttempt.ownershipHistory[0].action, 'acquire')
    assert.equal(schedulerAttempt.ownershipHistory[0].actor, 'scheduler')

    // Live transfer of the same running attempt to the custom tower operator.
    const transfer = await callFacade(harness.tools, `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', reason: 'operator live transfer 454', callRef: 'call-transfer-454' })})`, operatorExec)
    assert.equal(transfer.ok, true, transfer.output)
    const transferred = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    const transferredEntry = transferred.ownershipAudit.entries.find((item) => item.attemptId === schedulerAttempt.attemptId)
    assert.equal(transferredEntry.owner, 'manual')
    assert.equal(transferredEntry.source, 'scheduler')
    assert.equal(transferredEntry.currentOwner, 'manual')
    assert.equal(transferredEntry.previousOwner, 'scheduler')
    assert.equal(transferredEntry.planRevision, 1)
    assert.equal(transferredEntry.inputDigest, schedulerAttempt.inputDigest)
    assert.equal(transferredEntry.state, 'active')
    assert.deepEqual(transferredEntry.actions.entries.map((action) => action.action), ['acquire', 'transfer'])
    const acquireAction = transferredEntry.actions.entries[0]
    assert.equal(acquireAction.actor, 'scheduler')
    assert.equal(acquireAction.role, 'scheduler')
    const transferAction = transferredEntry.actions.entries[1]
    assert.equal(transferAction.actor, OPERATOR_ACTOR)
    assert.equal(transferAction.role, 'tower')
    assert.equal(transferAction.ref, 'call-transfer-454')
    assert.equal(transferAction.reason, 'operator live transfer 454')
    assert.equal(transferAction.previousOwner, 'scheduler')
    assert.equal(transferAction.owner, 'manual')
    assert.equal(transferAction.at, transfer.fields.ownershipAction.at)

    // The transferred worker keeps running; complete it via its own bound worker.
    const m1Row = workerRow(state, 'M1')
    const workerExec = execForAgent(harness, m1Row.agentId)
    await commitWork(harness, 'M1')
    await markTaskDone(harness, 'M1', workerExec, 'a')
    const completed = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'done for #454', async: false })})`, workerExec)
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: false })
    const completedWorker = state.plan.attemptLog.find((entry) => entry.attemptId === schedulerAttempt.attemptId)
    assert.equal(completedWorker.state, 'terminal')
    assert.equal(completedWorker.terminalOutcome, 'completed')
    assert.equal(completedWorker.ownershipHistory.at(-1).action, 'release', 'manual completion atomically releases ownership')

    // Fresh operator acquires reviewer work on the completed node.
    const reviewerSpawn = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', role: 'reviewer', name: 'reviewer-own-454', reason: 'reviewer assign private reason 454' })})`, operatorExec)
    assert.equal(reviewerSpawn.ok, true, reviewerSpawn.output)
    state = await harness.tower.load({ persist: false })
    const reviewerAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === reviewerSpawn.fields.planAttemptId)
    assert.ok(reviewerAttempt)
    assert.equal(reviewerAttempt.role, 'reviewer')
    const reviewerRow = state.roster.find((entry) => entry.planAttemptId === reviewerAttempt.attemptId)
    assert.ok(reviewerRow)
    const reviewerExec = execForAgent(harness, reviewerRow.agentId)

    // Operator accepts a hot edit that withdraws the planned M2 title; revision
    // 1 snapshot still retains the withdrawn content for authorised replay only.
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M2', title: 'Current title 454' }], note: 'operator edit note 454' })})`, operatorExec)
    assert.equal(edited.ok, true, edited.output)
    // Another attempt on M2 (now at revision 2) carries a distinct private
    // operator reason; it must never appear through worker/reviewer reads.
    harness.subagents.setHold(true)
    const other = await spawnManual(harness, { missionId: 'M2', hold: true, reason: 'OTHER_ATTEMPT_PRIVATE_REASON_454', exec: operatorExec })

    const opView = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    assert.equal(opView.ownershipAudit.totalAttempts, 3)
    const opCompleted = opView.ownershipAudit.entries.find((item) => item.attemptId === completedWorker.attemptId)
    assert.deepEqual(opCompleted.actions.entries.map((action) => action.action), ['acquire', 'transfer', 'terminal', 'release'])
    assert.equal(opCompleted.terminalReceipt.receiptId, `plan-terminal-${opCompleted.seq}`)
    assert.equal(opCompleted.terminalReceipt.outcome, 'completed')
    assert.equal(opCompleted.terminalReceipt.ownerAtTerminal, 'manual')
    assert.equal(opCompleted.requiredOperatorAction, undefined, 'historical attempts never present a stale current action')
    assert.equal(opCompleted.node.latestAttemptId, reviewerAttempt.attemptId)
    const opReviewer = opView.ownershipAudit.entries.find((item) => item.attemptId === reviewerAttempt.attemptId)
    assert.equal(opReviewer.requiredOperatorAction.required, true)
    assert.equal(opReviewer.requiredOperatorAction.kind, 'operator-decision')
    assert.equal(JSON.stringify(opView.ownershipAudit).includes('OTHER_ATTEMPT_PRIVATE_REASON_454'), true, 'operator audit retains bounded operator reasons')
    const opRevision = await operatorAuditView(harness, { includeGraph: false, revision: 1 }, operatorExec, ['planReplay'])
    assert.equal(opRevision.planReplay.available, true)
    assert.equal(JSON.stringify(opRevision.planReplay.snapshot).includes('WITHDRAWN_PLAN_SENTINEL_454'), true, 'authorised operator can replay the retained revision')

    // Worker view: own attempt identity/digest/minimal state only.
    const workerView = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ limit: 5, attemptLimit: 10, attemptId: completedWorker.attemptId, includeGraph: false, revision: 1, auditOffset: 0, auditLimit: 10 })})`, workerExec)
    assert.equal(workerView.ownershipAudit.scope, 'own-attempts')
    assert.equal(workerView.ownershipAudit.available, false)
    assert.equal(workerView.planAttempts.scope, 'own-attempts')
    assert.equal(workerView.planAttempts.total, 1)
    assert.equal(workerView.planAttempts.entries[0].attemptId, completedWorker.attemptId)
    assert.equal(workerView.planAttempt.available, true)
    assert.equal(workerView.planAttempt.attemptId, completedWorker.attemptId)
    assert.equal(workerView.planAttempt.inputDigest, completedWorker.inputDigest)
    assert.deepEqual(workerView.planAttempt.inputSnapshot, completedWorker.inputSnapshot)
    assert.equal(workerView.planAttempt.audit, undefined, 'operator action stream is never included in an own-attempt view')
    assert.equal(workerView.planReplay.available, false)
    assert.equal(workerView.planReplay.reason, 'operator-only')
    assert.equal(Object.hasOwn(workerView.planReplay, 'snapshot'), false)
    assert.equal(workerView.reviews.length, 0)
    const workerJson = JSON.stringify(workerView)
    for (const sentinel of ['OTHER_ATTEMPT_PRIVATE_REASON_454', 'reviewer assign private reason 454', 'operator live transfer 454', 'call-transfer-454', 'WITHDRAWN_PLAN_SENTINEL_454', 'operator edit note 454']) {
      assert.equal(workerJson.includes(sentinel), false, `worker view leaks ${sentinel}`)
    }
    assert.equal(workerView.planAttempt.runtimeRefs.requestToken, 'redacted')
    assert.equal(workerView.planAttempt.actionId, 'redacted')
    const deniedOther = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ attemptId: other.attempt.attemptId, includeGraph: false })})`, workerExec)
    assert.equal(deniedOther.planAttempt.available, false)
    const workerStatus = await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', workerExec)
    for (const sentinel of ['OTHER_ATTEMPT_PRIVATE_REASON_454', 'reviewer assign private reason 454', 'operator live transfer 454', 'WITHDRAWN_PLAN_SENTINEL_454']) {
      assert.equal(JSON.stringify(workerStatus).includes(sentinel), false, `worker schedulerStatus leaks ${sentinel}`)
    }

    // Reviewer view: its own attempt only; no other attempt's reasons/audit/withdrawn content.
    const reviewerView = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ limit: 5, attemptLimit: 10, attemptId: reviewerAttempt.attemptId, includeGraph: false, revision: 1, auditOffset: 0, auditLimit: 10 })})`, reviewerExec)
    assert.equal(reviewerView.ownershipAudit.available, false)
    assert.equal(reviewerView.planAttempts.scope, 'own-attempts')
    assert.equal(reviewerView.planAttempts.total, 1)
    assert.equal(reviewerView.planAttempts.entries[0].attemptId, reviewerAttempt.attemptId)
    assert.equal(reviewerView.planAttempt.available, true)
    assert.equal(reviewerView.planAttempt.attemptId, reviewerAttempt.attemptId)
    assert.equal(reviewerView.planAttempt.inputDigest, reviewerAttempt.inputDigest)
    assert.deepEqual(reviewerView.planAttempt.inputSnapshot, reviewerAttempt.inputSnapshot)
    assert.equal(reviewerView.planAttempt.audit, undefined)
    assert.equal(reviewerView.planReplay.available, false)
    assert.equal(Object.hasOwn(reviewerView.planReplay, 'snapshot'), false)
    const reviewerJson = JSON.stringify(reviewerView)
    for (const sentinel of ['OTHER_ATTEMPT_PRIVATE_REASON_454', 'reviewer assign private reason 454', 'operator live transfer 454', 'call-transfer-454', 'WITHDRAWN_PLAN_SENTINEL_454', 'operator edit note 454']) {
      assert.equal(reviewerJson.includes(sentinel), false, `reviewer view leaks ${sentinel}`)
    }
    const deniedReviewer = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ attemptId: completedWorker.attemptId, includeGraph: false })})`, reviewerExec)
    assert.equal(deniedReviewer.planAttempt.available, false)

    // Authorization refusals leave durable state and audit bytes unchanged.
    const statePath = harness.tower.paths.state
    const rawState = fs.readFileSync(statePath, 'utf8')
    const activityPath = harness.tower.paths.activity
    const rawActivity = fs.existsSync(activityPath) ? fs.readFileSync(activityPath, 'utf8') : ''
    for (const [label, expression, exec] of [
      ['worker takeover', `tower.agent.takeover({ missionId: 'M2', reason: 'worker must be refused' })`, workerExec],
      ['worker interrupt', `tower.agent.interrupt({ to: ${JSON.stringify(reviewerRow.name)}, reason: 'worker must be refused' })`, workerExec],
      ['reviewer ownership choice', `tower.agent.releaseOwnership({ attemptId: ${JSON.stringify(other.attempt.attemptId)}, reason: 'reviewer must be refused' })`, reviewerExec],
      ['worker hot edit', `tower.mission.hotEdit({ expectedRevision: 2, operations: [{ op: 'retitle', missionId: 'M2', title: 'forbidden' }] })`, workerExec],
    ]) {
      const refused = await facadeRejects(harness.tools, expression, exec)
      assert.equal(refused.ok, false, `${label} must be refused`)
      assert.match(String(refused.output), /not-authorized|not authorised|only an authorised|tower only|not-authorized/i, `${label}: ${refused.output}`)
    }
    assert.equal(fs.readFileSync(statePath, 'utf8'), rawState, 'authorization refusals leave state.json byte-identical')
    assert.equal(fs.existsSync(activityPath) ? fs.readFileSync(activityPath, 'utf8') : '', rawActivity, 'authorization refusals append no activity/audit row')
    await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: 'M2', role: 'worker', name: 'not-created' })})`, workerExec).catch(() => null)
    assert.equal(fs.readFileSync(statePath, 'utf8'), rawState, 'refused worker spawn leaves state.json byte-identical')

    const finalState = await harness.tower.load({ persist: false })
    assert.doesNotThrow(() => validateState(structuredClone(finalState)))
  })
})

test('#454 privacy boundary: credential-like reasons are redacted in ledgers/state; raw prompts/reports/tool output/transcript sentinels never enter ledgers, views, doctor or activity', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    const clock = installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-privacy-454', 'operator-agent-privacy-454')
    await planMissions(harness, [{ title: 'Privacy boundary node', scope: ['src/a.js'], tasks: ['a'], context: 'plan input metadata only' }])

    const CREDENTIAL = 'ghp_CREDENTIALSENTINEL454abcdefghijklmnop'
    const BEARER_SECRET = 'sk-BEARERSENTINEL454abcdefgh'
    const RAW_PROMPT = 'RAW_RENDERED_PROMPT_SENTINEL_454'
    const RAW_TOOL_OUTPUT = 'RAW_TOOL_OUTPUT_BODY_SENTINEL_454'
    const RAW_TRANSCRIPT = 'RAW_TRANSCRIPT_MESSAGE_SENTINEL_454'
    const RAW_REASONING = 'RAW_HIDDEN_REASONING_SENTINEL_454'
    const RAW_REPORT = `REPORT-SENTINEL-454 ${RAW_PROMPT} ${RAW_TOOL_OUTPUT} ${RAW_TRANSCRIPT} ${RAW_REASONING} ${CREDENTIAL}`

    // Operator acquire reason contains credential-shaped text; it is bounded
    // and sanitized before entering the durable acquire action.
    const spawned = await spawnManual(harness, {
      missionId: 'M1',
      hold: true,
      exec: operatorExec,
      reason: `manual acquire narrative ${CREDENTIAL} Authorization: Bearer ${BEARER_SECRET}`,
    })
    assert.equal(spawned.spawned.ok, true)
    let state = await harness.tower.load({ persist: false })
    assert.equal(JSON.stringify(state).includes(CREDENTIAL), false, 'credential sentinel never reaches serialized state')
    assert.equal(JSON.stringify(state).includes(BEARER_SECRET), false, 'bearer sentinel never reaches serialized state')
    const storedAcquire = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId).ownershipHistory[0]
    assert.match(storedAcquire.reason, /manual acquire narrative/)
    assert.match(storedAcquire.reason, /\[redacted\]/)
    assert.equal(storedAcquire.reason.length <= 400, true)

    // Raw worker report (raw output/prompt/transcript/reasoning markers) goes
    // to the existing mission completion store; the ledger keeps only bounded
    // outcome metadata.
    await commitWork(harness, 'M1')
    await markTaskDone(harness, 'M1', spawned.workerExec, 'a')
    const completed = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: RAW_REPORT, async: false })})`, spawned.workerExec)
    assert.equal(completed.ok, true, completed.output)
    state = await harness.tower.load({ persist: false })
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.ok(String(mission.completionReport?.report ?? '').includes('REPORT-SENTINEL-454'), 'source raw completion store actually holds the report sentinel (non-vacuous)')
    assert.equal(fs.readFileSync(harness.tower.paths.state, 'utf8').includes('REPORT-SENTINEL-454'), true, 'existing raw completion store is unchanged and still the only copy')

    // Raw send/tool-output-like message content also lives only in message store.
    const sent = await callFacade(harness.tools, `tower.agent.send(${JSON.stringify({ to: spawned.row.name, subject: 'raw', body: `${RAW_TOOL_OUTPUT} ${RAW_TRANSCRIPT}` })})`, operatorExec).catch(() => null)
    void sent

    const planJson = JSON.stringify(state.plan)
    for (const sentinel of [CREDENTIAL, BEARER_SECRET, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING]) {
      assert.equal(planJson.includes(sentinel), false, `durable plan ledgers contain ${sentinel}`)
    }
    assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').includes('REPORT-SENTINEL-454'), false, 'activity never contains raw report sentinel')
    assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').includes(CREDENTIAL), false, 'activity never contains credential sentinel')

    const workerExec = spawned.workerExec
    const workerView = await callFacade(harness.tools, `tower.mission.planDag(${JSON.stringify({ limit: 5, attemptLimit: 10, includeGraph: false })})`, workerExec)
    const operatorView = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    const doctor = await doctorRow(harness, operatorExec)
    const rendered = JSON.stringify({ operatorView, doctor })
    for (const sentinel of [CREDENTIAL, BEARER_SECRET, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-454']) {
      assert.equal(JSON.stringify(workerView).includes(sentinel), false, `worker built views contain ${sentinel}`)
      assert.equal(rendered.includes(sentinel), false, `operator audit/doctor output contains ${sentinel}`)
    }
    assert.equal(JSON.stringify(state.plan).includes('REPORT-SENTINEL-454'), false)
    const serializedLedger = JSON.stringify({
      revisionLog: state.plan.revisionLog,
      attemptLog: state.plan.attemptLog,
      evidenceLog: state.plan.evidenceLog,
    })
    for (const sentinel of [CREDENTIAL, BEARER_SECRET, RAW_PROMPT, RAW_TOOL_OUTPUT, RAW_TRANSCRIPT, RAW_REASONING, 'REPORT-SENTINEL-454']) {
      assert.equal(serializedLedger.includes(sentinel), false, `serialized durable ledgers contain ${sentinel}`)
    }
  })

  // A second scenario keeps the node live to fence + quarantine a late raw report.
  await withHarness(REVIEW_CONFIG, async (harness) => {
    const clock = installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-privacy-fence-454', 'operator-agent-privacy-fence-454')
    await planMissions(harness, [{ title: 'Privacy fenced node', scope: ['src/a.js'], tasks: ['a'] }])
    const CREDENTIAL = 'ghp_FENCECREDENTIALSENTINEL454abcdefghijklmnop'
    const RAW_LATE = 'RAW_LATE_PROMPT_TRANSCRIPT_TOOL_SENTINEL_454'
    const spawned = await spawnManual(harness, { missionId: 'M1', hold: true, exec: operatorExec, reason: `fence narrative ${CREDENTIAL}` })
    await commitWork(harness, 'M1')
    const fenced = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: spawned.row.name, reason: `operator stop narrative ${CREDENTIAL}` })})`, operatorExec)
    assert.equal(fenced.ok, true, fenced.output)
    let state = await harness.tower.load({ persist: false })
    let attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId)
    assert.match(attempt.fence.reason, /operator stop narrative/)
    assert.equal(attempt.fence.reason.includes(CREDENTIAL), false)
    assert.equal(attempt.fence.reason.includes('[redacted]'), true)
    assert.equal(JSON.stringify(state).includes(CREDENTIAL), false)
    assert.equal(state.roster.find((row) => row.agentId === spawned.row.agentId).outcome.includes('operator stop narrative'), false, 'derived roster row does not copy operator reason')
    assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').includes('operator stop narrative'), false, 'activity does not copy operator reason')
    assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').includes(CREDENTIAL), false)

    harness.subagents.setActivity(spawned.row.agentId, 'inactive')
    clock.advance(1000)
    const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: spawned.attempt.attemptId })})`, operatorExec)
    assert.equal(confirmed.ok, true, confirmed.output)
    const late = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: RAW_LATE, async: false })})`, spawned.workerExec)
    assert.equal(late.ok, false)
    state = await harness.tower.load({ persist: false })
    attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId)
    assert.ok(attempt.quarantine.some((record) => record.kind === 'late-completion'), JSON.stringify(attempt.quarantine))
    assert.equal(JSON.stringify(attempt.quarantine).includes(RAW_LATE), false)
    const operatorView = await operatorAuditView(harness, { includeGraph: false, auditOffset: 0, auditLimit: 10 }, operatorExec)
    const doctor = await doctorRow(harness, operatorExec)
    const rendered = JSON.stringify({ operatorView, doctor })
    for (const sentinel of [CREDENTIAL, RAW_LATE]) {
      assert.equal(JSON.stringify(state.plan).includes(sentinel), false, `durable plan state contains ${sentinel}`)
      assert.equal(JSON.stringify(operatorView).includes(sentinel), false, `operator audit view contains ${sentinel}`)
      assert.equal(rendered.includes(sentinel), false, `doctor/operator output contains ${sentinel}`)
      assert.equal(fs.readFileSync(harness.tower.paths.activity, 'utf8').includes(sentinel), false, `activity contains ${sentinel}`)
    }
    const entry = operatorView.ownershipAudit.entries.find((item) => item.attemptId === attempt.attemptId)
    assert.equal(entry.confirmedStopped, true)
    assert.ok(entry.quarantine.some((record) => record.kind === 'late-completion'))
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  })
})


test('#454 privacy boundary: credential-shaped hot-edit notes, pause reasons and resume notes are sanitized before storage or activity', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    const clock = installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-narrative-privacy-454', 'operator-agent-narrative-privacy-454')
    await planMissions(harness, [{ title: 'Narrative privacy node', scope: ['src/a.js'], tasks: ['a'] }])
    const EDIT_SECRET = 'ghp_EDITNOTESENTINEL454abcdefghijklmnop'
    const PAUSE_SECRET = 'sk-PAUSEREASONSENTINEL454abcdefgh'
    const RESUME_SECRET = 'ghp_RESUMENOTESENTINEL454abcdefghijklmnop'
    const before = await harness.tower.load({ persist: false })

    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({
      expectedRevision: before.plan.revision,
      operations: [{ op: 'retitle', missionId: 'M1', title: 'Narrative privacy title' }],
      note: `operator edit note ${EDIT_SECRET}`,
    })})`, operatorExec)
    assert.equal(edited.ok, true, edited.output)
    clock.advance(1000)
    const paused = await callFacade(harness.tools, `tower.mission.pauseScheduler(${JSON.stringify({ reason: `pause narrative ${PAUSE_SECRET}` })})`, operatorExec)
    assert.equal(paused.ok, true, paused.output)
    const pausedState = await harness.tower.load({ persist: false })
    assert.match(pausedState.scheduler.workflow.pauseReason, /pause narrative/)
    assert.match(pausedState.scheduler.workflow.pauseReason, /\[redacted\]/)
    clock.advance(1000)
    const resumed = await callFacade(harness.tools, `tower.mission.resumeScheduler(${JSON.stringify({ note: `resume narrative ${RESUME_SECRET}` })})`, operatorExec)
    assert.equal(resumed.ok, true, resumed.output)

    const state = await harness.tower.load({ persist: false })
    const activity = fs.readFileSync(harness.tower.paths.activity, 'utf8')
    const serialized = JSON.stringify(state)
    for (const [secret, narrative] of [[EDIT_SECRET, 'operator edit note'], [PAUSE_SECRET, 'pause narrative'], [RESUME_SECRET, 'resume narrative']]) {
      assert.equal(serialized.includes(secret), false, `serialized state contains the ${narrative} credential sentinel`)
      assert.equal(activity.includes(secret), false, `activity contains the ${narrative} credential sentinel`)
    }
    assert.match(state.plan.revisionLog.at(-1).reason, /operator edit note/)
    assert.match(state.plan.revisionLog.at(-1).reason, /\[redacted\]/)
    assert.match(activity, /operator edit note[^\n]*\[redacted\]/)
    assert.match(activity, /scheduler paused: pause narrative[^\n]*\[redacted\]/)
    assert.match(activity, /scheduler resumed[^\n]*resume narrative[^\n]*\[redacted\]/)
    const dag = await callFacade(harness.tools, 'tower.mission.planDag({ includeGraph: false })', operatorExec)
    assert.equal(dag.plan.revision, 2, JSON.stringify(dag))
    for (const secret of [EDIT_SECRET, PAUSE_SECRET, RESUME_SECRET]) assert.equal(JSON.stringify(dag).includes(secret), false, 'operator planDag view never contains narrative credential sentinels')
  })
})

test('#454 R501: a quiet plan-bound interrupt stores only neutral wording in roster state and activity', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-quiet-interrupt-454', 'operator-agent-quiet-interrupt-454')
    await planMissions(harness, [{ title: 'Quiet interrupt privacy node', scope: ['src/a.js'], tasks: ['a'] }])
    const spawned = await spawnManual(harness, { missionId: 'M1', hold: true, exec: operatorExec })
    await commitWork(harness, 'M1')
    // An empty catalog is a non-authoritative read, so the stop is only quiet.
    harness.subagents.setCatalog([])
    const secret = 'ghp_QUIETLEAKSENTINEL501abcdefghijklmnop'
    const narrative = `operator stop narrative ${secret}`
    const quiet = await callFacade(harness.tools, `(async () => { const result = await tower.agent.interrupt(${JSON.stringify({ to: spawned.row.name, reason: narrative })}); return { ok: result.ok, requested: result.fields.requested, interrupted: result.fields.interrupted, verdict: result.fields.liveness && result.fields.liveness.verdict, entryReason: result.fields.entry && result.fields.entry.turnInterruptReason, resultHasSecret: JSON.stringify(result).includes(${JSON.stringify(secret)}) } })()`, operatorExec)
    assert.equal(quiet.ok, true, JSON.stringify(quiet))
    assert.equal(quiet.requested, true, JSON.stringify(quiet))
    assert.equal(quiet.interrupted, false)
    assert.equal(quiet.verdict, 'quiet')
    const neutral = 'plan attempt stop recorded in the durable ownership audit'
    assert.equal(quiet.entryReason, neutral, 'the receipt echoes only neutral wording')
    assert.equal(quiet.resultHasSecret, false, 'the receipt never echoes the raw narrative')
    const state = await harness.tower.load({ persist: false })
    const row = state.roster.find((entry) => entry.agentId === spawned.row.agentId)
    assert.equal(row.turnInterruptReason, neutral)
    assert.equal(JSON.stringify(state).includes(secret), false, 'raw narrative never reaches serialized state')
    const activity = fs.readFileSync(harness.tower.paths.activity, 'utf8')
    assert.equal(activity.includes(secret), false, 'activity never contains the credential sentinel')
    assert.equal(activity.includes('operator stop narrative'), false, 'activity never copies the operator narrative')
    assert.match(activity, /plan attempt stop recorded in the durable ownership audit/)
  })
})

test('#454 R501: tower_send interrupt:true does not copy its message-derived reason into roster state or activity', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-send-interrupt-454', 'operator-agent-send-interrupt-454')
    await planMissions(harness, [{ title: 'Send interrupt privacy node', scope: ['src/a.js'], tasks: ['a'] }])
    const spawned = await spawnManual(harness, { missionId: 'M1', hold: true, exec: operatorExec })
    await commitWork(harness, 'M1')
    harness.subagents.setCatalog([])
    const secret = 'ghp_SENDINTERRUPTLEAK501abcdefghijklmnop'
    const subject = `send narrative ${secret}`
    // The public facade calls it preempt; it maps to tower_send({interrupt:true}).
    const sent = await callFacade(harness.tools, `(async () => { const result = await tower.agent.send(${JSON.stringify({ to: spawned.row.name, subject, body: 'continue the work', preempt: true })}); return { subject: result.fields.message && result.fields.message.subject, deliveries: result.fields.deliveries } })()`, operatorExec)
    assert.equal(sent.subject, subject, 'the inbox message keeps the operator subject')
    assert.equal(sent.deliveries.length, 1, JSON.stringify(sent))
    assert.equal(sent.deliveries[0].interrupted, true, JSON.stringify(sent))
    const state = await harness.tower.load({ persist: false })
    const row = state.roster.find((entry) => entry.agentId === spawned.row.agentId)
    assert.equal(row.turnInterruptReason, 'plan attempt stop recorded in the durable ownership audit')
    const activity = fs.readFileSync(harness.tower.paths.activity, 'utf8')
    // The ordinary message activity already records the inbox subject; the
    // interrupt row itself must not copy that subject into its reason.
    const interruptRows = activity.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'roster' && String(entry.text).includes('turn interrupted'))
    assert.equal(interruptRows.length, 1, 'the interrupt wrote one non-vacuous roster activity row')
    assert.equal(interruptRows[0].text.includes(secret), false, 'the interrupt activity never contains the subject credential sentinel')
    assert.equal(interruptRows[0].text.includes('send narrative'), false, 'the interrupt activity never copies the message-derived reason')
    assert.match(interruptRows[0].text, /plan attempt stop recorded in the durable ownership audit/)
  })
})

test('#454 R502: a quiet interrupt on an un-stamped runtime-bound row keeps request evidence and roster state neutral', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-quiet-runtime-454', 'operator-agent-quiet-runtime-454')
    await planMissions(harness, [{ title: 'Quiet runtime-bound privacy node', scope: ['src/a.js'], tasks: ['a'] }])
    const spawned = await spawnManual(harness, { missionId: 'M1', hold: true, exec: operatorExec })
    const agentId = spawned.row.agentId
    await editState(harness.tower, (state) => {
      const row = state.roster.find((entry) => entry.agentId === agentId)
      delete row.planAttemptId
    })
    const unbound = await harness.tower.load({ persist: false })
    assert.equal(unbound.roster.find((entry) => entry.agentId === agentId).planAttemptId, undefined)
    assert.equal(unbound.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId).runtimeRefs.agentId, agentId)
    await commitWork(harness, 'M1')
    harness.subagents.setCatalog([])
    const secret = 'ghp_RUNTIMEQUIETLEAK502abcdefghijklmnop'
    const narrative = `un-stamped quiet narrative ${secret}`
    const quiet = await callFacade(harness.tools, `(async () => { const result = await tower.agent.interrupt(${JSON.stringify({ to: spawned.row.name, reason: narrative })}); return { ok: result.ok, requested: result.fields.requested, interrupted: result.fields.interrupted, fenced: result.fields.fenced, verdict: result.fields.liveness && result.fields.liveness.verdict, entryReason: result.fields.entry && result.fields.entry.turnInterruptReason, resultHasSecret: JSON.stringify(result).includes(${JSON.stringify(secret)}) } })()`, operatorExec)
    assert.equal(quiet.ok, true, JSON.stringify(quiet))
    assert.equal(quiet.requested, true, JSON.stringify(quiet))
    assert.equal(quiet.interrupted, false)
    assert.equal(quiet.fenced, true, 'the durable fence runs before the request evidence and roster write')
    assert.equal(quiet.verdict, 'quiet')
    const neutral = 'plan attempt stop recorded in the durable ownership audit'
    assert.equal(quiet.entryReason, neutral, 'the receipt echoes only neutral wording')
    assert.equal(quiet.resultHasSecret, false)
    const state = await harness.tower.load({ persist: false })
    const row = state.roster.find((entry) => entry.agentId === agentId)
    assert.equal(row.planAttemptId, undefined, 'the row stays the un-stamped runtime-identified shape')
    assert.equal(state.plan.attemptLog.find((entry) => entry.attemptId === spawned.attempt.attemptId).state, 'fenced')
    assert.equal(row.turnInterruptReason, neutral)
    assert.equal(JSON.stringify(state).includes(secret), false)
    const activity = fs.readFileSync(harness.tower.paths.activity, 'utf8')
    assert.equal(activity.includes(secret), false)
    assert.equal(activity.includes('un-stamped quiet narrative'), false)
    const requested = activity.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'interrupt.requested')
    assert.equal(requested.length, 1)
    assert.equal(requested[0].reason, neutral)
    assert.equal(requested[0].actor, null)
    assert.equal(String(requested[0].text).includes(secret), false)
  })
})

test('#454 R502: a running interrupt on an un-stamped runtime-bound row never stores the operator narrative as terminal outcome', async () => {
  await withHarness(REVIEW_CONFIG, async (harness) => {
    installClock(harness)
    const { operatorExec } = await addOperator(harness, 'operator-running-runtime-454', 'operator-agent-running-runtime-454')
    await planMissions(harness, [{ title: 'Running runtime-bound privacy node', scope: ['src/a.js'], tasks: ['a'] }])
    const spawned = await spawnManual(harness, { missionId: 'M1', hold: true, exec: operatorExec })
    const agentId = spawned.row.agentId
    await editState(harness.tower, (state) => {
      const row = state.roster.find((entry) => entry.agentId === agentId)
      delete row.planAttemptId
    })
    await commitWork(harness, 'M1')
    harness.subagents.setActivity(agentId, 'running')
    const secret = 'ghp_RUNTIMETERMINALLEAK502abcdefghijklmnop'
    const narrative = `un-stamped terminal narrative ${secret}`
    const stopped = await callFacade(harness.tools, `(async () => { const result = await tower.agent.interrupt(${JSON.stringify({ to: spawned.row.name, reason: narrative })}); return { ok: result.ok, requested: result.fields.requested, interrupted: result.fields.interrupted, fenced: result.fields.fenced, entryOutcome: result.fields.entry && result.fields.entry.outcome, entryReason: result.fields.entry && result.fields.entry.turnInterruptReason, resultHasSecret: JSON.stringify(result).includes(${JSON.stringify(secret)}) } })()`, operatorExec)
    assert.equal(stopped.ok, true, JSON.stringify(stopped))
    assert.equal(stopped.fenced, true, 'the durable fence still ran first')
    const neutral = 'plan attempt stop recorded in the durable ownership audit'
    assert.equal(stopped.entryOutcome, neutral, 'the terminal receipt carries only neutral wording')
    assert.equal(stopped.resultHasSecret, false)
    const state = await harness.tower.load({ persist: false })
    const row = state.roster.find((entry) => entry.agentId === agentId)
    assert.equal(row.planAttemptId, undefined, 'the row stays the un-stamped runtime-identified shape')
    assert.equal(row.state, 'interrupted')
    assert.equal(row.outcome, neutral, 'terminal roster outcome is neutral')
    assert.equal(row.turnInterruptReason, undefined, 'the terminal interrupt writes an outcome, not a turn-stop reason')
    assert.equal(JSON.stringify(state).includes(secret), false)
    const activity = fs.readFileSync(harness.tower.paths.activity, 'utf8')
    assert.equal(activity.includes(secret), false)
    assert.equal(activity.includes('un-stamped terminal narrative'), false)
    const requested = activity.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'interrupt.requested')
    assert.equal(requested.length, 1)
    assert.equal(requested[0].reason, neutral)
    assert.equal(requested[0].actor, null)
    const terminalRows = activity.trim().split('\n').map((line) => JSON.parse(line)).filter((entry) => entry.type === 'spawn' && String(entry.text).includes(' interrupted:'))
    assert.equal(terminalRows.length, 1)
    assert.equal(String(terminalRows[0].text).includes(secret), false)
    assert.match(terminalRows[0].text, new RegExp(neutral))
  })
})
