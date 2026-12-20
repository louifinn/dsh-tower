import './helpers/ptc-stub.mjs'
// #301: the preflight view must answer inside its own budget instead of being
// killed at the Host's 120 s call limit with nothing returned. These tests pin
// the partial shape, the phase that spent the budget, the plan:false escape
// hatch and the declared timeout that sits between the two limits.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { PREFLIGHT_BUDGET_MS, runPreflightView } from '../tools/views/preflight.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'
import { deadlineFor } from '../host/tool-deadline.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { observeActivity } from '../host/tool-observers.js'
import { mergeGateBlockers } from '../domain/gate.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-preflight-budget-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function makeCtx() {
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'subagents') {
        return {
          list: () => ['spawn'],
          startActivation: async () => ({ childId: 'child-1', result: Promise.resolve({ stopReason: 'completed', output: [] }) }),
          sendMessage: async () => {},
          listDescendants: async () => [],
          interrupt: () => {},
        }
      }
      if (name === 'agentPresets') return { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] }
      return undefined
    },
    emit() {},
    tools: { register: (definition) => (tools.set(definition.name, definition), () => {}), guard: () => () => {}, restrict() {} },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools }
}

const call = (tools, name, args) => tools.get(name).execute(args, { agent: { id: 'tower-agent' } })

const dependencyBlocker = { code: 'deps-unmerged', detail: 'M9 is completed' }
const gateWithBlocker = {
  ok: false,
  blockers: [dependencyBlocker],
  warnings: [],
  branchTip: 'abc123',
  baseTip: 'def456',
  changedFiles: ['src/a.js'],
  review: null,
  mission: { id: 'M1', deps: ['M9'] },
}
const stateWithDependency = { missions: [{ id: 'M9', status: 'completed', kind: 'build', deps: [] }, { id: 'M1', status: 'active', kind: 'build', deps: ['M9'] }] }

/**
 * @param {{ activity: () => Promise<any>, gate: () => Promise<any>, state?: () => Promise<any>, now?: () => number }} options
 */
function fakeDeps({ activity, gate, state, now }) {
  const tower = {
    evaluateGate: gate,
    load: state ?? (async () => ({ missions: [] })),
    archiveIndex: async () => ({ ok: true, missions: [] }),
  }
  return {
    openTower: async () => tower,
    observeActivity: activity,
    ...(now ? { now } : {}),
  }
}

afterEach(() => {
  mock.timers.reset()
  __testResetComponentRegistry()
})

test('#301/#339: a catalog that never answers still returns the gate verdict inside the budget', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const startedAt = Date.now()
  let gateInput = null
  let activityOptions = null
  let gateCalls = 0
  const resultPromise = runPreflightView(
    {},
    { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' },
    {},
    fakeDeps({
      activity: (...args) => {
        activityOptions = args[2]
        return new Promise(() => {})
      },
      gate: async (input) => {
        gateCalls += 1
        gateInput = input
        return gateWithBlocker
      },
      state: async () => stateWithDependency,
    }),
  )
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(PREFLIGHT_BUDGET_MS)
  const result = await resultPromise
  const wallMs = Date.now() - startedAt

  assert.equal(gateCalls, 1, 'the deterministic gate still runs after the activity read times out')
  assert.deepEqual(activityOptions.missions, ['M1'], 'preflight scopes the catalog observation to its mission')
  assert.deepEqual(gateInput.parentStatus, {}, 'an unobserved catalog proves no parent ok, so liveness is unknown')
  assert.equal(result.status, 'partial')
  assert.equal(result.partial, true)
  assert.equal(result.ok, false, 'a partial result is not clean')
  assert.equal(result.phase, 'activity')
  assert.equal(result.liveness, 'unproven')
  assert.deepEqual(
    result.blockers.map((blocker) => blocker.code),
    ['deps-unmerged'],
    'the deterministic blocker survives the activity timeout with its resolution',
  )
  assert.ok(Array.isArray(result.blockers[0].resolution) && result.blockers[0].resolution.length > 0)
  assert.ok(result.warnings.some((warning) => warning.code === 'liveness-unproven'), 'liveness is named unproven')
  assert.deepEqual(result.order.map((step) => step.missionId), ['M9'], 'the ordered plan is computed too')
  assert.equal(result.cycle, null)
  assert.deepEqual(
    result.unfinished.map((entry) => entry.check),
    ['activity'],
    'the phase that timed out is named; gate, state and plan finished in the verdict grace',
  )
  assert.match(result.unfinished[0].reason, /did not finish inside the 60000ms preflight budget/)
  assert.match(result.hint, /plan:false/)
  assert.match(result.hint, /not a clean verdict/)
  assert.equal(result.elapsedMs, PREFLIGHT_BUDGET_MS)
  assert.equal(result.deadlineMs, PREFLIGHT_BUDGET_MS)
  assert.ok(wallMs < 2000, `the test must not wait for a real 60 s timer (took ${wallMs}ms)`)
})

