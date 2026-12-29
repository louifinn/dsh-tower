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
const { callFacade, workerRow, script } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { Tower } = await import('../host/tower.js')
const { registerComponent } = await import('../host/capability-registry.js')
const { appendScheduledPlanAttempt } = await import('../domain/plan/ownership.js')
const { appendPlanEvidence, currentPlanInputDigest } = await import('../domain/plan/evidence.js')
const { appendPlanAttemptQuarantineInState } = await import('../domain/plan/terminals.js')
const { settlePlanAttemptInState } = await import('../domain/plan/attempts.js')
const { appendPlanRevision } = await import('../domain/plan/revisions.js')
const { syncPlanState } = await import('../domain/plan/state.js')
const { sweepArchive } = await import('../app/archive.js')
const { hotEditPlan } = await import('../app/plan-control.js')
const { planAuthorityCompleteness } = await import('../domain/plan/cycle.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 4 } }
const OUTCOMES = ['completed', 'failed', 'interrupted', 'cancelled']
const EVIDENCE_KINDS = ['evidence-run', 'review-verdict', 'acceptance', 'merge-authorization', 'plan-review']

async function withHarness(fn) {
  const harness = await makeTransferHarness(CONFIG)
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
