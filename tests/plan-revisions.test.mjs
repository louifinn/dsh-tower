// M363 / #444: authoritative plan revisions, replayable canonical snapshots and
// immutable history. Public-seam tests drive the real Tower facade
// (tower_script + real state.json) and real app services over the in-memory
// store for deterministic persistence faults and human-revise boundaries.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools, __testResetToolSurface } from '../host/tool-registry.js'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { openTower } from '../host/tool-runtime.js'
import { configureRuntime } from '../host/config.js'
import { validateState } from '../domain/state.js'
import { hotEditPlan, readPlanDag } from '../app/plan-control.js'
import { runPlanReviewRound, resolveHumanPlanDecision } from '../app/plan-review.js'
import { tickScheduler } from '../app/scheduler.js'
import { createPlanTower, createFakeSchedulerRuntime } from './helpers/plan-harness.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-plan-revisions-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.mkdirSync(path.join(repo, 'src'))
  fs.mkdirSync(path.join(repo, 'docs'))
  fs.mkdirSync(path.join(repo, 'reports'))
  fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'b.js'), 'export const b = 2\n')
  fs.writeFileSync(path.join(repo, 'src', 'c.js'), 'export const c = 3\n')
  fs.writeFileSync(path.join(repo, 'docs', 'a.md'), '# docs a\n')
  fs.writeFileSync(path.join(repo, 'reports', 'keep.txt'), 'keep\n')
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

async function callJson(tools, expression, exec) {
  const result = await script(tools, `const result = await ${expression}; inspect(JSON.stringify(result)); return result`, exec)
  assert.equal(result.ok, true, `script failed: ${result.output}`)
  return JSON.parse(result.output.trim().split('\n')[0])
}

// Independent canonical JSON used only as an oracle for the stored digest:
// sorted object keys, explicit null preserved, absent undefined keys omitted,
// NFC Unicode and LF newlines.
function canonicalOracle(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'string') return JSON.stringify(value.normalize('NFC').replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, 'oracle canonical JSON rejects non-finite numbers')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((entry) => (entry === undefined ? 'null' : canonicalOracle(entry))).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalOracle(value[key])}`).join(',')}}`
  }
  return 'null'
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function digestOf(snapshot) {
  return sha256(canonicalOracle(snapshot))
}

async function mutateState(repo, mutate) {
  const tower = await openTower(repo)
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    mutate(state)
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
  return tower
}

