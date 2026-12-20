import './helpers/ptc-stub.mjs'
// #149 W4: the evidence dimension has one shape-owned contract and one reader.
//
// These tests pin the reader's contract, not any one caller: completion checks,
// discovery receipts and caller-supplied close checks are normalized into the
// same record; the shape decides which sources appertain; a receipt is evidence
// only for the tip it ran on.
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  EVIDENCE_SOURCE,
  TEST_EVIDENCE_NAMES,
  evidenceEntries,
  findEvidence,
  hasCheckEvidence,
  normalizeEvidence,
  passingDiscovery,
  withoutUndefined,
} from '../domain/evidence.js'
import { buildShape, EVIDENCE as BUILD_EVIDENCE } from '../domain/shapes/build.js'
import { surveyShape, EVIDENCE as SURVEY_EVIDENCE } from '../domain/shapes/survey.js'
import { normalizeChecks } from '../domain/missions/completion.js'
import { checkResolutions, unverifiedCheckWarnings } from '../domain/gate.js'

const TIP = '0123456789abcdef0123456789abcdef01234567'
// A tip a rebase moved the branch to: the receipt above ran at TIP, not here.
const NEW_TIP = 'fedcba9876543210fedcba9876543210fedcba98'

function receipt(overrides = {}) {
  return {
    configured: true,
    ok: true,
    treeTip: TIP,
    commands: [{ id: 'smoke', command: 'node --test', exitCode: 0 }],
    tests: [{ name: 'works', ok: true }],
    receiptPath: '.git/dsh-tower/test-runs/M1-1/receipt.json',
    startedAt: '2026-11-10T00:00:00.000Z',
    finishedAt: '2026-11-10T00:00:01.000Z',
    ...overrides,
  }
}

test('every shape declares its evidence contract', () => {
  assert.deepEqual(
    { ...BUILD_EVIDENCE },
    { completionChecks: true, testReceipts: 'tip-bound' },
    'a build accepts completion checks and tip-bound discovery receipts',
  )
  assert.deepEqual(
    { ...SURVEY_EVIDENCE },
    { completionChecks: true, testReceipts: false },
    'a survey has no branch, so a receipt cannot appertain',
  )
  assert.equal(buildShape.evidence, BUILD_EVIDENCE)
  assert.equal(surveyShape.evidence, SURVEY_EVIDENCE)
})

test('a discovery receipt normalizes to both historical check names and a machine outcome', () => {
  const record = normalizeEvidence(receipt(), EVIDENCE_SOURCE.DISCOVERY)
  assert.deepEqual(record.names, [...TEST_EVIDENCE_NAMES])
  assert.deepEqual(record.names, ['tests', 'tower_test'])
  assert.equal(record.name, 'tests')
  assert.equal(record.source, 'testRuns')
  assert.equal(record.ok, true)
  assert.equal(record.command, 'smoke: node --test')
  assert.equal(record.exitCode, 0)
  assert.equal(record.treeTip, TIP)
  assert.match(record.evidence, /1 test\(s\) passed at 0123456789ab/)
  assert.match(record.evidence, /receipt \.git/)
  assert.equal(record.entry.ok, true)
})

test('normalization never invents evidence and keeps weak entries unranked', () => {
  assert.equal(normalizeEvidence(null, EVIDENCE_SOURCE.COMPLETION), null)
  assert.equal(normalizeEvidence({ command: 'npm test' }, EVIDENCE_SOURCE.COMPLETION), null)
  assert.equal(normalizeEvidence({ name: 'lint' }, EVIDENCE_SOURCE.COMPLETION).ok, null)
  assert.equal(normalizeEvidence({ name: 'lint', exitCode: 2 }, EVIDENCE_SOURCE.COMPLETION).ok, false)
  assert.equal(normalizeEvidence({ name: 'lint', error: 'boom' }, EVIDENCE_SOURCE.COMPLETION).ok, false)
  assert.equal(normalizeEvidence({ name: 'lint', status: 'clean' }, EVIDENCE_SOURCE.COMPLETION).ok, true)
  assert.equal(normalizeEvidence({ name: 'lint', status: 'not-clean' }, EVIDENCE_SOURCE.COMPLETION).ok, false)
})

