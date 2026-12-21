// R424 rework regressions for the Host scheduler runtime (M326): timer
// rearming/reload recovery, Host liveness observation, read-only reviewer
// preset + explicit distinct route verification, actual route recording and
// detached single-open plan-review decision dialogs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlanTower } from './helpers/plan-harness.mjs'
import { createSchedulerRuntime } from '../host/scheduler-runtime.js'
import { tickScheduler } from '../app/scheduler.js'
import { runPlanReviewRound, resolveHumanPlanDecision } from '../app/plan-review.js'
import { requestPlanReview } from '../app/plan-control.js'
import { validateState } from '../domain/state.js'
import { PLAN_REVIEW_OPTIONS, PLAN_REVIEW_QUESTION_ID } from '../domain/plan/review.js'

const PASS = { verdict: 'pass', findings: [], reviseSuggestions: [], risks: [], questions: [] }
const NEEDS = {
  verdict: 'needs-human',
  findings: [{ title: 'Split the first mission', summary: 'The first node is too broad', severity: 'high', blocking: true }],
  reviseSuggestions: ['Split the first mission into two ordered nodes'],
  risks: ['Large first step'],
  questions: [],
}
const OWNER_ROUTE = { provider: 'planner-provider', model: 'planner-model' }
const REVIEW_ROUTE = { provider: 'reviewer-provider', model: 'reviewer-model', reasoningEffort: 'high' }

function makeAgent(id, route, extra = {}) {
  return {
    id,
    status: 'idle',
    model: { current: () => route },
    options: route ? { ...route } : {},
    session: { header: { origin: 'ordinary' } },
    followup() {},
    steer() {},
    ...extra,
  }
}

function makeCtx({ agents = new Map(), presets, subagents, userQuestions, agentsError = null, noAgents = false } = {}) {
  const services = {
    agents: noAgents ? undefined : {
      get: (id) => agents.get(id),
      list: () => [...agents.values()],
    },
    agentPresets: presets,
    subagents,
    userQuestions,
  }
  return { get(name) { if (name === 'agents' && agentsError) throw agentsError; return services[name] } }
}

function fakeTimers() {
  let seq = 0
  const pending = new Map()
  const timers = {
    setTimeout(fn, ms) {
      const id = { value: ++seq, ms, fn, unrefed: false, unref() { this.unrefed = true } }
      pending.set(id.value, id)
      return id
    },
    clearTimeout(id) { pending.delete(id?.value ?? id) },
  }
  return { timers, pending, fire(id) { const entry = pending.get(id.value ?? id); if (!entry) throw new Error(`no timer ${id}`); pending.delete(entry.value); entry.fn(); return entry } }
}

async function flushAsync(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

async function waitFor(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return false
}

// ---------------------------------------------------------------------------
// F326-5 bounded fallback timer
// ---------------------------------------------------------------------------

test('F326-5 fallback timer is armed on attach, re-arms after every firing (including unchanged), stays unref and clears on dispose', async () => {
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]) })
  const ft = fakeTimers()
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map(), timers: ft.timers })
  let loads = 0
  // Owner lookup fails during this pure timer test so only the fallback itself runs.
  const fakeTower = { config: { scheduler: { fallbackIntervalMs: 1234 } }, async load() { loads += 1; return { towerAgentId: 'not-live' } } }
  runtime.attach(fakeTower)
  assert.equal(ft.pending.size, 1, 'attach initializes the fallback timer without waiting for a state write or firing')
  const first = [...ft.pending.values()][0]
  assert.equal(first.ms, 1234)
  assert.equal(first.unrefed, true)
  ft.fire(first)
  await flushAsync()
  assert.equal(ft.pending.size, 1, 'firing re-arms exactly one fallback even when no tick was scheduled')
  const second = [...ft.pending.values()][0]
  assert.equal(second.ms, 1234)
  assert.equal(second.unrefed, true)
  assert.notEqual(second.value, first.value)
  assert.equal(loads, 1)
  // Fire again with unchanged state: still re-arms.
  ft.fire(second)
  await flushAsync()
  assert.equal(ft.pending.size, 1)
  const third = [...ft.pending.values()][0]
  assert.notEqual(third.value, second.value)
  assert.equal(third.ms, 1234)
  runtime.dispose()
  assert.equal(ft.pending.size, 0, 'dispose clears the pending fallback')
})

