// M372 / #453: complete cycle retention and archive continuity.
//
// Public facade + real temporary Git repositories. Authoritative fixtures are
// appended through the same pure domain authorities the scheduler/ownership
// paths use, then closed through the real scheduler tick and read back through
// a fresh Tower and the public mission.planDag facade after reopening.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-archive-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, execForAgent, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, workerRow, script, git } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { Tower } = await import('../host/tower.js')
const { registerComponent } = await import('../host/capability-registry.js')
const { appendScheduledPlanAttempt } = await import('../domain/plan/ownership.js')
const { appendPlanEvidence, currentPlanInputDigest } = await import('../domain/plan/evidence.js')
const { appendPlanAttemptQuarantineInState, fencePlanAttemptInState } = await import('../domain/plan/terminals.js')
const { settlePlanAttemptInState, linkPlanAttemptRuntimeInState } = await import('../domain/plan/attempts.js')
const { appendPlanRevision } = await import('../domain/plan/revisions.js')
const { syncPlanState } = await import('../domain/plan/state.js')
const { sweepArchive } = await import('../app/archive.js')
const { hotEditPlan } = await import('../app/plan-control.js')
const { planAuthorityCompleteness, buildPlanCycleArchiveDocument } = await import('../domain/plan/cycle.js')
const { hydrateClosedPlanForRead } = await import('../app/plan-cycle.js')
const { evaluateWorkerCompletionInState, evaluateReviewSubmissionInState, completionRequestDigest, reviewRequestDigest, recordPlanAttemptCancellationOutcome } = await import('../app/plan-terminals.js')
const { writePlanCycle } = await import('../adapters/archive.js')
const { beginAttempt, recordAttemptDeath, reconcileAttempts } = await import('../app/attempts.js')
const { releaseRosterReservation } = await import('../app/spawn.js')
const { reapStalledReservations, sweepRoster } = await import('../app/roster.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 4 } }
const OUTCOMES = ['completed', 'failed', 'interrupted', 'cancelled']
const EVIDENCE_KINDS = ['evidence-run', 'review-verdict', 'acceptance', 'merge-authorization', 'plan-review']

async function withHarness(fn, config = CONFIG) {
  const harness = await makeTransferHarness(config)
  // The real plugin mounts archive as the tower-archive component row; this
  // lightweight Host fixture mounts the same row explicitly (as archive.test).
  registerComponent('tower-archive')
  try {
    return await fn(harness)
  } finally {
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function cycleFile(tower, archiveId = 'plan-cycle-1') {
  return path.join(tower.paths.dir, 'archive', 'plan-cycles', `${archiveId}.json`)
}

function stateText(tower) {
  return fs.readFileSync(tower.paths.state, 'utf8')
}

const DAG_SUMMARY = [
  '({',
  ' plan:{cycle:v.plan.cycle},',
  ' planRevisions:{total:v.planRevisions.total,complete:v.planRevisions.complete,entries:v.planRevisions.entries.map((e)=>e.revision),truncated:v.planRevisions.truncated,unretainedEarlierRevisions:v.planRevisions.unretainedEarlierRevisions},',
  ' planAttempts:{total:v.planAttempts.total,attemptSeq:v.planAttempts.attemptSeq,entries:v.planAttempts.entries.map((e)=>e.attemptId),truncated:v.planAttempts.truncated,nextOffset:v.planAttempts.nextOffset},',
  ' planEvidence:{total:v.planEvidence.total,evidenceSeq:v.planEvidence.evidenceSeq,entries:v.planEvidence.entries.map((e)=>e.id)},',
  ' stopGates:Object.fromEntries(Object.entries(v.stopGates).map(([id,g])=>[id,{status:g.status,confirmed:g.confirmed,confirmedStop:g.confirmedStop}]))',
  '})',
].join('\n')

/**
 * Call the real public mission.planDag facade but inspect only a compact
 * projection so a complete multi-megabyte authority never overflows the
 * tower_script output budget.
 */
async function readDag(harness, input, projection = DAG_SUMMARY) {
  const result = await script(
    harness.tools,
    `const v = await tower.mission.planDag(${JSON.stringify(input)}); inspect(JSON.stringify(${projection})); return true`,
    harness.exec,
  )
  if (result.ok !== true) throw new Error(String(result.output ?? 'mission.planDag failed'))
  return JSON.parse(String(result.output).trim().split('\n')[0])
}

/**
 * Call one public facade expression through tower_script and return only a
 * small projection of its result, so full completion payloads never overflow
 * the script output budget.
 */
async function callProjected(harness, expression, exec, projection) {
  const result = await script(harness.tools, `const r = await ${expression}; inspect(JSON.stringify(${projection})); return true`, exec)
  if (result.ok !== true) throw new Error(String(result.output ?? 'projected facade call failed'))
  return JSON.parse(String(result.output).trim().split('\n')[0])
}

async function editState(tower, fn) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now()
    await fn(state, now)
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

async function spawnManual(harness, missionId) {
  harness.subagents.setHold(true)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId, reason: `manual retention fixture for ${missionId}` })})`, harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  const state = await harness.tower.load({ persist: false })
  const row = workerRow(state, missionId)
  const attempt = state.plan.attemptLog.find((entry) => entry.attemptId === spawned.fields.planAttemptId)
  assert.ok(row && attempt, 'manual spawn registered a durable attempt and roster row')
  return { row, attempt, workerExec: execForAgent(harness, row.agentId) }
}

async function fenceAndConfirm(harness, missionId) {
  const spawned = await spawnManual(harness, missionId)
  const interrupted = await callFacade(harness.tools, `tower.agent.interrupt(${JSON.stringify({ to: spawned.row.name, reason: `operator stop for ${missionId}` })})`, harness.exec)
  assert.equal(interrupted.ok, true, interrupted.output)
  assert.equal(interrupted.fields.fenced, true)
  harness.subagents.setActivity(spawned.row.agentId, 'inactive')
  const confirmed = await callFacade(harness.tools, `tower.agent.confirmStop(${JSON.stringify({ attemptId: spawned.attempt.attemptId })})`, harness.exec)
  assert.equal(confirmed.ok, true, confirmed.output)
  assert.equal(confirmed.fields.confirmed, true)
  return spawned
}

/**
 * Build a realistic authoritative cycle: real public plan/hotEdit revisions,
 * then bulk append-only revision/attempt/evidence/quarantine records, then two
 * real manual fenced + confirmed-stop attempts (one released by an explicit
 * operator return-for-retry choice, one still held as a confirmed stop).
 */
async function buildHistory(harness, options = {}) {
  const revisions = options.revisions ?? 110
  const attempts = options.attempts ?? 210
  const evidence = options.evidence ?? 130
  const terminalQuarantine = options.terminalQuarantine ?? 130
  const fencedQuarantine = options.fencedQuarantine ?? 105
  const missions = options.missions ?? [
    { title: 'Retention build M1', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Retention build M2', scope: ['src/b.js'], tasks: ['b'] },
  ]
  await planMissions(harness, missions)
  const realEdits = Math.min(2, Math.max(0, revisions - 1))
  for (let index = 0; index < realEdits; index += 1) {
    const expected = index + 1
    const edited = await callFacade(
      harness.tools,
      `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected, operations: [{ op: 'annotate', missionId: 'M1', note: `real public hot edit ${index + 1}` }] })})`,
      harness.exec,
    )
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, expected + 1)
  }

  let firstTerminalId = null
  let lastTerminalId = null
  await editState(harness.tower, async (state, now) => {
    const plan = state.plan
    const base = now
    while (plan.revision < revisions) {
      const next = plan.revision + 1
      plan.revision = next
      plan.editSeq = (plan.editSeq ?? 0) + 1
      plan.digest = ''
      syncPlanState(state, base + next)
      appendPlanRevision(state, {
        revision: next,
        previousRevision: next - 1,
        operations: [{ op: 'annotate', missionId: 'M1', note: `retained revision ${next}` }],
        actor: { name: 'cycle-archivist', role: 'tower' },
        at: base + next,
      })
    }
    for (let index = 1; index <= attempts; index += 1) {
      const at = base + 100 + index
      const minted = appendScheduledPlanAttempt(state, { actionId: `seed-action-${index}`, missionId: 'M1', role: 'worker', requestedAt: at }, at)
      assert.equal(minted.created, true)
      const outcome = OUTCOMES[(index - 1) % OUTCOMES.length]
      const settled = settlePlanAttemptInState(state, {
        attemptId: minted.attempt.attemptId,
        outcome,
        at: at + 1,
        detail: `seeded ${outcome} terminal attempt ${index}`,
        terminalActor: 'scheduler',
        terminalRole: 'worker',
        evidenceRefs: index === 1 ? Array.from({ length: 24 }, (_, refIndex) => `evidence:seed-1-${refIndex + 1}`) : [`evidence:seed-${index}`],
        ref: `seed:${index}`,
      })
      assert.equal(settled.status, 'terminalized')
      if (!firstTerminalId) firstTerminalId = minted.attempt.attemptId
      lastTerminalId = minted.attempt.attemptId
    }
    const inputDigest = currentPlanInputDigest(state)
    for (let index = 1; index <= evidence; index += 1) {
      const kind = EVIDENCE_KINDS[(index - 1) % EVIDENCE_KINDS.length]
      const common = { kind, at: base + 1000 + index, planRevision: plan.revision, inputDigest }
      if (kind === 'plan-review') {
        appendPlanEvidence(state, { ...common, verdict: 'pass', decidedBy: 'reviewer', reviewId: `plan-review-${index}`, round: (index % 3) + 1 })
      } else if (kind === 'review-verdict') {
        appendPlanEvidence(state, { ...common, missionId: 'M1', attemptId: lastTerminalId, reviewedCommit: 'c'.repeat(40), reviewId: `review-${index}`, status: 'clean', mergeVerdict: 'merge', round: 1 })
      } else if (kind === 'acceptance') {
        appendPlanEvidence(state, { ...common, missionId: 'M1', attemptId: lastTerminalId, reviewedCommit: 'd'.repeat(40) })
      } else if (kind === 'merge-authorization') {
        appendPlanEvidence(state, { ...common, missionId: 'M1', attemptId: lastTerminalId, reviewedCommit: 'e'.repeat(40), source: 'scheduler', actionId: `merge-${index}` })
      } else {
        appendPlanEvidence(state, { ...common, missionId: 'M1', attemptId: lastTerminalId, reviewedCommit: 'f'.repeat(40), runId: `run-${index}`, runKind: 'tests', ok: true, name: `check ${index}` })
      }
    }
    for (let index = 1; index <= terminalQuarantine; index += 1) {
      appendPlanAttemptQuarantineInState(state, firstTerminalId, {
        kind: 'late-completion',
        reportedOutcome: 'completed',
        at: base + 2000 + index,
        actor: `late-worker-${index}`,
        role: 'worker',
        ref: `late:${index}`,
        detail: `late completion record ${index}`,
      })
    }
  })

  const m1 = await fenceAndConfirm(harness, 'M1')
  const released = await callFacade(
    harness.tools,
    `tower.agent.returnForRetry(${JSON.stringify({ attemptId: m1.attempt.attemptId, reason: 'return fenced confirmed attempt for retention fixture', callRef: 'retention-choice-1' })})`,
    harness.exec,
  )
  assert.equal(released.ok, true, released.output)
  const m2 = await fenceAndConfirm(harness, 'M2')
  await editState(harness.tower, async (state, now) => {
    const base = now
    for (let index = 1; index <= fencedQuarantine; index += 1) {
      appendPlanAttemptQuarantineInState(state, m2.attempt.attemptId, {
        kind: 'late-failure',
        reportedOutcome: 'failed',
        at: base + index,
        actor: `fenced-late-worker-${index}`,
        role: 'worker',
        ref: `fenced-late:${index}`,
        detail: `fenced late failure record ${index}`,
      })
    }
  })

  const state = await harness.tower.load({ persist: false })
  const fencedAttempt = state.plan.attemptLog.find((attempt) => attempt.attemptId === m2.attempt.attemptId)
  const fencedQuarantineBase = fencedAttempt.quarantine.length - fencedQuarantine
  assert.ok(fencedQuarantineBase >= 0, 'fenced fixture quarantine base is consistent')
  return {
    preClose: state,
    ids: { firstTerminalId, lastTerminalId, m1AttemptId: m1.attempt.attemptId, m2AttemptId: m2.attempt.attemptId },
    expected: {
      revisions,
      attempts: attempts + 2,
      evidence,
      terminalQuarantine,
      fencedQuarantine,
      fencedQuarantineBase,
      fencedQuarantineRecords: fencedAttempt.quarantine.length,
    },
  }
}

async function closeCampaign(harness, now) {
  await editState(harness.tower, (state, at) => {
    for (const mission of state.missions) {
      if (mission.id !== 'M1' && mission.id !== 'M2') continue
      mission.status = 'merged'
      mission.mergedAt = at
      mission.mergedCommit = 'a'.repeat(40)
      mission.updatedAt = at
    }
  })
  const ticked = await harness.tick({ now, executeActions: false })
  assert.equal(ticked.changed, true, `closing tick must commit the archive transition: ${JSON.stringify(ticked)}`)
  return ticked
}

test('#453 open cycle retains every authoritative category beyond all prior caps; derived views stay bounded', async () => {
  await withHarness(async (harness) => {
    const { preClose, ids, expected } = await buildHistory(harness)
    const plan = preClose.plan
    assert.equal(plan.revisionLog.length, expected.revisions, 'every accepted revision snapshot is retained')
    assert.equal(plan.revisionLog[0].revision, 1)
    assert.equal(plan.revisionLog.at(-1).revision, expected.revisions)
    for (let index = 1; index < plan.revisionLog.length; index += 1) {
      assert.equal(plan.revisionLog[index].previousRevision, plan.revisionLog[index - 1].revision)
      assert.equal(plan.revisionLog[index].revision, plan.revisionLog[index - 1].revision + 1)
    }
    assert.equal(plan.attemptLog.length, expected.attempts, 'every attempt including failed/interrupted/fenced/late is retained beyond 200')
    assert.equal(plan.attemptSeq, expected.attempts)
    assert.ok(plan.attemptLog.slice(0, 210).some((attempt) => attempt.terminalOutcome === 'failed'))
    assert.ok(plan.attemptLog.slice(0, 210).some((attempt) => attempt.terminalOutcome === 'interrupted'))
    assert.ok(plan.attemptLog.slice(0, 210).some((attempt) => attempt.terminalOutcome === 'cancelled' && attempt.terminalReceipt))
    const fenced = plan.attemptLog.find((attempt) => attempt.attemptId === ids.m2AttemptId)
    assert.equal(fenced.state, 'fenced')
    assert.ok(fenced.fence && fenced.cancellation && fenced.confirmedStop, 'fence, cancellation intent and confirmed-stop evidence are retained')
    const released = plan.attemptLog.find((attempt) => attempt.attemptId === ids.m1AttemptId)
    assert.deepEqual(released.ownershipHistory.map((entry) => entry.action), ['acquire', 'return-for-retry'])
    assert.equal(released.confirmedStop.outcome, 'stopped')
    const first = plan.attemptLog.find((attempt) => attempt.attemptId === ids.firstTerminalId)
    assert.equal(first.terminalReceipt.evidenceRefs.length, 24, 'accepted terminal receipt evidence refs are retained beyond the old 16-ref cap')
    assert.deepEqual(first.terminalReceipt.evidenceRefs.map((ref) => ref.split('-').at(-1)), Array.from({ length: 24 }, (_, index) => String(index + 1)))
    assert.equal(first.quarantine.length, expected.terminalQuarantine, 'terminal-attempt quarantine was not clipped at the old 100 cap')
    assert.deepEqual(first.quarantine.map((entry) => entry.seq), Array.from({ length: expected.terminalQuarantine }, (_, index) => index + 1))
    assert.equal(fenced.quarantine.length, expected.fencedQuarantineBase + expected.fencedQuarantine, 'fenced-attempt quarantine was not clipped at the old 100 cap')
    assert.ok(fenced.quarantine.length >= 105)
    assert.deepEqual(fenced.quarantine.map((entry) => entry.seq), Array.from({ length: expected.fencedQuarantineRecords }, (_, index) => index + 1))
    assert.equal(plan.evidenceLog.length, expected.evidence, 'evidence links are retained beyond the 100 display/read cap')
    assert.equal(plan.evidenceSeq, expected.evidence)
    assert.deepEqual([...new Set(plan.evidenceLog.map((entry) => entry.kind))].sort(), [...EVIDENCE_KINDS].sort())

    // Derived scheduler/turn projections may be absent or truncated; authority
    // and the completeness verifier never consult them.
    await editState(harness.tower, (state) => {
      state.scheduler.attempts = []
      state.scheduler.decisions = []
      state.scheduler.attentionKeys = []
      if (Array.isArray(state.reviews)) state.reviews = []
    })
    const view = await readDag(harness, { limit: 1, revisionLimit: 2, revisionOffset: 100, attemptLimit: 2, attemptOffset: 200 })
    assert.equal(view.planRevisions.total, expected.revisions)
    assert.equal(view.planRevisions.complete, true)
    assert.deepEqual(view.planRevisions.entries, [101, 102])
    assert.equal(view.planAttempts.total, expected.attempts)
    assert.equal(view.planAttempts.attemptSeq, expected.attempts)
    assert.equal(view.planAttempts.entries.length, 2)
    assert.equal(view.planAttempts.truncated, true)
    assert.equal(view.planAttempts.nextOffset, 202)
    assert.equal(view.planEvidence.total, expected.evidence)
    assert.equal(view.planEvidence.evidenceSeq, expected.evidence)
    const totalQuarantineRecords = preClose.plan.attemptLog.reduce((sum, attempt) => sum + (Array.isArray(attempt.quarantine) ? attempt.quarantine.length : 0), 0)
    assert.ok(totalQuarantineRecords >= expected.terminalQuarantine + expected.fencedQuarantineRecords)
    const completeness = planAuthorityCompleteness(preClose.plan)
    assert.equal(completeness.complete, true, 'completeness verifier reads only complete authority, not truncated derived projections')
    assert.deepEqual(
      { revisions: completeness.revisions.retained, attempts: completeness.attempts.retained, evidence: completeness.evidence.retained },
      { revisions: expected.revisions, attempts: expected.attempts, evidence: expected.evidence },
    )
    assert.equal(completeness.quarantine.records, totalQuarantineRecords)
  })
})

test('#453 close archives the complete ledger atomically; reopen reads identical authority and a legal extension reloads before appending with no reset, duplicate or loss', async () => {
  await withHarness(async (harness) => {
    const { preClose, ids, expected } = await buildHistory(harness)
    const closeNow = Date.now() + 50_000
    await closeCampaign(harness, closeNow)

    const fresh = await Tower.open(harness.repo)
    const closed = await fresh.load({ persist: false })
    assert.equal(closed.scheduler.workflow.status, 'completed')
    assert.equal(closed.plan.cycle.status, 'closed')
    assert.equal(closed.plan.cycle.seq, 1)
    assert.equal(closed.plan.cycle.archiveId, 'plan-cycle-1')
    assert.match(closed.plan.cycle.archiveDigest, /^[0-9a-f]{64}$/)
    assert.equal(closed.plan.cycle.closedAt, closeNow)
    for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq']) {
      assert.equal(closed.plan[field], undefined, `${field} moved out of the hot plan after archive commit`)
    }
    const hotText = stateText(fresh)
    assert.equal(hotText.includes('retained revision 110'), false, 'hot state.json no longer carries archived revision history')
    assert.equal(hotText.includes('late completion record 130'), false, 'hot state.json no longer carries archived quarantine history')
    assert.equal(hotText.includes('seeded cancelled terminal attempt'), false, 'hot state.json no longer carries archived attempt history')

    const file = cycleFile(fresh, 'plan-cycle-1')
    assert.equal(fs.existsSync(file), true, 'complete plan cycle archive file exists')
    const document = readJson(file)
    assert.equal(document.archiveVersion, 1)
    assert.equal(document.kind, 'plan-cycle')
    assert.equal(document.archiveId, 'plan-cycle-1')
    assert.equal(document.cycleSeq, 1)
    assert.equal(document.planRevision, expected.revisions)
    assert.equal(document.closedAt, closeNow)
    assert.equal(document.authority.planRevision, expected.revisions)
    assert.equal(document.authorityDigest, closed.plan.cycle.archiveDigest)
    assert.deepEqual(document.authority.revisionLog, preClose.plan.revisionLog, 'archived revision snapshots are identical to pre-close authority')
    assert.deepEqual(document.authority.attemptLog, preClose.plan.attemptLog, 'archived attempts/ownership/fence/confirmed-stop/terminal/quarantine records are identical to pre-close authority')
    assert.equal(document.authority.attemptSeq, preClose.plan.attemptSeq)
    assert.deepEqual(document.authority.evidenceLog, preClose.plan.evidenceLog, 'archived evidence links are identical to pre-close authority')
    assert.equal(document.authority.evidenceSeq, preClose.plan.evidenceSeq)
    const archivedBytes = fs.readFileSync(file)

    // Reopen/read through the public facade resolves the archived cycle and
    // returns bounded role-filtered pages over the complete authority.
    const page = await readDag(harness, { limit: 1, revisionLimit: 2, revisionOffset: 108, attemptLimit: 2, attemptOffset: 210, evidenceLimit: 2, evidenceOffset: 128 })
    assert.equal(page.planRevisions.total, expected.revisions)
    assert.equal(page.planRevisions.complete, true)
    assert.deepEqual(page.planRevisions.entries, [109, 110])
    assert.equal(page.planAttempts.total, expected.attempts)
    assert.equal(page.planAttempts.attemptSeq, expected.attempts)
    assert.deepEqual(page.planAttempts.entries, preClose.plan.attemptLog.slice(-2).map((attempt) => attempt.attemptId))
    assert.equal(page.planEvidence.total, expected.evidence)
    assert.equal(page.planEvidence.evidenceSeq, expected.evidence)
    assert.deepEqual(page.planEvidence.entries, preClose.plan.evidenceLog.slice(-2).map((entry) => entry.id))
    assert.equal(page.plan.cycle.status, 'closed')
    assert.equal(page.plan.cycle.archiveId, 'plan-cycle-1')
    assert.equal(page.stopGates.M2.status, 'confirmed-stopped')
    assert.deepEqual(page.stopGates.M2.confirmedStop, preClose.plan.attemptLog.find((attempt) => attempt.attemptId === ids.m2AttemptId).confirmedStop)

    const replayRevision = await readDag(harness, { limit: 1, includeGraph: false, revision: 1 }, '({ planReplay: v.planReplay })')
    assert.equal(replayRevision.planReplay.available, true)
    assert.deepEqual(replayRevision.planReplay.snapshot, preClose.plan.revisionLog[0].snapshot)
    const preFenced = preClose.plan.attemptLog.find((attempt) => attempt.attemptId === ids.m2AttemptId)
    const replayAttempt = await readDag(
      harness,
      { limit: 1, includeGraph: false, attemptId: ids.m2AttemptId },
      '({ planAttempt: { available: v.planAttempt.available, attemptId: v.planAttempt.attemptId, fence: v.planAttempt.fence, cancellation: v.planAttempt.cancellation, confirmedStop: v.planAttempt.confirmedStop, ownershipHistory: v.planAttempt.ownershipHistory, quarantineLength: Array.isArray(v.planAttempt.quarantine) ? v.planAttempt.quarantine.length : null, quarantineFirst: v.planAttempt.quarantine?.[0], quarantineLast: v.planAttempt.quarantine?.[v.planAttempt.quarantine.length - 1] } })',
    )
    assert.equal(replayAttempt.planAttempt.available, true)
    assert.equal(replayAttempt.planAttempt.attemptId, ids.m2AttemptId)
    assert.deepEqual(replayAttempt.planAttempt.fence, preFenced.fence)
    assert.deepEqual(replayAttempt.planAttempt.cancellation, preFenced.cancellation)
    assert.deepEqual(replayAttempt.planAttempt.confirmedStop, preFenced.confirmedStop)
    assert.equal(replayAttempt.planAttempt.quarantineLength, preFenced.quarantine.length)
    assert.deepEqual(replayAttempt.planAttempt.quarantineFirst, preFenced.quarantine[0])
    assert.deepEqual(replayAttempt.planAttempt.quarantineLast, preFenced.quarantine.at(-1))
    assert.deepEqual(replayAttempt.planAttempt.ownershipHistory, preFenced.ownershipHistory)
    const replayReleased = await readDag(
      harness,
      { limit: 1, includeGraph: false, attemptId: ids.m1AttemptId },
      '({ planAttempt: { available: v.planAttempt.available, ownershipHistory: v.planAttempt.ownershipHistory } })',
    )
    assert.deepEqual(replayReleased.planAttempt.ownershipHistory, preClose.plan.attemptLog.find((attempt) => attempt.attemptId === ids.m1AttemptId).ownershipHistory)

    // A later legal plan extension reloads the complete archive FIRST and
    // appends revision N+1, previousRevision N, then continues attempt/evidence
    // sequences after their prior maxima without touching the earlier archive.
    const extensionNow = closeNow + 1000
    const extended = await callFacade(
      harness.tools,
      `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected.revisions, operations: [{ op: 'add', mission: { title: 'Extended mission M3', scope: ['src/c.js'], tasks: ['c'] } }], note: 'legal extension after cycle close' })})`,
      harness.exec,
    )
    assert.equal(extended.ok, true, extended.output)
    assert.equal(extended.fields.planRevision, expected.revisions + 1)
    let open = await harness.tower.load({ persist: false })
    assert.equal(open.plan.cycle.status, 'open')
    assert.equal(open.plan.cycle.seq, 2)
    assert.equal(open.plan.cycle.reopenedFrom, 'plan-cycle-1')
    assert.equal(open.scheduler.workflow.status, 'active')
    assert.equal(open.scheduler.workflow.completedAt, null)
    assert.equal(open.plan.revisionLog.length, expected.revisions + 1)
    assert.deepEqual(open.plan.revisionLog.slice(0, expected.revisions), preClose.plan.revisionLog)
    const appended = open.plan.revisionLog.at(-1)
    assert.equal(appended.revision, expected.revisions + 1)
    assert.equal(appended.previousRevision, expected.revisions)
    assert.deepEqual(open.plan.attemptLog, preClose.plan.attemptLog, 'reload restores every archived attempt once with no duplicate')
    assert.equal(open.plan.attemptSeq, expected.attempts)
    assert.deepEqual(open.plan.evidenceLog, preClose.plan.evidenceLog)
    assert.equal(open.plan.evidenceSeq, expected.evidence)
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'the closed cycle archive remains immutable after reopen/extension')
    assert.deepEqual((await harness.tower.load({ persist: false })).plan.revisionLog, open.plan.revisionLog)

    // Idempotent replay of the already-accepted extension is a CAS refusal:
    // nothing appended, renumbered, duplicated or written.
    const beforeReplay = stateText(harness.tower)
    const replayEdit = await callFacade(
      harness.tools,
      `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected.revisions, operations: [{ op: 'add', mission: { title: 'Duplicate retry M4', scope: ['src/d.js'], tasks: ['d'] } }] })})`,
      harness.exec,
    )
    assert.equal(replayEdit.ok, false, replayEdit.output)
    assert.equal(replayEdit.fields.code, 'plan-revision-conflict')
    assert.equal(stateText(harness.tower), beforeReplay, 'stale replay changes no state')
    assert.deepEqual(fs.readFileSync(file), archivedBytes)

    // Continue with a fresh scheduler attempt after the prior max: new id/seq
    // never reuse archived attempt ids or reset counters.
    const proposed = await harness.tick({ now: extensionNow, executeActions: false })
    assert.equal(proposed.changed, true, JSON.stringify(proposed))
    const spawn = proposed.actions.find((action) => action.kind === 'spawn-worker' && action.missionId === 'M3')
    assert.ok(spawn, 'legal extension schedules the new mission')
    const { claimScheduledAction } = await import('../app/scheduler.js')
    const claimed = await claimScheduledAction(harness.tower, spawn, { now: extensionNow + 10 })
    assert.equal(claimed.ok, true, JSON.stringify(claimed))
    assert.equal(claimed.attemptId, `plan-attempt-${expected.attempts + 1}-M3-worker`)
    open = await harness.tower.load({ persist: false })
    assert.equal(open.plan.attemptLog.length, expected.attempts + 1)
    assert.deepEqual(open.plan.attemptLog.slice(0, expected.attempts), preClose.plan.attemptLog)
    const freshAttempt = open.plan.attemptLog.at(-1)
    assert.equal(freshAttempt.seq, expected.attempts + 1)
    assert.equal(freshAttempt.planRevision, expected.revisions + 1)
    assert.equal(freshAttempt.missionId, 'M3')
    assert.equal(new Set(open.plan.attemptLog.map((attempt) => attempt.attemptId)).size, expected.attempts + 1, 'attempt ids remain unique after reload and append')
    await editState(harness.tower, (state, now) => {
      appendPlanEvidence(state, {
        kind: 'evidence-run',
        at: now,
        planRevision: state.plan.revision,
        inputDigest: currentPlanInputDigest(state),
        missionId: 'M3',
        attemptId: freshAttempt.attemptId,
        reviewedCommit: '1'.repeat(40),
        runId: 'post-reopen-run-1',
        runKind: 'tests',
        ok: true,
        name: 'post reopen evidence',
      })
    })
    const final = await Tower.open(harness.repo)
    const after = await final.load({ persist: false })
    assert.equal(after.plan.evidenceLog.length, expected.evidence + 1)
    assert.equal(after.plan.evidenceSeq, expected.evidence + 1)
    assert.deepEqual(after.plan.evidenceLog.slice(0, expected.evidence), preClose.plan.evidenceLog)
    assert.equal(after.plan.evidenceLog.at(-1).id, `plan-evidence-${expected.evidence + 1}`)
    const finalView = await readDag(harness, { limit: 1, revisionLimit: 1, revisionOffset: 110, attemptLimit: 1, attemptOffset: 212, evidenceLimit: 1, evidenceOffset: 130 })
    assert.equal(finalView.planRevisions.total, expected.revisions + 1)
    assert.equal(finalView.planRevisions.complete, true)
    assert.equal(finalView.planRevisions.entries[0], expected.revisions + 1)
    assert.equal(finalView.planAttempts.total, expected.attempts + 1)
    assert.equal(finalView.planAttempts.entries[0], `plan-attempt-${expected.attempts + 1}-M3-worker`)
    assert.equal(finalView.planEvidence.total, expected.evidence + 1)
    // The public planDag read above is a fresh Tower read after committed state;
    // closing tick was already applied, so reopening must not duplicate archive rows.
    assert.equal(fs.existsSync(file), true)
  })
})

test('#453 crash boundaries around close/archive/reload/append yield pre-close or complete post-close state and replay idempotently', async () => {
  await withHarness(async (harness) => {
    const { preClose, expected } = await buildHistory(harness, { revisions: 8, attempts: 12, evidence: 7, terminalQuarantine: 9, fencedQuarantine: 5 })
    const closeNow = Date.now() + 60_000
    await editState(harness.tower, (state, at) => {
      for (const mission of state.missions) {
        if (mission.id !== 'M1' && mission.id !== 'M2') continue
        mission.status = 'merged'
        mission.mergedAt = at
        mission.mergedCommit = 'a'.repeat(40)
        mission.updatedAt = at
      }
    })
    const stateBeforeTick = stateText(harness.tower)
    const file = cycleFile(harness.tower, 'plan-cycle-1')

    // Crash boundary A: archive write fails before commit. The tick still
    // commits the completed workflow with complete hot authority (pre-close
    // authority retained), and no partial archive file exists.
    const archive = harness.tower.deps.archive
    const realWrite = archive.writePlanCycle
    archive.writePlanCycle = async () => ({ ok: false, error: 'simulated archive crash before rename' })
    const tickA = await harness.tick({ now: closeNow, executeActions: false })
    assert.equal(tickA.changed, true)
    archive.writePlanCycle = realWrite
    let disk = readJson(harness.tower.paths.state)
    assert.equal(disk.scheduler.workflow.status, 'completed')
    assert.equal(disk.plan.cycle, undefined, 'failed archive never marks the cycle closed')
    assert.equal(disk.plan.revisionLog.length, expected.revisions)
    assert.equal(disk.plan.attemptLog.length, expected.attempts)
    assert.equal(fs.existsSync(file), false, 'no partial archive file exists')
    assert.notEqual(stateText(harness.tower), stateBeforeTick)

    // Crash boundary B: archive rename lands, state.json write crashes. On
    // disk the cycle is still the complete pre-close state; a fresh reopen reads
    // complete hot authority. Retry adopts the existing identical archive
    // document without duplicate rows or rewriting the archive bytes.
    const realWriteState = harness.tower.writeState
    let crashOnce = true
    harness.tower.writeState = async function writeStateCrash(state, held) {
      if (crashOnce) {
        crashOnce = false
        throw new Error('simulated crash after archive commit before state commit')
      }
      return realWriteState.call(this, state, held)
    }
    await assert.rejects(() => harness.tick({ now: closeNow + 1, executeActions: false }), /simulated crash after archive commit/)
    harness.tower.writeState = realWriteState
    assert.equal(fs.existsSync(file), true, 'complete archive file landed before the crashed state write')
    const archivedBytes = fs.readFileSync(file)
    const afterCrash = await Tower.open(harness.repo)
    const preState = await afterCrash.load({ persist: false })
    assert.equal(preState.scheduler.workflow.status, 'completed')
    assert.equal(preState.plan.cycle, undefined)
    assert.equal(preState.plan.revisionLog.length, expected.revisions, 'fresh reopen after crash sees complete pre-close authority, never a partial cycle')
    assert.equal(preState.plan.attemptLog.length, expected.attempts)
    const preRead = await readDag(harness, { limit: 1, revisionLimit: 1, attemptLimit: 1, evidenceOffset: 0, evidenceLimit: 1 })
    assert.equal(preRead.planRevisions.complete, true)
    assert.equal(preRead.planRevisions.total, expected.revisions)
    assert.equal(preRead.planAttempts.total, expected.attempts)

    const tickB = await harness.tick({ now: closeNow + 2, executeActions: false })
    assert.equal(tickB.changed, true)
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'retry adopts the existing complete archive byte-for-byte')
    disk = readJson(harness.tower.paths.state)
    assert.equal(disk.plan.cycle.status, 'closed')
    assert.equal(disk.plan.cycle.seq, 1)
    assert.equal(disk.plan.attemptLog, undefined)
    assert.equal(disk.scheduler.workflow.status, 'completed')
    const closedStateText = stateText(harness.tower)
    const closedRevision = disk.revision
    const document = readJson(file)
    assert.equal(document.authority.revisionLog.length, expected.revisions)
    assert.equal(document.authority.attemptLog.length, expected.attempts)
    assert.equal(document.authority.evidenceLog.length, expected.evidence)

    // Post-close tick replay is a strict no-op: no revision bump, no archive
    // rewrite, no duplicate close/cycle record.
    const postTick = await harness.tick({ now: closeNow + 3, executeActions: false })
    assert.equal(postTick.changed, false)
    assert.equal(stateText(harness.tower), closedStateText)
    assert.equal(readJson(harness.tower.paths.state).revision, closedRevision)
    assert.deepEqual(fs.readFileSync(file), archivedBytes)
    const closedRead = await readDag(harness, { limit: 1, revisionLimit: 1, attemptLimit: 1, evidenceOffset: 0, evidenceLimit: 1 })
    assert.equal(closedRead.planRevisions.total, expected.revisions)
    assert.equal(closedRead.planAttempts.total, expected.attempts)
    assert.equal(closedRead.planEvidence.total, expected.evidence)
    assert.equal(closedRead.plan.cycle.status, 'closed')

    // Crash boundary C: reload happened, append/state commit crashes. On disk
    // the cycle remains exactly the closed pre-extension state and the archive
    // is untouched. A fresh reopen still reads complete archived authority.
    const realExtensionWrite = harness.tower.writeState
    let failExtensionWrite = true
    harness.tower.writeState = async function guardedWrite(state, held) {
      if (failExtensionWrite && state?.plan?.cycle?.status === 'open' && state.plan.revision === expected.revisions + 1) {
        failExtensionWrite = false
        throw new Error('simulated crash during extension state commit')
      }
      return realExtensionWrite.call(this, state, held)
    }
    let extensionThrew = false
    try {
      // The app transaction reloads archived authority, appends in the locked
      // draft, then reaches the injected crash at the atomic state commit.
      await hotEditPlan(harness.tower, {
        expectedRevision: expected.revisions,
        operations: [{ op: 'add', mission: { title: 'Crashed extension M3', scope: ['src/c.js'], tasks: ['c'] } }],
        note: 'extension state commit crashes before durable write',
      })
    } catch (error) {
      extensionThrew = true
    }
    harness.tower.writeState = realExtensionWrite
    assert.equal(failExtensionWrite, false, 'the extension attempt reached the guarded state commit')
    assert.equal(extensionThrew, true, 'crashed extension commit is not acknowledged as success')
    assert.equal(stateText(harness.tower), closedStateText, 'crashed reload/append leaves closed state byte-identical')
    assert.deepEqual(fs.readFileSync(file), archivedBytes)
    const afterCrashReopen = await Tower.open(harness.repo)
    const stillClosed = await afterCrashReopen.load({ persist: false })
    assert.equal(stillClosed.plan.cycle.status, 'closed')
    assert.equal(stillClosed.plan.revision, expected.revisions)
    const stillClosedRead = await readDag(harness, { limit: 1, revisionLimit: 1, attemptLimit: 1, evidenceOffset: 0, evidenceLimit: 1 })
    assert.equal(stillClosedRead.planRevisions.complete, true)
    assert.equal(stillClosedRead.planRevisions.total, expected.revisions)
    assert.equal(stillClosedRead.planAttempts.total, expected.attempts)

    // Boundary D: a stale/refused extension after reload (no write) also leaves
    // the closed cycle complete and byte-identical.
    const refused = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'add', mission: { title: 'Never applied', scope: ['src/z.js'], tasks: ['z'] } }] })})`, harness.exec)
    assert.equal(refused.ok, false)
    assert.equal(refused.fields.code, 'plan-revision-conflict')
    assert.equal(stateText(harness.tower), closedStateText)
    assert.deepEqual(fs.readFileSync(file), archivedBytes)

    // Boundary E: after the crash clears, the same legal extension commits the
    // complete restored authority plus exactly one new revision/attempt.
    const extended = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected.revisions, operations: [{ op: 'add', mission: { title: 'Extended after crash', scope: ['src/c.js'], tasks: ['c'] } }] })})`, harness.exec)
    assert.equal(extended.ok, true, extended.output)
    assert.equal(extended.fields.planRevision, expected.revisions + 1)
    const open = await Tower.open(harness.repo)
    const recovered = await open.load({ persist: false })
    assert.equal(recovered.plan.cycle.status, 'open')
    assert.equal(recovered.plan.cycle.reopenedFrom, 'plan-cycle-1')
    assert.equal(recovered.plan.revisionLog.length, expected.revisions + 1)
    assert.equal(recovered.plan.attemptLog.length, expected.attempts)
    assert.deepEqual(recovered.plan.attemptLog, preClose.plan.attemptLog)
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'reload before append never mutates the archived cycle')
    const replay = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected.revisions, operations: [{ op: 'add', mission: { title: 'Replay duplicate', scope: ['src/d.js'], tasks: ['d'] } }] })})`, harness.exec)
    assert.equal(replay.ok, false)
    const stable = await Tower.open(harness.repo)
    const stableState = await stable.load({ persist: false })
    assert.equal(stableState.plan.revision, expected.revisions + 1)
    assert.equal(stableState.plan.revisionLog.length, expected.revisions + 1)
    assert.equal(stableState.plan.attemptLog.length, expected.attempts)
  })
})