test('evidence entries keep their source and are newest-first inside each one', () => {
  const mission = {
    id: 'M1',
    completionReport: {
      checks: [
        { name: 'check', exitCode: 0, command: 'npm test' },
        { name: 'lint', exitCode: 0 },
      ],
    },
    testRuns: [
      receipt({ treeTip: 'older', commands: [{ id: 'smoke', command: 'old', exitCode: 0 }] }),
      receipt({ treeTip: 'newer', commands: [{ id: 'smoke', command: 'new', exitCode: 0 }] }),
    ],
  }
  const records = evidenceEntries(buildShape.evidence, mission, {
    extraChecks: [{ missionId: 'M1', name: 'manual', exitCode: 0 }],
  })
  assert.deepEqual(
    records.map((record) => [record.source, record.name]),
    [
      ['completionReport', 'lint'],
      ['completionReport', 'check'],
      ['testRuns', 'tests'],
      ['testRuns', 'tests'],
      ['input', 'manual'],
    ],
  )
  assert.equal(records[2].treeTip, 'newer')
  assert.equal(records[3].treeTip, 'older')
})

test('the shape contract filters sources: a survey never reads receipts', () => {
  const mission = {
    id: 'S1',
    completionReport: { checks: [{ name: 'read-confirmed', exitCode: 0 }] },
    testRuns: [receipt()],
  }
  assert.equal(evidenceEntries(surveyShape.evidence, mission).length, 1)
  assert.equal(hasCheckEvidence(surveyShape.evidence, mission), true)

  const receiptOnly = { id: 'S2', testRuns: [receipt()] }
  assert.equal(evidenceEntries(surveyShape.evidence, receiptOnly).length, 0)
  assert.equal(hasCheckEvidence(surveyShape.evidence, receiptOnly), false)
  assert.equal(hasCheckEvidence(buildShape.evidence, receiptOnly), true)
})

test('findEvidence prefers completion checks and answers both receipt names', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'tests', exitCode: 1 }] },
    testRuns: [receipt()],
  }
  const reported = findEvidence(buildShape.evidence, mission, 'tests')
  assert.equal(reported.source, 'completionReport')
  assert.equal(reported.ok, false, 'a recorded failure is evidence too')

  const aliased = findEvidence(buildShape.evidence, { id: 'M2', testRuns: [receipt()] }, 'tower_test')
  assert.equal(aliased.source, 'testRuns')
  assert.equal(aliased.ok, true)

  assert.equal(findEvidence(buildShape.evidence, { id: 'M3' }, 'tests'), null)
  assert.equal(findEvidence(buildShape.evidence, { id: 'M4', testRuns: [{ ok: true }] }, 'tests'), null)
})

test('caller-supplied checks are scoped to their mission and labeled input', () => {
  const extraChecks = [
    { missionId: 'M1', name: 'deploy', exitCode: 0 },
    { mission_id: 'M2', name: 'deploy', exitCode: 1 },
    { name: 'global', exitCode: 0 },
  ]
  const m1 = findEvidence(buildShape.evidence, { id: 'M1' }, 'deploy', { extraChecks })
  assert.equal(m1.source, 'input')
  assert.equal(m1.ok, true)
  const m2 = findEvidence(buildShape.evidence, { id: 'M2' }, 'deploy', { extraChecks })
  assert.equal(m2.ok, false)
  const global = findEvidence(buildShape.evidence, { id: 'M9' }, 'global', { extraChecks })
  assert.equal(global.source, 'input')
  assert.equal(global.ok, true)
})

test('passingDiscovery binds a receipt to the branch tip it ran on', () => {
  assert.equal(passingDiscovery(buildShape.evidence, { testRuns: [receipt()] }, TIP)?.ok, true)
  assert.equal(passingDiscovery(buildShape.evidence, { testRuns: [receipt()] }, 'deadbeef'), null)
  assert.equal(passingDiscovery(buildShape.evidence, { testRuns: [receipt()] }, null), null)
  assert.equal(passingDiscovery(buildShape.evidence, { testRuns: [receipt({ ok: false })] }, TIP), null)
  assert.equal(passingDiscovery(buildShape.evidence, { testRuns: [receipt({ treeTip: null })] }, TIP), null)
  assert.equal(passingDiscovery(surveyShape.evidence, { testRuns: [receipt()] }, TIP), null)
})