test('F326-5 fallback initialized on attach recovers an expired pending intent without any unrelated state write', async () => {
  const harness = await createPlanTower({ review: { mode: 'off' }, scheduler: { fallbackIntervalMs: 30000 } })
  const { tower } = harness
  await tower.plan({ missions: [{ title: 'Crash recovery on timer', scope: ['src/a.js'], tasks: ['a'] }] })
  const old = Date.now() - 61_000
  const queued = await tickScheduler(tower, { now: old, executeActions: false })
  assert.equal(queued.actions.length, 1)
  let state = await tower.load()
  assert.equal(state.scheduler.pending.length, 1)
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]) })
  const ft = fakeTimers()
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map(), timers: ft.timers })
  runtime.attach(tower)
  assert.equal(ft.pending.size, 1)
  assert.equal([...ft.pending.values()][0].ms, 30000)
  // Fire the already-armed fallback; no state write has occurred since attach.
  ft.fire([...ft.pending.values()][0])
  // Real async tower.load resolves live owner → immediate timer is armed alongside the rearmed fallback.
  let sawImmediate = false
  for (let i = 0; i < 60 && !sawImmediate; i += 1) {
    await flushAsync(1)
    sawImmediate = [...ft.pending.values()].some((timer) => timer.ms === 0)
  }
  assert.equal(sawImmediate, true, 'fallback firing with a live owner arms the coalesced immediate tick')
  const immediate = [...ft.pending.values()].find((timer) => timer.ms === 0)
  assert.equal(immediate.unrefed, true)
  assert.equal([...ft.pending.values()].some((timer) => timer.ms === 30000), true, 'fallback is already re-armed before the tick runs')
  ft.fire(immediate)
  const recovered = await waitFor(async () => (await tower.load()).missions[0].status === 'paused')
  assert.equal(recovered, true)
  state = await tower.load()
  assert.equal(state.scheduler.pending.length, 0)
  assert.equal(state.scheduler.attempts.find((a) => a.missionId === 'M1').state, 'died')
  assert.equal(state.scheduler.attempts.find((a) => a.missionId === 'M1').cause, 'crash')
  assert.equal(state.scheduler.needsHuman.some((n) => n.kind === 'worker-crash-no-record'), true)
  runtime.dispose()
  assert.equal(ft.pending.size, 0)
})

// ---------------------------------------------------------------------------
// F326-4 Host liveness observation
// ---------------------------------------------------------------------------

test('F326-4 Host runtime liveness observation distinguishes live/absent and fails closed on missing, throwing or unreadable registries', async () => {
  const owner = makeAgent('owner', OWNER_ROUTE)
  const worker = makeAgent('worker-live', REVIEW_ROUTE, { status: 'running' })
  const runtime = createSchedulerRuntime(makeCtx({ agents: new Map([['owner', owner], ['worker-live', worker]]) }), { getHandlers: () => new Map() })
  let observed = runtime.observeAgentLiveness({}, ['owner', 'worker-live', 'ghost'])
  assert.equal(observed.status, 'available')
  assert.equal(observed.agents.owner.state, 'live')
  assert.equal(observed.agents['worker-live'].status, 'running')
  assert.equal(observed.agents.ghost.state, 'absent')
  const missingService = createSchedulerRuntime(makeCtx({ noAgents: true }), { getHandlers: () => new Map() })
  observed = missingService.observeAgentLiveness({}, ['owner'])
  assert.equal(observed.status, 'unavailable')
  assert.equal(observed.agents.owner?.state, undefined)
  const throwingLookup = createSchedulerRuntime(makeCtx({ agentsError: new Error('registry secret detail') }), { getHandlers: () => new Map() })
  observed = throwingLookup.observeAgentLiveness({}, ['owner'])
  assert.equal(observed.status, 'unreadable')
  assert.doesNotMatch(String(observed.reason), /secret/)
  // list() throws but get(id) is readable: per-agent get remains authoritative.
  const getOnlyCtx = {
    get(name) {
      if (name !== 'agents') return undefined
      return { list() { throw new Error('catalog unavailable') }, get(id) { return id === 'owner' ? owner : undefined } }
    },
  }
  const getOnly = createSchedulerRuntime(getOnlyCtx, { getHandlers: () => new Map() })
  observed = getOnly.observeAgentLiveness({}, ['owner', 'ghost'])
  assert.equal(observed.status, 'available')
  assert.equal(observed.agents.owner.state, 'live')
  assert.equal(observed.agents.ghost.state, 'absent')
  // list() returns a non-array and get() throws for one id → unknown, never live.
  const brokenCtx = {
    get(name) {
      if (name !== 'agents') return undefined
      return { list() { return null }, get(id) { if (id === 'bad') throw new Error('read failed'); return undefined } }
    },
  }
  const broken = createSchedulerRuntime(brokenCtx, { getHandlers: () => new Map() })
  observed = broken.observeAgentLiveness({}, ['bad', 'ghost'])
  assert.equal(observed.status, 'available')
  assert.equal(observed.agents.bad.state, 'unknown')
  assert.equal(observed.agents.ghost.state, 'absent')
})

