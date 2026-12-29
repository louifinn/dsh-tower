// M371 / #452: legacy provenance labelling and explicit legacy resolution.
//
// Real tower_script facade + fresh reopened Tower objects over temporary Git
// repositories with realistic rc.4-era state records. Covers read-only
// projection, persisted-byte stability, tick/reopen non-mutation, ACL/input
// refusal, the explicit tower-only agent.resolveLegacy verb, stable repeats,
// conflicts, restart durability and lifecycle integration.
import './helpers/ptc-stub.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-legacy-resolution-home-'))
process.env.DSH_HOME = home

const { makeTransferHarness, planMissions } = await import('./helpers/ownership-transfer-harness.mjs')
const { callFacade, facadeRejects } = await import('./helpers/manual-ownership-harness.mjs')
const { validateState } = await import('../domain/state.js')
const { runtimeState } = await import('../host/tool-runtime.js')
const { Tower } = await import('../host/tower.js')
const { readPlanDag, readSchedulerStatus } = await import('../app/plan-control.js')
const { derivePlanRecovery } = await import('../domain/plan/recovery.js')
const { planStopGates } = await import('../domain/plan/attempts.js')
const { editClassOf } = await import('../domain/plan/edit.js')

after(() => removeTemp(home))

const CONFIG = { scheduler: { enabled: true, autoMerge: false }, review: { mode: 'off' }, spawn: { maxLiveWorkers: 4 } }
const OLD = 1_700_000_000_000
const FIXTURE_WRITE_NOW = 1_700_000_050_000
const METHOD = 'agent.resolveLegacy'

async function withHarness(fn) {
  const harness = await makeTransferHarness(CONFIG)
  const previousClock = runtimeState.deps?.clock
  try {
    return await fn(harness)
  } finally {
    if (runtimeState.deps && previousClock) runtimeState.deps.clock = previousClock
    harness.disposeAll()
    removeTemp(harness.root)
  }
}

function installClock(harness, start = OLD + 50_000) {
  let current = start
  const clock = { now: () => current }
  runtimeState.deps.clock = clock
  harness.tower.deps.clock = clock
  return { now: () => current, advance(ms) { current += ms }, set(value) { current = value } }
}

async function editState(tower, fn, now = FIXTURE_WRITE_NOW) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    fn(state, now)
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

function stateBytes(harness) {
  return fs.readFileSync(harness.tower.paths.state)
}

function activityEntries(harness) {
  const file = harness.tower.paths.activity
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim().length > 0).map((line) => {
    try { return JSON.parse(line) } catch { return { raw: line } }
  })
}

function presetExec(harness, preset, id = `agent-${preset}`) {
  return { agent: { id, session: { header: { cwd: harness.repo, agentPreset: preset } } }, signal: new AbortController().signal }
}

function roleExecs(harness) {
  const worker = presetExec(harness, 'tower-worker', 'agent-legacy-worker-other')
  const reviewer = presetExec(harness, 'tower-reviewer', 'agent-legacy-reviewer-other')
  const survey = presetExec(harness, 'tower-survey', 'agent-legacy-survey-other')
  const sandbox = presetExec(harness, 'tower-survey-sandbox', 'agent-legacy-sandbox-other')
  return { worker, reviewer, survey, sandbox }
}

/** Turn a freshly planned state into a realistic rc.4-era document with legacy records only. */
function makeLegacyFixture(state, harness) {
  const digest = state.plan.digest
  const m1 = state.missions.find((entry) => entry.id === 'M1')
  const m2 = state.missions.find((entry) => entry.id === 'M2')
  const m3 = state.missions.find((entry) => entry.id === 'M3')
  m1.status = 'active'
  m1.owner = 'legacy-worker'
  m1.updatedAt = OLD
  m2.status = 'completed'
  m2.owner = 'legacy-worker'
  m2.completedAt = OLD
  m2.updatedAt = OLD
  m3.status = 'paused'
  m3.pauseCause = 'user'
  m3.updatedAt = OLD
  state.roster = [
    { name: 'legacy-worker', agentId: 'agent-legacy-worker', sessionId: 'agent-legacy-worker', parentSessionId: 'owner-1', missionId: 'M1', role: 'worker', state: 'inactive', reservedAt: OLD, spawnedAt: OLD },
    { name: 'legacy-reviewer', agentId: 'agent-legacy-reviewer', sessionId: 'agent-legacy-reviewer', parentSessionId: 'owner-1', missionId: 'M2', role: 'reviewer', state: 'inactive', reservedAt: OLD, spawnedAt: OLD },
  ]
  state.reviews = [
    { id: 'R-legacy-M1-1', missionId: 'M1', branch: 'tower/M1', status: 'clean', mergeVerdict: 'merge', reviewer: 'legacy-reviewer', findings: [], at: OLD },
    { id: 'R-legacy-M2-1', missionId: 'M2', branch: 'tower/M2', status: 'clean', mergeVerdict: 'merge', reviewer: 'legacy-reviewer', findings: [], at: OLD },
  ]
  state.attempts = []
  state.plan.digest = digest
  state.plan.updatedAt = OLD
  state.plan.reviews = [
    { id: 'pr-legacy-1', revision: state.plan.revision, round: 1, reviewer: 'legacy-plan-reviewer', verdict: 'pass', findings: [], suggestions: [], risks: [], questions: [], at: OLD, digest },
  ]
  state.plan.review = { revision: state.plan.revision, status: 'passed', round: 1, startedAt: OLD, decidedAt: OLD, digest, reviewId: 'pr-legacy-1', passedBy: 'reviewer' }
  delete state.plan.revisionLog
  delete state.plan.attemptLog
  delete state.plan.attemptSeq
  delete state.plan.evidenceLog
  delete state.plan.evidenceSeq
  delete state.plan.legacyResolutions
  void harness
}