test('#339: an unobserved catalog turns a clean-looking mission into a real liveness blocker', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const roster = [
    { name: 'worker-m1', missionId: 'M1', agentId: 'agent-m1', parentSessionId: 'parent-m1', state: 'active' },
  ]
  const resultPromise = runPreflightView(
    {},
    { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' },
    {},
    fakeDeps({
      activity: () => new Promise(() => {}),
      gate: async (input) => {
        const blockers = mergeGateBlockers({
          mission: { id: 'M1', kind: 'build', status: 'completed', deps: [] },
          roster,
          branch: 'tower/m1',
          branchTip: 'abc123',
          review: null,
          config: { review: { mode: 'optional' } },
          activity: input.activity,
          parentStatus: input.parentStatus,
          inactiveStates: ['retired', 'failed', 'interrupted', 'missing', 'stale', 'inactive'],
        })
        return {
          ok: blockers.length === 0,
          blockers,
          warnings: [],
          branchTip: 'abc123',
          baseTip: 'def456',
          changedFiles: [],
          review: null,
          mission: { id: 'M1', deps: [] },
        }
      },
      state: async () => ({ missions: [{ id: 'M1', status: 'completed', kind: 'build', deps: [] }], roster }),
    }),
  )
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(PREFLIGHT_BUDGET_MS)
  const result = await resultPromise

  assert.equal(result.status, 'partial')
  assert.equal(result.liveness, 'unproven')
  assert.ok(
    result.blockers.some((blocker) => blocker.code === 'worker-status-unknown'),
    'the real merge-gate liveness rule refuses an unproven stopped worker',
  )
  assert.equal(result.ok, false, 'the timeout never looks like a clean gate')
  assert.ok(result.warnings.some((warning) => warning.code === 'liveness-unproven'))
})