// ---------------------------------------------------------------------------
// F326-7 reviewer read-only preset + explicit distinct route
// ---------------------------------------------------------------------------

function presetFixture() {
  const roster = [{ id: 'tower-reviewer', name: 'Tower Reviewer', description: 'Read-only independent reviewer', order: 61 }]
  const inventory = [{ id: 'tower-reviewer', rows: [
    { moduleName: 'dsh-tower/reviewer', enabled: true },
    { moduleName: '@deepseek-ai/dsh-tool-fs', enabled: true },
    { moduleName: '@deepseek-ai/dsh-tool-fs-search', enabled: true },
  ] }]
  return {
    roster,
    inventory,
    presets: {
      async list() { return roster },
      async compositionInventory() { return inventory },
    },
  }
}

async function routeFixture(options = {}) {
  const { tower } = await createPlanTower({
    plan: { autoReview: { enabled: true, maxRounds: 2, timeoutMs: 5000, reviewerPreset: options.reviewerPreset ?? 'tower-reviewer', reviewerModel: options.reviewerModel ?? 'review-route' } },
    scheduler: { enabled: false },
    review: { mode: 'off' },
    spawn: { models: {
      'review-route': { provider: 'reviewer-provider', model: 'reviewer-model', reasoningEffort: 'high' },
      'planner-copy': { provider: 'planner-provider', model: 'planner-model' },
    } },
  })
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const agents = new Map([['agent-tower', owner]])
  const preset = presetFixture()
  const calls = { list: 0, inventory: 0, start: 0, disposed: 0 }
  const specs = []
  let childRoute = options.childRoute !== undefined ? options.childRoute : REVIEW_ROUTE
  let childPresent = options.childPresent !== false
  let startError = options.startError ?? null
  const subagents = {
    list: () => ['spawn'],
    getProvider: (name) => name === 'spawn' ? { name: 'spawn' } : undefined,
    async startActivation(spec) {
      calls.start += 1
      specs.push(spec)
      if (startError) throw startError
      const childId = 'review-child-1'
      if (childPresent && childRoute) agents.set(childId, makeAgent(childId, childRoute))
      return {
        childId,
        result: Promise.resolve({ stopReason: 'completed', structured: PASS }),
        async dispose() { calls.disposed += 1 },
      }
    },
  }
  const ctx = makeCtx({ agents, presets: preset.presets, subagents })
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  const params = (override = {}) => ({
    prompt: 'review this plan',
    reviewerPreset: options.reviewerPreset ?? 'tower-reviewer',
    reviewerModel: options.reviewerModel ?? 'review-route',
    expectedRevision: 1,
    round: 1,
    verdictSchema: { type: 'object' },
    authorAgentId: 'agent-tower',
    cwd: tower.root,
    ...override,
  })
  return { tower, runtime, owner, agents, preset, subagents, calls, specs, params, ctx }
}

test('F326-7 runtime accepts only the verified built-in read-only reviewer preset and records the actual resolved route', async () => {
  const f = await routeFixture()
  const result = await f.runtime.adapter.runPlanReviewer(f.tower, f.params())
  assert.equal(result.ok, true)
  assert.equal(f.calls.start, 1)
  const spec = f.specs[0]
  assert.equal(spec.request.agentPreset, 'tower-reviewer')
  assert.equal(spec.request.agentOptions.provider, 'reviewer-provider')
  assert.equal(spec.request.agentOptions.model, 'reviewer-model')
  assert.equal(spec.request.agentOptions.reasoningEffort, 'high')
  assert.deepEqual(result.reviewer.route, REVIEW_ROUTE)
  assert.equal(result.reviewer.model, 'reviewer-model')
  assert.equal(result.reviewer.modelAlias, 'review-route')
  assert.equal(result.reviewer.agentId, 'review-child-1')
  assert.equal(result.reviewer.parentAgentId, 'agent-tower')
})

