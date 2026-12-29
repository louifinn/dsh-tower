import './helpers/ptc-stub.mjs'
// #260 durable background verify, test and completion-discovery jobs
// (ADR 0013). Real tool/runtime integration on temporary Git repositories plus
// pure outcome/contract checks.
//
// Covers: optional boolean async and exact-one accepted/sync output unions;
// honest/bounded outcomes; sync bytes unchanged; async verify all-pass with
// per-check receipts and settled-key re-run; dedupe, conflicting kind/key and
// sync-collision job-active; async verify failing check with later checks still
// recorded; async tower_test pass, fail, zero-tests inconclusive, timeout and
// disabled-component refusal before a row; async completion success, refusal
// after discovery with the receipt preserved, and turn-interrupt cancellation
// (verify/test/complete) with one notice and the wake skipped when the fake
// Host has no agents service; validation before rows.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { registerComponent, unregisterComponent } from '../host/capability-registry.js'
import { validateState } from '../domain/state.js'
import {
  JOB_PAYLOAD_MAX_BYTES,
  JOB_TRUNCATION_MARKER,
  createJobRow,
  jobInputDigest,
  jobOutcomeForCompleteResult,
  jobOutcomeForTestResult,
  jobOutcomeForVerifyResult,
} from '../domain/jobs.js'
import {
  SCHEMAS,
  completeOutputSchema,
  testOutputSchema,
  verifyOutputSchema,
} from '../domain/contracts/outputs.js'
import { validateJsonSchema } from './schema-validator.mjs'

const TOWER_EXEC = { agent: { id: 'tower-agent' } }
const DIGEST = (ch) => String(ch).repeat(64)

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function makeCtx() {
  const tools = new Map()
  const disposers = []
  let seq = 0
  const sentMessages = []
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => {
      seq += 1
      return {
        childId: `child-${seq}`,
        result: new Promise(() => {}), // #448: keep the manual plan attempt live until the worker reports through the protocol
      }
    },
    sendMessage: async (...args) => {
      sentMessages.push(args)
    },
    listDescendants: async () => [],
    interrupt: () => {},
  }
  const agentPresets = {
    list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }, { id: 'tower-survey-sandbox' }],
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') {
        disposers.push(dispose)
        return dispose
      }
      return () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      return undefined
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
      restrict() {},
    },
    systemPrompt: { section() {} },
    emit() {},
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return {
    ctx,
    tools,
    sentMessages,
    disposeAll() {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {
          // best effort cleanup
        }
      }
    },
  }
}

function installTools(options = {}) {
  const harness = makeCtx()
  registerTowerTools(harness.ctx, options)
  withRepoRootCwd(harness.tools)
  return { ...harness, runtime: runtimeState.jobsRuntime }
}

function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function writeRepoConfig(repo, value) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value))
}

/**
 * Real initialized repository with one active build mission, a committed
 * worktree and its registered worker. `setup({ root, repo, worktree })` writes
 * and commits the worktree files before tasks are marked done.
 */
async function missionFixture(prefix, { tasks = ['write files'], repoConfig = null, setup } = {}) {
  const { root, repo } = seedRepo(prefix)
  if (repoConfig) writeRepoConfig(repo, repoConfig)
  const harness = installTools()
  const call = (name, args, exec = TOWER_EXEC) => harness.tools.get(name).execute(args, exec)
  try {
    await call('tower_init', { repoRoot: repo })
    const planned = await call('tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Repo-code durable job', scope: ['src/**', 'tests/**', 'package.json', '*.mjs'], tasks, kind: 'build' }],
    })
    const missionId = planned.missions[0].id
    const worker = await call('tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    const workerExec = { agent: { id: worker.agentId } }
    const worktree = worker.worktree.path
    if (setup) await setup({ root, repo, worktree })
    for (const task of tasks) await call('tower_mission', { repoRoot: repo, missionId, taskDone: task })
    return {
      root,
      repo,
      tools: harness.tools,
      sentMessages: harness.sentMessages,
      disposeAll: harness.disposeAll,
      runtime: harness.runtime,
      call,
      missionId,
      worker,
      workerExec,
      worktree,
    }
  } catch (error) {
    harness.disposeAll()
    removeTemp(root)
    throw error
  }
}

async function driveIdle(runtime) {
  await runtime.waitForIdle()
  // Let the final `finally` removal run before the caller reads files.
  await new Promise((resolve) => setImmediate(resolve))
}