// Rework F363-1: test-side persistence mutation for the in-memory harness.
async function mutatePlanState(tower, mutate) {
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    mutate(state)
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

const EXPECTED_NODE_KEYS_BUILD = ['context', 'deferred', 'deps', 'id', 'kind', 'landing', 'priority', 'references', 'reviewExemptionReason', 'reviewPolicy', 'scope', 'tasks', 'title']
const EXPECTED_NODE_KEYS_ARTIFACT = ['artifacts', 'context', 'deferred', 'deps', 'id', 'kind', 'priority', 'references', 'reviewExemptionReason', 'reviewPolicy', 'scope', 'tasks', 'title']
const EXPECTED_NODE_KEYS_SURVEY = ['context', 'deferred', 'deps', 'id', 'kind', 'priority', 'readCommit', 'readDirty', 'references', 'reviewExemptionReason', 'reviewPolicy', 'scope', 'tasks', 'title']

test('real tower_script: plan creation starts rev1, each accepted edit appends exactly one immutable replayable record, refusals append nothing', { timeout: 30000 }, async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({ scheduler: { enabled: false }, plan: { autoReview: { enabled: false } } })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true, init.output)
    const plan = await callJson(tools, `tower.mission.plan({ missions: [
      { title: 'Build one', kind: 'build', scope: ['src/a.js'], tasks: ['a1', 'a2'], context: 'line one\\r\\nline two', references: ['docs/a.md'], reviewPolicy: 'none', reviewExemptionReason: 'operator exempts build one', landing: 'branch' },
      { title: 'Report two', kind: 'build', scope: ['src/b.js'], tasks: ['report one'], deps: ['M1'], landing: 'branch' },
      { title: 'Build three', kind: 'build', scope: ['src/c.js'], tasks: ['c1'], deps: ['M1'] },
      { title: 'Survey four', kind: 'survey', tasks: ['read one'] }
    ] })`, exec)
    assert.equal(plan.ok, true, plan.output)

    const tower = await openTower(repo)
    let state = await tower.load({ persist: false })
    // Additive under schema v5: no version bump, no fabricated legacy fields.
    assert.equal(state.schemaVersion, 5)
    assert.equal(state.plan.revision, 1)
    assert.equal(Array.isArray(state.plan.revisionLog), true)
    assert.equal(state.plan.revisionLog.length, 1)
    const rev1 = structuredClone(state.plan.revisionLog[0])
    assert.equal(rev1.revision, 1)
    assert.equal(rev1.previousRevision, 0)
    assert.equal(rev1.actor, 'tower')
    assert.equal(rev1.role, 'tower')
    assert.equal(Number.isFinite(rev1.at) && rev1.at > 0, true)
    assert.equal(Object.hasOwn(rev1, 'reason'), false, 'no reason supplied means the optional field is absent')
    assert.match(rev1.digest, /^[0-9a-f]{64}$/)
    assert.equal(rev1.digest, digestOf(rev1.snapshot), 'record digest is SHA-256 over the canonical snapshot')
    assert.deepEqual(Object.keys(rev1).sort(), ['actor', 'at', 'digest', 'operations', 'previousRevision', 'revision', 'role', 'snapshot'])
    assert.deepEqual(Object.keys(rev1.snapshot).sort(), ['edges', 'nodes'])
    assert.deepEqual(rev1.operations, [{ op: 'plan', missions: rev1.snapshot.nodes }])
    assert.deepEqual(rev1.snapshot.nodes.map((node) => node.id), ['M1', 'M2', 'M3', 'M4'])
    const n1 = rev1.snapshot.nodes.find((node) => node.id === 'M1')
    const n2 = rev1.snapshot.nodes.find((node) => node.id === 'M2')
    const n4 = rev1.snapshot.nodes.find((node) => node.id === 'M4')
    assert.deepEqual(Object.keys(n1).sort(), EXPECTED_NODE_KEYS_BUILD)
    assert.deepEqual(Object.keys(n2).sort(), EXPECTED_NODE_KEYS_BUILD)
    assert.deepEqual(Object.keys(n4).sort(), EXPECTED_NODE_KEYS_SURVEY)
    assert.equal(n1.title, 'Build one')
    assert.equal(n2.kind, 'build')
    assert.deepEqual(n2.scope, ['src/b.js'])
    assert.deepEqual(n2.deps, ['M1'])
    assert.equal(n1.kind, 'build')
    assert.deepEqual(n1.scope, ['src/a.js'])
    assert.deepEqual(n1.tasks, [{ status: 'open', text: 'a1' }, { status: 'open', text: 'a2' }])
    assert.equal(n1.context, 'line one\nline two', 'CRLF is normalized to LF')
    assert.deepEqual(n1.references, ['docs/a.md'])
    assert.equal(n1.reviewPolicy, 'none')
    assert.equal(n1.reviewExemptionReason, 'operator exempts build one')
    assert.equal(n1.landing, 'branch')
    assert.equal(n1.deferred, false)
    assert.equal(n1.priority, 0)
    assert.equal(Object.hasOwn(n2, 'artifacts'), false, 'build nodes carry no artifacts field')
    assert.equal(typeof n4.readCommit, 'string')
    assert.equal(Array.isArray(n4.readDirty), true)
    assert.deepEqual(rev1.snapshot.edges, [{ from: 'M1', to: 'M2' }, { from: 'M1', to: 'M3' }])

    // First public read/replay: metadata list excludes the snapshot; replay returns it.
    const dag1 = await callJson(tools, `tower.mission.planDag({ revision: 1, limit: 2 })`, exec)
    assert.equal(dag1.planRevisions.total, 1)
    assert.equal(dag1.planRevisions.entries.length, 1)
    assert.equal(dag1.planRevisions.truncated, false)
    assert.equal(dag1.planRevisions.complete, true)
    assert.equal(dag1.planRevisions.firstRetainedRevision, 1)
    assert.equal(dag1.planRevisions.lastRetainedRevision, 1)
    assert.equal(dag1.planRevisions.currentRevision, 1)
    assert.equal(dag1.planRevisions.unretainedEarlierRevisions, 0)
    const meta1 = dag1.planRevisions.entries[0]
    assert.equal(Object.hasOwn(meta1, 'snapshot'), false, 'list metadata is bounded and omits the full snapshot')
    assert.deepEqual(meta1.operations, [{ op: 'plan', missionCount: 4 }], 'bounded list metadata carries operation summaries, never full add bodies')
    assert.equal(dag1.planReplay.available, true)
    assert.equal(dag1.planReplay.revision, 1)
    assert.equal(dag1.planReplay.previousRevision, 0)
    assert.equal(dag1.planReplay.digest, rev1.digest)
    assert.deepEqual(dag1.planReplay.snapshot, rev1.snapshot)
    const rev1ReplayText = JSON.stringify(dag1.planReplay.snapshot)
    const rev1ReplayDigest = dag1.planReplay.digest

    // Add runtime-only records that must never enter the canonical plan snapshot.
    const sentinels = ['CREDENTIAL_SENTINEL_1', 'HIDDEN_REASONING_SENTINEL', 'PRIVATE_PATH_SENTINEL', 'RAW_OUTPUT_SENTINEL']
    await mutateState(repo, (draft) => {
      const m1 = draft.missions.find((mission) => mission.id === 'M1')
      m1.owner = 'worker-sentinel'
      m1.notes = ['CREDENTIAL_SENTINEL_1']
      m1.worktree = { path: 'PRIVATE_PATH_SENTINEL', branch: 'secret-branch', baseCommit: 'a'.repeat(40) }
      m1.testRuns = [{ name: 'secret-run', command: 'echo HIDDEN_REASONING_SENTINEL', evidence: 'RAW_OUTPUT_SENTINEL' }]
    })

    // Accepted multi-operation hot edit through the real facade -> revision 2.
    const edit = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 1, operations: [
      { op: 'retitle', missionId: 'M2', title: 'Report two renamed' },
      { op: 'retask', missionId: 'M1', tasks: ['a1', 'a2-updated'], context: 'revised context', scope: ['src/a.js'] },
      { op: 'rewire', missionId: 'M3', deps: ['M1', 'M2'] },
      { op: 'annotate', missionId: 'M1', note: 'annotation narrative sentinel' },
      { op: 'defer', missionId: 'M3', deferred: true },
      { op: 'add', mission: { title: 'Docs five', kind: 'build', scope: ['docs/**'], tasks: ['docs work'], context: 'five context', references: ['docs/a.md'], deps: ['M4'], priority: 5 } },
      { op: 'pause', missionId: 'M4', cause: 'user' }
    ], note: 'urgent insert\\r\\nplease' })`, exec)
    assert.equal(edit.ok, true, edit.output)
    assert.equal(edit.fields.planRevision, 2)

    state = await tower.load({ persist: false })
    assert.equal(state.plan.revision, 2)
    assert.equal(state.plan.revisionLog.length, 2)
    assert.deepEqual(state.plan.revisionLog[0], rev1, 'the revision-1 record is byte-for-byte unchanged in durable state')
    const rev2 = state.plan.revisionLog[1]
    assert.equal(rev2.revision, 2)
    assert.equal(rev2.previousRevision, 1)
    assert.equal(rev2.actor, 'tower')
    assert.equal(rev2.role, 'tower')
    assert.equal(Number.isFinite(rev2.at) && rev2.at > rev1.at - 1, true)
    assert.equal(rev2.reason, 'urgent insert\nplease', 'supplied reason is stored, newline-normalized')
    assert.equal(rev2.digest, digestOf(rev2.snapshot))
    assert.notEqual(rev2.digest, rev1.digest)
    assert.deepEqual(rev2.operations, [
      { op: 'retitle', missionId: 'M2', title: 'Report two renamed' },
      { op: 'retask', missionId: 'M1', fields: ['tasks', 'context', 'scope'], tasks: [{ text: 'a1', status: 'open' }, { text: 'a2-updated', status: 'open' }], context: 'revised context', scope: ['src/a.js'] },
      { op: 'rewire', missionId: 'M3', deps: ['M1', 'M2'] },
      { op: 'annotate', missionId: 'M1', note: 'annotation narrative sentinel' },
      { op: 'defer', missionId: 'M3', deferred: true },
      { op: 'add', missionId: 'M5', mission: rev2.snapshot.nodes.find((node) => node.id === 'M5') },
      { op: 'pause', missionId: 'M4', cause: 'user', schedulingOnly: false },
    ])
    assert.equal(rev2.snapshot.nodes.find((node) => node.id === 'M1').context, 'revised context')
    assert.deepEqual(rev2.snapshot.nodes.find((node) => node.id === 'M1').tasks, [{ status: 'open', text: 'a1' }, { status: 'open', text: 'a2-updated' }])
    assert.equal(rev2.snapshot.nodes.find((node) => node.id === 'M2').title, 'Report two renamed')
    assert.deepEqual(rev2.snapshot.nodes.find((node) => node.id === 'M3').deps, ['M1', 'M2'])
    assert.equal(rev2.snapshot.nodes.find((node) => node.id === 'M3').deferred, true)
    const n5 = rev2.snapshot.nodes.find((node) => node.id === 'M5')
    assert.equal(n5.title, 'Docs five')
    assert.deepEqual(n5.scope, ['docs/**'])
    assert.deepEqual(n5.tasks, [{ status: 'open', text: 'docs work' }])
    assert.equal(n5.context, 'five context')
    assert.deepEqual(n5.references, ['docs/a.md'])
    assert.equal(n5.priority, 5)
    assert.deepEqual(n5.deps, ['M4'])
    assert.equal(n5.deferred, false)
    const stale = JSON.stringify(rev2)
    for (const sentinel of sentinels) assert.equal(stale.includes(sentinel), false, `the revision ledger never stores runtime sentinel ${sentinel}`)
    assert.equal(stale.includes('worker-sentinel'), false, 'owner/attempt projections never enter the canonical snapshot')
    assert.deepEqual(rev2.snapshot.edges, [
      { from: 'M1', to: 'M2' },
      { from: 'M1', to: 'M3' },
      { from: 'M2', to: 'M3' },
      { from: 'M4', to: 'M5' },
    ])

    // Second accepted edit changes plan content again -> revision 3.
    const edit2 = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 2, operations: [
      { op: 'retitle', missionId: 'M5', title: 'Docs five revised' },
      { op: 'annotate', missionId: 'M3', note: 'later annotation' }
    ] })`, exec)
    assert.equal(edit2.ok, true, edit2.output)
    assert.equal(edit2.fields.planRevision, 3)
    state = await tower.load({ persist: false })
    assert.equal(state.plan.revisionLog.length, 3)
    assert.deepEqual(state.plan.revisionLog[0], rev1)
    assert.deepEqual(state.plan.revisionLog[1], rev2)
    const rev3 = state.plan.revisionLog[2]
    assert.equal(rev3.revision, 3)
    assert.equal(rev3.previousRevision, 2)
    assert.equal(Object.hasOwn(rev3, 'reason'), false)
    assert.deepEqual(rev3.operations, [
      { op: 'retitle', missionId: 'M5', title: 'Docs five revised' },
      { op: 'annotate', missionId: 'M3', note: 'later annotation' },
    ])
    assert.equal(rev3.snapshot.nodes.find((node) => node.id === 'M5').title, 'Docs five revised')

    // Old retained revisions replay byte-identically after later edits.
    const replay1 = await callJson(tools, `tower.mission.planDag({ revision: 1, includeGraph: false })`, exec)
    const replay2 = await callJson(tools, `tower.mission.planDag({ revision: 2, includeGraph: false })`, exec)
    assert.equal(replay1.planReplay.available, true)
    assert.equal(JSON.stringify(replay1.planReplay.snapshot), rev1ReplayText)
    assert.equal(replay1.planReplay.digest, rev1ReplayDigest)
    assert.equal(replay1.planReplay.snapshot.nodes.find((node) => node.id === 'M1').title, 'Build one')
    assert.equal(replay1.planReplay.snapshot.nodes.some((node) => node.id === 'M5'), false)
    assert.equal(replay2.planReplay.available, true)
    assert.equal(replay2.planReplay.digest, rev2.digest)
    assert.deepEqual(replay2.planReplay.snapshot, rev2.snapshot)
    assert.equal(replay2.planReplay.metadata.reason, 'urgent insert\nplease')
    assert.deepEqual(replay2.planReplay.metadata.operations, rev2.operations)
    assert.equal(replay2.planReplay.metadata.actor, 'tower')
    assert.equal(replay2.planReplay.metadata.role, 'tower')

    // Bounded listing never hides that more authoritative entries exist; pagination reaches them all.
    const pageA = await callJson(tools, `tower.mission.planDag({ includeGraph: false, revisionOffset: 0, revisionLimit: 2 })`, exec)
    assert.equal(pageA.planRevisions.total, 3)
    assert.equal(pageA.planRevisions.entries.length, 2)
    assert.deepEqual(pageA.planRevisions.entries.map((entry) => entry.revision), [1, 2])
    assert.equal(pageA.planRevisions.truncated, true)
    assert.equal(pageA.planRevisions.nextOffset, 2)
    assert.equal(pageA.planRevisions.complete, true)
    const pageB = await callJson(tools, `tower.mission.planDag({ includeGraph: false, revisionOffset: 2, revisionLimit: 2 })`, exec)
    assert.equal(pageB.planRevisions.total, 3)
    assert.deepEqual(pageB.planRevisions.entries.map((entry) => entry.revision), [3])
    assert.equal(pageB.planRevisions.truncated, false)
    assert.equal(pageB.planRevisions.nextOffset, null)
    for (const entry of pageA.planRevisions.entries) assert.equal(Object.hasOwn(entry, 'snapshot'), false)

    // --- Refusals append nothing and consume no revision number ---

    // Stale compare-and-set.
    let rawBefore = fs.readFileSync(tower.paths.state, 'utf8')
    const staleCas = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 2, operations: [{ op: 'retitle', missionId: 'M5', title: 'stale' }], note: 'must not land' })`, exec)
    assert.equal(staleCas.ok, false)
    assert.equal(staleCas.fields.code, 'plan-revision-conflict')
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), rawBefore, 'stale CAS leaves state.json byte-identical')
    state = await tower.load({ persist: false })
    assert.equal(state.plan.revision, 3)
    assert.equal(state.plan.revisionLog.length, 3)
    assert.equal(state.missions.find((mission) => mission.id === 'M5').title, 'Docs five revised')

    // Validation refusal (cycle).
    const cycle = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 3, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M3'] }], note: 'cycle must not land' })`, exec)
    assert.equal(cycle.ok, false)
    assert.equal(cycle.fields.code, 'plan-edit-refused')
    assert.equal(cycle.fields.details.reason, 'cycle')
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), rawBefore, 'validation refusal leaves state.json byte-identical')
    state = await tower.load({ persist: false })
    assert.equal(state.plan.revision, 3)
    assert.equal(state.plan.revisionLog.length, 3)

    // Forbidden edits: completed history and terminal nodes.
    await mutateState(repo, (draft) => {
      draft.missions.find((mission) => mission.id === 'M2').status = 'completed'
    })
    rawBefore = fs.readFileSync(tower.paths.state, 'utf8')
    const completedEdit = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 3, operations: [{ op: 'retitle', missionId: 'M2', title: 'forbidden completed rewrite' }], note: 'forbidden must not land' })`, exec)
    assert.equal(completedEdit.ok, false)
    assert.equal(completedEdit.fields.code, 'plan-edit-refused')
    assert.equal(completedEdit.fields.details.reason, 'completed-history')
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), rawBefore)

    await mutateState(repo, (draft) => {
      draft.missions.find((mission) => mission.id === 'M5').status = 'abandoned'
    })
    rawBefore = fs.readFileSync(tower.paths.state, 'utf8')
    const terminalEdit = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 3, operations: [{ op: 'retitle', missionId: 'M5', title: 'forbidden terminal rewrite' }], note: 'forbidden terminal must not land' })`, exec)
    assert.equal(terminalEdit.ok, false)
    assert.equal(terminalEdit.fields.code, 'plan-edit-refused')
    assert.equal(terminalEdit.fields.details.reason, 'terminal-immutable')
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), rawBefore)
    state = await tower.load({ persist: false })
    assert.equal(state.plan.revision, 3)
    assert.equal(state.plan.revisionLog.length, 3)
    assert.deepEqual(state.plan.revisionLog[0], rev1)
    assert.deepEqual(state.plan.revisionLog[1], rev2)
    assert.deepEqual(state.plan.revisionLog[2], rev3)

    // Authorised reads + role-separated projection + unauthorized refusal.
    await tower.reserveRoster({ missionId: 'M1', name: 'worker-1', role: 'worker', parentSessionId: 'owner-1' })
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-1', role: 'worker', agentId: 'worker-agent-1', parentSessionId: 'owner-1', cwd: repo })
    const reviewEvidence = { reviewCommit: 'c'.repeat(40), reviewCheckout: path.join(root, 'review-checkout') }
    await tower.reserveRoster({ missionId: 'M2', name: 'reviewer-1', role: 'reviewer', parentSessionId: 'owner-1', ...reviewEvidence })
    await tower.recordSpawn({ missionId: 'M2', name: 'reviewer-1', role: 'reviewer', agentId: 'reviewer-agent-1', parentSessionId: 'owner-1', cwd: repo, ...reviewEvidence })
    rawBefore = fs.readFileSync(tower.paths.state, 'utf8')
    const worker = { id: 'worker-agent-1', session: { header: { cwd: repo, agentPreset: 'tower-worker' } } }
    const reviewer = { id: 'reviewer-agent-1', session: { header: { cwd: repo, agentPreset: 'tower-reviewer' } } }
    for (const [label, actorExec] of [['worker', worker], ['reviewer', reviewer]]) {
      const read = await callJson(tools, `tower.mission.planDag({ revision: 2, includeGraph: false, revisionLimit: 10 })`, execFor(actorExec))
      assert.equal(read.planRevisions.total, 3)
      assert.equal(read.planRevisions.entries.length, 3)
      assert.equal(read.planRevisions.entries.some((entry) => Object.hasOwn(entry, 'reason') || Object.hasOwn(entry, 'actor') || Object.hasOwn(entry, 'role')), false, `${label} sees no operator reason or actor metadata`)
      assert.deepEqual(read.planRevisions.entries.map((entry) => entry.revision), [1, 2, 3])
      assert.deepEqual(read.planRevisions.entries.map((entry) => entry.digest), [rev1.digest, rev2.digest, rev3.digest])
      for (const entry of read.planRevisions.entries) {
        for (const operation of entry.operations) {
          assert.equal(typeof operation.op, 'string')
          assert.equal(Object.hasOwn(operation, 'note'), false, `${label} sees no operator annotation narrative`)
          assert.equal(Object.hasOwn(operation, 'reason'), false)
        }
      }
      // #454: superseded/withdrawn plan content is operator-only on replay;
      // non-operators keep their own frozen attempt input instead.
      assert.equal(read.planReplay.available, false, `${label} cannot replay another revision's superseded plan content`)
      assert.equal(read.planReplay.reason, 'operator-only')
      assert.equal(Object.hasOwn(read.planReplay, 'snapshot'), false)
      assert.equal(Object.hasOwn(read.planReplay, 'metadata'), false, `${label} replay carries no operator metadata block`)
      const projected = JSON.stringify(read)
      for (const narrative of ['urgent insert', 'annotation narrative sentinel', 'later annotation']) {
        assert.equal(projected.includes(narrative), false, `${label} response never exposes operator narrative ${JSON.stringify(narrative)}`)
      }
      assert.equal(read.planReplay.reason, 'operator-only')
      // Non-operator callers still cannot invoke the tower-only edit method.
      await assert.rejects(() => script(tools, `return await tower.mission.hotEdit({ expectedRevision: 3, operations: [{ op: 'retitle', missionId: 'M1', title: 'unauthorized' }], note: 'unauthorized narrative' })`, execFor(actorExec)), (error) => error.code === 'not-authorized')
      assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), rawBefore, `${label} read/denied edit leaves state.json byte-identical`)
    }

    // Reopen a fresh Tower instance: history, snapshots and metadata survive restart.
    const reopened = await openTower(repo)
    const reopenedState = await reopened.load({ persist: false })
    assert.equal(reopenedState.plan.revision, 3)
    assert.equal(reopenedState.plan.revisionLog.length, 3)
    assert.deepEqual(reopenedState.plan.revisionLog[0], rev1)
    assert.deepEqual(reopenedState.plan.revisionLog[1], rev2)
    assert.deepEqual(reopenedState.plan.revisionLog[2], rev3)
    const afterRestart = await callJson(tools, `tower.mission.planDag({ revision: 1, includeGraph: false })`, exec)
    assert.equal(JSON.stringify(afterRestart.planReplay.snapshot), rev1ReplayText)
    assert.equal(afterRestart.planReplay.digest, rev1ReplayDigest)
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('real tower_script: opening a legacy schema-v5 state fabricates no history; the next accepted edit starts the authoritative ledger at its own revision', { timeout: 30000 }, async () => {
  const { ctx, tools, disposers } = makeCtx()
  const { root, repo } = seedRepo()
  const owner = { id: 'owner-1', session: { header: { cwd: repo } } }
  const exec = execFor(owner)
  configureRuntime({ scheduler: { enabled: false }, plan: { autoReview: { enabled: false } } })
  try {
    __testResetToolSurface()
    __testResetComponentRegistry()
    registerTowerTools(ctx)
    const init = await script(tools, 'return await tower.repo.init({})', exec)
    assert.equal(init.ok, true, init.output)
    const plan = await callJson(tools, `tower.mission.plan({ missions: [{ title: 'Legacy one', scope: ['src/a.js'], tasks: ['old task'] }] })`, exec)
    assert.equal(plan.ok, true, plan.output)
    // Rewrite the persisted record into an rc.5-shaped pre-ledger state: no revisionLog, revision already advanced.
    const tower = await openTower(repo)
    await mutateState(repo, (draft) => {
      delete draft.plan.revisionLog
      draft.plan.revision = 3
      draft.plan.editSeq = 3
      draft.plan.digest = 'legacyfnvdigest1'
      const m1 = draft.missions.find((mission) => mission.id === 'M1')
      m1.notes = ['legacy note kept']
      m1.owner = 'legacy-worker'
      m1.updatedAt = 111
    })
    const reopened = await openTower(repo)
    const legacy = await reopened.load({ persist: false })
    assert.equal(Object.hasOwn(legacy.plan, 'revisionLog'), false, 'loading does not initialize or rewrite legacy plan fields')
    const legacyBytes = fs.readFileSync(tower.paths.state)
    const before = await callJson(tools, `tower.mission.planDag({ revisionLimit: 10 })`, exec)
    assert.equal(before.plan.revision, 3)
    assert.equal(before.planRevisions.total, 0)
    assert.deepEqual(before.planRevisions.entries, [])
    assert.equal(before.planRevisions.truncated, false)
    assert.equal(before.planRevisions.complete, false)
    assert.equal(before.planRevisions.currentRevision, 3)
    assert.equal(before.planRevisions.firstRetainedRevision, null)
    assert.equal(before.planRevisions.lastRetainedRevision, null)
    assert.equal(before.planRevisions.unretainedEarlierRevisions, 3)
    assert.equal(Object.hasOwn(before, 'planReplay'), false)
    for (const revision of [1, 2, 3]) {
      const missing = await callJson(tools, `tower.mission.planDag({ revision: ${revision}, includeGraph: false })`, exec)
      assert.equal(missing.planReplay.available, false)
      assert.equal(missing.planReplay.revision, revision)
      assert.equal(missing.planReplay.reason, 'not-retained')
      assert.equal(Object.hasOwn(missing.planReplay, 'snapshot'), false)
    }
    assert.deepEqual(fs.readFileSync(tower.paths.state), legacyBytes, 'opening and reading a legacy state never rewrites it')
    assert.deepEqual((await reopened.load({ persist: false })).plan.revisionLog, undefined)

    // First prospective accepted edit begins the ledger at revision 4; revisions 1-3 remain unrecorded, not invented.
    const edited = await callJson(tools, `tower.mission.hotEdit({ expectedRevision: 3, operations: [{ op: 'retitle', missionId: 'M1', title: 'Legacy one revised' }], note: 'first prospective edit' })`, exec)
    assert.equal(edited.ok, true, edited.output)
    assert.equal(edited.fields.planRevision, 4)
    const after = await reopened.load({ persist: false })
    assert.equal(after.plan.revision, 4)
    assert.equal(after.plan.revisionLog.length, 1)
    const first = after.plan.revisionLog[0]
    assert.equal(first.revision, 4)
    assert.equal(first.previousRevision, 3)
    assert.equal(first.actor, 'tower')
    assert.equal(first.role, 'tower')
    assert.equal(first.reason, 'first prospective edit')
    assert.deepEqual(first.operations, [{ op: 'retitle', missionId: 'M1', title: 'Legacy one revised' }])
    assert.equal(first.digest, digestOf(first.snapshot))
    assert.equal(first.snapshot.nodes.find((node) => node.id === 'M1').title, 'Legacy one revised')
    assert.equal(first.snapshot.nodes.length, 1)
    assert.equal(after.missions.find((mission) => mission.id === 'M1').notes.includes('legacy note kept'), true, 'old mission fields stay untouched')
    assert.equal(after.missions.find((mission) => mission.id === 'M1').owner, 'legacy-worker')
    const listed = await callJson(tools, `tower.mission.planDag({ includeGraph: false, revisionLimit: 10 })`, exec)
    assert.equal(listed.planRevisions.total, 1)
    assert.deepEqual(listed.planRevisions.entries.map((entry) => entry.revision), [4])
    assert.equal(listed.planRevisions.complete, false)
    assert.equal(listed.planRevisions.firstRetainedRevision, 4)
    assert.equal(listed.planRevisions.lastRetainedRevision, 4)
    assert.equal(listed.planRevisions.currentRevision, 4)
    assert.equal(listed.planRevisions.unretainedEarlierRevisions, 3)
    const replay = await callJson(tools, `tower.mission.planDag({ revision: 4, includeGraph: false })`, exec)
    assert.equal(replay.planReplay.available, true)
    assert.deepEqual(replay.planReplay.snapshot, first.snapshot)
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose() } catch { /* best effort */ } }
    configureRuntime({})
    __testResetToolSurface()
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('atomic persistence: a failed state write leaves the old revision only; an interruption after commit leaves the new revision with its complete record', async () => {
  let failNextCommit = false
  const { tower, store } = await createPlanTower({}, {
    storeHooks: {
      beforeCommit() {
        if (failNextCommit) {
          failNextCommit = false
          throw Object.assign(new Error('ENOSPC: simulated interrupted state commit'), { code: 'ENOSPC' })
        }
      },
    },
  })
  await tower.plan({ missions: [{ title: 'Atomic one', scope: ['src/a.js'], tasks: ['a'] }, { title: 'Atomic two', scope: ['src/b.js'], tasks: ['b'] }] })
  let state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 1)
  assert.equal(state.plan.revisionLog.length, 1)
  const initialRecord = structuredClone(state.plan.revisionLog[0])
  const before = store.inspect.readText(tower.paths.state)
  assert.ok(before)

  // Failure before the durable rename/commit: only revision 1 remains.
  failNextCommit = true
  await assert.rejects(
    () => hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'Lost edit' }], note: 'lost reason' }),
    /simulated interrupted state commit/,
  )
  assert.equal(store.inspect.readText(tower.paths.state), before, 'failed write leaves persisted state byte-identical')
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 1)
  assert.equal(state.plan.revisionLog.length, 1)
  assert.equal(state.missions.find((mission) => mission.id === 'M1').title, 'Atomic one')
  assert.equal(store.inspect.readActivity(tower.paths.activity).some((entry) => entry.type === 'plan.edit'), false, 'failed edit appends no activity either')

  // The same expectedRevision retries successfully and consumes revision 2 exactly once.
  const accepted = await hotEditPlan(tower, { expectedRevision: 1, operations: [{ op: 'retitle', missionId: 'M1', title: 'Committed retry' }], note: 'accepted reason' })
  assert.equal(accepted.planRevision, 2)
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 2)
  assert.equal(state.plan.revisionLog.length, 2)
  assert.deepEqual(state.plan.revisionLog[0], initialRecord)
  const rev2 = structuredClone(state.plan.revisionLog[1])
  assert.equal(rev2.revision, 2)
  assert.equal(rev2.previousRevision, 1)
  assert.equal(rev2.reason, 'accepted reason')
  assert.equal(rev2.digest, digestOf(rev2.snapshot))
  assert.equal(rev2.snapshot.nodes.find((node) => node.id === 'M1').title, 'Committed retry')

  // Interrupt after the durable state write (post-commit activity append throws): the new revision and its complete record survive.
  const realAppendActivity = tower.appendActivity
  tower.appendActivity = async () => { throw new Error('simulated interruption after durable state commit') }
  try {
    await assert.rejects(
      () => hotEditPlan(tower, { expectedRevision: 2, operations: [{ op: 'retitle', missionId: 'M2', title: 'Durable despite interruption' }], note: 'durable reason' }),
      /simulated interruption after durable state commit/,
    )
  } finally {
    tower.appendActivity = realAppendActivity
  }
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 3)
  assert.equal(state.plan.revisionLog.length, 3)
  assert.deepEqual(state.plan.revisionLog[0], initialRecord)
  assert.deepEqual(state.plan.revisionLog[1], rev2)
  const rev3 = state.plan.revisionLog[2]
  assert.equal(rev3.revision, 3)
  assert.equal(rev3.previousRevision, 2)
  assert.equal(rev3.reason, 'durable reason')
  assert.equal(rev3.digest, digestOf(rev3.snapshot))
  assert.equal(rev3.snapshot.nodes.find((node) => node.id === 'M2').title, 'Durable despite interruption')
  assert.equal(rev3.snapshot.nodes.find((node) => node.id === 'M1').title, 'Committed retry')
  const persisted = JSON.parse(store.inspect.readText(tower.paths.state))
  assert.equal(persisted.plan.revision, 3)
  assert.equal(persisted.plan.revisionLog.length, 3)
  assert.equal(persisted.plan.revisionLog[2].digest, rev3.digest)

  // A later edit continues the revision chain and still consumes exactly one number.
  const next = await hotEditPlan(tower, { expectedRevision: 3, operations: [{ op: 'retitle', missionId: 'M2', title: 'Next committed edit' }] })
  assert.equal(next.planRevision, 4)
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revisionLog.length, 4)
  assert.deepEqual(state.plan.revisionLog.slice(0, 3), [initialRecord, rev2, rev3])
  assert.equal(state.plan.revisionLog[3].previousRevision, 3)
})

