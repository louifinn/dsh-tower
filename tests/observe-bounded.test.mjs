import './helpers/ptc-stub.mjs'
// #239: every catalog observation is bounded and every partial read is named.
//
// One never-answering parent catalog used to be able to hold a tool before its
// first state write. The bounded reader (`host/tool-observers.js`) gives the
// whole observation a deadline, names the parents it could not read, and each
// call site reports that partial observation instead of looking complete.
//
// Run with: node --test tests/observe-bounded.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { withCallContext } from '../adapters/call-context.js'
import { observeTimeoutError } from '../app/spawn-prechecks.js'
import { spawnObservationMs } from '../host/tool-deadline.js'
import {
  beginObservationTick,
  catalogObservationCheck,
  noteObservationSkip,
  observationSummary,
  observationTickStatus,
  observeActivity,
  observeCatalog,
  recordObservationTick,
} from '../host/tool-observers.js'
import { registerMergeTool } from '../tools/merge.js'
import { registerRebaseTool } from '../tools/rebase.js'
import { registerSendTool } from '../tools/send.js'
import { registerTeardownTool } from '../tools/teardown.js'
import { runDoctorView } from '../tools/views/doctor.js'
import { runPreflightView } from '../tools/views/preflight.js'
import { runRosterView } from '../tools/views/roster.js'
import { runStatusView } from '../tools/views/status.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'

const NEVER = () => new Promise(() => {})

/** A tower whose roster holds exactly the parent ids a test observes. */
function catalogTower(parents) {
  return {
    async rosterView() {
      return { revision: 1, missions: [], roster: parents.map((parent) => ({ parentSessionId: parent, state: 'running' })) }
    },
  }
}

function hangingCtx() {
  const reads = []
  return {
    reads,
    get(name) {
      if (name !== 'subagents') return undefined
      return {
        listDescendants(parent) {
          reads.push(parent)
          return NEVER()
        },
      }
    },
  }
}

function fakeCtx(listDescendants) {
  return { get: (name) => (name === 'subagents' ? { listDescendants } : undefined) }
}

test('#239 observeCatalog names a never-answering parent and returns inside the whole-run deadline', async () => {
  const tower = catalogTower(['parent-a'])
  const started = Date.now()
  const observed = await observeCatalog(hangingCtx(), tower, {
    parents: ['parent-a'],
    deadlineMs: 150,
    perParentMs: 80,
  })
  const wall = Date.now() - started
  assert.ok(wall < 2000, `returned in ${wall}ms, not merely eventually`)
  assert.equal(observed.parents, 1)
  assert.equal(observed.timedOut, 1)
  assert.equal(observed.entries['parent-a'].status, 'unavailable: observe-timeout')
  assert.equal(observed.entries['parent-a'].authoritative, false)
  assert.deepEqual(
    observed.unfinished.map((row) => [row.parent, row.reason]),
    [['parent-a', 'deadline']],
    'the unfinished row names the parent and the reason',
  )
  assert.ok(observed.elapsedMs >= 50 && observed.elapsedMs < 2000)
})

test('#239 observeCatalog keeps a slow-but-answering parent complete (just under perParentMs)', async () => {
  const observed = await observeCatalog(fakeCtx(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60))
    return [{ id: 'child-a', activity: 'running' }]
  }), catalogTower(['parent-a']), { parents: ['parent-a'], deadlineMs: 500, perParentMs: 200 })
  assert.deepEqual(observed.unfinished, [], 'an answered parent is not unfinished, however slow')
  assert.equal(observed.entries['parent-a'].status, 'ok')
  assert.equal(observed.entries['parent-a'].authoritative, true)
  assert.equal(observed.entries['parent-a'].activity['child-a'], 'running')
})

test('#239 observeCatalog cancels promptly and names an aborted signal', async () => {
  const ctx = hangingCtx()
  const controller = new AbortController()
  controller.abort(new Error('caller gone'))
  const observed = await observeCatalog(ctx, catalogTower(['parent-a']), {
    parents: ['parent-a'],
    signal: controller.signal,
    deadlineMs: 500,
    perParentMs: 200,
  })
  assert.equal(ctx.reads.length, 0, 'nothing was read after cancellation')
  assert.equal(observed.entries['parent-a'].status, 'unavailable: observation cancelled')
  assert.deepEqual(observed.unfinished.map((row) => row.reason), ['aborted'])
})