// #206: a completion check may cite one recorded run by its durable id instead
// of hand-filling the command/exit code. The id is resolved against the same
// mission's testRuns; another mission's id is a caller mistake, not evidence.
test('completion checks may cite a recorded test run of the same mission', () => {
  const run = (id) => receipt({ id, commands: [{ id: 'smoke', command: 'npm test', exitCode: 0 }] })
  const mission = { id: 'M1', testRuns: [run('run-1'), run('run-2')] }
  const scoped = { mission, missions: [mission, { id: 'M2', testRuns: [run('run-7')] }] }

  assert.deepEqual(normalizeChecks([{ name: 'unit', runId: ' run-1 ' }], scoped), [{ name: 'unit', runId: 'run-1' }])
  assert.throws(
    () => normalizeChecks([{ name: 'unit', runId: 'run-9' }], scoped),
    (error) => error.code === 'invalid-argument' && /run-9/.test(error.message) && /recorded test run/.test(error.message),
  )
  assert.throws(
    () => normalizeChecks([{ name: 'unit', runId: 'run-7' }], scoped),
    (error) => error.code === 'invalid-argument' && /M2/.test(error.message) && /belongs/.test(error.message),
  )
  assert.throws(() => normalizeChecks([{ name: 'unit', runId: 7 }], scoped), /runId must be a non-empty string/)
  // A runId is meaningless without the mission it must resolve against.
  assert.throws(() => normalizeChecks([{ name: 'unit', runId: 'run-1' }]), /mission/)
  // Legacy hand-filled checks are untouched by the new field.
  assert.deepEqual(
    normalizeChecks([{ name: ' manual ', command: ' npm test ', exitCode: 0, evidence: ' ok ' }], scoped),
    [{ name: 'manual', command: 'npm test', exitCode: 0, evidence: 'ok' }],
  )
})

// #206: a claimed command or exit code with no recorded run behind it is a
// preflight WARNING, never a blocker; the wording names the remedy. A legacy
// check that claims nothing (only a name) stays silent.
test('an unverified check claim warns and names the runId remedy', () => {
  const mission = {
    id: 'M1',
    completionReport: {
      checks: [
        { name: 'unit', command: 'npm test', exitCode: 0 },
        { name: 'lint', command: 'npm run lint' },
        { name: 'exit-only-ok', exitCode: 0 },
        { name: 'exit-only-bad', exitCode: 7 },
        { name: 'tests', runId: 'run-1' },
        { name: 'free-text' },
      ],
    },
    testRuns: [receipt({ id: 'run-1', commands: [{ id: 'smoke', command: 'npm test', exitCode: 0 }] })],
  }
  const warnings = unverifiedCheckWarnings(mission)
  assert.deepEqual(
    warnings.map((warning) => warning.check),
    ['lint', 'exit-only-bad'],
  )
  for (const warning of warnings) {
    assert.equal(warning.code, 'checks-unverified')
    assert.equal(warning.missionId, 'M1')
    assert.match(warning.message, /runId/)
    assert.match(warning.message, /tower_test/)
  }
  assert.match(warnings[0].message, /npm run lint/)
  assert.match(warnings[1].message, /exit code 7/)
  // No completion report (or no claims) means nothing to warn about.
  assert.deepEqual(unverifiedCheckWarnings({ id: 'M2' }), [])
  assert.deepEqual(unverifiedCheckWarnings({ id: 'M3', completionReport: { checks: [] } }), [])
})

// #310: a receipt is evidence for one commit. A declared command check that no
// run corroborates warns once and names the command and the outside-run remedy.
test('#310: a declared check with no recorded run warns once with the command and record_check remedy', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'smoke', command: 'node --test' }] },
    testRuns: [],
  }
  const warnings = unverifiedCheckWarnings(mission, TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].code, 'checks-unverified')
  assert.equal(warnings[0].state, 'missing')
  assert.equal(warnings[0].resolution, 'no recorded run')
  assert.match(warnings[0].message, /node --test/)
  assert.match(warnings[0].message, /record_check/)
  assert.equal(checkResolutions(mission, TIP)[0].state, 'missing')
})

// #310: the same receipt that says ok:true stops warning while the mission tip is
// the commit it ran on, and the resolution names that sha.
test('#310: a receipt at the mission tip resolves as passed at <sha>', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'smoke', command: 'node --test' }] },
    testRuns: [receipt({ commit: TIP })],
  }
  assert.deepEqual(unverifiedCheckWarnings(mission, TIP), [])
  const [row] = checkResolutions(mission, TIP)
  assert.equal(row.state, 'passed')
  assert.equal(row.resolution, `passed at ${TIP}`)
})