test('human revise boundary: resolveHumanPlanDecision revise appends exactly one immutable record with normalized operations and operator reason', async () => {
  const { tower } = await createPlanTower({ plan: { autoReview: { enabled: true, maxRounds: 2, timeoutMs: 5000 } } })
  await tower.plan({
    missions: [
      { title: 'Human revise', scope: ['src/a.js'], tasks: ['a'] },
      { title: 'Artifact two', kind: 'artifact', scope: ['src/b.js'], artifacts: ['src/b.js'], tasks: ['deliver'], deps: ['M1'] },
    ],
  })
  let state = await tower.load({ persist: false })
  assert.equal(state.plan.revisionLog.length, 1)
  const rev1 = structuredClone(state.plan.revisionLog[0])
  // #444 snapshot coverage for artifact plan fields: declared deliverables are
  // canonical plan-bearing content, while non-plan mission fields are excluded.
  const artifactNode = rev1.snapshot.nodes.find((node) => node.id === 'M2')
  assert.deepEqual(Object.keys(artifactNode).sort(), EXPECTED_NODE_KEYS_ARTIFACT)
  assert.equal(artifactNode.kind, 'artifact')
  assert.deepEqual(artifactNode.artifacts, ['src/b.js'])
  assert.deepEqual(artifactNode.deps, ['M1'])
  assert.equal(rev1.digest, digestOf(rev1.snapshot))
  const needs = { verdict: 'needs-human', findings: [{ title: 'Too vague', summary: 'be specific', severity: 'high', blocking: true }], reviseSuggestions: ['rename it'], risks: [], questions: [] }
  const round = await runPlanReviewRound(tower, {
    now: 1000,
    runner: async () => ({ reviewer: { agentId: 'plan-child-1', name: 'plan-reviewer-1', preset: 'tower-reviewer', model: 'review-model' }, verdict: needs }),
  })
  assert.equal(round.status, 'needs-human')
  const revised = await resolveHumanPlanDecision(tower, {
    expectedRevision: 1,
    decision: 'revise',
    opinion: 'rename it',
    edits: [{ op: 'retitle', missionId: 'M1', title: 'Renamed by human' }],
    authorizationRef: 'userQuestions:tower-plan-review:r1:round1:owner-1:test',
  }, { now: 2200, actor: { name: 'tower', role: 'tower' } })
  assert.equal(revised.decision, 'revise')
  assert.equal(revised.planRevision, 2)
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revisionLog.length, 2, 'human revise commits through the same single-append transaction')
  assert.deepEqual(state.plan.revisionLog[0], rev1)
  const rev2 = state.plan.revisionLog[1]
  assert.equal(rev2.revision, 2)
  assert.equal(rev2.previousRevision, 1)
  assert.equal(rev2.actor, 'tower')
  assert.equal(rev2.role, 'tower')
  assert.equal(rev2.at, 2200)
  assert.equal(rev2.reason, 'human revise: rename it')
  assert.deepEqual(rev2.operations, [{ op: 'retitle', missionId: 'M1', title: 'Renamed by human' }])
  assert.equal(rev2.digest, digestOf(rev2.snapshot))
  assert.equal(rev2.snapshot.nodes.find((node) => node.id === 'M1').title, 'Renamed by human')
  // Pass/reject decisions are not plan edits and never append revisions.
  const round2 = await runPlanReviewRound(tower, {
    now: 2100,
    runner: async () => ({ reviewer: { agentId: 'plan-child-2', name: 'plan-reviewer-2', preset: 'tower-reviewer', model: 'review-model' }, verdict: needs }),
  })
  assert.equal(round2.status, 'needs-human')
  const passed = await resolveHumanPlanDecision(tower, { expectedRevision: 2, decision: 'reject', opinion: 'not now' }, { now: 2300 })
  assert.equal(passed.decision, 'reject')
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 2)
  assert.equal(state.plan.revisionLog.length, 2)
})