test('#339: a partial activity observation still carries deterministic blockers and warnings', async () => {
  const parent = 'parent-hang'
  const gateInputs = []
  const partialObservation = {
    activity: {},
    parentStatus: { [parent]: 'unavailable: observe-timeout' },
    parentAuthoritative: { [parent]: false },
    catalog: { [parent]: { status: 'unavailable: observe-timeout', authoritative: false, descendants: null } },
    parents: 1,
    timedOut: 1,
    deadlineMs: 20000,
    budgetMs: 30000,
    unfinished: [{ parent, reason: 'deadline', elapsedMs: 20000 }],
    elapsedMs: 20000,
  }
  const result = await runPreflightView(
    {},
    { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' },
    {},
    fakeDeps({
      activity: async () => partialObservation,
      gate: async (input) => {
        gateInputs.push(input)
        return {
          ...gateWithBlocker,
          ok: false,
          blockers: [
            dependencyBlocker,
            { code: 'worker-status-unknown', detail: 'cannot prove worker-m1 is stopped: its parent catalog is unavailable' },
          ],
          warnings: [{ code: 'review-notes-open', missionId: 'M1', message: 'open review notes remain' }],
        }
      },
      state: async () => stateWithDependency,
    }),
  )

  assert.equal(gateInputs.length, 1, 'the gate ran on the observation that was available')
  assert.equal(gateInputs[0].parentStatus[parent], 'unavailable: observe-timeout')
  assert.equal(result.status, 'partial')
  assert.equal(result.partial, true)
  assert.equal(result.phase, 'activity')
  assert.equal(result.liveness, 'unproven')
  assert.deepEqual(result.blockers.map((blocker) => blocker.code), ['deps-unmerged', 'worker-status-unknown'])
  assert.ok(result.warnings.some((warning) => warning.code === 'liveness-unproven'))
  assert.ok(result.warnings.some((warning) => warning.code === 'review-notes-open'), 'gate warnings are kept')
  assert.ok(result.unfinished.some((row) => row.check === 'activity' && row.parent === parent))
  assert.ok(!result.unfinished.some((row) => row.check === 'gate'), 'the gate is not reported as skipped')
  assert.ok(result.order.some((step) => step.missionId === 'M9'), 'the dependency is ordered before the mission')
  assert.ok(result.order.some((step) => step.action === 'verify-worker-stopped'), 'the unknown worker has its own step')
})

/** A ctx whose catalog counts every parent it is asked about. */
function countingCatalogCtx(read) {
  const reads = []
  return {
    reads,
    get(name) {
      if (name !== 'subagents') return undefined
      return {
        listDescendants(parent) {
          reads.push(parent)
          return read(parent)
        },
      }
    },
  }
}

function scopedTower(roster) {
  const gateInputs = []
  return {
    gateInputs,
    async rosterView() {
      return { revision: 1, roster, missions: [] }
    },
    async evaluateGate(input) {
      gateInputs.push(input)
      return gateWithBlocker
    },
    async load() {
      return { revision: 1, roster, missions: stateWithDependency.missions, reviews: [] }
    },
    async archiveIndex() {
      return { ok: true, missions: [] }
    },
  }
}

test('#339: preflight reads only its mission live parent catalog, never an unrelated hanging parent', async () => {
  const roster = [
    { name: 'worker-m1', missionId: 'M1', agentId: 'agent-m1', parentSessionId: 'parent-m1', state: 'active' },
    { name: 'worker-m2', missionId: 'M2', agentId: 'agent-m2', parentSessionId: 'parent-hang', state: 'active' },
  ]
  const ctx = countingCatalogCtx((parent) => (parent === 'parent-hang' ? new Promise(() => {}) : Promise.resolve([])))
  const tower = scopedTower(roster)
  const started = Date.now()
  const result = await runPreflightView(ctx, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' }, {}, {
    openTower: async () => tower,
    observeActivity,
  })

  assert.deepEqual(ctx.reads, ['parent-m1'], 'only the parent of M1 live rows is requested')
  assert.ok(Date.now() - started < 2000, 'the hanging parent of another mission never delays preflight')
  assert.equal(result.status, 'complete', 'an answered empty catalog is complete evidence, not a timeout')
  assert.equal(result.partial, undefined)
  assert.equal(result.liveness, undefined)
  assert.equal(tower.gateInputs[0].parentStatus['parent-m1'], 'ok')
  assert.equal(tower.gateInputs[0].parentStatus['parent-hang'], undefined)
  assert.deepEqual(result.blockers.map((blocker) => blocker.code), ['deps-unmerged'])
})

test('#339: a mission with no live roster rows finishes without reading any parent catalog', async () => {
  const roster = [
    { name: 'worker-m1', missionId: 'M1', agentId: 'agent-m1', parentSessionId: 'parent-m1', state: 'retired' },
    { name: 'worker-m2', missionId: 'M2', agentId: 'agent-m2', parentSessionId: 'parent-hang', state: 'active' },
  ]
  const ctx = countingCatalogCtx(() => new Promise(() => {}))
  const tower = scopedTower(roster)
  const started = Date.now()
  const result = await runPreflightView(ctx, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' }, {}, {
    openTower: async () => tower,
    observeActivity,
  })

  assert.deepEqual(ctx.reads, [], 'no catalog is read when the mission has no live roster rows')
  assert.ok(Date.now() - started < 2000)
  assert.equal(result.status, 'complete')
  assert.equal(result.partial, undefined)
  assert.deepEqual(tower.gateInputs[0].parentStatus, {})
  assert.deepEqual(result.blockers.map((blocker) => blocker.code), ['deps-unmerged'])
})