// #310: a rebase rewrites the branch, so the receipt is no longer evidence for
// the tip. The warning comes back and keeps showing the commit that did run.
test('#310: a moved tip brings the warning back with the old sha', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'smoke', command: 'node --test' }] },
    testRuns: [receipt({ commit: TIP })],
  }
  const warnings = unverifiedCheckWarnings(mission, NEW_TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].state, 'stale')
  assert.equal(warnings[0].resolution, `no recorded run at ${NEW_TIP}`)
  assert.match(warnings[0].message, new RegExp(`no recorded run at ${NEW_TIP}`))
  assert.match(warnings[0].message, new RegExp(TIP))
  // Never a pass, even though the receipt itself says ok:true.
  assert.doesNotMatch(warnings[0].resolution, /^passed/)
  assert.equal(checkResolutions(mission, NEW_TIP)[0].commit, TIP)
})

// #310: the newest run at the tip decides. A failed run warns even though an
// older passing run for the same command exists.
test('#310: the newest receipt at the tip decides passed vs failed', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'smoke', command: 'node --test' }] },
    testRuns: [
      receipt({ id: 'run-1', commit: TIP, recordedAt: 1 }),
      receipt({ id: 'run-2', commit: TIP, ok: false, recordedAt: 2 }),
    ],
  }
  const warnings = unverifiedCheckWarnings(mission, TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].state, 'failed')
  assert.equal(warnings[0].resolution, `failed at ${TIP}`)
  assert.match(warnings[0].message, /ok:false/)
  assert.match(warnings[0].message, /record_check/)
})

// #310: record_check evidence lives on the mission (checkRuns), not in a test
// receipt. It passes exactly at the commit it recorded, and an older commit's
// outside run warns again when the tip moves.
test('#310: an outside run recorded at the tip clears the warning, and only there', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'smoke', command: 'node --test' }] },
    testRuns: [],
    checkRuns: [{ name: 'smoke', ok: true, commit: TIP, recordedAt: 1 }],
  }
  assert.deepEqual(unverifiedCheckWarnings(mission, TIP), [])
  assert.equal(checkResolutions(mission, TIP)[0].resolution, `passed at ${TIP}`)
  const moved = unverifiedCheckWarnings(mission, NEW_TIP)
  assert.equal(moved.length, 1)
  assert.equal(moved[0].state, 'stale')
  assert.equal(moved[0].resolution, `no recorded run at ${NEW_TIP}`)
})

// #310: an outside run only corroborates the check it names; a different name
// leaves the claim exactly as missing as before.
test('#310: an outside run for another check does not clear this one', () => {
  const mission = {
    id: 'M1',
    completionReport: { checks: [{ name: 'smoke', command: 'node --test' }] },
    testRuns: [],
    checkRuns: [{ name: 'lint', ok: true, commit: TIP, recordedAt: 1 }],
  }
  const warnings = unverifiedCheckWarnings(mission, TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].check, 'smoke')
  assert.equal(warnings[0].state, 'missing')
})

// #236: the tool layer's one normaliser for the lossless-JSON boundary. A
// tool result is JSON data handed to the DSH Host, which snapshots it before
// validation; an own key holding `undefined` fails the entire call. Absent
// fields are therefore omitted, while every recorded JSON value — including a
// passing receipt's `error: null` — keeps its meaning.
test('withoutUndefined omits absent fields and keeps every meaningful JSON value', () => {
  const receipt = {
    ok: true,
    error: null,
    treeTip: null,
    exitCode: 0,
    truncated: false,
    summary: '',
    commands: [{ id: 'smoke', error: null, absent: undefined }],
    tests: [{ name: 'works', ok: true, directive: undefined }],
  }
  const value = withoutUndefined(receipt)
  assert.deepEqual(value, {
    ok: true,
    error: null,
    treeTip: null,
    exitCode: 0,
    truncated: false,
    summary: '',
    commands: [{ id: 'smoke', error: null }],
    tests: [{ name: 'works', ok: true }],
  })
  assert.equal(Object.hasOwn(value, 'error'), true, 'a recorded null is meaningful evidence and is preserved')
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value)
  // The normaliser copies; the receipt that is recorded on disk is never reshaped.
  assert.equal(Object.hasOwn(receipt.commands[0], 'absent'), true)
  // Scalars and non-JSON objects pass through untouched: the Host, not the
  // helper, rejects a value that is not JSON (silently emptying it would lie).
  const stamp = new Date(0)
  assert.equal(withoutUndefined('text'), 'text')
  assert.equal(withoutUndefined(null), null)
  assert.equal(withoutUndefined({ at: stamp }).at, stamp)
  // A JSON array must stay dense; an undefined element is an authoring bug.
  assert.throws(
    () => withoutUndefined({ tests: [{ ok: true }, undefined] }, 'receipt'),
    /receipt\.tests\[1\] is undefined; a lossless JSON array must stay dense/,
  )
})