test('authority is never trimmed by metadata display caps: more than a default page of accepted revisions stays complete and replayable', async () => {
  const { tower } = await createPlanTower()
  await tower.plan({ missions: [{ title: 'Long history', scope: ['src/a.js'], tasks: ['a'] }] })
  let state = await tower.load({ persist: false })
  const rev1 = structuredClone(state.plan.revisionLog[0])
  const rev1Text = JSON.stringify(rev1)
  for (let index = 1; index <= 24; index += 1) {
    const edited = await hotEditPlan(tower, { expectedRevision: index, operations: [{ op: 'annotate', missionId: 'M1', note: `annotation ${index}` }], note: `edit ${index}` })
    assert.equal(edited.planRevision, index + 1)
  }
  state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 25)
  assert.equal(state.plan.revisionLog.length, 25, 'the authoritative ledger retains every accepted revision beyond any display cap')
  assert.equal(JSON.stringify(state.plan.revisionLog[0]), rev1Text, 'revision 1 stays byte-identical after 24 later accepted edits')
  for (let index = 0; index < state.plan.revisionLog.length; index += 1) {
    const record = state.plan.revisionLog[index]
    assert.equal(record.revision, index + 1)
    assert.equal(record.previousRevision, index)
    assert.equal(record.digest, digestOf(record.snapshot))
  }
  const view = await readPlanDag(tower, { includeGraph: false })
  assert.equal(view.planRevisions.total, 25)
  assert.equal(view.planRevisions.entries.length, 20, 'the metadata display page defaults to 20')
  assert.equal(view.planRevisions.truncated, true)
  assert.equal(view.planRevisions.nextOffset, 20)
  assert.equal(view.planRevisions.complete, true)
  assert.equal(view.planRevisions.unretainedEarlierRevisions, 0)
  assert.deepEqual(view.planRevisions.entries.map((entry) => entry.revision), Array.from({ length: 20 }, (_, i) => i + 1))
  const next = await readPlanDag(tower, { includeGraph: false, revisionOffset: 20, revisionLimit: 20 })
  assert.equal(next.planRevisions.total, 25)
  assert.deepEqual(next.planRevisions.entries.map((entry) => entry.revision), [21, 22, 23, 24, 25])
  assert.equal(next.planRevisions.truncated, false)
  assert.equal(next.planRevisions.nextOffset, null)
  const earliest = await readPlanDag(tower, { includeGraph: false, revision: 1 })
  assert.equal(earliest.planReplay.available, true)
  assert.equal(JSON.stringify(earliest.planReplay.snapshot), JSON.stringify(rev1.snapshot))
})