async function makeLegacyHarness(harness, options = {}) {
  await planMissions(harness, [
    { title: 'Legacy active', scope: ['src/a.js'], tasks: ['a'] },
    { title: 'Legacy completed', scope: ['src/b.js'], tasks: ['b'] },
    { title: 'Legacy paused', scope: ['README.md'], tasks: ['c'] },
  ])
  await editState(harness.tower, (state) => {
    makeLegacyFixture(state, harness)
    if (typeof options.mutate === 'function') options.mutate(state)
  })
  const clock = installClock(harness)
  return clock
}

function validInput(overrides = {}) {
  return {
    missionId: 'M1',
    outcome: 'stopped',
    reason: 'rc.4 legacy active node was abandoned by the old process; operator attests it stopped',
    callRef: 'legacy-stop-1',
    ...overrides,
  }
}

async function resolveLegacy(harness, input, exec = harness.exec) {
  return callFacade(harness.tools, `tower.${METHOD}(${JSON.stringify(input)})`, exec)
}

// ---------------------------------------------------------------------------
// Read-time legacy/unknown-provenance projection; persisted bytes unchanged
// ---------------------------------------------------------------------------

test('#452 reads label legacy rc.4 records as legacy/unknown-provenance without rewriting persisted state; reopen and ticks never auto-mutate them', async () => {
  await withHarness(async (harness) => {
    await makeLegacyHarness(harness)
    const beforeBytes = stateBytes(harness)
    const before = await harness.tower.load({ persist: false })
    const beforeActivity = activityEntries(harness).length

    const dag = await callFacade(harness.tools, 'tower.mission.planDag({})', harness.exec)
    const status = await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', harness.exec)
    for (const surface of [['planDag', dag], ['schedulerStatus', status]]) {
      const [name, view] = surface
      const projection = view.legacyProvenance
      assert.ok(projection && projection.nodes, `${name}: legacyProvenance projection present`)
      assert.deepEqual(Object.keys(projection.nodes).sort(), ['M1', 'M2', 'M3'], `${name}: only legacy records are labelled`)
      const m1 = projection.nodes.M1
      assert.equal(m1.provenance, 'legacy', name)
      assert.equal(m1.label, 'legacy / unknown-provenance', name)
      assert.equal(m1.classification, 'legacy-active-unowned', name)
      assert.equal(m1.unresolved, true, name)
      assert.equal(m1.resolved, false, name)
      assert.equal(Object.hasOwn(m1, 'resolution'), false, name)
      assert.deepEqual(m1.operatorAction, { method: 'agent.resolveLegacy', args: { missionId: 'M1' } }, name)
      assert.match(m1.nextAction, /legacy active-unowned/i, name)
      assert.match(m1.nextAction, /agent\.resolveLegacy/, name)
      assert.equal(Object.hasOwn(m1, 'owner'), false, `${name}: no invented owner`)
      assert.equal(Object.hasOwn(m1, 'attemptId'), false, `${name}: no invented attempt`)
      assert.equal(Object.hasOwn(m1, 'confirmedStop'), false, `${name}: no confirmed stop`)
      assert.equal(projection.nodes.M2.classification, 'legacy-completed', name)
      assert.equal(projection.nodes.M2.historicalOnly, true, name)
      assert.equal(projection.nodes.M2.operatorAction, undefined, name)
      assert.match(projection.nodes.M2.nextAction, /historical only/i, name)
      assert.equal(projection.nodes.M3.classification, 'legacy-unstarted', name)
      assert.equal(projection.nodes.M3.unresolved, false, name)
      assert.equal(projection.nodes.M3.operatorAction, undefined, name)
      assert.deepEqual(projection.reviews.plan.map((row) => row.id), ['pr-legacy-1'], name)
      assert.deepEqual(projection.reviews.mission.map((row) => row.id), ['R-legacy-M1-1', 'R-legacy-M2-1'], name)
      for (const row of [...projection.reviews.plan, ...projection.reviews.mission]) {
        assert.equal(row.historicalOnly, true, name)
        assert.equal(row.authorisesNewAttempt, false, name)
        assert.equal(row.authorisesNewWork, false, name)
      }
    }
    // Old reviews/records remain readable historical facts on the existing surfaces.
    assert.equal(typeof dag.planReview, 'object')
    assert.ok(dag.reviews.some((row) => row.id === 'pr-legacy-1'))
    assert.equal(dag.reviews.find((row) => row.id === 'pr-legacy-1').verdict, 'pass')
    assert.equal(status.recovery.M1, undefined, 'no attempt-derived recovery is fabricated for a legacy node')

    assert.deepEqual(stateBytes(harness), beforeBytes, 'ordinary reads never write the persisted rc.4 document')
    assert.equal((await harness.tower.load({ persist: false })).revision, before.revision)
    assert.equal(activityEntries(harness).length, beforeActivity)

    // Fresh open (upgrade/reopen path) neither writes nor relabels anything as authoritative.
    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.deepEqual(reloaded, before, 'reopen loads the rc.4 document unchanged')
    assert.deepEqual(stateBytes(harness), beforeBytes, 'reopen writes nothing')
    const reopenedDag = await readPlanDag(reopened, {})
    const reopenedStatus = await readSchedulerStatus(reopened, {})
    assert.equal(reopenedDag.legacyProvenance.nodes.M1.classification, 'legacy-active-unowned')
    assert.equal(reopenedStatus.legacyProvenance.nodes.M1.classification, 'legacy-active-unowned')
    assert.equal(reopenedStatus.legacyProvenance.nodes.M2.historicalOnly, true)
    assert.deepEqual(stateBytes(harness), beforeBytes, 'pure reopened reads write nothing')

    // An ordinary scheduler tick must not pause/freeze/abandon/retry/delete legacy records or fabricate attempts.
    harness.tower = reopened
    const tick = await harness.tick({ now: OLD + 60_000 })
    assert.deepEqual(tick.executed ?? [], [], 'no scheduled action executed for legacy nodes')
    assert.deepEqual(tick.actions ?? [], [], 'no spawn/review/merge action proposed for legacy nodes')
    const afterTick = await harness.tower.load({ persist: false })
    assert.deepEqual(afterTick.missions, before.missions, 'legacy mission records are untouched by a tick (no status, owner, task, note or updatedAt rewrite)')
    assert.deepEqual(afterTick.reviews, before.reviews, 'old reviews remain historical facts')
    assert.deepEqual(afterTick.roster, before.roster, 'stale legacy roster rows are not rewritten')
    assert.equal(afterTick.plan.revision, before.plan.revision, 'no plan revision minted')
    assert.equal(afterTick.plan.revisionLog, undefined)
    assert.equal(afterTick.plan.attemptLog, undefined, 'no synthetic attempt ledger or synthetic legacy attempt')
    assert.equal(afterTick.plan.attemptSeq, undefined)
    assert.equal(afterTick.plan.evidenceLog, undefined, 'no synthetic evidence')
    assert.equal(afterTick.plan.evidenceSeq, undefined)
    assert.equal(afterTick.plan.legacyResolutions, undefined, 'tick never auto-resolves legacy state')
    assert.deepEqual(afterTick.plan.reviews, before.plan.reviews)
    assert.deepEqual(afterTick.plan.review, before.plan.review)
    assert.equal((afterTick.attempts ?? []).length, 0, 'no operational attempt row fabricated')
    assert.equal(/"confirmedStop"|"confirmed-stopped"|confirmed-stop/.test(JSON.stringify(afterTick)), false, 'no confirmed-stop fact appears in state')
    assert.equal(harness.subagents.activations.length, 0, 'no Host launch or retry was requested')
    const afterStatus = await readSchedulerStatus(harness.tower, {})
    assert.equal(afterStatus.legacyProvenance.nodes.M1.classification, 'legacy-active-unowned', 'still labelled unresolved legacy after tick')
    assert.equal(afterStatus.legacyProvenance.nodes.M1.resolved, false)
    assert.equal(afterStatus.recovery.M1, undefined)
    assert.equal(afterStatus.recovery.M2, undefined)
  })
})