test('#239 observeCatalog with two parents names only the hanging one and keeps the good rows', async () => {
  const ctx = fakeCtx((parent) => {
    if (parent === 'parent-hang') return NEVER()
    return Promise.resolve([{ id: 'child-ok', activity: 'running' }])
  })
  const observed = await observeCatalog(ctx, catalogTower(['parent-ok', 'parent-hang']), {
    parents: ['parent-ok', 'parent-hang'],
    deadlineMs: 200,
    perParentMs: 100,
  })
  assert.equal(observed.entries['parent-ok'].status, 'ok')
  assert.equal(observed.entries['parent-ok'].activity['child-ok'], 'running')
  assert.deepEqual(observed.unfinished.map((row) => row.parent), ['parent-hang'])
  assert.equal(observed.timedOut, 1)
})

test('#239 observeActivity keeps the legacy maps and deadlines while adding unfinished', async () => {
  const observed = await observeActivity(
    fakeCtx(async () => [{ id: 'child-a', activity: 'running' }]),
    catalogTower(['parent-a']),
    { parents: ['parent-a'], deadlineMs: 150 },
  )
  assert.equal(observed.activity['child-a'], 'running')
  assert.equal(observed.parentStatus['parent-a'], 'ok')
  assert.equal(observed.parentAuthoritative['parent-a'], true)
  assert.equal(observed.catalog['parent-a'].descendants, 1)
  assert.equal(observed.deadlineMs, 150, 'the legacy deadlineMs term stays the per-parent budget')
  assert.equal(observed.timedOut, 0)
  assert.deepEqual(observed.unfinished, [])
})

test('#239 observeActivity honours an explicit whole-run budgetMs for tests', async () => {
  const started = Date.now()
  const observed = await observeActivity(hangingCtx(), catalogTower(['parent-a']), {
    parents: ['parent-a'],
    deadlineMs: 80,
    budgetMs: 150,
  })
  assert.ok(Date.now() - started < 2000)
  assert.equal(observed.budgetMs, 150)
  assert.equal(observed.unfinished[0].parent, 'parent-a')
})

test('#316 observeActivity bounds one read by an explicit perParentMs, not the reader default', async () => {
  const started = Date.now()
  const observed = await observeActivity(hangingCtx(), catalogTower(['parent-a']), {
    parents: ['parent-a'],
    perParentMs: 60,
    budgetMs: 150,
  })
  const wall = Date.now() - started
  assert.ok(wall < 2000, `returned in ${wall}ms, not the reader's 20000ms per-parent default`)
  assert.equal(observed.perParentMs, 60, 'the forwarded per-parent bound is the one the read used')
  assert.equal(observed.deadlineMs, 60, 'the legacy deadlineMs term reports the per-parent bound')
  assert.equal(observed.budgetMs, 150, 'the whole-run budget stays the caller\'s')
  assert.equal(observed.timedOut, 1)
  assert.deepEqual(
    observed.unfinished.map((row) => [row.parent, row.reason]),
    [['parent-a', 'deadline']],
  )
})

test('#316 the spawn tool\'s own read inherits the configured pre-flight budget', async () => {
  const tower = { ...catalogTower(['parent-a']), config: { spawn: { preflightTimeoutMs: 400 } } }
  const started = Date.now()
  const observed = await withCallContext({ tool: 'tower_spawn' }, () =>
    observeActivity(hangingCtx(), tower, { parents: ['parent-a'] }),
  )
  const wall = Date.now() - started
  assert.ok(wall < 3000, `returned in ${wall}ms, not the reader's 20000ms per-parent default`)
  assert.equal(observed.perParentMs, 400, 'the ambient tower_spawn frame derived the share')
  assert.equal(observed.budgetMs, 400)
  assert.equal(observed.timedOut, 1)
})

