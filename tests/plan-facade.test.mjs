// M326 cross-cutting facade tests (#263/#267 x #358): the plan/scheduler/
// plan-review methods exist only as tower_script resource.verbs, enforce the
// one ACL/ownership path, use the real isolated VM and keep the human gate
// human-confirmed through the Host userQuestions service.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { openTower } from '../host/tool-runtime.js'
import { createSchedulerRuntime } from '../host/scheduler-runtime.js'
import { configureRuntime } from '../host/config.js'
import { PLAN_REVIEW_OPTIONS, PLAN_REVIEW_QUESTION_ID } from '../domain/plan/review.js'
import { readPlanDag } from '../app/plan-control.js'
import { runPlanReviewRound } from '../app/plan-review.js'
import { tickScheduler } from '../app/scheduler.js'
import { createPlanTower } from './helpers/plan-harness.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-plan-facade-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.mkdirSync(path.join(repo, 'src'))
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'export const b = 2\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed sources'])
  return { root, repo }
}

function makeCtx(services = {}) {
  const tools = new Map()
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} }
      return services[name]
    },
    provide() {},
    inject(_deps, callback) { callback(ctx) },
    on() { return () => {} },
    logger: { warn() {} },
    tools: {
      register(definition) { tools.set(definition.name, definition); return () => {} },
      guard() { return () => {} },
      restrict() { return () => {} },
    },
    systemPrompt: { section() {} },
  }
  return { ctx, tools, disposers, services }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

async function script(tools, code, exec, extra = {}) {
  return tools.get('tower_script').execute({ code, ...extra }, exec)
}

/** Run one tower_script expression that calls a tower.* method and parse the single inspect(JSON.stringify(result)) line. */
async function callJson(tools, expression, exec) {
  const result = await script(tools, `const result = await ${expression}; inspect(JSON.stringify(result)); return result`, exec)
  assert.equal(result.ok, true, `script failed: ${result.output}`)
  // The scoped REPL prints the inspected JSON first; any evaluation echo follows.
  return JSON.parse(result.output.trim().split('\n')[0])
}

const PASS = { verdict: 'pass', findings: [], reviseSuggestions: [], risks: [], questions: [] }
const NEEDS = { verdict: 'needs-human', findings: [{ title: 'Scope is too wide', summary: 'narrow src file', severity: 'high', blocking: true }], reviseSuggestions: ['Narrow the scope of M1'], risks: [], questions: [] }

function runnerFor(item, n = 1) {
  return async (params) => {
    const reviewer = { agentId: `plan-child-${n}-${params.expectedRevision}-${params.round}`, name: `plan-reviewer-${n}`, preset: 'tower-reviewer', model: 'review-model' }
    return { reviewer, verdict: typeof item === 'function' ? item(params) : item }
  }
}

/**
 * M329: the automatic needs-human verdict and the scheduler projection are two
 * separate durable commits. A coalesced drain can find no plan in its first
 * tick, then see the plan committed while that same drain is still running:
 * its reviewer fails closed to needs-human, and only the follow-up tick writes
 * the projected blocked/needs-human rows and increments `scheduler.tickSeq`.
 * Polling for the review status alone can therefore return that intermediate
 * commit on a slower CI leg; wait for both observable facts, including the
 * projection that names the verdict.
 * @param {any} state durable Tower snapshot
 */
function automaticNeedsHumanProjected(state) {
  const review = state?.plan?.review
  const scheduler = state?.scheduler
  return review?.status === 'needs-human'
    && Number.isInteger(scheduler?.tickSeq) && scheduler.tickSeq > 0
    && Array.isArray(scheduler.needsHuman) && scheduler.needsHuman.some((row) => row?.kind === 'plan-review-needs-human')
    && Array.isArray(scheduler.blocked) && scheduler.blocked.some((row) => row?.missionId === 'M1' && row?.reason === 'plan-auto-review-needs-human')
    && scheduler.lastDecision?.planRevision === state.plan.revision
    && scheduler.lastDecision?.tickSeq === scheduler.tickSeq
}

/** Poll until the automatic needs-human verdict AND its scheduler projection are both durable. */
async function waitForAutomaticNeedsHumanProjection(tower, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  let state = await tower.load({ persist: false })
  while (!automaticNeedsHumanProjected(state) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    state = await tower.load({ persist: false })
  }
  return state
}