test('execution attempts, roster rows and runtime observations never append revision records', async () => {
  const { tower } = await createPlanTower({ scheduler: { enabled: true, autoMerge: false, fallbackIntervalMs: 30000 } })
  tower.schedulerRuntime = createFakeSchedulerRuntime()
  await tower.plan({ missions: [{ title: 'Attempt is not a revision', scope: ['src/a.js'], tasks: ['a'] }] })
  const before = await tower.load({ persist: false })
  assert.equal(before.plan.revision, 1)
  assert.equal(before.plan.revisionLog.length, 1)
  const rev1Text = JSON.stringify(before.plan.revisionLog[0])
  const tick = await tickScheduler(tower, { now: 2000 })
  assert.deepEqual(tick.actions.map((action) => action.missionId), ['M1'])
  const after = await tower.load({ persist: false })
  assert.equal(after.roster.some((row) => row.missionId === 'M1' && row.role === 'worker'), true, 'the tick created a real worker attempt/roster projection')
  assert.equal(after.attempts.length > 0 || after.roster.length > 0, true)
  assert.equal(after.plan.revision, 1, 'execution activity never advances the plan revision')
  assert.equal(after.plan.revisionLog.length, 1, 'execution activity never appends a revision')
  assert.equal(JSON.stringify(after.plan.revisionLog[0]), rev1Text)
  assert.equal(after.scheduler.attempts.length > 0, true, 'the scheduler attempt display row exists outside the ledger')
  const view = await readPlanDag(tower, { includeGraph: false })
  assert.equal(view.planRevisions.total, 1)
  assert.deepEqual(view.planRevisions.entries.map((entry) => entry.revision), [1])
})