test('#316 spawnObservationMs keeps one headroom term inside the pre-flight budget', () => {
  assert.equal(
    spawnObservationMs({ spawn: { preflightTimeoutMs: 180000 } }),
    120000,
    'the default budget leaves the deadline-table headroom for the phases after the read',
  )
  assert.equal(spawnObservationMs(undefined), 120000, 'no config means the schema default budget')
  assert.equal(
    spawnObservationMs({ spawn: { preflightTimeoutMs: 60000 } }),
    20000,
    'a budget at the headroom keeps the documented per-parent window',
  )
  assert.equal(spawnObservationMs({ spawn: { preflightTimeoutMs: 400 } }), 400, 'a test-sized budget stays test-sized')
  assert.equal(
    spawnObservationMs({ spawn: { preflightTimeoutMs: 900000 } }),
    540000,
    'the config cap applies before the share is taken',
  )
})

test('#316 the observe-timeout refusal names the pre-flight budget and the knob', () => {
  const error = observeTimeoutError(
    { timedOut: 1, parents: 1, deadlineMs: 120000, unfinished: [{ parent: 'parent-a', reason: 'deadline' }] },
    180000,
  )
  assert.equal(error.code, 'spawn-unavailable')
  assert.match(error.message, /subagent catalog read for 1 parent session\(s\)/)
  assert.match(error.message, /spawn preflight budget/)
  assert.match(error.message, /spawn\.preflightTimeoutMs = 180000ms/)
  assert.match(error.message, /phase observe/)
  assert.match(error.message, /subagents\.listDescendants/)
  assert.match(error.message, /bounded to 120000ms/, 'the window the read actually got is named')
  assert.match(error.message, /retry the spawn/)
  assert.match(error.message, /raise spawn\.preflightTimeoutMs/)
  assert.equal(error.details.budgetMs, 180000)
  assert.equal(error.details.reason, 'observe-timeout')
  assert.equal(error.details.observation.unfinished[0].parent, 'parent-a')
})

test('#239 observationSummary is null only when every parent answered', async () => {
  assert.equal(observationSummary({ unfinished: [] }), null)
  const summary = observationSummary({ unfinished: [{ parent: 'p', reason: 'deadline', elapsedMs: 4 }], elapsedMs: 4, budgetMs: 150 })
  assert.equal(summary.deadlineMs, 150)
  assert.equal(summary.unfinished[0].parent, 'p')
})

test('#239 roster view reports a partial observation instead of waiting', async () => {
  const entry = {
    name: 'worker-m1',
    role: 'worker',
    missionId: 'M1',
    agentId: 'agent-a',
    parentSessionId: 'parent-a',
    state: 'running',
    spawnedAt: Date.now(),
  }
  const tower = {
    root: 'X:/repo',
    paths: { activity: 'X:/repo/.dsh-tower/activity.jsonl' },
    config: { spawn: { staleMs: 0 } },
    deps: { store: { readActivityTail: async () => [] } },
    async rosterView() {
      return { revision: 1, missions: [], roster: [entry] }
    },
    async load() {
      return { revision: 1, roster: [entry], attempts: [], missions: [] }
    },
  }
  const ctx = hangingCtx()
  const deps = {
    openTower: async () => tower,
    observeActivity: (c, t, options) => observeActivity(c, t, { ...options, deadlineMs: 80, budgetMs: 150 }),
  }
  const started = Date.now()
  const view = await runRosterView(ctx, { [RESOLVED_REPO_ROOT]: 'X:/repo' }, { agent: { id: 'tower-agent' } }, deps)
  assert.ok(Date.now() - started < 2000)
  assert.equal(view.observation.unfinished[0].parent, 'parent-a')
  assert.equal(view.parentStatus['parent-a'], 'unavailable: observe-timeout')
})