test('F326-7 writable, custom, broken, unreadable or extra-module presets fail closed to needs-human with truthful codes before activation', async () => {
  const expectCode = async (label, mutate, code, paramsOverride = {}) => {
    const f = await routeFixture()
    mutate(f)
    await assert.rejects(() => f.runtime.adapter.runPlanReviewer(f.tower, f.params(paramsOverride)), (error) => error.code === code, `${label}: expected ${code}`)
  }
  await expectCode('writable tower-worker preset', () => {}, 'reviewer-preset-not-read-only', { reviewerPreset: 'tower-worker' })
  await expectCode('arbitrary custom preset', () => {}, 'reviewer-preset-not-read-only', { reviewerPreset: 'my-custom-writable' })
  await expectCode('unregistered tower-reviewer', (f) => { f.preset.roster.splice(0, 1) }, 'reviewer-preset-missing')
  await expectCode('broken preset', (f) => { f.preset.roster[0].broken = 'activation failed' }, 'reviewer-preset-not-verified')
  await expectCode('composition missing policy', (f) => { f.preset.inventory[0].rows = [{ moduleName: '@deepseek-ai/dsh-tool-fs', enabled: true }] }, 'reviewer-preset-not-read-only')
  await expectCode('policy row conditional', (f) => { f.preset.inventory[0].rows[0].enabled = 'conditional' }, 'reviewer-preset-not-read-only')
  await expectCode('extra enabled write module', (f) => { f.preset.inventory[0].rows.push({ moduleName: '@deepseek-ai/dsh-tool-pwsh', enabled: true }) }, 'reviewer-preset-not-read-only')
  await expectCode('composition inventory missing', (f) => { delete f.preset.presets.compositionInventory }, 'reviewer-preset-not-verified')
  await expectCode('composition inventory throws', (f) => { f.preset.presets.compositionInventory = async () => { throw new Error('inventory unreadable') } }, 'reviewer-preset-not-verified')
  await expectCode('roster throws', (f) => { f.preset.presets.list = async () => { throw new Error('roster unreadable') } }, 'reviewer-preset-not-verified')
  await expectCode('preset registry list unavailable', (f) => { f.preset.presets.list = undefined }, 'reviewer-preset-not-verified')
  // Every refusal above occurred before any activation could start (checked separately below).
  const f = await routeFixture()
  f.preset.inventory[0].rows.push({ moduleName: '@deepseek-ai/dsh-tool-pwsh', enabled: true })
  await assert.rejects(() => f.runtime.adapter.runPlanReviewer(f.tower, f.params()), (error) => error.code === 'reviewer-preset-not-read-only')
  assert.equal(f.calls.start, 0, 'a writable/unverified preset never reaches activation')
})

test('F326-7 reviewer route must be explicitly configured, known and distinct from the live planner; ambiguous/wrong actual routes are refused and activation disposed', async () => {
  const rejectWith = async (f, params, code, messagePattern) => {
    await assert.rejects(() => f.runtime.adapter.runPlanReviewer(f.tower, f.params(params)), (error) => error.code === code && (!messagePattern || messagePattern.test(error.message)), `${code}: ${messagePattern ?? ''}`)
  }
  let f = await routeFixture()
  await rejectWith(f, { reviewerModel: '' }, 'reviewer-model-unconfigured', /explicitly/i)
  await rejectWith(f, { reviewerModel: 'inherit' }, 'reviewer-model-unconfigured', /inherit/i)
  await rejectWith(f, { reviewerModel: 'missing-alias' }, 'reviewer-model-unknown')
  await rejectWith(f, { reviewerModel: 'planner-copy' }, 'reviewer-route-not-distinct', /same route as the tower\/planner/i)
  assert.equal(f.calls.start, 0, 'configuration/route checks happen before activation')
  // Empty/inherit must not silently fall back to spawn.defaults.reviewer.
  f = await routeFixture()
  f.tower.config = { ...f.tower.config, spawn: { ...f.tower.config.spawn, defaults: { ...(f.tower.config.spawn.defaults ?? {}), reviewer: 'review-route' } } }
  await rejectWith(f, { reviewerModel: '' }, 'reviewer-model-unconfigured', /spawn\.defaults\.reviewer|silent fallback/i)
  assert.equal(f.calls.start, 0)
  // Owner missing / owner route unreadable.
  f = await routeFixture()
  f.agents.delete('agent-tower')
  await rejectWith(f, {}, 'reviewer-route-unverified', /planner|tower/i)
  f = await routeFixture()
  f.agents.set('agent-tower', { id: 'agent-tower', status: 'idle', model: { current: () => undefined }, options: {}, session: { header: { origin: 'ordinary' } } })
  await rejectWith(f, {}, 'reviewer-route-unverified', /route/i)
  assert.equal(f.calls.start, 0)
  // Actual child route silently changed by Host → refused and disposed.
  f = await routeFixture({ childRoute: { provider: 'other-provider', model: 'other-model' } })
  await rejectWith(f, {}, 'reviewer-route-unverified', /actually resolved/i)
  assert.equal(f.calls.start, 1)
  assert.equal(f.calls.disposed, 1, 'ambiguous child activation is disposed, never used')
  // Actual child route resolves to the owner route despite distinct configured alias.
  f = await routeFixture({ childRoute: OWNER_ROUTE })
  await rejectWith(f, {}, 'reviewer-route-unverified', /actually resolved/i)
  assert.equal(f.calls.disposed, 1)
  // Child route unreadable (agent absent from registry) → fail closed + dispose.
  f = await routeFixture({ childPresent: false })
  await rejectWith(f, {}, 'reviewer-route-unverified', /live reviewer child|route/i)
  assert.equal(f.calls.disposed, 1)
  f = await routeFixture({ childRoute: null })
  await rejectWith(f, {}, 'reviewer-route-unverified')
  assert.equal(f.calls.disposed, 1)
  // Activation infrastructure failure.
  f = await routeFixture({ startError: new Error('spawn backend offline') })
  await rejectWith(f, {}, 'reviewer-activation-failed', /offline/i)
})

