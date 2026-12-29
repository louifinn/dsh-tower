// M371 / #452: legacy rc.4 provenance labelling and explicit legacy resolution.
//
// Pure domain matrix: read-time projection labels only legacy/unknown records
// without touching persisted fields, the operator transition records one
// attestation in additive state and applies the existing paused/abandoned
// lifecycle without fabricating attempts, owners, timestamps or confirmed stop.
import test from 'node:test'
import assert from 'node:assert/strict'
import { TowerToolError } from '../domain/errors.js'
import {
  PLAN_LEGACY_ACTION,
  PLAN_LEGACY_LABEL,
  PLAN_LEGACY_OUTCOMES,
  PLAN_LEGACY_REASON_MAX,
  PLAN_LEGACY_REF_MAX,
  derivePlanLegacyProvenance,
  legacyActiveUnownedEditRefusal,
  planLegacyResolutionFor,
  planLegacyResolutionsError,
  resolveLegacyPlanNodeInState,
} from '../domain/plan/legacy.js'

const OLD = 1_700_000_000_000
const OPERATOR = Object.freeze({ name: 'tower', role: 'tower' })
const RESOLUTION_KEYS = [
  'action', 'receiptId', 'missionId', 'outcome', 'actor', 'role', 'at', 'ref', 'reason',
  'previousMissionStatus', 'missionStatus',
]

function graphNode(id, status, extra = {}) {
  return { id, title: `Legacy ${id}`, kind: 'build', status, deps: [], priority: 0, deferred: false, paused: status === 'paused', addedBy: 'plan', ...extra }
}

function mission(id, status, extra = {}) {
  return {
    id,
    title: `Legacy ${id}`,
    kind: 'build',
    status,
    scope: [`src/${id.toLowerCase()}.js`],
    tasks: [{ text: `task ${id}`, status: status === 'completed' ? 'done' : 'open' }],
    deps: [],
    reviews: [],
    updatedAt: OLD,
    ...extra,
  }
}

/** Realistic rc.4-era document: plan/scheduler-era records with no authoritative ledgers. */
function legacyRc4State() {
  const digest = 'abc12345def67890'
  return {
    schemaVersion: 5,
    revision: 12,
    updatedAt: OLD,
    base: 'main',
    missions: [
      mission('M1', 'active', { owner: 'legacy-worker' }),
      mission('M2', 'completed', { owner: 'legacy-worker', completedAt: OLD }),
      mission('M3', 'planned'),
      mission('M4', 'paused', { pauseCause: 'user' }),
      mission('M5', 'merged', { mergedAt: OLD }),
      mission('M6', 'abandoned', { abandonedAt: OLD }),
    ],
    roster: [
      { name: 'legacy-worker', agentId: 'agent-legacy-worker', sessionId: 'agent-legacy-worker', parentSessionId: 'owner-1', missionId: 'M1', role: 'worker', state: 'inactive', reservedAt: OLD, spawnedAt: OLD },
      { name: 'legacy-reviewer', agentId: 'agent-legacy-reviewer', sessionId: 'agent-legacy-reviewer', parentSessionId: 'owner-1', missionId: 'M2', role: 'reviewer', state: 'inactive', reservedAt: OLD, spawnedAt: OLD },
    ],
    reviews: [
      { id: 'R-legacy-M1-1', missionId: 'M1', branch: 'tower/M1', status: 'clean', mergeVerdict: 'merge', reviewer: 'legacy-reviewer', findings: [], at: OLD },
      { id: 'R-legacy-M2-1', missionId: 'M2', branch: 'tower/M2', status: 'clean', mergeVerdict: 'merge', reviewer: 'legacy-reviewer', findings: [], at: OLD },
    ],
    attempts: [],
    plan: {
      revision: 3,
      editSeq: 3,
      reviewSeq: 1,
      digest,
      updatedAt: OLD,
      graph: {
        nodes: [
          graphNode('M1', 'active'),
          graphNode('M2', 'completed'),
          graphNode('M3', 'planned'),
          graphNode('M4', 'paused'),
          graphNode('M5', 'merged'),
          graphNode('M6', 'abandoned'),
        ],
        edges: [],
      },
      reviews: [
        { id: 'pr-legacy-1', revision: 3, round: 1, reviewer: 'legacy-plan-reviewer', verdict: 'pass', findings: [], suggestions: [], risks: [], questions: [], at: OLD, digest },
      ],
      review: { revision: 3, status: 'passed', round: 1, startedAt: OLD, decidedAt: OLD, digest, reviewId: 'pr-legacy-1', passedBy: 'reviewer' },
    },
  }
}