// ---------------------------------------------------------------------------
// #279/#320: a zero exit that executed no test — or printed no runner summary
// at all, so the count is unknown — is inconclusive, never passed. The discovery
// pair below shows the two doors: the runner's own `# tests 0` summary is
// #279's inconclusive, while a parsed TAP stream without a summary line is
// still the runner's report and keeps deciding through minCount. The
// `testRunVerdict({ executed: null })` case below and verify-electron.test.mjs
// are the #320 mutation proof: drop the null rule and they go red; drop the
// zero rule and the #279 fixture goes red.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runDiscovery } from '../adapters/tests.js'
import { runVerification, testRunStatus, testSummary } from '../adapters/verify.js'
import { NO_TEST_SUMMARY_REASON, NO_TESTS_RAN_REASON, executedTestCount, testRunVerdict } from '../domain/evidence.js'

const ZERO_SUMMARY = 'TAP version 13\n1..0\n# tests 0\n# pass 0\n# fail 0\n'
const PASS_SUMMARY = 'TAP version 13\nok 1 - alpha\n1..1\n# tests 1\n# pass 1\n# fail 0\n'

function tempWorktree() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-zero-tests-'))
}

function removeTemp(dir) {
  fs.rmSync(dir, { recursive: true, force: true })
}

function tapRunner(outputs, exitCodes = {}) {
  return async (payload) => {
    fs.writeFileSync(payload.stdoutPath, outputs[payload.command] ?? '')
    fs.writeFileSync(payload.stderrPath, '')
    return {
      exitCode: exitCodes[payload.command] ?? 0,
      signal: null,
      timedOut: false,
      overflow: false,
      spawnError: null,
      durationMs: 1,
    }
  }
}

function twoCommandConfig() {
  return {
    version: 1,
    commands: [
      { id: 'alpha', command: 'alpha', format: 'node-tap' },
      { id: 'zero', command: 'zero', format: 'node-tap', minCount: 0 },
    ],
  }
}

test('#279: a zero-exit command that executed no test is inconclusive, not a pass', async () => {
  const worktree = tempWorktree()
  try {
    const receipt = await runDiscovery({
      worktreePath: worktree,
      diagnosticsDir: path.join(worktree, 'diag'),
      timeoutMs: 10000,
      runner: tapRunner({ alpha: PASS_SUMMARY, zero: ZERO_SUMMARY }),
      config: twoCommandConfig(),
    })
    assert.equal(receipt.ok, false)
    assert.equal(receipt.inconclusive, true)
    assert.equal(receipt.reason, NO_TESTS_RAN_REASON)
    assert.match(receipt.error, /zero: no tests ran/)
    const zero = receipt.commands.find((command) => command.id === 'zero')
    assert.equal(zero.exitCode, 0, 'the recorded exit code stays truthful')
    assert.equal(zero.count, 0)
    assert.equal(zero.ok, false)
    assert.equal(zero.inconclusive, true)
    assert.equal(zero.reason, NO_TESTS_RAN_REASON)
    assert.equal(zero.stdoutTail, '# fail 0', 'the runner summary tail is kept for the reader')
    assert.equal(receipt.commands.find((command) => command.id === 'alpha').ok, true)
  } finally {
    removeTemp(worktree)
  }
})