test('F326-7 end-to-end Host drain records the verified actual reviewer route on the review row, plan state and reviewed event', async () => {
  const { tower, emitted } = await createPlanTower({
    plan: { autoReview: { enabled: true, maxRounds: 2, timeoutMs: 5000, reviewerPreset: 'tower-reviewer', reviewerModel: 'review-route' } },
    scheduler: { enabled: false },
    review: { mode: 'off' },
    spawn: { models: { 'review-route': { provider: 'reviewer-provider', model: 'reviewer-model', reasoningEffort: 'high' } } },
  })
  await tower.plan({ missions: [{ title: 'Actual route recorded', scope: ['src/a.js'], tasks: ['a'] }] })
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const agents = new Map([['agent-tower', owner]])
  const preset = presetFixture()
  const subagents = {
    list: () => ['spawn'],
    getProvider: () => ({ name: 'spawn' }),
    async startActivation(spec) {
      assert.equal(spec.request.agentPreset, 'tower-reviewer')
      agents.set('review-child-42', makeAgent('review-child-42', REVIEW_ROUTE))
      return { childId: 'review-child-42', result: Promise.resolve({ stopReason: 'completed', structured: PASS }), async dispose() {} }
    },
  }
  const ctx = makeCtx({ agents, presets: preset.presets, subagents })
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  const state = await tower.load()
  assert.equal(state.plan.review.status, 'passed')
  assert.equal(state.plan.review.passedBy, 'reviewer')
  assert.equal(state.plan.reviews.length, 1)
  assert.deepEqual(state.plan.reviews[0].reviewerRoute, REVIEW_ROUTE)
  assert.equal(state.plan.reviews[0].model, 'reviewer-model')
  assert.equal(state.plan.reviews[0].modelAlias, 'review-route')
  assert.deepEqual(state.plan.review.reviewerRoute, REVIEW_ROUTE)
  const reviewed = emitted.filter((entry) => entry.name === 'tower.plan.reviewed')
  assert.equal(reviewed.length, 1)
  assert.deepEqual(reviewed[0].payload.reviewerRoute, REVIEW_ROUTE)
  runtime.dispose()
})

// ---------------------------------------------------------------------------
// F326-9 detached decision dialog
// ---------------------------------------------------------------------------

async function needsHumanTower(options = {}) {
  const harness = await createPlanTower({
    plan: { autoReview: { enabled: true, maxRounds: options.maxRounds ?? 2, timeoutMs: 5000, reviewerPreset: 'tower-reviewer', reviewerModel: 'review-route' } },
    scheduler: { enabled: true, autoMerge: false },
    review: { mode: 'off' },
    spawn: { models: { 'review-route': { provider: 'reviewer-provider', model: 'reviewer-model' } } },
  })
  await harness.tower.plan({ missions: [{ title: 'Dialog plan', scope: ['src/a.js'], tasks: ['a'] }] })
  const outcome = await runPlanReviewRound(harness.tower, {
    now: Date.now(),
    runner: async () => ({ reviewer: { agentId: 'dialog-reviewer-1', name: 'dialog-reviewer', preset: 'tower-reviewer', model: 'reviewer-model', modelAlias: 'review-route', route: { provider: 'reviewer-provider', model: 'reviewer-model' } }, verdict: options.exhausted ? { ...NEEDS } : NEEDS }),
  })
  assert.equal(outcome.status, 'needs-human')
  if (options.exhausted) {
    await harness.tower.withStateLock(async (_paths, held) => {
      const state = await harness.tower.load()
      state.plan.review.status = 'exhausted'
      state.plan.review.errorReason = 'rounds-exhausted'
      state.revision += 1
      state.updatedAt = Date.now()
      validateState(state, harness.tower.paths.state)
      await harness.tower.writeState(state, held)
    })
  }
  return harness
}

function fakeUserQuestions() {
  const asks = []
  const pending = []
  const service = {
    ask(request) {
      asks.push(request)
      return new Promise((resolve, reject) => { pending.push({ resolve, reject, request }) })
    },
  }
  return { asks, pending, service }
}

