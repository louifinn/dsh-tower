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
import { runVerification, testRunStatus, testSummary } from '../adapters/verify.js'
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