test('#239 status single-agent and includeGate report a partial observation', async () => {
  const entry = {
    name: 'worker-m1',
    role: 'worker',
    missionId: 'M1',
    agentId: 'agent-a',
    parentSessionId: 'parent-a',
    state: 'running',
  }
  const mission = { id: 'M1', status: 'active', title: 't', kind: 'build' }
  const tower = {
    root: 'X:/repo',
    commonDir: 'X:/repo/.git',
    paths: { state: 'X:/repo/.dsh-tower/state.json', activity: 'X:/repo/.dsh-tower/activity.jsonl' },
    config: { spawn: { staleMs: 0 } },
    deps: { store: { readActivityTail: async () => [] } },
    async currentHeadView() { return { head: 'abc', branch: 'main' } },
    boardFile() { return 'MISSIONS.md' },
    async load() { return { revision: 1, roster: [entry], missions: [mission], attempts: [] } },
    async rosterView() { return { revision: 1, missions: [], roster: [entry] } },
    async archiveIndex() { return { ok: true, missions: [] } },
    async status() { return { missions: [mission] } },
    async evaluateGate() { return { ok: true, blockers: [] } },
  }
  const deps = {
    openTower: async () => tower,
    observeActivity: (c, t, options) => observeActivity(c, t, { ...options, deadlineMs: 80, budgetMs: 150 }),
    componentReport: async () => ({ enabled: [], disabled: [] }),
    spawnBackoffView: () => ({}),
    spawnQueueView: () => ({}),
  }
  const exec = { agent: { id: 'tower-agent' } }
  const agent = await runStatusView(hangingCtx(), { [RESOLVED_REPO_ROOT]: 'X:/repo', agent: 'worker-m1' }, exec, deps)
  assert.equal(agent.observation.unfinished[0].parent, 'parent-a')

  const started = Date.now()
  const page = await runStatusView(hangingCtx(), { [RESOLVED_REPO_ROOT]: 'X:/repo', includeGate: true }, exec, deps)
  assert.ok(Date.now() - started < 2000)
  assert.equal(page.observation.unfinished[0].parent, 'parent-a')
  assert.equal(page.missions.length, 1)
  assert.equal(page.missions[0].gate.ok, true)
})

/** Capture the tool spec a register* function defines. */
function captureTool(register, deps, ctx = {}) {
  let spec
  register(ctx, { ...deps, define: (_ctx, defined) => { spec = defined } })
  assert.ok(spec, 'the tool was registered')
  return spec
}

const partialObservation = (parent = 'parent-a') => ({
  activity: {},
  parentStatus: { [parent]: 'unavailable: observe-timeout' },
  parentAuthoritative: { [parent]: false },
  catalog: { [parent]: { status: 'unavailable: observe-timeout', authoritative: false, descendants: null } },
  parents: 1,
  timedOut: 1,
  deadlineMs: 20000,
  budgetMs: 30000,
  unfinished: [{ parent, reason: 'deadline', elapsedMs: 100 }],
  elapsedMs: 100,
})

test('#239 merge/rebase/teardown return and land their write with a hanging catalog', async () => {
  const exec = { agent: { id: 'tower-agent' }, signal: undefined }
  const ctx = hangingCtx()
  const quick = (c, t, options) => observeActivity(c, t, { ...options, deadlineMs: 80, budgetMs: 150 })
  const calls = []

  const observedRow = { missionId: 'M1', parentSessionId: 'parent-a', state: 'running' }
  const withRoster = (tower) => ({
    ...tower,
    rosterView: async () => ({ revision: 1, roster: [observedRow], missions: [] }),
  })

  const mergeTower = withRoster({ merge: async (input) => { calls.push(['merge', input]); return { merged: 'abc123', ok: true } } })
  const merge = captureTool(registerMergeTool, {
    openTower: async () => mergeTower,
    actorFor: async () => ({ role: 'tower', name: 'tower' }),
    requireTowerActor: () => {},
    observeActivity: quick,
  }, ctx)
  const merged = await merge.execute({ [RESOLVED_REPO_ROOT]: 'X:/repo', missionId: 'M1' }, exec)
  assert.equal(merged.merged, 'abc123')
  assert.equal(merged.observation.unfinished[0].parent, 'parent-a')
  assert.equal(calls.length, 1, 'the merge write still ran')

  const rebaseTower = withRoster({ rebase: async (input) => { calls.push(['rebase', input]); return { rebased: true } } })
  const rebase = captureTool(registerRebaseTool, {
    openTower: async () => rebaseTower,
    actorFor: async () => ({ role: 'tower', name: 'tower' }),
    requireTowerActor: () => {},
    observeActivity: quick,
  }, ctx)
  const rebased = await rebase.execute({ [RESOLVED_REPO_ROOT]: 'X:/repo', missionId: 'M1' }, exec)
  assert.equal(rebased.rebased, true)
  assert.equal(rebased.observation.unfinished[0].parent, 'parent-a')

  const teardownTower = withRoster({
    load: async () => ({ missions: [{ id: 'M1', worktree: { path: 'X:/repo/.worktrees/M1' } }] }),
    teardown: async (input) => { calls.push(['teardown', input]); return { removed: [], kept: [] } },
  })
  const teardown = captureTool(registerTeardownTool, {
    openTower: async () => teardownTower,
    actorFor: async () => ({ role: 'tower', name: 'tower' }),
    requireTowerActor: () => {},
    observeActivity: quick,
  }, ctx)
  const torn = await teardown.execute({ [RESOLVED_REPO_ROOT]: 'X:/repo' }, exec)
  assert.equal(torn.observation.unfinished[0].parent, 'parent-a')
  assert.deepEqual(torn.removed, [], 'the summary shape is preserved and the observation rides on top')
  assert.equal(calls.length, 3)
})