test('F326-9 needs-human state commit opens exactly one detached tower-plan-review question with pass/revise/reject; pass resolves through the audited human transaction', async () => {
  const { tower, emitted } = await needsHumanTower()
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const uq = fakeUserQuestions()
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]), userQuestions: uq.service })
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1, 'needs-human review itself opens one Host question')
  const request = uq.asks[0]
  assert.equal(request.agent, owner, 'question is scoped to the exact live root owner session')
  assert.equal(request.questions.length, 1)
  assert.equal(request.questions[0].id, PLAN_REVIEW_QUESTION_ID)
  assert.deepEqual(request.questions[0].options.map((option) => option.label), [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  assert.match(request.questions[0].detail, /Round 1|round 1/)
  let state = await tower.load()
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'opened')
  assert.equal(state.plan.review.humanRequest.autoOpen.ownerAgentId, 'agent-tower')
  // Repeated drains/ticks while the dialog is open dedupe.
  await runtime.run(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1, 'single open per review request')
  assert.equal((await tower.load()).plan.review.status, 'needs-human')
  uq.pending[0].resolve({ answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.pass], custom: 'approved via detached dialog' }] })
  const passed = await waitFor(async () => (await tower.load()).plan.review.status === 'passed')
  assert.equal(passed, true)
  state = await tower.load()
  assert.equal(state.plan.review.passedBy, 'human')
  assert.match(state.plan.review.humanOverride.authorizationRef, /^userQuestions:tower-plan-review:/)
  assert.equal(state.plan.review.humanRequest.status, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen.decision, 'pass')
  const humanEvents = emitted.filter((entry) => entry.name === 'tower.plan.reviewed' && entry.payload.decision === 'human-pass')
  assert.equal(humanEvents.length, 1)
  assert.equal(humanEvents[0].payload.verdict, 'pass')
  assert.equal(humanEvents[0].payload.round, 1)
  // No reopen after resolution.
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1)
  runtime.dispose()
})

test('F326-9 exhausted review also opens one three-option decision; reject resolves through the audited human transaction', async () => {
  const { tower, emitted } = await needsHumanTower({ exhausted: true, maxRounds: 1 })
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const uq = fakeUserQuestions()
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]), userQuestions: uq.service })
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1)
  assert.deepEqual(uq.asks[0].questions[0].options.map((option) => option.label), [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  assert.match(uq.asks[0].questions[0].detail, /exhausted|round 1/i)
  uq.pending[0].resolve({ answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.reject], custom: 'not this plan' }] })
  const rejected = await waitFor(async () => (await tower.load()).plan.review.status === 'rejected')
  assert.equal(rejected, true)
  const state = await tower.load()
  assert.equal(state.plan.review.humanRequest.status, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen.decision, 'reject')
  const events = emitted.filter((entry) => entry.name === 'tower.plan.reviewed' && entry.payload.decision === 'human-reject')
  assert.equal(events.length, 1)
  assert.equal(events[0].payload.verdict, 'rejected')
  runtime.dispose()
})

test('F326-9 detached revise records the answer/opinion durably, stays needs-human until explicit mission.revisePlan edits, and never reopens the dialog', async () => {
  const { tower } = await needsHumanTower()
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const uq = fakeUserQuestions()
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]), userQuestions: uq.service })
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1)
  uq.pending[0].resolve({ answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.revise], custom: 'split the first mission before proceeding' }] })
  const recorded = await waitFor(async () => {
    const state = await tower.load()
    return state.plan.review.humanRequest.lastAnswer?.decision === 'revise'
  })
  assert.equal(recorded, true)
  let state = await tower.load()
  assert.equal(state.plan.review.status, 'needs-human', 'selecting revise without structured edits never advances or passes')
  assert.equal(state.plan.review.revisedAt, undefined)
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen.decision, 'revise')
  assert.equal(state.plan.review.humanRequest.lastAnswer.opinion, 'split the first mission before proceeding')
  assert.equal(state.plan.review.humanOpinion, 'split the first mission before proceeding')
  assert.equal(state.plan.review.round, 1)
  assert.equal(state.missions[0].title, 'Dialog plan')
  await runtime.run(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1, 'revise selection does not cause an automatic reopen loop')
  // Explicit human revise path applies structured edits atomically and re-arms the next bounded round.
  const { resolveHumanPlanDecision } = await import('../app/plan-review.js')
  const revised = await resolveHumanPlanDecision(tower, {
    expectedRevision: 1,
    decision: 'revise',
    edits: [{ op: 'retitle', missionId: 'M1', title: 'First mission (split)' }],
    authorizationRef: 'userQuestions:tower-plan-review:explicit-revise',
  }, { now: Date.now() + 1000 })
  assert.equal(revised.decision, 'revise')
  assert.equal(revised.planRevision, 2)
  assert.equal(revised.round, 2)
  state = await tower.load()
  assert.equal(state.missions[0].title, 'First mission (split)')
  assert.equal(state.plan.review.status, 'pending')
  assert.equal(state.plan.review.round, 2)
  assert.equal(state.plan.review.humanOpinion, 'split the first mission before proceeding', 'the detached free-text revise opinion is carried into the next reviewer prompt when explicit edits omit a new opinion')
  assert.equal(uq.asks.length, 1, 'the explicit allowed app-layer revise transaction itself does not open another detached dialog; an on-demand facade confirmation is separate')
  runtime.dispose()
})

