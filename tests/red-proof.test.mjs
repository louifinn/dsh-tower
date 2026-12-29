import './helpers/ptc-stub.mjs'
// #342: red-proof receipts. A regression test that actually fails at the
// mission base commit and passes at the tip is recorded as bounded,
// attributable evidence on tower_verify {kind:"red"}; a test that also passes
// at base is not-red and stores nothing; admissibility binds mission, base and
// tip; tower_complete and preflight distinguish a bare claim from a verified
// receipt.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { Tower } from '../host/tower.js'
import {
  RED_CLAIM_PATTERN,
  RED_PROOF_WARNING,
  failedTestNames,
  isRedProofReceipt,
  redClaimText,
  redProofAdmissibility,
  redProofCitationProblem,
  redProofVerdict,
} from '../domain/evidence-red.js'
import { checkResolutions, unverifiedCheckWarnings } from '../domain/gate.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeCtx() {
  const tools = new Map()
  let childSeq = 0
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => {
      childSeq += 1
      return { childId: 'child-' + childSeq, result: new Promise(() => {}) }
    },
    sendMessage: async () => {},
    listDescendants: async () => [],
  }
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }, { id: 'tower-survey-sandbox' }] }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      return undefined
    },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, guard() { return () => {} }, restrict() {} },
    systemPrompt: { section() {} },
    inject(_deps, callback) { callback(ctx) },
  }
  return { ctx, tools }
}

async function readMission(repo, missionId) {
  const tower = await Tower.open(repo)
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === missionId)
  return { ...mission, testRuns: mission.testRuns ?? [], redProofs: mission.redProofs ?? [] }
}

function redTemps() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('dsh-tower-red-')).sort()
}