test('#320: discovery keys off the parsed TAP stream, not the summary line alone', async () => {
  const worktree = tempWorktree()
  try {
    const receipt = await runDiscovery({
      worktreePath: worktree,
      diagnosticsDir: path.join(worktree, 'diag'),
      timeoutMs: 10000,
      // #320 rules on raw output that carries no summary the runner-summary
      // reader can see. Discovery has already parsed this TAP stream, so its
      // empty plan is the runner's own report of zero tests and the explicit
      // minCount 0 keeps tolerating it — `# tests 0` above is what stays
      // inconclusive.
      runner: tapRunner({ alpha: PASS_SUMMARY, zero: 'TAP version 13\n1..0\n' }),
      config: twoCommandConfig(),
    })
    assert.equal(receipt.ok, true)
    assert.equal(Object.hasOwn(receipt, 'inconclusive'), false)
    const zero = receipt.commands.find((command) => command.id === 'zero')
    assert.equal(zero.ok, true)
    assert.equal(Object.hasOwn(zero, 'inconclusive'), false)
  } finally {
    removeTemp(worktree)
  }
})

test('#279: a nonzero exit keeps the exit-code verdict and is never inconclusive', async () => {
  const worktree = tempWorktree()
  try {
    const receipt = await runDiscovery({
      worktreePath: worktree,
      diagnosticsDir: path.join(worktree, 'diag'),
      timeoutMs: 10000,
      runner: tapRunner({ alpha: PASS_SUMMARY, zero: ZERO_SUMMARY }, { zero: 2 }),
      config: twoCommandConfig(),
    })
    assert.equal(receipt.ok, false)
    assert.equal(Object.hasOwn(receipt, 'inconclusive'), false)
    assert.match(receipt.error, /zero: exit code 2/)
    assert.equal(Object.hasOwn(receipt.commands.find((command) => command.id === 'zero'), 'inconclusive'), false)
  } finally {
    removeTemp(worktree)
  }
})

test('#279: the executed-test count and verdict read the runner summary, not the TAP plan', () => {
  assert.equal(executedTestCount(ZERO_SUMMARY), 0)
  assert.equal(executedTestCount('ℹ tests 0\nℹ pass 0\nℹ fail 0\n'), 0)
  // The plan and `ok` lines are parseTap's job; this helper reads the runner's
  // own summary so a hand-assembled TAP stream cannot claim executed tests.
  assert.equal(executedTestCount('TAP version 13\nok 1 - a\nok 2 - b\n1..2\n'), null)
  assert.equal(executedTestCount('TAP version 13\n1..2\n# pass 2\n# fail 0\n'), 2)
  assert.equal(executedTestCount('ℹ tests 3\nℹ pass 3\nℹ fail 0\n'), 3)
  assert.equal(executedTestCount('no summary here\n'), null)
  assert.deepEqual(testRunVerdict({ exitCode: 0, executed: 0 }), {
    ok: false,
    inconclusive: true,
    reason: NO_TESTS_RAN_REASON,
  })
  // #320: unknown is not zero. A summary-less zero-exit run is inconclusive
  // with its own reason, while `executed: 0` keeps #279's reason above.
  assert.deepEqual(testRunVerdict({ exitCode: 0, executed: null }), {
    ok: false,
    inconclusive: true,
    reason: NO_TEST_SUMMARY_REASON,
  })
  assert.deepEqual(testRunVerdict({ exitCode: 0, executed: 2 }), { ok: true, inconclusive: false, reason: null })
  assert.deepEqual(testRunVerdict({ exitCode: 1, executed: 0 }), { ok: false, inconclusive: false, reason: null })
  // The exit code already says it failed; an unknown count changes nothing.
  assert.deepEqual(testRunVerdict({ exitCode: 1, executed: null }), { ok: false, inconclusive: false, reason: null })
})

test('#279: an old receipt that claimed ok with zero tests is not passing evidence', () => {
  const legacy = receipt({ ok: true, tests: [] })
  const record = normalizeEvidence(legacy, EVIDENCE_SOURCE.DISCOVERY)
  assert.equal(record.ok, false)
  assert.match(record.evidence, /no executed tests/)
})