test('F326-9 discarded/refused detached dialog is recorded unavailable once and never auto-reopens; on-demand audited decision still works', async () => {
  const { tower } = await needsHumanTower()
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  let asks = 0
  const uq = { ask() { asks += 1; return Promise.reject(Object.assign(new Error('human dismissed question'), { code: 'ASK_CANCELLED' })) } }
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]), userQuestions: uq })
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  const recorded = await waitFor(async () => (await tower.load()).plan.review.humanRequest.autoOpen?.state === 'unavailable')
  assert.equal(recorded, true)
  let state = await tower.load()
  assert.equal(state.plan.review.humanRequest.autoOpen.reason, 'ASK_CANCELLED')
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(asks, 1)
  const revision = state.revision
  await runtime.run(tower)
  await runtime.run(tower)
  state = await tower.load()
  assert.equal(asks, 1, 'a refused/cancelled dialog is not auto-reopened in a loop')
  assert.equal(state.revision, revision)
  assert.equal(state.plan.review.status, 'needs-human')
  const decided = await resolveHumanPlanDecision(tower, { expectedRevision: 1, decision: 'pass', authorizationRef: 'userQuestions:on-demand:after-refused-auto-dialog' }, { now: Date.now() + 10 })
  assert.equal(decided.humanPass, true)
  state = await tower.load()
  assert.equal(state.plan.review.status, 'passed')
  assert.equal(state.plan.review.passedBy, 'human')
  runtime.dispose()
})