test('#453 corrupt or mismatched archived cycle authority fails closed on read and extension without fabricating or losing state', async () => {
  await withHarness(async (harness) => {
    const { expected } = await buildHistory(harness, { revisions: 5, attempts: 6, evidence: 4, terminalQuarantine: 3, fencedQuarantine: 2 })
    await closeCampaign(harness, Date.now() + 70_000)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const good = fs.readFileSync(file)
    const closedText = stateText(harness.tower)
    const doc = readJson(file)

    // Tampered archived authority (one attempt removed) breaks the digest and
    // is refused on read and extension; no state or archive is rewritten.
    const tampered = structuredClone(doc)
    tampered.authority.attemptLog.pop()
    fs.writeFileSync(file, JSON.stringify(tampered, null, 2))
    const badRead = await readDag(harness, { limit: 1, revisionLimit: 1 }).catch((error) => ({ rejected: true, message: String(error?.message ?? error) }))
    assert.equal(badRead.rejected, true, `tampered archived authority must fail closed on read: ${JSON.stringify(badRead)}`)
    assert.match(String(badRead.message), /archive|digest|unreadable|corrupt|state-corrupt/i)
    const badExtend = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected.revisions, operations: [{ op: 'add', mission: { title: 'Should not append', scope: ['src/c.js'], tasks: ['c'] } }] })})`, harness.exec).catch((error) => ({ ok: false, output: String(error?.message ?? error) }))
    assert.equal(badExtend.ok, false, 'extension fails closed when archived authority is unreadable')
    assert.equal(stateText(harness.tower), closedText, 'failed extension writes no state')
    assert.deepEqual(fs.readFileSync(file), Buffer.from(JSON.stringify(tampered, null, 2)), 'failed extension does not rewrite the archive')

    // Missing archive is likewise refused, never treated as empty history.
    fs.rmSync(file)
    const missingRead = await readDag(harness, { limit: 1 }).catch((error) => ({ rejected: true, message: String(error?.message ?? error) }))
    assert.equal(missingRead.rejected, true)
    const missingExtend = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: expected.revisions, operations: [{ op: 'add', mission: { title: 'Should not append missing', scope: ['src/c.js'], tasks: ['c'] } }] })})`, harness.exec).catch((error) => ({ ok: false, output: String(error?.message ?? error) }))
    assert.equal(missingExtend.ok, false)
    assert.equal(stateText(harness.tower), closedText)

    // Restoring the exact authority makes read/extension legal again.
    fs.writeFileSync(file, good)
    const okRead = await readDag(harness, { limit: 1, revisionLimit: 2, attemptLimit: 2 })
    assert.equal(okRead.planRevisions.complete, true)
    assert.equal(okRead.planRevisions.total, expected.revisions)
    assert.equal(okRead.planAttempts.total, expected.attempts)
    assert.equal(okRead.planEvidence.total, expected.evidence)
    assert.deepEqual(fs.readFileSync(file), good)
  })
})