async function bounded(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${label}`)), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function waitForFile(file, ms = 15000) {
  const deadline = Date.now() + ms
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Write and commit files into the mission worktree. */
function writeWorktreeFiles(worktree, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(worktree, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  git(worktree, ['add', '-A'])
  git(worktree, ['commit', '-m', message])
}

const PASS_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 2))\n"
const FAIL_TEST = "import test from 'node:test'\nimport assert from 'node:assert/strict'\ntest('one plus one', () => assert.equal(1 + 1, 3))\n"
const PASSING_TAP = "node -e \"console.log('TAP version 13'); console.log('ok 1 - pass'); console.log('1..1'); console.log('# tests 1'); console.log('# pass 1'); console.log('# fail 0')\""

function discoveryPackage(command, extra = {}) {
  return JSON.stringify({
    name: 'repo-code-job-fixture',
    version: '1.0.0',
    tower: { testDiscovery: { version: 1, commands: [{ id: 'smoke', command, format: 'node-tap', ...extra }] } },
  })
}

test('#260 contract: verify/test/complete advertise optional async and exact-one output unions; outcome mapping is honest and bounded', async () => {
  const { tools, disposeAll } = installTools()
  try {
    const rows = [
      ['tower_verify', 'verify', SCHEMAS.verify, SCHEMAS.verifyAccepted, verifyOutputSchema, { ok: true, missionId: 'M1', checks: [] }],
      ['tower_test', 'test', SCHEMAS.test, SCHEMAS.testAccepted, testOutputSchema, { ok: true, configured: true }],
      ['tower_complete', 'complete', SCHEMAS.complete, SCHEMAS.completeAccepted, completeOutputSchema, { mission: {}, commits: 1, unread: 0 }],
    ]
    for (const [name, kind, syncBranch, acceptedBranch, union, syncSample] of rows) {
      const tool = tools.get(name)
      assert.ok(tool.description.length <= 300, `${name} description ${tool.description.length} <= 300`)
      assert.match(tool.description, /async:true/)
      assert.equal(tool.parameters.properties.async.type, 'boolean')
      assert.equal((tool.parameters.required ?? []).includes('async'), false, `${name} async is optional`)
      assert.equal(Object.hasOwn(tool.output.schema, 'type'), false, `${name} union has no outer type beside oneOf (Host strict validator rejects both)`)
      assert.deepEqual(Object.keys(tool.output.schema), ['oneOf'], `${name} output schema is exactly the oneOf union`)
      assert.equal(Array.isArray(tool.output.schema.oneOf), true)
      assert.equal(tool.output.schema.oneOf.length, 2)
      assert.equal(tool.output.schema.oneOf[0], syncBranch, `${name} keeps today's sync schema as branch 0`)
      assert.equal(tool.output.schema.oneOf[1], acceptedBranch)
      assert.equal(syncBranch.type, 'object', `${name} sync branch keeps its own object type`)
      assert.equal(acceptedBranch.type, 'object', `${name} accepted branch keeps its own object type`)
      assert.equal(union, tool.output.schema)
      for (const branch of tool.output.schema.oneOf) {
        assert.ok(branch.properties.timing, `${name} branch declares the optional timing envelope`)
        assert.ok(branch.properties.inbox, `${name} branch declares the optional inbox note`)
      }
      assert.equal(Object.hasOwn(acceptedBranch.properties, 'ok'), false, `${name} accepted branch declares no ok`)
      const accepted = { accepted: true, job: { id: 'job-1', kind, status: 'running', missionId: 'M1', requestedAt: 123 }, nextAction: 'keep working' }
      assert.deepEqual(validateJsonSchema(tool.output.schema, accepted), [], `${name} accepted handle matches exactly the accepted branch`)
      assert.equal(Object.hasOwn(accepted, 'ok'), false)
      assert.deepEqual(validateJsonSchema(tool.output.schema, { ...accepted, deduplicated: true }), [])
      assert.deepEqual(validateJsonSchema(tool.output.schema, syncSample), [], `${name} sync result matches the sync branch`)
      assert.ok(validateJsonSchema(acceptedBranch, { ...accepted, ok: true }).length > 0, `${name} accepted branch refuses an ok flag`)
      assert.ok(validateJsonSchema(acceptedBranch, { accepted: true }).length > 0, `${name} accepted branch requires the handle and nextAction`)
      const wrongKind = { ...accepted, job: { ...accepted.job, kind: kind === 'verify' ? 'test' : 'verify' } }
      assert.ok(validateJsonSchema(acceptedBranch, wrongKind).length > 0, `${name} accepted job is its own kind`)
    }

    // tower_verify outcomes: completed only when every check passed; any
    // non-passed check is failed with the catalogued tests-failed code.
    const check = (overrides = {}) => ({
      check: 'tests tests/pass.test.mjs',
      kind: 'tests',
      command: 'node --test tests/pass.test.mjs',
      status: 'passed',
      exitCode: 0,
      durationMs: 3,
      summary: '1 passed',
      truncated: false,
      runId: 'run-1',
      by: 'worker-m1',
      role: 'worker',
      tip: 'a'.repeat(40),
      ...overrides,
    })
    const verifyPass = jobOutcomeForVerifyResult('M1', { ok: true, missionId: 'M1', by: 'worker-m1', role: 'worker', treeTip: null, checks: [check(), check({ check: 'tsc', kind: 'tsc', runId: 'run-2', summary: 'noEmit ok', command: 'tsc --noEmit' })] })
    assert.equal(verifyPass.status, 'completed')
    assert.equal(verifyPass.result.ok, true)
    assert.match(verifyPass.result.summary, /verified M1: 2\/2 checks passed/)
    assert.deepEqual(verifyPass.result.runIds, ['run-1', 'run-2'])
    assert.equal(verifyPass.result.data.checks.length, 2)
    assert.equal(bytes(verifyPass.result) <= JOB_PAYLOAD_MAX_BYTES, true)

    const verifyFailed = jobOutcomeForVerifyResult('M1', { ok: false, missionId: 'M1', by: 'worker-m1', role: 'worker', treeTip: null, checks: [check(), check({ check: 'tests tests/fail.test.mjs', status: 'failed', exitCode: 1, summary: '1 failed: bad', runId: 'run-2' }), check({ check: 'tsc', kind: 'tsc', status: 'inconclusive', summary: 'no tests ran', runId: 'run-3' }), check({ check: 'shards:2', kind: 'shards', status: 'timeout', summary: 'timed out after 5000ms', runId: 'run-4' })] })
    assert.equal(verifyFailed.status, 'failed')
    assert.equal(verifyFailed.result, undefined)
    assert.equal(verifyFailed.error.code, 'tests-failed')
    assert.match(verifyFailed.error.message, /tests tests\/fail\.test\.mjs: failed/)
    assert.match(verifyFailed.error.message, /tsc: inconclusive/)
    assert.match(verifyFailed.error.message, /shards:2: timeout/)
    assert.deepEqual(verifyFailed.error.details.checks.map((entry) => entry.status), ['failed', 'inconclusive', 'timeout'])
    assert.deepEqual(verifyFailed.error.details.checks.map((entry) => entry.runId), ['run-2', 'run-3', 'run-4'])
    const verifyLies = jobOutcomeForVerifyResult('M1', { ok: true, missionId: 'M1', checks: [check({ status: 'failed' })] })
    assert.equal(verifyLies.status, 'failed', 'a result claiming ok with a failed check is never completed')
    assert.equal(jobOutcomeForVerifyResult('M1', { ok: true, missionId: 'M1', checks: [] }).status, 'failed')
    assert.equal(jobOutcomeForVerifyResult('M1', null).error.code, 'tool-internal')
    const verifyCancelled = jobOutcomeForVerifyResult('M1', { cancelled: true, detail: 'child aborted' })
    assert.equal(verifyCancelled.status, 'cancelled')
    assert.equal(verifyCancelled.error.code, 'cancelled')

    // tower_test outcomes: only a conclusive configured pass completes; zero
    // tests/inconclusive and failures are failed tests-failed; timeouts map to
    // tests-timeout; a failed job never carries an ok:true result.
    const testPass = jobOutcomeForTestResult('M1', { ok: true, configured: true, treeTip: 'b'.repeat(40), tests: [{ name: 'pass', ok: true }], commands: [{ id: 'smoke', ok: true, exitCode: 0, error: null }], receipt: { id: 'run-3', ok: true, tests: [{ name: 'pass', ok: true }], treeTip: 'b'.repeat(40), error: null, commands: [] } })
    assert.equal(testPass.status, 'completed')
    assert.equal(testPass.result.ok, true)
    assert.match(testPass.result.summary, /test discovery passed for M1: 1 test\(s\), receipt run-3/)
    assert.deepEqual(testPass.result.runIds, ['run-3'])
    assert.equal(testPass.result.data.testsCount, 1)
    const testInconclusive = jobOutcomeForTestResult('M1', { ok: false, configured: true, inconclusive: true, reason: 'no tests ran: the command exited 0 without executing a test', error: 'zero: no tests ran: the command exited 0 without executing a test', tests: [], commands: [{ id: 'zero', ok: false, exitCode: 0, error: 'no tests ran', inconclusive: true }], receipt: { id: 'run-4', ok: false, inconclusive: true, reason: 'no tests ran: the command exited 0 without executing a test', error: 'zero: no tests ran', commands: [{ id: 'zero', ok: false, exitCode: 0, error: 'no tests ran', inconclusive: true }] } })
    assert.equal(testInconclusive.status, 'failed')
    assert.equal(testInconclusive.result, undefined)
    assert.equal(testInconclusive.error.code, 'tests-failed')
    assert.equal(testInconclusive.error.details.inconclusive, true)
    assert.match(testInconclusive.error.details.reason, /no tests ran/)
    assert.match(testInconclusive.error.message, /failed/)
    const testLies = jobOutcomeForTestResult('M1', { ok: true, configured: true, inconclusive: true, reason: 'zero', receipt: { id: 'run-5', ok: true, inconclusive: true, reason: 'zero' } })
    assert.equal(testLies.status, 'failed', 'inconclusive can never complete the job')
    const testTimeout = jobOutcomeForTestResult('M1', { ok: false, configured: true, error: 'slow: timed out after 1500ms', tests: [], commands: [{ id: 'slow', ok: false, exitCode: null, error: 'timed out after 1500ms' }], receipt: { id: 'run-6', ok: false, error: 'slow: timed out after 1500ms', commands: [{ id: 'slow', ok: false, exitCode: null, error: 'timed out after 1500ms' }] } })
    assert.equal(testTimeout.status, 'failed')
    assert.equal(testTimeout.error.code, 'tests-timeout')
    assert.match(testTimeout.error.message, /exceeded its time budget/)
    const testUnconfigured = jobOutcomeForTestResult('M1', { ok: false, configured: false, error: 'tower.testDiscovery is not configured', tests: [], commands: [] })
    assert.equal(testUnconfigured.status, 'failed')
    assert.equal(testUnconfigured.error.code, 'tests-failed')
    assert.equal(jobOutcomeForTestResult('M1', { ok: true, configured: false }).status, 'failed')
    assert.equal(jobOutcomeForTestResult('M1', 42).error.code, 'tool-internal')
    assert.equal(jobOutcomeForTestResult('M1', { cancelled: true, detail: 'stopped' }).status, 'cancelled')

    // tower_complete outcomes: success completes with a bounded summary; a
    // malformed success and a cancelled marker fail closed/map to cancelled.
    const completePass = jobOutcomeForCompleteResult('M1', { mission: { status: 'completed' }, commits: 1, unread: 0, warnings: [{ code: 'checks-unverified' }] })
    assert.equal(completePass.status, 'completed')
    assert.equal(completePass.result.ok, true)
    assert.match(completePass.result.summary, /completed M1 \(1 commit, 1 warning\)/)
    assert.equal(completePass.result.data.status, 'completed')
    assert.equal(completePass.result.data.commits, 1)
    assert.equal(completePass.result.data.warnings.length, 1)
    assert.equal(jobOutcomeForCompleteResult('M1', { ok: true }).status, 'failed')
    assert.equal(jobOutcomeForCompleteResult('M1', null).error.code, 'tool-internal')
    const completeCancelled = jobOutcomeForCompleteResult('M1', { cancelled: true, detail: 'turn stopped' })
    assert.equal(completeCancelled.status, 'cancelled')
    assert.equal(completeCancelled.error.code, 'cancelled')

    // Bounded results/errors: deterministic <= 8 KiB with a truncation marker.
    const hugePass = jobOutcomeForVerifyResult('M1', { ok: true, missionId: 'M1', by: 'w', role: 'worker', checks: Array.from({ length: 10 }, (_, index) => check({ check: `tests ${'x'.repeat(3000)}-${index}.test.mjs`, runId: `run-${index + 1}` })) })
    assert.equal(hugePass.status, 'completed')
    assert.ok(bytes(hugePass.result) <= JOB_PAYLOAD_MAX_BYTES)
    assert.ok(hugePass.result.summary.includes('truncated'), 'oversize completed data is dropped with a marker')
    assert.equal(hugePass.result.data, undefined)
    assert.deepEqual(hugePass, jobOutcomeForVerifyResult('M1', { ok: true, missionId: 'M1', by: 'w', role: 'worker', checks: Array.from({ length: 10 }, (_, index) => check({ check: `tests ${'x'.repeat(3000)}-${index}.test.mjs`, runId: `run-${index + 1}` })) }), 'bounded output is deterministic')
    const hugeVerifyError = jobOutcomeForVerifyResult('M1', { ok: false, checks: [check({ status: 'failed', summary: 'S'.repeat(20000) })] })
    assert.equal(hugeVerifyError.status, 'failed')
    assert.ok(bytes(hugeVerifyError.error) <= JOB_PAYLOAD_MAX_BYTES)
    assert.ok(hugeVerifyError.error.message.includes(JOB_TRUNCATION_MARKER.trim().replace(/^…\s*/, '')))
    assert.equal(hugeVerifyError.error.details, undefined)
    const hugeTestError = jobOutcomeForTestResult('M1', { ok: false, configured: true, error: 'E'.repeat(20000), commands: Array.from({ length: 200 }, (_, index) => ({ id: `c${index}`, ok: false, exitCode: 1, error: 'F'.repeat(2000) })), receipt: { id: 'run-9', ok: false, error: 'E'.repeat(20000) } })
    assert.equal(hugeTestError.status, 'failed')
    assert.ok(bytes(hugeTestError.error) <= JOB_PAYLOAD_MAX_BYTES)
    assert.ok(hugeTestError.error.message.includes('truncated'))
    const hugeComplete = jobOutcomeForCompleteResult('M1', { mission: { status: 'completed' }, commits: 1, unread: 0, warnings: Array.from({ length: 400 }, (_, index) => ({ index, message: 'W'.repeat(200) })) })
    assert.equal(hugeComplete.status, 'completed')
    assert.ok(bytes(hugeComplete.result) <= JOB_PAYLOAD_MAX_BYTES)
    assert.ok(hugeComplete.result.summary.includes('truncated'))
    assert.equal(hugeComplete.result.data, undefined)
  } finally {
    disposeAll()
  }

  // The optional ledger accepts these kinds as running rows without a schema
  // bump and still forbids a second repository-code job for the same mission.
  const baseState = { schemaVersion: 5, revision: 1, createdAt: 1, updatedAt: 1, base: 'main', towerAgentId: 'tower-agent', missions: [], messages: [], messageSeq: 0 }
  const running = (seq, kind, missionId) => createJobRow({ seq, kind, missionId, agentId: 'child-1', agentName: 'worker-m1', inputDigest: DIGEST('a'), host: { pid: 4242, boot: 'boot-current' }, now: 100 })
  validateState({ ...baseState, jobs: [running(1, 'complete', 'M1')], jobSeq: 1 })
  validateState({ ...baseState, jobs: [running(1, 'verify', 'M1'), running(2, 'complete', 'M2')], jobSeq: 2 })
  assert.throws(() => validateState({ ...baseState, jobs: [running(1, 'verify', 'M1'), running(2, 'complete', 'M1')], jobSeq: 2 }), (error) => error?.code === 'state-corrupt')
})