test('F326-9 missing userQuestions records durable unavailable without opening or looping; missing live owner opens nothing', async () => {
  const { tower } = await needsHumanTower()
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const ctx = makeCtx({ agents: new Map([['agent-tower', owner]]) }) // no userQuestions service
  const runtime = createSchedulerRuntime(ctx, { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  let state = await tower.load()
  assert.equal(state.plan.review.humanRequest.status, 'open', 'durable request remains for on-demand mission.revisePlan')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'unavailable')
  assert.equal(state.plan.review.humanRequest.autoOpen.reason, 'user-questions-unavailable')
  const revision = state.revision
  await runtime.run(tower)
  state = await tower.load()
  assert.equal(state.revision, revision, 'unavailable channel is recorded once, not rewritten by later ticks')
  assert.equal(state.plan.review.status, 'needs-human')
  runtime.dispose()
  // No live owner: drain stops before opening, no durable dialog metadata is claimed.
  const second = await needsHumanTower()
  const uq = fakeUserQuestions()
  const noOwnerCtx = makeCtx({ agents: new Map(), userQuestions: uq.service })
  const runtime2 = createSchedulerRuntime(noOwnerCtx, { getHandlers: () => new Map() })
  runtime2.attach(second.tower)
  await runtime2.run(second.tower)
  assert.equal(uq.asks.length, 0)
  state = await second.tower.load()
  assert.equal(state.plan.review.humanRequest.autoOpen, undefined)
  runtime2.dispose()
})

async function passedThenLegacyDriftTower() {
  const { tower } = await createPlanTower({
    plan: { autoReview: { enabled: true, maxRounds: 1, timeoutMs: 5000, reviewerPreset: 'tower-reviewer', reviewerModel: 'review-route' } },
    scheduler: { enabled: true, autoMerge: false },
    review: { mode: 'off' },
    spawn: { models: { 'review-route': { provider: 'reviewer-provider', model: 'reviewer-model' } } },
  })
  await tower.plan({ missions: [{ title: 'Natural exhaustion', scope: ['src/a.js'], tasks: ['a'] }] })
  let runnerCalls = 0
  const passed = await runPlanReviewRound(tower, {
    now: Date.now(),
    runner: async () => {
      runnerCalls += 1
      return {
        reviewer: { agentId: 'natural-reviewer-1', name: 'natural-reviewer', preset: 'tower-reviewer', model: 'reviewer-model', modelAlias: 'review-route', route: { provider: 'reviewer-provider', model: 'reviewer-model' } },
        verdict: PASS,
      }
    },
  })
  assert.equal(passed.status, 'passed')
  assert.equal(passed.round, 1)
  // Legacy mission.update-style plan-bearing drift after the passed final round.
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.missions[0].context = 'legacy drift after the passed final round'
    state.missions[0].updatedAt += 1
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  return { tower, runnerCalls: () => runnerCalls }
}

test('R425 F326-9 passed review invalidated by digest drift at maxRounds writes exhausted with open humanRequest and Host runtime opens the detached dialog', async () => {
  const { tower, runnerCalls } = await passedThenLegacyDriftTower()
  // Natural exhaustion path in runPlanReviewRound: passed review + same-revision drift at maxRounds=1.
  const outcome = await runPlanReviewRound(tower, { now: Date.now() + 10, runner: async () => { throw new Error('no reviewer round should run for exhausted review') } })
  assert.equal(outcome.ran, false)
  assert.equal(outcome.status, 'exhausted')
  assert.equal(outcome.round, 1)
  assert.equal(runnerCalls(), 1)
  let state = await tower.load()
  assert.equal(state.plan.review.status, 'exhausted')
  assert.equal(state.plan.review.errorReason, 'rounds-exhausted')
  assert.equal(state.plan.review.round, 1)
  assert.equal(state.plan.review.questionId, PLAN_REVIEW_QUESTION_ID)
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(state.plan.review.humanRequest.id, 'prq-1-1')
  assert.equal(state.plan.review.humanRequest.questionId, PLAN_REVIEW_QUESTION_ID)
  assert.equal(state.plan.review.humanRequest.revision, 1)
  assert.equal(state.plan.review.humanRequest.round, 1)
  assert.deepEqual(state.plan.review.humanRequest.options, [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  assert.equal(state.plan.review.humanRequest.autoOpen, undefined)
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const uq = fakeUserQuestions()
  const runtime = createSchedulerRuntime(makeCtx({ agents: new Map([['agent-tower', owner]]), userQuestions: uq.service }), { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1, 'Host runtime opens the detached dialog for naturally exhausted review')
  assert.equal(uq.asks[0].questions[0].id, PLAN_REVIEW_QUESTION_ID)
  assert.deepEqual(uq.asks[0].questions[0].options.map((option) => option.label), [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  assert.match(uq.asks[0].questions[0].detail, /exhausted/i)
  state = await tower.load()
  assert.equal(state.plan.review.status, 'exhausted')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'opened')
  assert.equal(state.plan.review.humanRequest.status, 'open')
  uq.pending[0].resolve({ answers: [{ id: PLAN_REVIEW_QUESTION_ID, selected: [PLAN_REVIEW_OPTIONS.pass], custom: 'human accepts the drifted plan' }] })
  assert.equal(await waitFor(async () => (await tower.load()).plan.review.status === 'passed'), true)
  state = await tower.load()
  assert.equal(state.plan.review.passedBy, 'human')
  assert.equal(state.plan.review.humanRequest.status, 'answered')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'answered')
  runtime.dispose()
})

test('R425 F326-9 requestPlanReview exhaustion writes exhausted with open humanRequest and Host runtime opens the detached dialog', async () => {
  const { tower } = await passedThenLegacyDriftTower()
  await assert.rejects(() => requestPlanReview(tower, { expectedRevision: 1 }), (error) => error.code === 'plan-review-blocked' && error.details?.status === 'exhausted' && error.details?.round === 1)
  let state = await tower.load()
  assert.equal(state.plan.review.status, 'exhausted')
  assert.equal(state.plan.review.errorReason, 'rounds-exhausted')
  assert.equal(state.plan.review.round, 1)
  assert.equal(state.plan.review.questionId, PLAN_REVIEW_QUESTION_ID)
  assert.equal(state.plan.review.humanRequest.status, 'open')
  assert.equal(state.plan.review.humanRequest.id, 'prq-1-1')
  assert.equal(state.plan.review.humanRequest.questionId, PLAN_REVIEW_QUESTION_ID)
  assert.equal(state.plan.review.humanRequest.revision, 1)
  assert.equal(state.plan.review.humanRequest.round, 1)
  assert.deepEqual(state.plan.review.humanRequest.options, [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  assert.equal(state.plan.review.humanRequest.autoOpen, undefined)
  const owner = makeAgent('agent-tower', OWNER_ROUTE)
  const uq = fakeUserQuestions()
  const runtime = createSchedulerRuntime(makeCtx({ agents: new Map([['agent-tower', owner]]), userQuestions: uq.service }), { getHandlers: () => new Map() })
  runtime.attach(tower)
  await runtime.run(tower)
  assert.equal(uq.asks.length, 1, 'Host runtime opens the detached dialog for requestPlanReview exhaustion')
  assert.equal(uq.asks[0].questions[0].id, PLAN_REVIEW_QUESTION_ID)
  assert.deepEqual(uq.asks[0].questions[0].options.map((option) => option.label), [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise, PLAN_REVIEW_OPTIONS.reject])
  state = await tower.load()
  assert.equal(state.plan.review.status, 'exhausted')
  assert.equal(state.plan.review.humanRequest.autoOpen.state, 'opened')
  runtime.dispose()
})