// Rework F363-1: plan input accepts and trims any-length reviewExemptionReason
// (contracts/tool-inputs/missions.js is unbounded Type.String; domain/missions/plan.js
// only trims+checks non-empty; state schema/semantics do not cap it). The snapshot
// validator must not impose a tighter hidden bound than the real plan contract.
const LONG_REVIEW_REASON = `operator-approved exemption — ${'verified justification; '.repeat(60)}`.trim()
const LONG_LEGACY_CONTEXT = `legacy context line\n${'preserved detail; '.repeat(320)}`.trim()

test('regression F363-1: plan creation with reviewPolicy none and a >1000-char reviewExemptionReason commits, validates and replays its canonical snapshot', async () => {
  assert.equal(LONG_REVIEW_REASON.length > 1000, true, 'fixture exceeds the former hidden 1000-character snapshot bound')
  const { tower } = await createPlanTower({ gates: { allowReviewExemption: true } })
  await tower.plan({
    missions: [
      { title: 'Long exemption', scope: ['src/a.js'], tasks: ['a'], reviewPolicy: 'none', reviewExemptionReason: LONG_REVIEW_REASON },
    ],
  })
  const state = await tower.load({ persist: false })
  assert.equal(state.plan.revision, 1)
  assert.equal(state.plan.revisionLog.length, 1)
  assert.equal(state.missions.find((mission) => mission.id === 'M1').reviewExemptionReason, LONG_REVIEW_REASON, 'the accepted plan content is preserved verbatim, not truncated')
  assert.doesNotThrow(() => validateState(structuredClone(state)), 'the committed state with its appended revision snapshot validates')
  const record = state.plan.revisionLog[0]
  assert.equal(record.revision, 1)
  assert.equal(record.previousRevision, 0)
  assert.equal(record.digest, digestOf(record.snapshot), 'digest is SHA-256 over canonical JSON including the full exemption reason')
  assert.equal(record.snapshot.nodes.find((node) => node.id === 'M1').reviewExemptionReason, LONG_REVIEW_REASON)
  assert.equal(record.operations[0].missions[0].reviewExemptionReason, LONG_REVIEW_REASON)
  const replay = await readPlanDag(tower, { revision: 1, includeGraph: false })
  assert.equal(replay.planReplay.available, true)
  assert.equal(replay.planReplay.digest, record.digest)
  assert.deepEqual(replay.planReplay.snapshot, record.snapshot)
  assert.equal(replay.planReplay.snapshot.nodes.find((node) => node.id === 'M1').reviewExemptionReason, LONG_REVIEW_REASON)
})