test('#239 send returns a partial observation and still records its delivery', async () => {
  const entry = {
    name: 'worker-m1',
    role: 'worker',
    missionId: 'M1',
    agentId: 'agent-a',
    parentSessionId: 'parent-a',
    state: 'running',
  }
  const deliveries = []
  const tower = {
    config: { send: {} },
    async rosterView() {
      return { revision: 1, missions: [], roster: [entry] }
    },
    async recordMessage() {
      return { id: 'msg-1', from: 'tower', to: 'worker-m1', subject: 's', body: 'b' }
    },
    async appendActivity() {},
    async recordDelivery(_id, results) {
      deliveries.push(...results)
    },
  }
  const send = captureTool(registerSendTool, {
    openTower: async () => tower,
    actorFor: async () => ({ role: 'tower', name: 'tower', agentId: 'tower-agent' }),
    checkSendRate: () => {},
    observeActivity: (c, t, options) => observeActivity(c, t, { ...options, deadlineMs: 80, budgetMs: 150 }),
  }, hangingCtx())
  const started = Date.now()
  const result = await send.execute({ [RESOLVED_REPO_ROOT]: 'X:/repo', to: 'worker-m1', subject: 's', body: 'b' }, {
    agent: { id: 'tower-agent' },
    signal: undefined,
  })
  assert.ok(Date.now() - started < 2000)
  assert.equal(result.observation.unfinished[0].parent, 'parent-a')
  assert.equal(deliveries.length, 1, 'the delivery receipt state write still ran')
  assert.match(deliveries[0].reason, /activity is unknown/)
})

test('#239/#339 preflight answers partial with the unread parent named and still carries the gate verdict', async () => {
  const ctx = hangingCtx()
  let gateInput = null
  const deps = {
    openTower: async () => ({
      evaluateGate: async (input) => {
        gateInput = input
        return {
          ok: false,
          blockers: [{ code: 'worker-status-unknown', detail: 'cannot prove agent worker-m1 is stopped: its parent catalog is unavailable' }],
          warnings: [],
          branchTip: null,
          baseTip: null,
          changedFiles: [],
          review: null,
        }
      },
      load: async () => ({ missions: [] }),
      archiveIndex: async () => ({ ok: true, missions: [] }),
    }),
    observeActivity: async () => partialObservation(),
    now: () => Date.now(),
  }
  const started = Date.now()
  const view = await runPreflightView(ctx, { [RESOLVED_REPO_ROOT]: 'X:/repo', missionId: 'M1' }, {}, deps)
  assert.ok(Date.now() - started < 2000)
  assert.equal(view.status, 'partial')
  assert.equal(view.partial, true)
  assert.equal(view.phase, 'activity')
  assert.equal(view.deadlineMs, 60000)
  assert.equal(view.liveness, 'unproven')
  assert.equal(view.blockers[0].code, 'worker-status-unknown', 'the deterministic gate verdict is filled in')
  assert.equal(gateInput.parentStatus['parent-a'], 'unavailable: observe-timeout')
  assert.ok(view.warnings.some((warning) => warning.code === 'liveness-unproven'))
  assert.ok(view.unfinished.some((row) => row.parent === 'parent-a' && row.check === 'activity'), 'the parent is named')
  assert.ok(!view.unfinished.some((row) => row.check === 'gate'), 'the gate ran on the partial observation')
})

