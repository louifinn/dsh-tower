// M370 / #451: pure, wall-clock-independent recovery derivation contracts.
// The public reopen/tick matrix lives in plan-restart-recovery.test.mjs; this
// file pins the pure vocabulary, immutability/idempotence and redaction edges.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PLAN_RECOVERY_SOURCES,
  applyPlanAttemptRecoveryObservationInState,
  derivePlanRecovery,
  evaluatePlanAttemptRecoveryObservation,
  normalizeRecoveryObservation,
  planRecoveryObservationTargets,
  reconcilePlanAttemptRecoveryInState,
  recoveryObservationFromLiveness,
  recoveryRecordError,
} from '../domain/plan/recovery.js'

const ACTIVE = {
  attemptId: 'plan-attempt-1-M1-worker',
  seq: 1,
  actionId: 'act-p1-t1-M1-w',
  missionId: 'M1',
  role: 'worker',
  missionKind: 'build',
  owner: 'scheduler',
  source: 'scheduler',
  ownershipHistory: [{ action: 'acquire', owner: 'scheduler', actor: 'scheduler', role: 'scheduler', at: 10, ref: 'act-p1-t1-M1-w' }],
  state: 'active',
  planRevision: 1,
  inputDigest: 'a'.repeat(64),
  inputSnapshot: {},
  requestedAt: 10,
  startedAt: 10,
  terminalOutcome: 'unknown',
  terminalAt: 'unknown',
  runtimeRefs: {
    operationalAttemptId: 'unknown',
    rosterName: 'worker-M1-1',
    agentId: 'agent-worker-M1-1',
    sessionId: 'unknown',
    turnId: 'unknown',
    requestToken: 'act-p1-t1-M1-w',
  },
  dispatchOutcome: 'accepted',
}

function baseState(attempt, extra = {}) {
  return {
    schemaVersion: 5,
    revision: 4,
    towerAgentId: 'agent-tower',
    missions: [{ id: 'M1', title: 'Recovery node', status: 'active' }],
    roster: [{ name: 'worker-M1-1', agentId: 'agent-worker-M1-1', missionId: 'M1', role: 'worker', state: 'active', parentSessionId: 'agent-tower', planAttemptId: attempt.attemptId }],
    plan: {
      revision: 1,
      graph: { nodes: [{ id: 'M1', title: 'Recovery node', kind: 'build', deps: [] }], edges: [] },
      attemptLog: [attempt],
      attemptSeq: 1,
    },
    scheduler: { pending: [], running: [], attempts: [], needsHuman: [], attentionKeys: [], holds: [], blocked: [], workflow: { status: 'active' } },
    ...extra,
  }
}

test('#451 pure derivation is wall-clock independent, mutates nothing and prefers durable terminal/fenced precedence over any observation overlay', () => {
  const originalNow = Date.now
  Date.now = () => { throw new Error('recovery derivation must not read the wall clock') }
  try {
    const terminal = {
      ...ACTIVE,
      state: 'terminal',
      terminalOutcome: 'failed',
      terminalAt: 20,
      owner: 'manual',
      terminalReceipt: { receiptId: 'plan-terminal-1', attemptId: ACTIVE.attemptId, outcome: 'failed' },
      recovery: { outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 11, recordedAt: 11 },
    }
    const terminalState = baseState(terminal)
    const beforeTerminal = JSON.stringify(terminalState)
    let view = derivePlanRecovery(terminalState)
    assert.equal(JSON.stringify(terminalState), beforeTerminal, 'derivation never mutates durable state')
    assert.equal(view.M1.status, 'terminal')
    assert.equal(view.M1.label, 'terminal history')
    assert.equal(view.M1.liveConfirmed, false, 'a historical active overlay never makes terminal history live')
    assert.equal(view.M1.unknown, false)
    assert.equal(view.M1.autoRetry, false)
    assert.equal(view.M1.terminalReceiptId, 'plan-terminal-1')
    assert.equal(view.M1.ownerPreserved, true)

    const fenced = { ...ACTIVE, state: 'fenced', fence: { at: 15 }, cancellation: { hostOutcome: 'pending' } }
    view = derivePlanRecovery(baseState(fenced))
    assert.equal(view.M1.status, 'fenced-terminating')
    assert.equal(view.M1.ownership, false)
    assert.equal(view.M1.confirmed, false)
    assert.equal(view.M1.stopStatus, 'terminating-unconfirmed')
    assert.equal(view.M1.blocked, true)
    assert.match(view.M1.nextAction, /confirmStop/)
    const confirmed = { ...fenced, confirmedStop: { source: PLAN_RECOVERY_SOURCES[0], observedAt: 16, recordedAt: 16 } }
    view = derivePlanRecovery(baseState(confirmed))
    assert.equal(view.M1.status, 'fenced-confirmed')
    assert.equal(view.M1.label, 'fenced/confirmed')
    assert.equal(view.M1.confirmed, true)
    assert.equal(view.M1.ownership, false)
    assert.equal(view.M1.terminalOutcome, undefined)
    assert.match(view.M1.nextAction, /replacement|spawn|takeover/i)
  } finally {
    Date.now = originalNow
  }
})