test('async verify all-pass: accepted handle without ok, same-key dedupe, conflicting kind/key and sync collision job-active, receipts recorded, settled key mints a fresh id', async () => {
  let gate
  const fix = await missionFixture('dsh-tower-job-verify-pass-', {
    tasks: ['write the gated test'],
    setup: async ({ root, worktree }) => {
      gate = {
        started: path.join(root, 'verify-gate-started'),
        release: path.join(root, 'verify-gate-release'),
      }
      writeWorktreeFiles(worktree, {
        'tests/gated.test.mjs': [
          "import fs from 'node:fs'",
          "import test from 'node:test'",
          "import assert from 'node:assert/strict'",
          `const started = ${JSON.stringify(gate.started)}`,
          `const release = ${JSON.stringify(gate.release)}`,
          "test('gated verification', async () => {",
          "  fs.writeFileSync(started, 'started')",
          "  while (!fs.existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 25))",
          "  assert.equal(1 + 1, 2)",
          "})",
          '',
        ].join('\n'),
        'tests/pass.test.mjs': PASS_TEST,
        'package.json': discoveryPackage(PASSING_TAP),
      }, 'gated verification fixture')
    },
  })
  try {
    const { tools, runtime, repo, missionId, workerExec, worktree } = fix
    const tool = tools.get('tower_verify')
    const checks = [{ kind: 'tests', files: ['tests/gated.test.mjs'] }]
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const started = Date.now()
      const accepted = await tool.execute({ repoRoot: repo, missionId, checks, async: true }, workerExec)
      const acceptedMs = Date.now() - started
      assert.ok(acceptedMs < 3000, `acceptance returned in ${acceptedMs}ms while the gated check waits`)
      assert.deepEqual(Object.keys(accepted), ['accepted', 'job', 'nextAction'])
      assert.equal(accepted.accepted, true)
      assert.equal(Object.hasOwn(accepted, 'ok'), false)
      assert.deepEqual(Object.keys(accepted.job), ['id', 'kind', 'status', 'missionId', 'requestedAt'])
      assert.equal(accepted.job.id, 'job-1')
      assert.equal(accepted.job.kind, 'verify')
      assert.equal(accepted.job.status, 'running')
      assert.equal(accepted.job.missionId, 'M1')
      assert.equal(Number.isInteger(accepted.job.requestedAt), true)
      assert.equal(accepted.deduplicated, undefined)
      assert.match(accepted.nextAction, /tower_inbox/)
      assert.deepEqual(validateJsonSchema(tool.output.schema, accepted), [])
      assert.deepEqual(runtime.pendingJobIds, ['job-1'])
      await waitForFile(gate.started)

      // Same acceptance key through the `id` alias and with async/repoRoot
      // excluded: returns the running row, deduplicated:true, no second runner.
      let state = readState(await Tower.open(repo))
      validateState(state)
      assert.equal(state.jobs.length, 1)
      assert.equal(state.jobSeq, 1)
      assert.equal(state.jobs[0].status, 'running')
      assert.equal(state.jobs[0].inputDigest, jobInputDigest({ missionId, checks }))
      assert.equal(state.jobs[0].agentId, fix.worker.agentId)
      assert.equal(state.jobs[0].agentName, fix.worker.name)
      assert.deepEqual(state.jobs[0].host, runtime.host)
      assert.equal((state.missions[0].testRuns ?? []).length, 0, 'the gated check has not recorded yet')
      const duplicate = await tool.execute({ repoRoot: repo, id: missionId, checks: [{ kind: 'tests', files: ['tests/gated.test.mjs'] }], async: true }, workerExec)
      assert.equal(duplicate.accepted, true)
      assert.equal(duplicate.deduplicated, true)
      assert.equal(duplicate.job.id, 'job-1')
      assert.equal(Object.hasOwn(duplicate, 'ok'), false)
      assert.deepEqual(validateJsonSchema(tool.output.schema, duplicate), [])
      assert.deepEqual(runtime.pendingJobIds, ['job-1'], 'dedupe starts no second runner')

      // Different substantive args on the same mission: job-active naming holder.
      await assert.rejects(
        tool.execute({ repoRoot: repo, missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }], async: true }, workerExec),
        (error) => error?.code === 'job-active' && /job-1/.test(error.message) && /verify for M1/.test(error.message) && error.details?.holder?.id === 'job-1' && error.details?.requested?.kind === 'verify',
      )
      // A different repository-code kind for the same mission collides too.
      await assert.rejects(
        tools.get('tower_test').execute({ repoRoot: repo, missionId, async: true }, workerExec),
        (error) => error?.code === 'job-active' && /job-1/.test(error.message) && /verify for M1/.test(error.message) && error.details?.holder?.kind === 'verify' && error.details?.requested?.kind === 'test',
      )
      // A synchronous call is refused rather than queued or duplicated.
      await assert.rejects(
        tool.execute({ repoRoot: repo, missionId, checks }, workerExec),
        (error) => error?.code === 'job-active' && /tower_verify refused with job-active/.test(error.message) && error.details?.holder?.id === 'job-1',
      )
      state = readState(await Tower.open(repo))
      validateState(state)
      assert.equal(state.jobs.length, 1)
      assert.equal(state.jobSeq, 1)
      assert.equal(state.jobs[0].status, 'running')
      assert.equal((state.missions[0].testRuns ?? []).length, 0, 'no refused call recorded a receipt')

      fs.writeFileSync(gate.release, 'go')
      await driveIdle(runtime)
      assert.deepEqual(unhandled, [], 'no background rejection escaped')
      const tower = await Tower.open(repo)
      state = readState(tower)
      validateState(state)
      const job = state.jobs.find((entry) => entry.id === 'job-1')
      assert.equal(job.status, 'completed')
      assert.equal(job.result.ok, true)
      assert.match(job.result.summary, /verified M1: 1\/1 checks passed/)
      assert.deepEqual(job.result.runIds, ['run-1'])
      assert.deepEqual(job.result.data.checks, [{ check: 'tests tests/gated.test.mjs', kind: 'tests', status: 'passed', runId: 'run-1' }])
      assert.ok(bytes(job.result) <= JOB_PAYLOAD_MAX_BYTES)
      assert.equal(job.error, null)
      assert.match(job.noticeId, /^msg-\d+$/)
      assert.equal(job.notifiedAt, null, 'this fake Host has no agents service: #262 wake is skipped without an attempt marker')
      assert.equal(runtime.lastSettlement.jobId, 'job-1')
      assert.equal(runtime.lastSettlement.status, 'completed')
      assert.equal(runtime.lastSettlement.settled, true)
      const tip = git(worktree, ['rev-parse', 'HEAD'])
      const mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'active', 'verification never changes mission status')
      assert.equal(mission.testRuns.length, 1)
      const receipt = mission.testRuns[0]
      assert.equal(receipt.id, 'run-1')
      assert.equal(receipt.status, 'passed')
      assert.equal(receipt.ok, true)
      assert.equal(receipt.by, fix.worker.name)
      assert.equal(receipt.role, 'worker')
      assert.equal(receipt.agentId, fix.worker.agentId)
      assert.equal(receipt.tip, tip)
      assert.equal(receipt.commit, tip)
      assert.equal(receipt.name, 'tests tests/gated.test.mjs')
      assert.deepEqual(receipt.tests, [{ name: 'gated verification', ok: true }])
      const notices = state.messages.filter((message) => message.from === 'tower-jobs')
      assert.equal(notices.length, 1)
      assert.equal(notices[0].id, job.noticeId)
      assert.equal(notices[0].to, fix.worker.name)
      assert.match(notices[0].subject, /job-1 completed: verify M1/)
      assert.match(notices[0].body, /verified M1: 1\/1 checks passed/)
      const activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 verify accepted for M1/.test(entry.text)))
      assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 verify M1 settled as completed/.test(entry.text)))
      assert.deepEqual(fix.sentMessages, [], 'wake never uses subagents.sendMessage (and this fake Host has no agents service)')

      // A settled matching key does not dedupe or block: a fresh id is minted.
      const fresh = await tool.execute({ repoRoot: repo, missionId, checks, async: true }, workerExec)
      assert.equal(fresh.accepted, true)
      assert.equal(fresh.deduplicated, undefined)
      assert.equal(fresh.job.id, 'job-2')
      await driveIdle(runtime)
      state = readState(tower)
      validateState(state)
      const second = state.jobs.find((entry) => entry.id === 'job-2')
      assert.equal(second.status, 'completed')
      assert.deepEqual(second.result.runIds, ['run-2'])
      assert.equal(state.jobSeq, 2)
      assert.equal(state.missions.find((entry) => entry.id === 'M1').testRuns.length, 2, 'both runs remain in mission.testRuns')
      assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 2)
    } finally {
      process.removeListener('unhandledRejection', onUnhandled)
    }
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('async verify with a failing check still runs later checks, records every receipt, and settles failed tests-failed with one notice', async () => {
  const fix = await missionFixture('dsh-tower-job-verify-fail-', {
    setup: async ({ worktree }) => {
      writeWorktreeFiles(worktree, { 'tests/fail.test.mjs': FAIL_TEST, 'tests/pass.test.mjs': PASS_TEST }, 'failing verification fixture')
    },
  })
  try {
    const { tools, runtime, repo, missionId, workerExec, worktree } = fix
    const accepted = await tools.get('tower_verify').execute({ repoRoot: repo, missionId, checks: [{ kind: 'tests', files: ['tests/fail.test.mjs'] }, { kind: 'tests', files: ['tests/pass.test.mjs'] }], async: true }, workerExec)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await driveIdle(runtime)
    const tower = await Tower.open(repo)
    const state = readState(tower)
    validateState(state)
    const job = state.jobs[0]
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null, 'a failed verify job carries an error, never an ok result')
    assert.equal(job.error.code, 'tests-failed')
    assert.match(job.error.message, /did not pass every check/)
    assert.match(job.error.message, /tests tests\/fail\.test\.mjs: failed/)
    assert.equal(job.error.details.checks.length, 1)
    assert.equal(job.error.details.checks[0].status, 'failed')
    assert.equal(job.error.details.checks[0].runId, 'run-1')
    assert.match(job.noticeId, /^msg-\d+$/)
    assert.equal(job.notifiedAt, null)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active')
    assert.equal(mission.testRuns.length, 2, 'the failing check did not stop the next check from recording')
    assert.deepEqual(mission.testRuns.map((run) => run.id), ['run-1', 'run-2'])
    assert.deepEqual(mission.testRuns.map((run) => run.status), ['failed', 'passed'])
    assert.deepEqual(mission.testRuns.map((run) => run.ok), [false, true])
    const tip = git(worktree, ['rev-parse', 'HEAD'])
    for (const receipt of mission.testRuns) {
      assert.equal(receipt.by, fix.worker.name)
      assert.equal(receipt.role, 'worker')
      assert.equal(receipt.agentId, fix.worker.agentId)
      assert.equal(receipt.tip, tip)
      assert.equal(receipt.commit, tip)
    }
    const notices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].to, fix.worker.name)
    assert.match(notices[0].subject, /job-1 failed: verify M1/)
    assert.match(notices[0].body, /tests-failed/)
    assert.equal(runtime.lastSettlement.status, 'failed')
    assert.equal(runtime.lastSettlement.settled, true)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('sync verify/test/complete output bytes and error shapes are the existing contracts, and async:false matches absent async', async () => {
  // tower_verify normal sync bytes: exact historical key order/fields; the
  // only volatile value (durationMs) is wildcarded in the serialized string.
  {
    const fix = await missionFixture('dsh-tower-job-sync-verify-', {
      setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST }, 'verify sync fixture'),
    })
    try {
      const { tools, repo, missionId, workerExec, worktree } = fix
      const result = await tools.get('tower_verify').execute({ repoRoot: repo, missionId, checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }], async: false }, workerExec)
      const tip = git(worktree, ['rev-parse', 'HEAD'])
      const serialized = JSON.stringify(result).replace(/"durationMs":\d+/g, '"durationMs":<ms>')
      const expected = `{"ok":true,"missionId":"M1","by":"${fix.worker.name}","role":"worker","treeTip":null,"checks":[{"check":"tests tests/pass.test.mjs","kind":"tests","command":"node --test tests/pass.test.mjs","status":"passed","exitCode":0,"durationMs":<ms>,"summary":"1 passed","truncated":false,"runId":"run-1","by":"${fix.worker.name}","role":"worker","tip":"${tip}"}]}`
      assert.equal(serialized, expected, 'sync verify bytes keep the historical object and key order')
      assert.equal(Object.hasOwn(result, 'accepted'), false)
      assert.equal(readState(await Tower.open(repo)).jobs ?? null, null, 'sync verify mints no job row')
      await assert.rejects(
        tools.get('tower_verify').execute({ repoRoot: repo, missionId, checks: [{ kind: 'tests', files: ['tests/../escape.test.mjs'] }], async: false }, workerExec),
        (error) => error?.code === 'invalid-argument' && /tower_verify only runs the fixed read-only whitelist/.test(error.message),
      )
      assert.equal(readState(await Tower.open(repo)).jobs ?? null, null, 'a refused sync verify mints no job row')
    } finally {
      fix.disposeAll()
      removeTemp(fix.root)
    }
  }

  // tower_test normal and failing sync paths, plus the exact unconfigured
  // refusal (also returned by async:true before any row).
  {
    const fix = await missionFixture('dsh-tower-job-sync-test-', {
      setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'package.json': discoveryPackage(PASSING_TAP) }, 'test sync fixture'),
    })
    try {
      const { tools, repo, missionId, workerExec, worktree } = fix
      const passed = await tools.get('tower_test').execute({ repoRoot: repo, missionId, async: false }, workerExec)
      assert.deepEqual(Object.keys(passed), ['ok', 'configured', 'treeTip', 'tests', 'commands', 'receipt'], 'sync test pass keeps historical top-level key order')
      assert.equal(passed.ok, true)
      assert.equal(passed.configured, true)
      assert.equal(passed.receipt.id, 'run-1')
      assert.equal(passed.receipt.ok, true)
      assert.equal(passed.receipt.error, null)
      assert.equal(Object.hasOwn(passed, 'accepted'), false)
      assert.equal(Object.hasOwn(passed, 'error'), false)
      assert.equal(readState(await Tower.open(repo)).jobs ?? null, null)
      writeWorktreeFiles(worktree, { 'package.json': discoveryPackage('node -e "process.exit(3)"') }, 'failing discovery')
      const failed = await tools.get('tower_test').execute({ repoRoot: repo, missionId, async: false }, workerExec)
      assert.deepEqual(Object.keys(failed), ['ok', 'configured', 'treeTip', 'tests', 'commands', 'receipt', 'error'])
      assert.equal(failed.ok, false)
      assert.equal(failed.configured, true)
      assert.equal(typeof failed.error, 'string')
      assert.equal(failed.receipt.ok, false)
      assert.equal(failed.receipt.id, 'run-2')
      assert.equal(Object.hasOwn(failed, 'accepted'), false)
    } finally {
      fix.disposeAll()
      removeTemp(fix.root)
    }
  }

  // tower_complete normal sync result keeps mission/commits/unread/warnings;
  // its refusal path stays a thrown catalogued error and mints no row.
  {
    const fix = await missionFixture('dsh-tower-job-sync-complete-', {
      repoConfig: { tests: { admission: 'complete', timeoutMs: 20000 } },
      tasks: ['write files', 'run tests'],
      setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage(PASSING_TAP) }, 'complete sync fixture'),
    })
    try {
      const { tools, repo, missionId, workerExec } = fix
      await assert.rejects(
        tools.get('tower_complete').execute({ repoRoot: repo, missionId, report: 'done', checks: [{ name: 'bogus', runId: 'run-999' }], async: false }, workerExec),
        (error) => error?.code === 'invalid-argument' && /run-999/.test(error.message),
      )
      assert.equal(readState(await Tower.open(repo)).jobs ?? null, null, 'a refused completion mints no job row')
      const result = await tools.get('tower_complete').execute({ repoRoot: repo, missionId, report: 'done', async: false }, workerExec)
      assert.deepEqual(Object.keys(result), ['mission', 'commits', 'unread', 'warnings'], 'sync completion keeps historical top-level key order')
      assert.equal(result.mission.status, 'completed')
      assert.equal(result.commits, 1)
      assert.equal(result.unread, 0)
      assert.deepEqual(result.warnings, [])
      assert.equal(Object.hasOwn(result, 'accepted'), false)
      const state = readState(await Tower.open(repo))
      validateState(state)
      assert.equal(state.jobs ?? null, null)
      assert.equal(state.missions[0].testRuns.length, 1, 'synchronous admission discovery recorded its receipt')
    } finally {
      fix.disposeAll()
      removeTemp(fix.root)
    }
  }

  // Unconfigured/discovery refusal bytes: async returns the same existing
  // configured:false payload synchronously and creates no job row.
  {
    const fix = await missionFixture('dsh-tower-job-unconfigured-', {})
    try {
      const { tools, repo, missionId, workerExec } = fix
      const expected = '{"ok":false,"configured":false,"error":"tower.testDiscovery is not configured in the worktree package.json","tests":[],"commands":[]}'
      for (const asyncValue of [undefined, false, true]) {
        const args = { repoRoot: repo, missionId, ...(asyncValue === undefined ? {} : { async: asyncValue }) }
        const result = await tools.get('tower_test').execute(args, workerExec)
        assert.equal(JSON.stringify(result), expected, `unconfigured discovery bytes (async=${String(asyncValue)})`)
        assert.deepEqual(validateJsonSchema(tools.get('tower_test').output.schema, result), [])
        assert.equal(readState(await Tower.open(repo)).jobs ?? null, null, 'no row for an unconfigured discovery refusal')
      }
    } finally {
      fix.disposeAll()
      removeTemp(fix.root)
    }
  }
})

