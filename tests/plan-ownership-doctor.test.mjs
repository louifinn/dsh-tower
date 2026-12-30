// M373 / #454: doctor discrepancy reporting for derived plan ownership
// projections vs durable authority. Read-only: never writes, reconciles,
// fabricates an owner or blocks ownership truth.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-plan-ownership-doctor-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, script, git, waitFor } = await import('./helpers/manual-ownership-harness.mjs')
const { runtimeState } = await import('../host/tool-runtime.js')
const { validateState } = await import('../domain/state.js')
const { planOwnershipDiscrepancies } = await import('../domain/plan/discrepancies.js')
const { planOwnershipCheck, PLAN_OWNERSHIP_CHECK_ID } = await import('../host/doctor-plan-ownership.js')
const { planOwnershipAudit } = await import('../domain/plan/audit.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 4 } }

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

function installClock(harness) {
  let current = Date.now() + 10_000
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

async function spawnManual(harness, { missionId, hold = true, reason = 'doctor fixture manual attempt' } = {}) {
  harness.subagents.setHold(hold)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId, reason })})`, harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  const row = state.roster.find((entry) => entry.planAttemptId === attempt.attemptId && entry.role === 'worker')
  assert.ok(attempt && row)
  return { spawned, attempt, row, workerExec: execForAgent(harness, row.agentId) }
}

async function commitWork(harness, missionId = 'M1') {
  const state = await harness.tower.load({ persist: false })
  const worktree = state.missions.find((mission) => mission.id === missionId).worktree
  fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 9\n')
  git(worktree.path, ['add', 'src/a.js'])
  git(worktree.path, ['commit', '-m', `#454 doctor work for ${missionId}`])
}

async function doctorReport(harness) {
  const code = [
    'const report = await tower.repo.doctor({ checks: true })',
    'inspect(JSON.stringify({ ok: report.ok, budgetExceeded: report.budgetExceeded === true, row: report.checks.find((item) => item.id === "plan-ownership") ?? null, ids: report.checks.map((item) => item.id) }))',
    'return true',
  ].join('\n')
  const result = await script(harness.tools, code, harness.exec)
  assert.equal(result.ok, true, result.output)
  return JSON.parse(result.output.trim().split('\n')[0])
}

function fileBytes(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
}