test('#453 legacy closed state without complete ledgers uses explicit legacy policy and never fabricates history', async () => {
  await withHarness(async (harness) => {
    const old = Date.now() - 400 * 24 * 60 * 60 * 1000
    await editState(harness.tower, (state) => {
      state.missions = [{
        id: 'M1',
        title: 'Legacy completed mission',
        kind: 'build',
        status: 'merged',
        scope: ['src/a.js'],
        deps: [],
        tasks: [{ text: 'legacy task', status: 'done' }],
        blockers: [],
        notes: [],
        owner: 'legacy-worker',
        reviewPolicy: 'required-clean',
        mergedAt: old,
        mergedCommit: 'a'.repeat(40),
        updatedAt: old,
        worktree: null,
        worktreeRemovedAt: old,
      }]
      state.plan = {
        revision: 1,
        graph: { nodes: [{ id: 'M1', title: 'Legacy completed mission', kind: 'build', status: 'merged', deps: [], priority: 0, deferred: false, paused: false, addedBy: 'plan' }], edges: [] },
        editSeq: 1,
        reviewSeq: 0,
        reviews: [],
        review: { revision: 1, status: 'off', round: null },
        digest: 'legacy-digest-without-ledger',
      }
      state.scheduler = {
        workflow: { status: 'active', startedAt: old, pausedAt: null, pauseReason: null, campaignRevision: 1 },
        ready: [], blocked: [], running: [], queue: [], attempts: [], pending: [], needsHuman: [], attentionKeys: [], lastDecision: null, tickSeq: 0,
      }
      state.roster = []
    })
    const ticked = await harness.tick({ now: Date.now() + 80_000, executeActions: false })
    assert.equal(ticked.changed, true)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const document = readJson(file)
    assert.equal(document.planRevision, 1)
    assert.equal(document.authority.planRevision, 1)
    for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq', 'legacyResolutions']) {
      assert.equal(Object.hasOwn(document.authority, field), false, `legacy archive must not fabricate ${field}`)
    }
    const fresh = await Tower.open(harness.repo)
    const closed = await fresh.load({ persist: false })
    assert.equal(closed.plan.cycle.status, 'closed')
    assert.equal(closed.plan.revisionLog, undefined)
    const view = await readDag(harness, { limit: 5, revisionLimit: 10, attemptLimit: 10, evidenceOffset: 0, evidenceLimit: 10 })
    assert.equal(view.planRevisions.total, 0)
    assert.equal(view.planRevisions.complete, false)
    assert.equal(view.planRevisions.unretainedEarlierRevisions, 1)
    assert.equal(view.planAttempts.total, 0)
    assert.equal(view.planAttempts.attemptSeq, 0)
    assert.equal(view.planEvidence.total, 0)
    assert.equal(view.planEvidence.evidenceSeq, 0)
    const legacyCompleteness = planAuthorityCompleteness({ ...document.authority, revision: document.planRevision })
    assert.equal(legacyCompleteness.complete, false)
    assert.equal(legacyCompleteness.legacy.revisions, true)
    assert.equal(legacyCompleteness.legacy.attempts, true)
    assert.equal(legacyCompleteness.legacy.evidence, true)
    assert.equal(legacyCompleteness.revisions.retained, 0)
    assert.equal(legacyCompleteness.attempts.retained, 0)

    // A legal legacy extension starts its retained log at the next revision;
    // revision 1 is explicitly unretained legacy, never fabricated.
    const extended = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: 1, operations: [{ op: 'add', mission: { title: 'Post-legacy mission', scope: ['src/b.js'], tasks: ['b'] } }] })})`, harness.exec)
    assert.equal(extended.ok, true, extended.output)
    assert.equal(extended.fields.planRevision, 2)
    const open = await fresh.load({ persist: false })
    assert.equal(open.plan.cycle.status, 'open')
    assert.equal(open.plan.cycle.seq, 2)
    assert.equal(open.plan.revisionLog.length, 1)
    assert.equal(open.plan.revisionLog[0].revision, 2)
    assert.equal(open.plan.revisionLog[0].previousRevision, 1)
    assert.equal(open.plan.attemptLog, undefined, 'legacy archive absence is preserved, not turned into fabricated attempts')
    const after = await readDag(harness, { limit: 5, revisionLimit: 10 })
    assert.equal(after.planRevisions.total, 1)
    assert.equal(after.planRevisions.complete, false)
    assert.equal(after.planRevisions.unretainedEarlierRevisions, 1)
    assert.deepEqual(after.planRevisions.entries, [2])
  })
})

test('#453 schema validation rejects malformed or closed-but-unmoved cycle state records fail-closed', async () => {
  await withHarness(async (harness) => {
    const { preClose } = await buildHistory(harness, { revisions: 4, attempts: 3, evidence: 2, terminalQuarantine: 2, fencedQuarantine: 1 })
    const original = structuredClone(preClose)
    const bad = [
      ['cycle-not-object', (state) => { state.plan.cycle = 'closed' }, /cycle/],
      ['unknown-status', (state) => { state.plan.cycle = { seq: 1, status: 'archived', openedAt: 1 } }, /cycle/],
      ['seq-zero', (state) => { state.plan.cycle = { seq: 0, status: 'open', openedAt: 1 } }, /cycle/],
      ['closed-missing-archive', (state) => { state.plan.revisionLog = []; state.plan.attemptLog = []; state.plan.attemptSeq = 0; state.plan.evidenceLog = []; state.plan.evidenceSeq = 0; state.plan.cycle = { seq: 1, status: 'closed', openedAt: 1, closedAt: 2 } }, /cycle/],
      ['closed-wrong-archive-id', (state) => { for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq']) delete state.plan[field]; state.plan.cycle = { seq: 1, status: 'closed', openedAt: 1, closedAt: 2, archiveId: 'plan-cycle-9', archiveDigest: 'a'.repeat(64) } }, /cycle/],
      ['closed-bad-digest', (state) => { for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq']) delete state.plan[field]; state.plan.cycle = { seq: 1, status: 'closed', openedAt: 1, closedAt: 2, archiveId: 'plan-cycle-1', archiveDigest: 'not-a-digest' } }, /cycle/],
      ['closed-with-hot-authority', (state) => { state.plan.cycle = { seq: 1, status: 'closed', openedAt: 1, closedAt: 2, archiveId: 'plan-cycle-1', archiveDigest: 'a'.repeat(64) } }, /cycle|archive|authority/],
      ['closed-negative-time', (state) => { for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq']) delete state.plan[field]; state.plan.cycle = { seq: 1, status: 'closed', openedAt: 10, closedAt: -1, archiveId: 'plan-cycle-1', archiveDigest: 'a'.repeat(64) } }, /cycle/],
      ['open-with-archive', (state) => { state.plan.cycle = { seq: 2, status: 'open', openedAt: 1, archiveId: 'plan-cycle-1' } }, /cycle/],
      ['unknown-cycle-field', (state) => { state.plan.cycle = { seq: 1, status: 'open', openedAt: 1, owner: 'manual' } }, /cycle/],
    ]
    for (const [label, mutate, pattern] of bad) {
      const state = structuredClone(original)
      mutate(state)
      assert.throws(() => validateState(state, harness.tower.paths.state), pattern, label)
    }
    // Reopened/open state with valid restored ledgers remains load-valid.
    const openCycle = structuredClone(original)
    openCycle.revisionLog = []
    openCycle.attemptLog = []
    openCycle.attemptSeq = 0
    openCycle.evidenceLog = []
    openCycle.evidenceSeq = 0
    openCycle.plan.cycle = { seq: 2, status: 'open', openedAt: 2, reopenedFrom: 'plan-cycle-1' }
    // The original fixture's logs are non-empty; replace revision with its log tail.
    openCycle.plan.revision = preClose.plan.revision
    openCycle.plan.revisionLog = original.plan.revisionLog
    openCycle.plan.attemptLog = original.plan.attemptLog
    openCycle.plan.attemptSeq = original.plan.attemptSeq
    openCycle.plan.evidenceLog = original.plan.evidenceLog
    openCycle.plan.evidenceSeq = original.plan.evidenceSeq
    assert.doesNotThrow(() => validateState(openCycle, harness.tower.paths.state))
  })
})

test('#453 mission.plan extending a closed cycle reloads archived authority before appending its new revision', async () => {
  await withHarness(async (harness) => {
    const { preClose, expected } = await buildHistory(harness, { revisions: 4, attempts: 5, evidence: 3, terminalQuarantine: 2, fencedQuarantine: 1 })
    await closeCampaign(harness, Date.now() + 85_000)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const archivedBytes = fs.readFileSync(file)
    const planned = await callFacade(harness.tools, `tower.mission.plan(${JSON.stringify({ missions: [{ title: 'New plan revision after close', scope: ['src/a.js'], tasks: ['c'] }] })})`, harness.exec)
    assert.equal(planned.ok, true, planned.output)
    const open = await harness.tower.load({ persist: false })
    assert.equal(open.plan.cycle.status, 'open')
    assert.equal(open.plan.cycle.seq, 2)
    assert.equal(open.plan.cycle.reopenedFrom, 'plan-cycle-1')
    assert.equal(open.plan.revision, expected.revisions + 1)
    assert.equal(open.plan.revisionLog.length, expected.revisions + 1)
    assert.deepEqual(open.plan.revisionLog.slice(0, expected.revisions), preClose.plan.revisionLog)
    assert.equal(open.plan.revisionLog.at(-1).revision, expected.revisions + 1)
    assert.equal(open.plan.revisionLog.at(-1).previousRevision, expected.revisions)
    assert.equal(open.plan.revisionLog.at(-1).operations[0].op, 'plan')
    assert.deepEqual(open.plan.attemptLog, preClose.plan.attemptLog)
    assert.equal(open.plan.attemptSeq, expected.attempts)
    assert.deepEqual(open.plan.evidenceLog, preClose.plan.evidenceLog)
    assert.equal(open.plan.evidenceSeq, expected.evidence)
    assert.equal(open.scheduler.workflow.status, 'active')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'mission.plan reload never mutates the closed archive')
    const view = await readDag(harness, { limit: 5, revisionLimit: 1, revisionOffset: expected.revisions, attemptLimit: 1 })
    assert.equal(view.planRevisions.total, expected.revisions + 1)
    assert.equal(view.planRevisions.complete, true)
    assert.deepEqual(view.planRevisions.entries, [expected.revisions + 1])
    assert.equal(view.planAttempts.total, expected.attempts)
    assert.equal(view.planEvidence.total, expected.evidence)
  })
})

test('#453 non-plan terminal archive/restore behavior is unchanged and creates no plan-cycle archive', async () => {
  await withHarness(async (harness) => {
    const { tower } = harness
    const old = Date.now() - 60 * 24 * 60 * 60 * 1000
    await editState(tower, (state) => {
      assert.equal(state.plan, undefined, 'fresh non-plan repository has no plan slice')
      state.missions.push({
        id: 'M1',
        title: 'Plain terminal mission',
        kind: 'build',
        status: 'merged',
        scope: ['src/a.js'],
        deps: [],
        tasks: [{ text: 'plain task', status: 'done' }],
        blockers: [],
        notes: [],
        owner: 'plain-worker',
        reviewPolicy: 'required-clean',
        mergedAt: old,
        mergedCommit: 'a'.repeat(40),
        updatedAt: old,
        worktree: null,
        worktreeRemovedAt: old,
        completionReport: { report: 'PLAIN_ARCHIVE_PAYLOAD', by: 'plain-worker', at: old, checks: [] },
      })
      state.reviews = [{ id: 'R1', seq: 1, missionId: 'M1', branch: 'tower/m1-plain', round: 1, status: 'clean', mergeVerdict: 'merge', reviewedCommit: 'c'.repeat(40), at: old, reviewer: 'reviewer-1', reviewerRole: 'reviewer' }]
    })
    const swept = await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const result = await sweepArchive(tower, state, { now: Date.now(), force: true })
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      return result
    })
    assert.equal(swept.written, true)
    assert.deepEqual(swept.archived, ['M1'])
    const hot = await tower.load({ persist: false })
    assert.equal(hot.missions.length, 0)
    assert.equal(hot.plan, undefined)
    const index = await tower.deps.archive.readIndex(tower.deps.store, tower.paths)
    assert.equal(index.ok, true)
    assert.deepEqual(index.missions.map((entry) => entry.id), ['M1'])
    const entry = await tower.deps.archive.readEntry(tower.deps.store, tower.paths, 'M1')
    assert.equal(entry.ok, true)
    assert.equal(entry.entry.mission.completionReport.report, 'PLAIN_ARCHIVE_PAYLOAD')
    assert.equal(entry.entry.reviews.length, 1)
    assert.equal(fs.existsSync(path.join(tower.paths.dir, 'archive', 'plan-cycles')), false, 'non-plan archive creates no plan-cycle archive')
  })
})

/**
 * Realistic cycle with one accepted manual worker completion archived by a
 * real closing tick. The worker row/attempt stay bound so late payloads are
 * arbitrated against the archived terminal receipt.
 */
async function completeManualCycle(harness, report = 'accepted completion for the archived cycle') {
  await planMissions(harness, [{ title: 'Archive completion M1', scope: ['src/a.js'], tasks: ['a'] }])
  const manual = await spawnManual(harness, 'M1')
  const state0 = await harness.tower.load({ persist: false })
  const worktree = state0.missions.find((mission) => mission.id === 'M1').worktree
  fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 42\n')
  git(worktree.path, ['add', 'src/a.js'])
  git(worktree.path, ['commit', '-m', 'archived cycle completion work'])
  const taskDone = await callFacade(harness.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', manual.workerExec)
  assert.equal(taskDone.ok, true, taskDone.output)
  const completed = await callFacade(harness.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report, async: false })})`, manual.workerExec)
  assert.equal(completed.ok, true, completed.output)
  const after = await harness.tower.load({ persist: false })
  const mission = after.missions.find((entry) => entry.id === 'M1')
  const attempt = after.plan.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
  assert.equal(mission.status, 'completed')
  assert.equal(attempt.state, 'terminal')
  assert.equal(attempt.terminalOutcome, 'completed')
  const closeNow = Date.now() + 50_000
  await closeCampaign(harness, closeNow)
  const closed = await harness.tower.load({ persist: false })
  assert.equal(closed.plan.cycle.status, 'closed')
  assert.equal(closed.plan.attemptLog, undefined)
  return { manual, missionId: 'M1', report, attemptId: attempt.attemptId, closeNow }
}