test('async tower_test: configured pass, failing discovery, zero-tests inconclusive, then a timed-out discovery map to honest job outcomes and receipts without changing mission status', async () => {
  const fix = await missionFixture('dsh-tower-job-test-', {
    setup: async ({ worktree }) => {
      writeWorktreeFiles(worktree, {
        'package.json': discoveryPackage(PASSING_TAP),
        'zero.mjs': "process.stdout.write('TAP version 13\\n1..0\\n# tests 0\\n# pass 0\\n# fail 0\\n')\n",
      }, 'test job fixture')
    },
  })
  const timeoutFix = await missionFixture('dsh-tower-job-test-timeout-', {
    repoConfig: { tests: { timeoutMs: 1500 } },
    setup: async ({ root, worktree }) => {
      writeWorktreeFiles(worktree, {
        'package.json': discoveryPackage('node slow-discovery.mjs'),
        'slow-discovery.mjs': `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(path.join(root, 'slow-started'))}, 'started')\nawait new Promise((resolve) => setTimeout(resolve, 30000))\nfs.writeFileSync(${JSON.stringify(path.join(root, 'slow-finished'))}, 'finished')\nprocess.stdout.write('TAP version 13\\nok 1 - too late\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n')\n`,
      }, 'slow discovery fixture')
    },
  })
  try {
    const { tools, runtime, repo, missionId, workerExec, worktree } = fix
    const tower = await Tower.open(repo)
    const tool = tools.get('tower_test')

    // Configured pass.
    const accepted = await tool.execute({ repoRoot: repo, missionId, async: true }, workerExec)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.kind, 'test')
    assert.equal(accepted.job.id, 'job-1')
    assert.equal(Object.hasOwn(accepted, 'ok'), false)
    assert.deepEqual(validateJsonSchema(tool.output.schema, accepted), [])
    await driveIdle(runtime)
    let state = readState(tower)
    validateState(state)
    let job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'completed')
    assert.equal(job.result.ok, true)
    assert.match(job.result.summary, /test discovery passed for M1: 1 test\(s\), receipt run-1/)
    assert.deepEqual(job.result.runIds, ['run-1'])
    assert.equal(job.result.data.receiptId, 'run-1')
    assert.equal(job.result.data.testsCount, 1)
    assert.equal(job.notifiedAt, null)
    assert.equal(state.missions[0].status, 'active', 'tower_test never changes mission status')
    assert.equal(state.missions[0].testRuns.length, 1)
    assert.equal(state.missions[0].testRuns[0].ok, true)

    // Failing discovery: recorded failed receipt, job failed with tests-failed
    // and bounded diagnostics naming the failed command.
    writeWorktreeFiles(worktree, { 'package.json': discoveryPackage('node -e "process.exit(3)"') }, 'failing discovery')
    const failing = await tool.execute({ repoRoot: repo, id: missionId, async: true }, workerExec)
    assert.equal(failing.accepted, true)
    assert.equal(failing.job.id, 'job-2')
    await driveIdle(runtime)
    state = readState(tower)
    validateState(state)
    job = state.jobs.find((entry) => entry.id === 'job-2')
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'tests-failed')
    assert.match(job.error.message, /test discovery for M1 failed/)
    assert.equal(job.error.details.configured, true)
    assert.equal(job.error.details.receiptId, 'run-2')
    assert.equal(job.error.details.commands[0].id, 'smoke')
    assert.equal(job.error.details.commands[0].ok, false)
    assert.equal(Number.isInteger(job.error.details.commands[0].exitCode) && job.error.details.commands[0].exitCode !== 0, true)
    assert.equal(state.missions[0].status, 'active')
    assert.deepEqual(state.missions[0].testRuns.map((entry) => [entry.id, entry.ok]), [['run-1', true], ['run-2', false]])
    const failedNotice = state.messages.find((entry) => entry.id === job.noticeId)
    assert.equal(failedNotice.to, fix.worker.name)
    assert.match(failedNotice.subject, /job-2 failed: test M1/)
    assert.match(failedNotice.body, /tests-failed/)

    // Zero executed tests with minCount 0: inconclusive, never a completed ok.
    writeWorktreeFiles(worktree, {
      'package.json': discoveryPackage('node zero.mjs', { minCount: 0 }),
    }, 'zero tests discovery')
    const zero = await tool.execute({ repoRoot: repo, missionId, async: true }, workerExec)
    assert.equal(zero.accepted, true)
    assert.equal(zero.job.id, 'job-3')
    await driveIdle(runtime)
    state = readState(tower)
    validateState(state)
    job = state.jobs.find((entry) => entry.id === 'job-3')
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'tests-failed')
    assert.equal(job.error.details.inconclusive, true)
    assert.match(job.error.details.reason, /no tests ran/)
    assert.match(job.error.message, /no tests ran/)
    assert.equal(state.missions[0].status, 'active')
    const zeroReceipt = state.missions[0].testRuns.at(-1)
    assert.equal(zeroReceipt.id, 'run-3')
    assert.equal(zeroReceipt.ok, false)
    assert.equal(zeroReceipt.inconclusive, true)
    assert.equal(state.jobs.filter((entry) => entry.status === 'completed').length, 1, 'only the real passing discovery completed')

    // Turn-independent timeout semantics in the background: a slow command is
    // killed at tests.timeoutMs and the job fails with tests-timeout, bounded.
    const t = timeoutFix
    const started = Date.now()
    const timed = await t.tools.get('tower_test').execute({ repoRoot: t.repo, missionId: t.missionId, async: true }, t.workerExec)
    assert.equal(timed.accepted, true)
    assert.equal(timed.job.id, 'job-1')
    assert.ok(Date.now() - started < 3000, 'acceptance did not wait for the slow discovery')
    await waitForFile(path.join(t.root, 'slow-started'))
    await bounded(driveIdle(t.runtime), 20000, 'the timed-out discovery job')
    const elapsed = Date.now() - started
    assert.equal(fs.existsSync(path.join(t.root, 'slow-finished')), false, 'the slow command was killed by the discovery timeout')
    const tstate = readState(await Tower.open(t.repo))
    validateState(tstate)
    const tj = tstate.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(tj.status, 'failed')
    assert.equal(tj.result, null)
    assert.equal(tj.error.code, 'tests-timeout')
    assert.match(tj.error.message, /exceeded its time budget/)
    assert.match(tj.error.message, /timed out after 1500ms/)
    assert.equal(tj.error.details.commands[0].id, 'smoke')
    assert.equal(tj.error.details.commands[0].ok, false)
    assert.equal(tj.notifiedAt, null)
    const tmission = tstate.missions.find((entry) => entry.id === 'M1')
    assert.equal(tmission.status, 'active')
    assert.equal(tmission.testRuns.length, 1)
    assert.equal(tmission.testRuns[0].ok, false)
    assert.match(tmission.testRuns[0].error, /timed out after 1500ms/)
    assert.ok(elapsed < 20000, `timed-out job settled in ${elapsed}ms`)
    const tnotice = tstate.messages.find((entry) => entry.id === tj.noticeId)
    assert.equal(tnotice.to, t.worker.name)
    assert.match(tnotice.subject, /job-1 failed: test M1/)
    assert.match(tnotice.body, /tests-timeout/)
  } finally {
    fix.disposeAll()
    timeoutFix.disposeAll()
    removeTemp(fix.root)
    removeTemp(timeoutFix.root)
  }
})