async function makeRedFixture({ withOther = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-redproof-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.writeFileSync(path.join(repo, 'src', 'add.mjs'), 'export function add(a, b) { return a - b } // bug at base\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed with the buggy add'])
  const baseCommit = git(repo, ['rev-parse', 'HEAD'])

  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  const call = (name, args, exec = towerExec) => {
    const tool = tools.get(name)
    assert.ok(tool, name + ' is registered')
    return tool.execute(args, exec)
  }
  await call('tower_init', { repoRoot: repo })
  const missions = [
    { title: 'Red proof mission', scope: ['src/**', 'tests/**'], tasks: ['fix the bug with a regression test'], kind: 'build' },
  ]
  if (withOther) missions.push({ title: 'Other mission', scope: ['src/**', 'tests/**'], tasks: ['another fix'], kind: 'build' })
  const planned = await call('tower_plan', { repoRoot: repo, missions })
  const missionId = planned.missions[0].id
  const otherMissionId = withOther ? planned.missions[1].id : null
  const worker = await call('tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
  const workerExec = { agent: { id: worker.agentId } }
  const worktree = worker.worktree.path

  fs.writeFileSync(path.join(worktree, 'src', 'add.mjs'), 'export function add(a, b) { return a + b }\n')
  fs.writeFileSync(path.join(worktree, 'src', 'feature.mjs'), 'export function feature() { return 42 }\n')
  fs.mkdirSync(path.join(worktree, 'tests'), { recursive: true })
  fs.writeFileSync(
    path.join(worktree, 'tests', 'add.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\ntest('adds two numbers with the fix', () => assert.equal(add(2, 3), 5))\n",
  )
  fs.writeFileSync(
    path.join(worktree, 'tests', 'vacuous.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('also passes at base', () => assert.ok(true))\n",
  )
  fs.writeFileSync(
    path.join(worktree, 'tests', 'load.test.mjs'),
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { feature } from '../src/feature.mjs'\ntest('new feature returns 42', () => assert.equal(feature(), 42))\n",
  )
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', 'fix add and add regression, vacuous and load-crash tests'])
  const tip = git(worktree, ['rev-parse', 'HEAD'])
  await call('tower_mission', { repoRoot: repo, missionId, taskDone: 'fix the bug with a regression test' })

  let other = null
  if (withOther) {
    const otherWorker = await call('tower_spawn', { repoRoot: repo, missionId: otherMissionId, role: 'worker' })
    const otherWorktree = otherWorker.worktree.path
    fs.writeFileSync(path.join(otherWorktree, 'src', 'add.mjs'), 'export function add(a, b) { return a + b }\n')
    fs.mkdirSync(path.join(otherWorktree, 'tests'), { recursive: true })
    fs.writeFileSync(
      path.join(otherWorktree, 'tests', 'm2.test.mjs'),
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add } from '../src/add.mjs'\ntest('other mission adds four and five', () => assert.equal(add(4, 5), 9))\n",
    )
    git(otherWorktree, ['add', '-A'])
    git(otherWorktree, ['commit', '-m', 'other mission fix and regression test'])
    await call('tower_mission', { repoRoot: repo, missionId: otherMissionId, taskDone: 'another fix' })
    other = { missionId: otherMissionId, worker: otherWorker, workerExec: { agent: { id: otherWorker.agentId } }, worktree: otherWorktree, tip: git(otherWorktree, ['rev-parse', 'HEAD']) }
  }

  return { root, repo, tools, call, towerExec, baseCommit, missionId, otherMissionId, other, worker, workerExec, worktree, tip }
}

// ---------------------------------------------------------------------------
// Pure red condition and claim detection
// ---------------------------------------------------------------------------

test('#342 red condition: only a named failing base test plus a green tip is red', () => {
  const greenTip = { exitCode: 0, status: 'passed', tests: [{ name: 'regression', ok: true }] }
  const failingBase = { exitCode: 1, status: 'failed', tests: [{ name: 'control', ok: true }, { name: 'regression', ok: false }] }
  const red = redProofVerdict({ test: 'tests/regression.test.mjs', tip: greenTip, base: failingBase })
  assert.equal(red.outcome, 'red')
  assert.equal(red.red, true)
  assert.deepEqual(red.failed, ['regression'], 'only the failing named test is recorded')

  const vacuous = redProofVerdict({
    test: 'tests/vacuous.test.mjs',
    tip: greenTip,
    base: { exitCode: 0, status: 'passed', tests: [{ name: 'always green', ok: true }] },
  })
  assert.equal(vacuous.outcome, 'not-red')
  assert.equal(vacuous.red, false)
  assert.deepEqual(vacuous.failed, [])
  assert.match(vacuous.reason, /also passes at the base/)

  const loadCrash = redProofVerdict({
    test: 'tests/load.test.mjs',
    tip: greenTip,
    base: { exitCode: 1, status: 'failed', tests: [{ name: 'tests/load.test.mjs', ok: false }] },
  })
  assert.equal(loadCrash.outcome, 'inconclusive', 'a synthetic file-level crash point is not a failing test')
  assert.equal(loadCrash.red, false)
  assert.deepEqual(loadCrash.failed, [])
  assert.match(loadCrash.reason, /load\/import crash/)
  assert.deepEqual(failedTestNames([{ name: 'load.test.mjs', ok: false }, { name: './tests/load.test.mjs', ok: false }], 'tests/load.test.mjs'), [])

  const noPoints = redProofVerdict({ test: 'tests/load.test.mjs', tip: greenTip, base: { exitCode: 1, status: 'failed', tests: [] } })
  assert.equal(noPoints.outcome, 'inconclusive')
  assert.equal(noPoints.red, false)

  const zeroExitWithFailedPoint = redProofVerdict({
    test: 'tests/regression.test.mjs',
    tip: greenTip,
    base: { exitCode: 0, status: 'passed', tests: [{ name: 'regression', ok: false }] },
  })
  assert.equal(zeroExitWithFailedPoint.red, false, 'a base run that exited 0 was not a red run')

  const tipFailed = redProofVerdict({
    test: 'tests/regression.test.mjs',
    tip: { exitCode: 1, status: 'failed', tests: [{ name: 'regression', ok: false }] },
    base: failingBase,
  })
  assert.equal(tipFailed.outcome, 'tip-failed')
  assert.equal(tipFailed.red, false)

  const tipInconclusive = redProofVerdict({
    test: 'tests/regression.test.mjs',
    tip: { exitCode: 0, status: 'inconclusive', tests: [] },
    base: failingBase,
  })
  assert.equal(tipInconclusive.red, false, 'a tip that executed no test is never green')
})

test('#342 claim detection reads name, command and evidence only, with pinned phrases', () => {
  for (const phrase of ['red proof', 'RED-PROOF recorded', 'redproof', 'fails at base', 'fails at the base commit', 'failing on base', 'fails without the fix', 'fails without the change', 'red at base', 'red -> green', 'red→green']) {
    assert.ok(RED_CLAIM_PATTERN.test(phrase), phrase + ' is a red claim')
  }
  for (const phrase of ['passes at base', 'one plus one passes', 'tests green at tip', 'no regression observed']) {
    assert.equal(RED_CLAIM_PATTERN.test(phrase), false, phrase + ' is not a red claim')
  }
  assert.equal(redClaimText({ name: 'regression', evidence: 'red proof: fails at the base commit' }), 'red proof: fails at the base commit')
  assert.equal(redClaimText({ name: 'regression', evidence: 'fails at base' }), 'fails at base')
  assert.equal(redClaimText({ name: 'regression', evidence: 'plain pass at tip' }), null)
})

// ---------------------------------------------------------------------------
// Pure admissibility and warning states
// ---------------------------------------------------------------------------

const BASE = 'b'.repeat(40)
const OTHER_BASE = 'e'.repeat(40)
const TIP = 'c'.repeat(40)
const NEW_TIP = 'd'.repeat(40)

function receipt(overrides = {}) {
  return {
    id: 'red-1',
    missionId: 'M1',
    test: 'tests/regression.test.mjs',
    baseCommit: BASE,
    tipCommit: TIP,
    baseResult: { exitCode: 1, summary: '1 failed: breaks at base', failed: ['breaks at base'] },
    tipResult: { exitCode: 0, passed: true, count: 1 },
    at: 1700000000000,
    by: 'worker-1',
    role: 'worker',
    agentId: 'agent-worker-1',
    ...overrides,
  }
}

function pureMission(overrides = {}) {
  return {
    id: 'M1',
    kind: 'build',
    owner: 'worker-1',
    worktree: { path: '/tmp/wt', branch: 'mission/m1', baseCommit: BASE },
    testRuns: [],
    completionReport: { checks: [] },
    ...overrides,
  }
}

test('#342 admissibility binds mission, base, tip and the red shape; tampering is never verified', () => {
  const mission = pureMission()
  const valid = receipt()
  assert.equal(isRedProofReceipt(valid), true)
  assert.equal(redProofAdmissibility(valid, mission, TIP).state, 'verified')
  assert.equal(redProofAdmissibility(valid, mission, null).state, 'verified', 'without a tip the receipt is judged at the tip it recorded')
  assert.equal(redProofAdmissibility(valid, mission, NEW_TIP).state, 'stale')

  const notRed = receipt({ baseResult: { exitCode: 0, summary: '1 passed', failed: [] } })
  assert.equal(isRedProofReceipt(notRed), false)
  const atBounds = receipt({ baseResult: { exitCode: 1, summary: 'x'.repeat(240), failed: Array.from({ length: 20 }, () => 'x'.repeat(200)) } })
  assert.equal(isRedProofReceipt(atBounds), true, 'the guards accept exactly 20 names of 200 chars and a 240-char summary')
  assert.equal(isRedProofReceipt(receipt({ baseResult: { ...receipt().baseResult, failed: Array.from({ length: 21 }, (_, index) => 'fails ' + index) } })), false, 'more than 20 failed names is outside the receipt shape')
  assert.equal(isRedProofReceipt(receipt({ baseResult: { ...receipt().baseResult, failed: ['x'.repeat(201)] } })), false, 'a failed name over 200 characters is outside the receipt shape')
  assert.equal(isRedProofReceipt(receipt({ baseResult: { ...receipt().baseResult, summary: 'x'.repeat(241) } })), false, 'a summary over 240 characters is outside the receipt shape')
  assert.equal(isRedProofReceipt(receipt({ baseResult: { ...receipt().baseResult, summary: 'line one\nline two' } })), false, 'a multi-line summary is outside the receipt shape')
  assert.equal(isRedProofReceipt(receipt({ tipResult: { exitCode: 0, passed: true, count: 0 } })), false, 'a recorded count below one is not green')
  assert.equal(redProofAdmissibility(notRed, mission, TIP).state, 'not-red')

  const wrongBase = receipt({ baseCommit: OTHER_BASE })
  assert.equal(redProofAdmissibility(wrongBase, mission, TIP).state, 'base-mismatch')
  const foreign = receipt({ missionId: 'M2' })
  assert.equal(redProofAdmissibility(foreign, mission, TIP).state, 'foreign')
  const otherWorker = receipt({ by: 'worker-2' })
  assert.equal(redProofAdmissibility(otherWorker, mission, TIP).state, 'inadmissible')
  const noFailed = receipt({ baseResult: { exitCode: 1, summary: 'crash', failed: [] } })
  assert.equal(redProofAdmissibility(noFailed, mission, TIP).state, 'not-red')

  const m1 = pureMission({ redProofs: [valid] })
  const m2 = pureMission({ id: 'M2', owner: 'worker-2', redProofs: [receipt({ id: 'red-2', missionId: 'M2', by: 'worker-2' })] })
  assert.equal(redProofCitationProblem('red-1', m1, [m1, m2]), null)
  assert.match(redProofCitationProblem('red-2', m1, [m1, m2]), /belongs to mission M2, not M1/)
  assert.match(redProofCitationProblem('red-9', m1, [m1, m2]), /not a recorded red-proof receipt of mission M1/)
})

test('#342 warnings distinguish a claimed red proof, a verified receipt and each inadmissible citation', () => {
  const mission = pureMission({
    redProofs: [
      receipt(),
      receipt({ id: 'red-2', tipCommit: NEW_TIP }),
      receipt({ id: 'red-3', missionId: 'M2' }),
      receipt({ id: 'red-4', baseCommit: OTHER_BASE }),
      receipt({ id: 'red-5', baseResult: { exitCode: 0, summary: '1 passed', failed: [] } }),
    ],
    completionReport: {
      checks: [
        { name: 'verified regression', evidence: 'red proof: fails at base without the fix', redProofId: 'red-1' },
        { name: 'claimed regression', evidence: 'fails at the base commit without the fix' },
        { name: 'stale regression', redProofId: 'red-2' },
        { name: 'unknown regression', redProofId: 'red-9' },
        { name: 'foreign regression', redProofId: 'red-3' },
        { name: 'base-mismatch regression', redProofId: 'red-4' },
        { name: 'not-red regression', redProofId: 'red-5' },
        { name: 'plain check', evidence: 'one plus one passes at the tip' },
      ],
    },
  })
  const rows = checkResolutions(mission, TIP)
  const byName = (name) => rows.find((row) => row.name === name)
  assert.equal(rows.length, 8)

  const verified = byName('verified regression')
  assert.equal(verified.state, 'passed')
  assert.equal(verified.redProof.state, 'verified')
  assert.equal(verified.redProof.receiptId, 'red-1')
  assert.equal(verified.redProof.warning, null)
  assert.equal(verified.resolution, 'verified red proof red-1: tests/regression.test.mjs fails at base ' + BASE.slice(0, 12) + ' and passes at ' + TIP)
  assert.equal(verified.warning, null, 'a verified receipt never warns, even when the prose claims red')

  const claimed = byName('claimed regression')
  assert.equal(claimed.redProof.state, 'claimed-unverified')
  assert.equal(claimed.redProof.code, RED_PROOF_WARNING.CLAIM)
  assert.match(claimed.redProof.warning, /check "claimed regression" claims a red proof/)
  assert.match(claimed.redProof.warning, /tower_verify \{kind:"red"/)
  assert.match(claimed.redProof.warning, /redProofId/)
  assert.match(claimed.redProof.warning, new RegExp('at ' + TIP))
  assert.equal(claimed.warning, null, 'the run-evidence warning channel stays null; the red warning is its own code')

  const expectInadmissible = (name, state, pattern, code = RED_PROOF_WARNING.INADMISSIBLE) => {
    const row = byName(name)
    assert.equal(row.redProof.state, state, name)
    assert.equal(row.redProof.code, code)
    assert.match(row.redProof.warning, pattern, name)
    assert.match(row.redProof.warning, /tower_verify \{kind:"red"/, name)
    return row
  }
  expectInadmissible('stale regression', 'stale', new RegExp('recorded at tip ' + NEW_TIP + ', but the mission tip is now ' + TIP))
  expectInadmissible('unknown regression', 'unknown', /unknown or foreign receipt/)
  expectInadmissible('foreign regression', 'foreign', /belongs to mission M2, not M1/)
  expectInadmissible('base-mismatch regression', 'base-mismatch', new RegExp('recorded against base ' + OTHER_BASE + ', but mission M1.s base is ' + BASE))
  expectInadmissible('not-red regression', 'not-red', /does not record a red run/)
  assert.equal(byName('plain check').redProof, undefined, 'a check that neither cites nor claims red has no red-proof dimension')

  const warnings = unverifiedCheckWarnings(mission, TIP)
  const redWarnings = warnings.filter((warning) => warning.code === RED_PROOF_WARNING.CLAIM || warning.code === RED_PROOF_WARNING.INADMISSIBLE)
  assert.equal(warnings.some((warning) => warning.code === 'checks-unverified'), false)
  assert.equal(redWarnings.some((warning) => warning.check === 'verified regression'), false, 'verified receipt: no warning')
  assert.equal(redWarnings.some((warning) => warning.check === 'plain check'), false)
  assert.equal(redWarnings.find((warning) => warning.check === 'claimed regression').code, RED_PROOF_WARNING.CLAIM)
  assert.equal(redWarnings.find((warning) => warning.check === 'claimed regression').state, 'claimed-unverified')
  for (const [name, state] of [['stale regression', 'stale'], ['unknown regression', 'unknown'], ['foreign regression', 'foreign'], ['base-mismatch regression', 'base-mismatch'], ['not-red regression', 'not-red']]) {
    const warning = redWarnings.find((entry) => entry.check === name)
    assert.equal(warning.code, RED_PROOF_WARNING.INADMISSIBLE, name)
    assert.equal(warning.state, state, name)
    assert.equal(warning.missionId, 'M1')
  }
  assert.equal(redWarnings.length, 6)

  const moved = unverifiedCheckWarnings(pureMission({ redProofs: [receipt()], completionReport: { checks: [{ name: 'regression', redProofId: 'red-1' }] } }), NEW_TIP)
  assert.equal(moved.length, 1)
  assert.equal(moved[0].code, RED_PROOF_WARNING.INADMISSIBLE)
  assert.equal(moved[0].state, 'stale')
  assert.equal(unverifiedCheckWarnings(pureMission({ redProofs: [receipt()], completionReport: { checks: [{ name: 'regression', redProofId: 'red-1' }] } }), TIP).length, 0)
})

// ---------------------------------------------------------------------------
// Real temporary git repo and real node --test child runs
// ---------------------------------------------------------------------------

test('#342 tower_verify kind red runs at tip and base, records a red receipt, and leaves the worktree untouched', async () => {
  const fixture = await makeRedFixture({ withOther: true })
  const beforeTemps = redTemps()
  try {
    const verify = (checks, extra = {}) => fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.missionId, checks, ...extra }, fixture.workerExec)
    const rejected = (pattern) => (error) => error.code === 'invalid-argument' && pattern.test(error.message)
    const item = fixture.tools.get('tower_verify').parameters.properties.checks.items
    assert.equal(item.additionalProperties, false)
    assert.ok(item.properties.kind.enum.includes('red'))
    assert.equal(item.properties.command, undefined)
    assert.equal(item.properties.shell, undefined)
    await assert.rejects(verify([{ kind: 'red', files: [] }]), rejected(/kind "red" needs exactly one test file/))
    await assert.rejects(verify([{ kind: 'red', files: ['tests/add.test.mjs', 'tests/vacuous.test.mjs'] }]), rejected(/kind "red" needs exactly one test file/))
    await assert.rejects(verify([{ kind: 'red', files: ['src/add.test.mjs'] }]), rejected(/not a tests\/\*\.test\.mjs path/))
    await assert.rejects(verify([{ kind: 'red', files: ['../outside.test.mjs'] }]), rejected(/not a tests\/\*\.test\.mjs path/))
    await assert.rejects(verify([{ kind: 'red', files: ['tests/add.test.mjs'], batch: 1 }]), rejected(/batch belongs to kind "shards", not "red"/))
    await assert.rejects(verify([{ kind: 'red', files: ['tests/add.test.mjs'] }], { timeoutMs: 10 }), rejected(/timeoutMs/))
    await assert.rejects(verify([{ kind: 'shell', command: 'rm -rf /' }]), rejected(/unknown kind/))
    const untouched = await readMission(fixture.repo, fixture.missionId)
    assert.equal(untouched.testRuns.length, 0, 'rejected red checks never start a run or record evidence')
    assert.equal(untouched.redProofs.length, 0)

    const value = await verify([{ kind: 'red', files: ['tests/add.test.mjs'] }])
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.checks.length, 1)
    const check = value.checks[0]
    assert.equal(check.kind, 'red')
    assert.equal(check.check, 'red tests/add.test.mjs')
    assert.equal(check.status, 'passed')
    assert.equal(check.exitCode, 0)
    assert.equal(check.redProofId, 'red-1')
    assert.match(check.runId, /^run-\d+$/)
    assert.equal(check.by, fixture.worker.name)
    assert.equal(check.role, 'worker')
    assert.equal(check.tip, fixture.tip)
    assert.equal(check.command, 'node --test tests/add.test.mjs (at tip, then at base ' + fixture.baseCommit + ')')
    assert.match(check.summary, /^red proof: base failed 1 test\(s\) \(adds two numbers with the fix\) and tip passed 1 test\(s\)$/)

    const red = check.redProof
    assert.equal(red.outcome, 'red')
    assert.equal(red.recorded, true)
    assert.equal(red.test, 'tests/add.test.mjs')
    assert.equal(red.baseCommit, fixture.baseCommit)
    assert.equal(red.tipCommit, fixture.tip)
    assert.equal(red.baseResult.exitCode, 1)
    assert.equal(red.baseResult.status, 'failed')
    assert.deepEqual(red.baseResult.failed, ['adds two numbers with the fix'])
    assert.match(red.baseResult.summary, /1 failed: adds two numbers with the fix/)
    assert.equal(red.tipResult.exitCode, 0)
    assert.equal(red.tipResult.status, 'passed')
    assert.equal(red.tipResult.passed, true)
    assert.equal(red.tipResult.count, 1)

    const receipt = red.receipt
    assert.equal(receipt.id, 'red-1')
    assert.equal(receipt.missionId, fixture.missionId)
    assert.equal(receipt.test, 'tests/add.test.mjs')
    assert.equal(receipt.baseCommit, fixture.baseCommit)
    assert.equal(receipt.tipCommit, fixture.tip)
    assert.deepEqual(receipt.baseResult, { exitCode: 1, summary: red.baseResult.summary, failed: ['adds two numbers with the fix'] })
    assert.deepEqual(receipt.tipResult, { exitCode: 0, passed: true, count: 1 })
    assert.equal(typeof receipt.at, 'number')
    assert.equal(receipt.by, fixture.worker.name)
    assert.equal(receipt.role, 'worker')
    assert.equal(receipt.agentId, fixture.worker.agentId)
    assert.ok(receipt.baseResult.summary.length <= 240, 'the base summary is bounded, not the TAP stream')

    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.status, 'active', 'verification never changes the mission status')
    assert.equal(mission.redProofs.length, 1)
    const stored = mission.redProofs[0]
    assert.equal(stored.id, 'red-1')
    assert.equal(stored.missionId, fixture.missionId)
    assert.equal(stored.test, 'tests/add.test.mjs')
    assert.equal(stored.baseCommit, fixture.baseCommit)
    assert.equal(stored.tipCommit, fixture.tip)
    assert.deepEqual(stored.baseResult, receipt.baseResult)
    assert.deepEqual(stored.tipResult, receipt.tipResult)
    assert.equal(stored.by, fixture.worker.name)
    assert.equal(stored.role, 'worker')
    assert.equal(stored.agentId, fixture.worker.agentId)
    assert.equal(typeof stored.at, 'number')
    assert.equal(isRedProofReceipt(stored), true)
    assert.equal(redProofAdmissibility(stored, mission, fixture.tip).state, 'verified')

    const run = mission.testRuns.find((entry) => entry.id === check.runId)
    assert.ok(run, 'the tip-side run is also a regular testRuns receipt')
    assert.equal(run.kind, 'red')
    assert.equal(run.ok, true)
    assert.equal(run.status, 'passed')
    assert.equal(run.commit, fixture.tip)
    assert.equal(run.by, fixture.worker.name)
    assert.equal(run.role, 'worker')
    assert.deepEqual(run.tests, [{ name: 'adds two numbers with the fix', ok: true }])
    assert.equal(run.count, 1)

    const other = await readMission(fixture.repo, fixture.otherMissionId)
    assert.equal(other.redProofs.length, 0, 'the receipt stays on its own mission')
    assert.equal(other.testRuns.length, 0)

    assert.equal(git(fixture.worktree, ['status', '--porcelain']), '', 'the mission worktree stays clean')
    assert.equal(git(fixture.worktree, ['rev-parse', 'HEAD']), fixture.tip, 'the mission tip is untouched')
    assert.doesNotMatch(git(fixture.repo, ['worktree', 'list', '--porcelain']), /dsh-tower-red-/, 'the temporary base checkout is removed')
    assert.deepEqual(redTemps(), beforeTemps, 'no temporary red-proof checkout is left behind')
  } finally {
    removeTemp(fixture.root)
  }
})