test('regression F363-1: a legacy schema-v5 plan with a >1000-char reviewExemptionReason stays readable and its next accepted hot edit appends a valid snapshot', async () => {
  assert.equal(LONG_REVIEW_REASON.length > 1000, true, 'fixture exceeds the former hidden 1000-character snapshot bound')
  const { tower } = await createPlanTower({ gates: { allowReviewExemption: true } })
  await tower.plan({
    missions: [
      { title: 'Legacy exemption', scope: ['src/a.js'], tasks: ['a'], reviewPolicy: 'none', reviewExemptionReason: 'legacy short reason' },
    ],
  })
  // Rewrite into the rc.5 pre-ledger shape: no revisionLog, revision already advanced,
  // plus the long exemption reason the existing plan input/state contract accepted.
  await mutatePlanState(tower, (draft) => {
    delete draft.plan.revisionLog
    draft.plan.revision = 3
    draft.plan.editSeq = 3
    const mission = draft.missions.find((entry) => entry.id === 'M1')
    mission.notes = ['legacy note kept']
    mission.reviewExemptionReason = LONG_REVIEW_REASON
  })
  const legacy = await tower.load({ persist: false })
  assert.equal(Object.hasOwn(legacy.plan, 'revisionLog'), false)
  assert.equal(legacy.missions.find((mission) => mission.id === 'M1').reviewExemptionReason, LONG_REVIEW_REASON)
  assert.doesNotThrow(() => validateState(structuredClone(legacy)), 'the pre-ledger schema-v5 state remains valid and readable')
  const before = await readPlanDag(tower, { includeGraph: false, revisionLimit: 10 })
  assert.equal(before.plan.revision, 3)
  assert.equal(before.planRevisions.total, 0)
  assert.deepEqual(before.planRevisions.entries, [])
  const missing = await readPlanDag(tower, { revision: 3, includeGraph: false })
  assert.equal(missing.planReplay.available, false)
  assert.equal(missing.planReplay.reason, 'not-retained')

  const edited = await hotEditPlan(tower, { expectedRevision: 3, operations: [{ op: 'retitle', missionId: 'M1', title: 'Legacy exemption revised' }], note: 'after legacy' })
  assert.equal(edited.planRevision, 4)
  const after = await tower.load({ persist: false })
  assert.equal(after.plan.revision, 4)
  assert.equal(after.plan.revisionLog.length, 1)
  assert.doesNotThrow(() => validateState(structuredClone(after)), 'the accepted hot edit + new snapshot is valid state, never state-corrupt')
  assert.equal(after.missions.find((mission) => mission.id === 'M1').notes.includes('legacy note kept'), true, 'unrelated legacy mission content stays untouched')
  const record = after.plan.revisionLog[0]
  assert.equal(record.revision, 4)
  assert.equal(record.previousRevision, 3)
  assert.equal(record.reason, 'after legacy')
  assert.equal(record.digest, digestOf(record.snapshot))
  const node = record.snapshot.nodes.find((entry) => entry.id === 'M1')
  assert.equal(node.title, 'Legacy exemption revised')
  assert.equal(node.reviewExemptionReason, LONG_REVIEW_REASON, 'the untouched legacy exemption reason is snapshotted in full')
  const replay = await readPlanDag(tower, { revision: 4, includeGraph: false })
  assert.equal(replay.planReplay.available, true)
  assert.equal(replay.planReplay.digest, record.digest)
  assert.deepEqual(replay.planReplay.snapshot, record.snapshot)
})