test('#452 mixed state: a new authoritative node beside legacy records is not labelled legacy; old completed node old reviews stay historical only', async () => {
  await withHarness(async (harness) => {
    await makeLegacyHarness(harness)
    const before = await harness.tower.load({ persist: false })
    const added = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: before.plan.revision, operations: [{ op: 'add', mission: { title: 'New authoritative node', kind: 'build', scope: ['README.md'], tasks: ['d'], deps: ['M3'] } }], note: 'new work after upgrade' })})`, harness.exec)
    assert.equal(added.ok, true, added.output)
    let state = await harness.tower.load({ persist: false })
    const newId = state.missions.find((entry) => entry.title === 'New authoritative node').id
    assert.equal(newId, 'M4')
    assert.equal(state.plan.revision, 2)
    assert.equal(state.plan.revisionLog.length, 1)
    assert.equal(state.plan.legacyResolutions, undefined)
    // Spawn an authoritative manual attempt on the new node (real facade path).
    harness.subagents.setHold(true)
    const spawned = await callFacade(harness.tools, `tower.agent.spawn(${JSON.stringify({ missionId: newId, reason: 'new authoritative manual work' })})`, harness.exec)
    assert.equal(spawned.ok, true, spawned.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.attemptLog.length, 1)
    assert.equal(state.plan.attemptLog[0].missionId, newId)
    assert.equal(state.plan.attemptLog[0].owner, 'manual')
    const dag = await readPlanDag(harness.tower, {})
    assert.deepEqual(Object.keys(dag.legacyProvenance.nodes).sort(), ['M1', 'M2', 'M3'], 'new authoritative node with durable attempt is not legacy-labelled')
    assert.equal(dag.legacyProvenance.nodes.M1.classification, 'legacy-active-unowned')
    assert.equal(dag.legacyProvenance.nodes.M2.classification, 'legacy-completed')
    assert.equal(dag.legacyProvenance.nodes.M2.historicalOnly, true)
    assert.deepEqual(dag.legacyProvenance.reviews.plan.map((row) => row.id), ['pr-legacy-1'], 'new revision has no legacy-labelled plan review')
    assert.equal(state.plan.attemptLog.length, 1)
    // The authoritative active node is not an unresolved legacy record: resolveLegacy refuses untouched.
    const beforeRefusal = stateBytes(harness)
    const refused = await resolveLegacy(harness, validInput({ missionId: newId, outcome: 'stopped', reason: 'not legacy, already owned' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.fields.code, 'invalid-transition')
    assert.equal(refused.fields.details.reason, 'legacy-resolution-not-applicable')
    assert.deepEqual(stateBytes(harness), beforeRefusal)
    const after = await harness.tower.load({ persist: false })
    assert.equal(after.plan.legacyResolutions, undefined)
    assert.equal(after.plan.attemptLog.length, 1)
    assert.equal(after.plan.attemptLog[0].state, 'active')
    assert.deepEqual(after.missions.find((entry) => entry.id === newId).status, 'active')
  })
})

// ---------------------------------------------------------------------------
// Legacy guard: content edits and implicit adoption refused before resolution
// ---------------------------------------------------------------------------

test('#452 unresolved legacy active-unowned: content edits and implicit ownership adoption are refused with zero mutation', async () => {
  await withHarness(async (harness) => {
    await makeLegacyHarness(harness)
    const before = await harness.tower.load({ persist: false })
    const beforeBytes = stateBytes(harness)
    const beforeActivity = activityEntries(harness).length
    const revision = before.plan.revision
    for (const op of [
      { op: 'retitle', missionId: 'M1', title: 'rewritten legacy content' },
      { op: 'retask', missionId: 'M1', tasks: ['a', 'extra'] },
      { op: 'rewire', missionId: 'M1', deps: [] },
      { op: 'defer', missionId: 'M1', deferred: true },
      { op: 'remove', missionId: 'M1' },
    ]) {
      const result = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: revision, operations: [op] })})`, harness.exec)
      assert.equal(result.ok, false, `${op.op}: refused`)
      assert.equal(result.fields.code, 'plan-edit-refused', op.op)
      assert.equal(result.fields.details.reason, 'in-progress-immutable', op.op)
      assert.equal(result.fields.details.legacyActiveUnowned, true, op.op)
      assert.equal(result.fields.details.missionId, 'M1', op.op)
      assert.match(result.output, /legacy active-unowned/i, op.op)
      assert.match(result.output, /agent\.resolveLegacy/, `${op.op}: guidance names the explicit operator verb`)
      assert.deepEqual(stateBytes(harness), beforeBytes, `${op.op}: refusal leaves state byte-identical`)
      assert.equal(activityEntries(harness).length, beforeActivity, `${op.op}: no activity row`)
    }
    // Implicit adoption remains blocked: manual spawn/takeover cannot claim the unresolved legacy owner.
    for (const [label, expression] of [
      ['spawn', `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'implicitly adopt legacy node' })})`],
      ['takeover', `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', role: 'worker' })})`],
    ]) {
      const result = await callFacade(harness.tools, expression, harness.exec)
      assert.equal(result.ok, false, `${label}: refused`)
      assert.equal(result.fields.code, 'invalid-transition', label)
      assert.equal(result.fields.details.reason, 'legacy-active-unowned', label)
      assert.match(result.output, /legacy|provenance|agent\.resolveLegacy|explicit/i, label)
      assert.deepEqual(stateBytes(harness), beforeBytes, `${label}: refusal leaves state byte-identical`)
      assert.equal((await harness.tower.load({ persist: false })).revision, before.revision)
      assert.equal(harness.subagents.activations.length, 0, `${label}: no Host launch`)
    }
    const after = await harness.tower.load({ persist: false })
    assert.equal(after.plan.attemptLog, undefined)
    assert.equal(after.plan.legacyResolutions, undefined)
    assert.equal(after.missions.find((entry) => entry.id === 'M1').status, 'active')
  })
})