test('#342 a test that also passes at base is not-red, and a base load crash is inconclusive; neither records a receipt', async () => {
  const fixture = await makeRedFixture()
  const beforeTemps = redTemps()
  try {
    const verify = (file) => fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'red', files: [file] }] }, fixture.workerExec)

    const vacuous = await verify('tests/vacuous.test.mjs')
    assert.equal(vacuous.ok, false)
    let check = vacuous.checks[0]
    assert.equal(check.status, 'not-red')
    assert.equal(check.redProofId, undefined)
    assert.equal(check.redProof.outcome, 'not-red')
    assert.equal(check.redProof.recorded, false)
    assert.equal(check.redProof.baseResult.exitCode, 0)
    assert.equal(check.redProof.baseResult.status, 'passed')
    assert.deepEqual(check.redProof.baseResult.failed, [])
    assert.equal(check.redProof.tipResult.exitCode, 0)
    assert.equal(check.redProof.tipResult.passed, true)
    assert.match(check.summary, /^not-red: the test also passes at the base commit/)
    assert.match(check.redProof.reason, /also passes at the base/)
    assert.equal(check.redProof.receipt, undefined)

    const load = await verify('tests/load.test.mjs')
    assert.equal(load.ok, false)
    check = load.checks[0]
    assert.equal(check.status, 'inconclusive')
    assert.equal(check.inconclusive, true)
    assert.equal(check.redProofId, undefined)
    assert.equal(check.redProof.outcome, 'inconclusive')
    assert.equal(check.redProof.recorded, false)
    assert.equal(check.redProof.tipResult.exitCode, 0)
    assert.equal(check.redProof.tipResult.passed, true)
    assert.equal(check.redProof.baseResult.exitCode, 1, 'the base really failed to load')
    assert.equal(check.redProof.baseResult.status, 'failed')
    assert.deepEqual(check.redProof.baseResult.failed, [], 'a load/import crash names no failing test')
    assert.match(check.redProof.reason, /without a named failing test|load\/import crash/)
    assert.equal(check.redProof.receipt, undefined)

    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.redProofs.length, 0, 'neither not-red nor inconclusive is ever stored as a red receipt')
    assert.equal(mission.testRuns.length, 2, 'both attempts remain visible as ordinary test-run receipts')
    assert.deepEqual(mission.testRuns.map((run) => run.status), ['not-red', 'inconclusive'])
    assert.deepEqual(mission.testRuns.map((run) => run.kind), ['red', 'red'])
    assert.equal(mission.testRuns.every((run) => run.ok === false), true)
    assert.equal(git(fixture.repo, ['worktree', 'list', '--porcelain']).includes('dsh-tower-red-'), false)
    assert.deepEqual(redTemps(), beforeTemps)
  } finally {
    removeTemp(fixture.root)
  }
})