test('async tower_test refuses a disabled tower-tests component before any row with the existing synchronous refusal bytes', async () => {
  const fix = await missionFixture('dsh-tower-job-test-disabled-', {
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'package.json': discoveryPackage(PASSING_TAP) }, 'disabled component fixture'),
  })
  try {
    const { tools, runtime, repo, missionId, workerExec } = fix
    unregisterComponent('tower-tests')
    try {
      const asyncRefusal = await tools.get('tower_test').execute({ repoRoot: repo, missionId, async: true }, workerExec)
      const syncRefusal = await tools.get('tower_test').execute({ repoRoot: repo, missionId }, workerExec)
      assert.equal(JSON.stringify(asyncRefusal), JSON.stringify(syncRefusal), 'async disabled-component refusal is the existing sync payload')
      assert.equal(asyncRefusal.ok, false)
      assert.equal(asyncRefusal.configured, false)
      assert.match(asyncRefusal.error, /test discovery is unavailable: disabled by component tower-tests/)
      assert.deepEqual(asyncRefusal.tests, [])
      assert.deepEqual(asyncRefusal.commands, [])
      assert.deepEqual(validateJsonSchema(tools.get('tower_test').output.schema, asyncRefusal), [])
      assert.deepEqual(runtime.pendingJobIds, [])
      const state = readState(await Tower.open(repo))
      assert.equal(state.jobs ?? null, null, 'no job row was minted for a disabled component')
      assert.equal(state.missions[0].testRuns ?? null, null, 'no discovery receipt was recorded')
      assert.equal((state.messages ?? []).filter((message) => message.from === 'tower-jobs').length, 0, 'no job notice for a refused acceptance')
      assert.equal((state.events ?? []).some((event) => event.type === 'job.settled'), false)
    } finally {
      registerComponent('tower-tests')
    }
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_complete success: admission validated at acceptance, discovery receipt recorded, tower.complete writes completion, job completes with bounded result and one notice', async () => {
  const fix = await missionFixture('dsh-tower-job-complete-ok-', {
    repoConfig: { tests: { admission: 'complete', timeoutMs: 20000 } },
    tasks: ['write files', 'run discovery'],
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage(PASSING_TAP) }, 'complete job fixture'),
  })
  try {
    const { tools, runtime, repo, missionId, workerExec, worktree } = fix
    const tool = tools.get('tower_complete')
    const args = { repoRoot: repo, missionId, report: 'all work is done and verified', async: true }
    const accepted = await tool.execute(args, workerExec)
    assert.deepEqual(Object.keys(accepted), ['accepted', 'job', 'nextAction'])
    assert.equal(accepted.accepted, true)
    assert.equal(Object.hasOwn(accepted, 'ok'), false)
    assert.equal(accepted.job.kind, 'complete')
    assert.equal(accepted.job.id, 'job-1')
    assert.equal(accepted.job.status, 'running')
    assert.deepEqual(validateJsonSchema(tool.output.schema, accepted), [])
    await driveIdle(runtime)
    const tower = await Tower.open(repo)
    const state = readState(tower)
    validateState(state)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'completed')
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.equal(job.result.summary, 'completed M1 (1 commit)')
    assert.equal(job.result.data.missionId, 'M1')
    assert.equal(job.result.data.status, 'completed')
    assert.equal(job.result.data.commits, 1)
    assert.equal(job.result.data.unread, 0)
    assert.equal(job.result.data.mission.id, 'M1')
    assert.equal(job.result.data.mission.status, 'completed')
    assert.equal(job.result.data.mission.kind, 'build')
    assert.equal(job.result.data.mission.owner, fix.worker.name)
    assert.ok(bytes(job.result) <= JOB_PAYLOAD_MAX_BYTES)
    assert.match(job.noticeId, /^msg-\d+$/)
    assert.equal(job.notifiedAt, null)
    assert.equal(job.agentId, fix.worker.agentId)
    assert.equal(job.agentName, fix.worker.name)
    assert.equal(job.inputDigest, jobInputDigest({ missionId, report: 'all work is done and verified' }))
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'completed')
    assert.equal(mission.completionReport.report, 'all work is done and verified')
    assert.equal(mission.completionReport.by, fix.worker.name)
    assert.equal(mission.testRuns.length, 1, 'completion admission discovery recorded its receipt before tower.complete')
    assert.equal(mission.testRuns[0].id, 'run-1')
    assert.equal(mission.testRuns[0].ok, true)
    const notices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].to, fix.worker.name)
    assert.match(notices[0].subject, /job-1 completed: complete M1/)
    assert.match(notices[0].body, /completed M1 \(1 commit\)/)
    assert.deepEqual(fix.sentMessages, [], 'wake never uses subagents.sendMessage; absent agents service skips the attempt')
    const activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 complete accepted for M1/.test(entry.text)))
    assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 complete M1 settled as completed/.test(entry.text)))
    assert.ok(activity.some((entry) => entry.type === 'complete' && /reported completion/.test(entry.text)))
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('async tower_complete re-validates admission after discovery: a refused completion settles failed with the underlying code and preserves the recorded discovery receipt', async () => {
  const markers = {}
  const fix = await missionFixture('dsh-tower-job-complete-refused-', {
    repoConfig: { tests: { admission: 'complete', timeoutMs: 30000 } },
    tasks: ['write files', 'run discovery'],
    setup: async ({ root, worktree }) => {
      markers.started = path.join(root, 'complete-gate-started')
      markers.release = path.join(root, 'complete-gate-release')
      writeWorktreeFiles(worktree, {
        'src/a.txt': 'a\n',
        'package.json': discoveryPackage('node gate-discovery.mjs'),
        'gate-discovery.mjs': [
          "import fs from 'node:fs'",
          `const started = ${JSON.stringify(markers.started)}`,
          `const release = ${JSON.stringify(markers.release)}`,
          "fs.writeFileSync(started, 'started')",
          "while (!fs.existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 25))",
          "process.stdout.write('TAP version 13\\nok 1 - gated discovery\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n')",
          '',
        ].join('\n'),
      }, 'gated completion fixture')
    },
  })
  try {
    const { tools, runtime, repo, missionId, workerExec } = fix
    const accepted = await tools.get('tower_complete').execute({ repoRoot: repo, missionId, report: 'done', async: true }, workerExec)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await waitForFile(markers.started)
    // While discovery holds the background job, a new unread inbox message
    // arrives for the worker. tower.complete's own checkCompletion must see it.
    const tower = await Tower.open(repo)
    await tower.recordMessage({ from: 'tower', to: fix.worker.name, subject: 'hold completion', body: 'read this before completing' })
    fs.writeFileSync(markers.release, 'go')
    await driveIdle(runtime)
    const state = readState(tower)
    validateState(state)
    const job = state.jobs.find((entry) => entry.id === 'job-1')
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'invalid-argument', 'the underlying checkCompletion refusal code is kept')
    assert.match(job.error.message, /unread inbox message/)
    assert.equal(job.notifiedAt, null)
    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'active', 'the refused completion wrote no completed mission')
    assert.equal(mission.completionReport ?? null, null)
    assert.equal(mission.testRuns.length, 1, 'the discovery receipt recorded before the completion attempt remains evidence')
    assert.equal(mission.testRuns[0].id, 'run-1')
    assert.equal(mission.testRuns[0].ok, true)
    assert.equal(mission.testRuns[0].configured, true)
    assert.equal(mission.testRuns[0].commands[0].id, 'smoke')
    assert.equal(mission.testRuns[0].commands[0].ok, true)
    assert.equal(typeof mission.testRuns[0].tip, 'string')
    const notices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(notices.length, 1)
    assert.equal(notices[0].to, fix.worker.name)
    assert.equal(notices[0].id, job.noticeId)
    assert.match(notices[0].subject, /job-1 failed: complete M1/)
    assert.match(notices[0].body, /invalid-argument/)
    assert.equal(runtime.lastSettlement.jobId, 'job-1')
    assert.equal(runtime.lastSettlement.status, 'failed')
    assert.equal(runtime.lastSettlement.settled, true)
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})