test('#451 pure derivation states are explicit for scheduler live/unknown, manual live/unknown, pending and recorded no-runtime-identity attempts', () => {
  const state = baseState(structuredClone(ACTIVE))
  let view = derivePlanRecovery(state)
  assert.equal(view.M1.status, 'blocked-attention')
  assert.equal(view.M1.observation.outcome, null)
  assert.equal(view.M1.observation.reason, 'no-observation-recorded')
  assert.equal(view.M1.blocked, true)
  assert.equal(view.M1.attention, true)
  assert.equal(view.M1.autoRetry, false)

  state.plan.attemptLog[0].recovery = { outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 30, recordedAt: 30 }
  view = derivePlanRecovery(state)
  assert.equal(view.M1.status, 'live-confirmed')
  assert.equal(view.M1.label, 'live confirmed same attempt')
  assert.equal(view.M1.owner, 'scheduler')
  assert.equal(view.M1.ownerPreserved, true)
  assert.equal(view.M1.liveConfirmed, true)
  assert.equal(view.M1.blocked, false)

  state.plan.attemptLog[0].recovery = { outcome: 'unknown', reason: 'catalog-activity-inactive', source: PLAN_RECOVERY_SOURCES[0], observedAt: 31, recordedAt: 31 }
  state.plan.attemptLog[0].owner = 'manual'
  view = derivePlanRecovery(state)
  assert.equal(view.M1.status, 'owner-preserved-unknown')
  assert.equal(view.M1.label, 'owner preserved / liveness unknown')
  assert.equal(view.M1.owner, 'manual')
  assert.equal(view.M1.ownerPreserved, true)
  assert.equal(view.M1.blocked, false)
  assert.equal(view.M1.attention, true)
  assert.equal(view.M1.liveConfirmed, false)
  assert.match(view.M1.nextAction, /agent\.interrupt|agent\.confirmStop|returnForRetry|releaseWithoutRetry/i)

  state.plan.attemptLog[0].recovery = undefined
  delete state.plan.attemptLog[0].recovery
  state.plan.attemptLog[0].runtimeRefs.agentId = 'unknown'
  view = derivePlanRecovery(state)
  assert.equal(view.M1.status, 'owner-preserved-unknown')
  assert.equal(view.M1.unknown, true)
  assert.equal(view.M1.observation.reason, 'no-observation-recorded')

  const pendingOnly = baseState(structuredClone(ACTIVE))
  pendingOnly.plan.attemptLog = []
  pendingOnly.plan.attemptSeq = 0
  pendingOnly.scheduler.pending = [{ actionId: 'act-p1-t1-M1-w', kind: 'spawn-worker', missionId: 'M1', role: 'worker', planRevision: 1, createdAt: 40 }]
  view = derivePlanRecovery(pendingOnly)
  assert.equal(view.M1.status, 'pending-no-attempt')
  assert.equal(view.M1.label, 'pending no attempt')
  assert.equal(view.M1.ownership, false)
  assert.equal(view.M1.attemptId, null)
  assert.equal(view.M1.owner, null)
  assert.equal(view.M1.pendingIntent.actionId, 'act-p1-t1-M1-w')
  assert.match(view.M1.nextAction, /no ownership/i)
  assert.equal(pendingOnly.plan.attemptLog.length, 0, 'derivation never fabricates an attempt')

  state.plan.attemptLog[0].owner = 'scheduler'
  state.plan.attemptLog[0].runtimeRefs.agentId = 'unknown'
  state.scheduler.pending = [{ actionId: ACTIVE.actionId, kind: 'spawn-worker', missionId: 'M1', role: 'worker', planRevision: 1, createdAt: 10, deferredAt: 12 }]
  view = derivePlanRecovery(state)
  assert.equal(view.M1.status, 'pending-start')
  assert.equal(view.M1.label, 'pending/unknown')
  assert.equal(view.M1.blocked, false)
  assert.equal(view.M1.observation.reason, 'pending-launch')
})