test('#342 claims warn, a verified receipt clears the warning, a moved tip makes it stale, and foreign or unknown ids are refused', async () => {
  const fixture = await makeRedFixture({ withOther: true })
  try {
    const complete = (checks) => fixture.call('tower_complete', { repoRoot: fixture.repo, missionId: fixture.missionId, report: 'red-proof lifecycle', checks }, fixture.workerExec)
    const preflight = () => fixture.call('tower_inspect', { repoRoot: fixture.repo, missionId: fixture.missionId, view: 'preflight' })
    const redWarnings = (value) => value.warnings.filter((warning) => warning.code === RED_PROOF_WARNING.CLAIM || warning.code === RED_PROOF_WARNING.INADMISSIBLE)

    const claimed = await complete([{ name: 'claimed regression', evidence: 'red proof: fails at base without the fix' }])
    let completionWarning = redWarnings(claimed).find((warning) => warning.check === 'claimed regression')
    assert.ok(completionWarning, JSON.stringify(claimed.warnings))
    assert.equal(completionWarning.code, RED_PROOF_WARNING.CLAIM)
    assert.equal(completionWarning.state, 'claimed-unverified')
    assert.match(completionWarning.message, /claims a red proof/)
    assert.match(completionWarning.message, /tower_verify \{kind:"red"/)
    assert.match(completionWarning.message, /redProofId/)
    let before = await preflight()
    let row = before.checks.find((entry) => entry.name === 'claimed regression')
    assert.equal(row.redProof.state, 'claimed-unverified')
    assert.equal(row.redProof.code, RED_PROOF_WARNING.CLAIM)
    let warning = redWarnings(before).find((entry) => entry.check === 'claimed regression')
    assert.ok(warning)
    assert.equal(warning.state, 'claimed-unverified')
    assert.equal(before.ok, true, 'an unverified red claim is advisory, never a blocker')
    assert.equal(before.blockers.some((blocker) => /red-proof/.test(blocker.code)), false)
    assert.equal((await readMission(fixture.repo, fixture.missionId)).redProofs.length, 0, 'a claim records no receipt')

    await reopenLegacyProtocol(fixture)
    const verified = await fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'red', files: ['tests/add.test.mjs'] }] }, fixture.workerExec)
    assert.equal(verified.ok, true, JSON.stringify(verified))
    assert.equal(verified.checks[0].redProofId, 'red-1')
    const cited = await complete([{ name: 'verified regression', evidence: 'red proof: fails at base without the fix', redProofId: 'red-1' }])
    assert.equal(cited.mission.status, 'completed')
    assert.deepEqual(redWarnings(cited), [], 'a verified receipt produces no red-proof warning at completion')
    assert.equal(cited.warnings.some((entry) => entry.code === 'checks-unverified'), false)
    const missionAfterCite = await readMission(fixture.repo, fixture.missionId)
    assert.deepEqual(missionAfterCite.completionReport.checks, [{ name: 'verified regression', evidence: 'red proof: fails at base without the fix', redProofId: 'red-1' }], 'the cited redProofId is stored on the completion check')
    assert.equal(missionAfterCite.redProofs.length, 1)
    let after = await preflight()
    assert.equal(after.branchTip, fixture.tip)
    row = after.checks.find((entry) => entry.name === 'verified regression')
    assert.equal(row.redProof.state, 'verified')
    assert.equal(row.redProof.receiptId, 'red-1')
    assert.equal(row.redProof.tipCommit, fixture.tip)
    assert.equal(row.state, 'passed')
    assert.match(row.resolution, /^verified red proof red-1: tests\/add\.test\.mjs fails at base /)
    assert.deepEqual(redWarnings(after), [], 'preflight: verified receipt bound to the tip, no red-proof warning')
    assert.equal(after.ok, true)

    git(fixture.worktree, ['commit', '--allow-empty', '-m', 'move the tip past the red receipt'])
    const movedTip = git(fixture.worktree, ['rev-parse', 'HEAD'])
    assert.notEqual(movedTip, fixture.tip)
    let moved = await preflight()
    assert.equal(moved.branchTip, movedTip)
    row = moved.checks.find((entry) => entry.name === 'verified regression')
    assert.equal(row.redProof.state, 'stale')
    warning = redWarnings(moved).find((entry) => entry.check === 'verified regression')
    assert.ok(warning, JSON.stringify(moved.warnings))
    assert.equal(warning.code, RED_PROOF_WARNING.INADMISSIBLE)
    assert.equal(warning.state, 'stale')
    assert.equal(warning.redProofId, 'red-1')
    assert.match(warning.message, new RegExp('recorded at tip ' + fixture.tip + ', but the mission tip is now ' + movedTip))
    assert.equal(warning.message.includes(fixture.tip), true)
    assert.equal(moved.warnings.some((entry) => entry.code === RED_PROOF_WARNING.CLAIM), false, 'a stale citation gets the inadmissible warning, not the bare-claim one')
    assert.equal(moved.ok, true, 'a stale red receipt is advisory, never a blocker')

    await reopenLegacyProtocol(fixture)
    const staleComplete = await complete([{ name: 'stale regression', evidence: 'fails at base', redProofId: 'red-1' }])
    warning = redWarnings(staleComplete).find((entry) => entry.check === 'stale regression')
    assert.ok(warning, JSON.stringify(staleComplete.warnings))
    assert.equal(warning.code, RED_PROOF_WARNING.INADMISSIBLE)
    assert.equal(warning.state, 'stale')
    assert.match(warning.message, new RegExp(movedTip))

    const otherFirst = await fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.otherMissionId, checks: [{ kind: 'red', files: ['tests/m2.test.mjs'] }] }, fixture.other.workerExec)
    const otherSecond = await fixture.call('tower_verify', { repoRoot: fixture.repo, missionId: fixture.otherMissionId, checks: [{ kind: 'red', files: ['tests/m2.test.mjs'] }] }, fixture.other.workerExec)
    assert.equal(otherFirst.checks[0].redProofId, 'red-1')
    assert.equal(otherSecond.checks[0].redProofId, 'red-2')
    assert.equal(otherSecond.checks[0].redProof.outcome, 'red')
    await reopenLegacyProtocol(fixture)
    const beforeRefusal = await readMission(fixture.repo, fixture.missionId)
    await assert.rejects(
      () => complete([{ name: 'foreign regression', redProofId: 'red-2' }]),
      (error) => error.code === 'invalid-argument' && /redProofId "red-2" belongs to mission/.test(error.message) && error.message.includes(fixture.otherMissionId) && error.message.includes(fixture.missionId),
      'a foreign-mission receipt id is refused at tower_complete admission',
    )
    await assert.rejects(
      () => complete([{ name: 'unknown regression', redProofId: 'red-99' }]),
      (error) => error.code === 'invalid-argument' && /redProofId "red-99" is not a recorded red-proof receipt/.test(error.message),
    )
    await assert.rejects(
      () => complete([{ name: 'empty regression', redProofId: '   ' }]),
      (error) => error.code === 'invalid-argument' && /redProofId must be a non-empty string/.test(error.message),
    )
    const afterRefusal = await readMission(fixture.repo, fixture.missionId)
    assert.equal(afterRefusal.status, 'active', 'refused citations never complete the mission')
    assert.deepEqual(afterRefusal.redProofs, beforeRefusal.redProofs, 'refused citations write no receipt')
    assert.deepEqual(afterRefusal.completionReport.checks, beforeRefusal.completionReport.checks, 'refused citations overwrite no completion report')
    const other = await readMission(fixture.repo, fixture.otherMissionId)
    assert.deepEqual(other.redProofs.map((entry) => entry.id), ['red-1', 'red-2'])
    assert.equal(afterRefusal.redProofs.length, 1, 'the other mission receipts stay on their own mission')
  } finally {
    removeTemp(fixture.root)
  }
})