test('#301: a slow check that finishes keeps its verdict and names only the checks it skipped', async () => {
  let now = 1_000_000
  const result = await runPreflightView(
    {},
    { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' },
    {},
    fakeDeps({
      now: () => now,
      activity: async () => ({ activity: {}, parentStatus: {} }),
      gate: async () => {
        now += PREFLIGHT_BUDGET_MS + 1000
        return gateWithBlocker
      },
      state: async () => {
        throw new Error('state must not run after the gate spent the budget')
      },
    }),
  )

  assert.equal(result.status, 'partial')
  assert.equal(result.phase, 'gate')
  assert.equal(result.ok, false)
  assert.deepEqual(result.blockers, [dependencyBlocker], 'the finished gate keeps its real blocker')
  assert.equal(result.branchTip, 'abc123')
  assert.deepEqual(result.unfinished.map((entry) => entry.check), ['state', 'plan'])
  assert.equal(result.elapsedMs, PREFLIGHT_BUDGET_MS + 1000)
})

test('#301: plan:false skips the resolution plan and keeps the gate blockers', async () => {
  const deps = fakeDeps({
    activity: async () => ({ activity: {}, parentStatus: {} }),
    gate: async () => gateWithBlocker,
    state: async () => stateWithDependency,
  })
  const skipped = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1', plan: false }, {}, deps)

  assert.equal(skipped.status, 'complete')
  assert.equal(skipped.ok, false)
  assert.deepEqual(skipped.order, [])
  assert.equal(skipped.cycle, null)
  assert.equal(skipped.blockers.length, 1)
  assert.equal(skipped.blockers[0].resolution, undefined, 'plan:false omits the ordered steps')
  assert.match(skipped.hint, /resolution omitted by plan:false/)

  const planned = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' }, {}, deps)
  assert.equal(planned.status, 'complete')
  assert.ok(Array.isArray(planned.blockers[0].resolution) && planned.blockers[0].resolution.length > 0)
  assert.deepEqual(
    planned.order.map((step) => step.missionId),
    ['M9'],
    'the dependency merge is ordered before the remaining steps',
  )
  assert.equal(planned.hint, undefined, 'a plan that ran has nothing to skip')
})

test('#301: a healthy fast preflight still returns the complete ordered result', async () => {
  const result = await runPreflightView(
    {},
    { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' },
    {},
    fakeDeps({
      activity: async () => ({ activity: {}, parentStatus: {} }),
      gate: async () => gateWithBlocker,
      state: async () => stateWithDependency,
    }),
  )

  assert.equal(result.status, 'complete')
  assert.equal(result.ok, false)
  assert.equal(result.partial, undefined)
  assert.deepEqual(
    result.blockers.map((blocker) => blocker.code),
    ['deps-unmerged'],
  )
  assert.ok(Array.isArray(result.blockers[0].resolution))
  assert.equal(result.order[0].action, 'merge-dependency')
  assert.equal(result.order[0].missionId, 'M9')
})

test('#301: the declared tower_inspect timeout sits between the budget and the Host limit', () => {
  const declared = deadlineFor('tower_inspect')
  assert.equal(declared.timeoutMs, 90000)
  assert.ok(declared.budgetMs >= PREFLIGHT_BUDGET_MS, 'the declaration outlasts the internal budget')
  assert.ok(declared.timeoutMs < 120000, 'the declaration stays below the Host call limit')
  assert.ok(declared.timeoutMs - declared.budgetMs < 60000, 'the preflight declaration uses a shorter slack')
})

test('#301: the public tower_inspect input accepts plan:false and the view honours it', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Budgeted', scope: ['src/**'] }] })
    const missionId = planned.missions[0].id

    const skipped = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'preflight', missionId, plan: false })
    assert.equal(skipped.view, 'preflight')
    assert.equal(skipped.status, 'complete')
    assert.deepEqual(skipped.order, [])
    for (const blocker of skipped.blockers) {
      assert.equal(blocker.resolution, undefined, 'plan:false returns the gate blockers without steps')
    }

    const plannedResult = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'preflight', missionId })
    assert.equal(plannedResult.status, 'complete')
    for (const blocker of plannedResult.blockers) {
      assert.ok(Array.isArray(blocker.resolution), 'the default plan:true still resolves every blocker')
    }
  } finally {
    removeTemp(root)
  }
})
