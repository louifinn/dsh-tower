// M363 / #444 property tests: canonical plan JSON, normalization and SHA-256
// digest determinism. Public facade tests cover the durable transaction and
// replay; these pure invariants are cheap only at the canonicalization seam.
import test from 'node:test'
import assert from 'node:assert/strict'
import fc from 'fast-check'
import { applyHotEdit } from '../../domain/plan/edit.js'
import { validateState } from '../../domain/state.js'
import {
  canonicalPlanJson,
  canonicalPlanDigest,
  canonicalPlanSnapshot,
  planSnapshotDigest,
} from '../../domain/plan/revisions.js'

function baseState() {
  return { schemaVersion: 5, revision: 1, base: 'main', towerAgentId: 'agent-tower', missions: [], roster: [], reviews: [] }
}

function reversedKeys(value) {
  if (Array.isArray(value)) return value.map(reversedKeys)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).reverse().map((key) => [key, reversedKeys(value[key])]))
  }
  return value
}

test('property: canonical plan JSON and SHA-256 digest are invariant under object key insertion order', () => {
  fc.assert(fc.property(fc.dictionary(fc.constantFrom('a', 'b', 'c', 'd', 'e'), fc.jsonValue(), { maxKeys: 5 }), (input) => {
    const forward = canonicalPlanJson(input)
    const backward = canonicalPlanJson(reversedKeys(input))
    assert.equal(backward, forward)
    assert.equal(canonicalPlanDigest(reversedKeys(input)), canonicalPlanDigest(input))
    assert.match(canonicalPlanDigest(input), /^[0-9a-f]{64}$/)
  }), { numRuns: 160 })
})

test('property: canonicalization folds CRLF/CR and Unicode compatibility forms to one stable value', () => {
  const textArb = fc.string({ minLength: 0, maxLength: 32 })
  fc.assert(fc.property(textArb, (raw) => {
    const lf = raw.normalize('NFC').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const crlf = lf.replace(/\n/g, '\r\n')
    const mixed = lf.replace(/\n/g, '\r').normalize('NFD')
    const a = canonicalPlanJson({ text: lf })
    const b = canonicalPlanJson({ text: crlf })
    const c = canonicalPlanJson({ text: mixed })
    assert.equal(a, b)
    assert.equal(a, c)
    assert.equal(canonicalPlanDigest({ text: crlf }), canonicalPlanDigest({ text: lf }))
    assert.equal(canonicalPlanDigest({ text: mixed }), canonicalPlanDigest({ text: lf }))
  }), { numRuns: 160 })
})

test('property: absent keys and explicit null are distinct in canonical JSON and digest', () => {
  fc.assert(fc.property(fc.jsonValue(), (value) => {
    const absent = { b: value }
    const explicitNull = { b: value, a: null }
    assert.notEqual(canonicalPlanJson(absent), canonicalPlanJson(explicitNull))
    assert.notEqual(canonicalPlanDigest(absent), canonicalPlanDigest(explicitNull))
  }), { numRuns: 120 })
  assert.equal(canonicalPlanJson({ a: undefined, b: 1 }), '{"b":1}', 'an absent property is omitted')
  assert.equal(canonicalPlanJson({ a: null, b: 1 }), '{"a":null,"b":1}', 'explicit null is retained')
})