test('turn interrupt after acceptance cancels verify, test and complete jobs first-wins with one notice, kills their child and records no pass', async () => {
  const makeGated = async (prefix, { repoConfig = null, tasks = ['write the slow test'], kind }) => {
    const markers = {}
    return missionFixture(prefix, {
      repoConfig,
      tasks,
      setup: async ({ root, worktree }) => {
        markers.started = path.join(root, `${kind}-started`)
        markers.finished = path.join(root, `${kind}-finished`)
        const slowScript = `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(markers.started)}, 'started')\nawait new Promise((resolve) => setTimeout(resolve, 30000))\nfs.writeFileSync(${JSON.stringify(markers.finished)}, 'finished')\nprocess.stdout.write('TAP version 13\\nok 1 - too late\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n')\n`
        if (kind === 'verify') {
          writeWorktreeFiles(worktree, {
            'tests/slow.test.mjs': `import fs from 'node:fs'\nimport test from 'node:test'\ntest('slow verification', async () => {\n  fs.writeFileSync(${JSON.stringify(markers.started)}, 'started')\n  await new Promise((resolve) => setTimeout(resolve, 30000))\n  fs.writeFileSync(${JSON.stringify(markers.finished)}, 'finished')\n})\n`,
          }, 'slow verify fixture')
        } else if (kind === 'test') {
          writeWorktreeFiles(worktree, { 'package.json': discoveryPackage('node slow-discovery.mjs'), 'slow-discovery.mjs': slowScript }, 'slow discovery fixture')
        } else {
          writeWorktreeFiles(worktree, { 'src/a.txt': 'a\n', 'package.json': discoveryPackage('node slow-discovery.mjs'), 'slow-discovery.mjs': slowScript }, 'slow completion fixture')
        }
      },
    }).then((fix) => Object.assign(fix, { markers }))
  }

  const verifyFix = await makeGated('dsh-tower-job-cancel-verify-', { kind: 'verify' })
  const testFix = await makeGated('dsh-tower-job-cancel-test-', { kind: 'test' })
  const completeFix = await makeGated('dsh-tower-job-cancel-complete-', { kind: 'complete', repoConfig: { tests: { admission: 'complete', timeoutMs: 60000 } }, tasks: ['write the slow test', 'run discovery'] })
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    // --- tower_verify: abort while the whitelisted child runs -----------------
    {
      const fix = verifyFix
      const controller = new AbortController()
      const exec = { agent: { id: fix.worker.agentId }, signal: controller.signal }
      const accepted = await fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: ['tests/slow.test.mjs'] }], async: true }, exec)
      assert.equal(accepted.accepted, true)
      assert.equal(accepted.job.id, 'job-1')
      await waitForFile(fix.markers.started)
      assert.deepEqual(fix.runtime.pendingJobIds, ['job-1'])
      controller.abort(new Error('the submitting turn was interrupted'))
      await bounded(driveIdle(fix.runtime), 15000, 'the cancelled verify job')
      const tower = await Tower.open(fix.repo)
      const state = readState(tower)
      validateState(state)
      const job = state.jobs.find((entry) => entry.id === 'job-1')
      assert.equal(job.status, 'cancelled')
      assert.equal(job.result, null)
      assert.equal(job.error.code, 'cancelled')
      assert.match(job.error.message, /interrupted|cancelled/i)
      assert.equal(job.notifiedAt, null)
      assert.match(job.noticeId, /^msg-\d+$/)
      assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 1)
      assert.equal(state.messages.find((message) => message.id === job.noticeId).to, fix.worker.name)
      assert.match(state.messages.find((message) => message.id === job.noticeId).subject, /job-1 cancelled: verify M1/)
      assert.match(state.messages.find((message) => message.id === job.noticeId).body, /cancelled/)
      assert.equal(fs.existsSync(fix.markers.finished), false, 'the aborted verification child was killed before finishing')
      const mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'active')
      assert.equal(mission.testRuns ?? null, null, 'a cancelled verify that records nothing writes no receipt')
      assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
      assert.equal(fix.runtime.lastSettlement.settled, true)
      const activity = fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 verify M1 settled as cancelled/.test(entry.text)))

      // Already aborted before the call: the existing cancelled refusal and no row.
      const preAborted = new AbortController()
      preAborted.abort(new Error('already stopped'))
      await assert.rejects(
        fix.tools.get('tower_verify').execute({ repoRoot: fix.repo, missionId: fix.missionId, checks: [{ kind: 'tests', files: ['tests/slow.test.mjs'] }], async: true }, { agent: { id: fix.worker.agentId }, signal: preAborted.signal }),
        (error) => error?.code === 'cancelled',
      )
      let after = readState(await Tower.open(fix.repo))
      assert.equal(after.jobs.length, 1, 'an already-aborted call creates no job row')
      assert.equal(after.jobSeq, 1)

      // Abort racing acceptance itself: runtime sees an already-aborted turn
      // signal just after the row is minted, runs nothing and settles cancelled.
      const raced = new AbortController()
      raced.abort(new Error('turn stopped at acceptance'))
      let runCalls = 0
      const racedAccepted = await fix.runtime.accept({
        tower: await Tower.open(fix.repo),
        kind: 'verify',
        missionId: 'M1',
        agentId: fix.worker.agentId,
        agentName: fix.worker.name,
        inputDigest: DIGEST('e'),
        turnSignal: raced.signal,
        run: async () => {
          runCalls += 1
          return { ok: true, checks: [{ check: 'never', kind: 'tsc', status: 'passed', runId: 'run-9' }] }
        },
      })
      assert.equal(racedAccepted.accepted, true)
      assert.equal(racedAccepted.job.id, 'job-2')
      await bounded(driveIdle(fix.runtime), 15000, 'the raced-abort verify job')
      after = readState(await Tower.open(fix.repo))
      validateState(after)
      assert.equal(runCalls, 0, 'an already-aborted turn signal never starts the run')
      const racedJob = after.jobs.find((entry) => entry.id === 'job-2')
      assert.equal(racedJob.status, 'cancelled')
      assert.equal(racedJob.error.code, 'cancelled')
      assert.equal(after.messages.filter((message) => message.from === 'tower-jobs' && /job-2 cancelled/.test(message.subject)).length, 1)
      assert.equal(after.missions.find((entry) => entry.id === 'M1').testRuns ?? null, null)
    }

    // --- tower_test: abort while declared discovery runs ---------------------
    {
      const fix = testFix
      const controller = new AbortController()
      const exec = { agent: { id: fix.worker.agentId }, signal: controller.signal }
      const accepted = await fix.tools.get('tower_test').execute({ repoRoot: fix.repo, missionId: fix.missionId, async: true }, exec)
      assert.equal(accepted.accepted, true)
      assert.equal(accepted.job.id, 'job-1')
      await waitForFile(fix.markers.started)
      controller.abort(new Error('the submitting turn was interrupted'))
      await bounded(driveIdle(fix.runtime), 15000, 'the cancelled test job')
      const tower = await Tower.open(fix.repo)
      const state = readState(tower)
      validateState(state)
      const job = state.jobs.find((entry) => entry.id === 'job-1')
      assert.equal(job.status, 'cancelled')
      assert.equal(job.result, null)
      assert.equal(job.error.code, 'cancelled')
      assert.equal(job.notifiedAt, null)
      assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 1)
      assert.match(state.messages.find((message) => message.from === 'tower-jobs').subject, /job-1 cancelled: test M1/)
      assert.equal(state.messages.find((message) => message.from === 'tower-jobs').to, fix.worker.name)
      assert.equal(fs.existsSync(fix.markers.finished), false, 'the aborted discovery child was killed before finishing')
      const mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'active')
      assert.equal(mission.testRuns ?? null, null, 'a cancelled discovery records no receipt that could look like a run')
      assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
    }

    // --- tower_complete: abort while admission discovery runs ----------------
    {
      const fix = completeFix
      const controller = new AbortController()
      const exec = { agent: { id: fix.worker.agentId }, signal: controller.signal }
      const accepted = await fix.tools.get('tower_complete').execute({ repoRoot: fix.repo, missionId: fix.missionId, report: 'done', async: true }, exec)
      assert.equal(accepted.accepted, true)
      assert.equal(accepted.job.kind, 'complete')
      assert.equal(accepted.job.id, 'job-1')
      await waitForFile(fix.markers.started)
      controller.abort(new Error('the submitting turn was interrupted'))
      await bounded(driveIdle(fix.runtime), 15000, 'the cancelled complete job')
      const tower = await Tower.open(fix.repo)
      const state = readState(tower)
      validateState(state)
      const job = state.jobs.find((entry) => entry.id === 'job-1')
      assert.equal(job.status, 'cancelled')
      assert.equal(job.result, null)
      assert.equal(job.error.code, 'cancelled')
      assert.equal(job.notifiedAt, null)
      assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 1)
      assert.match(state.messages.find((message) => message.from === 'tower-jobs').subject, /job-1 cancelled: complete M1/)
      assert.equal(state.messages.find((message) => message.from === 'tower-jobs').to, fix.worker.name)
      assert.equal(fs.existsSync(fix.markers.finished), false, 'the aborted completion discovery child was killed before finishing')
      const mission = state.missions.find((entry) => entry.id === 'M1')
      assert.equal(mission.status, 'active', 'the cancelled completion did not write a completed mission')
      assert.equal(mission.completionReport ?? null, null)
      assert.equal(mission.testRuns ?? null, null, 'cancelled discovery recorded no receipt; an already-recorded receipt remains evidence (refusal test above)')
      assert.equal(fix.runtime.lastSettlement.status, 'cancelled')
    }
    assert.deepEqual(unhandled, [], 'no background rejection escaped any cancellation')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    verifyFix.disposeAll()
    testFix.disposeAll()
    completeFix.disposeAll()
    removeTemp(verifyFix.root)
    removeTemp(testFix.root)
    removeTemp(completeFix.root)
  }
})