test('#279: verify inherits the test-class rule and leaves non-test checks alone', async () => {
  const zeroRun = { exitCode: 0, stdout: ZERO_SUMMARY, stderr: '', truncated: false }
  assert.equal(testRunStatus(zeroRun), 'inconclusive')
  assert.match(testSummary(zeroRun, 1000), /no tests ran.*# fail 0/)
  assert.equal(testRunStatus({ exitCode: 0, stdout: PASS_SUMMARY }), 'passed')
  assert.equal(testRunStatus({ exitCode: 1, stdout: ZERO_SUMMARY }), 'failed')

  const worktree = tempWorktree()
  try {
    const [tsc, missing, passing] = await runVerification({
      worktreePath: worktree,
      timeoutMs: 120000,
      checks: [
        { kind: 'tsc', label: 'types' },
        { kind: 'tests', label: 'missing', files: ['does-not-exist.test.mjs'] },
        { kind: 'tests', label: 'alpha', files: ['alpha.test.mjs'] },
      ],
    })
    assert.equal(tsc.status, 'unavailable', 'tsc keeps its own non-test verdict rule')
    assert.equal(missing.status, 'failed')
    fs.writeFileSync(path.join(worktree, 'alpha.test.mjs'), "import test from 'node:test'\ntest('alpha', () => {})\n")
    assert.equal(passing.status, 'failed', 'the file did not exist when the check started')
  } finally {
    removeTemp(worktree)
  }
})

test('#279: verify runs a real one-test file as passed', async () => {
  const worktree = tempWorktree()
  try {
    fs.writeFileSync(path.join(worktree, 'alpha.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('alpha', () => assert.equal(1, 1))\n")
    const [check] = await runVerification({
      worktreePath: worktree,
      timeoutMs: 120000,
      checks: [{ kind: 'tests', label: 'alpha', files: ['alpha.test.mjs'] }],
    })
    assert.equal(check.status, 'passed')
    assert.equal(check.exitCode, 0)
    // #325: a passing run keeps its real executed count and the per-test point
    // the runner reported, instead of an empty tests array.
    assert.equal(check.count, 1)
    assert.deepEqual(check.tests, [{ name: 'alpha', ok: true }])
    assert.match(check.summary, /^1 passed/)
  } finally {
    removeTemp(worktree)
  }
})

// #252: the owning worker and the assigned reviewer record receipts with a
// source (by, role) and the tip they ran on. A passing receipt at the mission
// tip resolves the check and names its producer; a moved tip, another
// mission, or an unacceptable source never passes.
function verifiedReceipt(overrides = {}) {
  return {
    id: 'run-1',
    missionId: 'M1',
    name: 'tests tests/pass.test.mjs',
    kind: 'tests',
    command: 'node --test tests/pass.test.mjs',
    status: 'passed',
    ok: true,
    exitCode: 0,
    summary: '1 passed',
    tests: [{ name: 'one plus one', ok: true }],
    count: 1,
    commit: TIP,
    tip: TIP,
    by: 'worker-m1',
    role: 'worker',
    recordedAt: 1,
    ...overrides,
  }
}

test('#252: a worker receipt at the tip corroborates the check and names its source', () => {
  const mission = {
    id: 'M1',
    kind: 'build',
    owner: 'worker-m1',
    completionReport: { checks: [{ name: 'worker verification', runId: 'run-1' }] },
    testRuns: [verifiedReceipt()],
  }
  assert.deepEqual(unverifiedCheckWarnings(mission, TIP), [])
  const [row] = checkResolutions(mission, TIP)
  assert.equal(row.state, 'passed')
  assert.equal(row.resolution, `passed at ${TIP} (worker receipt by worker-m1)`)
  assert.equal(row.commit, TIP)
  assert.equal(row.runId, 'run-1')
  assert.equal(row.by, 'worker-m1')
  assert.equal(row.role, 'worker')
  assert.equal(row.warning, null)
})

test('#252: a reviewer receipt at the tip corroborates the check and names the reviewer', () => {
  const mission = {
    id: 'M1',
    kind: 'build',
    owner: 'worker-m1',
    completionReport: { checks: [{ name: 'reviewer verification', runId: 'run-1' }] },
    testRuns: [verifiedReceipt({ by: 'reviewer-m1', role: 'reviewer' })],
  }
  assert.deepEqual(unverifiedCheckWarnings(mission, TIP), [])
  const [row] = checkResolutions(mission, TIP)
  assert.equal(row.state, 'passed')
  assert.equal(row.resolution, `passed at ${TIP} (reviewer receipt by reviewer-m1)`)
  assert.equal(row.by, 'reviewer-m1')
  assert.equal(row.role, 'reviewer')
})

test('#252: a worker receipt at a moved tip is stale, not passed', () => {
  const mission = {
    id: 'M1',
    kind: 'build',
    owner: 'worker-m1',
    completionReport: { checks: [{ name: 'worker verification', runId: 'run-1' }] },
    testRuns: [verifiedReceipt()],
  }
  const warnings = unverifiedCheckWarnings(mission, NEW_TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].state, 'stale')
  assert.equal(warnings[0].resolution, `no recorded run at ${NEW_TIP}`)
  assert.match(warnings[0].message, new RegExp(`no recorded run at ${NEW_TIP}`))
  assert.match(warnings[0].message, new RegExp(TIP))
  assert.match(warnings[0].message, /worker receipt by worker-m1/)
  assert.match(warnings[0].message, /tower_verify/)
  assert.equal(warnings[0].by, 'worker-m1')
  assert.equal(warnings[0].role, 'worker')
  const [row] = checkResolutions(mission, NEW_TIP)
  assert.equal(row.state, 'stale')
  assert.equal(row.commit, TIP)
  assert.notEqual(row.state, 'passed')
})

test('#252: a reviewer receipt at the old tip does not satisfy the moved tip', () => {
  const mission = {
    id: 'M1',
    kind: 'build',
    owner: 'worker-m1',
    completionReport: { checks: [{ name: 'reviewer verification', runId: 'run-1' }] },
    testRuns: [verifiedReceipt({ by: 'reviewer-m1', role: 'reviewer' })],
  }
  const warnings = unverifiedCheckWarnings(mission, NEW_TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].state, 'stale')
  assert.equal(warnings[0].resolution, `no recorded run at ${NEW_TIP}`)
  assert.match(warnings[0].message, /reviewer receipt by reviewer-m1/)
  assert.equal(checkResolutions(mission, TIP)[0].state, 'passed', 'the same receipt is valid at the tip it recorded')
  assert.equal(checkResolutions(mission, NEW_TIP)[0].state, 'stale', 'it never passes a different tip')
})

test('#252: a receipt from another mission or an unacceptable source is inadmissible, never missing-or-passed', () => {
  const base = {
    id: 'M1',
    kind: 'build',
    owner: 'worker-m1',
    completionReport: { checks: [{ name: 'worker verification', runId: 'run-1' }] },
  }
  const foreignWorker = { ...base, testRuns: [verifiedReceipt({ by: 'worker-m2' })] }
  const foreignRow = checkResolutions(foreignWorker, TIP)[0]
  assert.equal(foreignRow.state, 'inadmissible')
  assert.match(foreignRow.resolution, /not admissible/)
  assert.match(foreignRow.warning, /worker-m2 is not the owner of mission M1/)
  assert.match(foreignRow.warning, /tower_verify/)
  assert.equal(foreignRow.by, 'worker-m2')
  assert.equal(foreignRow.role, 'worker')
  assert.equal(unverifiedCheckWarnings(foreignWorker, TIP)[0].state, 'inadmissible')

  const otherMission = { ...base, testRuns: [verifiedReceipt({ missionId: 'M2' })] }
  const otherRow = checkResolutions(otherMission, TIP)[0]
  assert.equal(otherRow.state, 'inadmissible')
  assert.match(otherRow.warning, /receipt belongs to mission M2, not M1/)

  const badRole = { ...base, testRuns: [verifiedReceipt({ by: 'tower', role: 'tower' })] }
  const badRoleRow = checkResolutions(badRole, TIP)[0]
  assert.equal(badRoleRow.state, 'inadmissible')
  assert.match(badRoleRow.warning, /neither the mission's owning worker nor an assigned reviewer/)

  const incomplete = { ...base, testRuns: [verifiedReceipt({ by: 'worker-m1', role: '' })] }
  const incompleteRow = checkResolutions(incomplete, TIP)[0]
  assert.equal(incompleteRow.state, 'inadmissible')
  assert.match(incompleteRow.warning, /source is incomplete/)
})

test('#252: a failed worker receipt at the tip fails the check and its warning names the source and both remedies', () => {
  const mission = {
    id: 'M1',
    kind: 'build',
    owner: 'worker-m1',
    completionReport: { checks: [{ name: 'worker verification', runId: 'run-1' }] },
    testRuns: [verifiedReceipt({ ok: false, status: 'failed', exitCode: 1, summary: '1 failed' })],
  }
  const warnings = unverifiedCheckWarnings(mission, TIP)
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0].state, 'failed')
  assert.equal(warnings[0].resolution, `failed at ${TIP} (worker receipt by worker-m1)`)
  assert.match(warnings[0].message, /worker receipt by worker-m1/)
  assert.match(warnings[0].message, /tower_verify/)
  assert.match(warnings[0].message, /record_check/)
})