test('#342 a red check is bounded by its timeout and a timed-out proof records nothing', async () => {
  const fixture = await makeRedFixture()
  const beforeTemps = redTemps()
  try {
    fs.writeFileSync(
      path.join(fixture.worktree, 'tests', 'slow-red.test.mjs'),
      "import test from 'node:test'\ntest('slow regression waits at the tip', async () => { await new Promise((resolve) => setTimeout(resolve, 60000)) })\n",
    )
    git(fixture.worktree, ['add', '-A'])
    git(fixture.worktree, ['commit', '-m', 'add a slow regression test at the tip'])
    const started = Date.now()
    const timedOut = await fixture.call(
      'tower_verify',
      { repoRoot: fixture.repo, missionId: fixture.missionId, checks: [{ kind: 'red', files: ['tests/slow-red.test.mjs'] }], timeoutMs: 5000 },
      fixture.workerExec,
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed < 25000, 'the 5000ms per-check limit bounded the red proof (took ' + elapsed + 'ms)')
    assert.equal(timedOut.ok, false)
    const check = timedOut.checks[0]
    assert.equal(check.kind, 'red')
    assert.equal(check.status, 'timeout')
    assert.equal(check.redProofId, undefined)
    assert.equal(check.redProof.outcome, 'tip-failed')
    assert.equal(check.redProof.recorded, false)
    assert.equal(check.redProof.tipResult.status, 'timeout')
    assert.equal(check.redProof.tipResult.exitCode, null)
    assert.equal(check.redProof.tipResult.passed, false)
    assert.match(check.summary, /timed out after \d+ms/, 'the timed-out tip run reports the budget it actually received inside the 5000ms per-check limit')
    const mission = await readMission(fixture.repo, fixture.missionId)
    assert.equal(mission.redProofs.length, 0, 'a timed-out proof is never recorded red')
    assert.equal(mission.testRuns.length, 1)
    assert.equal(mission.testRuns[0].status, 'timeout')
    assert.equal(mission.testRuns[0].kind, 'red')
    assert.equal(mission.testRuns[0].ok, false)
    assert.deepEqual(redTemps(), beforeTemps, 'a timed-out proof leaves no temporary checkout')
  } finally {
    removeTemp(fixture.root)
  }
})