/** Reject instead of letting a broken deterministic interleaving hang the suite. */
async function withDeadline(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not happen within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

test('real tower_script: planDag/hotEdit/schedulerStatus/pause/resume follow the ACL and CAS contract; role proxies filter worker methods', async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({})
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true)
    const plan = await script(tools, `return await tower.mission.plan({ missions: [
      { title: 'One', scope: ['src/a.js'], tasks: ['a1'] },
      { title: 'Two', scope: ['src/b.js'], tasks: ['b1'], deps: ['M1'] }
    ] })`, exec)
    assert.equal(plan.ok, true, plan.output)
    // Pure read: returns the structured DAG projection (bounded).
    const dag = await callJson(tools, `tower.mission.planDag({ limit: 1 })`, exec)
    assert.equal(dag.plan.revision, 1)
    assert.equal(dag.graph.nodes.length, 1)
    assert.equal(dag.graph.totalNodes, 2)
    assert.equal(dag.graph.truncated, true)
    assert.equal(dag.planReview.status, 'off')
    assert.equal(dag.planReview.enabled, false)
    // Hot edit action: atomic revision bump and applied ops.
    const edit = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 1, operations: [
      { op: 'retitle', missionId: 'M2', title: 'Two renamed' },
      { op: 'add', mission: { title: 'Three', kind: 'build', scope: ['src/b.js'], tasks: ['c1'], deps: ['M2'] } }
    ], note: 'urgent insert' })`, exec)
    assert.equal(edit.ok, true, edit.output)
    assert.equal(edit.fields.planRevision, 2)
    assert.deepEqual(edit.fields.applied.map((a) => a.op), ['retitle', 'add'])
    assert.equal(edit.fields.applied[1].missionId, 'M3')
    // Stale CAS is a business refusal value (ok:false), not a thrown whole-script error.
    const stale = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'stale' }] })`, exec)
    assert.equal(stale.ok, false)
    assert.equal(stale.fields.code, 'plan-revision-conflict')
    assert.equal(stale.fields.details.currentRevision, 2)
    // Refused edit names the conflict and leaves the revision unchanged.
    const conflict = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 2, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M2'] }] })`, exec)
    assert.equal(conflict.ok, false)
    assert.equal(conflict.fields.code, 'plan-edit-refused')
    assert.equal(conflict.fields.details.reason, 'cycle')
    assert.match(conflict.output, /M1 -> M2 -> M1|cycle/)
    // Scope conflict refusal names neighbours in output/fields.
    const scopeConflict = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 2, operations: [{ op: 'add', mission: { title: 'Overlap', kind: 'build', scope: ['src/a.js'], tasks: ['x'], deps: [] } }] })`, exec)
    assert.equal(scopeConflict.ok, false)
    assert.equal(scopeConflict.fields.details.reason, 'scope-conflict')
    assert.ok(scopeConflict.fields.details.neighbours.includes('M1'))
    // A wait/poll method is never present in the script bindings: unknown methods throw whole-script.
    await assert.rejects(() => script(tools, `return await tower.mission.tower_wait({})`, exec), (error) => error.code === 'unknown-method')
    // Scheduler pause/resume.
    const paused = await callJson(tools, `tower.mission.pauseScheduler({ reason: 'human hold' })`, exec)
    assert.equal(paused.ok, true, paused.output)
    assert.equal(paused.fields.paused, true)
    const status = await callJson(tools, `tower.mission.schedulerStatus({})`, exec)
    assert.equal(status.plan.workflow.status, 'paused')
    assert.equal(status.plan.workflow.pauseReason, 'human hold')
    assert.equal(status.plan.revision, 2)
    assert.equal(status.scheduler.enabled, true)
    assert.equal(status.scheduler.autoMerge, false)
    const resumed = await callJson(tools, `tower.mission.resumeScheduler({ note: 'go' })`, exec)
    assert.equal(resumed.ok, true, resumed.output)
    assert.equal(resumed.fields.resumed, true)
    const updated = await callJson(tools, `tower.mission.planDag({ limit: 5 })`, exec)
    assert.equal(updated.graph.nodes.find((n) => n.id === 'M2').title, 'Two renamed')
    assert.equal(updated.graph.nodes.some((n) => n.id === 'M3'), true)
    // Worker role: permitted read methods bound, tower-only mutations absent from the generated proxy.
    const tower = await openTower(repo)
    await tower.reserveRoster({ missionId: 'M1', name: 'worker-1', role: 'worker', parentSessionId: 'owner-1' })
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-1', role: 'worker', agentId: 'worker-agent-1', parentSessionId: 'owner-1', cwd: repo })
    const worker = { id: 'worker-agent-1', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }
    const workerRead = await callJson(tools, `tower.mission.planDag({ limit: 1 })`, execFor(worker))
    assert.equal(workerRead.plan.revision, 2)
    const workerStatus = await callJson(tools, `tower.mission.schedulerStatus({})`, execFor(worker))
    assert.equal(workerStatus.plan.revision, 2)
    const deniedCalls = [
      ['hotEdit', `{ expectedRevision: 2, operations: [{ op: 'retitle', missionId: 'M1', title: 'no' }] }`],
      ['pauseScheduler', `{}`],
      ['resumeScheduler', `{}`],
      ['requestPlanReview', `{}`],
      ['revisePlan', `{}`],
    ]
    for (const [forbidden, args] of deniedCalls) {
      await assert.rejects(() => script(tools, `return await tower.mission.${forbidden}(${args})`, execFor(worker)), (error) => {
        assert.equal(error.code, 'not-authorized', `${forbidden} is tower-only: ${error.message}`)
        return true
      })
    }
    // The denied worker calls never changed state.
    const state = await tower.load({ persist: false })
    assert.equal(state.plan.revision, 2)
    assert.equal(state.missions[0].title, 'One')
    assert.equal(state.scheduler.workflow.status, 'active')
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('host runtime wiring: a committed plan schedules a detached tick; enabled plan auto-review runs without model turns and fails closed to needs-human with one notice + one wake', async () => {
  const wakes = []
  const liveOwner = { id: 'owner-1', status: 'idle', followup(message) { wakes.push(message) }, steer(message) { wakes.push(message) } }
  const agents = { get(id) { return id === 'owner-1' ? liveOwner : undefined } }
  const { ctx, tools, disposers } = makeCtx({ agents })
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({ plan: { autoReview: { enabled: true, timeoutMs: 1000 } } })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true)
    const plan = await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Auto reviewed', scope: ['src/a.js'], tasks: ['a'] }] })`, exec)
    assert.equal(plan.ok, true, plan.output)
    const tower = await openTower(repo)
    // Wait for the Host-owned runtime timers: the tick sees the pending review,
    // the reviewer activation finds no subagents service and fails closed, and
    // the follow-up detached tick persists the matching scheduler projection.
    // The verdict and its projection are separate commits, so wait for both
    // observable facts instead of stopping at the verdict write (M329).
    const state = await waitForAutomaticNeedsHumanProjection(tower)
    assert.equal(state.plan.review.status, 'needs-human', `expected automatic fail-closed review, got ${state.plan.review.status}`)
    assert.equal(
      automaticNeedsHumanProjected(state),
      true,
      `expected the needs-human verdict to be projected into scheduler state, got tickSeq ${state.scheduler?.tickSeq}`,
    )
    assert.equal(state.scheduler.tickSeq > 0, true, 'the detached tick persisted its projection')
    assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'plan-review-needs-human'), true)
    assert.equal(state.scheduler.blocked.find((b) => b.missionId === 'M1')?.reason, 'plan-auto-review-needs-human')
    assert.equal(state.plan.review.error.code, 'reviewer-unavailable')
    assert.equal(state.plan.reviews.length, 1)
    assert.equal(state.plan.reviews[0].verdict, 'needs-human')
    assert.equal(state.roster?.length ?? 0, 0, 'nothing spawned while the plan review is needs-human')
    assert.equal(state.events.filter((e) => e.type === 'plan.review.verdict').length, 1)
    assert.equal(state.messages.filter((m) => m.eventType === 'plan.review.verdict').length, 1)
    for (let i = 0; i < 200 && wakes.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(wakes.length, 1, 'one best-effort wake for the one verdict event')
    assert.match(wakes[0].content?.[0]?.text ?? '', /plan\.review\.verdict/)
    const dag = await callJson(tools, `tower.mission.planDag({ limit: 5 })`, exec)
    assert.equal(dag.planReview.status, 'needs-human')
    assert.equal(dag.planReview.waitingForHuman, true)
    assert.equal(dag.scheduler.tickSeq > 0, true, 'the detached tick persisted its projection')
    assert.equal(dag.scheduler.lastDecision?.planRevision, 1, 'the projection belongs to plan revision 1')
    assert.equal(dag.needsHuman.some((n) => n.kind === 'plan-review-needs-human'), true)
    assert.equal(dag.blocked.find((b) => b.missionId === 'M1')?.reason, 'plan-auto-review-needs-human')
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('M329 regression: a drain can commit the automatic needs-human verdict before its projection tick; waiting for both observable facts converges', { timeout: 15000 }, async () => {
  // Deterministic reproduction of the CI interleaving behind the test above:
  // a drain armed before mission.plan exists runs its first tick as no-plan,
  // the plan commits inside that same drain, and its runPlanReviewRound fails
  // closed to needs-human before any tick has projected the verdict. Fake Host
  // timers and a paused state-lock boundary pin that ordering exactly.
  const { tower } = await createPlanTower({
    plan: { autoReview: { enabled: true, timeoutMs: 1000 } },
    scheduler: { enabled: true, autoMerge: false, fallbackIntervalMs: 30000 },
  })
  const timers = {
    setTimeout(fn, ms) { return { ms, fn, unref() {} } },
    clearTimeout() {},
  }
  const owner = { id: 'agent-tower', status: 'idle', followup() {}, steer() {} }
  const ctx = {
    get(name) {
      return name === 'agents' ? { get: (id) => (id === 'agent-tower' ? owner : undefined) } : undefined
    },
  }
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map(), timers })
  runtime.attach(tower)

  let injectedPlan = false
  let pausedAtVerdict = false
  let releaseProjectionTick
  const projectionTickAllowed = new Promise((resolve) => { releaseProjectionTick = resolve })
  let signalVerdictCommitted
  const verdictCommitted = new Promise((resolve) => { signalVerdictCommitted = resolve })
  const originalWithStateLock = tower.withStateLock.bind(tower)
  tower.withStateLock = async (fn, options) => {
    const result = await originalWithStateLock(fn, options)
    if (!injectedPlan) {
      injectedPlan = true
      // The drain's first tick has just returned no-plan without a write.
      // Commit the plan while that same drain is still running.
      await tower.plan({ missions: [{ title: 'Auto reviewed', scope: ['src/a.js'], tasks: ['a'] }] })
    } else if (!pausedAtVerdict) {
      const current = await tower.load({ persist: false })
      if (current.plan?.review?.status === 'needs-human' && (current.scheduler?.tickSeq ?? 0) === 0) {
        pausedAtVerdict = true
        signalVerdictCommitted()
        await projectionTickAllowed
      }
    }
    return result
  }

  const drain = runtime.run(tower)
  try {
    await withDeadline(verdictCommitted, 5000, 'automatic needs-human verdict commit')
    const intermediate = await tower.load({ persist: false })
    assert.equal(intermediate.plan.review.status, 'needs-human', 'the automatic review failed closed in the same drain')
    assert.equal(intermediate.plan.review.error.code, 'reviewer-unavailable')
    assert.equal(intermediate.scheduler?.tickSeq ?? 0, 0, 'the scheduler projection tick has not run yet')
    assert.equal(automaticNeedsHumanProjected(intermediate), false, 'waiting for the review status alone stops at an unprojected state')
    assert.equal(intermediate.plan.reviews.length, 1)
    assert.equal(intermediate.plan.reviews[0].verdict, 'needs-human')

    // The combined wait used by the facade test above must not settle on the
    // intermediate verdict-only commit; releasing the projection tick lets it
    // observe the scheduler-projected state and the drain settle.
    const waited = waitForAutomaticNeedsHumanProjection(tower, 5000)
    releaseProjectionTick()
    const converged = await withDeadline(waited, 5000, 'automatic needs-human projection wait')
    assert.equal(automaticNeedsHumanProjected(converged), true)
    await withDeadline(drain, 5000, 'detached scheduler drain settlement')

    const settled = await tower.load({ persist: false })
    assert.equal(automaticNeedsHumanProjected(settled), true, 'the follow-up detached tick projects the needs-human verdict')
    assert.equal(settled.plan.review.status, 'needs-human')
    assert.equal(settled.plan.reviews.length, 1)
    assert.equal(settled.scheduler.tickSeq > 0, true, 'the detached tick persisted its projection')
    assert.equal(settled.scheduler.needsHuman.some((row) => row.kind === 'plan-review-needs-human'), true)
    assert.equal(settled.scheduler.blocked.find((row) => row.missionId === 'M1')?.reason, 'plan-auto-review-needs-human')
    assert.equal(settled.scheduler.lastDecision.planRevision, settled.plan.revision)
    assert.equal(settled.scheduler.lastDecision.tickSeq, settled.scheduler.tickSeq)
    assert.equal(settled.roster?.length ?? 0, 0, 'nothing spawned while the plan review is needs-human')
    assert.equal(settled.events.filter((e) => e.type === 'plan.review.verdict').length, 1)
    assert.equal(settled.messages.filter((m) => m.eventType === 'plan.review.verdict').length, 1)
    // readPlanDag is the same bounded projection tower_script exposes to the
    // facade test above; the needs-human verdict must also be visible through it.
    const dag = await readPlanDag(tower, { limit: 5 })
    assert.equal(dag.planReview.status, 'needs-human')
    assert.equal(dag.planReview.waitingForHuman, true)
    assert.equal(dag.scheduler.tickSeq > 0, true, 'the detached tick persisted its projection')
    assert.equal(dag.scheduler.lastDecision?.planRevision, settled.plan.revision)
    assert.equal(dag.needsHuman.some((row) => row.kind === 'plan-review-needs-human'), true)
    assert.equal(dag.blocked.find((row) => row.missionId === 'M1')?.reason, 'plan-auto-review-needs-human')
  } finally {
    releaseProjectionTick()
    try { await withDeadline(drain, 5000, 'detached scheduler drain cleanup') } catch { /* best effort */ }
    runtime.dispose()
  }
})