test('#451 terminal release choices are projected from durable history without retry; non-operators see only their own attempt recovery', () => {
  const failedBase = {
    ...ACTIVE,
    state: 'terminal',
    owner: 'manual',
    terminalOutcome: 'failed',
    terminalAt: 50,
    terminalReceipt: { receiptId: 'plan-terminal-1', attemptId: ACTIVE.attemptId, outcome: 'failed' },
  }
  for (const [action, blocked, eligible] of [['release-without-retry', true, false], ['release-ownership', true, false], ['return-for-retry', false, true]]) {
    const attempt = { ...structuredClone(failedBase), ownershipHistory: [...failedBase.ownershipHistory, { action, owner: 'scheduler', previousOwner: 'manual', actor: 'tower', role: 'tower', at: 51, ref: 'r', reason: 'operator choice' }], owner: 'scheduler' }
    const view = derivePlanRecovery(baseState(attempt))
    assert.equal(view.M1.status, 'terminal')
    assert.equal(view.M1.ownershipChoice, action)
    assert.equal(view.M1.schedulerEligible, eligible)
    assert.equal(view.M1.blocked, blocked)
    assert.equal(view.M1.attention, blocked)
    assert.equal(view.M1.autoRetry, false)
  }
  // Operator sees the durable entry; another worker actor gets no recovery entry
  // for an attempt it does not own, and pending-only entries are operator-only.
  const state = baseState(structuredClone(ACTIVE))
  state.plan.attemptLog[0].recovery = { outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 60, recordedAt: 60 }
  assert.equal(derivePlanRecovery(state, { operator: true }).M1.status, 'live-confirmed')
  assert.deepEqual(derivePlanRecovery(state, { operator: false, actor: { role: 'worker', name: 'other-worker', agentId: 'agent-other' } }), {})
  assert.equal(derivePlanRecovery(state, { operator: false, actor: { role: 'worker', name: 'worker-M1-1', agentId: 'agent-worker-M1-1' } }).M1.status, 'live-confirmed')
  const pendingState = baseState(structuredClone(ACTIVE))
  pendingState.plan.attemptLog = []
  pendingState.plan.attemptSeq = 0
  pendingState.scheduler.pending = [{ actionId: 'act-x', kind: 'spawn-worker', missionId: 'M1', role: 'worker', planRevision: 1, createdAt: 1 }]
  assert.deepEqual(derivePlanRecovery(pendingState, { operator: false, actor: { role: 'worker', name: 'worker-M1-1' } }), {})
  assert.equal(derivePlanRecovery(pendingState, { operator: true, actor: { role: 'tower', name: 't' } }).M1.status, 'pending-no-attempt')
})

test('#451 observation normalization and identity binding: only explicit live is live, invalid/unknown/absent is explicit unknown and records stay bounded', () => {
  assert.deepEqual(normalizeRecoveryObservation(null), {
    status: 'unavailable', source: PLAN_RECOVERY_SOURCES[0], reason: 'observation-invalid', observedAt: 0, checkedAt: 0, attempts: {},
  })
  const normalized = normalizeRecoveryObservation({
    status: 'available', source: PLAN_RECOVERY_SOURCES[0], observedAt: 10, checkedAt: 11,
    attempts: {
      [ACTIVE.attemptId]: { outcome: 'live', reason: 'catalog-activity-running' },
      b: { outcome: 'dead', reason: 'RAW PROMPT output should never become a reason token' },
    },
  })
  assert.equal(normalized.attempts[ACTIVE.attemptId].outcome, 'live')
  assert.equal(normalized.attempts.b.outcome, 'unknown', 'there is no dead outcome in the recovery vocabulary')
  assert.match(normalized.attempts.b.reason, /^[a-z0-9-]+$/, 'unsafe host text is replaced by a bounded token')
  assert.equal(JSON.stringify(normalized).includes('RAW PROMPT'), false)

  const unknownIdentity = { ...structuredClone(ACTIVE), runtimeRefs: { ...ACTIVE.runtimeRefs, agentId: 'unknown' } }
  const evaluated = evaluatePlanAttemptRecoveryObservation(unknownIdentity, normalized)
  assert.equal(evaluated.outcome, 'unknown')
  assert.equal(evaluated.reason, 'runtime-identity-unknown', 'no observation can make an unbound attempt live')
  const live = evaluatePlanAttemptRecoveryObservation(ACTIVE, normalized)
  assert.equal(live.outcome, 'live')
  assert.equal(live.reason, 'catalog-activity-running')

  // Registry fallback is equally fail-closed: absent/unavailable is unknown.
  const targets = planRecoveryObservationTargets(baseState(ACTIVE))
  assert.equal(targets.length, 1)
  assert.equal(targets[0].agentId, 'agent-worker-M1-1')
  assert.equal(targets[0].parentSessionId, 'agent-tower')
  const fallback = recoveryObservationFromLiveness({ status: 'available', agents: { 'agent-worker-M1-1': { state: 'absent' } } }, targets, { now: 20 })
  assert.equal(fallback.attempts[ACTIVE.attemptId].outcome, 'unknown')
  assert.equal(fallback.attempts[ACTIVE.attemptId].reason, 'registry-agent-absent')
  const registryLive = recoveryObservationFromLiveness({ status: 'available', agents: { 'agent-worker-M1-1': { state: 'live' } } }, targets, { now: 20 })
  assert.equal(registryLive.attempts[ACTIVE.attemptId].outcome, 'live')

  assert.equal(recoveryRecordError({ outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 10, recordedAt: 10 }, 'x'), null)
  assert.match(recoveryRecordError({ outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 10, recordedAt: 10, rawPrompt: 'secret' }, 'x'), /unexpected field rawPrompt/)
  assert.match(recoveryRecordError({ outcome: 'dead', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 10, recordedAt: 10 }, 'x'), /must be live or unknown/)
  assert.match(recoveryRecordError({ outcome: 'unknown', reason: 'raw output with spaces', source: PLAN_RECOVERY_SOURCES[0], observedAt: 10, recordedAt: 10 }, 'x'), /bounded observation reason token/)
  assert.match(recoveryRecordError({ outcome: 'unknown', reason: 'catalog-activity-inactive', source: PLAN_RECOVERY_SOURCES[0], observedAt: 11, recordedAt: 10 }, 'x'), /predates/)
})

