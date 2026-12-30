// M374 / #455 property tests: durable time-domain ownership invariants.
//
// These bounded PR-tier properties exercise the pure state-transition authority
// where exhaustive event sequences are cheap. Public facade + real temporary Git
// coverage lives in tests/ownership-adversarial.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { applyHotEdit } from '../../domain/plan/edit.js'
import { validateState } from '../../domain/state.js'
import {
  canonicalPlanDigest,
  planSnapshotDigest,
} from '../../domain/plan/revisions.js'
import {
  appendScheduledPlanAttempt,
  appendManualPlanAttempt,
  transferLivePlanAttemptInState,
  activePlanAttemptForNode,
} from '../../domain/plan/ownership.js'
import { fencePlanAttemptInState } from '../../domain/plan/terminals.js'
import { planAttemptSnapshotDigest, settlePlanAttemptInState } from '../../domain/plan/attempts.js'
import { appendPlanEvidence } from '../../domain/plan/evidence.js'
import { applyManualOwnershipChoice } from '../../domain/plan/choices.js'
import {
  planAttemptHasConfirmedStop,
  recordPlanAttemptConfirmedStopInState,
} from '../../domain/plan/confirmed-stop.js'
import { reconcilePlanAttemptRecoveryInState } from '../../domain/plan/recovery.js'
import {
  buildPlanCycleArchiveDocument,
  buildPlanCycleAuthority,
  closePlanCycle,
  planCycleArchiveError,
  planCycleAuthorityDigest,
  reopenPlanCycle,
  restorePlanCycleAuthority,
} from '../../domain/plan/cycle.js'

const OPERATOR = Object.freeze({ name: 'tower-prop', role: 'tower' })
const MANUAL_CONFIG = Object.freeze({ plan: { autoReview: { enabled: false } }, review: { mode: 'off' } })
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function baseState() {
  return { schemaVersion: 5, revision: 1, base: 'main', towerAgentId: 'agent-tower', missions: [], roster: [], reviews: [] }
}

function plannedState(title = 'Property node', task = 'do the work') {
  const result = applyHotEdit(baseState(), {
    expectedRevision: 0,
    operations: [{ op: 'add', mission: { title, kind: 'build', scope: ['src/a.js'], tasks: [task] } }],
  }, { now: 1000, actor: OPERATOR, read: { commit: 'a'.repeat(40), dirty: [] } })
  return result.state
}

const safeWordArb = fc.string({ minLength: 1, maxLength: 20 })
  .filter((text) => text.trim().length > 0 && /^[a-zA-Z0-9 _-]+$/.test(text))
  .map((text) => text.trim())