test('#453 F372-1 late conflicting completion after close is arbitrated against the archived attempt, quarantined and retained; duplicate receipt replays without reopening', async () => {
  await withHarness(async (harness) => {
    const fx = await completeManualCycle(harness)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const archivedBytes = fs.readFileSync(file)
    const closedText = stateText(harness.tower)
    const closed = await harness.tower.load({ persist: false })
    const archivedDoc = readJson(file)
    const archivedAttempt = archivedDoc.authority.attemptLog.find((entry) => entry.attemptId === fx.attemptId)
    assert.equal(archivedAttempt.state, 'terminal')
    assert.equal(archivedAttempt.terminalOutcome, 'completed')
    assert.equal(archivedAttempt.terminalReceipt.requestDigest, completionRequestDigest({ missionId: 'M1', report: fx.report, async: false }))
    assert.equal(archivedAttempt.quarantine, undefined, 'archived terminal receipt starts with no quarantine')

    // Accepted duplicate retry after close: the archived receipt is returned
    // with no state write and without reopening the compact closed cycle.
    const duplicatePayload = { missionId: 'M1', report: fx.report, async: false }
    const dupProjection = '({ ok: r.ok, duplicate: r.fields?.duplicate === true, receiptId: r.fields?.receipt?.receiptId, attemptId: r.fields?.planAttemptReceipt?.attemptId, code: r.fields?.code })'
    const duplicate = await callProjected(harness, `tower.mission.complete(${JSON.stringify(duplicatePayload)})`, fx.manual.workerExec, dupProjection)
    assert.equal(duplicate.ok, true, JSON.stringify(duplicate))
    assert.equal(duplicate.duplicate, true, JSON.stringify(duplicate))
    assert.equal(duplicate.receiptId, archivedAttempt.terminalReceipt.receiptId, 'duplicate retry after close returns the archived receipt')
    assert.equal(duplicate.attemptId, fx.attemptId)
    assert.equal(stateText(harness.tower), closedText, 'duplicate retry after close writes no state')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'duplicate retry after close leaves the archive byte-identical')

    // Direct post-close arbitration regression: the hydrated read sees the
    // exact archived attempt the pre-close evaluation saw; the pure input is
    // never mutated and raw closed state keeps only the compact pointer.
    const conflictingPayload = { missionId: 'M1', report: 'late conflicting completion after close', async: false }
    const hydrated = await hydrateClosedPlanForRead(harness.tower, closed)
    const guard = evaluateWorkerCompletionInState(hydrated, hydrated.missions.find((entry) => entry.id === 'M1'), { ...conflictingPayload, agentId: fx.manual.row.agentId })
    assert.equal(guard.action, 'reject')
    assert.equal(guard.quarantine?.attemptId, fx.attemptId)
    assert.equal(guard.quarantine?.input?.kind, 'conflicting-terminal')
    assert.equal(hydrated.plan.attemptLog.filter((entry) => entry.attemptId === fx.attemptId).length, 1)
    assert.equal(closed.plan.attemptLog, undefined, 'hydration never mutates the compact closed snapshot')

    // Public late conflicting completion after close: refused, and the
    // quarantine is appended to the archived attempt after reloading the
    // complete archived authority into a reopened subsequent cycle.
    const refusalProjection = '({ ok: r.ok, code: r.fields?.code, reason: r.fields?.details?.reason, output: String(r.output ?? "") })'
    const conflict = await callProjected(harness, `tower.mission.complete(${JSON.stringify(conflictingPayload)})`, fx.manual.workerExec, refusalProjection)
    assert.equal(conflict.ok, false, JSON.stringify(conflict))
    assert.equal(conflict.code, 'invalid-transition')
    assert.equal(conflict.reason, 'plan-attempt-terminal')
    assert.match(String(conflict.output), /already recorded terminal outcome completed|conflicting|quarantin/i)
    const reopened = await harness.tower.load({ persist: false })
    assert.equal(reopened.plan.cycle.status, 'open')
    assert.equal(reopened.plan.cycle.seq, 2)
    assert.equal(reopened.plan.cycle.reopenedFrom, 'plan-cycle-1')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'the closed epoch archive stays immutable when a late record reopens authority')
    const restored = reopened.plan.attemptLog.filter((entry) => entry.attemptId === fx.attemptId)
    assert.equal(restored.length, 1, 'archived attempt restored exactly once, never duplicated')
    assert.equal(restored[0].terminalOutcome, 'completed')
    assert.equal(restored[0].terminalReceipt.requestDigest, archivedAttempt.terminalReceipt.requestDigest, 'terminal receipt retained verbatim')
    assert.equal(restored[0].quarantine.length, 1, 'late conflicting completion is retained as one quarantine record')
    assert.equal(restored[0].quarantine[0].kind, 'conflicting-terminal')
    assert.equal(restored[0].quarantine[0].requestDigest, completionRequestDigest(conflictingPayload))
    assert.equal(reopened.plan.attemptSeq, archivedDoc.authority.attemptSeq)
    assert.deepEqual(reopened.plan.revisionLog, archivedDoc.authority.revisionLog)
    assert.deepEqual(reopened.plan.evidenceLog, archivedDoc.authority.evidenceLog)
    assert.equal(reopened.plan.legacyResolutions, archivedDoc.authority.legacyResolutions)

    // A duplicate original retry on the reopened cycle still returns its
    // recorded receipt without mutating the retained quarantine record.
    const beforeDuplicate = stateText(harness.tower)
    const duplicateAgain = await callProjected(harness, `tower.mission.complete(${JSON.stringify(duplicatePayload)})`, fx.manual.workerExec, dupProjection)
    assert.equal(duplicateAgain.ok, true, JSON.stringify(duplicateAgain))
    assert.equal(duplicateAgain.duplicate, true, JSON.stringify(duplicateAgain))
    assert.equal(stateText(harness.tower), beforeDuplicate, 'duplicate receipt after reopen writes nothing')

    // The next closing tick archives the reopened cycle as the next immutable
    // archive: the earlier archive is untouched and the quarantine record is
    // retained exactly once in the complete new archive.
    const ticked = await harness.tick({ now: Date.now() + 130_000, executeActions: false })
    assert.equal(ticked.changed, true, JSON.stringify(ticked))
    assert.equal(ticked.planCycleArchive?.archiveId, 'plan-cycle-2')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'plan-cycle-1 remains byte-identical after the next close')
    const doc2 = readJson(cycleFile(harness.tower, 'plan-cycle-2'))
    assert.equal(doc2.cycleSeq, 2)
    assert.equal(doc2.authority.planRevision, archivedDoc.authority.planRevision)
    const archivedAgain = doc2.authority.attemptLog.filter((entry) => entry.attemptId === fx.attemptId)
    assert.equal(archivedAgain.length, 1)
    assert.equal(archivedAgain[0].quarantine.length, 1)
    assert.equal(archivedAgain[0].quarantine[0].kind, 'conflicting-terminal')
    assert.deepEqual(doc2.authority.revisionLog, archivedDoc.authority.revisionLog)
    assert.equal(doc2.authority.attemptSeq, archivedDoc.authority.attemptSeq)
    const closedAgain = await harness.tower.load({ persist: false })
    assert.equal(closedAgain.plan.cycle.status, 'closed')
    assert.equal(closedAgain.plan.cycle.seq, 2)
    assert.equal(closedAgain.plan.cycle.archiveId, 'plan-cycle-2')
    assert.equal(closedAgain.plan.cycle.reopenedFrom, 'plan-cycle-1')
    const settledText = stateText(harness.tower)
    const laterTick = await harness.tick({ now: Date.now() + 140_000, executeActions: false })
    assert.equal(laterTick.changed, false)
    assert.equal(stateText(harness.tower), settledText)
  })
})