test('#239 spawn precheck details carry the unfinished parent', () => {
  const error = observeTimeoutError({ timedOut: 1, parents: 1, deadlineMs: 20000, unfinished: [{ parent: 'parent-a', reason: 'deadline' }] })
  assert.equal(error.code, 'spawn-unavailable')
  assert.equal(error.details.reason, 'observe-timeout')
  assert.equal(error.details.observation.unfinished[0].parent, 'parent-a')
})

test('#239 watchdog counters keep skip/hung facts and the doctor row stays warn-only', () => {
  const before = observationTickStatus().counters
  noteObservationSkip()
  beginObservationTick()
  recordObservationTick({ skipped: 'observe-timeout', timedOut: 1, unfinished: 1, parents: 2, durationMs: 25 })
  const status = observationTickStatus()
  assert.ok(status.counters.skipped > before.skipped, 'a refused beat is counted')
  assert.ok(status.counters.hung >= 1, 'a timed-out pass is counted as hung')
  const check = catalogObservationCheck(status)
  assert.equal(check.id, 'catalog-observations')
  assert.equal(check.status, 'warn')
  assert.match(check.detail, /skipped/)
  const clean = catalogObservationCheck({ counters: { started: 1, completed: 1, skipped: 0, hung: 0 } })
  assert.equal(clean.status, 'pass')
  assert.ok(!['fail'].includes(check.status), 'the row never fails health')
  // The next ordinary tick runs and updates only the last-tick facts.
  beginObservationTick()
  recordObservationTick({ parents: 1, durationMs: 5 })
  assert.equal(observationTickStatus().last.parents, 1)
})

test('#239 doctor includes the warn-only catalog-observations row', async () => {
  const tower = {
    async load() {
      return { revision: 1, roster: [], attempts: [], missions: [], reviews: [] }
    },
  }
  const deps = {
    openTower: async () => tower,
    runDoctor: async () => ({ ok: true, checks: [{ id: 'state', status: 'pass', detail: 'ok' }] }),
    createTower: () => tower,
    resolveRepo: async () => 'X:/repo',
    runtimeConfig: () => ({}),
    resolveTowerConfig: () => ({}),
    isConfigResolutionError: () => false,
  }
  const report = await runDoctorView({}, { [RESOLVED_REPO_ROOT]: 'X:/repo' }, { agent: { id: 'tower-agent' } }, deps)
  const row = report.checks.find((check) => check.id === 'catalog-observations')
  assert.ok(row, 'the row is present')
  assert.notEqual(row.status, 'fail')
})

test('#239 the doctor row follows one repository and a clean pass clears it', () => {
  // One repository's hang must not become another's warning, and recovery is the
  // next completed pass for that repository, not a process restart.
  recordObservationTick({ skipped: 'observe-timeout', timedOut: 1, unfinished: 1, parents: 2, durationMs: 40, repos: 1 }, 'X:/one')
  recordObservationTick({ parents: 1, durationMs: 7, repos: 1, skipped: 'ok' }, 'X:/two')
  const one = catalogObservationCheck(observationTickStatus('X:/one'))
  const two = catalogObservationCheck(observationTickStatus('X:/two'))
  assert.equal(one.status, 'warn')
  assert.match(one.detail, /for this repository/)
  assert.equal(two.status, 'pass', 'the healthy repository never inherits the other pass')
  recordObservationTick({ parents: 3, durationMs: 9, repos: 1, skipped: 'ok' }, 'X:/one')
  const recovered = catalogObservationCheck(observationTickStatus('X:/one'))
  assert.equal(recovered.status, 'pass')
  assert.match(recovered.detail, /1 skipped, 1 hung for this repository/)
  assert.match(recovered.detail, /the last completed pass was clean/)
})