// F285-1: an invalid redProofId must be refused before completion-time test
// discovery runs or any state write happens. With tests.admission "complete"
// and a worktree tower.testDiscovery command, the unfixed tool ran discovery
// (recording a testRuns receipt) before tower.complete validated the citation.
test('#342 an invalid redProofId is refused before completion-time discovery runs or writes state', async () => {
  const fixture = await makeRedFixture({ withOther: true })
  try {
    // Completion-time discovery is configured in the repository config, and a
    // passing TAP command in the worktree package.json would leave a marker
    // file and a testRuns receipt behind if it ever ran.
    const configDir = path.join(fixture.repo, '.git', 'dsh-tower')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ tests: { admission: 'complete' } }))
    const markerName = 'discovery-ran.txt'
    const marker = path.join(fixture.worktree, markerName)
    // A standalone script avoids shell quoting; PowerShell needs its call
    // operator to run a quoted executable path (same pattern as cancellation).
    const probeScript = 'discovery-probe.mjs'
    const probeCommand = process.platform === 'win32'
      ? `& "${process.execPath}" ${probeScript}`
      : `"${process.execPath}" ${probeScript}`
    fs.writeFileSync(
      path.join(fixture.worktree, probeScript),
      "import fs from 'node:fs'\nfs.writeFileSync('" + markerName + "', 'ran')\nconsole.log('ok 1 - discovery ran')\nconsole.log('1..1')\n",
    )
    fs.writeFileSync(
      path.join(fixture.worktree, 'package.json'),
      JSON.stringify({
        name: 'red-proof-fixture',
        version: '1.0.0',
        tower: {
          testDiscovery: {
            version: 1,
            commands: [{ id: 'admission-smoke', command: probeCommand, format: 'node-tap' }],
          },
        },
      }),
    )
    git(fixture.worktree, ['add', 'package.json', probeScript])
    git(fixture.worktree, ['commit', '-m', 'configure completion-time test discovery'])
    const tipWithDiscovery = git(fixture.worktree, ['rev-parse', 'HEAD'])

    // A real foreign-mission receipt: the other mission proves its own test red.
    const foreign = await fixture.call(
      'tower_verify',
      { repoRoot: fixture.repo, missionId: fixture.otherMissionId, checks: [{ kind: 'red', files: ['tests/m2.test.mjs'] }] },
      fixture.other.workerExec,
    )
    assert.equal(foreign.ok, true, JSON.stringify(foreign))
    assert.equal(foreign.checks[0].redProofId, 'red-1')

    // An own-mission receipt that is stored but does not record a red run (base
    // exited 0): the citation must be refused as inadmissible.
    const stateFile = (await Tower.open(fixture.repo)).paths.state
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    const ownMission = raw.missions.find((entry) => entry.id === fixture.missionId)
    ownMission.redProofs = [{
      id: 'red-7',
      missionId: fixture.missionId,
      test: 'tests/add.test.mjs',
      baseCommit: fixture.baseCommit,
      tipCommit: tipWithDiscovery,
      baseResult: { exitCode: 0, summary: '1 passed', failed: [] },
      tipResult: { exitCode: 0, passed: true, count: 1 },
      at: Date.now(),
      by: fixture.worker.name,
      role: 'worker',
      agentId: fixture.worker.agentId,
    }]
    fs.writeFileSync(stateFile, JSON.stringify(raw))

    const before = await (await Tower.open(fixture.repo)).load()
    const beforeMission = before.missions.find((entry) => entry.id === fixture.missionId)
    const runsBefore = (beforeMission.testRuns ?? []).length
    const reportBefore = JSON.stringify(beforeMission.completionReport ?? null)
    assert.equal(fs.existsSync(marker), false, 'no discovery marker exists before the call')

    const complete = (checks) => fixture.call(
      'tower_complete',
      { repoRoot: fixture.repo, missionId: fixture.missionId, report: 'invalid red-proof citation', checks },
      fixture.workerExec,
    )
    const cases = [
      { label: 'empty', id: '   ', pattern: /redProofId must be a non-empty string/ },
      { label: 'unknown', id: 'red-99', pattern: /redProofId "red-99" is not a recorded red-proof receipt/ },
      { label: 'foreign', id: 'red-1', pattern: new RegExp('redProofId "red-1" belongs to mission ' + fixture.otherMissionId + ', not ' + fixture.missionId) },
      { label: 'inadmissible', id: 'red-7', pattern: /redProofId "red-7" is not admissible: receipt red-7 does not record a red run/ },
    ]
    for (const entry of cases) {
      await assert.rejects(
        () => complete([{ name: 'regression ' + entry.label, redProofId: entry.id }]),
        (error) => error.code === 'invalid-argument' && entry.pattern.test(error.message),
        entry.label + ' redProofId is refused with invalid-argument',
      )
      assert.equal(fs.existsSync(marker), false, entry.label + ': completion-time discovery did not run')
      const after = await (await Tower.open(fixture.repo)).load()
      const afterMission = after.missions.find((item) => item.id === fixture.missionId)
      assert.equal(after.revision, before.revision, entry.label + ': rejected citation leaves the state revision unchanged')
      assert.equal((afterMission.testRuns ?? []).length, runsBefore, entry.label + ': rejected citation records no testRuns receipt')
      assert.equal(afterMission.status, 'active', entry.label + ': the mission stays active')
      assert.equal(JSON.stringify(afterMission.completionReport ?? null), reportBefore, entry.label + ': no completion report is written')
      assert.deepEqual(afterMission.redProofs.map((item) => item.id), ['red-7'], entry.label + ': no red-proof receipt is added')
    }
  } finally {
    removeTemp(fixture.root)
  }
})