test('#453 F372-1 operator choices after close resolve the archived attempt: duplicate receipt returns, new choice refuses truthfully as terminal (never "not retained")', async () => {
  await withHarness(async (harness) => {
    const { ids } = await buildHistory(harness, { revisions: 4, attempts: 6, evidence: 3, terminalQuarantine: 2, fencedQuarantine: 1 })
    await closeCampaign(harness, Date.now() + 90_000)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const archivedBytes = fs.readFileSync(file)
    const closedText = stateText(harness.tower)
    const archivedDoc = readJson(file)

    // The released archived fenced attempt already recorded return-for-retry
    // before close: repeating that choice after close returns its recorded
    // receipt (duplicate:true) without writing or reopening the cycle.
    const duplicateChoice = await callFacade(
      harness.tools,
      `tower.agent.returnForRetry(${JSON.stringify({ attemptId: ids.m1AttemptId, reason: 'repeat archived choice after close', callRef: 'after-close-duplicate' })})`,
      harness.exec,
    )
    assert.equal(duplicateChoice.ok, true, duplicateChoice.output)
    assert.equal(duplicateChoice.fields.duplicate, true, JSON.stringify(duplicateChoice))
    const archivedReleased = archivedDoc.authority.attemptLog.find((entry) => entry.attemptId === ids.m1AttemptId)
    assert.equal(duplicateChoice.fields.receiptId, `plan-choice-return-for-retry-${archivedReleased.seq}`)
    assert.equal(stateText(harness.tower), closedText, 'duplicate operator choice after close writes no state')
    assert.deepEqual(fs.readFileSync(file), archivedBytes)

    // A new choice on the archived confirmed-stopped fenced attempt is refused
    // for its real domain reason (terminal mission), never with the misleading
    // "not retained" missing-attempt refusal produced by a stripped hot plan.
    const refusedChoice = await callFacade(
      harness.tools,
      `tower.agent.returnForRetry(${JSON.stringify({ attemptId: ids.m2AttemptId, reason: 'attempt new choice on archived fenced attempt', callRef: 'after-close-new-choice' })})`,
      harness.exec,
    )
    assert.equal(refusedChoice.ok, false, refusedChoice.output)
    assert.equal(refusedChoice.fields.code, 'invalid-transition')
    assert.equal(refusedChoice.fields.details?.reason, 'plan-node-terminal')
    assert.doesNotMatch(String(refusedChoice.output), /not retained|plan-attempt-missing/i)
    assert.equal(stateText(harness.tower), closedText, 'refused operator choice after close writes no state')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'refused operator choice after close leaves the archive unchanged')

    // Read-side rehydration shows the archived fenced attempt and its confirmed stop.
    const hydrated = await hydrateClosedPlanForRead(harness.tower, await harness.tower.load({ persist: false }))
    const fenced = hydrated.plan.attemptLog.find((entry) => entry.attemptId === ids.m2AttemptId)
    assert.ok(fenced, 'archived fenced attempt is resolvable from the archive')
    assert.equal(fenced.state, 'fenced')
    assert.ok(fenced.fence && fenced.confirmedStop)
  })
})

/**
 * Plan M1 merged with one active scheduler-owned attempt that reconciliation
 * observes with tick-local timestamps. Used to reproduce the crash between
 * archive commit and compact state commit that previously wedged the cycle.
 */
async function activeAttemptCloseFixture(harness) {
  await planMissions(harness, [{ title: 'Archive continuity active attempt M1', scope: ['src/a.js'], tasks: ['a'] }])
  const T0 = Date.now() + 1000
  await editState(harness.tower, (state, now) => {
    const at = Number.isFinite(now) ? now : Date.now()
    const minted = appendScheduledPlanAttempt(state, { actionId: 'closing-active-attempt', missionId: 'M1', role: 'worker', requestedAt: at }, at)
    assert.equal(minted.created, true)
    linkPlanAttemptRuntimeInState(state, {
      planAttemptId: minted.attempt.attemptId,
      agentId: 'agent-live-at-close',
      rosterName: 'worker-m1',
      dispatchOutcome: 'accepted',
    })
    const mission = state.missions.find((entry) => entry.id === 'M1')
    mission.status = 'merged'
    mission.mergedAt = at
    mission.mergedCommit = 'a'.repeat(40)
    mission.updatedAt = at
  })
  return { attemptId: 'plan-attempt-1-M1-worker', T0 }
}

function liveObservationAt(now, attemptId) {
  return {
    status: 'available',
    source: 'host.subagent-catalog.listDescendants',
    observedAt: now,
    checkedAt: now,
    attempts: { [attemptId]: { outcome: 'live', reason: 'catalog-activity-running' } },
  }
}

