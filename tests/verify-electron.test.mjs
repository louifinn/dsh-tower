import './helpers/ptc-stub.mjs'
// #320: a test-class run whose output carries no runner summary is unknown, not
// a pass — and on an Electron host the child must be told to run as Node, or
// `process.execPath` starts a second app instance that prints nothing and exits
// 0. That combination is exactly what recorded five `status: "passed"` receipts
// with `tests: []` on this host.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { testProcessEnv } from '../adapters/tests.js'
import { parseReportedTests, resolveNodeExecutable, runVerification, testRunStatus, testSummary } from '../adapters/verify.js'
import { NO_TEST_SUMMARY_REASON, executedTestCount } from '../domain/evidence.js'

const NO_SUMMARY = 'Electron 39.0.0 starting\n'
const PASS_SUMMARY = 'TAP version 13\nok 1 - alpha\n1..1\n# tests 1\n# pass 1\n# fail 0\n'

function tempWorktree() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-electron-'))
}

test('#320: a zero-exit run without a runner summary is inconclusive, never passed', () => {
  const noSummary = { exitCode: 0, stdout: NO_SUMMARY, stderr: '', truncated: false }
  assert.equal(executedTestCount(noSummary.stdout), null)
  assert.equal(testRunStatus(noSummary), 'inconclusive')
  const summary = testSummary(noSummary, 1000)
  assert.ok(summary.includes(NO_TEST_SUMMARY_REASON), summary)
  assert.match(summary, /Electron 39\.0\.0 starting/, 'the output tail says what the child printed')

  // A real runner summary still passes, and a non-zero exit is still failed.
  assert.equal(testRunStatus({ exitCode: 0, stdout: PASS_SUMMARY, stderr: '' }), 'passed')
  assert.equal(testRunStatus({ exitCode: 1, stdout: NO_SUMMARY, stderr: '' }), 'failed')
  // Empty output is the same unknown: exit 0 proves nothing about tests.
  assert.equal(testRunStatus({ exitCode: 0, stdout: '', stderr: '' }), 'inconclusive')
  assert.ok(testSummary({ exitCode: 0, stdout: '' }, 1000).includes(NO_TEST_SUMMARY_REASON))
})