test('audit F363-1: legacy state content beyond hidden string caps (mission id and context) remains editable and snapshots without state-corrupt', async () => {
  // State schema/semantics type mission.id as an uncapped string and do not cap
  // mission.context; fresh plan/retask inputs truncate context to 4096, but an
  // accepted legacy state may carry longer content that the next edit snapshots.
  const legacyId = `M-legacy-${'x'.repeat(160)}`
  assert.equal(legacyId.length > 128, true, 'fixture exceeds the former hidden id bound')
  assert.equal(LONG_LEGACY_CONTEXT.length > 4096, true, 'fixture exceeds the retask/plan normalization length')
  const { tower } = await createPlanTower()
  await tower.plan({ missions: [{ title: 'Legacy long content', scope: ['src/a.js'], tasks: ['a'] }] })
  await mutatePlanState(tower, (draft) => {
    delete draft.plan.revisionLog
    draft.plan.revision = 2
    draft.plan.editSeq = 2
    const mission = draft.missions.find((entry) => entry.id === 'M1')
    mission.id = legacyId
    mission.context = LONG_LEGACY_CONTEXT
  })
  const legacy = await tower.load({ persist: false })
  assert.doesNotThrow(() => validateState(structuredClone(legacy)), 'the legacy shape is valid schema-v5 state before the edit')
  const edited = await hotEditPlan(tower, { expectedRevision: 2, operations: [{ op: 'retitle', missionId: legacyId, title: 'Legacy long content revised' }] })
  assert.equal(edited.planRevision, 3)
  const after = await tower.load({ persist: false })
  assert.doesNotThrow(() => validateState(structuredClone(after)))
  const record = after.plan.revisionLog[0]
  assert.equal(record.revision, 3)
  assert.equal(record.previousRevision, 2)
  assert.equal(record.digest, digestOf(record.snapshot))
  const node = record.snapshot.nodes.find((entry) => entry.id === legacyId)
  assert.ok(node, 'the legacy mission id is snapshotted, not rejected or dropped')
  assert.equal(node.context, LONG_LEGACY_CONTEXT, 'the complete legacy context is preserved in the replayable snapshot')
})

// hotEditPlan is imported for the atomic persistence test above.
void hotEditPlan