test('#453 F372-1 post-close review arbitration sees the archived reviewer attempt: identical retry returns its receipt, a late conflicting verdict quarantines on that attempt', async () => {
  await withHarness(async (harness) => {
    await planMissions(harness, [{ title: 'Archived reviewer arbitration M1', scope: ['src/a.js'], tasks: ['a'] }])
    const tip = 'a'.repeat(40)
    const accepted = { missionId: 'M1', status: 'clean', merge: 'merge', findings: [], checks: [], notes: [], tip }
    const acceptedDigest = reviewRequestDigest(accepted)
    let workerId = ''
    let reviewerId = ''
    await editState(harness.tower, (state, now) => {
      const at = now
      const mintedWorker = appendScheduledPlanAttempt(state, { actionId: 'review-fixture-worker', missionId: 'M1', role: 'worker', requestedAt: at }, at)
      assert.equal(mintedWorker.created, true)
      workerId = mintedWorker.attempt.attemptId
      linkPlanAttemptRuntimeInState(state, { planAttemptId: workerId, agentId: 'agent-worker-rv', rosterName: 'worker-rv', dispatchOutcome: 'accepted' })
      const workerSettled = settlePlanAttemptInState(state, {
        attemptId: workerId,
        outcome: 'completed',
        at: at + 1,
        detail: 'archived worker completion',
        terminalActor: 'worker-rv',
        terminalRole: 'worker',
        requestDigest: completionRequestDigest({ missionId: 'M1', report: 'archived worker completion' }),
        evidenceRefs: ['completion:M1'],
        ref: 'tower_complete',
      })
      assert.equal(workerSettled.status, 'terminalized')
      const mintedReviewer = appendScheduledPlanAttempt(state, { actionId: 'review-fixture-reviewer', missionId: 'M1', role: 'reviewer', requestedAt: at + 2 }, at + 2)
      assert.equal(mintedReviewer.created, true, 'reviewer attempt is minted against the archived worker subject')
      reviewerId = mintedReviewer.attempt.attemptId
      linkPlanAttemptRuntimeInState(state, { planAttemptId: reviewerId, agentId: 'agent-reviewer-rv', rosterName: 'reviewer-rv', dispatchOutcome: 'accepted' })
      const reviewerSettled = settlePlanAttemptInState(state, {
        attemptId: reviewerId,
        outcome: 'completed',
        at: at + 3,
        detail: 'archived reviewer verdict clean/merge',
        terminalActor: 'reviewer-rv',
        terminalRole: 'reviewer',
        requestDigest: acceptedDigest,
        rawRequestDigest: acceptedDigest,
        evidenceRefs: ['review:rv-1', `worker:${workerId}`],
        ref: 'review:rv-1',
      })
      assert.equal(reviewerSettled.status, 'terminalized')
      state.roster = [...(state.roster ?? []), { name: 'reviewer-rv', agentId: 'agent-reviewer-rv', role: 'reviewer', missionId: 'M1', state: 'inactive', planAttemptId: reviewerId }]
    })
    await closeCampaign(harness, Date.now() + 100_000)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const archivedBytes = fs.readFileSync(file)
    const archivedDoc = readJson(file)
    const archivedReviewer = archivedDoc.authority.attemptLog.find((entry) => entry.attemptId === reviewerId)
    assert.equal(archivedReviewer.state, 'terminal')
    assert.equal(archivedReviewer.terminalOutcome, 'completed')
    assert.equal(archivedReviewer.terminalReceipt.requestDigest, acceptedDigest)
    const rawClosed = await harness.tower.load({ persist: false })
    assert.equal(rawClosed.plan.cycle.status, 'closed')
    assert.equal(rawClosed.plan.attemptLog, undefined)
    const hydrated = await hydrateClosedPlanForRead(harness.tower, rawClosed)
    const mission = hydrated.missions.find((entry) => entry.id === 'M1')
    const caller = { name: 'reviewer-rv', agentId: 'agent-reviewer-rv', role: 'reviewer', missionId: 'M1' }
    const reviewer = hydrated.plan.attemptLog.find((entry) => entry.attemptId === reviewerId)
    assert.ok(reviewer, 'archived reviewer attempt is visible to post-close arbitration')
    assert.equal(reviewer.inputSnapshot.review.subject.attemptId, workerId, 'archived reviewer subject still names the worker attempt')

    const duplicate = evaluateReviewSubmissionInState(hydrated, mission, caller, { ...accepted, reviewerName: 'reviewer-rv', reviewerRole: 'reviewer', rawRequestDigest: acceptedDigest })
    assert.equal(duplicate.action, 'duplicate')
    assert.equal(duplicate.receipt.attemptId, reviewerId)
    assert.equal(duplicate.receipt.requestDigest, acceptedDigest)

    const conflicting = { ...accepted, merge: 'hold', rawRequestDigest: 'b'.repeat(64), reviewerName: 'reviewer-rv', reviewerRole: 'reviewer' }
    const guard = evaluateReviewSubmissionInState(hydrated, mission, caller, conflicting)
    assert.equal(guard.action, 'reject')
    assert.equal(guard.quarantine?.attemptId, reviewerId)
    assert.equal(guard.quarantine?.input?.kind, 'conflicting-terminal')
    assert.equal(guard.quarantine?.input?.role, 'reviewer')
    assert.match(String(guard.error?.message), /already recorded terminal outcome completed|conflicting second verdict/i)
    assert.equal(rawClosed.plan.attemptLog, undefined, 'arbitration hydration never mutates the compact closed snapshot')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'post-close review arbitration writes nothing to the archive')
  })
})

test('#453 F372-1 late Host cancellation annotation on an archived fenced attempt reloads authority and appends without rewriting the archive', async () => {
  await withHarness(async (harness) => {
    await planMissions(harness, [{ title: 'Fence annotation M1', scope: ['src/a.js'], tasks: ['a'] }])
    const manual = await spawnManual(harness, 'M1')
    await editState(harness.tower, (state, now) => {
      const fenced = fencePlanAttemptInState(state, {
        attemptId: manual.attempt.attemptId,
        actor: { name: 'tower', role: 'tower' },
        ref: 'operator:fence-before-archive',
        reason: 'simulated crash after fence before Host cancellation outcome was annotated',
        at: now,
      })
      assert.equal(fenced.changed, true)
    })
    await closeCampaign(harness, Date.now() + 110_000)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const archivedBytes = fs.readFileSync(file)
    const archivedDoc = readJson(file)
    const archivedFenced = archivedDoc.authority.attemptLog.find((entry) => entry.attemptId === manual.attempt.attemptId)
    assert.equal(archivedFenced.state, 'fenced')
    assert.equal(archivedFenced.cancellation.hostOutcome, 'pending')
    assert.equal(archivedFenced.confirmedStop, undefined)

    const at = Date.now() + 120_000
    const annotated = await recordPlanAttemptCancellationOutcome(harness.tower, { attemptId: manual.attempt.attemptId, hostOutcome: 'timeout', at, hostRef: 'host-cancel-late-1' })
    assert.equal(annotated.changed, true, 'archived pending fenced attempt accepts its late Host outcome annotation')
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'the closed epoch archive remains immutable')
    const reopened = await harness.tower.load({ persist: false })
    assert.equal(reopened.plan.cycle.status, 'open')
    assert.equal(reopened.plan.cycle.seq, 2)
    assert.equal(reopened.plan.cycle.reopenedFrom, 'plan-cycle-1')
    assert.deepEqual(reopened.plan.revisionLog, archivedDoc.authority.revisionLog)
    assert.equal(reopened.plan.attemptSeq, archivedDoc.authority.attemptSeq)
    const restored = reopened.plan.attemptLog.filter((entry) => entry.attemptId === manual.attempt.attemptId)
    assert.equal(restored.length, 1, 'archived fenced attempt restored exactly once')
    assert.equal(restored[0].state, 'fenced')
    assert.deepEqual(restored[0].fence, archivedFenced.fence, 'fence record retained verbatim')
    assert.deepEqual(restored[0].ownershipHistory, archivedFenced.ownershipHistory)
    assert.equal(restored[0].cancellation.hostOutcome, 'timeout')
    assert.equal(restored[0].cancellation.hostRecordedAt, at)
    assert.equal(restored[0].cancellation.hostRef, 'host-cancel-late-1')
    assert.equal(restored[0].cancellation.intent, archivedFenced.cancellation.intent)
    assert.equal(restored[0].cancellation.requested, true)
  })
})

test('#453 F372-2 closing tick commits reconciled recovery authority before the archive; crash after archive commit retries by adopting it (no timestamp wedge, no duplicate/lost record)', async () => {
  await withHarness(async (harness) => {
    const { attemptId, T0 } = await activeAttemptCloseFixture(harness)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const realWriteState = harness.tower.writeState
    let crashed = false
    harness.tower.writeState = async function crashCompactAfterArchive(state, held) {
      if (!crashed && state?.plan?.cycle?.status === 'closed') {
        crashed = true
        throw new Error('simulated crash after archive commit before compact state write')
      }
      return realWriteState.call(this, state, held)
    }
    await assert.rejects(() => harness.tick({ now: T0, executeActions: false }), /simulated crash after archive commit/)
    harness.tower.writeState = realWriteState
    assert.equal(crashed, true, 'the compact state write after the archive commit was reached')

    // The reconciled pre-close snapshot was durably committed before the
    // archive write, so disk and archive carry the SAME complete authority.
    assert.equal(fs.existsSync(file), true, 'complete archive committed before the state crash')
    const archivedBytes = fs.readFileSync(file)
    const document = readJson(file)
    assert.equal(document.archiveId, 'plan-cycle-1')
    assert.equal(document.cycleSeq, 1)
    assert.equal(document.authority.attemptLog.length, 1)
    const archivedAttempt = document.authority.attemptLog[0]
    assert.equal(archivedAttempt.attemptId, attemptId)
    assert.equal(archivedAttempt.state, 'active')
    assert.equal(archivedAttempt.recovery.recordedAt, T0, 'archive records the first reconciled observation time')
    const diskAfterCrash = readJson(harness.tower.paths.state)
    assert.equal(diskAfterCrash.scheduler.workflow.status, 'completed')
    assert.equal(diskAfterCrash.plan.cycle, undefined, 'compact state commit crashed; cycle not marked closed yet')
    assert.equal(diskAfterCrash.plan.attemptLog.length, 1)
    assert.deepEqual(diskAfterCrash.plan.attemptLog[0].recovery, archivedAttempt.recovery, 'committed hot authority equals archived authority exactly')
    const preState = await Tower.open(harness.repo)
    const readableBefore = await preState.load({ persist: false })
    assert.equal(readableBefore.plan.attemptLog.length, 1, 'fresh reopen after crash sees the complete hot snapshot, never partial history')

    // Retry at a later tick time with a DIFFERENT fresh observation (live):
    // the committed archive is adopted byte-for-byte and its observation is
    // never rewritten or duplicated by the retry.
    const T1 = T0 + 4000
    const retry = await harness.tick({ now: T1, executeActions: false, recoveryObservation: liveObservationAt(T1, attemptId) })
    assert.equal(retry.changed, true, JSON.stringify(retry))
    assert.equal(retry.planCycleArchive?.archived, true)
    assert.equal(retry.planCycleArchive?.archiveId, 'plan-cycle-1')
    assert.equal(retry.planCycleArchive?.replay, true)
    assert.equal(retry.planCycleArchive?.adopted, true)
    assert.deepEqual(fs.readFileSync(file), archivedBytes, 'retry adopts the existing archive without rewriting a byte')
    const closed = await Tower.open(harness.repo)
    const disk = await closed.load({ persist: false })
    assert.equal(disk.plan.cycle.status, 'closed')
    assert.equal(disk.plan.cycle.seq, 1)
    assert.equal(disk.plan.cycle.archiveId, 'plan-cycle-1')
    assert.equal(disk.plan.cycle.archiveDigest, document.authorityDigest)
    assert.equal(disk.plan.cycle.closedAt, T0)
    assert.equal(disk.plan.attemptLog, undefined)
    assert.equal(disk.scheduler.workflow.status, 'completed')

    // Later ticks are strict no-ops: no duplicate archive, record, rewrite or revision.
    const settledText = stateText(harness.tower)
    const later = await harness.tick({ now: T1 + 5000, executeActions: false, recoveryObservation: liveObservationAt(T1 + 5000, attemptId) })
    assert.equal(later.changed, false)
    assert.equal(later.skipped, 'plan-cycle-closed')
    assert.equal(stateText(harness.tower), settledText)
    assert.deepEqual(fs.readFileSync(file), archivedBytes)
    const reread = readJson(file)
    assert.equal(reread.authority.attemptLog.length, 1)
    assert.equal(reread.authority.attemptLog[0].attemptId, attemptId)
    assert.equal(reread.authority.attemptLog[0].recovery.recordedAt, T0)
    const view = await readDag(harness, { limit: 1, attemptLimit: 5, evidenceOffset: 0, evidenceLimit: 1 })
    assert.equal(view.plan.cycle.status, 'closed')
    assert.equal(view.planAttempts.total, 1)
  })
})

test('#453 F372-2 crash after the persisted reconciliation phase but before archive commit retries cleanly and archives the committed snapshot once', async () => {
  await withHarness(async (harness) => {
    const { attemptId, T0 } = await activeAttemptCloseFixture(harness)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const archive = harness.tower.deps.archive
    const realWritePlanCycle = archive.writePlanCycle
    let failed = false
    archive.writePlanCycle = async (...args) => {
      if (!failed) {
        failed = true
        return { ok: false, count: 0, error: 'simulated archive crash before rename' }
      }
      return realWritePlanCycle.apply(archive, args)
    }
    const failedTick = await harness.tick({ now: T0, executeActions: false })
    archive.writePlanCycle = realWritePlanCycle
    assert.equal(failed, true, 'archive write was attempted after persisting the reconciled phase')
    assert.equal(failedTick.changed, true)
    assert.match(String(failedTick.planCycleArchiveError), /simulated archive crash before rename/)
    assert.equal(fs.existsSync(file), false, 'no partial archive exists after the failed write')
    const disk = readJson(harness.tower.paths.state)
    assert.equal(disk.scheduler.workflow.status, 'completed')
    assert.equal(disk.plan.cycle, undefined, 'failed archive never marks the cycle closed')
    assert.equal(disk.plan.attemptLog.length, 1, 'complete hot authority is retained while closing is incomplete')
    assert.equal(disk.plan.attemptLog[0].recovery.recordedAt, T0, 'reconciled observation was persisted while authority was still hot')

    // Retry succeeds once; the archive is built from the committed snapshot
    // and keeps its reconciliation timestamp instead of a later tick time.
    const retry = await harness.tick({ now: T0 + 6000, executeActions: false })
    assert.equal(retry.changed, true, JSON.stringify(retry))
    assert.equal(retry.planCycleArchive?.archived, true)
    assert.equal(retry.planCycleArchive?.archiveId, 'plan-cycle-1')
    assert.equal(fs.existsSync(file), true)
    const document = readJson(file)
    assert.equal(document.authority.attemptLog.length, 1)
    assert.equal(document.authority.attemptLog[0].attemptId, attemptId)
    assert.equal(document.authority.attemptLog[0].recovery.recordedAt, T0)
    const closed = await Tower.open(harness.repo)
    const settled = await closed.load({ persist: false })
    assert.equal(settled.plan.cycle.status, 'closed')
    assert.equal(settled.plan.cycle.seq, 1)
    assert.equal(settled.plan.cycle.archiveDigest, document.authorityDigest)
    assert.equal(settled.plan.attemptLog, undefined)
    const bytes = fs.readFileSync(file)
    const later = await harness.tick({ now: T0 + 12000, executeActions: false })
    assert.equal(later.changed, false)
    assert.deepEqual(fs.readFileSync(file), bytes)
    assert.equal(readJson(file).authority.attemptLog.length, 1)
  })
})