test('#451 observation overlay updates active attempts only on outcome transitions and never mutates fenced/terminal history', () => {
  const liveObs = normalizeRecoveryObservation({ status: 'available', source: PLAN_RECOVERY_SOURCES[0], observedAt: 30, checkedAt: 30, attempts: { [ACTIVE.attemptId]: { outcome: 'live', reason: 'catalog-activity-running' } } })
  const unknownObs = normalizeRecoveryObservation({ status: 'available', source: PLAN_RECOVERY_SOURCES[0], observedAt: 31, checkedAt: 31, attempts: { [ACTIVE.attemptId]: { outcome: 'unknown', reason: 'catalog-activity-inactive' } } })
  const state = baseState(structuredClone(ACTIVE))
  let applied = reconcilePlanAttemptRecoveryInState(state, { now: 30, observation: liveObs })
  assert.equal(applied.changed, true)
  assert.deepEqual(state.plan.attemptLog[0].recovery, { outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 30, recordedAt: 30 })
  assert.equal(state.scheduler.running.length, 1)
  assert.equal(state.scheduler.running[0].phase, 'running')
  assert.equal(state.scheduler.running[0].planAttemptId, ACTIVE.attemptId)
  const again = reconcilePlanAttemptRecoveryInState(state, { now: 35, observation: { ...liveObs, observedAt: 35, checkedAt: 35 } })
  assert.equal(again.changed, false, 'same outcome is an idempotent no-op even with a newer observation time')
  assert.equal(state.plan.attemptLog[0].recovery.observedAt, 30)
  applied = reconcilePlanAttemptRecoveryInState(state, { now: 40, observation: unknownObs })
  assert.equal(applied.changed, true)
  assert.equal(state.plan.attemptLog[0].recovery.outcome, 'unknown')
  assert.equal(state.scheduler.running[0].phase, 'unverified')
  // A fenced/terminal record is never updated by a fresh observation.
  state.plan.attemptLog[0].state = 'fenced'
  state.plan.attemptLog[0].fence = { at: 41 }
  const fencedSnapshot = JSON.stringify(state.plan.attemptLog[0])
  const untouched = reconcilePlanAttemptRecoveryInState(state, { now: 50, observation: liveObs })
  assert.equal(JSON.stringify(state.plan.attemptLog[0]), fencedSnapshot)
  assert.equal(untouched.activity.some((line) => line.includes('observed live')), false)
  state.plan.attemptLog[0].state = 'terminal'
  const terminalSnapshot = JSON.stringify(state.plan.attemptLog[0])
  applyPlanAttemptRecoveryObservationInState(state, liveObs, 60)
  assert.equal(JSON.stringify(state.plan.attemptLog[0]), terminalSnapshot)
})