test('#320: an Electron host gains ELECTRON_RUN_AS_NODE in the test-child environment', () => {
  const electron = testProcessEnv({ PATH: '/bin', SECRET_TOKEN: 'x' }, { electron: '39.0.0', node: '22.0.0' })
  assert.equal(electron.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(electron.PATH, '/bin')
  assert.equal(electron.SECRET_TOKEN, undefined, 'the allow-list still drops secrets')

  const plain = testProcessEnv({ PATH: '/bin' }, { node: '22.0.0' })
  assert.equal(Object.hasOwn(plain, 'ELECTRON_RUN_AS_NODE'), false, 'a plain Node host gains nothing')

  // The allow-list carries a caller-supplied value instead of dropping it.
  assert.equal(testProcessEnv({ ELECTRON_RUN_AS_NODE: '1' }, { node: '22.0.0' }).ELECTRON_RUN_AS_NODE, '1')
})

test('#320: verify spawns a test child as Node on a stubbed Electron host', async () => {
  const worktree = tempWorktree()
  try {
    fs.writeFileSync(
      path.join(worktree, 'electron-env.test.mjs'),
      "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('the child is Node', () => assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1'))\n",
    )
    const previous = Object.getOwnPropertyDescriptor(process.versions, 'electron')
    try {
      // Stub the Electron host without killing this process: `testProcessEnv`
      // reads `process.versions` when the child environment is built.
      Object.defineProperty(process.versions, 'electron', { value: '39.0.0', configurable: true })
      const [check] = await runVerification({
        worktreePath: worktree,
        timeoutMs: 120000,
        checks: [{ kind: 'tests', label: 'electron-env', files: ['electron-env.test.mjs'] }],
      })
      assert.equal(check.status, 'passed', check.summary)
    } finally {
      if (previous) Object.defineProperty(process.versions, 'electron', previous)
      else delete process.versions.electron
    }
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// #325: on an Electron host process.execPath is the app binary. Even started
// with ELECTRON_RUN_AS_NODE=1 that is Electron's bundled Node, not the host's
// plain Node: under Electron 44 (Node 24.22.3) on Windows every integration
// teardown failed with EPERM because its fs.rmSync cannot remove a temp repo's
// read-only .git/objects files, while the same file passed under plain Node.
// The verifier therefore resolves a real plain Node executable, falls back to
// process.execPath only when none exists, and records the per-test points it
// parsed from the child's report so a failing test is named in the receipt.

test('#325: a plain Node host keeps process.execPath; an Electron host resolves a plain node executable', () => {
  const plain = resolveNodeExecutable({
    execPath: '/usr/bin/node',
    versions: { node: '25.8.1' },
    env: { PATH: '/custom/bin' },
    platform: 'linux',
    isExecutable: () => true,
  })
  assert.deepEqual(plain, { file: '/usr/bin/node', source: 'host' }, 'a plain Node host never swaps its own runtime')

  const probed = []
  const windows = resolveNodeExecutable({
    execPath: 'C:\\Apps\\DeepSeek Harness.exe',
    versions: { electron: '44.11.5', node: '24.22.3' },
    env: { Path: '"C:\\Tools\\bin";relative\\tools;C:\\NoNode;C:\\Program Files\\nodejs' },
    platform: 'win32',
    isExecutable: (file) => {
      probed.push(file)
      return file.toLowerCase() === 'c:\\program files\\nodejs\\node.exe'
    },
  })
  assert.deepEqual(windows, { file: 'C:\\Program Files\\nodejs\\node.exe', source: 'path' })
  assert.ok(probed.length > 0, 'the resolver actually probes PATH candidates')
  assert.ok(probed.every((file) => file.toLowerCase().endsWith('\\node.exe')), 'only real node.exe files are candidates, never the .bat/.cmd shims on PATH')
  assert.ok(probed.every((file) => !file.toLowerCase().startsWith('relative')), 'a relative PATH entry is never resolved against the mission worktree')

  const posix = resolveNodeExecutable({
    execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
    versions: { electron: '44.11.5', node: '24.22.3' },
    env: { PATH: '/opt/homebrew/bin:/usr/local/bin' },
    platform: 'darwin',
    isExecutable: (file) => file === '/usr/local/bin/node',
  })
  assert.deepEqual(posix, { file: '/usr/local/bin/node', source: 'path' })

  const fallback = resolveNodeExecutable({
    execPath: 'C:\\Apps\\DeepSeek Harness.exe',
    versions: { electron: '44.11.5', node: '24.22.3' },
    env: { Path: 'C:\\NoNode' },
    platform: 'win32',
    isExecutable: () => false,
  })
  assert.deepEqual(
    fallback,
    { file: 'C:\\Apps\\DeepSeek Harness.exe', source: 'fallback' },
    'without a plain Node the ELECTRON_RUN_AS_NODE process.execPath fallback stays available',
  )

  const sameBinary = resolveNodeExecutable({
    execPath: 'C:\\Electron\\node.exe',
    versions: { electron: '44.11.5' },
    env: { Path: 'C:\\Electron;C:\\Tools\\nodejs' },
    platform: 'win32',
    isExecutable: (file) => file.toLowerCase().endsWith('\\node.exe'),
  })
  assert.deepEqual(
    sameBinary,
    { file: 'C:\\Tools\\nodejs\\node.exe', source: 'path' },
    'the Electron binary is never selected back as plain Node even when it is named node.exe',
  )
})

test('#325: the default resolver finds a real node-named file on this platform PATH', () => {
  const bin = tempWorktree()
  try {
    const name = process.platform === 'win32' ? 'node.exe' : 'node'
    const file = path.join(bin, name)
    fs.writeFileSync(file, '')
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755)
    const resolved = resolveNodeExecutable({
      execPath: path.join(bin, 'electron-app'),
      versions: { electron: '44.11.5', node: '24.22.3' },
      env: { PATH: bin },
      platform: process.platform,
    })
    assert.deepEqual(resolved, { file, source: 'path' })
  } finally {
    fs.rmSync(bin, { recursive: true, force: true })
  }
})

test('#325: a failing test run on an Electron host records the failing test name, not a trailing brace', async () => {
  const worktree = tempWorktree()
  const previous = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  try {
    fs.writeFileSync(
      path.join(worktree, 'failing.test.mjs'),
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('the broken expectation fails', () => { assert.equal(1, 2) })",
        "test('the healthy control passes', () => assert.equal(2, 2))",
        '',
      ].join('\n'),
    )
    // Stub the Electron host exactly as #320 does; no real Electron binary is needed.
    Object.defineProperty(process.versions, 'electron', { value: '44.11.5', configurable: true })
    const [check] = await runVerification({
      worktreePath: worktree,
      timeoutMs: 120000,
      checks: [{ kind: 'tests', label: 'failing', files: ['failing.test.mjs'] }],
    })
    assert.equal(check.status, 'failed')
    assert.equal(check.exitCode, 1)
    assert.equal(check.count, 2, 'the runner summary reported two executed tests')
    assert.ok(Array.isArray(check.tests), 'the result carries per-test points parsed from the child output')
    assert.deepEqual(
      check.tests.map(({ name, ok }) => ({ name, ok })),
      [
        { name: 'the broken expectation fails', ok: false },
        { name: 'the healthy control passes', ok: true },
      ],
    )
    assert.equal(check.summary, '1 failed: the broken expectation fails')
    assert.equal(check.summary.endsWith('}'), false, 'the assertion dump brace is not the summary')
  } finally {
    if (previous) Object.defineProperty(process.versions, 'electron', previous)
    else delete process.versions.electron
    fs.rmSync(worktree, { recursive: true, force: true })
  }
})

test('#325: a passing test run reports passed with its executed count and per-test names', async () => {
  const worktree = tempWorktree()
  try {
    fs.writeFileSync(
      path.join(worktree, 'passing.test.mjs'),
      [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "test('alpha passes', () => assert.equal(1 + 1, 2))",
        "test('beta passes', () => assert.ok(true))",
        '',
      ].join('\n'),
    )
    const [check] = await runVerification({
      worktreePath: worktree,
      timeoutMs: 120000,
      checks: [{ kind: 'tests', label: 'passing', files: ['passing.test.mjs'] }],
    })
    assert.equal(check.status, 'passed')
    assert.equal(check.exitCode, 0)
    assert.equal(check.count, 2)
    assert.match(check.summary, /^2 passed/)
    assert.deepEqual(
      check.tests.map(({ name, ok }) => ({ name, ok })),
      [
        { name: 'alpha passes', ok: true },
        { name: 'beta passes', ok: true },
      ],
    )
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true })
  }
})

