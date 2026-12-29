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
import { cancelUnlaunchedPlanAttemptInState } from '../domain/plan/unlaunched.js'
import { schedulerPlanAttemptGate } from '../domain/plan/choices.js'
import { beginAttemptInState } from '../app/attempts.js'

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

/**
 * Durable claim-only crash shape: the scheduler claim wrote its active
 * scheduler-owned attempt (all runtime binding refs still `unknown`,
 * `dispatchOutcome:"unknown"`), no operational attempt / roster row exists yet.
 */
function claimedSchedulerOrphan() {
  return {
    ...structuredClone(ACTIVE),
    runtimeRefs: { operationalAttemptId: 'unknown', rosterName: 'unknown', agentId: 'unknown', sessionId: 'unknown', turnId: 'unknown', requestToken: ACTIVE.actionId },
    dispatchOutcome: 'unknown',
  }
}

/**
 * Exact crash state after the real `beginAttempt` durable write and before
 * `reserveRoster`: build it through `beginAttemptInState` (which links the
 * operational row to the plan attempt through `linkOperationalAttemptToPlan`,
 * writing `endedAt:null`, `cause:null`, `code:null`, `agentId:null` and making
 * the plan attempt `dispatchOutcome:"accepted"` with the operational id and
 * dispatch roster name recorded). No operational fixture is hand-built.
 */
