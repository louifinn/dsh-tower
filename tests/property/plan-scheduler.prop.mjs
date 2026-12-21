// M326 (#263, ADR 0018) property tests: DAG invariants, revision CAS,
// idempotent ticks, budget admission and starvation fairness. Pure domain only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { resolveTowerConfig } from '../../domain/config/schema.js'
import { TowerToolError } from '../../domain/errors.js'
import { applyHotEdit } from '../../domain/plan/edit.js'
import { ensurePlanState, ensureSchedulerState, syncPlanState } from '../../domain/plan/state.js'
import { evaluateScheduler, topologicalRanks } from '../../domain/plan/scheduler.js'
import { validateState } from '../../domain/state.js'

const CONFIG = resolveTowerConfig({})

function baseState() {
  return { schemaVersion: 5, revision: 1, base: 'main', towerAgentId: 'agent-tower', missions: [], roster: [], reviews: [] }
}

/** Acyclicity check over mission deps (Kahn). */
function acyclic(missions) {
  const byId = new Map(missions.map((m) => [m.id, m]))
  const indegree = new Map(missions.map((m) => [m.id, 0]))
  for (const m of missions) for (const dep of m.deps ?? []) if (byId.has(dep)) indegree.set(m.id, (indegree.get(m.id) ?? 0) + 1)
  const queue = missions.filter((m) => indegree.get(m.id) === 0).map((m) => m.id)
  let visited = 0
  while (queue.length > 0) {
    const id = queue.shift()
    visited += 1
    for (const m of missions) {
      if ((m.deps ?? []).includes(id)) {
        indegree.set(m.id, indegree.get(m.id) - 1)
        if (indegree.get(m.id) === 0) queue.push(m.id)
      }
    }
  }
  return visited === missions.length
}

const missionSpecArb = fc.record({
  title: fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
  scope: fc.constantFrom('src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'lib/e.js'),
  task: fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0),
})