/**
 * #448 test-fixture adapter for historical protocol tests that "reopen" the
 * same completed mission through the legacy status tool and complete again as
 * the same worker. Production now keeps the terminal record immutable and
 * requires a new owning attempt; these protocol tests only exercise evidence
 * citation, so model a fresh writable cycle on the same fixture worker.
 */
async function reopenLegacyProtocol(fixture) {
  const tower = await Tower.open(fixture.repo)
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.missions.find((entry) => entry.id === fixture.missionId).status = 'active'
    for (const attempt of state.plan?.attemptLog ?? []) {
      if (attempt.missionId !== fixture.missionId || attempt.role !== 'worker' || attempt.state !== 'terminal') continue
      attempt.state = 'active'
      attempt.terminalOutcome = 'unknown'
      attempt.terminalAt = 'unknown'
      delete attempt.terminalDetail
      delete attempt.terminalCode
      delete attempt.terminalReceipt
      delete attempt.quarantine
      attempt.ownershipHistory = (attempt.ownershipHistory ?? []).filter((action) => action.action !== 'release')
      attempt.owner = attempt.ownershipHistory.at(-1)?.owner ?? attempt.owner
      attempt.dispatchOutcome = 'accepted'
    }
    state.revision = (state.revision ?? 0) + 1
    state.updatedAt = Date.now()
    await tower.writeState(state, held)
  })
}