test('property: canonical plan snapshots and digests are deterministic for equivalent input and sensitive to plan content', () => {
  const textArb = fc.string({ minLength: 1, maxLength: 20 }).filter((text) => text.trim().length > 0)
  fc.assert(fc.property(textArb, textArb, textArb, (title, task, context) => {
    const missionA = {
      id: 'M1', title: title.trim(), kind: 'build', status: 'planned', scope: ['src/a.js'],
      tasks: [{ text: task.trim(), status: 'open' }], context, references: ['docs/a.md'], reviewPolicy: 'required-clean', reviewExemptionReason: '', deps: [], notes: [], owner: 'runtime-only',
    }
    const missionB = {
      deps: [], owner: 'different-runtime-only', notes: ['runtime'], reviewExemptionReason: '', reviewPolicy: 'required-clean', references: ['docs/a.md'],
      context: context.replace(/\n/g, '\r\n').normalize('NFD'), tasks: [{ status: 'open', text: task.trim() }], scope: ['src/a.js'],
      status: 'active', kind: 'build', title: title.trim(), id: 'M1',
    }
    const stateA = { ...baseState(), missions: [missionA], plan: { revision: 3, graph: { nodes: [{ id: 'M1', priority: 0 }], edges: [] } } }
    const stateB = { ...baseState(), missions: [missionB], plan: { revision: 9, graph: { nodes: [{ id: 'M1', priority: 0 }], edges: [] } } }
    const snapshotA = canonicalPlanSnapshot(stateA)
    const snapshotB = canonicalPlanSnapshot(stateB)
    assert.deepEqual(snapshotB, snapshotA)
    assert.equal(planSnapshotDigest(snapshotB), planSnapshotDigest(snapshotA))
    assert.equal(planSnapshotDigest(snapshotA), canonicalPlanDigest(snapshotA))
    assert.equal(canonicalPlanJson(snapshotA), canonicalPlanJson(snapshotB))
    const changed = structuredClone(stateA)
    changed.missions[0].context = `${context} changed`
    assert.notEqual(planSnapshotDigest(canonicalPlanSnapshot(changed)), planSnapshotDigest(snapshotA))
  }), { numRuns: 100 })
})

test('property: accepted hot edits append one linked immutable record and refusals append none', () => {
  const wordArb = fc.string({ minLength: 1, maxLength: 16 }).filter((text) => text.trim().length > 0 && /^[a-zA-Z0-9 _-]+$/.test(text))
  fc.assert(fc.property(wordArb, wordArb, wordArb, (t1, t2, note) => {
    const first = applyHotEdit(baseState(), { expectedRevision: 0, operations: [{ op: 'add', mission: { title: `T ${t1}`, scope: ['src/a.js'], tasks: [t1] } }] }, { now: 100, actor: { name: 'tower', role: 'tower' } })
    const s1 = first.state
    assert.equal(first.planRevision, 1)
    assert.equal(s1.plan.revisionLog.length, 1)
    const rec1 = JSON.stringify(s1.plan.revisionLog[0])
    assert.equal(s1.plan.revisionLog[0].digest, planSnapshotDigest(s1.plan.revisionLog[0].snapshot))
    const second = applyHotEdit(s1, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: `R ${t2}` }], note }, { now: 200, actor: { name: 'tower', role: 'tower' } })
    const s2 = second.state
    assert.equal(second.planRevision, 2)
    assert.equal(s2.plan.revisionLog.length, 2)
    assert.equal(JSON.stringify(s2.plan.revisionLog[0]), rec1, 'earlier snapshot record is byte-identical after a later edit')
    assert.equal(s2.plan.revisionLog[1].previousRevision, 1)
    assert.equal(s2.plan.revisionLog[1].reason, note, 'the supplied reason is retained as metadata')
    assert.equal(s2.plan.revisionLog[1].digest, planSnapshotDigest(s2.plan.revisionLog[1].snapshot))
    assert.notEqual(s2.plan.revisionLog[1].digest, s2.plan.revisionLog[0].digest)
    assert.doesNotThrow(() => validateState(structuredClone(s2)))
    const beforeRefusal = JSON.stringify(s2.plan.revisionLog)
    assert.throws(() => applyHotEdit(s2, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'stale' }] }, { now: 300 }), (error) => error.code === 'plan-revision-conflict')
    assert.equal(JSON.stringify(s2.plan.revisionLog), beforeRefusal)
    assert.throws(() => applyHotEdit(s2, { expectedRevision: 2, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M9'] }] }, { now: 300 }), (error) => error.code === 'plan-edit-refused')
    assert.equal(JSON.stringify(s2.plan.revisionLog), beforeRefusal)
  }), { numRuns: 60 })
})