test('async invalid values, unauthorized callers and invalid requests are refused with existing errors before any job row', async () => {
  const fix = await missionFixture('dsh-tower-job-validation-', {
    repoConfig: { tests: { admission: 'off' } },
    setup: async ({ worktree }) => writeWorktreeFiles(worktree, { 'tests/pass.test.mjs': PASS_TEST, 'package.json': discoveryPackage(PASSING_TAP) }, 'validation fixture'),
  })
  try {
    const { tools, repo, missionId, workerExec } = fix
    for (const [name, extra, exec] of [
      ['tower_verify', { checks: [{ kind: 'tests', files: ['tests/pass.test.mjs'] }] }, workerExec],
      ['tower_test', {}, workerExec],
      ['tower_complete', { report: 'done' }, workerExec],
    ]) {
      await assert.rejects(
        tools.get(name).execute({ repoRoot: repo, missionId, ...extra, async: 'true' }, exec),
        (error) => error?.code === 'invalid-argument' && new RegExp(`${name} async must be a boolean`).test(error.message),
        `${name} bad async type is invalid-argument`,
      )
      await assert.rejects(
        tools.get(name).execute({ repoRoot: repo, missionId, ...extra, async: true }, { agent: { id: 'intruder-session' } }),
        (error) => error?.code === 'not-authorized',
        `${name} async is unauthorized before any row`,
      )
    }
    // Existing validation errors before a row: unknown check path, reviewer
    // refusal for test discovery, and checkCompletion's invalid citation.
    await assert.rejects(
      tools.get('tower_verify').execute({ repoRoot: repo, missionId, checks: [{ kind: 'shell', command: 'rm -rf' }], async: true }, workerExec),
      (error) => error?.code === 'invalid-argument' && /unknown kind "shell"/.test(error.message),
    )
    await assert.rejects(
      tools.get('tower_complete').execute({ repoRoot: repo, missionId, report: 'done', checks: [{ name: 'x', runId: 'run-42' }], async: true }, workerExec),
      (error) => error?.code === 'invalid-argument' && /run-42/.test(error.message),
    )
    let state = readState(await Tower.open(repo))
    validateState(state)
    assert.equal(state.jobs ?? null, null, 'no refused call minted a job row')
    assert.equal(state.jobSeq ?? null, null)
    assert.equal(state.missions[0].testRuns ?? null, null, 'no refused call ran discovery or verify')
    assert.equal((state.messages ?? []).filter((message) => message.from === 'tower-jobs').length, 0, 'no acceptance refusal emitted a job notice')
    assert.equal((state.events ?? []).some((event) => event.type === 'job.settled'), false, 'no acceptance refusal emitted an event')
    assert.deepEqual(fix.runtime.pendingJobIds, [])
  } finally {
    fix.disposeAll()
    removeTemp(fix.root)
  }
})