/** Legacy nodes beside new authoritative records (new revision ops, attempt, bound reviews). */
function mixedState() {
  const state = legacyRc4State()
  const digest = state.plan.digest
  state.missions.push(mission('M7', 'completed', { owner: 'new-worker', completedAt: OLD + 50 }))
  state.missions.push(mission('M8', 'planned'))
  state.plan.graph.nodes.push(graphNode('M7', 'completed'))
  state.plan.graph.nodes.push(graphNode('M8', 'planned'))
  state.plan.revision = 4
  state.plan.updatedAt = OLD + 50
  state.plan.revisionLog = [
    {
      revision: 4,
      previousRevision: 3,
      at: OLD + 50,
      operations: [{ op: 'add', missionId: 'M7' }, { op: 'add', missionId: 'M8' }],
      digest,
      snapshot: { nodes: [], edges: [] },
    },
  ]
  state.plan.attemptSeq = 1
  state.plan.attemptLog = [
    {
      attemptId: 'plan-attempt-1-M7-worker',
      seq: 1,
      actionId: 'spawn-M7-worker',
      missionId: 'M7',
      role: 'worker',
      missionKind: 'build',
      owner: 'scheduler',
      source: 'scheduler',
      ownershipHistory: [{ action: 'acquire', owner: 'scheduler', actor: 'scheduler', role: 'scheduler', at: OLD + 50, ref: 'spawn-M7-worker' }],
      state: 'terminal',
      planRevision: 4,
      inputDigest: 'a'.repeat(64),
      inputSnapshot: {},
      requestedAt: OLD + 50,
      startedAt: OLD + 50,
      terminalOutcome: 'completed',
      terminalAt: OLD + 60,
      runtimeRefs: { operationalAttemptId: 'unknown', rosterName: 'new-worker', agentId: 'agent-new-worker', sessionId: 'unknown', turnId: 'unknown', requestToken: 'spawn-M7-worker' },
      dispatchOutcome: 'accepted',
    },
  ]
  state.plan.evidenceSeq = 2
  state.plan.evidenceLog = [
    { id: 'pe-1', seq: 1, kind: 'review-verdict', at: OLD + 55, planRevision: 4, inputDigest: 'a'.repeat(64), missionId: 'M7', attemptId: 'plan-attempt-1-M7-worker', reviewedCommit: 'b'.repeat(40), reviewId: 'R-new-M7-1', status: 'clean', mergeVerdict: 'merge', dedupeKey: 'review-verdict:R-new-M7-1' },
    { id: 'pe-2', seq: 2, kind: 'plan-review', at: OLD + 56, planRevision: 4, inputDigest: 'c'.repeat(64), verdict: 'pass', decidedBy: 'reviewer', reviewId: 'pr-new-4', round: 2, dedupeKey: 'plan-review:4:pr-new-4:2:reviewer:pass' },
  ]
  state.reviews.push({
    id: 'R-new-M7-1', missionId: 'M7', branch: 'tower/M7', status: 'clean', mergeVerdict: 'merge', reviewer: 'new-reviewer', findings: [], at: OLD + 55,
    attemptId: 'plan-attempt-1-M7-worker', planRevision: 4, inputDigest: 'a'.repeat(64), reviewedCommit: 'b'.repeat(40),
  })
  state.plan.reviews.push({
    id: 'pr-new-4', revision: 4, round: 2, reviewer: 'new-plan-reviewer', verdict: 'pass', findings: [], suggestions: [], risks: [], questions: [], at: OLD + 56, digest,
  })
  return state
}

function validResolvedState() {
  const state = legacyRc4State()
  resolveLegacyPlanNodeInState(state, { missionId: 'M1', outcome: 'stopped', actor: OPERATOR, reason: 'rc.4 worker is gone; stop the legacy record', ref: 'domain-stop-1', at: OLD + 100 })
  return state
}