// ---------------------------------------------------------------------------
// Explicit verb: ACL, validation-before-mutation and zero mutation on refusals
// ---------------------------------------------------------------------------

test('#452 agent.resolveLegacy is tower-only through the real registered facade path: worker/reviewer/survey/sandbox get not-authorized with no writes', async () => {
  await withHarness(async (harness) => {
    await makeLegacyHarness(harness)
    const beforeBytes = stateBytes(harness)
    const before = await harness.tower.load({ persist: false })
    const beforeActivity = activityEntries(harness).length
    const execs = roleExecs(harness)
    for (const [role, exec] of Object.entries(execs)) {
      const refused = await facadeRejects(harness.tools, `tower.${METHOD}(${JSON.stringify(validInput())})`, exec)
      assert.equal(refused.ok, false, role)
      assert.match(String(refused.output), /not-authorized/i, `${role}: ACL refusal is not-authorized: ${refused.output}`)
      assert.deepEqual(stateBytes(harness), beforeBytes, `${role}: no state write`)
      assert.equal((await harness.tower.load({ persist: false })).revision, before.revision, role)
      assert.equal(activityEntries(harness).length, beforeActivity, role)
    }
    // No new model-facing tool: the registered tool registry is exactly the existing set.
    const names = [...harness.tools.keys()].sort()
    assert.deepEqual(names, [
      'tower_complete', 'tower_finding', 'tower_inbox', 'tower_init', 'tower_inspect', 'tower_interrupt',
      'tower_merge', 'tower_mission', 'tower_mode', 'tower_plan', 'tower_rebase', 'tower_recover',
      'tower_script', 'tower_send', 'tower_spawn', 'tower_teardown', 'tower_verify',
    ])
    assert.equal(names.some((name) => /legacy|resolv/i.test(name)), false)
    assert.equal(harness.tools.get('tower_script').name, 'tower_script')
    // tower sees the method bindings; a worker does not (ACL-generated binding).
    const towerKeys = await callFacade(harness.tools, 'tower.agent.resolveLegacy ? Object.keys(tower.agent).includes("resolveLegacy") : false', harness.exec)
    assert.equal(towerKeys, true)
    const workerScript = await harness.tools.get('tower_script').execute({ code: 'return Object.keys(tower.agent).includes("resolveLegacy")' }, execs.worker)
    assert.equal(workerScript.ok, true, workerScript.output)
    assert.match(workerScript.output, /\bfalse\b/)
    assert.deepEqual(stateBytes(harness), beforeBytes)
  })
})

test('#452 agent.resolveLegacy validates before mutating: invalid input/mission/target refusals leave state, revision, activity and plan byte-identical', async () => {
  await withHarness(async (harness) => {
    await makeLegacyHarness(harness)
    const beforeBytes = stateBytes(harness)
    const before = await harness.tower.load({ persist: false })
    const beforeActivity = activityEntries(harness).length
    let checked = 0
    const expectUnchanged = (label) => {
      assert.deepEqual(stateBytes(harness), beforeBytes, `${label}: persisted bytes unchanged`)
      assert.equal(activityEntries(harness).length, beforeActivity, `${label}: no activity appended`)
      checked += 1
    }
    // Strict-schema refusals (thrown whole-script before the handler runs).
    for (const [label, input] of [
      ['missing missionId', { outcome: 'stopped', reason: 'valid reason' }],
      ['empty missionId', { missionId: '', outcome: 'stopped', reason: 'valid reason' }],
      ['missing outcome', { missionId: 'M1', reason: 'valid reason' }],
      ['invalid outcome', validInput({ outcome: 'paused' })],
      ['outcome type', validInput({ outcome: 1 })],
      ['missing reason', { missionId: 'M1', outcome: 'stopped' }],
      ['overlong reason', validInput({ reason: 'x'.repeat(401) })],
      ['reason type', validInput({ reason: 7 })],
      ['overlong callRef', validInput({ callRef: 'r'.repeat(201) })],
      ['callRef type', validInput({ callRef: 7 })],
      ['extra unknown key', { ...validInput(), confirmedStop: true }],
      ['snake_case key', { ...validInput(), call_ref: 'legacy' }],
    ]) {
      const refused = await facadeRejects(harness.tools, `tower.${METHOD}(${JSON.stringify(input)})`, harness.exec)
      assert.equal(refused.ok, false, label)
      assert.match(String(refused.output), /invalid-argument|missionId|outcome|reason|callRef|does not declare|requires|must be/i, label)
      expectUnchanged(label)
    }
    // Business refusals returned by the accepted handler.
    for (const [label, input, code, reason] of [
      ['unknown mission', validInput({ missionId: 'M99' }), 'mission-not-found', 'unknown mission'],
      ['missing missionId handled', validInput({ missionId: 'M404' }), 'mission-not-found', 'unknown mission'],
      ['blank reason', validInput({ reason: '   ' }), 'invalid-argument', 'operator-reason-required'],
      ['legacy completed target', validInput({ missionId: 'M2' }), 'invalid-transition', 'legacy-resolution-not-applicable'],
      ['legacy paused target', validInput({ missionId: 'M3' }), 'invalid-transition', 'legacy-resolution-not-applicable'],
      ['legacy completed abandoned target', validInput({ missionId: 'M2', outcome: 'abandoned' }), 'invalid-transition', 'legacy-resolution-not-applicable'],
    ]) {
      const refused = await resolveLegacy(harness, input)
      assert.equal(refused.ok, false, label)
      assert.equal(refused.fields.code, code, `${label}: ${refused.output}`)
      if (reason === 'unknown mission') assert.match(refused.output, /unknown mission/i, label)
      else assert.equal(refused.fields.details.reason, reason, label)
      expectUnchanged(label)
    }
    assert.equal(before.plan.legacyResolutions, undefined)
    assert.equal((await harness.tower.load({ persist: false })).plan.legacyResolutions, undefined)
    assert.equal(checked, 18)
    assert.equal(JSON.stringify(await harness.tower.load({ persist: false })).includes('legacyResolutions'), false)
  })
})