test('#453 F372-2 a legal late record landing after an archive-only crash is preserved by the next cycle archive (never silently lost or overwritten)', async () => {
  // Realistic archive-only crash window: archive commits first, compact state
  // write crashes, disk still keeps the complete hot authority of the
  // pre-close snapshot with workflow active.
  const second = await makeTransferHarness(CONFIG)
  registerComponent('tower-archive')
  try {
      await planMissions(second, [{ title: 'Archive crash extension M1', scope: ['src/a.js'], tasks: ['a'] }])
      const manual = await spawnManual(second, 'M1')
      const st0 = await second.tower.load({ persist: false })
      const worktree = st0.missions.find((mission) => mission.id === 'M1').worktree
      fs.writeFileSync(path.join(worktree.path, 'src', 'a.js'), 'export const a = 43\n')
      git(worktree.path, ['add', 'src/a.js'])
      git(worktree.path, ['commit', '-m', 'archive-only crash work'])
      const done = await callFacade(second.tools, 'tower.mission.update({ missionId: "M1", taskDone: "a" })', manual.workerExec)
      assert.equal(done.ok, true, done.output)
      const completed = await callFacade(second.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'accepted archive crash completion', async: false })})`, manual.workerExec)
      assert.equal(completed.ok, true, completed.output)
      const attemptId = manual.attempt.attemptId
      const closeNow = Date.now() + 50_000
      await editState(second.tower, (state, now) => {
        const mission = state.missions.find((entry) => entry.id === 'M1')
        mission.status = 'merged'
        mission.mergedAt = now
        mission.mergedCommit = 'a'.repeat(40)
        mission.updatedAt = now
      })
      const file1 = cycleFile(second.tower, 'plan-cycle-1')
      const realWriteState = second.tower.writeState
      let crashed = false
      second.tower.writeState = async function crashArchiveOnlyCompact(state, held) {
        if (!crashed && state?.plan?.cycle?.status === 'closed') {
          crashed = true
          throw new Error('simulated crash after archive commit before compact state write')
        }
        return realWriteState.call(this, state, held)
      }
      await assert.rejects(() => second.tick({ now: closeNow, executeActions: false }), /simulated crash after archive commit/)
      second.tower.writeState = realWriteState
      assert.equal(crashed, true)
      const firstBytes = fs.readFileSync(file1)
      const firstDoc = readJson(file1)
      assert.equal(firstDoc.authority.attemptLog.length, 1)
      assert.equal(firstDoc.authority.attemptLog[0].quarantine, undefined)
      const diskAfterCrash = readJson(second.tower.paths.state)
      assert.equal(diskAfterCrash.scheduler.workflow.status, 'active')
      assert.equal(diskAfterCrash.plan.cycle, undefined)
      assert.equal(diskAfterCrash.plan.attemptLog.length, 1)

      // A legitimate late conflicting completion lands while the crashed
      // close has not compacted the still-open hot authority: it is retained
      // as quarantine on the durable attempt.
      const late = await callFacade(second.tools, `tower.mission.complete(${JSON.stringify({ missionId: 'M1', report: 'legitimate late conflicting report during crash window', async: false })})`, manual.workerExec)
      assert.equal(late.ok, false, late.output)
      const afterLate = await second.tower.load({ persist: false })
      assert.equal(afterLate.scheduler.workflow.status, 'active')
      assert.equal(afterLate.plan.cycle, undefined)
      const hotAttempt = afterLate.plan.attemptLog.find((entry) => entry.attemptId === attemptId)
      assert.equal(hotAttempt.quarantine?.length, 1, 'late quarantine landed on the still-open hot authority')
      assert.equal(hotAttempt.quarantine[0].kind, 'conflicting-terminal')

      // Retry at a later time: archive plan-cycle-1 is immutable and already
      // committed for the earlier snapshot, so the complete current authority
      // is archived as plan-cycle-2 (reopenedFrom plan-cycle-1) and the state
      // closes on it. No record is lost, duplicated or overwritten.
      const retry = await second.tick({ now: closeNow + 7000, executeActions: false })
      assert.equal(retry.changed, true, JSON.stringify(retry))
      assert.equal(retry.planCycleArchive?.archiveId, 'plan-cycle-2')
      assert.deepEqual(fs.readFileSync(file1), firstBytes, 'first archive stays immutable')
      const file2 = cycleFile(second.tower, 'plan-cycle-2')
      const doc2 = readJson(file2)
      assert.equal(doc2.cycleSeq, 2)
      assert.equal(doc2.authority.planRevision, firstDoc.authority.planRevision)
      const secondAttempts = doc2.authority.attemptLog.filter((entry) => entry.attemptId === attemptId)
      assert.equal(secondAttempts.length, 1, 'no duplicate attempt record')
      assert.equal(secondAttempts[0].state, 'terminal')
      assert.equal(secondAttempts[0].quarantine.length, 1, 'legal late quarantine record is preserved in the next archive')
      assert.equal(secondAttempts[0].quarantine[0].kind, 'conflicting-terminal')
      assert.deepEqual(doc2.authority.revisionLog, firstDoc.authority.revisionLog)
      assert.equal(doc2.authority.evidenceLog.length, firstDoc.authority.evidenceLog.length)
      const closed = await second.tower.load({ persist: false })
      assert.equal(closed.plan.cycle.status, 'closed')
      assert.equal(closed.plan.cycle.seq, 2)
      assert.equal(closed.plan.cycle.archiveId, 'plan-cycle-2')
      assert.equal(closed.plan.cycle.reopenedFrom, 'plan-cycle-1')
      assert.equal(closed.plan.attemptLog, undefined)
      const bytes2 = fs.readFileSync(file2)
      const later = await second.tick({ now: closeNow + 15000, executeActions: false })
      assert.equal(later.changed, false)
      assert.deepEqual(fs.readFileSync(file1), firstBytes)
      assert.deepEqual(fs.readFileSync(file2), bytes2)
  } finally {
    second.disposeAll()
    removeTemp(second.root)
  }
})

test('#453 first-commit-wins archive rejects a genuinely different payload for the same cycle id without rewriting it', async () => {
  await withHarness(async (harness) => {
    const { preClose } = await buildHistory(harness, { revisions: 4, attempts: 3, evidence: 2, terminalQuarantine: 2, fencedQuarantine: 1 })
    const closeNow = Date.now() + 95_000
    await closeCampaign(harness, closeNow)
    const file = cycleFile(harness.tower, 'plan-cycle-1')
    const originalBytes = fs.readFileSync(file)
    const original = readJson(file)
    const alteredState = structuredClone(preClose)
    const firstAttempt = alteredState.plan.attemptLog[0]
    appendPlanAttemptQuarantineInState(alteredState, firstAttempt.attemptId, {
      kind: 'late-completion',
      reportedOutcome: 'completed',
      at: closeNow + 5000,
      actor: 'conflict-probe-worker',
      role: 'worker',
      ref: 'tower_complete',
      detail: 'a genuinely different complete authority payload for the same cycle id',
    })
    const alteredPlan = alteredState.plan
    const conflicting = buildPlanCycleArchiveDocument(alteredPlan, { now: closeNow + 5000, cycleSeq: 1 })
    assert.equal(conflicting.archiveId, original.archiveId)
    assert.equal(conflicting.planRevision, original.planRevision)
    assert.notEqual(conflicting.authorityDigest, original.authorityDigest)
    const refused = await writePlanCycle(harness.tower.deps.store, harness.tower.paths, { document: conflicting, now: closeNow + 5000 })
    assert.equal(refused.ok, false)
    assert.match(String(refused.error), /already exists|different authority|refusing to overwrite/i)
    assert.deepEqual(fs.readFileSync(file), originalBytes, 'conflicting payload never overwrites or mutates the committed archive')
    const reread = readJson(file)
    assert.deepEqual(reread, original)
    // The identical payload for the same cycle id is an idempotent replay.
    const replay = await writePlanCycle(harness.tower.deps.store, harness.tower.paths, { document: original, now: closeNow + 9000 })
    assert.equal(replay.ok, true)
    assert.equal(replay.replay, true)
    assert.deepEqual(fs.readFileSync(file), originalBytes)
  })
})

// ---------------------------------------------------------------------------
// R499 / F372-3 + F372-4: unrelated non-plan legacy work after a real closing
// tick must leave the archived plan cycle compact. It never reopens/persists
// the archived authority hot and never causes a duplicate plan-cycle-(N+1).
// ---------------------------------------------------------------------------

/** Real closing tick for a one-node plan; returns the compact closed baseline. */
async function closeSinglePlan(harness) {
  await planMissions(harness, [{ title: 'Closed plan anchor M1', scope: ['src/a.js'], tasks: ['a'] }])
  await editState(harness.tower, (state, at) => {
    const mission = state.missions.find((entry) => entry.id === 'M1')
    mission.status = 'merged'
    mission.mergedAt = at
    mission.mergedCommit = 'a'.repeat(40)
    mission.updatedAt = at
  })
  const ticked = await harness.tick({ now: Date.now() + 50_000, executeActions: false })
  assert.equal(ticked.changed, true, `closing tick must commit the archive transition: ${JSON.stringify(ticked)}`)
  assert.equal(ticked.planCycleArchive?.archiveId, 'plan-cycle-1')
  const closed = await harness.tower.load({ persist: false })
  assert.equal(closed.plan.cycle.status, 'closed')
  assert.equal(closed.plan.attemptLog, undefined)
  const file = cycleFile(harness.tower, 'plan-cycle-1')
  assert.ok(fs.existsSync(file), 'real closing tick wrote plan-cycle-1')
  return {
    cycle: structuredClone(closed.plan.cycle),
    nodes: structuredClone(closed.plan.graph.nodes),
    planRevision: closed.plan.revision,
    file,
    archiveBytes: fs.readFileSync(file),
  }
}

/**
 * Assert the closed cycle is still the compact archive pointer: identical
 * cycle/digest, no hot authority fields, no rewritten/duplicate archive and a
 * still schema-valid state document.
 */
async function assertCycleStaysCompact(harness, baseline, label) {
  const state = await harness.tower.load({ persist: false })
  assert.deepEqual(state.plan.cycle, baseline.cycle, `${label}: closed cycle pointer is unchanged`)
  for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq', 'legacyResolutions']) {
    assert.equal(state.plan[field], undefined, `${label}: plan.${field} stays compact (no archived authority persisted hot)`)
  }
  assert.deepEqual(state.plan.graph.nodes, baseline.nodes, `${label}: retained plan graph is unchanged`)
  assert.equal(state.plan.revision, baseline.planRevision, `${label}: plan revision is unchanged`)
  assert.deepEqual(fs.readFileSync(baseline.file), baseline.archiveBytes, `${label}: archived plan-cycle-1 bytes are byte-identical`)
  assert.equal(fs.existsSync(cycleFile(harness.tower, 'plan-cycle-2')), false, `${label}: no duplicate plan-cycle-2 archive appears`)
  assert.doesNotThrow(() => validateState(structuredClone(state)), `${label}: state remains schema-valid`)
  return state
}

/** Insert one non-plan legacy mission that coexists with the closed plan. */
async function seedLegacyMission(harness, id, scope, status = 'planned') {
  await editState(harness.tower, (state, at) => {
    assert.equal(state.plan.graph.nodes.some((node) => node && node.id === id), false, `${id} is not a plan node`)
    state.missions.push({
      id,
      title: `Legacy non-plan ${id}`,
      kind: 'build',
      scope: [scope],
      tasks: [{ text: 'legacy work', status: 'open' }],
      deps: [],
      context: '',
      references: [],
      reviewPolicy: 'required-clean',
      reviewExemptionReason: '',
      status,
      owner: null,
      blockers: [],
      notes: [],
      reviews: [],
      scopeGeneration: 1,
      createdAt: at,
      updatedAt: at,
    })
  })
}

/**
 * Real non-plan manual spawn after close (no durable plan attempt is minted),
 * then one scoped commit and task_done through the public facade. Returns the
 * live worker identity so the caller can complete/review/merge it.
 */
async function prepareLegacyWorker(harness, id, scope) {
  await seedLegacyMission(harness, id, scope)
  harness.subagents.setHold(true)
  const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: id, reason: `legacy non-plan fixture ${id}` })})`, harness.exec)
  assert.equal(spawned.ok, true, spawned.output)
  assert.equal(spawned.fields.planAttemptId, undefined, 'a non-plan manual spawn mints no durable plan attempt')
  const state = await harness.tower.load({ persist: false })
  const row = workerRow(state, id)
  const mission = state.missions.find((entry) => entry.id === id)
  assert.ok(row && mission?.worktree, 'non-plan legacy worker has a roster row and provisioned worktree')
  assert.equal(row.planAttemptId, undefined, 'non-plan roster row carries no durable planAttemptId')
  const filePath = path.join(mission.worktree.path, ...scope.split('/'))
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `export const legacy${id} = true\n`)
  git(mission.worktree.path, ['add', scope])
  git(mission.worktree.path, ['commit', '-m', `legacy non-plan ${id} work`])
  const workerExec = execForAgent(harness, row.agentId)
  const taskDone = await callFacade(harness.tools, `tower.mission.update(${JSON.stringify({ missionId: id, taskDone: 'legacy work' })})`, workerExec)
  assert.equal(taskDone.ok, true, taskDone.output)
  return { row, mission, workerExec, scope }
}

test('#453 F372-3 non-plan legacy completion after a real closing tick leaves the archived cycle compact and the next tick is a no-op', async () => {
  await withHarness(async (harness) => {
    const baseline = await closeSinglePlan(harness)
    const prepared = await prepareLegacyWorker(harness, 'M3', 'src/c.js')
    await assertCycleStaysCompact(harness, baseline, 'after non-plan spawn/task_done')

    const completed = await callFacade(
      harness.tools,
      `tower.mission.complete(${JSON.stringify({ missionId: 'M3', report: 'legacy non-plan M3 completion after close', async: false })})`,
      prepared.workerExec,
    )
    assert.equal(completed.ok, true, completed.output)
    const afterComplete = await assertCycleStaysCompact(harness, baseline, 'after non-plan completion')
    assert.equal(afterComplete.missions.find((entry) => entry.id === 'M3').status, 'completed')
    assert.equal(afterComplete.plan.attemptLog, undefined, 'completion wrote no plan attempt record hot')

    const settledText = stateText(harness.tower)
    const later = await harness.tick({ now: Date.now() + 200_000, executeActions: false })
    assert.equal(later.changed, false, 'closed plan tick is a strict no-op after non-plan completion')
    assert.equal(later.skipped, 'plan-cycle-closed')
    assert.equal(stateText(harness.tower), settledText, 'the later tick rewrote nothing')
    await assertCycleStaysCompact(harness, baseline, 'after the later tick')
  })
})