test('#239 a refused beat belongs to no repository and warns none of them', () => {
  recordObservationTick({ parents: 1, durationMs: 5, repos: 1, skipped: 'ok' }, 'X:/three')
  noteObservationSkip()
  const status = observationTickStatus('X:/three')
  assert.equal(status.counters.skipped, 0, 'the latch skip is process-wide, not repository-owned')
  assert.equal(catalogObservationCheck(status).status, 'pass')
})

test('#239 an unscoped read still reports the process-wide record', () => {
  const before = observationTickStatus().counters.completed
  recordObservationTick({ parents: 1, durationMs: 3 })
  assert.ok(observationTickStatus().counters.completed > before)
  assert.equal(observationTickStatus('X:/never-seen').last, null)
  assert.equal(catalogObservationCheck(observationTickStatus('X:/never-seen')).status, 'pass')
})

test('#239 observeCatalog hits the whole-run deadline before a per-parent deadline', async () => {
  // N270.1: with a per-parent bound that would never fire, only the whole-run
  // budget can end the pass; the unfinished reason must name that budget.
  const started = Date.now()
  const observed = await observeCatalog(hangingCtx(), catalogTower(['parent-a']), {
    parents: ['parent-a'],
    deadlineMs: 120,
    perParentMs: 5000,
  })
  const wall = Date.now() - started
  assert.ok(wall < 2000, `returned in ${wall}ms`)
  assert.deepEqual(observed.unfinished.map((row) => [row.parent, row.reason]), [['parent-a', 'deadline']])
})

test('#239 the doctor row reads the record the watchdog files for tower.root', async () => {
  // N270.2: drive the real view so reverting the tower.root wiring (or the
  // per-repo record) fails here instead of staying green.
  recordObservationTick(
    { parents: 2, durationMs: 12, repos: 1, skipped: 'observe-timeout', timedOut: 1, unfinished: 1 },
    'X:/wired',
  )
  const tower = {
    root: 'X:/wired',
    async load() {
      return { revision: 1, roster: [], attempts: [], missions: [], reviews: [] }
    },
  }
  const deps = {
    openTower: async () => tower,
    runDoctor: async () => ({ ok: true, checks: [{ id: 'state', status: 'pass', detail: 'ok' }] }),
    createTower: () => tower,
    resolveRepo: async () => 'X:/wired',
    runtimeConfig: () => ({}),
    resolveTowerConfig: () => ({}),
    isConfigResolutionError: () => false,
  }
  const degraded = await runDoctorView({}, { [RESOLVED_REPO_ROOT]: 'X:/wired' }, { agent: { id: 'tower-agent' } }, deps)
  const row = degraded.checks.find((check) => check.id === 'catalog-observations')
  assert.equal(row.status, 'warn', 'the repository record the watchdog filed decides the row')
  assert.match(row.detail, /for this repository/)
  recordObservationTick({ parents: 1, durationMs: 4, repos: 1, skipped: 'ok' }, 'X:/wired')
  const recovered = await runDoctorView({}, { [RESOLVED_REPO_ROOT]: 'X:/wired' }, { agent: { id: 'tower-agent' } }, deps)
  assert.equal(recovered.checks.find((check) => check.id === 'catalog-observations').status, 'pass')
})

test('#239 a refused beat is visible as process-wide detail, not as a verdict', () => {
  recordObservationTick({ parents: 1, durationMs: 5, repos: 1, skipped: 'ok' }, 'X:/four')
  noteObservationSkip()
  const status = observationTickStatus('X:/four')
  assert.equal(status.counters.skipped, 0, 'the beat is not attributed to the repository')
  assert.ok(status.global.skipped > 0, 'but it is counted where an operator can read it')
  const check = catalogObservationCheck(status)
  assert.equal(check.status, 'pass')
  assert.match(check.detail, /process-wide \d+ skipped/)
})