test('#452 domain projection: rc.4 legacy records are labelled explicitly and only unclear records are listed; persisted state is untouched', () => {
  const state = legacyRc4State()
  const before = structuredClone(state)
  const view = derivePlanLegacyProvenance(state)
  assert.deepEqual(state, before, 'derivePlanLegacyProvenance is a pure read and never mutates state')
  assert.equal(PLAN_LEGACY_LABEL, 'legacy / unknown-provenance')
  assert.deepEqual(Object.keys(view.nodes).sort(), ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'])
  for (const [id, entry] of Object.entries(view.nodes)) {
    assert.equal(entry.provenance, 'legacy', id)
    assert.equal(entry.label, PLAN_LEGACY_LABEL, id)
    assert.equal(entry.resolved, false, id)
    assert.equal(Object.hasOwn(entry, 'resolution'), false, id)
    assert.equal(Object.hasOwn(entry, 'owner'), false, `${id}: no synthetic owner field`)
    assert.equal(Object.hasOwn(entry, 'attemptId'), false, `${id}: no synthetic attempt field`)
    assert.equal(Object.hasOwn(entry, 'confirmedStop'), false, `${id}: no confirmed stop field`)
    assert.equal(Object.hasOwn(entry, 'missionId'), false, `${id}: map key is the mission id`)
  }
  const m1 = view.nodes.M1
  assert.equal(m1.classification, 'legacy-active-unowned')
  assert.equal(m1.unresolved, true)
  assert.equal(m1.historicalOnly, false)
  assert.deepEqual(m1.operatorAction, { method: 'agent.resolveLegacy', args: { missionId: 'M1' } })
  assert.match(m1.nextAction, /legacy active-unowned/i)
  assert.match(m1.nextAction, /agent\.resolveLegacy/)
  assert.doesNotMatch(m1.nextAction, /confirmed stop was recorded|auto-retry/i)
  const m2 = view.nodes.M2
  assert.equal(m2.classification, 'legacy-completed')
  assert.equal(m2.unresolved, false)
  assert.equal(m2.historicalOnly, true)
  assert.equal(m2.operatorAction, undefined)
  assert.match(m2.nextAction, /historical only/i)
  assert.match(m2.nextAction, /never authorises new attempts or work/i)
  for (const id of ['M3', 'M4']) {
    const entry = view.nodes[id]
    assert.equal(entry.classification, 'legacy-unstarted', id)
    assert.equal(entry.unresolved, false, id)
    assert.equal(entry.historicalOnly, false, id)
    assert.equal(entry.operatorAction, undefined, id)
    assert.match(entry.nextAction, /fresh authoritative attempt/i, id)
  }
  for (const id of ['M5', 'M6']) {
    const entry = view.nodes[id]
    assert.equal(entry.classification, 'legacy-terminal', id)
    assert.equal(entry.unresolved, false, id)
    assert.equal(entry.historicalOnly, true, id)
    assert.equal(entry.operatorAction, undefined, id)
  }
  assert.deepEqual(view.reviews.plan.map((row) => row.id), ['pr-legacy-1'])
  assert.deepEqual(view.reviews.mission.map((row) => row.id), ['R-legacy-M1-1', 'R-legacy-M2-1'])
  for (const row of [...view.reviews.plan, ...view.reviews.mission]) {
    assert.equal(row.provenance, 'legacy')
    assert.equal(row.label, PLAN_LEGACY_LABEL)
    assert.equal(row.historicalOnly, true)
    assert.equal(row.authorisesNewAttempt, false)
    assert.equal(row.authorisesNewWork, false)
  }
})

test('#452 domain projection: mixed states label only legacy records; new authoritative attempts and bound reviews are not labelled legacy', () => {
  const state = mixedState()
  const before = structuredClone(state)
  const view = derivePlanLegacyProvenance(state)
  assert.deepEqual(state, before, 'mixed projection never mutates state')
  assert.deepEqual(Object.keys(view.nodes).sort(), ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'], 'new authoritative M7/M8 are not labelled legacy')
  assert.equal(view.nodes.M1.classification, 'legacy-active-unowned')
  assert.equal(view.nodes.M2.classification, 'legacy-completed')
  assert.equal(Object.hasOwn(view.nodes, 'M7'), false)
  assert.equal(Object.hasOwn(view.nodes, 'M8'), false)
  assert.deepEqual(view.reviews.plan.map((row) => row.id), ['pr-legacy-1'], 'only the old plan review round is legacy-labelled')
  assert.deepEqual(view.reviews.mission.map((row) => row.id), ['R-legacy-M1-1', 'R-legacy-M2-1'], 'the new bound review is not legacy-labelled')
  assert.deepEqual(view.reviews.mission.find((row) => row.id === 'R-legacy-M2-1').missionId, 'M2')
})

test('#452 domain projection: a brand-new authoritative plan has no legacy labels at all', () => {
  const state = {
    schemaVersion: 5,
    revision: 1,
    missions: [mission('M1', 'planned')],
    roster: [],
    reviews: [],
    plan: {
      revision: 1,
      digest: 'abc12345def67890',
      updatedAt: OLD,
      graph: { nodes: [graphNode('M1', 'planned')], edges: [] },
      reviews: [],
      review: null,
      revisionLog: [{ revision: 1, previousRevision: 0, at: OLD, operations: [{ op: 'plan', missions: [{ id: 'M1' }] }], digest: 'abc12345def67890', snapshot: { nodes: [], edges: [] } }],
      attemptLog: [],
      attemptSeq: 0,
      evidenceLog: [],
      evidenceSeq: 0,
    },
  }
  const view = derivePlanLegacyProvenance(state)
  assert.deepEqual(view, { nodes: {}, reviews: { plan: [], mission: [] } })
})

test('#452 domain resolveLegacy stopped: one additive attestation, existing paused lifecycle, no fabricated facts', () => {
  const state = legacyRc4State()
  state.missions[0].tasks = [{ text: 'legacy in-progress task', status: 'in_progress' }]
  const planBefore = structuredClone(state.plan)
  const missionBefore = structuredClone(state.missions[0])
  const reviewsBefore = structuredClone(state.reviews)
  const at = OLD + 100
  const reason = 'rc.4 worker is gone; operator attests the legacy node stopped'
  const result = resolveLegacyPlanNodeInState(state, { missionId: 'M1', outcome: 'stopped', actor: OPERATOR, reason, ref: 'domain-stop-1', at })
  assert.equal(result.changed, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.receiptId, 'legacy-resolution-M1')
  assert.equal(result.kind, 'plan-legacy-resolution')
  assert.equal(result.action, PLAN_LEGACY_ACTION)
  assert.equal(result.missionId, 'M1')
  assert.equal(result.outcome, 'stopped')
  assert.equal(result.actor, 'tower')
  assert.equal(result.role, 'tower')
  assert.equal(result.at, at)
  assert.equal(result.ref, 'domain-stop-1')
  assert.equal(result.reason, reason)
  assert.equal(result.previousMissionStatus, 'active')
  assert.equal(result.missionStatus, 'paused')
  assert.equal(result.resolved, true)
  assert.equal(result.attemptCreated, false)
  assert.equal(result.confirmedStop, false)
  assert.equal(result.schedulerEligible, false)
  assert.match(result.summary, /no attempt, owner, confirmed stop or Host launch was created/i)

  const mission = state.missions[0]
  assert.equal(mission.status, 'paused')
  assert.equal(mission.pauseCause, 'user')
  assert.equal(mission.updatedAt, at)
  assert.equal(mission.owner, 'legacy-worker', 'existing rc.4 owner field is preserved, never rewritten or invented')
  assert.deepEqual(mission.tasks, [{ text: 'legacy in-progress task', status: 'open' }], 'existing paused lifecycle returns an in-progress task to open')
  assert.equal(mission.notes, missionBefore.notes)

  assert.equal(state.plan.revision, planBefore.revision, 'no plan revision minted')
  assert.equal(state.plan.digest, planBefore.digest)
  assert.equal(state.plan.updatedAt, planBefore.updatedAt)
  assert.equal(state.plan.revisionLog, undefined, 'no revision log or snapshot fabricated')
  assert.equal(state.plan.attemptLog, undefined, 'no attempt ledger entry fabricated')
  assert.equal(state.plan.attemptSeq, undefined, 'no attempt counter consumed')
  assert.equal(state.plan.evidenceLog, undefined, 'no evidence minted')
  assert.equal(state.plan.evidenceSeq, undefined)
  assert.deepEqual(state.plan.reviews, planBefore.reviews)
  assert.deepEqual(state.plan.review, planBefore.review)
  assert.deepEqual(state.reviews, reviewsBefore)
  assert.equal(state.attempts.length, 0)
  assert.equal(state.plan.legacyResolutions.length, 1)
  const record = state.plan.legacyResolutions[0]
  assert.deepEqual(Object.keys(record).sort(), [...RESOLUTION_KEYS].sort())
  assert.deepEqual(record, {
    action: 'resolve-legacy',
    receiptId: 'legacy-resolution-M1',
    missionId: 'M1',
    outcome: 'stopped',
    actor: 'tower',
    role: 'tower',
    at,
    ref: 'domain-stop-1',
    reason,
    previousMissionStatus: 'active',
    missionStatus: 'paused',
  })
  assert.equal(planLegacyResolutionFor(state.plan, 'M1'), record)
  const serialized = JSON.stringify(state)
  assert.equal(/"confirmedStop"|"confirmed-stopped"|"attemptLog"|"owner"\s*:\s*"(?:manual|scheduler)"/.test(serialized), false, 'no confirmed stop, attempt log or invented attempt owner in durable state')
  assert.equal(planLegacyResolutionsError(state.plan), null)
  assert.equal(derivePlanLegacyProvenance(state).nodes.M1.resolution.outcome, 'stopped')
})

test('#452 domain resolveLegacy abandoned: uses existing abandon lifecycle and keeps the same attestation', () => {
  const state = legacyRc4State()
  state.missions[0].tasks = [{ text: 'legacy running task', status: 'in_progress' }]
  const planBefore = structuredClone(state.plan)
  const at = OLD + 200
  const reason = 'rc.4 node was never driven to completion; abandon it explicitly'
  const result = resolveLegacyPlanNodeInState(state, { missionId: 'M1', outcome: 'abandoned', actor: OPERATOR, reason, ref: 'domain-abandon-1', at })
  assert.equal(result.changed, true)
  assert.equal(result.duplicate, false)
  assert.equal(result.outcome, 'abandoned')
  assert.equal(result.previousMissionStatus, 'active')
  assert.equal(result.missionStatus, 'abandoned')
  assert.equal(result.attemptCreated, false)
  assert.equal(result.confirmedStop, false)
  assert.equal(result.schedulerEligible, false)
  assert.ok(Array.isArray(result.events) && result.events.some((event) => String(event?.name ?? event?.type ?? '').includes('abandoned')), 'existing abandoned lifecycle event is returned for emission')
  const mission = state.missions[0]
  assert.equal(mission.status, 'abandoned')
  assert.equal(mission.pauseCause, undefined)
  assert.equal(mission.updatedAt, at)
  assert.equal(mission.owner, 'legacy-worker')
  assert.ok(mission.notes.includes(reason), 'existing abandon lifecycle appends the required reason note')
  assert.deepEqual(mission.tasks, [{ text: 'legacy running task', status: 'open' }], 'existing abandon lifecycle returns the running task to open')
  assert.equal(state.plan.revision, planBefore.revision)
  assert.equal(state.plan.digest, planBefore.digest)
  assert.equal(state.plan.updatedAt, planBefore.updatedAt)
  assert.equal(state.plan.attemptLog, undefined)
  assert.equal(state.plan.attemptSeq, undefined)
  assert.equal(state.plan.evidenceLog, undefined)
  assert.equal(state.plan.revisionLog, undefined)
  assert.equal(state.plan.legacyResolutions.length, 1)
  const record = state.plan.legacyResolutions[0]
  assert.deepEqual(Object.keys(record).sort(), [...RESOLUTION_KEYS].sort())
  assert.equal(record.outcome, 'abandoned')
  assert.equal(record.missionStatus, 'abandoned')
  assert.equal(record.previousMissionStatus, 'active')
  assert.equal(record.reason, reason)
  assert.equal(/"confirmedStop"|"confirmed-stopped"|"attemptLog"/.test(JSON.stringify(state)), false)
  assert.equal(planLegacyResolutionsError(state.plan), null)
})

test('#452 domain resolveLegacy: identical same-outcome repeats are stable no-ops (first-wins history), conflicting outcomes refuse untouched', () => {
  const state = validResolvedState()
  const before = structuredClone(state)
  const at = OLD + 999
  for (const variant of [
    { reason: 'same reason replay', ref: 'domain-stop-1', at },
    { reason: 'a different valid repeat reason', ref: 'another-call-ref', at },
  ]) {
    const duplicate = resolveLegacyPlanNodeInState(state, { missionId: 'M1', outcome: 'stopped', actor: { name: 'other-operator', role: 'tower' }, ...variant })
    assert.equal(duplicate.changed, false)
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.receiptId, 'legacy-resolution-M1')
    assert.equal(duplicate.actor, 'tower', 'the existing durable attestation is returned, not rewritten')
    assert.equal(duplicate.role, 'tower')
    assert.equal(duplicate.at, OLD + 100)
    assert.equal(duplicate.ref, 'domain-stop-1')
    assert.equal(duplicate.reason, 'rc.4 worker is gone; stop the legacy record')
    assert.match(duplicate.summary, /already resolved as stopped/i)
    assert.deepEqual(state, before, 'no second audit row, no state churn and first-wins history preserved')
  }
  for (const outcome of PLAN_LEGACY_OUTCOMES.filter((value) => value !== 'stopped')) {
    let caught = null
    try {
      resolveLegacyPlanNodeInState(state, { missionId: 'M1', outcome, actor: OPERATOR, reason: 'conflicting outcome must be refused', ref: 'domain-conflict', at })
    } catch (error) { caught = error }
    assert.ok(caught instanceof TowerToolError, 'conflicting outcome throws')
    assert.equal(caught.code, 'invalid-transition')
    assert.equal(caught.details.reason, 'legacy-resolution-conflict')
    assert.match(caught.message, /already explicitly resolved as stopped/i)
    assert.deepEqual(state, before, 'conflict refusal changes nothing')
  }
})

test('#452 domain resolveLegacy: invalid actor/input/mission/target refuses with zero state mutation', () => {
  const cases = [
    ['missing actor', { actor: undefined }, 'not-authorized'],
    ['null actor', { actor: null }, 'not-authorized'],
    ['worker actor', { actor: { name: 'legacy-worker', role: 'worker' } }, 'not-authorized'],
    ['reviewer actor', { actor: { name: 'legacy-reviewer', role: 'reviewer' } }, 'not-authorized'],
    ['unknown role actor', { actor: { name: 'x', role: 'unknown' } }, 'not-authorized'],
    ['missing missionId', { missionId: undefined }, 'invalid-argument'],
    ['empty missionId', { missionId: '' }, 'invalid-argument'],
    ['non-string missionId', { missionId: 42 }, 'invalid-argument'],
    ['overlong missionId', { missionId: 'M'.repeat(129) }, 'invalid-argument'],
    ['missing outcome', { outcome: undefined }, 'invalid-argument'],
    ['invalid outcome', { outcome: 'paused' }, 'invalid-argument'],
    ['missing reason', { reason: undefined }, 'invalid-argument'],
    ['blank reason', { reason: '   ' }, 'invalid-argument'],
    ['overlong reason', { reason: 'x'.repeat(PLAN_LEGACY_REASON_MAX + 1) }, 'invalid-argument'],
    ['missing ref', { ref: undefined }, 'invalid-argument'],
    ['empty ref', { ref: '' }, 'invalid-argument'],
    ['overlong ref', { ref: 'r'.repeat(PLAN_LEGACY_REF_MAX + 1) }, 'invalid-argument'],
    ['negative at', { at: -1 }, 'invalid-argument'],
    ['non-finite at', { at: Number.NaN }, 'invalid-argument'],
    ['unknown mission', { missionId: 'M99' }, 'mission-not-found'],
    ['non-plan mission', { missionId: 'M9' }, 'invalid-transition'],
    ['legacy planned node', { missionId: 'M3' }, 'invalid-transition'],
    ['legacy paused node', { missionId: 'M4' }, 'invalid-transition'],
    ['legacy completed node', { missionId: 'M2' }, 'invalid-transition'],
    ['legacy merged node', { missionId: 'M5' }, 'invalid-transition'],
    ['legacy terminal node', { missionId: 'M6' }, 'invalid-transition'],
  ]
  for (const [label, patch, expectedCode] of cases) {
    const state = legacyRc4State()
    state.missions.push(mission('M9', 'active'))
    const before = structuredClone(state)
    let caught = null
    try {
      resolveLegacyPlanNodeInState(state, {
        missionId: 'M1',
        outcome: 'stopped',
        actor: OPERATOR,
        reason: 'a valid operator reason',
        ref: 'valid-ref',
        at: OLD + 10,
        ...patch,
      })
    } catch (error) { caught = error }
    assert.ok(caught instanceof TowerToolError, `${label}: throws a TowerToolError`)
    assert.equal(caught.code, expectedCode, `${label}: ${caught.message}`)
    assert.deepEqual(state, before, `${label}: zero state mutation`)
    assert.equal(state.plan.legacyResolutions, undefined, `${label}: no attestation appended`)
  }
  // A raw-active node that DOES have durable attempt provenance is not legacy.
  const authoritative = mixedState()
  authoritative.missions.find((entry) => entry.id === 'M7').status = 'active'
  authoritative.missions.find((entry) => entry.id === 'M7').completedAt = undefined
  const beforeAuthoritative = structuredClone(authoritative)
  assert.throws(
    () => resolveLegacyPlanNodeInState(authoritative, { missionId: 'M7', outcome: 'stopped', actor: OPERATOR, reason: 'cannot relabel owned work', ref: 'ref-owned', at: OLD + 10 }),
    (error) => error.code === 'invalid-transition' && error.details.reason === 'legacy-resolution-not-applicable',
  )
  assert.deepEqual(authoritative, beforeAuthoritative)
  // A non-plan state (no plan slice) refuses cleanly.
  const noPlan = { schemaVersion: 5, revision: 1, missions: [mission('M9', 'active')] }
  const beforeNoPlan = structuredClone(noPlan)
  assert.throws(
    () => resolveLegacyPlanNodeInState(noPlan, { missionId: 'M9', outcome: 'stopped', actor: OPERATOR, reason: 'not a plan', ref: 'ref-no-plan', at: OLD + 10 }),
    (error) => error.code === 'invalid-transition' && error.details.reason === 'plan-node-not-plan',
  )
  assert.deepEqual(noPlan, beforeNoPlan)
})

test('#452 domain resolveLegacy trims bounded input and keeps operator actor clipped', () => {
  const state = legacyRc4State()
  const at = OLD + 300
  const result = resolveLegacyPlanNodeInState(state, {
    missionId: 'M1',
    outcome: 'stopped',
    actor: { name: `  ${'operator-'.repeat(40)}`, role: 'tower' },
    reason: `  ${'r'.repeat(PLAN_LEGACY_REASON_MAX)}  `,
    ref: 'call-ref',
    at,
  })
  assert.equal(result.reason.length, PLAN_LEGACY_REASON_MAX)
  assert.equal(result.reason, 'r'.repeat(PLAN_LEGACY_REASON_MAX))
  assert.ok(result.actor.length <= 120)
  assert.equal(result.actor, result.actor.trim())
  assert.equal(state.plan.legacyResolutions[0].reason, result.reason)
  assert.equal(planLegacyResolutionsError(state.plan), null)
})

test('#452 domain projection after resolution: attestation is projected; non-operator reads redact operator narratives', () => {
  const state = validResolvedState()
  const operatorView = derivePlanLegacyProvenance(state, { operator: true })
  const entry = operatorView.nodes.M1
  assert.equal(entry.provenance, 'legacy')
  assert.equal(entry.classification, 'legacy-resolved')
  assert.equal(entry.unresolved, false)
  assert.equal(entry.historicalOnly, false)
  assert.equal(entry.resolved, true)
  assert.equal(entry.operatorAction, undefined)
  assert.deepEqual(entry.resolution, state.plan.legacyResolutions[0])
  assert.match(entry.nextAction, /paused for future planning/i)
  assert.match(entry.nextAction, /existing resume\/edit policy only/i)
  const workerView = derivePlanLegacyProvenance(state, { operator: false, actor: { role: 'worker', name: 'worker-1' } })
  const redacted = workerView.nodes.M1.resolution
  assert.equal(redacted.redacted, true)
  assert.equal(redacted.outcome, 'stopped')
  assert.equal(redacted.at, OLD + 100)
  assert.equal(redacted.missionStatus, 'paused')
  for (const key of ['actor', 'role', 'ref', 'reason']) assert.equal(Object.hasOwn(redacted, key), false, `non-operator projection omits operator ${key}`)
  assert.doesNotMatch(workerView.nodes.M1.nextAction, /rc\.4 worker is gone|domain-stop-1/)
  assert.deepEqual(workerView.reviews, operatorView.reviews)
})

test('#452 domain edit guard: unresolved legacy active-unowned content edits are refused explicitly; paused/annotate/authoritative nodes keep existing rules', () => {
  const state = legacyRc4State()
  const m1 = state.missions[0]
  for (const op of ['retitle', 'retask', 'rewire', 'defer', 'remove']) {
    const refusal = legacyActiveUnownedEditRefusal(state, m1, op, 0)
    assert.ok(refusal instanceof TowerToolError, `${op}: refusal`)
    assert.equal(refusal.code, 'plan-edit-refused')
    assert.equal(refusal.details.reason, 'in-progress-immutable')
    assert.equal(refusal.details.legacyActiveUnowned, true)
    assert.equal(refusal.details.operation, op)
    assert.equal(refusal.details.missionId, 'M1')
    assert.match(refusal.message, /legacy active-unowned/i)
    assert.match(refusal.message, /agent\.resolveLegacy/)
  }
  for (const op of ['annotate', 'pause', 'resume']) assert.equal(legacyActiveUnownedEditRefusal(state, m1, op, 0), null, `${op} keeps existing scheduling/metadata rules`)
  assert.equal(legacyActiveUnownedEditRefusal(state, state.missions[1], 'retitle', 0), null, 'non-active nodes keep existing editability matrix')
  const authoritative = mixedState()
  const m7 = authoritative.missions.find((entry) => entry.id === 'M7')
  m7.status = 'active'
  assert.equal(legacyActiveUnownedEditRefusal(authoritative, m7, 'retitle', 0), null, 'an active node with durable attempt provenance keeps ordinary in-progress rules')
  const before = structuredClone(state)
  legacyActiveUnownedEditRefusal(state, m1, 'retitle', 0)
  assert.deepEqual(state, before, 'guard is a pure read')
})

test('#452 domain validation: malformed or rewritten resolution ledgers are rejected on load/write', () => {
  assert.equal(planLegacyResolutionsError(legacyRc4State().plan), null, 'absent additive ledger stays valid legacy state')
  const valid = validResolvedState()
  assert.equal(planLegacyResolutionsError(valid.plan), null)
  const base = valid.plan.legacyResolutions[0]
  const mutations = [
    ['not-array', (plan) => { plan.legacyResolutions = {} }],
    ['non-object record', (plan) => { plan.legacyResolutions = [null] }],
    ['extra field', (plan) => { plan.legacyResolutions = [{ ...base, owner: 'manual' }] }],
    ['wrong action', (plan) => { plan.legacyResolutions = [{ ...base, action: 'resolve' }] }],
    ['duplicate mission', (plan) => { plan.legacyResolutions = [base, { ...base }] }],
    ['wrong receipt', (plan) => { plan.legacyResolutions = [{ ...base, receiptId: 'legacy-resolution-M2' }] }],
    ['bad mission', (plan) => { plan.legacyResolutions = [{ ...base, missionId: '' }] }],
    ['bad outcome', (plan) => { plan.legacyResolutions = [{ ...base, outcome: 'paused' }] }],
    ['scheduler actor', (plan) => { plan.legacyResolutions = [{ ...base, actor: 'scheduler' }] }],
    ['empty actor', (plan) => { plan.legacyResolutions = [{ ...base, actor: '' }] }],
    ['non-tower role', (plan) => { plan.legacyResolutions = [{ ...base, role: 'worker' }] }],
    ['negative at', (plan) => { plan.legacyResolutions = [{ ...base, at: -1 }] }],
    ['empty ref', (plan) => { plan.legacyResolutions = [{ ...base, ref: '' }] }],
    ['overlong ref', (plan) => { plan.legacyResolutions = [{ ...base, ref: 'x'.repeat(PLAN_LEGACY_REF_MAX + 1) }] }],
    ['blank reason', (plan) => { plan.legacyResolutions = [{ ...base, reason: '   ' }] }],
    ['overlong reason', (plan) => { plan.legacyResolutions = [{ ...base, reason: 'x'.repeat(PLAN_LEGACY_REASON_MAX + 1) }] }],
    ['wrong previous status', (plan) => { plan.legacyResolutions = [{ ...base, previousMissionStatus: 'paused' }] }],
    ['status/outcome mismatch', (plan) => { plan.legacyResolutions = [{ ...base, missionStatus: 'abandoned' }] }],
  ]
  for (const [label, mutate] of mutations) {
    const state = validResolvedState()
    mutate(state.plan)
    const error = planLegacyResolutionsError(state.plan)
    assert.equal(typeof error, 'string', `${label}: rejected`)
    assert.match(error, /legacyResolutions/, label)
  }
})