test('#453 F372-3 non-plan legacy review and merge after a real closing tick stay compact and create no duplicate archive', async () => {
  await withHarness(async (harness) => {
    const baseline = await closeSinglePlan(harness)
    const prepared = await prepareLegacyWorker(harness, 'M4', 'src/d.js')
    await assertCycleStaysCompact(harness, baseline, 'after non-plan spawn/task_done')

    const completed = await callFacade(
      harness.tools,
      `tower.mission.complete(${JSON.stringify({ missionId: 'M4', report: 'legacy non-plan M4 completion before review', async: false })})`,
      prepared.workerExec,
    )
    assert.equal(completed.ok, true, completed.output)
    await assertCycleStaysCompact(harness, baseline, 'after non-plan completion')

    const verdict = {
      missionId: 'M4',
      status: 'clean',
      merge: 'merge',
      findings: [],
      checks: [],
      decision: 'legacy non-plan M4 reviewed after close',
      breakGlassReason: 'fixture has no independent reviewer for non-plan legacy work',
    }
    const reviewed = await callFacade(harness.tools, `tower.review.submit(${JSON.stringify(verdict)})`, harness.exec)
    assert.equal(reviewed.ok, true, reviewed.output)
    const afterReview = await assertCycleStaysCompact(harness, baseline, 'after non-plan review')
    assert.equal(afterReview.missions.find((entry) => entry.id === 'M4').status, 'completed')
    assert.equal(afterReview.reviews.filter((entry) => entry.missionId === 'M4').length, 1, 'the non-plan review is persisted')
    assert.equal(afterReview.plan.evidenceLog, undefined, 'review wrote no plan evidence record hot')

    // Fixture: the fake Host reports the held non-plan activation settled.
    // (The reservation token map is per Tower instance and the facade opens
    // its own instance, so mark the row/attempt directly; the real
    // recordSpawnOutcome writer is exercised in the F372-4 outcome test below.)
    await editState(harness.tower, (state, at) => {
      const row = state.roster.find((entry) => entry.missionId === 'M4')
      row.state = 'inactive'
      row.outcome = 'completed'
      row.outcomeAt = at
      const attempt = state.attempts.find((entry) => entry.attemptId === prepared.row.lastAttemptId)
      assert.equal(attempt.state, 'started')
      attempt.state = 'ended'
      attempt.endedAt = at
      attempt.at = at
      attempt.cause = 'report'
    })
    const afterOutcome = await assertCycleStaysCompact(harness, baseline, 'after non-plan activation settled')
    assert.equal(afterOutcome.missions.find((entry) => entry.id === 'M4').status, 'completed', 'non-plan settlement does not move the completed mission')

    const merged = await callFacade(harness.tools, `tower.mission.merge(${JSON.stringify({ missionId: 'M4', async: false })})`, harness.exec)
    assert.equal(merged.ok, true, merged.output)
    assert.equal(typeof merged.fields?.mergedCommit, 'string', 'non-plan merge really landed a merge commit')
    const afterMerge = await assertCycleStaysCompact(harness, baseline, 'after non-plan merge')
    assert.equal(afterMerge.missions.find((entry) => entry.id === 'M4').status, 'merged')
    assert.equal(afterMerge.mergeIntent, undefined, 'recorded merge intent was reconciled by the landed merge')
    assert.equal(afterMerge.plan.attemptLog, undefined, 'merge wrote no plan authority hot')

    const later = await harness.tick({ now: Date.now() + 250_000, executeActions: false })
    assert.equal(later.changed, false)
    assert.equal(later.skipped, 'plan-cycle-closed')
    await assertCycleStaysCompact(harness, baseline, 'after the later tick')
  }, { ...CONFIG, review: { mode: 'optional' } })
})

test('#453 F372-4 non-plan operational attempts after close stay compact across begin/end/reconcile with and without a request token', async () => {
  await withHarness(async (harness) => {
    const baseline = await closeSinglePlan(harness)
    const tower = harness.tower
    await seedLegacyMission(harness, 'M5', 'src/e.js', 'active')

    // With a generic operational request token + the planActor manual spawns
    // carry: neither is a durable plan link.
    const withToken = await beginAttempt(tower, {
      missionId: 'M5',
      rosterName: 'worker-m5-token',
      requestId: 'legacy-request-token-1',
      planActor: { name: 'tower', role: 'tower' },
    })
    assert.match(withToken.attemptId, /^attempt-/)
    assert.equal(withToken.planAttemptId, undefined, 'non-plan operational attempt has no durable planAttemptId')
    await assertCycleStaysCompact(harness, baseline, 'after beginAttempt with request token')

    // Without any token, still carrying the manual-spawn planActor flag.
    const withoutToken = await beginAttempt(tower, {
      missionId: 'M5',
      rosterName: 'worker-m5-plain',
      planActor: { name: 'tower', role: 'tower' },
    })
    assert.equal(withoutToken.requestId, undefined)
    assert.equal(withoutToken.planAttemptId, undefined)
    await assertCycleStaysCompact(harness, baseline, 'after beginAttempt without request token')

    const endedToken = await recordAttemptDeath(tower, { attemptId: withToken.attemptId, cause: 'report', detail: 'legacy token attempt ended' })
    assert.equal(endedToken.recorded, true)
    await assertCycleStaysCompact(harness, baseline, 'after recordAttemptDeath with request token')
    const endedPlain = await recordAttemptDeath(tower, { attemptId: withoutToken.attemptId, cause: 'report', detail: 'legacy plain attempt ended' })
    assert.equal(endedPlain.recorded, true)
    await assertCycleStaysCompact(harness, baseline, 'after recordAttemptDeath without request token')

    // An old orphaned non-plan operational attempt carrying a requestId: the
    // authoritative reconciliation path (ForOpenAttempts) must not reopen.
    await seedLegacyMission(harness, 'M6', 'src/f.js', 'active')
    const orphan = await beginAttempt(tower, {
      missionId: 'M6',
      rosterName: 'worker-m6-orphan',
      requestId: 'legacy-orphan-token',
      planActor: { name: 'tower', role: 'tower' },
    })
    await editState(tower, (state) => {
      const row = state.attempts.find((entry) => entry.attemptId === orphan.attemptId)
      row.startedAt = Date.now() - 120_000
    })
    await assertCycleStaysCompact(harness, baseline, 'after orphan begin/backdate')
    const reconciled = await reconcileAttempts(tower, { authoritative: true, activity: {}, detail: 'legacy non-plan orphan observation' })
    assert.deepEqual(reconciled.resolved, [orphan.attemptId], 'authoritative reconciliation ended the old non-plan attempt')
    await assertCycleStaysCompact(harness, baseline, 'after reconcileAttempts')
  })
})

test('#453 F372-4 non-plan release/reap/sweep paths after close stay compact even when the operational row carries a request token', async () => {
  await withHarness(async (harness) => {
    const baseline = await closeSinglePlan(harness)
    const tower = harness.tower

    // releaseRosterReservation: refused pre-flight rollback settles the started
    // operational attempt in the same write.
    await seedLegacyMission(harness, 'M7', 'src/g.js', 'active')
    await editState(tower, (state, at) => {
      state.roster = [...(state.roster ?? []), {
        name: 'worker-m7',
        role: 'worker',
        missionId: 'M7',
        state: 'reserved',
        agentId: null,
        reservationId: 'legacy-reservation-7',
        reservedAt: at - 1000,
        parentSessionId: 'owner-1',
      }]
    })
    const releaseAttempt = await beginAttempt(tower, {
      missionId: 'M7',
      rosterName: 'worker-m7',
      requestId: 'legacy-release-token',
      planActor: { name: 'tower', role: 'tower' },
    })
    await assertCycleStaysCompact(harness, baseline, 'after release attempt begin')
    const released = await releaseRosterReservation(tower, {
      missionId: 'M7',
      name: 'worker-m7',
      reservationId: 'legacy-reservation-7',
      attemptId: releaseAttempt.attemptId,
    })
    assert.equal(released.released, true, JSON.stringify(released))
    assert.equal(released.settledAttemptId, releaseAttempt.attemptId)
    await assertCycleStaysCompact(harness, baseline, 'after releaseRosterReservation')

    // reapStalledReservations: a timed-out pre-flight reservation ends its
    // started operational attempt and deletes the row.
    await seedLegacyMission(harness, 'M8', 'src/h.js', 'active')
    await editState(tower, (state, at) => {
      state.roster.push({
        name: 'worker-m8',
        role: 'worker',
        missionId: 'M8',
        state: 'reserved',
        agentId: null,
        reservationId: 'legacy-reservation-8',
        reservedAt: at - 60_000,
        parentSessionId: 'owner-1',
      })
    })
    const reapAttempt = await beginAttempt(tower, {
      missionId: 'M8',
      rosterName: 'worker-m8',
      requestId: 'legacy-reap-token',
      planActor: { name: 'tower', role: 'tower' },
    })
    await assertCycleStaysCompact(harness, baseline, 'after reap attempt begin')
    const reaped = await reapStalledReservations(tower, { graceMs: 0, now: Date.now() + 1000 })
    assert.ok(reaped.reaped.some((entry) => entry.name === 'worker-m8'), `stalled non-plan reservation was reaped: ${JSON.stringify(reaped)}`)
    assert.ok((reaped.attempts ?? []).includes(reapAttempt.attemptId), 'reap ended the non-plan operational attempt')
    await assertCycleStaysCompact(harness, baseline, 'after reapStalledReservations')

    // sweepRoster: an authoritative catalog observation idles the non-plan row
    // and resolves its started operational attempt in the same write.
    await seedLegacyMission(harness, 'M9', 'src/i.js', 'active')
    await editState(tower, (state, at) => {
      state.roster.push({
        name: 'worker-m9',
        role: 'worker',
        missionId: 'M9',
        state: 'active',
        agentId: 'legacy-sweep-agent',
        parentSessionId: 'owner-1',
        reservedAt: at - 61_000,
        spawnedAt: at - 60_000,
      })
    })
    const sweepAttempt = await beginAttempt(tower, {
      missionId: 'M9',
      rosterName: 'worker-m9',
      requestId: 'legacy-sweep-token',
      planActor: { name: 'tower', role: 'tower' },
    })
    await assertCycleStaysCompact(harness, baseline, 'after sweep attempt begin')
    const swept = await sweepRoster(tower, { staleMs: 1000, activity: { 'legacy-sweep-agent': 'inactive' }, authoritative: true })
    assert.ok((swept.idled ?? []).concat(swept.marked ?? []).includes('worker-m9'), `sweep settled the non-plan roster row: ${JSON.stringify(swept)}`)
    assert.ok((swept.resolved ?? []).includes(sweepAttempt.attemptId), 'sweep resolved the non-plan operational attempt')
    await assertCycleStaysCompact(harness, baseline, 'after sweepRoster')
  })
})

test('#453 F372-4 non-plan spawn outcome after close stays compact when the operational attempt carries a request token', async () => {
  await withHarness(async (harness) => {
    const baseline = await closeSinglePlan(harness)
    const tower = harness.tower
    await seedLegacyMission(harness, 'M10', 'src/j.js', 'active')
    await tower.reserveRoster({ missionId: 'M10', name: 'worker-m10', role: 'worker', parentSessionId: 'owner-1' })
    const started = await beginAttempt(tower, {
      missionId: 'M10',
      rosterName: 'worker-m10',
      requestId: 'legacy-outcome-token',
      planActor: { name: 'tower', role: 'tower' },
    })
    await tower.recordSpawn({
      missionId: 'M10',
      name: 'worker-m10',
      role: 'worker',
      agentId: 'legacy-m10-agent',
      parentSessionId: 'owner-1',
    })
    await assertCycleStaysCompact(harness, baseline, 'after reserve/begin/recordSpawn')
    const outcome = await tower.recordSpawnOutcome({
      missionId: 'M10',
      name: 'worker-m10',
      state: 'inactive',
      detail: 'completed',
      attemptId: started.attemptId,
    })
    assert.ok(outcome && outcome.state === 'inactive')
    const after = await tower.load({ persist: false })
    assert.equal(after.attempts.find((entry) => entry.attemptId === started.attemptId)?.state, 'ended', 'operational attempt ended by the spawn outcome')
    await assertCycleStaysCompact(harness, baseline, 'after recordSpawnOutcome')
  })
})

test('#453 F372-4 non-plan failed warm resume after close stays compact (reuse-claim failure path)', async () => {
  await withHarness(async (harness) => {
    const baseline = await closeSinglePlan(harness)
    const tower = harness.tower
    const prepared = await prepareLegacyWorker(harness, 'M11', 'src/k.js')
    await assertCycleStaysCompact(harness, baseline, 'after non-plan spawn/task_done')

    // The held activation is reported settled by the Host, leaving an inactive
    // reusable row with a recorded attempt tip (facade spawn used its own Tower
    // instance, so mark the row and its operational attempt directly).
    await editState(tower, (state, at) => {
      const row = state.roster.find((entry) => entry.missionId === 'M11')
      row.state = 'inactive'
      row.outcome = 'completed'
      row.outcomeAt = at
      const attempt = state.attempts.find((entry) => entry.attemptId === prepared.row.lastAttemptId)
      assert.equal(attempt.state, 'started')
      attempt.state = 'ended'
      attempt.endedAt = at
      attempt.at = at
      attempt.cause = 'report'
    })
    await assertCycleStaysCompact(harness, baseline, 'after legacy worker settled')
    // The fake Host catalog now reports the held child inactive/stopped.
    harness.subagents.setActivity(prepared.row.agentId, 'inactive')
    harness.liveAgents.delete(String(prepared.row.agentId))

    // Warm in-place resume is claimed (new operational attempt with request
    // token) and its Host message delivery fails => failReuseClaim rolls it back.
    harness.subagents.state.onSendMessage = async () => { throw new Error('legacy resume delivery failed') }
    try {
      const resumed = await callFacade(
        harness.tools,
        `tower.agent.spawn(${JSON.stringify({ missionId: 'M11', context: `worker:${prepared.row.name}`, environment: 'reuse', attemptId: 'legacy-warm-resume-1', reason: 'resume legacy worker after close' })})`,
        harness.exec,
      )
      assert.equal(resumed.ok, false, `failed warm resume must be refused: ${JSON.stringify(resumed)}`)
    } finally {
      harness.subagents.state.onSendMessage = null
    }
    const after = await assertCycleStaysCompact(harness, baseline, 'after failed non-plan warm resume')
    const row = after.roster.find((entry) => entry.missionId === 'M11')
    assert.ok(row && row.state === 'failed', 'failed warm resume records the non-plan row failed')
    const claimed = after.attempts.find((entry) => entry.missionId === 'M11' && entry.requestId === 'legacy-warm-resume-1')
    assert.ok(claimed && claimed.state === 'ended', 'the claimed non-plan operational attempt was closed by the failure handler')
  })
})