test('#454 doctor plan-ownership passes on a clean authoritative terminal lifecycle and leaves non-plan doctor output unchanged', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    // Non-plan repository: no plan slice exists, so the new row is absent and
    // every existing doctor surface still works.
    const before = await doctorReport(harness)
    assert.equal(before.row, null, 'non-plan doctor has no plan-ownership row')
    assert.ok(before.ids.includes('state'))
    assert.ok(before.ids.includes('archive'))
    assert.equal(before.budgetExceeded, false)

    await planMissions(harness, [{ title: 'Clean doctor node', scope: ['src/a.js'], tasks: ['a'] }])
    const spawned = await spawnManual(harness, { missionId: 'M1', hold: true })
    await commitWork(harness, 'M1')
    const task = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', spawned.workerExec)
    assert.equal(task.ok, true, task.output)
    const completed = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'clean work', async: false })})`, spawned.workerExec)
    assert.equal(completed.ok, true, completed.output)
    void clock
    // Reconcile the derived operational/roster projections the way the Host
    // observer does after child settlement; the durable authority is already
    // terminal completed. This is the clean agreement fixture for doctor.
    await editState(harness.tower, (draft, now) => {
      const op = draft.attempts.find((row) => row.planAttemptId === spawned.attempt.attemptId)
      op.state = 'ended'
      op.endedAt = now
      op.cause = 'report'
      const rosterRow = draft.roster.find((row) => row.planAttemptId === spawned.attempt.attemptId)
      rosterRow.state = 'inactive'
    })
    const statePath = harness.tower.paths.state
    const activityPath = harness.tower.paths.activity
    const stateBefore = fileBytes(statePath)
    const activityBefore = fileBytes(activityPath)
    const report = await doctorReport(harness)
    assert.ok(report.row, 'plan with a durable attempt ledger gets a plan-ownership row')
    assert.equal(report.row.id, PLAN_OWNERSHIP_CHECK_ID)
    assert.equal(report.row.status, 'pass', JSON.stringify(report.row))
    assert.match(report.row.detail, /durable ownership agrees/)
    assert.match(report.row.detail, /1 attempt\(s\)/)
    assert.equal(fileBytes(statePath), stateBefore, 'passing doctor read leaves state bytes unchanged')
    assert.equal(fileBytes(activityPath), activityBefore, 'doctor appends no activity row')
    assert.equal(report.ok, before.ok || report.ok, 'advisory row never fails health')
  })
})

test('#454 doctor reports injected roster/activity/mission discrepancies and stale/unconfirmed observations with exact facts, without repair or fabricated ownership', async () => {
  await withHarness(CONFIG, async (harness) => {
    const clock = installClock(harness)
    await planMissions(harness, [
      { title: 'Terminal node', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Active stale observation node', scope: ['src/b.js'], tasks: ['b'] },
      { title: 'Fenced unconfirmed node', scope: ['src/a.js'], tasks: ['a2'] },
      { title: 'Active unknown observation node', scope: ['src/b.js'], tasks: ['b2'] },
    ])
    // M1 ends cleanly terminal completed (also frees a worker slot).
    const terminal = await spawnManual(harness, { missionId: 'M1', hold: true })
    await commitWork(harness, 'M1')
    const task = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', terminal.workerExec)
    assert.equal(task.ok, true, task.output)
    const completed = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'doctor clean completion', async: false })})`, terminal.workerExec)
    assert.equal(completed.ok, true, completed.output)
    const activeStale = await spawnManual(harness, { missionId: 'M2', hold: true })
    const fenced = await spawnManual(harness, { missionId: 'M3', hold: true })
    const activeUnknown = await spawnManual(harness, { missionId: 'M4', hold: true })
    const stopped = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: fenced.row.name, reason: 'doctor fence leaves no confirmed stop' })})`, harness.exec)
    assert.equal(stopped.ok, true, stopped.output)

    let state = await harness.tower.load({ persist: false })
    const terminalAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === terminal.attempt.attemptId)
    assert.equal(terminalAttempt.state, 'terminal')
    assert.equal(terminalAttempt.terminalOutcome, 'completed')
    const fencedAttempt = state.plan.attemptLog.find((entry) => entry.attemptId === fenced.attempt.attemptId)
    assert.equal(fencedAttempt.state, 'fenced')
    assert.equal(fencedAttempt.confirmedStop, undefined)
    const staleAt = clock.now() - 65_000

    // Inject derived projection disagreements only; durable authority is untouched.
    await editState(harness.tower, (draft, now) => {
      // 1. Roster row for terminal attempt claims live.
      const terminalRow = draft.roster.find((row) => row.planAttemptId === terminalAttempt.attemptId)
      terminalRow.state = 'active'
      // 2. Roster row for fenced attempt claims live too.
      const fencedRow = draft.roster.find((row) => row.planAttemptId === fencedAttempt.attemptId)
      fencedRow.state = 'active'
      // 3. Extra roster row stamped for an attempt that does not exist.
      draft.roster.push({ name: 'ghost-stamped-454', role: 'worker', agentId: 'ghost-agent-stamped-454', missionId: 'M3', parentSessionId: 'owner-1', state: 'reserved', planAttemptId: 'plan-attempt-999-M3-worker', lastEvent: 'reserved' })
      // 4. Extra live roster row on a plan node with no durable attempt (M5 planned below
      // is represented by removing M4's? Instead add a fresh planned node id M5 in plan).
      // Simpler: an unregistered live worker on M4 is not the durable attempt (same
      // mission/role/agent mismatch), so it claims live without durable owner.
      draft.roster.push({ name: 'ghost-live-454', role: 'worker', agentId: 'ghost-agent-live-454', missionId: 'M2', parentSessionId: 'owner-1', state: 'active', lastEvent: 'spawned' })
      // 5. Operational attempt row for terminal attempt claims still open.
      const terminalOp = draft.attempts.find((row) => row.planAttemptId === terminalAttempt.attemptId)
      assert.ok(terminalOp, 'terminal attempt has an operational projection row')
      terminalOp.state = 'started'
      terminalOp.endedAt = null
      // 6. Derived scheduler running/attempts rows claim terminal attempt active.
      draft.scheduler.running.push({ missionId: 'M1', role: 'worker', actionId: terminalAttempt.actionId, attemptId: terminalAttempt.actionId, planAttemptId: terminalAttempt.attemptId, startedAt: now, planRevision: 1, phase: 'running' })
      draft.scheduler.attempts.push({ attemptId: terminalAttempt.actionId, missionId: 'M1', role: 'worker', state: 'started', createdAt: now, planRevision: 1, planAttemptId: terminalAttempt.attemptId })
      // 7. Derived mission status says completed while durable attempt is fenced.
      draft.missions.find((mission) => mission.id === 'M3').status = 'completed'
      // 8. Active attempt M2 has a recorded live observation older than the freshness window.
      draft.plan.attemptLog.find((attempt) => attempt.attemptId === activeStale.attempt.attemptId).recovery = {
        outcome: 'live', reason: 'catalog-activity-running', source: 'host.subagent-catalog.listDescendants', observedAt: staleAt, recordedAt: staleAt,
      }
      // 9. Active attempt M4 reports explicit unknown liveness from its observation.
      draft.plan.attemptLog.find((attempt) => attempt.attemptId === activeUnknown.attempt.attemptId).recovery = {
        outcome: 'unknown', reason: 'catalog-unavailable', source: 'host.subagent-catalog.listDescendants', observedAt: now - 1000, recordedAt: now - 1000,
      }
    })

    const statePath = harness.tower.paths.state
    const activityPath = harness.tower.paths.activity
    const beforeState = await harness.tower.load({ persist: false })
    const beforeBytes = fileBytes(statePath)
    const beforeActivity = fileBytes(activityPath)
    const beforeAttemptLog = JSON.stringify(beforeState.plan.attemptLog)
    const beforeRoster = JSON.stringify(beforeState.roster)
    const beforeScheduler = JSON.stringify(beforeState.scheduler)
    const beforeMissions = JSON.stringify(beforeState.missions.map((mission) => [mission.id, mission.status]))

    const report = await doctorReport(harness)
    assert.ok(report.row, 'plan-ownership row exists')
    assert.equal(report.row.id, PLAN_OWNERSHIP_CHECK_ID)
    assert.equal(report.row.status, 'warn', 'discrepancies are actionable warnings, never fail/blocking')
    const detail = report.row.detail
    assert.ok(detail.length <= 2800, `detail stays bounded (${detail.length})`)
    assert.match(detail, new RegExp(`roster .* state=active claims live but durable attempt ${terminalAttempt.attemptId} is terminal outcome=completed`))
    assert.match(detail, new RegExp(`durable attempt ${fencedAttempt.attemptId} is fenced \\(terminating-unconfirmed\\)`))
    assert.match(detail, /roster ghost-live-454 state=active on plan node M2 claims live with no durable attempt/)
    assert.match(detail, /planAttemptId=plan-attempt-999-M3-worker/)
    assert.match(detail, new RegExp(`operational attempt .* claims open but durable attempt ${terminalAttempt.attemptId} is terminal`))
    assert.match(detail, /scheduler\.running .* claims active but durable attempt .* is terminal/)
    assert.match(detail, /scheduler\.attempts .* claims live but durable attempt .* is terminal/)
    assert.match(detail, /mission M3 status=completed conflicts with durable attempt .* still fenced \(terminating-unconfirmed\)/)
    assert.match(detail, new RegExp(`durable active attempt ${activeStale.attempt.attemptId}.*observation is stale`))
    assert.match(detail, new RegExp(`durable active attempt ${activeUnknown.attempt.attemptId}.*outcome=unknown.*liveness unknown/unconfirmed, not healthy or dead`))
    assert.match(detail, new RegExp(`durable fenced attempt ${fencedAttempt.attemptId}.*no confirmed stop`))
    assert.match(detail, /unknown\/unconfirmed/)
    assert.match(String(report.row.action), /read-only diagnostic: nothing was repaired/)
    assert.match(String(report.row.action), /mission\.planDag/)

    // Doctor is deterministic for the same state/clock and never mutates bytes,
    // repairs a derived row, changes ownership or fabricates an owner.
    const second = await doctorReport(harness)
    assert.deepEqual(second.row, report.row)
    assert.equal(fileBytes(statePath), beforeBytes, 'doctor leaves state.json byte-identical')
    assert.equal(fileBytes(activityPath), beforeActivity, 'doctor appends no activity/audit row')
    const afterState = await harness.tower.load({ persist: false })
    assert.equal(JSON.stringify(afterState.plan.attemptLog), beforeAttemptLog, 'doctor never edits/fabricates the attempt ledger')
    assert.equal(JSON.stringify(afterState.roster), beforeRoster, 'derived roster discrepancies are reported, not auto-repaired')
    assert.equal(JSON.stringify(afterState.scheduler), beforeScheduler, 'derived scheduler activity is reported, not auto-repaired')
    assert.equal(JSON.stringify(afterState.missions.map((mission) => [mission.id, mission.status])), beforeMissions, 'doctor never changes mission status')
    assert.equal(afterState.plan.attemptLog.some((attempt) => /ghost/.test(String(attempt.attemptId))), false, 'no owner/attempt fabricated from ghost derived rows')

    // The underlying domain derivation is pure even on a deep-frozen snapshot.
    const frozen = JSON.parse(beforeBytes)
    deepFreeze(frozen)
    const derived = planOwnershipDiscrepancies(frozen, { now: clock.now() })
    assert.equal(derived.available, true)
    assert.ok(derived.ok === false)
    assert.ok(derived.discrepancies.some((fact) => fact.id === 'derived-roster-claims-live-for-terminal'))
    assert.ok(derived.observations.some((fact) => fact.id === 'active-live-observation-stale' && fact.freshness === 'stale'))
    assert.ok(derived.observations.some((fact) => fact.id === 'fenced-stop-unconfirmed'))
  })
})

test('#454 legacy plan without an authoritative attempt ledger is reported as unknown-provenance, never healthy or fabricated', () => {
  const legacy = {
    revision: 3,
    plan: {
      revision: 2,
      graph: { nodes: [{ id: 'M1' }], edges: [] },
      reviews: [],
    },
    missions: [{ id: 'M1', status: 'active', kind: 'build' }],
    roster: [{ name: 'legacy-worker', role: 'worker', agentId: 'legacy-agent', missionId: 'M1', state: 'active' }],
    scheduler: { running: [{ missionId: 'M1', role: 'worker', actionId: 'legacy-action', phase: 'running' }] },
  }
  deepFreeze(legacy)
  const before = JSON.stringify(legacy)
  const report = planOwnershipDiscrepancies(legacy, { now: 1000 })
  assert.equal(report.available, false)
  assert.equal(report.legacy, true)
  assert.equal(report.discrepancies.length, 0)
  assert.deepEqual(report.observations.map((item) => item.id), ['legacy-unknown-provenance'])
  const row = planOwnershipCheck(legacy, { now: 1000 })
  assert.equal(row.id, 'plan-ownership')
  assert.equal(row.status, 'warn')
  assert.match(row.detail, /legacy \/ unknown-provenance/)
  assert.match(row.detail, /not verified healthy or dead/)
  assert.match(row.action, /resolveLegacy/)
  assert.equal(JSON.stringify(legacy), before, 'legacy records are never rewritten')
  // The operator audit stream also labels legacy absence truthfully and never
  // fabricates an attempt, owner, revision or digest for the node.
  const legacyAudit = planOwnershipAudit(legacy, { includeEntries: true, limit: 10, now: 1000 })
  assert.equal(legacyAudit.scope, 'operator')
  assert.equal(legacyAudit.authorityComplete, false)
  assert.equal(legacyAudit.legacy, true)
  assert.equal(legacyAudit.totalAttempts, 0)
  assert.equal(legacyAudit.entries.length, 1)
  assert.equal(legacyAudit.entries[0].kind, 'node')
  assert.equal(legacyAudit.entries[0].attemptId, null)
  assert.equal(legacyAudit.entries[0].owner, null)
  assert.equal(legacyAudit.entries[0].planRevision, null)
  assert.equal(legacyAudit.entries[0].inputDigest, null)
  assert.equal(JSON.stringify(legacy), before, 'audit read never rewrites legacy records')
  // No plan data at all keeps doctor output unchanged (no row).
  assert.equal(planOwnershipCheck({ missions: [], roster: [] }, { now: 1000 }), null)
})

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}