test('#455 property: revisions are monotonic and consume-only-on-accepted; refusals leave bytes unchanged and old records immutable', () => {
  const stepArb = fc.constantFrom('retitle', 'annotate', 'stale', 'invalid')
  fc.assert(fc.property(
    fc.array(stepArb, { minLength: 1, maxLength: 10 }),
    safeWordArb,
    (steps, word) => {
      let state = plannedState('Revision property', 'do')
      let accepted = 1
      const frozen = new Map([[1, JSON.stringify(state.plan.revisionLog[0])]])
      for (let index = 0; index < steps.length; index += 1) {
        const revision = state.plan.revision
        const before = JSON.stringify(state)
        const step = steps[index]
        const now = 2000 + index
        if (step === 'stale') {
          assert.throws(
            () => applyHotEdit(state, { expectedRevision: revision - 1, operations: [{ op: 'retitle', missionId: 'M1', title: `Stale ${index}` }] }, { now, actor: OPERATOR }),
            (error) => error.code === 'plan-revision-conflict',
          )
        } else if (step === 'invalid') {
          assert.throws(
            () => applyHotEdit(state, { expectedRevision: revision, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M9'] }] }, { now, actor: OPERATOR }),
            (error) => error.code === 'plan-edit-refused',
          )
        } else {
          const operations = step === 'retitle'
            ? [{ op: 'retitle', missionId: 'M1', title: `Rev ${accepted + 1} ${word.slice(0, 12)}` }]
            : [{ op: 'annotate', missionId: 'M1', note: `Annotate ${accepted + 1} ${word.slice(0, 12)}` }]
          const result = applyHotEdit(state, { expectedRevision: revision, operations, note: `accepted step ${index}` }, { now, actor: OPERATOR })
          accepted += 1
          state = result.state
          const record = state.plan.revisionLog.at(-1)
          assert.equal(result.planRevision, accepted)
          assert.equal(state.plan.revision, accepted)
          assert.equal(state.plan.revisionLog.length, accepted)
          assert.equal(record.revision, accepted)
          assert.equal(record.previousRevision, accepted - 1)
          assert.equal(record.digest, canonicalPlanDigest(record.snapshot))
          assert.equal(record.digest, planSnapshotDigest(record.snapshot))
          assert.equal(record.actor, OPERATOR.name)
          assert.equal(record.role, OPERATOR.role)
          for (const [revisionNumber, bytes] of frozen) {
            assert.equal(JSON.stringify(state.plan.revisionLog[revisionNumber - 1]), bytes, `revision ${revisionNumber} stays byte-identical after revision ${accepted}`)
          }
          frozen.set(accepted, JSON.stringify(record))
        }
        if (step === 'stale' || step === 'invalid') {
          assert.equal(JSON.stringify(state), before, `${step} refusal mutates nothing and consumes no revision`)
        }
        assert.equal(state.plan.revision, accepted, 'revision is exactly the number of accepted edits')
        assert.equal(state.plan.revisionLog.length, accepted, 'one immutable record per accepted edit only')
      }
      assert.doesNotThrow(() => validateState(structuredClone(state)))
    },
  ), { numRuns: 45 })
})

test('#455 property: historical attempt snapshots, terminal records and evidence stay byte-identical across later edits and attempts', () => {
  fc.assert(fc.property(
    fc.array(safeWordArb, { minLength: 1, maxLength: 4 }),
    (words) => {
      let state = plannedState('Frozen snapshot node', 'initial task')
      const revisionOneBytes = JSON.stringify(state.plan.revisionLog[0])
      const first = appendScheduledPlanAttempt(state, { actionId: 'act-prop-A', missionId: 'M1', role: 'worker', requestedAt: 1200 }, 1200)
      assert.equal(first.created, true)
      assert.equal(first.attempt.seq, 1)
      const snapshotABytes = JSON.stringify(first.attempt.inputSnapshot)
      const digestA = first.attempt.inputDigest
      assert.equal(digestA, planAttemptSnapshotDigest(first.attempt.inputSnapshot))
      const settledA = settlePlanAttemptInState(state, { attemptId: first.attempt.attemptId, outcome: 'completed', at: 1300, terminalActor: 'worker-prop', terminalRole: 'worker' })
      assert.equal(settledA.status, 'terminalized')
      const attemptABytes = JSON.stringify(first.attempt)
      const receiptA = structuredClone(first.attempt.terminalReceipt)
      const evidenceA = appendPlanEvidence(state, {
        kind: 'review-verdict',
        at: 1400,
        planRevision: 1,
        inputDigest: digestA,
        missionId: 'M1',
        attemptId: first.attempt.attemptId,
        reviewedCommit: 'c'.repeat(40),
        reviewId: 'review-prop-A',
        status: 'clean',
        mergeVerdict: 'merge',
        round: 1,
      })
      const evidenceABytes = JSON.stringify(evidenceA)

      let revision = state.plan.revision
      for (let index = 0; index < words.length; index += 1) {
        const edited = applyHotEdit(state, {
          expectedRevision: revision,
          operations: [{ op: 'retitle', missionId: 'M1', title: `Later title ${index} ${words[index].slice(0, 12)}` }],
          note: `later edit ${index}`,
        }, { now: 2000 + index, actor: OPERATOR })
        state = edited.state
        revision += 1
        assert.equal(state.plan.revision, revision)
        assert.equal(JSON.stringify(state.plan.revisionLog[0]), revisionOneBytes, 'earlier revision snapshot never rewritten')
        assert.equal(JSON.stringify(state.plan.attemptLog[0]), attemptABytes, 'terminal attempt snapshots/ownership/receipt never rewritten by edits')
        assert.equal(JSON.stringify(state.plan.evidenceLog[0]), evidenceABytes, 'old evidence stays true historical evidence')
      }

      const next = appendScheduledPlanAttempt(state, { actionId: 'act-prop-B', missionId: 'M1', role: 'worker', requestedAt: 3000 }, 3000)
      assert.equal(next.created, true)
      assert.equal(next.attempt.seq, 2)
      assert.notEqual(next.attempt.attemptId, first.attempt.attemptId, 'a re-execution mints a new attempt id')
      assert.equal(next.attempt.planRevision, revision, 'new attempt freezes the current revision')
      assert.notEqual(next.attempt.inputDigest, digestA, 'new input earns its own digest')
      assert.equal(next.attempt.inputSnapshot.planRevision, revision)
      assert.equal(JSON.stringify(next.attempt.inputSnapshot) === snapshotABytes, false)
      const settledB = settlePlanAttemptInState(state, { attemptId: next.attempt.attemptId, outcome: 'completed', at: 3100, terminalActor: 'worker-prop', terminalRole: 'worker' })
      assert.equal(settledB.status, 'terminalized')
      assert.equal(next.attempt.terminalReceipt.receiptId, 'plan-terminal-2')
      assert.notDeepEqual(next.attempt.terminalReceipt, receiptA)
      appendPlanEvidence(state, {
        kind: 'review-verdict',
        at: 3200,
        planRevision: revision,
        inputDigest: next.attempt.inputDigest,
        missionId: 'M1',
        attemptId: next.attempt.attemptId,
        reviewedCommit: 'd'.repeat(40),
        reviewId: 'review-prop-B',
        status: 'clean',
        mergeVerdict: 'merge',
        round: 1,
      })
      assert.equal(JSON.stringify(state.plan.revisionLog[0]), revisionOneBytes)
      assert.equal(JSON.stringify(state.plan.attemptLog[0]), attemptABytes)
      assert.equal(JSON.stringify(state.plan.evidenceLog[0]), evidenceABytes)
      assert.equal(state.plan.attemptLog[0].inputSnapshot.planRevision, 1)
      assert.equal(state.plan.evidenceLog[0].planRevision, 1)
      assert.equal(state.plan.evidenceLog[0].inputDigest, digestA)
      assert.doesNotThrow(() => validateState(structuredClone(state)))
    },
  ), { numRuns: 35 })
})

test('#455 property: at most one owning attempt per live node, unique monotonic ids, and every owner transition is audited', () => {
  const modes = fc.constantFrom('scheduler', 'scheduler-transfer', 'manual', 'manual-return')
  fc.assert(fc.property(fc.array(modes, { minLength: 1, maxLength: 7 }), (series) => {
    const state = plannedState('Owner property', 'do')
    const snapshots = new Map()
    let at = 2000
    for (let index = 0; index < series.length; index += 1) {
      const mode = series[index]
      at += 100
      let attempt
      if (mode === 'scheduler' || mode === 'scheduler-transfer') {
        const launched = appendScheduledPlanAttempt(state, { actionId: `act-prop-owner-${index}`, missionId: 'M1', role: 'worker', requestedAt: at }, at)
        assert.equal(launched.created, true)
        attempt = launched.attempt
        assert.equal(attempt.owner, 'scheduler')
        assert.equal(attempt.source, 'scheduler')
      } else {
        attempt = appendManualPlanAttempt(state, {
          missionId: 'M1', role: 'worker', actor: OPERATOR, ref: `call-acquire-${index}`, at, reason: 'property manual acquire', config: MANUAL_CONFIG,
          rosterName: `worker-prop-${index}`, agentId: `agent-prop-${index}`, sessionId: `session-prop-${index}`, operationalAttemptId: `operational-prop-${index}`, turnId: `turn-prop-${index}`,
        })
        assert.ok(attempt)
        assert.equal(attempt.owner, 'manual')
        assert.equal(attempt.source, 'manual')
        assert.equal(attempt.ownershipHistory.length, 1)
        assert.equal(attempt.ownershipHistory[0].actor, OPERATOR.name)
      }
      assert.equal(attempt.seq, index + 1)
      assert.equal(state.plan.attemptSeq, index + 1)
      assert.equal(state.plan.attemptLog.length, index + 1)
      assert.equal(snapshots.has(attempt.attemptId), false, 'attempt ids are never reused')
      snapshots.set(attempt.attemptId, JSON.stringify(attempt.inputSnapshot))
      let live = state.plan.attemptLog.filter((entry) => entry.missionId === 'M1' && entry.state === 'active')
      assert.equal(live.length, 1, 'exactly one active owning attempt exists for the live node')
      assert.equal(activePlanAttemptForNode(state.plan, 'M1').attemptId, attempt.attemptId)
      const beforeDuplicate = JSON.stringify(state.plan.attemptLog)
      assert.throws(
        () => appendScheduledPlanAttempt(state, { actionId: `act-prop-dup-${index}`, missionId: 'M1', role: 'worker', requestedAt: at + 1 }, at + 1),
        (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-active',
      )
      assert.equal(JSON.stringify(state.plan.attemptLog), beforeDuplicate, 'competing acquire is refused without partial ownership')
      if (mode === 'scheduler-transfer') {
        const transferred = transferLivePlanAttemptInState(state, {
          missionId: 'M1', role: 'worker', actor: OPERATOR, ref: `call-transfer-${index}`, at: at + 2, reason: 'property live transfer', config: { plan: { autoReview: { enabled: false } } },
        })
        assert.equal(transferred.attempt.attemptId, attempt.attemptId, 'live transfer preserves the same attempt')
        assert.equal(transferred.attempt.owner, 'manual')
        assert.equal(transferred.attempt.ownershipHistory.length, 2)
        assert.equal(transferred.attempt.ownershipHistory[1].action, 'transfer')
        assert.equal(transferred.attempt.ownershipHistory[1].previousOwner, 'scheduler')
        assert.equal(transferred.attempt.ownershipHistory[1].owner, 'manual')
        assert.equal(transferred.attempt.ownershipHistory[1].actor, OPERATOR.name)
        assert.equal(transferred.attempt.ownershipHistory[1].role, OPERATOR.role)
        assert.equal(transferred.attempt.ownershipHistory[1].ref, `call-transfer-${index}`)
        assert.equal(transferred.attempt.ownershipHistory[1].reason, 'property live transfer')
        assert.equal(JSON.stringify(transferred.attempt.inputSnapshot), snapshots.get(attempt.attemptId))
        live = state.plan.attemptLog.filter((entry) => entry.missionId === 'M1' && entry.state === 'active')
        assert.equal(live.length, 1)
      }
      if (mode === 'manual-return') {
        const settled = settlePlanAttemptInState(state, { attemptId: attempt.attemptId, outcome: 'failed', at: at + 5, terminalActor: 'worker-prop', terminalRole: 'worker' })
        assert.equal(settled.status, 'terminalized')
        assert.equal(attempt.state, 'terminal')
        assert.equal(attempt.terminalOutcome, 'failed')
        assert.equal(attempt.owner, 'manual', 'failed manual attempt stays owned until an explicit choice')
        const choice = applyManualOwnershipChoice(state, {
          attemptId: attempt.attemptId, action: 'return-for-retry', actor: OPERATOR, reason: 'property return failed attempt', ref: `call-return-${index}`, at: at + 6,
        })
        assert.equal(choice.changed, true)
        assert.equal(choice.duplicate, false)
        assert.equal(attempt.owner, 'scheduler')
        assert.equal(attempt.state, 'terminal', 'the explicit choice never rewrites terminal history')
        assert.equal(attempt.ownershipHistory.at(-1).action, 'return-for-retry')
        assert.equal(attempt.ownershipHistory.at(-1).previousOwner, 'manual')
        assert.equal(attempt.ownershipHistory.at(-1).owner, 'scheduler')
        assert.equal(attempt.ownershipHistory.at(-1).actor, OPERATOR.name)
        assert.equal(attempt.terminalReceipt.receiptId, `plan-terminal-${attempt.seq}`)
      } else {
        const settled = settlePlanAttemptInState(state, { attemptId: attempt.attemptId, outcome: 'completed', at: at + 5, terminalActor: 'worker-prop', terminalRole: 'worker' })
        assert.equal(settled.status, 'terminalized')
        assert.equal(attempt.state, 'terminal')
        assert.equal(attempt.terminalOutcome, 'completed')
        assert.equal(attempt.owner, 'scheduler', 'accepted completion returns ownership to the scheduler')
        if (mode === 'scheduler') {
          assert.equal(attempt.ownershipHistory.length, 1, 'a scheduler-owned completion appends no release action')
          assert.equal(attempt.ownershipHistory[0].action, 'acquire')
          assert.equal(attempt.terminalReceipt.ownerAtTerminal, 'scheduler')
        } else {
          const release = attempt.ownershipHistory.at(-1)
          assert.equal(release.action, 'release')
          assert.equal(release.previousOwner, 'manual')
          assert.equal(release.owner, 'scheduler')
          assert.equal(attempt.terminalReceipt.ownerAtTerminal, 'manual')
        }
        assert.equal(attempt.terminalReceipt.receiptId, `plan-terminal-${attempt.seq}`)
      }
      assert.equal(state.plan.attemptLog.filter((entry) => entry.missionId === 'M1' && entry.state === 'active').length, 0)
      assert.equal(activePlanAttemptForNode(state.plan, 'M1'), null)
      for (const [attemptId, bytes] of snapshots) {
        assert.equal(JSON.stringify(state.plan.attemptLog.find((entry) => entry.attemptId === attemptId).inputSnapshot), bytes, 'every retained snapshot stays immutable')
      }
    }
    assert.equal(state.plan.attemptSeq, series.length)
    assert.equal(state.plan.attemptLog.length, series.length)
    assert.equal(new Set(state.plan.attemptLog.map((entry) => entry.attemptId)).size, series.length)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  }), { numRuns: 45 })
})

test('#455 property: first terminal write wins once; compatible duplicates write nothing and conflicting/late outcomes never mint another receipt', () => {
  const submissionArb = fc.record({
    outcome: fc.constantFrom('completed', 'failed', 'interrupted', 'cancelled'),
    at: fc.integer({ min: 3000, max: 9000 }),
    key: fc.constantFrom('none', 'first', 'other'),
  })
  const digestFor = (key) => key === 'first' ? SHA_A : key === 'other' ? SHA_B : undefined
  fc.assert(fc.property(fc.array(submissionArb, { minLength: 1, maxLength: 7 }), (submissions) => {
    const state = plannedState('Terminal property', 'do')
    const launched = appendScheduledPlanAttempt(state, { actionId: 'act-prop-terminal', missionId: 'M1', role: 'worker', requestedAt: 1100 }, 1100).attempt
    const snapshotBytes = JSON.stringify(launched.inputSnapshot)
    const settleOne = (submission) => {
      const digest = digestFor(submission.key)
      return settlePlanAttemptInState(state, {
        attemptId: launched.attemptId,
        outcome: submission.outcome,
        at: submission.at,
        terminalActor: 'worker-prop',
        terminalRole: 'worker',
        ...(digest ? { requestDigest: digest } : {}),
      })
    }
    const first = settleOne(submissions[0])
    assert.equal(first.status, 'terminalized')
    assert.equal(first.changed, true)
    const record = state.plan.attemptLog[0]
    assert.equal(record.state, 'terminal')
    assert.equal(record.terminalOutcome, submissions[0].outcome)
    assert.equal(record.terminalAt, submissions[0].at)
    const receipt = structuredClone(record.terminalReceipt)
    assert.equal(receipt.receiptId, 'plan-terminal-1')
    assert.equal(receipt.attemptId, launched.attemptId)
    const afterFirstBytes = JSON.stringify(record)
    const afterFirst = JSON.parse(afterFirstBytes)
    for (const submission of submissions.slice(1)) {
      const digest = digestFor(submission.key)
      const bytesBeforeSubmission = JSON.stringify(state.plan.attemptLog[0])
      const result = settlePlanAttemptInState(state, {
        attemptId: launched.attemptId,
        outcome: submission.outcome,
        at: submission.at,
        terminalActor: 'worker-prop',
        terminalRole: 'worker',
        ...(digest ? { requestDigest: digest } : {}),
      })
      const stored = state.plan.attemptLog[0]
      assert.equal(result.changed, false, 'no later terminal submission is accepted as a write')
      assert.equal(stored.state, 'terminal')
      assert.equal(stored.terminalOutcome, submissions[0].outcome, 'first terminal outcome is immutable')
      assert.equal(stored.terminalAt, submissions[0].at)
      assert.deepEqual(stored.terminalReceipt, receipt, 'conflicts/duplicates never mint a second receipt')
      assert.equal(stored.terminalReceipt.receiptId, receipt.receiptId)
      assert.equal(JSON.stringify(stored.inputSnapshot), snapshotBytes)
      assert.equal(stored.inputDigest, launched.inputDigest)
      assert.equal(JSON.stringify(stored.ownershipHistory), JSON.stringify(afterFirst.ownershipHistory))
      const storedDigest = receipt.requestDigest
      const compatible = submission.outcome === submissions[0].outcome && (!storedDigest || !digest || storedDigest === digest)
      if (compatible) {
        assert.equal(result.status, 'duplicate')
        assert.equal(result.mutated, undefined)
        assert.deepEqual(result.receipt, receipt)
        assert.equal(JSON.stringify(stored), bytesBeforeSubmission, 'duplicate is a pure no-op with zero writes/audit/quarantine')
      } else {
        assert.equal(result.status, 'conflict')
        assert.deepEqual(result.receipt, receipt)
        const { quarantine: quarantined, ...restAfter } = stored
        const { quarantine: quarantinedBefore, ...restBefore } = afterFirst
        assert.deepEqual(restBefore, restAfter, 'conflict may append quarantine history only; terminal authority is untouched')
        assert.ok((quarantined?.length ?? 0) >= (quarantinedBefore?.length ?? 0))
        for (const entry of quarantined ?? []) {
          assert.equal(entry.disposition, 'quarantined')
          assert.equal(entry.kind, 'conflicting-terminal')
        }
      }
    }
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog.filter((entry) => entry.state === 'terminal').length, 1)
    assert.equal(state.plan.attemptSeq, 1)
    assert.doesNotThrow(() => validateState(structuredClone(state)))
    const planBytes = JSON.stringify(state.plan)
    assert.throws(
      () => fencePlanAttemptInState(state, { attemptId: launched.attemptId, actor: OPERATOR, ref: 'fence-after-terminal-prop', at: 9999 }),
      (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-terminal',
    )
    assert.equal(JSON.stringify(state.plan), planBytes, 'terminal attempt can never be fenced or reopened')
  }), { numRuns: 45 })
})

function manualAttemptState({ fencedAt = null, rewardAt = 4000 } = {}) {
  const state = plannedState('Confirmed stop property', 'do')
  const acquiredAt = rewardAt - 1000
  const attempt = appendManualPlanAttempt(state, {
    missionId: 'M1',
    role: 'worker',
    actor: OPERATOR,
    ref: 'call-acquire-prop',
    at: acquiredAt,
    reason: 'manual attempt for confirmed-stop property',
    rosterName: 'worker-prop',
    agentId: 'agent-prop',
    sessionId: 'session-prop',
    operationalAttemptId: 'op-prop',
    turnId: 'turn-prop',
    config: MANUAL_CONFIG,
  })
  assert.ok(attempt)
  state.roster.push({
    name: 'worker-prop',
    agentId: 'agent-prop',
    sessionId: 'session-prop',
    parentSessionId: 'owner-1',
    missionId: 'M1',
    role: 'worker',
    state: 'active',
    planAttemptId: attempt.attemptId,
    reservedAt: acquiredAt,
    spawnedAt: acquiredAt,
  })
  if (fencedAt !== null) {
    const fenced = fencePlanAttemptInState(state, { attemptId: attempt.attemptId, actor: OPERATOR, ref: 'call-fence-prop', at: fencedAt, reason: 'property stop' })
    assert.equal(fenced.changed, true)
  }
  return { state, attempt }
}

test('#455 property: missing, stale, unreadable or mismatched evidence never forges confirmed stop or replaces the durable fence owner', () => {
  const badKinds = [
    'missing-observation',
    'wrong-source',
    'unreadable',
    'not-authoritative',
    'absent-row',
    'running',
    'other-agent',
    'other-parent',
    'other-roster',
    'other-attempt',
    'future-observation',
    'before-fence',
    'wrong-actor',
    'missing-activity',
  ]
  const observationFor = (kind, fenceAt, valid) => {
    if (kind === 'missing-observation') return null
    if (kind === 'wrong-source') return { ...valid, source: 'roster-derived-guess' }
    if (kind === 'unreadable') return { ...valid, status: 'error', timedOut: 1 }
    if (kind === 'not-authoritative') return { ...valid, authoritative: false }
    if (kind === 'absent-row') return { ...valid, activity: { 'other-child': 'inactive' } }
    if (kind === 'running') return { ...valid, activity: { 'agent-prop': 'running' } }
    if (kind === 'other-agent') return { ...valid, agentId: 'agent-other' }
    if (kind === 'other-parent') return { ...valid, parentSessionId: 'owner-other' }
    if (kind === 'other-roster') return { ...valid, rosterName: 'worker-other' }
    if (kind === 'other-attempt') return { ...valid, boundAttemptId: 'plan-attempt-999-M1-worker' }
    if (kind === 'future-observation') return { ...valid, observedAt: fenceAt + 5000 }
    if (kind === 'before-fence') return { ...valid, observedAt: fenceAt - 1 }
    if (kind === 'missing-activity') return { ...valid, activity: undefined }
    return valid
  }
  fc.assert(fc.property(fc.array(fc.constantFrom(...badKinds), { minLength: 1, maxLength: 9 }), (kinds) => {
    const fenceAt = 5000
    const now = fenceAt + 500
    const { state, attempt } = manualAttemptState({ fencedAt: fenceAt, rewardAt: now + 1000 })
    const snapshotBytes = JSON.stringify(attempt.inputSnapshot)
    const ownershipBytes = JSON.stringify(attempt.ownershipHistory)
    const valid = {
      source: 'host.subagent-catalog.listDescendants',
      ref: 'catalog:prop-observation',
      agentId: 'agent-prop',
      parentSessionId: 'owner-1',
      rosterName: 'worker-prop',
      boundAttemptId: attempt.attemptId,
      observedAt: fenceAt + 100,
      status: 'ok',
      timedOut: 0,
      authoritative: true,
      activity: { 'agent-prop': 'inactive' },
    }
    for (const kind of kinds) {
      const before = JSON.stringify(state)
      const actor = kind === 'wrong-actor' ? { name: 'agent-prop', role: 'worker' } : OPERATOR
      const result = recordPlanAttemptConfirmedStopInState(state, {
        attemptId: attempt.attemptId,
        actor,
        observation: observationFor(kind, fenceAt, valid),
        now,
      })
      assert.notEqual(result.status, 'confirmed', `${kind} must never forge a confirmed stop`)
      assert.notEqual(result.ok, true, `${kind} must be refused`)
      assert.equal(JSON.stringify(state), before, `${kind} refusal writes nothing`)
      assert.equal(planAttemptHasConfirmedStop(attempt), false)
      assert.equal(attempt.confirmedStop, undefined)
      assert.equal(attempt.state, 'fenced', 'refusal never changes the durable fence')
      assert.equal(attempt.owner, 'manual', 'refusal never transfers ownership')
      assert.equal(attempt.terminalOutcome, 'unknown')
      assert.equal(JSON.stringify(attempt.inputSnapshot), snapshotBytes)
      assert.equal(JSON.stringify(attempt.ownershipHistory), ownershipBytes)
    }
    // Positive control: only the complete fresh bound authoritative observation confirms.
    const confirmed = recordPlanAttemptConfirmedStopInState(state, {
      attemptId: attempt.attemptId,
      actor: OPERATOR,
      observation: valid,
      now,
    })
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(confirmed.record.action, 'confirmed-stop')
    assert.equal(confirmed.record.attemptId, attempt.attemptId)
    assert.equal(confirmed.record.source, 'host.subagent-catalog.listDescendants')
    assert.equal(confirmed.record.evidence, 'catalog-activity-inactive')
    assert.equal(confirmed.record.outcome, 'stopped')
    assert.equal(confirmed.record.observedAt, fenceAt + 100)
    assert.equal(confirmed.record.actor, OPERATOR.name)
    assert.equal(confirmed.record.role, OPERATOR.role)
    assert.equal(planAttemptHasConfirmedStop(attempt), true)
    assert.equal(attempt.state, 'fenced', 'confirmed stop is evidence on a permanently fenced attempt')
    assert.equal(attempt.owner, 'manual')
    assert.equal(attempt.terminalOutcome, 'unknown')
    assert.equal(attempt.terminalReceipt, undefined, 'confirmed stop is not a terminal receipt or completion')
    assert.equal(JSON.stringify(attempt.inputSnapshot), snapshotBytes)
    assert.equal(JSON.stringify(attempt.ownershipHistory), ownershipBytes)
    const confirmedBytes = JSON.stringify(attempt)
    const repeat = recordPlanAttemptConfirmedStopInState(state, { attemptId: attempt.attemptId, actor: OPERATOR, observation: valid, now })
    assert.equal(repeat.status, 'duplicate')
    assert.equal(JSON.stringify(attempt), confirmedBytes, 'confirmed stop is append-once and immutable')
    assert.doesNotThrow(() => validateState(structuredClone(state)))

    // An active attempt cannot be pre-confirmed; missing ids cannot be invented.
    const active = manualAttemptState({ rewardAt: now + 1000 })
    const activeBefore = JSON.stringify(active.state)
    const premature = recordPlanAttemptConfirmedStopInState(active.state, {
      attemptId: active.attempt.attemptId, actor: OPERATOR, observation: valid, now,
    })
    assert.equal(premature.status, 'not-fenced')
    assert.equal(JSON.stringify(active.state), activeBefore)
    assert.equal(active.attempt.confirmedStop, undefined)
    const missing = recordPlanAttemptConfirmedStopInState(state, { attemptId: 'plan-attempt-missing', actor: OPERATOR, observation: valid, now })
    assert.equal(missing.status, 'missing')
  }), { numRuns: 35 })
})

test('#455 property: derived or unreadable recovery observations never grant, transfer, release or confirm durable ownership', () => {
  const tokens = ['missing', 'unavailable', 'unreadable', 'absent', 'live', 'unknown', 'forged-owner-field']
  fc.assert(fc.property(fc.array(fc.constantFrom(...tokens), { minLength: 1, maxLength: 8 }), (observations) => {
    const { state, attempt } = manualAttemptState({ rewardAt: 4000 })
    const snapshotBytes = JSON.stringify(attempt.inputSnapshot)
    const ownershipBytes = JSON.stringify(attempt.ownershipHistory)
    const at = 4000
    for (const token of observations) {
      const draft = structuredClone(state)
      const draftAttempt = draft.plan.attemptLog[0]
      let observation
      if (token === 'missing') observation = undefined
      else if (token === 'unavailable') observation = { source: 'host.subagent-catalog.listDescendants', status: 'unavailable', reason: 'catalog-unavailable', observedAt: at, checkedAt: at }
      else if (token === 'unreadable') observation = { source: 'host.subagent-catalog.listDescendants', status: 'unreadable', reason: 'catalog-unreadable', observedAt: at, checkedAt: at }
      else if (token === 'forged-owner-field') observation = { status: 'available', source: 'host.agent-registry', observedAt: at, checkedAt: at, owner: 'scheduler', attemptId: 'plan-attempt-forged', confirmedStop: { fake: true }, attempts: { [attempt.attemptId]: { outcome: 'live', reason: 'registry-agent-live' } } }
      else observation = { source: 'host.subagent-catalog.listDescendants', status: 'available', observedAt: at, checkedAt: at, attempts: { [attempt.attemptId]: { outcome: token === 'live' ? 'live' : 'unknown', reason: token === 'absent' ? 'catalog-absence' : 'catalog-activity-inactive' } } }
      if (token === 'missing') {
        const result = reconcilePlanAttemptRecoveryInState(draft, { now: at })
        assert.equal(result.changed, false, 'missing observation changes nothing')
      } else {
        const result = reconcilePlanAttemptRecoveryInState(draft, { now: at, observation })
        assert.equal(typeof result.changed, 'boolean')
      }
      assert.equal(draftAttempt.state, 'active', 'derived observations never terminalize or fence an active attempt')
      assert.equal(draftAttempt.owner, 'manual', 'derived observations never transfer or fabricate the durable owner')
      assert.equal(draftAttempt.attemptId, attempt.attemptId, 'attempt identity is preserved')
      assert.equal(draftAttempt.terminalOutcome, 'unknown')
      assert.equal(draftAttempt.terminalAt, 'unknown')
      assert.equal(planAttemptHasConfirmedStop(draftAttempt), false, 'liveness observation is never stop evidence')
      assert.equal(draftAttempt.confirmedStop, undefined)
      assert.equal(draftAttempt.fence, undefined)
      assert.equal(draftAttempt.terminalReceipt, undefined)
      assert.equal(JSON.stringify(draftAttempt.inputSnapshot), snapshotBytes)
      assert.equal(JSON.stringify(draftAttempt.ownershipHistory), ownershipBytes)
      assert.equal(draft.plan.attemptSeq, 1)
      assert.equal(draft.plan.attemptLog.length, 1)
      if (token === 'missing') assert.equal(draftAttempt.recovery, undefined)
      else {
        assert.equal(draftAttempt.recovery.outcome, token === 'live' || token === 'forged-owner-field' ? 'live' : 'unknown', 'only an explicit live observation is live; everything else is explicit unknown')
        assert.equal(typeof draftAttempt.recovery.reason, 'string')
        assert.equal(Object.hasOwn(draftAttempt.recovery, 'owner'), false)
        assert.equal(Object.hasOwn(draftAttempt, 'ownerOverride'), false)
      }
      assert.doesNotThrow(() => validateState(structuredClone(draft)))
    }
  }), { numRuns: 35 })
})

test('#455 property: close/archive/reopen/legal extension preserves every record, sequence and digest with no loss, renumber or reuse', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 4 }), safeWordArb, (extensions, word) => {
    let state = plannedState('Cycle property', 'do')
    let at = 1500
    const first = appendScheduledPlanAttempt(state, { actionId: 'act-prop-cycle-0', missionId: 'M1', role: 'worker', requestedAt: at }, at)
    assert.equal(first.created, true)
    const firstSettled = settlePlanAttemptInState(state, { attemptId: first.attempt.attemptId, outcome: 'completed', at: at + 1, terminalActor: 'worker-prop', terminalRole: 'worker' })
    assert.equal(firstSettled.status, 'terminalized')
    appendPlanEvidence(state, {
      kind: 'evidence-run', at: at + 2, planRevision: state.plan.revision, inputDigest: first.attempt.inputDigest,
      missionId: 'M1', attemptId: first.attempt.attemptId, reviewedCommit: 'c'.repeat(40), runId: 'run-prop-cycle-0', runKind: 'tests', ok: true, name: 'check zero',
    })
    for (let epoch = 0; epoch < extensions; epoch += 1) {
      const seq = Number.isInteger(state.plan.cycle?.seq) ? state.plan.cycle.seq : 1
      const now = at + 10 + epoch * 100
      const authorityBefore = buildPlanCycleAuthority(state.plan)
      const authorityBytes = JSON.stringify(authorityBefore)
      const revisionCount = state.plan.revisionLog.length
      const attemptCount = state.plan.attemptLog.length
      const evidenceCount = state.plan.evidenceLog.length
      const revisionsFrozen = JSON.stringify(state.plan.revisionLog)
      const attemptsFrozen = JSON.stringify(state.plan.attemptLog)
      const evidenceFrozen = JSON.stringify(state.plan.evidenceLog)
      const doc = buildPlanCycleArchiveDocument(state.plan, { now, cycleSeq: seq })
      assert.equal(planCycleArchiveError(doc), null)
      assert.equal(doc.archiveId, `plan-cycle-${seq}`)
      assert.equal(doc.archiveVersion, 1)
      assert.equal(doc.kind, 'plan-cycle')
      assert.equal(doc.planRevision, state.plan.revision)
      assert.equal(doc.authorityDigest, planCycleAuthorityDigest(doc.authority))
      assert.equal(JSON.stringify(doc.authority), authorityBytes, 'archive payload is the complete authority byte-for-byte')
      assert.equal(doc.authority.revisionLog.length, revisionCount)
      assert.equal(doc.authority.attemptLog.length, attemptCount)
      assert.equal(doc.authority.evidenceLog.length, evidenceCount)

      const closedPlan = structuredClone(state.plan)
      closePlanCycle(closedPlan, { document: doc, openedAt: now })
      assert.equal(closedPlan.cycle.status, 'closed')
      assert.equal(closedPlan.cycle.seq, seq)
      assert.equal(closedPlan.cycle.archiveId, doc.archiveId)
      assert.equal(closedPlan.cycle.archiveDigest, doc.authorityDigest)
      for (const field of ['revisionLog', 'attemptLog', 'attemptSeq', 'evidenceLog', 'evidenceSeq', 'legacyResolutions']) {
        assert.equal(closedPlan[field], undefined, `hot plan ${field} is moved to the archive`)
      }
      const closedState = { ...state, plan: closedPlan }
      assert.doesNotThrow(() => validateState(structuredClone(closedState)))
      assert.equal(closedPlan.revisionLog, undefined, 'closing never mutates the caller hot plan object used to build the archive')

      const restoredPlan = restorePlanCycleAuthority(closedPlan, doc)
      assert.equal(JSON.stringify(buildPlanCycleAuthority(restoredPlan)), authorityBytes, 'verified archive restores every record without loss, renumber or reuse')
      assert.deepEqual(buildPlanCycleAuthority(restoredPlan), authorityBefore)
      assert.equal(restoredPlan.cycle.status, 'closed')
      assert.deepEqual(restorePlanCycleAuthority(closedPlan, doc), restoredPlan, 'restore is deterministic across reopen')
      assert.equal(closedPlan.revisionLog, undefined, 'restore returns a new plan and never mutates the closed source')

      const reopenedPlan = reopenPlanCycle(restoredPlan, { now: now + 1 })
      assert.equal(reopenedPlan.cycle.status, 'open')
      assert.equal(reopenedPlan.cycle.seq, seq + 1)
      assert.equal(reopenedPlan.cycle.reopenedFrom, doc.archiveId)
      assert.equal(reopenedPlan.cycle.archiveId, undefined)
      state = { ...state, plan: reopenedPlan }
      assert.deepEqual(buildPlanCycleAuthority(state.plan), authorityBefore, 'reopen restores authority before any append')
      assert.doesNotThrow(() => validateState(structuredClone(state)))

      const previousRevision = state.plan.revision
      const edited = applyHotEdit(state, {
        expectedRevision: previousRevision,
        operations: [{ op: 'retitle', missionId: 'M1', title: `Cycle extension ${epoch} ${word.slice(0, 12)}` }],
        note: `cycle extension ${epoch}`,
      }, { now: now + 2, actor: OPERATOR })
      state = edited.state
      assert.equal(state.plan.revision, previousRevision + 1)
      assert.equal(state.plan.revisionLog.length, revisionCount + 1)
      const appendedRevision = state.plan.revisionLog.at(-1)
      assert.equal(appendedRevision.revision, previousRevision + 1)
      assert.equal(appendedRevision.previousRevision, previousRevision)
      assert.equal(appendedRevision.digest, canonicalPlanDigest(appendedRevision.snapshot))
      assert.equal(JSON.stringify(state.plan.revisionLog.slice(0, revisionCount)), revisionsFrozen, 'extensions append after restored revisions and never rewrite them')
      assert.equal(state.plan.cycle.status, 'open', 'a legal extension keeps the reopened cycle open')

      const nextAttempt = appendScheduledPlanAttempt(state, { actionId: `act-prop-cycle-${epoch + 1}`, missionId: 'M1', role: 'worker', requestedAt: at + 5 }, at + 5)
      assert.equal(nextAttempt.created, true)
      assert.equal(nextAttempt.attempt.seq, attemptCount + 1, 'attempt sequence continues after the archived maximum')
      assert.equal(nextAttempt.attempt.planRevision, state.plan.revision, 'new attempt freezes the extended revision')
      assert.equal(nextAttempt.attempt.attemptId, `plan-attempt-${attemptCount + 1}-M1-worker`)
      assert.equal(JSON.stringify(state.plan.attemptLog.slice(0, attemptCount)), attemptsFrozen, 'no prior attempt is dropped, renumbered or rewritten by extension')
      assert.equal(new Set(state.plan.attemptLog.map((entry) => entry.attemptId)).size, attemptCount + 1)
      const settled = settlePlanAttemptInState(state, { attemptId: nextAttempt.attempt.attemptId, outcome: 'completed', at: at + 6, terminalActor: 'worker-prop', terminalRole: 'worker' })
      assert.equal(settled.status, 'terminalized')
      assert.equal(nextAttempt.attempt.seq, attemptCount + 1)
      appendPlanEvidence(state, {
        kind: 'evidence-run', at: at + 7, planRevision: state.plan.revision, inputDigest: nextAttempt.attempt.inputDigest,
        missionId: 'M1', attemptId: nextAttempt.attempt.attemptId, reviewedCommit: 'd'.repeat(40),
        runId: `run-prop-cycle-${epoch + 1}`, runKind: 'tests', ok: true, name: 'check',
      })
      assert.equal(state.plan.evidenceLog.length, evidenceCount + 1, 'evidence seq continues after the archived maximum')
      assert.equal(JSON.stringify(state.plan.evidenceLog.slice(0, evidenceCount)), evidenceFrozen, 'archived evidence records remain byte-identical')
      assert.equal(state.plan.evidenceLog.at(-1).seq, evidenceCount + 1)
      assert.equal(state.plan.attemptSeq, attemptCount + 1)
      at += 100
    }
    assert.doesNotThrow(() => validateState(structuredClone(state)))
  }), { numRuns: 30 })
})