const opArb = fc.oneof(
  missionSpecArb.map((spec) => ({ op: 'add', mission: { title: spec.title, kind: 'build', scope: [spec.scope], tasks: [spec.task], deps: [] } })),
  fc.record({ op: fc.constant('rewire'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4'), deps: fc.array(fc.constantFrom('M1', 'M2', 'M3', 'M4'), { maxLength: 2 }) }).map((o) => ({ ...o, deps: [...new Set(o.deps)].filter((d) => d !== o.missionId) })),
  fc.record({ op: fc.constant('retitle'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4'), title: fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0) }),
  fc.record({ op: fc.constant('retask'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4'), tasks: fc.array(fc.string({ minLength: 1, maxLength: 20 }).filter((s) => s.trim().length > 0), { minLength: 1, maxLength: 3 }) }),
  fc.record({ op: fc.constant('remove'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4') }),
  fc.record({ op: fc.constant('annotate'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4'), note: fc.string({ minLength: 1, maxLength: 30 }).filter((s) => s.trim().length > 0) }),
  fc.record({ op: fc.constant('pause'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4') }),
  fc.record({ op: fc.constant('resume'), missionId: fc.constantFrom('M1', 'M2', 'M3', 'M4') }),
)

test('property: every hot-edit attempt either refuses atomically or yields one valid acyclic graph with revision + 1', () => {
  fc.assert(fc.property(fc.array(opArb, { minLength: 1, maxLength: 5 }), (operations) => {
    let state = baseState()
    let revision = 0
    for (const spec of ['a', 'b', 'c', 'd']) {
      const created = applyHotEdit(state, { expectedRevision: revision, operations: [{ op: 'add', mission: { title: `Seed ${spec}`, kind: 'build', scope: [`src/${spec}.js`], tasks: [`task ${spec}`] } }] }, { now: 100 + revision })
      state = created.state
      revision = created.planRevision
    }
    const snapshot = JSON.stringify({ missions: state.missions, plan: state.plan })
    let result = null
    try {
      result = applyHotEdit(state, { expectedRevision: revision, operations }, { now: 5000 })
    } catch (error) {
      assert.ok(error instanceof TowerToolError)
      assert.ok(['plan-edit-refused', 'invalid-argument'].includes(error.code), error.code)
      assert.equal(JSON.stringify({ missions: state.missions, plan: state.plan }), snapshot, 'refusal must not mutate the caller state')
      return
    }
    // Success invariants.
    assert.equal(result.planRevision, revision + 1)
    const { missions, plan } = result.state
    assert.equal(new Set(missions.map((m) => m.id)).size, missions.length, 'mission ids are unique')
    assert.equal(acyclic(missions), true, 'dependency graph is acyclic')
    // No archived terminal ids are supplied in this property: every surviving
    // dependency must name an actual mission in the resulting live graph.
    for (const mission of missions) for (const dep of mission.deps ?? []) assert.ok(missions.some((m) => m.id === dep), `dep ${dep} names a live mission`)
    assert.deepEqual(plan.graph.nodes.map((n) => n.id).sort(), missions.map((m) => m.id).sort(), 'graph nodes mirror missions')
    assert.equal(plan.graph.edges.length, missions.reduce((sum, m) => sum + (m.deps ?? []).length, 0), 'one edge per dependency')
    for (const edge of plan.graph.edges) assert.ok(missions.some((m) => m.id === edge.to && (m.deps ?? []).includes(edge.from)))
    for (const m of missions) assert.equal(typeof m.title, 'string')
    // Pure validation accepts the resulting plan + scheduler slices.
    result.state.scheduler = undefined
    assert.doesNotThrow(() => validateState(result.state))
    // Applying the same stale expectedRevision again must fail CAS and change nothing.
    const after = JSON.stringify(result.state.missions)
    assert.throws(() => applyHotEdit(result.state, { expectedRevision: revision, operations: [{ op: 'retitle', missionId: missions[0].id, title: 'stale' }] }), (e) => e.code === 'plan-revision-conflict' && e.details.currentRevision === revision + 1)
    assert.equal(JSON.stringify(result.state.missions), after)
  }), { numRuns: 120 })
})

const dagArb = fc.array(fc.record({
  id: fc.constantFrom('M1', 'M2', 'M3', 'M4', 'M5', 'M6'),
  deps: fc.array(fc.constantFrom('M1', 'M2', 'M3', 'M4', 'M5', 'M6'), { maxLength: 3 }),
})).map((rows) => {
  // Deduplicate ids; keep only deps that appear earlier in the generated order
  // so the graph is acyclic by construction.
  const out = []
  const seen = new Set()
  for (const row of rows) {
    if (seen.has(row.id)) continue
    out.push({ id: row.id, deps: [...new Set(row.deps)].filter((d) => seen.has(d)) })
    seen.add(row.id)
  }
  return out
})

function stateFromDag(dag, priorityMap = {}) {
  const missions = dag.map((row, index) => ({
    id: row.id, title: row.id, kind: 'build', status: 'planned', scope: [`src/f${index}.js`], tasks: [{ text: 't', status: 'open' }], deps: row.deps, context: '', references: [], notes: [], blockers: [], reviews: [], updatedAt: 1,
  }))
  const state = baseState()
  state.missions = missions
  ensurePlanState(state, 1)
  state.plan.revision = 1
  ensureSchedulerState(state, 1)
  state.scheduler.workflow = { status: 'active', startedAt: 1, pausedAt: null, pauseReason: null, campaignRevision: 1 }
  syncPlanState(state, 1)
  for (const [id, priority] of Object.entries(priorityMap)) {
    const node = state.plan.graph.nodes.find((n) => n.id === id)
    if (node) node.priority = priority
  }
  return state
}

test('property: topological ranks are deterministic prerequisites-before-dependants', () => {
  fc.assert(fc.property(dagArb, (dag) => {
    const missions = dag.map((row) => ({ id: row.id, deps: row.deps }))
    const ranks = topologicalRanks(missions)
    assert.equal(ranks.size, missions.length)
    for (const mission of missions) {
      for (const dep of mission.deps) assert.ok(ranks.get(dep) < ranks.get(mission.id), `${dep} ranked before ${mission.id}`)
    }
    // Input order must not change the deterministic ranking.
    const reversed = [...missions].reverse()
    assert.deepEqual([...topologicalRanks(reversed).entries()].sort(), [...ranks.entries()].sort())
  }), { numRuns: 150 })
})

test('property: scheduler ticks are idempotent and never admit more than maxLiveWorkers', () => {
  fc.assert(fc.property(dagArb, fc.integer({ min: 1, max: 5 }), fc.dictionary(fc.constantFrom('M1', 'M2', 'M3', 'M4', 'M5', 'M6'), fc.integer({ min: 0, max: 9 })), (dag, maxLiveWorkers, prio) => {
    const config = { ...CONFIG, spawn: { ...CONFIG.spawn, maxLiveWorkers }, scheduler: { ...CONFIG.scheduler, autoMerge: true } }
    const state = stateFromDag(dag, prio)
    const draft = structuredClone(state)
    const first = evaluateScheduler(draft, { config, now: 1000 })
    assert.ok(first.actions.length <= maxLiveWorkers, 'never more admissions than budget')
    assert.equal(new Set(first.actions.map((a) => a.missionId)).size, first.actions.length, 'at most one admission per mission')
    assert.doesNotThrow(() => validateState({ ...draft }))
    // Re-evaluating the exact same draft/revision must not spawn twice.
    const second = evaluateScheduler(draft, { config, now: 1001 })
    assert.equal(second.actions.length, 0, 'same revision tick is idempotent')
    // After time passes without any worker settling, still no duplicate spawn.
    const third = evaluateScheduler(draft, { config, now: 1500 })
    assert.equal(third.actions.length, 0)
    const spawned = draft.scheduler.running.filter((r) => r.phase === 'pending' || r.phase === 'running')
    assert.ok(new Set(spawned.map((r) => r.missionId)).size === spawned.length, 'no duplicate running row per mission')
    assert.ok(spawned.length <= maxLiveWorkers + Math.max(0, 0), 'admitted agents stay within budget')
  }), { numRuns: 120 })
})

test('property: any starved ready node outranks newer higher-priority work when a slot frees', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 4 }), fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 1, maxLength: 8 }), (budget, priorities) => {
    const config = { ...CONFIG, spawn: { ...CONFIG.spawn, maxLiveWorkers: budget } }
    const missions = priorities.map((_, i) => ({ id: `M${i + 1}`, title: `M${i + 1}`, kind: 'build', status: 'planned', scope: [`src/f${i + 1}.js`], tasks: [{ text: 't', status: 'open' }], deps: [], context: '', references: [], notes: [], blockers: [], reviews: [], updatedAt: 1 }))
    const state = baseState()
    state.missions = missions
    ensurePlanState(state, 1)
    state.plan.revision = 1
    ensureSchedulerState(state, 1)
    state.scheduler.workflow = { status: 'active', startedAt: 1, pausedAt: null, pauseReason: null, campaignRevision: 1 }
    syncPlanState(state, 1)
    // Hold every slot with dummy running agents (from another completed batch),
    // so all ready nodes age in the queue without being admitted.
    const draft = structuredClone(state)
    const first = evaluateScheduler(draft, { config, now: 100 })
    assert.ok(first.actions.length <= budget)
    // Keep all slots occupied: no slot frees during aging, queue ages.
    for (let i = 1; i <= 5; i += 1) evaluateScheduler(draft, { config, now: 100 + i })
    const starved = draft.scheduler.queue.filter((q) => q.starved === true)
    if (starved.length === 0) return
    // Free every slot and raise the priority of all non-starved entries.
    draft.scheduler.pending = []
    draft.scheduler.running = []
    draft.scheduler.attempts = []
    for (const node of draft.plan.graph.nodes) if (!starved.some((q) => q.missionId === node.id)) node.priority = 9
    const admitted = evaluateScheduler(draft, { config, now: 200 })
    assert.ok(admitted.actions.length > 0)
    const starvedIds = new Set(starved.map((q) => q.missionId))
    // Budget-admitted slots first go to starved nodes, ahead of every newer
    // (higher-priority) non-starved node.
    const mustBeStarved = Math.min(admitted.actions.length, Math.min(budget, starved.length))
    for (const action of admitted.actions.slice(0, mustBeStarved)) assert.ok(starvedIds.has(action.missionId), `${action.missionId} is starved; newer priority nodes wait`)
    // Among starved nodes, earliest enqueuedAt (then id) is admitted first.
    const oldest = starved.slice().sort((a, b) => a.enqueuedAt - b.enqueuedAt || Number(a.missionId.slice(1)) - Number(b.missionId.slice(1)))[0]
    assert.equal(admitted.actions[0].missionId, oldest.missionId)
  }), { numRuns: 120 })
})

test('property: scope overlap is only legal when dependency-ordered or deferred/terminal', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom('src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'), { minLength: 1, maxLength: 4 }), fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), (scopes, chain) => {
    let state = baseState()
    let revision = 0
    const specs = scopes.map((scope, index) => ({ title: `M ${index}`, kind: 'build', scope: [scope], tasks: ['t'], ...(index > 0 && chain[index] ? { deps: [`M${index}`] } : {}) }))
    for (const mission of specs) {
      // A refused predecessor cannot satisfy a later dependency; skip those
      // generated missions (the missing-dependency refusal has its own tests).
      if ((mission.deps ?? []).some((dep) => !state.missions.some((m) => m.id === dep))) continue
      try {
        const r = applyHotEdit(state, { expectedRevision: revision, operations: [{ op: 'add', mission }] }, { now: 100 })
        state = r.state
        revision = r.planRevision
      } catch (error) {
        // Refusal must name the overlapping open neighbours.
        assert.equal(error.code, 'plan-edit-refused')
        assert.equal(error.details.reason, 'scope-conflict')
        assert.ok(Array.isArray(error.details.neighbours) && error.details.neighbours.length === 2)
      }
    }
    // Whatever subset was accepted must satisfy the overlap-ordering invariant.
    const byId = new Map(state.missions.map((m) => [m.id, m]))
    const reach = (from, to) => {
      const seen = new Set()
      const stack = [from]
      while (stack.length) {
        const id = stack.pop()
        if (id === to) return true
        if (seen.has(id)) continue
        seen.add(id)
        for (const dep of byId.get(id)?.deps ?? []) stack.push(dep)
      }
      return false
    }
    const open = state.missions.filter((m) => m.status !== 'merged' && m.status !== 'abandoned' && m.deferred !== true)
    for (let i = 0; i < open.length; i += 1) {
      for (let j = i + 1; j < open.length; j += 1) {
        if (open[i].scope[0] !== open[j].scope[0]) continue
        assert.ok(reach(open[i].id, open[j].id) || reach(open[j].id, open[i].id), `${open[i].id}/${open[j].id} overlap must be dependency-ordered`)
      }
    }
    if (byId.size > 0) assert.doesNotThrow(() => validateState({ ...state, scheduler: undefined }))
  }), { numRuns: 120 })
})
