// R424 rework regressions for plan auto-review and durable state validation
// (M326, ADR 0021): same-revision digest claims, removed-coder drift,
// human-reviewed event contract, actual reviewer route recording and bounds.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlanTower, createFakeSchedulerRuntime } from './helpers/plan-harness.mjs'
import { tickScheduler } from '../app/scheduler.js'
import { runPlanReviewRound, resolveHumanPlanDecision } from '../app/plan-review.js'
import { validateState } from '../domain/state.js'
import { planDigest, SCHEDULER_ATTENTION_HISTORY_LIMIT, SCHEDULER_HISTORY_LIMIT, SCHEDULER_HOLDS_LIMIT, SCHEDULER_PENDING_LIMIT, SCHEDULER_QUEUE_LIMIT } from '../domain/plan/state.js'
import { planReviewGate, PLAN_REVIEW_QUESTION_ID, PLAN_REVIEW_OPTIONS } from '../domain/plan/review.js'

const PASS = { verdict: 'pass', findings: [], reviseSuggestions: [], risks: [], questions: [] }
const NEEDS = {
  verdict: 'needs-human',
  findings: [{ title: 'Needs a narrower first step', summary: 'Split the migration before wiring the scheduler', severity: 'high', blocking: true }],
  reviseSuggestions: ['Split into a first migration mission'],
  risks: ['Large first step'],
  questions: [],
}

async function reviewTower(options = {}) {
  const harness = await createPlanTower({
    plan: { autoReview: { enabled: true, maxRounds: options.maxRounds ?? 3, timeoutMs: options.timeoutMs ?? 5000, ...(options.autoReview ?? {}) } },
    scheduler: { autoMerge: options.autoMerge === true },
    review: { mode: 'off' },
    spawn: { maxLiveWorkers: 2 },
  })
  harness.rt = createFakeSchedulerRuntime()
  harness.tower.schedulerRuntime = harness.rt
  harness.tower.evaluateGate = async () => ({ ok: true, blockers: [] })
  return harness
}

function reviewerRow(n = 1) {
  return {
    agentId: `plan-review-agent-${n}`,
    name: `plan-reviewer-${n}`,
    preset: 'tower-reviewer',
    model: 'review-actual-model',
    modelAlias: 'review-route',
    route: { provider: 'review-provider', model: 'review-actual-model', reasoningEffort: 'high' },
  }
}