function beginAttemptBeforeReservation(claim, { rosterName = 'worker-m1-1', at = 20 } = {}) {
  const state = baseState(structuredClone(claim))
  state.roster = []
  state.attempts = []
  state.scheduler.pending = [{ actionId: claim.actionId, kind: 'spawn-worker', missionId: 'M1', role: 'worker', planRevision: 1, createdAt: 10, claimedAt: 10 }]
  const operational = beginAttemptInState(state, { missionId: 'M1', rosterName, requestId: claim.actionId, lastEvent: 'activation requested' }, at)
  return { state, operational }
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
  // F370-3: manual-owned unknown guidance names only legal actions: the
  // scheduler-to-manual takeover verb is refused for an already-manual attempt.
  assert.match(view.M1.nextAction, /agent\.interrupt.*agent\.confirmStop/i)
  assert.match(view.M1.nextAction, /returnForRetry|releaseWithoutRetry|releaseOwnership/i)
  assert.doesNotMatch(view.M1.nextAction, /takeover/i)

  state.plan.attemptLog[0].recovery = undefined
  delete state.plan.attemptLog[0].recovery
  state.plan.attemptLog[0].runtimeRefs.agentId = 'unknown'
  view = derivePlanRecovery(state)
  assert.equal(view.M1.status, 'owner-preserved-unknown')
  assert.equal(view.M1.unknown, true)
  assert.equal(view.M1.observation.reason, 'no-observation-recorded')
  // F370-3: an identity-less manual attempt cannot bind interrupt/confirmStop;
  // the guidance states the limitation instead of advertising unusable verbs.
  assert.match(view.M1.nextAction, /identity|owner|preserved/i)
  assert.doesNotMatch(view.M1.nextAction, /agent\.takeover|takeover|agent\.interrupt|agent\.confirmStop|returnForRetry|releaseWithoutRetry/i)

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

test('#451 F370-2 fenced confirmed attempts project recorded #450 release choices and their scheduler eligibility/barrier accurately', () => {
  for (const [action, blocked, eligible] of [['release-without-retry', true, false], ['release-ownership', true, false], ['return-for-retry', false, true]]) {
    const confirmed = {
      ...structuredClone(ACTIVE),
      state: 'fenced',
      owner: 'scheduler',
      fence: { at: 15, previousOwner: 'manual', actor: 'operator', role: 'tower', ref: 'f', cancellation: { requested: true, at: 15, ref: 'f' } },
      cancellation: { hostOutcome: 'pending' },
      confirmedStop: { source: PLAN_RECOVERY_SOURCES[0], observedAt: 16, recordedAt: 16 },
      ownershipHistory: [
        { action: 'acquire', owner: 'manual', actor: 'operator', role: 'tower', at: 10, ref: 'spawn' },
        { action, owner: 'scheduler', previousOwner: 'manual', actor: 'operator', role: 'tower', at: 17, ref: 'choice', reason: 'release choice', previousState: 'fenced', state: 'fenced', previousMissionStatus: 'paused', missionStatus: 'paused' },
      ],
    }
    const view = derivePlanRecovery(baseState(confirmed)).M1
    assert.equal(view.status, 'fenced-confirmed', action)
    assert.equal(view.confirmed, true, action)
    assert.equal(view.ownership, false, `${action}: a released fenced attempt is not ownership`)
    assert.equal(view.ownershipChoice, action, action)
    assert.equal(view.schedulerEligible, eligible, action)
    assert.equal(view.blocked, blocked, action)
    assert.equal(view.attention, blocked, action)
    assert.equal(view.autoRetry, false, action)
    if (eligible) assert.match(view.nextAction, /normal scheduler|fresh attempt|policy|eligible/i, action)
    else assert.match(view.nextAction, /no.*retry|planning|abandon/i, action)
  }
})

test('#451 F370-1/F370-3 never-launched evidence distinguishes proven scheduler orphans from identity-less attempts that may have requested activation', () => {
  const orphan = claimedSchedulerOrphan()
  const orphanState = baseState(orphan)
  orphanState.roster = []
  orphanState.attempts = []
  let view = derivePlanRecovery(orphanState).M1
  assert.equal(view.status, 'blocked-attention')
  assert.equal(view.neverLaunchedProof, 'no-operational-attempt')
  assert.deepEqual(view.operatorAction, { method: 'agent.cancelUnlaunchedAttempt', args: { attemptId: ACTIVE.attemptId } })
  assert.match(view.nextAction, /agent\.cancelUnlaunchedAttempt/)
  assert.doesNotMatch(view.nextAction, /agent\.takeover|agent\.interrupt|confirmStop/)

  // R492 F370-1: the real beginAttempt write (operational row with endedAt:null,
  // linked to the plan attempt through linkPlanAttemptRuntimeInState, which
  // makes dispatchOutcome accepted and records the operational id/roster name)
  // is a proven never-launched state as long as no roster reservation exists.
  const { state: stagedState, operational } = beginAttemptBeforeReservation(orphan)
  assert.equal(operational.state, 'started')
  assert.equal(operational.endedAt, null, 'real beginAttempt always writes endedAt:null')
  assert.equal(operational.cause, null)
  assert.equal(operational.code, null)
  assert.equal(operational.agentId, null)
  assert.equal(operational.requestId, ACTIVE.actionId)
  assert.equal(operational.planAttemptId, ACTIVE.attemptId)
  const stagedAttempt = stagedState.plan.attemptLog[0]
  assert.equal(stagedAttempt.dispatchOutcome, 'accepted', 'the real link path records accepted')
  assert.equal(stagedAttempt.runtimeRefs.operationalAttemptId, operational.attemptId)
  assert.equal(stagedAttempt.runtimeRefs.rosterName, 'worker-m1-1')
  assert.equal(stagedAttempt.runtimeRefs.requestToken, ACTIVE.actionId)
  assert.equal(stagedAttempt.runtimeRefs.agentId, 'unknown', 'no runtime agent identity exists yet')
  assert.equal(stagedState.roster.length, 0)
  assert.equal(stagedState.attemptTokens.find((row) => row.attemptId === operational.attemptId)?.state, 'started')
  view = derivePlanRecovery(stagedState).M1
  assert.equal(view.status, 'blocked-attention')
  assert.equal(view.neverLaunchedProof, 'operational-attempt-without-reservation')
  assert.equal(view.operatorAction.method, 'agent.cancelUnlaunchedAttempt')
  assert.doesNotMatch(view.nextAction, /agent\.takeover|agent\.interrupt|confirmStop/)

  // Once a reservation row exists the Host activation may have been requested:
  // no cancellation verb or generic takeover/confirmStop advice is advertised.
  const reservedState = structuredClone(stagedState)
  reservedState.roster = [{ name: 'worker-m1-1', missionId: 'M1', role: 'worker', state: 'reserved', parentSessionId: 'agent-tower' }]
  view = derivePlanRecovery(reservedState).M1
  assert.equal(view.status, 'blocked-attention')
  assert.equal(view.neverLaunchedProof, undefined)
  assert.equal(view.operatorAction, undefined)
  assert.match(view.nextAction, /identity|bound|preserved/i)
  assert.doesNotMatch(view.nextAction, /agent\.takeover|agent\.interrupt|confirmStop|agent\.cancelUnlaunchedAttempt/)

  // Every possibly-launched shape stays fail-closed: a real/any ended row, a
  // bound child, a failure marker, a missing link, an ambiguous duplicate or a
  // recorded runtime identity never proves never-launched.
  const failClosed = [
    ['ended state row', (s) => { s.attempts[0].state = 'ended'; s.attempts[0].endedAt = 25; s.attempts[0].cause = 'crash' }, 'operational-attempt-ended-or-bound'],
    ['finite endedAt on a started row', (s) => { s.attempts[0].endedAt = 25 }, 'operational-attempt-ended-or-bound'],
    ['malformed endedAt on a started row', (s) => { s.attempts[0].endedAt = 'later' }, 'operational-attempt-ended-or-bound'],
    ['bound child agent id', (s) => { s.attempts[0].agentId = 'agent-child-1' }, 'operational-attempt-ended-or-bound'],
    ['failure cause marker', (s) => { s.attempts[0].cause = 'quota' }, 'operational-attempt-ended-or-bound'],
    ['failure code marker', (s) => { s.attempts[0].code = 'spawn-failed' }, 'operational-attempt-ended-or-bound'],
    ['missing plan-attempt link', (s) => { delete s.attempts[0].planAttemptId }, 'operational-attempt-unlinked'],
    ['ambiguous duplicate operational row', (s) => { s.attempts.push({ ...s.attempts[0], attemptId: 'op-duplicate' }) }, 'operational-attempt-ambiguous'],
    // F370-5: any durable activation-request intent on the linked operational
    // row (even with the roster reservation already rolled back/absent) fails
    // closed: absence of a roster row alone never proves no Host call happened.
    ['durable activation-request intent recorded', (s) => { s.attempts[0].activationRequestedAt = 24 }, 'activation-request-recorded'],
    ['zero activation-request intent timestamp', (s) => { s.attempts[0].activationRequestedAt = 0 }, 'activation-request-recorded'],
    ['malformed string activation-request intent', (s) => { s.attempts[0].activationRequestedAt = 'soon' }, 'activation-request-recorded'],
    ['malformed boolean activation-request intent', (s) => { s.attempts[0].activationRequestedAt = true }, 'activation-request-recorded'],
    ['negative activation-request intent', (s) => { s.attempts[0].activationRequestedAt = -1 }, 'activation-request-recorded'],
    ['non-finite activation-request intent', (s) => { s.attempts[0].activationRequestedAt = Number.NaN }, 'activation-request-recorded'],
    ['recorded runtime agent identity', (s) => { s.plan.attemptLog[0].runtimeRefs.agentId = 'agent-child-1' }, 'runtime-identity-recorded'],
    ['live observation overlay', (s) => { s.plan.attemptLog[0].recovery = { outcome: 'live', reason: 'catalog-activity-running', source: PLAN_RECOVERY_SOURCES[0], observedAt: 21, recordedAt: 21 } }, 'observation-live', 'live-confirmed'],
  ]
  for (const [label, mutate, expectedProof, expectedStatus = 'blocked-attention'] of failClosed) {
    const candidate = structuredClone(stagedState)
    mutate(candidate)
    const blocked = derivePlanRecovery(candidate).M1
    assert.equal(blocked.status, expectedStatus, label)
    assert.equal(blocked.neverLaunchedProof, undefined, `${label}: no never-launched proof`)
    assert.equal(blocked.operatorAction, undefined, `${label}: no cancellation verb advertised`)
    assert.doesNotMatch(blocked.nextAction, /agent\.interrupt|agent\.confirmStop|agent\.cancelUnlaunchedAttempt/i, `${label}: no unusable generic verb`)
    assert.throws(
      () => cancelUnlaunchedPlanAttemptInState(candidate, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'attempt to cancel a possibly launched claim', ref: `domain-refuse-${expectedProof}`, at: 90 }),
      (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-not-proven-unlaunched' && error.details?.proof === expectedProof,
      `${label}: cancellation refuses with ${expectedProof}`,
    )
  }
  const stampedReservation = structuredClone(stagedState)
  stampedReservation.roster = [{ name: 'other-name', missionId: 'M1', role: 'worker', state: 'reserved', planAttemptId: ACTIVE.attemptId, parentSessionId: 'agent-tower' }]
  view = derivePlanRecovery(stampedReservation).M1
  assert.equal(view.neverLaunchedProof, undefined, 'a roster row stamped with the attempt is a reservation even under another name')
  assert.equal(view.operatorAction, undefined)

  // Scheduler-owned unknown liveness with a known bound identity may still use
  // the legal operator verbs; the identity-less manual case may not.
  const bound = baseState(structuredClone(ACTIVE))
  bound.plan.attemptLog[0].recovery = { outcome: 'unknown', reason: 'catalog-activity-inactive', source: PLAN_RECOVERY_SOURCES[0], observedAt: 70, recordedAt: 70 }
  view = derivePlanRecovery(bound).M1
  assert.equal(view.status, 'blocked-attention')
  assert.match(view.nextAction, /agent\.takeover|agent\.interrupt/)
  const manualBound = baseState(structuredClone(ACTIVE))
  manualBound.plan.attemptLog[0].owner = 'manual'
  manualBound.plan.attemptLog[0].recovery = { outcome: 'unknown', reason: 'catalog-activity-inactive', source: PLAN_RECOVERY_SOURCES[0], observedAt: 70, recordedAt: 70 }
  view = derivePlanRecovery(manualBound).M1
  assert.equal(view.status, 'owner-preserved-unknown')
  assert.doesNotMatch(view.nextAction, /takeover/i)
  assert.match(view.nextAction, /agent\.interrupt.*agent\.confirmStop/i)
  manualBound.roster = []
  view = derivePlanRecovery(manualBound).M1
  assert.equal(view.status, 'owner-preserved-unknown')
  assert.match(view.nextAction, /identity|owner|preserved/i)
  assert.doesNotMatch(view.nextAction, /takeover|agent\.interrupt|agent\.confirmStop|returnForRetry|releaseOwnership/i)
})

test('#451 F370-4 scheduler manual-owner attention names only bindable actions: identity-less is neutral, bound keeps interrupt -> confirmStop, role kinds stay worker/reviewer', () => {
  const manualPlan = (attempt) => ({ revision: 1, attemptLog: [attempt] })
  const identityLess = { ...structuredClone(ACTIVE), owner: 'manual', recovery: undefined, runtimeRefs: { ...ACTIVE.runtimeRefs, agentId: 'unknown', operationalAttemptId: 'unknown', rosterName: 'unknown' } }
  delete identityLess.recovery
  for (const options of [{ now: 70, planRevision: 1, boundRosterIdentity: false }, { now: 70, planRevision: 1 }]) {
    const gate = schedulerPlanAttemptGate(manualPlan(identityLess), 'M1', options)
    assert.equal(gate.skip, true)
    assert.equal(gate.block, undefined)
    assert.equal(gate.attention.kind, 'manual-owner-preserved-liveness-unknown')
    assert.equal(gate.attention.missionId, 'M1')
    assert.doesNotMatch(gate.attention.reason, /interrupt|confirmStop|takeover/i, 'identity-less manual attention advertises no verb that cannot bind')
    assert.match(gate.attention.reason, /manual owner and attempt id preserved/i)
    assert.match(gate.attention.reason, /no bindable runtime\/roster identity is recorded/i)
    assert.match(gate.attention.reason, /cannot be fenced or confirmed from Host evidence/i)
    assert.match(gate.attention.reason, /never duplicated, auto-retried or released/i)
    assert.ok(gate.attention.reason.length <= 300, 'attention narrative fits the persisted 300-character bound')
  }
  const manualBound = { ...structuredClone(ACTIVE), owner: 'manual', recovery: { outcome: 'unknown', reason: 'catalog-activity-inactive', source: PLAN_RECOVERY_SOURCES[0], observedAt: 70, recordedAt: 70 } }
  const boundGate = schedulerPlanAttemptGate(manualPlan(manualBound), 'M1', { now: 70, planRevision: 1, boundRosterIdentity: true })
  assert.equal(boundGate.skip, true)
  assert.equal(boundGate.attention.kind, 'manual-owner-preserved-liveness-unknown')
  assert.match(boundGate.attention.reason, /agent\.interrupt on the bound roster row then agent\.confirmStop/i)
  assert.match(boundGate.attention.reason, /#450 release choice or fresh replacement/i)
  assert.ok(boundGate.attention.reason.length <= 300, 'bound attention narrative fits the persisted 300-character bound without truncating the legal guidance')
  assert.doesNotMatch(boundGate.attention.reason, /takeover/i, 'takeover of an already manual-owned attempt is refused and never advertised')
  // Role predicates preserve the existing attention kinds for worker and
  // reviewer attempts; any other role keeps the previous worker fallback.
  const unknownLiveness = { outcome: 'unknown', reason: 'catalog-activity-inactive', source: PLAN_RECOVERY_SOURCES[0], observedAt: 70, recordedAt: 70 }
  const reviewerGate = schedulerPlanAttemptGate(manualPlan({ ...structuredClone(ACTIVE), role: 'reviewer', recovery: unknownLiveness }), 'M1', { now: 70, planRevision: 1, boundRosterIdentity: false })
  assert.equal(reviewerGate.attention.kind, 'reviewer-liveness-unknown')
  const workerGate = schedulerPlanAttemptGate(manualPlan({ ...structuredClone(ACTIVE), role: 'worker', recovery: unknownLiveness }), 'M1', { now: 70, planRevision: 1, boundRosterIdentity: false })
  assert.equal(workerGate.attention.kind, 'worker-liveness-unknown')
  const unknownRoleGate = schedulerPlanAttemptGate(manualPlan({ ...structuredClone(ACTIVE), role: 'custom-role', recovery: unknownLiveness }), 'M1', { now: 70, planRevision: 1, boundRosterIdentity: false })
  assert.equal(unknownRoleGate.attention.kind, 'worker-liveness-unknown')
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
  // Reviewer note: an unknown streak keeps the freshest bounded reason/source
  // instead of sticking on the first stale reason; identical repeats still no-op.
  const streakState = baseState(structuredClone(ACTIVE))
  const unavailable = normalizeRecoveryObservation({ status: 'unavailable', source: PLAN_RECOVERY_SOURCES[0], observedAt: 40, checkedAt: 40, attempts: {} })
  const absent = normalizeRecoveryObservation({ status: 'available', source: PLAN_RECOVERY_SOURCES[0], observedAt: 45, checkedAt: 45, attempts: { [ACTIVE.attemptId]: { outcome: 'unknown', reason: 'catalog-agent-absent' } } })
  let streak = reconcilePlanAttemptRecoveryInState(streakState, { now: 40, observation: unavailable })
  assert.equal(streak.changed, true)
  assert.equal(streakState.plan.attemptLog[0].recovery.reason, 'observation-unavailable')
  streak = reconcilePlanAttemptRecoveryInState(streakState, { now: 46, observation: { ...unavailable, observedAt: 46, checkedAt: 46 } })
  assert.equal(streak.changed, false, 'identical unknown reason/source is an idempotent no-op')
  streak = reconcilePlanAttemptRecoveryInState(streakState, { now: 47, observation: absent })
  assert.equal(streak.changed, true, 'a fresher unknown reason replaces the stale streak reason')
  assert.equal(streakState.plan.attemptLog[0].recovery.outcome, 'unknown')
  assert.equal(streakState.plan.attemptLog[0].recovery.reason, 'catalog-agent-absent')
  assert.equal(streakState.plan.attemptLog[0].recovery.recordedAt, 47)
})

test('#451 F370-1 pure cancel transition resolves only proven-never-launched scheduler claims; the real beginAttempt row is settled atomically and activation-possible/unauthorized calls fail closed', () => {
  const orphan = claimedSchedulerOrphan()
  // Real post-beginAttempt/pre-reserveRoster shape (endedAt:null, linked,
  // accepted dispatch) produced by beginAttemptInState, never hand-built.
  const first = beginAttemptBeforeReservation(orphan)
  const stagedState = first.state
  const operational = stagedState.attempts[0]
  assert.equal(operational.attemptId, first.operational.attemptId)
  assert.equal(operational.endedAt, null)
  const beforeUnauthorized = JSON.stringify(stagedState)
  assert.throws(
    () => cancelUnlaunchedPlanAttemptInState(stagedState, { attemptId: ACTIVE.attemptId, actor: { name: 'worker-m1-1', role: 'worker' }, reason: 'self service cancel', ref: 'domain-unauth', at: 90 }),
    (error) => error.code === 'not-authorized' && error.details?.reason === 'plan-ownership-unauthorized',
  )
  assert.equal(JSON.stringify(stagedState), beforeUnauthorized, 'unauthorized cancel mutates nothing')
  const cancelled = cancelUnlaunchedPlanAttemptInState(stagedState, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'proven never launched after beginAttempt before reservation', ref: 'domain-cancel-1', at: 90 })
  assert.equal(cancelled.changed, true)
  assert.equal(cancelled.duplicate, false)
  assert.equal(cancelled.action, 'cancel-unlaunched')
  assert.equal(cancelled.proof, 'operational-attempt-without-reservation')
  assert.equal(cancelled.schedulerEligible, true)
  assert.deepEqual(cancelled.operationalSettlement, { attemptId: operational.attemptId, state: 'ended', cause: 'cancelled', code: 'never-launched', endedAt: 90 })
  const attempt = stagedState.plan.attemptLog[0]
  assert.equal(attempt.state, 'terminal')
  assert.equal(attempt.terminalOutcome, 'cancelled')
  assert.equal(attempt.owner, 'scheduler')
  assert.equal(attempt.terminalReceipt.actor, 'tower')
  assert.equal(attempt.ownershipHistory.at(-1).action, 'cancel-unlaunched')
  assert.equal(attempt.ownershipHistory.at(-1).proof, 'operational-attempt-without-reservation')
  assert.equal(attempt.ownershipHistory.at(-1).reason, 'proven never launched after beginAttempt before reservation')
  assert.deepEqual(attempt.ownershipHistory.at(-1).operationalSettlement, cancelled.operationalSettlement, 'F370-6: normalized settlement facts are persisted on the audited ownership action itself')
  // The linked still-started operational row is closed in the same draft:
  // ended/cancelled truthfully, no death notification, no Host stop, no child.
  assert.equal(stagedState.attempts.length, 1)
  assert.equal(operational.state, 'ended')
  assert.equal(operational.endedAt, 90)
  assert.equal(operational.at, 90)
  assert.equal(operational.cause, 'cancelled')
  assert.equal(operational.code, 'never-launched')
  assert.equal(operational.agentId, null)
  assert.equal(operational.signal, null)
  assert.equal(operational.resumable, false)
  assert.equal(operational.partialOutputRef, null)
  assert.equal(typeof operational.remedy, 'string')
  assert.match(operational.message, /never-launched claim|cancelled by explicit operator action before any Host launch/i)
  assert.match(operational.lastEvent, /cancelled before any Host launch/)
  assert.equal((stagedState.messages ?? []).length, 0, 'cancellation fabricates no agent-died notification')
  assert.equal((stagedState.events ?? []).length, 0, 'cancellation emits no automatic death event')
  assert.equal(stagedState.attemptTokens.find((row) => row.attemptId === operational.attemptId).state, 'ended', 'token index mirrors the closed row')
  assert.equal(stagedState.scheduler.pending.length, 0, 'claimed orphan marker is retired')
  assert.equal(stagedState.scheduler.attempts.some((row) => row.state === 'cancelled'), false, 'no unrelated scheduler row touched')
  const snapshot = JSON.stringify(stagedState)
  const duplicate = cancelUnlaunchedPlanAttemptInState(stagedState, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'repeat', ref: 'domain-cancel-2', at: 91 })
  assert.equal(duplicate.duplicate, true)
  assert.equal(duplicate.changed, false)
  assert.equal(duplicate.receiptId, cancelled.receiptId)
  assert.deepEqual(duplicate.operationalSettlement, cancelled.operationalSettlement, 'duplicate replay reports the same settled operational row')
  assert.equal(JSON.stringify(stagedState), snapshot, 'duplicate cancel is a pure no-op')
  // F370-6 R495: once the bounded operational ledger prunes the ended row, the
  // duplicate replay still reports the identical durable settlement (never null
  // and never misreported as claim-only) because it is read from the recorded
  // ownership action, not from live state.attempts.
  const pruned = structuredClone(stagedState)
  pruned.attempts = []
  const prunedSnapshot = JSON.stringify(pruned)
  const replayAfterPrune = cancelUnlaunchedPlanAttemptInState(pruned, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'proven never launched after beginAttempt before reservation', ref: 'domain-cancel-1', at: 999 })
  assert.equal(replayAfterPrune.duplicate, true)
  assert.equal(replayAfterPrune.changed, false)
  assert.equal(replayAfterPrune.receiptId, cancelled.receiptId)
  assert.deepEqual(replayAfterPrune.operationalSettlement, cancelled.operationalSettlement, 'settlement survives pruning of the operational row')
  assert.notEqual(replayAfterPrune.operationalSettlement, null)
  assert.equal(JSON.stringify(pruned), prunedSnapshot, 'duplicate replay after pruning is a pure no-op')
  // Claim-only window (no operational row at all) still resolves with no
  // operational settlement to report, on the first receipt and on replay.
  const claimOnly = baseState(claimedSchedulerOrphan())
  claimOnly.roster = []
  claimOnly.attempts = []
  const claimReceipt = cancelUnlaunchedPlanAttemptInState(claimOnly, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'claim-only orphan cancel', ref: 'domain-claim-only', at: 90 })
  assert.equal(claimReceipt.proof, 'no-operational-attempt')
  assert.equal(claimReceipt.operationalSettlement, null)
  assert.equal(claimReceipt.changed, true)
  const claimAction = claimOnly.plan.attemptLog[0].ownershipHistory.at(-1)
  assert.equal(claimAction.action, 'cancel-unlaunched')
  assert.equal(Object.hasOwn(claimAction, 'operationalSettlement'), false, 'claim-only action persists no settlement field')
  const claimReplay = cancelUnlaunchedPlanAttemptInState(claimOnly, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'repeat claim-only', ref: 'domain-claim-only-2', at: 91 })
  assert.equal(claimReplay.duplicate, true)
  assert.equal(claimReplay.changed, false)
  assert.equal(claimReplay.operationalSettlement, null)
  // Activation-possible reservation: proof fails closed and nothing changes.
  const reserved = beginAttemptBeforeReservation(orphan)
  reserved.state.roster = [{ name: 'worker-m1-1', missionId: 'M1', role: 'worker', state: 'reserved', parentSessionId: 'agent-tower' }]
  const beforeReserved = JSON.stringify(reserved.state)
  assert.throws(
    () => cancelUnlaunchedPlanAttemptInState(reserved.state, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'try to cancel activation-possible', ref: 'domain-reserved', at: 92 }),
    (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-not-proven-unlaunched' && error.details?.proof === 'roster-reservation-present',
  )
  assert.equal(JSON.stringify(reserved.state), beforeReserved, 'unproven cancel mutates nothing (operational row still started)')
  // A really ended operational row (finite endedAt) is never treated as
  // never-launched and is left untouched on refusal.
  const ended = beginAttemptBeforeReservation(orphan)
  ended.state.attempts[0].state = 'ended'
  ended.state.attempts[0].endedAt = 25
  ended.state.attempts[0].cause = 'crash'
  const beforeEnded = JSON.stringify(ended.state)
  assert.throws(
    () => cancelUnlaunchedPlanAttemptInState(ended.state, { attemptId: ACTIVE.attemptId, actor: { name: 'tower', role: 'tower' }, reason: 'cannot cancel an ended operational attempt', ref: 'domain-ended', at: 92 }),
    (error) => error.code === 'invalid-transition' && error.details?.reason === 'plan-attempt-not-proven-unlaunched' && error.details?.proof === 'operational-attempt-ended-or-bound',
  )
  assert.equal(JSON.stringify(ended.state), beforeEnded, 'ended operational row refuses with no mutation')
})