test('#452 non-plan mission and missing plan refuse agent.resolveLegacy without mutation', async () => {
  await withHarness(async (harness) => {
    const now = FIXTURE_WRITE_NOW
    await editState(harness.tower, (state) => {
      state.missions = [{ id: 'M1', title: 'Non-plan legacy mission', kind: 'build', status: 'active', scope: ['src/z.js'], tasks: [], deps: [], reviews: [], updatedAt: OLD }]
    }, now)
    const beforeBytes = stateBytes(harness)
    const before = await harness.tower.load({ persist: false })
    const beforeActivity = activityEntries(harness).length
    const refused = await resolveLegacy(harness, validInput({ missionId: 'M1' }))
    assert.equal(refused.ok, false)
    assert.equal(refused.fields.code, 'invalid-transition')
    assert.equal(refused.fields.details.reason, 'plan-node-not-plan')
    assert.match(refused.output, /plan-bearing|plan-node|not.*plan/i)
    assert.deepEqual(stateBytes(harness), beforeBytes)
    assert.equal(activityEntries(harness).length, beforeActivity)
    const state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, before.revision)
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.plan, undefined)
  })
})

// ---------------------------------------------------------------------------
// Valid stopped outcome through the real facade
// ---------------------------------------------------------------------------

test('#452 agent.resolveLegacy stopped: durable attestation, paused-for-future-work lifecycle, read projection, stable repeats, conflicts and restart durability', async () => {
  await withHarness(async (harness) => {
    const clock = await makeLegacyHarness(harness)
    const before = await harness.tower.load({ persist: false })
    const beforeActivity = activityEntries(harness).length
    const input = validInput()
    const resolved = await resolveLegacy(harness, input)
    assert.equal(resolved.ok, true, resolved.output)
    const fields = resolved.fields
    assert.equal(fields.receiptId, 'legacy-resolution-M1')
    assert.equal(fields.kind, 'plan-legacy-resolution')
    assert.equal(fields.action, 'resolve-legacy')
    assert.equal(fields.missionId, 'M1')
    assert.equal(fields.outcome, 'stopped')
    assert.equal(fields.actor, 'tower')
    assert.equal(fields.role, 'tower')
    assert.equal(fields.at, clock.now())
    assert.equal(fields.ref, 'legacy-stop-1')
    assert.equal(fields.reason, input.reason)
    assert.equal(fields.previousMissionStatus, 'active')
    assert.equal(fields.missionStatus, 'paused')
    assert.equal(fields.resolved, true)
    assert.equal(fields.duplicate, false)
    assert.equal(fields.changed, true)
    assert.equal(fields.attemptCreated, false)
    assert.equal(fields.confirmedStop, false)
    assert.equal(fields.schedulerEligible, false)
    assert.match(fields.summary, /no attempt, owner, confirmed stop or Host launch was created/i)

    // Persisted durable state: one additive attestation + existing paused lifecycle only.
    let state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, before.revision + 1)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'paused')
    assert.equal(mission.pauseCause, 'user')
    assert.equal(mission.updatedAt, clock.now())
    assert.equal(mission.owner, 'legacy-worker', 'existing rc.4 owner field is preserved')
    assert.deepEqual(mission.notes, before.missions.find((entry) => entry.id === 'M1').notes, 'stopped path does not inject prose notes')
    assert.equal(state.plan.revision, before.plan.revision, 'resolution never mints a plan revision')
    assert.equal(state.plan.digest, before.plan.digest)
    assert.equal(state.plan.updatedAt, before.plan.updatedAt)
    assert.equal(state.plan.revisionLog, undefined, 'no revision/snapshot fabricated')
    assert.equal(state.plan.attemptLog, undefined, 'no attempt fabricated')
    assert.equal(state.plan.attemptSeq, undefined)
    assert.equal(state.plan.evidenceLog, undefined)
    assert.equal(state.plan.evidenceSeq, undefined)
    assert.deepEqual(state.plan.reviews, before.plan.reviews)
    assert.deepEqual(state.plan.review, before.plan.review)
    assert.deepEqual(state.reviews, before.reviews)
    assert.deepEqual(state.roster, before.roster)
    assert.deepEqual(state.attempts, [])
    assert.equal(state.plan.legacyResolutions.length, 1)
    const attestation = state.plan.legacyResolutions[0]
    assert.deepEqual(Object.keys(attestation).sort(), ['action', 'actor', 'at', 'missionId', 'missionStatus', 'outcome', 'previousMissionStatus', 'reason', 'receiptId', 'ref', 'role'])
    assert.deepEqual(attestation, {
      action: 'resolve-legacy', receiptId: 'legacy-resolution-M1', missionId: 'M1', outcome: 'stopped', actor: 'tower', role: 'tower', at: clock.now(), ref: 'legacy-stop-1', reason: input.reason, previousMissionStatus: 'active', missionStatus: 'paused',
    })
    assert.equal(/"confirmedStop"|"confirmed-stopped"|"attemptLog"/.test(JSON.stringify(state)), false, 'no confirmed stop or attempt ledger appears anywhere in durable state')
    assert.equal(derivePlanRecovery(state).M1, undefined, 'resolution is not a real-attempt stop and creates no recovery attempt entry')
    assert.equal(planStopGates(state).M1?.stopStatus ?? planStopGates(state).M1?.confirmed ?? null, null, 'not counted as a confirmed stopped attempt')
    assert.equal(fields.confirmedStop, false)
    // Bounded operator audit action + actor-neutral activity row.
    const entries = activityEntries(harness)
    assert.equal(entries.length, beforeActivity + 1)
    const activity = entries[entries.length - 1]
    assert.equal(activity.missionId, 'M1')
    assert.equal(activity.type, 'plan.ownership')
    assert.match(activity.text, /legacy active-unowned/i)
    assert.match(activity.text, /resolved by a Tower operator as stopped/i)
    assert.match(activity.text, /no attempt, owner, confirmed stop or Host launch was created/i)
    assert.doesNotMatch(activity.text, /rc\.4 legacy active node was abandoned/, 'activity row is actor/reason neutral')
    assert.doesNotMatch(activity.text, /legacy-stop-1/)

    // Read projection (both surfaces) now shows the durable attestation and resolved paused state.
    for (const [name, view] of [
      ['planDag', await callFacade(harness.tools, 'tower.mission.planDag({})', harness.exec)],
      ['schedulerStatus', await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', harness.exec)],
    ]) {
      const entry = view.legacyProvenance.nodes.M1
      assert.equal(entry.provenance, 'legacy', name)
      assert.equal(entry.classification, 'legacy-resolved', name)
      assert.equal(entry.unresolved, false, name)
      assert.equal(entry.historicalOnly, false, name)
      assert.equal(entry.resolved, true, name)
      assert.equal(entry.operatorAction, undefined, name)
      assert.deepEqual(entry.resolution, attestation, name)
      assert.equal(entry.resolution.missionStatus, 'paused', name)
      assert.match(entry.nextAction, /paused for future planning/i, name)
      assert.match(entry.nextAction, /existing resume\/edit policy only/i, name)
    }
    // Non-operator reads keep the explicit legacy/resolved label but redact operator narratives.
    const workerView = await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', roleExecs(harness).worker)
    assert.equal(workerView.legacyProvenance.nodes.M1.resolved, true)
    assert.equal(workerView.legacyProvenance.nodes.M1.resolution.redacted, true)
    assert.equal(Object.hasOwn(workerView.legacyProvenance.nodes.M1.resolution, 'reason'), false)
    assert.equal(Object.hasOwn(workerView.legacyProvenance.nodes.M1.resolution, 'actor'), false)
    assert.equal(Object.hasOwn(workerView.legacyProvenance.nodes.M1.resolution, 'ref'), false)

    // Stable identical/same-outcome repeats: first-wins attestation, no second audit row or state churn.
    const afterResolveBytes = stateBytes(harness)
    const afterResolveRevision = state.revision
    const afterResolveActivity = activityEntries(harness).length
    clock.advance(5000)
    for (const repeat of [
      input,
      validInput({ reason: 'a different but valid repeat reason', callRef: 'legacy-stop-replay' }),
    ]) {
      const duplicate = await resolveLegacy(harness, repeat)
      assert.equal(duplicate.ok, true, duplicate.output)
      assert.equal(duplicate.fields.duplicate, true)
      assert.equal(duplicate.fields.changed, false)
      assert.equal(duplicate.fields.receiptId, 'legacy-resolution-M1')
      assert.equal(duplicate.fields.outcome, 'stopped')
      assert.equal(duplicate.fields.actor, 'tower')
      assert.equal(duplicate.fields.at, attestation.at, 'first-wins attestation time')
      assert.equal(duplicate.fields.ref, 'legacy-stop-1', 'first-wins call reference')
      assert.equal(duplicate.fields.reason, input.reason, 'first-wins reason is never rewritten')
      assert.equal(duplicate.fields.attemptCreated, false)
      assert.equal(duplicate.fields.confirmedStop, false)
      assert.match(duplicate.fields.summary, /already resolved as stopped/i)
      assert.deepEqual(stateBytes(harness), afterResolveBytes, 'repeat changes no persisted byte')
      assert.equal(activityEntries(harness).length, afterResolveActivity, 'repeat appends no second audit/activity row')
    }
    // Conflicting outcome after resolution refuses untouched.
    const conflicting = await resolveLegacy(harness, validInput({ outcome: 'abandoned', reason: 'conflicting later decision', callRef: 'legacy-conflict-1' }))
    assert.equal(conflicting.ok, false)
    assert.equal(conflicting.fields.code, 'invalid-transition')
    assert.equal(conflicting.fields.details.reason, 'legacy-resolution-conflict')
    assert.match(conflicting.output, /already explicitly resolved as stopped/i)
    assert.deepEqual(stateBytes(harness), afterResolveBytes, 'conflict refusal changes no persisted byte')
    assert.equal(activityEntries(harness).length, afterResolveActivity)
    // An invalid repeat is still validated before idempotency lookup.
    const invalidRepeat = await resolveLegacy(harness, validInput({ reason: '   ' }))
    assert.equal(invalidRepeat.ok, false)
    assert.equal(invalidRepeat.fields.code, 'invalid-argument')
    assert.deepEqual(stateBytes(harness), afterResolveBytes)

    // Restart/reopen preserves the attestation and outcome; the reopened object renders the same projection.
    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.equal(reloaded.revision, afterResolveRevision)
    assert.deepEqual(reloaded.plan.legacyResolutions, [attestation])
    assert.equal(reloaded.missions.find((entry) => entry.id === 'M1').status, 'paused')
    assert.deepEqual(stateBytes(harness), afterResolveBytes, 'reopen writes nothing')
    const reopenedDag = await readPlanDag(reopened, {})
    const reopenedStatus = await readSchedulerStatus(reopened, {})
    assert.equal(reopenedDag.legacyProvenance.nodes.M1.resolution.outcome, 'stopped')
    assert.equal(reopenedStatus.legacyProvenance.nodes.M1.resolution.at, attestation.at)
    assert.equal(reopenedStatus.legacyProvenance.nodes.M1.resolution.missionStatus, 'paused')
    assert.equal(reopenedStatus.legacyProvenance.nodes.M1.resolved, true)
    harness.tower = reopened
    const postRestartRepeat = await resolveLegacy(harness, validInput({ reason: 'repeat after restart' }))
    assert.equal(postRestartRepeat.ok, true, postRestartRepeat.output)
    assert.equal(postRestartRepeat.fields.duplicate, true)
    assert.equal(postRestartRepeat.fields.at, attestation.at)
    assert.deepEqual(stateBytes(harness), afterResolveBytes)

    // Resolution alone never starts work: a scheduler tick sees a paused node and admits nothing.
    const tick = await harness.tick({ now: clock.now() + 60_000 })
    assert.deepEqual(tick.executed ?? [], [])
    assert.deepEqual(tick.actions ?? [], [], 'no scheduled closing/retry/work action is admitted merely because the node was resolved')
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'paused')
    assert.equal(state.plan.attemptLog, undefined, 'tick did not retry or mint an attempt for the resolved node')
    assert.equal(harness.subagents.activations.length, 0, 'resolution never requested a Host launch')
    const tickStatus = await readSchedulerStatus(harness.tower, {})
    assert.equal(tickStatus.legacyProvenance.nodes.M1.resolution.outcome, 'stopped')
    assert.equal(tickStatus.legacyProvenance.nodes.M1.resolution.at, attestation.at)
    assert.equal(tickStatus.blocked.some((row) => row.missionId === 'M1' && row.reason === 'paused'), true, 'paused node is scheduled as paused, not as legacy active-unowned')

    // After stopped, existing paused-node hot-edit rules apply: legal ops work, invalid ops still refuse.
    state = await harness.tower.load({ persist: false })
    assert.equal(editClassOf(state.missions.find((entry) => entry.id === 'M1')), 'editable', 'same editability class as an ordinary paused node')
    const revisionBeforeEdit = state.plan.revision
    const invalidPausedEdit = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: revisionBeforeEdit, operations: [{ op: 'rewire', missionId: 'M1', deps: ['M99'] }] })})`, harness.exec)
    assert.equal(invalidPausedEdit.ok, false, 'paused-node rules still refuse invalid edits')
    assert.equal(invalidPausedEdit.fields.code, 'plan-edit-refused')
    assert.equal(invalidPausedEdit.fields.details.reason, 'missing-dependency')
    const edited = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: revisionBeforeEdit, operations: [{ op: 'retitle', missionId: 'M1', title: 'Legacy active (operator resolved paused)' }, { op: 'retask', missionId: 'M1', tasks: ['a', 'future work after resume'] }] })})`, harness.exec)
    assert.equal(edited.ok, true, edited.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.plan.revision, revisionBeforeEdit + 1, 'ordinary hot edit after resolution works under existing rules')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'paused', 'editing content of a paused node does not auto-start it')
    assert.deepEqual(state.plan.legacyResolutions, [attestation], 'attestation stays immutable through later edits')
    const resumed = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: state.plan.revision, operations: [{ op: 'resume', missionId: 'M1' }] })})`, harness.exec)
    assert.equal(resumed.ok, true, resumed.output)
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'planned', 'existing resume policy moves paused -> planned; resolution itself granted nothing')
    assert.equal(state.plan.attemptLog, undefined, 'hotEdit/resume produced no attempt')
  })
})

// ---------------------------------------------------------------------------
// Valid abandoned outcome through the real facade
// ---------------------------------------------------------------------------

test('#452 agent.resolveLegacy abandoned: existing abandon lifecycle, terminal rules, stable repeats/conflicts and restart durability', async () => {
  await withHarness(async (harness) => {
    const clock = await makeLegacyHarness(harness, {
      mutate(state) {
        state.missions[0].tasks = [{ text: 'legacy running task', status: 'in_progress' }]
      },
    })
    const before = await harness.tower.load({ persist: false })
    const input = validInput({ outcome: 'abandoned', reason: 'rc.4 legacy active record was never completed; operator abandons it', callRef: 'legacy-abandon-1' })
    const resolved = await resolveLegacy(harness, input)
    assert.equal(resolved.ok, true, resolved.output)
    const fields = resolved.fields
    assert.equal(fields.receiptId, 'legacy-resolution-M1')
    assert.equal(fields.outcome, 'abandoned')
    assert.equal(fields.actor, 'tower')
    assert.equal(fields.role, 'tower')
    assert.equal(fields.at, clock.now())
    assert.equal(fields.ref, 'legacy-abandon-1')
    assert.equal(fields.reason, input.reason)
    assert.equal(fields.previousMissionStatus, 'active')
    assert.equal(fields.missionStatus, 'abandoned')
    assert.equal(fields.duplicate, false)
    assert.equal(fields.changed, true)
    assert.equal(fields.attemptCreated, false)
    assert.equal(fields.confirmedStop, false)
    assert.equal(fields.schedulerEligible, false)

    let state = await harness.tower.load({ persist: false })
    assert.equal(state.revision, before.revision + 1)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'abandoned')
    assert.equal(mission.pauseCause, undefined)
    assert.equal(mission.updatedAt, clock.now())
    assert.equal(mission.owner, 'legacy-worker')
    assert.ok(mission.notes.includes(input.reason), 'existing abandon lifecycle records the required reason note')
    assert.deepEqual(mission.tasks, [{ text: 'legacy running task', status: 'open' }], 'existing abandon lifecycle returns the running task to open')
    assert.equal(state.plan.revision, before.plan.revision)
    assert.equal(state.plan.digest, before.plan.digest)
    assert.equal(state.plan.updatedAt, before.plan.updatedAt)
    assert.equal(state.plan.attemptLog, undefined)
    assert.equal(state.plan.attemptSeq, undefined)
    assert.equal(state.plan.evidenceLog, undefined)
    assert.equal(state.plan.revisionLog, undefined)
    assert.deepEqual(state.reviews, before.reviews)
    assert.equal(state.plan.legacyResolutions.length, 1)
    const attestation = state.plan.legacyResolutions[0]
    assert.deepEqual(Object.keys(attestation).sort(), ['action', 'actor', 'at', 'missionId', 'missionStatus', 'outcome', 'previousMissionStatus', 'reason', 'receiptId', 'ref', 'role'])
    assert.equal(attestation.outcome, 'abandoned')
    assert.equal(attestation.missionStatus, 'abandoned')
    assert.equal(/"confirmedStop"|"confirmed-stopped"|"attemptLog"/.test(JSON.stringify(state)), false)
    assert.equal(derivePlanRecovery(state).M1, undefined)
    assert.equal(planStopGates(state).M1?.confirmed ?? null, null)

    // Projection after abandoned: resolved terminal history, no advertised resolving verb.
    for (const view of [
      await callFacade(harness.tools, 'tower.mission.planDag({})', harness.exec),
      await callFacade(harness.tools, 'tower.mission.schedulerStatus({})', harness.exec),
    ]) {
      const entry = view.legacyProvenance.nodes.M1
      assert.equal(entry.classification, 'legacy-resolved')
      assert.equal(entry.resolved, true)
      assert.equal(entry.unresolved, false)
      assert.equal(entry.historicalOnly, true)
      assert.equal(entry.operatorAction, undefined)
      assert.deepEqual(entry.resolution, attestation)
      assert.equal(entry.resolution.missionStatus, 'abandoned')
      assert.match(entry.nextAction, /terminal history/i)
      assert.match(entry.nextAction, /no attempt\/owner\/stop invented/i)
    }

    // Terminal rules: every content/lifecycle hot edit is refused like any abandoned node.
    const afterAbandonBytes = stateBytes(harness)
    const revision = state.plan.revision
    for (const op of [
      { op: 'retitle', missionId: 'M1', title: 'reopen attempted' },
      { op: 'retask', missionId: 'M1', tasks: ['reopen attempted'] },
      { op: 'resume', missionId: 'M1' },
      { op: 'annotate', missionId: 'M1', note: 'reopen attempted' },
      { op: 'remove', missionId: 'M1' },
    ]) {
      const result = await callFacade(harness.tools, `tower.mission.hotEdit(${JSON.stringify({ expectedRevision: revision, operations: [op] })})`, harness.exec)
      assert.equal(result.ok, false, `${op.op}: abandoned node is terminal`)
      assert.equal(result.fields.code, 'plan-edit-refused', op.op)
      assert.equal(result.fields.details.reason, 'terminal-immutable', op.op)
      assert.deepEqual(stateBytes(harness), afterAbandonBytes)
    }
    for (const [label, expression] of [
      ['spawn', `tower.agent.spawn(${JSON.stringify({ missionId: 'M1', reason: 'try to reopen abandoned legacy node' })})`],
      ['takeover', `tower.agent.takeover(${JSON.stringify({ missionId: 'M1', role: 'worker' })})`],
    ]) {
      const result = await callFacade(harness.tools, expression, harness.exec)
      assert.equal(result.ok, false, `${label}: terminal node refused`)
      assert.equal(result.fields.code, 'invalid-transition', label)
      assert.deepEqual(stateBytes(harness), afterAbandonBytes)
    }
    assert.equal(harness.subagents.activations.length, 0)

    // Same-outcome repeat returns the durable attestation; conflicting stopped refuses untouched.
    const afterActivity = activityEntries(harness).length
    clock.advance(5000)
    const duplicate = await resolveLegacy(harness, validInput({ outcome: 'abandoned', reason: 'different repeat reason', callRef: 'legacy-abandon-replay' }))
    assert.equal(duplicate.ok, true, duplicate.output)
    assert.equal(duplicate.fields.duplicate, true)
    assert.equal(duplicate.fields.changed, false)
    assert.equal(duplicate.fields.at, attestation.at)
    assert.equal(duplicate.fields.reason, input.reason)
    assert.equal(duplicate.fields.ref, 'legacy-abandon-1')
    assert.deepEqual(stateBytes(harness), afterAbandonBytes)
    assert.equal(activityEntries(harness).length, afterActivity)
    const conflict = await resolveLegacy(harness, validInput({ outcome: 'stopped', reason: 'conflicting stop after abandon', callRef: 'legacy-abandon-conflict' }))
    assert.equal(conflict.ok, false)
    assert.equal(conflict.fields.code, 'invalid-transition')
    assert.equal(conflict.fields.details.reason, 'legacy-resolution-conflict')
    assert.deepEqual(stateBytes(harness), afterAbandonBytes)
    assert.equal(activityEntries(harness).length, afterActivity)

    // Restart preserves the abandoned outcome and attestation; tick never starts or retries it.
    const reopened = await Tower.open(harness.repo)
    const reloaded = await reopened.load({ persist: false })
    assert.deepEqual(reloaded.plan.legacyResolutions, [attestation])
    assert.equal(reloaded.missions.find((entry) => entry.id === 'M1').status, 'abandoned')
    assert.deepEqual(stateBytes(harness), afterAbandonBytes)
    harness.tower = reopened
    const tick = await harness.tick({ now: clock.now() + 60_000 })
    assert.deepEqual(tick.executed ?? [], [])
    assert.deepEqual(tick.actions ?? [], [])
    state = await harness.tower.load({ persist: false })
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'abandoned')
    assert.equal(state.plan.attemptLog, undefined)
    assert.deepEqual(state.plan.legacyResolutions, [attestation])
    assert.equal(harness.subagents.activations.length, 0)
  })
})