async function legacyContextDrift(tower, text) {
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.missions[0].context = text
    state.missions[0].updatedAt = Number(state.missions[0].updatedAt ?? 0) + 1
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

test('F326-2 same-revision plan-bearing drift while the runner is pending discards its pass, re-arms a fresh round and never unblocks the drifted plan', async () => {
  const { tower, rt } = await reviewTower({ maxRounds: 2 })
  await tower.plan({ missions: [{ title: 'Drift candidate', scope: ['src/a.js'], tasks: ['a'] }, { title: 'Dependent', scope: ['src/b.js'], tasks: ['b'], deps: ['M1'] }] })
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let releaseResolve
  const release = new Promise((resolve) => { releaseResolve = resolve })
  let calls = 0
  const runner = async () => {
    calls += 1
    if (calls === 1) {
      startedResolve()
      await release
    }
    return { reviewer: reviewerRow(calls), verdict: PASS }
  }
  const running = runPlanReviewRound(tower, { now: 2000, runner })
  await started
  let state = await tower.load()
  assert.equal(state.plan.review.status, 'running')
  assert.equal(state.plan.review.round, 1)
  assert.equal(state.plan.review.digest, planDigest(state.missions), 'claim captured the digest of the exact snapshot sent to the reviewer')
  const claimedDigest = state.plan.review.digest
  const runningRevision = state.plan.revision
  assert.equal(runningRevision, 1)
  // Legacy mission.update-style plan-bearing drift: same plan.revision, changed content, plan.digest not resynchronized.
  await legacyContextDrift(tower, 'drifted while reviewer was running without bumping plan.revision')
  state = await tower.load()
  const driftedDigest = planDigest(state.missions)
  assert.notEqual(driftedDigest, claimedDigest)
  assert.equal(state.plan.revision, runningRevision)
  releaseResolve()
  const outcome = await running
  assert.equal(outcome.ran, true)
  assert.equal(outcome.stale, true)
  assert.equal(outcome.drift, true)
  assert.equal(outcome.discarded, true, 'verdict is discarded, never committed')
  assert.equal(outcome.status, 'pending', 'fresh round re-armed instead of leaving running wedged')
  assert.equal(outcome.round, 2)
  assert.equal(outcome.discardedRound, 1)
  assert.equal(outcome.planRevision, 1)
  state = await tower.load()
  assert.equal(state.plan.reviews.length, 0, 'the post-drift pass is never recorded as a review row')
  assert.equal(state.plan.review.status, 'pending')
  assert.equal(state.plan.review.round, 2)
  assert.equal(state.plan.review.digest, driftedDigest)
  assert.equal(state.plan.digest, driftedDigest, 're-armed review and plan record both carry the current digest')
  assert.equal(planReviewGate(state, tower.config).ok, false)
  assert.equal((state.events ?? []).filter((event) => event.type === 'plan.review.verdict' && event.verdict === 'pass').length, 0)
  // The drifted plan is blocked: it cannot spawn before a fresh review of the new content passes.
  let t = await tickScheduler(tower, { now: 2500 })
  assert.equal(t.actions.length, 0)
  assert.equal(rt.spawned.length, 0)
  state = await tower.load()
  assert.match(state.scheduler.blocked.find((entry) => entry.missionId === 'M1').reason, /plan-auto-review/)
  // A fresh round runs against the drifted content and may pass it with its real route recorded.
  const second = await runPlanReviewRound(tower, { now: 3000, runner })
  assert.equal(calls, 2)
  assert.equal(second.ran, true)
  assert.equal(second.status, 'passed')
  assert.equal(second.round, 2)
  state = await tower.load()
  assert.equal(state.plan.reviews.length, 1)
  const row = state.plan.reviews[0]
  assert.equal(row.round, 2)
  assert.equal(row.digest, driftedDigest)
  assert.deepEqual(row.reviewerRoute, { provider: 'review-provider', model: 'review-actual-model', reasoningEffort: 'high' })
  assert.equal(row.model, 'review-actual-model')
  assert.equal(row.modelAlias, 'review-route')
  assert.deepEqual(state.plan.review.reviewerRoute, row.reviewerRoute)
  assert.equal(planReviewGate(state, tower.config).ok, true)
  t = await tickScheduler(tower, { now: 3100 })
  assert.deepEqual(t.actions.map((action) => action.missionId), ['M1'])
  assert.equal(rt.spawned.length, 1)
})

test('F326-2 drift during the final allowed round parks exhausted as needs-human without passing; only explicit audited human pass can override', async () => {
  const { tower, rt, emitted } = await reviewTower({ maxRounds: 1 })
  await tower.plan({ missions: [{ title: 'Last round drift', scope: ['src/a.js'], tasks: ['a'] }] })
  let releaseResolve
  const release = new Promise((resolve) => { releaseResolve = resolve })
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const running = runPlanReviewRound(tower, { now: 1000, runner: async () => { startedResolve(); await release; return { reviewer: reviewerRow(1), verdict: PASS } } })
  await started
  const before = await tower.load()
  const claimedDigest = before.plan.review.digest
  await legacyContextDrift(tower, 'drift on the maxRounds=1 round')
  releaseResolve()
  const outcome = await running
  assert.equal(outcome.discarded, true)
  assert.equal(outcome.status, 'exhausted')
  assert.equal(outcome.errorReason, 'plan-content-drift')
  assert.equal(outcome.round, 1)
  let state = await tower.load()
  assert.equal(state.plan.review.status, 'exhausted')
  assert.equal(state.plan.review.errorReason, 'plan-content-drift')
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(state.plan.review.humanRequest.questionId, PLAN_REVIEW_QUESTION_ID)
  assert.deepEqual(state.plan.review.humanRequest.options, [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  assert.notEqual(state.plan.review.digest, claimedDigest)
  assert.equal(state.plan.review.digest, planDigest(state.missions))
  assert.equal(state.plan.reviews.length, 0)
  assert.equal(planReviewGate(state, tower.config).ok, false)
  const event = state.events.find((entry) => entry.type === 'plan.review.verdict')
  assert.ok(event)
  assert.equal(event.verdict, 'needs-human')
  assert.notEqual(event.verdict, 'pass')
  const t = await tickScheduler(tower, { now: 1500 })
  assert.equal(t.actions.length, 0)
  assert.equal(rt.spawned.length, 0)
  const again = await runPlanReviewRound(tower, { now: 1600, runner: async () => ({ reviewer: reviewerRow(2), verdict: PASS }) })
  assert.equal(again.ran, false, 'exhausted review never silently starts another round')
  await assert.rejects(() => resolveHumanPlanDecision(tower, { expectedRevision: 1, decision: 'pass' }, { now: 1700 }), (error) => error.code === 'approval-unavailable')
  const emittedBefore = emitted.filter((entry) => entry.name === 'tower.plan.reviewed').length
  const human = await resolveHumanPlanDecision(tower, { expectedRevision: 1, decision: 'pass', opinion: 'explicitly accept drift risk', authorizationRef: 'userQuestions:audited:drift-human-pass' }, { now: 1800 })
  assert.equal(human.humanPass, true)
  assert.equal(human.reviewStatus, 'passed')
  assert.equal(human.authorizationRef, 'userQuestions:audited:drift-human-pass')
  state = await tower.load()
  assert.equal(state.plan.review.passedBy, 'human')
  assert.equal(state.plan.review.digest, planDigest(state.missions))
  assert.equal(emitted.filter((entry) => entry.name === 'tower.plan.reviewed').length, emittedBefore + 1, 'human pass emits tower.plan.reviewed')
})

test('N424.5 human pass/reject commit emits tower.plan.reviewed with the human decision; reviewer rounds keep the same contract', async () => {
  // Human pass.
  const passHarness = await reviewTower({ maxRounds: 2 })
  await passHarness.tower.plan({ missions: [{ title: 'Human pass', scope: ['src/a.js'], tasks: ['a'] }] })
  let outcome = await runPlanReviewRound(passHarness.tower, { now: 1000, runner: async () => ({ reviewer: reviewerRow(1), verdict: NEEDS }) })
  assert.equal(outcome.status, 'needs-human')
  let state = await passHarness.tower.load()
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(state.plan.review.humanRequest.questionId, PLAN_REVIEW_QUESTION_ID)
  assert.deepEqual(state.plan.review.humanRequest.options, [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  const beforePass = passHarness.emitted.filter((entry) => entry.name === 'tower.plan.reviewed').length
  const passed = await resolveHumanPlanDecision(passHarness.tower, { expectedRevision: 1, decision: 'pass', opinion: 'explicit override', authorizationRef: 'userQuestions:human-pass:r1' }, { now: 2000 })
  assert.equal(passed.decision, 'pass')
  const passEvents = passHarness.emitted.filter((entry) => entry.name === 'tower.plan.reviewed')
  assert.equal(passEvents.length, beforePass + 1)
  const passEvent = passEvents.at(-1).payload
  assert.equal(passEvent.planRevision, 1)
  assert.equal(passEvent.round, 1)
  assert.equal(passEvent.verdict, 'pass')
  assert.equal(passEvent.decision, 'human-pass')
  assert.match(passEvent.reviewId, /^pr-/)
  assert.equal(passEvent.at, 2000)
  state = await passHarness.tower.load()
  assert.equal(passEvent.revision, state.revision)
  assert.equal(state.plan.review.humanRequest.status, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen, undefined, 'no dialog was opened by synchronous app-layer resolution')
  // Human reject.
  const rejectHarness = await reviewTower({ maxRounds: 2 })
  await rejectHarness.tower.plan({ missions: [{ title: 'Human reject', scope: ['src/a.js'], tasks: ['a'] }] })
  await runPlanReviewRound(rejectHarness.tower, { now: 1000, runner: async () => ({ reviewer: reviewerRow(1), verdict: NEEDS }) })
  const beforeReject = rejectHarness.emitted.filter((entry) => entry.name === 'tower.plan.reviewed').length
  const rejected = await resolveHumanPlanDecision(rejectHarness.tower, { expectedRevision: 1, decision: 'reject', opinion: 'not this design', authorizationRef: 'userQuestions:human-reject:r1' }, { now: 2100 })
  assert.equal(rejected.decision, 'reject')
  const rejectEvents = rejectHarness.emitted.filter((entry) => entry.name === 'tower.plan.reviewed')
  assert.equal(rejectEvents.length, beforeReject + 1)
  const rejectEvent = rejectEvents.at(-1).payload
  assert.equal(rejectEvent.planRevision, 1)
  assert.equal(rejectEvent.round, 1)
  assert.equal(rejectEvent.verdict, 'rejected')
  assert.equal(rejectEvent.decision, 'human-reject')
  assert.equal(rejectEvent.reviewId, passEvent.reviewId)
  state = await rejectHarness.tower.load()
  assert.equal(state.plan.review.status, 'rejected')
  assert.equal(state.plan.review.humanRequest.status, 'answered')
  // A human revise commits an edit, not a verdict: it emits plan revision facts, never tower.plan.reviewed.
  const reviseHarness = await reviewTower({ maxRounds: 2 })
  await reviseHarness.tower.plan({ missions: [{ title: 'Human revise', scope: ['src/a.js'], tasks: ['a'] }] })
  await runPlanReviewRound(reviseHarness.tower, { now: 1000, runner: async () => ({ reviewer: reviewerRow(1), verdict: NEEDS }) })
  const beforeRevise = reviseHarness.emitted.filter((entry) => entry.name === 'tower.plan.reviewed').length
  const revised = await resolveHumanPlanDecision(reviseHarness.tower, { expectedRevision: 1, decision: 'revise', opinion: 'rename it', edits: [{ op: 'retitle', missionId: 'M1', title: 'Renamed by human' }], authorizationRef: 'userQuestions:human-revise:r1' }, { now: 2200 })
  assert.equal(revised.decision, 'revise')
  assert.equal(revised.planRevision, 2)
  assert.equal(reviseHarness.emitted.filter((entry) => entry.name === 'tower.plan.reviewed').length, beforeRevise)
})

test('N424.6 planStateError enforces bounds and shapes for holds, decisions, attentionKeys, pending and dialog metadata without rejecting valid stored state', async () => {
  const { tower } = await reviewTower({ maxRounds: 2 })
  await tower.plan({ missions: [{ title: 'State shapes', scope: ['src/a.js'], tasks: ['a'] }] })
  const state = structuredClone(await tower.load())
  // Populate all newly validated collections with valid runtime-shaped rows.
  state.scheduler.holds = [{ missionId: 'M1', kind: 'reviewer-died', reason: 'reviewer died without a verdict', at: Date.now(), planRevision: 1, digest: planDigest(state.missions) }]
  state.scheduler.decisions = [{ at: 1, planRevision: 1, tickSeq: 1, actions: [], ready: [], blocked: [], running: [], queueDepth: 0, summary: 'no new actions' }]
  state.scheduler.attentionKeys = ['hold:M1:reviewer-died:1']
  state.scheduler.pending = [{ actionId: 'act-p1-t1-M1-w', kind: 'spawn-worker', missionId: 'M1', role: 'worker', planRevision: 1, createdAt: 1, digest: planDigest(state.missions), claimedAt: 2 }]
  state.scheduler.running = [{ missionId: 'M1', role: 'worker', actionId: 'act-p1-t1-M1-w', attemptId: 'act-p1-t1-M1-w', rosterName: 'worker-M1-1', agentId: 'agent-worker-M1-1', startedAt: 1, phase: 'unverified', planRevision: 1, stateAttemptId: 'attempt-1' }]
  state.plan.review = { ...state.plan.review, status: 'needs-human', revision: 1, round: 1, humanRequest: { id: 'prq-1-1', questionId: PLAN_REVIEW_QUESTION_ID, revision: 1, round: 1, openedAt: 1, status: 'open', options: [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject], autoOpen: { state: 'answered', at: 2, answeredAt: 3, decision: 'revise', ownerAgentId: 'agent-tower' }, lastAnswer: { decision: 'revise', opinion: 'split it', at: 3 } } }
  assert.doesNotThrow(() => validateState(state), 'valid populated stored state is accepted')
  // @param {string} label @param {(draft: any) => void} mutate
  const rejects = (label, mutate) => {
    const draft = structuredClone(state)
    mutate(draft)
    assert.throws(() => validateState(draft), (error) => error.code === 'state-corrupt' && /tower state/.test(error.message), label)
  }
  rejects('holds over cap', (d) => { d.scheduler.holds = Array.from({ length: SCHEDULER_HOLDS_LIMIT + 1 }, (_, i) => ({ ...state.scheduler.holds[0], missionId: `M${i + 1}` })) })
  rejects('hold missing kind/reason', (d) => { delete d.scheduler.holds[0].reason })
  rejects('hold invalid timestamp', (d) => { d.scheduler.holds[0].at = -1 })
  rejects('hold invalid kind type', (d) => { d.scheduler.holds[0].kind = 42 })
  rejects('holds not an array', (d) => { d.scheduler.holds = {} })
  rejects('decisions over cap', (d) => { d.scheduler.decisions = Array.from({ length: SCHEDULER_HISTORY_LIMIT + 1 }, () => ({ ...state.scheduler.decisions[0] })) })
  rejects('decision missing summary', (d) => { delete d.scheduler.decisions[0].summary })
  rejects('decision missing queueDepth', (d) => { delete d.scheduler.decisions[0].queueDepth })
  rejects('decision invalid tickSeq', (d) => { d.scheduler.decisions[0].tickSeq = -1 })
  rejects('decision missing running array', (d) => { d.scheduler.decisions[0].running = null })
  rejects('attentionKeys over cap', (d) => { d.scheduler.attentionKeys = Array.from({ length: SCHEDULER_ATTENTION_HISTORY_LIMIT + 1 }, (_, i) => `k${i}`) })
  rejects('attentionKey empty', (d) => { d.scheduler.attentionKeys = [''] })
  rejects('attentionKey non-string', (d) => { d.scheduler.attentionKeys = [42] })
  rejects('pending over cap', (d) => { d.scheduler.pending = Array.from({ length: SCHEDULER_PENDING_LIMIT + 1 }, (_, i) => ({ ...state.scheduler.pending[0], actionId: `act-${i}` })) })
  rejects('pending invalid kind', (d) => { d.scheduler.pending[0].kind = 'run-shell' })
  rejects('pending missing missionId', (d) => { delete d.scheduler.pending[0].missionId })
  rejects('pending invalid digest', (d) => { d.scheduler.pending[0].digest = 'not-a-digest!!' })
  rejects('pending invalid claimedAt', (d) => { d.scheduler.pending[0].claimedAt = 'now' })
  rejects('pending duplicate actionId', (d) => { d.scheduler.pending.push({ ...state.scheduler.pending[0], claimedAt: undefined }) })
  rejects('pending wrong role for spawn-reviewer', (d) => { d.scheduler.pending[0].kind = 'spawn-reviewer'; d.scheduler.pending[0].role = 'worker' })
  rejects('queue over cap', (d) => { d.scheduler.queue = Array.from({ length: SCHEDULER_QUEUE_LIMIT + 1 }, (_, i) => ({ missionId: `M${i + 1}` })) })
  rejects('running invalid phase', (d) => { d.scheduler.running[0].phase = 'alive-ish' })
  rejects('running over cap', (d) => { d.scheduler.running = Array.from({ length: 201 }, () => ({ missionId: 'M1', role: 'worker' })) })
  rejects('dialog invalid state', (d) => { d.plan.review.humanRequest.autoOpen.state = 'guaranteed-delivered' })
  rejects('lastAnswer invalid shape', (d) => { d.plan.review.humanRequest.lastAnswer = 'revise please' })
  rejects('humanRequest options not bounded', (d) => { d.plan.review.humanRequest.options = [PLAN_REVIEW_OPTIONS.pass, 42] })
})