test('host runtime wiring: with a live owner the committed plan triggers an internal spawn action; a missing subagents service fails closed to one failed attempt + paused node, no duplicate', async () => {
  const liveOwner = { id: 'owner-1', status: 'idle', followup() {}, steer() {} }
  const agents = { get(id) { return id === 'owner-1' ? liveOwner : undefined } }
  const { ctx, tools, disposers } = makeCtx({ agents })
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({ spawn: { preflightTimeoutMs: 5000 } })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true)
    const plan = await script(tools, `return await tower.mission.plan({ missions: [{ title: 'Auto spawn', scope: ['src/a.js'], tasks: ['a'] }] })`, exec)
    assert.equal(plan.ok, true, plan.output)
    const tower = await openTower(repo)
    let state = await tower.load({ persist: false })
    for (let i = 0; i < 300 && !(state.scheduler?.needsHuman?.some((n) => n.kind === 'spawn-failed')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      state = await tower.load({ persist: false })
    }
    assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'spawn-failed'), true, `expected spawn failure attention, got ${JSON.stringify(state.scheduler.needsHuman)}`)
    assert.equal(state.missions[0].status, 'paused')
    assert.equal(state.missions[0].pauseCause, 'failure')
    assert.equal(state.scheduler.pending.length, 0)
    assert.equal(state.scheduler.attempts.filter((a) => a.missionId === 'M1').length, 1)
    assert.equal(state.scheduler.attempts[0].state, 'failed')
    assert.equal(state.events.filter((e) => e.type === 'scheduler.attention').length, 1)
    // The coalesced drain reconciles its own commits and settles: revision
    // stabilizes with still exactly one failed attempt and no new spawn intent.
    let stable = 0
    let lastRevision = state.revision
    for (let i = 0; i < 200 && stable < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 15))
      state = await tower.load({ persist: false })
      if (state.revision === lastRevision) stable += 1
      else { stable = 0; lastRevision = state.revision }
    }
    assert.equal(stable, 4, 'detached scheduler drain settles without a wake/retry loop')
    assert.equal(state.scheduler.attempts.filter((a) => a.missionId === 'M1').length, 1, 'no silent retry or duplicate spawn intent')
    assert.equal(state.scheduler.attempts[0].state, 'failed')
    assert.equal(state.scheduler.pending.length, 0)
    assert.equal(state.events.filter((e) => e.type === 'scheduler.attention').length, 1, 'one attention notice for the one failure')
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('real tower_script + userQuestions: mission.revisePlan is a human gate; revise applies edits through hotEdit, re-runs review with the human opinion, and pass records an audited override', async () => {
  const asked = []
  let nextAnswer = { answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.revise], custom: 'gram-approved opinion' }] }
  const questions = {
    async ask(request) {
      asked.push(request)
      if (nextAnswer instanceof Error) throw nextAnswer
      return nextAnswer
    },
  }
  const { ctx, tools, disposers, services } = makeCtx({ userQuestions: questions })
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({ plan: { autoReview: { enabled: true, maxRounds: 3, timeoutMs: 2000 } } })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    await script(tools, 'return await tower.repo.init({})', exec)
    const plan = await script(tools, `return await tower.mission.plan({ missions: [{ title: 'One', scope: ['src/a.js'], tasks: ['a1'] }, { title: 'Two', scope: ['src/b.js'], tasks: ['b1'], deps: ['M1'] }] })`, exec)
    assert.equal(plan.ok, true, plan.output)
    const tower = await openTower(repo)
    let state = await tower.load({ persist: false })
    assert.equal(state.plan.review.status, 'pending')
    // Reviewer round 1 -> needs-human.
    const round1 = await runPlanReviewRound(tower, { now: Date.now(), runner: runnerFor(NEEDS, 1) })
    assert.equal(round1.status, 'needs-human')
    await tickScheduler(tower, { now: Date.now() })
    const blockedRead = await callJson(tools, `tower.mission.planDag({ limit: 5 })`, exec)
    assert.equal(blockedRead.planReview.status, 'needs-human')
    assert.equal(blockedRead.planReview.waitingForHuman, true)
    assert.equal(blockedRead.planReview.humanRequest.status, 'open')
    assert.equal(blockedRead.needsHuman.some((n) => n.kind === 'plan-review-needs-human'), true)
    assert.equal(blockedRead.blocked.find((b) => b.missionId === 'M1').reason, 'plan-auto-review-needs-human')
    // Direct manual spawn through the facade shares the same plan-review gate: nothing is spawned while the revision is needs-human.
    const gatedSpawn = await callJson(tools, `tower.agent.spawn({ missionId: 'M1' })`, exec)
    assert.equal(gatedSpawn.ok, false)
    assert.equal(gatedSpawn.fields.code, 'plan-review-blocked')
    assert.equal((await tower.load({ persist: false })).roster?.length ?? 0, 0, 'refused spawn created no roster row or worktree')
    // Missing userQuestions service fails closed with approval-unavailable: nothing changes.
    services.userQuestions = undefined
    const noChannel = await callJson(tools, `tower.mission.revisePlan({ expectedRevision: 1, edits: [{ op: 'retitle', missionId: 'M1', title: 'No channel edit' }] })`, exec)
    assert.equal(noChannel.ok, false)
    assert.equal(noChannel.fields.code, 'approval-unavailable')
    assert.equal((await tower.load({ persist: false })).plan.revision, 1)
    services.userQuestions = questions
    // Cancelled dialog records nothing and never auto-passes.
    nextAnswer = Object.assign(new Error('cancelled'), { code: 'ASK_CANCELLED' })
    const cancelled = await callJson(tools, `tower.mission.revisePlan({ expectedRevision: 1, edits: [{ op: 'retitle', missionId: 'M1', title: 'Cancelled edit' }] })`, exec)
    assert.equal(cancelled.ok, false)
    assert.equal(cancelled.fields.code, 'approval-declined')
    assert.equal(cancelled.fields.cancelled, true)
    assert.equal((await tower.load({ persist: false })).plan.review.status, 'needs-human')
    // Dialog with no selected option is a decline, nothing changes.
    nextAnswer = { answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [], custom: 'just chatting' }] }
    const noSelection = await callJson(tools, `tower.mission.revisePlan({ expectedRevision: 1 })`, exec)
    assert.equal(noSelection.ok, false)
    assert.equal(noSelection.fields.code, 'approval-declined')
    assert.equal((await tower.load({ persist: false })).plan.revision, 1)
    // Human selects "Apply edits and re-review" with a custom opinion: one atomic revise.
    nextAnswer = { answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.revise], custom: 'gram-approved opinion' }] }
    const revised = await callJson(tools, `tower.mission.revisePlan({ expectedRevision: 1, edits: [{ op: 'retitle', missionId: 'M2', title: 'Two human revised' }], opinion: 'model proposed opinion' })`, exec)
    assert.equal(revised.ok, true, revised.output)
    assert.equal(revised.fields.decision, 'revise')
    assert.equal(revised.fields.planRevision, 2)
    assert.equal(revised.fields.round, 2)
    assert.equal(revised.fields.reviewStatus, 'pending')
    assert.equal(asked.length, 3)
    assert.equal(asked[2].questions[0].id, PLAN_REVIEW_QUESTION_ID)
    assert.deepEqual(asked[2].questions[0].options.map((o) => o.label), [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
    assert.match(asked[2].questions[0].detail, /Scope is too wide/)
    assert.match(asked[2].questions[0].detail, /Narrow the scope of M1/)
    state = await tower.load({ persist: false })
    assert.equal(state.plan.revision, 2)
    assert.equal(state.missions.find((m) => m.id === 'M2').title, 'Two human revised')
    assert.equal(state.plan.review.humanOpinion, 'gram-approved opinion', 'the human custom opinion wins over the proposed opinion')
    assert.equal(state.plan.review.round, 2)
    // Round 2 receives the human opinion and previous findings in the reviewer prompt.
    let capturedPrompt = ''
    const round2 = await runPlanReviewRound(tower, { now: Date.now(), runner: async (params) => { capturedPrompt = params.prompt; return runnerFor(NEEDS, 2)(params) } })
    assert.equal(round2.status, 'needs-human')
    assert.match(capturedPrompt, /gram-approved opinion/)
    assert.match(capturedPrompt, /Scope is too wide/)
    // Dialog offers pass / revise / reject again (edits proposed now); human passes explicitly.
    asked.length = 0
    nextAnswer = { answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.pass], custom: 'accepted by human' }] }
    const passed = await callJson(tools, `tower.mission.revisePlan({ expectedRevision: 2 })`, exec)
    assert.equal(passed.ok, true, passed.output)
    assert.equal(passed.fields.decision, 'pass')
    assert.equal(passed.fields.humanPass, true)
    assert.equal(passed.fields.reviewStatus, 'passed')
    assert.match(passed.fields.authorizationRef, /^userQuestions:tower-plan-review:r2:round2:owner-1:/)
    assert.equal(asked.length, 1)
    assert.deepEqual(asked[0].questions[0].options.map((o) => o.label), [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.reject], 'no edits proposed, so revise is not offered')
    state = await tower.load({ persist: false })
    assert.equal(state.plan.review.status, 'passed')
    assert.equal(state.plan.review.passedBy, 'human')
    assert.equal(state.plan.review.humanOverride.authorizationRef, passed.fields.authorizationRef)
    await tickScheduler(tower, { now: Date.now() })
    const passedRead = await callJson(tools, `tower.mission.planDag({ limit: 5 })`, exec)
    assert.equal(passedRead.planReview.status, 'passed')
    assert.equal(passedRead.planReview.passedBy, 'human')
    assert.notEqual(passedRead.planReview.waitingForHuman, true)
    // No wait/poll/subscribe method is ever callable: the proxy refuses with
    // unknown-method and the methods are absent from the generated bindings.
    for (const method of ['wait', 'poll', 'subscribe', 'watch']) {
      await assert.rejects(() => script(tools, `return await tower.mission.${method}({})`, exec), (error) => error.code === 'unknown-method', `${method} is not a tower_script method`)
    }
    const bindingKeys = await script(tools, `inspect(JSON.stringify(Object.keys(tower.mission)))`, exec)
    for (const method of ['wait', 'poll', 'subscribe', 'watch']) assert.equal(bindingKeys.output.includes(`"${method}"`), false, `${method} is absent from generated bindings`)
    assert.equal(bindingKeys.output.includes('"planDag"'), true)
    assert.equal(bindingKeys.output.includes('"hotEdit"'), true)
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})