test('#325: per-test points are read from both the spec and TAP reporters, including nested and skipped points', () => {
  const spec = [
    '✔ alpha passes (0.5ms)',
    '﹣ gamma skipped (0.1ms) # SKIP',
    '▶ suite',
    '  ✖ nested fails (1.2ms)',
    '✖ suite (2.0ms)',
    'ℹ tests 4',
    'ℹ pass 1',
    'ℹ fail 2',
    'ℹ skipped 1',
    '',
    '✖ failing tests:',
    '✖ nested fails (1.2ms)',
    '}',
    '',
  ].join('\n')
  assert.deepEqual(parseReportedTests(spec), [
    { name: 'alpha passes', ok: true },
    { name: 'gamma skipped', ok: true, directive: 'SKIP' },
    { name: 'nested fails', ok: false },
    { name: 'suite', ok: false },
  ], 'the failure detail after the summary is not counted a second time')
  const specRun = { exitCode: 1, stdout: spec, stderr: '}', truncated: false }
  assert.equal(testRunStatus(specRun), 'failed')
  assert.equal(testSummary(specRun, 1000), '2 failed: nested fails, suite')

  const tap = [
    'TAP version 13',
    '# Subtest: alpha passes',
    'ok 1 - alpha passes',
    '# Subtest: beta fails',
    'not ok 2 - beta fails',
    '  ---',
    "  error: 'Expected 1 to equal 2'",
    '  ...',
    '# Subtest: gamma skipped',
    'ok 3 - gamma skipped # SKIP',
    '1..3',
    '# tests 3',
    '# pass 1',
    '# fail 1',
    '# skipped 1',
    '',
  ].join('\n')
  assert.deepEqual(parseReportedTests(tap), [
    { name: 'alpha passes', ok: true },
    { name: 'beta fails', ok: false },
    { name: 'gamma skipped', ok: true, directive: 'SKIP' },
  ])
  const tapRun = { exitCode: 1, stdout: tap, stderr: '', truncated: false }
  assert.equal(testSummary(tapRun, 1000), '1 failed: beta fails')

  // Bounds: a very long reported name is clipped, and a summary-less run still
  // produces no points and no pass (#320).
  const longName = 'x'.repeat(500)
  assert.equal(parseReportedTests(`✔ ${longName} (0.1ms)\nℹ tests 1\nℹ pass 1\n`)[0].name.length, 200)
  assert.deepEqual(parseReportedTests(NO_SUMMARY), [])
  assert.equal(testRunStatus({ exitCode: 0, stdout: NO_SUMMARY, stderr: '' }), 'inconclusive')
})

test('#325: runVerification spawns the injected nodeExecutable and reports a missing one honestly', async () => {
  const worktree = tempWorktree()
  try {
    fs.writeFileSync(path.join(worktree, 'alpha.test.mjs'), "import test from 'node:test'\ntest('alpha', () => {})\n")
    const missing = path.join(worktree, 'no-such-node-runtime')
    const [error] = await runVerification({
      worktreePath: worktree,
      timeoutMs: 30000,
      nodeExecutable: missing,
      checks: [{ kind: 'tests', label: 'injected missing runtime', files: ['alpha.test.mjs'] }],
    })
    assert.equal(error.status, 'error', 'the injected path is what spawn is asked to start')
    assert.match(error.summary, /^could not start the check:/)
    assert.equal(error.exitCode, null)
    assert.deepEqual(error.tests, [])
    assert.equal(Object.hasOwn(error, 'count'), false, 'a run that never started has no executed count')

    // An injected real Node executable is honored and yields the normal facts.
    const [passed] = await runVerification({
      worktreePath: worktree,
      timeoutMs: 30000,
      nodeExecutable: process.execPath,
      checks: [{ kind: 'tests', label: 'injected runtime', files: ['alpha.test.mjs'] }],
    })
    assert.equal(passed.status, 'passed')
    assert.equal(passed.count, 1)
    assert.deepEqual(passed.tests, [{ name: 'alpha', ok: true }])
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true })
  }
})
