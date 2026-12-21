import './helpers/ptc-stub.mjs'
// #259 durable job ledger and runtime primitives (ADR 0013) — pure domain and
// app-layer transactions against an in-memory state lock.
//
// Covers: canonical digest exclusions, bounded result/error summaries, the
// schema/semantics contract at state schema version 5, acceptance dedupe and
// job-active single-flight, first-wins settlement with one tower-jobs notice,
// notice-failure containment, crash reconciliation, retention and monotonic
// jobSeq, and the catalogued job-active error.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  JOB_DIGEST_EXCLUDED_KEYS,
  JOB_HISTORY_LIMIT,
  JOB_PAYLOAD_MAX_BYTES,
  JOB_TRUNCATION_MARKER,
  boundJobError,
  boundJobResult,
  canonicalJobJson,
  createJobRow,
  jobAcceptedResponse,
  jobHostTrusted,
  jobInputDigest,
  jobLedgerError,
  jobOutcomeForError,
  jobOutcomeForResult,
  pruneJobs,
} from '../domain/jobs.js'
import { validateState } from '../domain/state.js'
import { ERROR_CODES, GitError, isErrorCode } from '../domain/errors.js'
import { acceptJob, reconcileJobs, settleJob } from '../app/jobs.js'

const DIGEST = (ch) => String(ch).repeat(64)
const HOST = { pid: 4242, boot: 'boot-current' }
const isAlive = (pid) => pid === HOST.pid

function baseState(overrides = {}) {
  return { schemaVersion: 5, revision: 1, createdAt: 1, updatedAt: 1, base: 'main', towerAgentId: 'agent-tower', missions: [], messages: [], messageSeq: 0, ...overrides }
}

function runningRow(seq = 1, overrides = {}) {
  return {
    ...createJobRow({ seq, kind: 'merge', missionId: 'M1', agentId: 'agent-tower', agentName: 'tower', inputDigest: DIGEST('a'), host: HOST, now: 100 }),
    ...overrides,
  }
}

function completedRow(seq = 1, overrides = {}) {
  return {
    ...runningRow(seq),
    status: 'completed',
    settledAt: 200,
    result: { ok: true, summary: 'merged M1 at deadbee' },
    noticeId: `msg-${seq}`,
    ...overrides,
  }
}

function bytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Shared in-memory state with one serialized state lock, like the real store. */
function memoryStore(initial, { freezeMessages = false } = {}) {
  const shared = { state: structuredClone(initial), locks: 0, tail: Promise.resolve() }
  class MemoryTower {
    constructor(options = {}) {
      this.paths = { state: 'memory-state.json', dir: 'memory' }
      this.activities = []
      this.freezeMessages = options.freezeMessages ?? freezeMessages
    }
    async load() {
      const copy = structuredClone(shared.state)
      if (this.freezeMessages && Array.isArray(copy.messages)) copy.messages = Object.freeze(copy.messages)
      return copy
    }
    async withStateLock(fn) {
      shared.locks += 1
      const previous = shared.tail
      let release
      shared.tail = new Promise((resolve) => { release = resolve })
      await previous
      try {
        return await fn(this.paths, { token: 'memory-token' })
      } finally {
        release()
      }
    }
    async writeState(state) {
      shared.state = structuredClone(state)
    }
    async appendActivity(entry) {
      this.activities.push(entry)
    }
  }
  return {
    tower: (options) => new MemoryTower(options),
    get state() { return shared.state },
    get locks() { return shared.locks },
  }
}

test('job-active is a catalogued retryable tool error and ErrorCode stays generated', () => {
  assert.equal(isErrorCode('job-active'), true)
  // M326 (#263/#267) adds plan-revision-conflict, plan-edit-refused, plan-review-blocked, scheduler-paused: 59 codes.
  // M327 (#266, ADR 0020) adds forge-unavailable: 60 codes.
  assert.equal(Object.keys(ERROR_CODES).length, 60)
  assert.equal(ERROR_CODES['job-active'].retryable, true)
  assert.match(ERROR_CODES['job-active'].description, /single-flight|already holds/i)
  assert.match(ERROR_CODES['job-active'].nextAction, /tower\.inbox\.list/)
})

test('input digest is canonical sha256 of substantive input only', () => {
  const substantive = { missionId: 'M1', timeoutMs: 5000, record: { reason: 'landed by hand', commits: ['abc1234'] } }
  const digest = jobInputDigest({ ...substantive, async: true, full: true, signal: {} })
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(digest, jobInputDigest({ ...substantive, async: false }))
  // #277: repoRoot is not a tool input any more and is not a digest exclusion:
  // the runtime refuses it before the handler, so only transport flags are excluded.
  assert.equal(JOB_DIGEST_EXCLUDED_KEYS.includes('repoRoot'), false)
  assert.equal(digest, jobInputDigest({ signal: new AbortController().signal, record: { commits: ['abc1234'], reason: 'landed by hand' }, timeoutMs: 5000, missionId: 'M1' }))
  assert.equal(digest, createHash('sha256').update(canonicalJobJson(substantive), 'utf8').digest('hex'))
  assert.notEqual(digest, jobInputDigest({ ...substantive, timeoutMs: 5001 }), 'timeoutMs is substantive')
  assert.notEqual(digest, jobInputDigest({ ...substantive, missionId: 'M2' }), 'mission id is substantive')
  assert.notEqual(digest, jobInputDigest({ ...substantive, record: { reason: 'landed by hand' } }), 'record is substantive')
  assert.equal(canonicalJobJson({ b: 1, a: [{ z: 2, y: undefined, k: 3 }] }), '{"a":[{"k":3,"z":2}],"b":1}')
  assert.throws(() => canonicalJobJson({ n: Number.NaN }), /non-finite/)
})

test('bounded result and error summaries truncate deterministically under 8 KiB with a marker', () => {
  const small = boundJobResult({ ok: true, summary: 'done', runIds: ['run-1'], data: { a: 1 } })
  assert.deepEqual(small, { ok: true, summary: 'done', runIds: ['run-1'], data: { a: 1 } })

  const oversizedResult = { ok: true, summary: 'S'.repeat(20000), runIds: ['run-1', 'run-2'], data: { blob: 'D'.repeat(30000) } }
  const bounded = boundJobResult(oversizedResult)
  const again = boundJobResult(oversizedResult)
  assert.deepEqual(bounded, again, 'same input and cap produce identical output')
  assert.equal(bounded.ok, true)
  assert.ok(bytes(bounded) <= JOB_PAYLOAD_MAX_BYTES, `result bytes ${bytes(bounded)} <= ${JOB_PAYLOAD_MAX_BYTES}`)
  assert.ok(bounded.summary.includes('truncated'), 'summary carries the truncation marker')
  assert.equal(bounded.data, undefined, 'oversize data is dropped whole before the summary is shrunk')

  const hugeSummaryOnly = boundJobResult({ ok: true, summary: 'z'.repeat(50000) })
  assert.ok(bytes(hugeSummaryOnly) <= JOB_PAYLOAD_MAX_BYTES)
  assert.ok(hugeSummaryOnly.summary.includes(JOB_TRUNCATION_MARKER.trim().replace(/^…\s*/, '')))
  assert.equal(hugeSummaryOnly.data, undefined)

  const oversizedError = { code: 'git-failed', message: 'M'.repeat(30000), details: { stdout: 'O'.repeat(30000) } }
  const boundedError = boundJobError(oversizedError)
  assert.deepEqual(boundedError, boundJobError(oversizedError))
  assert.equal(boundedError.code, 'git-failed')
  assert.ok(bytes(boundedError) <= JOB_PAYLOAD_MAX_BYTES)
  assert.ok(boundedError.message.includes('truncated'))
  assert.equal(boundedError.details, undefined, 'oversize details are dropped before the bounded message loses its code')
  assert.deepEqual(boundJobError({ code: 'merge-conflict', message: 'short' }), { code: 'merge-conflict', message: 'short' })
})

test('tool outcomes map ok:true to completed, blockers to failed codes, cancellation and thrown errors to bounded outcomes', () => {
  const success = jobOutcomeForResult('merge', 'M1', { ok: true, mergedCommit: 'deadbeef'.repeat(5), baseTip: 'a'.repeat(40), branchTip: 'b'.repeat(40), parents: ['a', 'b'] })
  assert.equal(success.status, 'completed')
  assert.equal(success.result.ok, true)
  assert.match(success.result.summary, /merged M1 at deadbee/)
  assert.equal(success.result.data.mergedCommit, 'deadbeef'.repeat(5))

  const failed = jobOutcomeForResult('merge', 'M1', { ok: false, missionId: 'M1', blockers: [{ code: 'merge-conflict', detail: 'both modified src/a.txt' }, { code: 'other', detail: 'more' }] })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error.code, 'merge-conflict')
  assert.match(failed.error.message, /merge-conflict: both modified/)
  assert.match(failed.error.message, /other: more/)
  assert.equal(failed.result, undefined)

  const cancelled = jobOutcomeForResult('merge', 'M1', { cancelled: true, detail: 'child aborted' })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.error.code, 'cancelled')
  assert.match(cancelled.error.message, /child aborted/)

  const thrown = jobOutcomeForError(new Error('boom'))
  assert.equal(thrown.status, 'failed')
  assert.equal(thrown.error.code, 'tool-internal')
  const coded = jobOutcomeForError(Object.assign(new Error('locked'), { code: 'state-locked', details: { holderPid: 1 } }))
  assert.equal(coded.status, 'failed')
  assert.equal(coded.error.code, 'state-locked')
  assert.deepEqual(coded.error.details, { holderPid: 1 })
  const abort = jobOutcomeForError(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  assert.equal(abort.status, 'cancelled')
  assert.equal(abort.error.code, 'cancelled')
  const gitFailure = jobOutcomeForError(new GitError(['merge'], 'conflict output', 128, {}))
  assert.equal(gitFailure.status, 'failed')
  assert.equal(gitFailure.error.code, 'git-failed', 'a GitError errno is classified, not persisted raw')
  const gitCancelled = jobOutcomeForError(new GitError(['merge'], 'killed', null, { cancelled: true }))
  assert.equal(gitCancelled.status, 'cancelled')
  assert.equal(gitCancelled.error.code, 'cancelled')
})

test('job ledger keeps schema version 5: legacy state valid, complete rows accepted, impossible rows rejected', () => {
  assert.equal(validateState(baseState()).schemaVersion, 5, 'legacy document without jobs stays valid at v5')
  assert.equal(jobLedgerError(baseState()), null)
  validateState(baseState({ jobs: [runningRow(1), completedRow(2)], jobSeq: 2 }))
  validateState(baseState({ jobs: [runningRow(1, { kind: 'verify', missionId: 'M2' })], jobSeq: 1 }))
  assert.equal(jobHostTrusted({ pid: HOST.pid, boot: HOST.boot }, HOST, isAlive), true)
  assert.equal(jobHostTrusted({ pid: 9999, boot: HOST.boot }, HOST, isAlive), false)
  assert.equal(jobHostTrusted({ pid: HOST.pid, boot: 'old-boot' }, HOST, isAlive), false)

  const bad = (state) => assert.throws(() => validateState(state), (error) => error?.code === 'state-corrupt', JSON.stringify(state.jobs ?? state.jobSeq))
  bad(baseState({ jobs: [runningRow(1, { kind: 'deploy' })], jobSeq: 1 }))
  bad(baseState({ jobs: [runningRow(1, { status: 'queued' })], jobSeq: 1 }))
  bad(baseState({ jobs: [runningRow(1)], jobSeq: undefined }), 'jobs without jobSeq')
  bad(baseState({ jobs: [runningRow(1, { id: 'job-7' })], jobSeq: 3 }), 'jobSeq below newest id')
  bad(baseState({ jobs: [runningRow(1, { id: 'job-1' }), runningRow(1)], jobSeq: 1 }), 'duplicate job id')
  bad(baseState({ jobs: [runningRow(1, { inputDigest: 'abc' })], jobSeq: 1 }))
  bad(baseState({ jobs: [runningRow(1, { host: { pid: -1, boot: 'x' } })], jobSeq: 1 }))
  bad(baseState({ jobs: [runningRow(1, { settledAt: 100 })], jobSeq: 1 }), 'running with settledAt')
  bad(baseState({ jobs: [runningRow(1, { result: { ok: true, summary: 'x' } })], jobSeq: 1 }), 'running with result')
  bad(baseState({ jobs: [runningRow(1, { notifiedAt: 100 })], jobSeq: 1 }), 'running with notifiedAt')
  bad(baseState({ jobs: [completedRow(1, { settledAt: null })], jobSeq: 1 }))
  bad(baseState({ jobs: [completedRow(1, { result: { ok: false, summary: 'x' } })], jobSeq: 1 }), 'completed result not ok')
  bad(baseState({ jobs: [completedRow(1, { result: null })], jobSeq: 1 }))
  bad(baseState({ jobs: [completedRow(1, { error: { code: 'x', message: 'y' } })], jobSeq: 1 }))
  bad(baseState({ jobs: [completedRow(1, { result: { ok: true, summary: 'x'.repeat(JOB_PAYLOAD_MAX_BYTES + 100) } })], jobSeq: 1 }), 'oversize result')
  bad(baseState({ jobs: [completedRow(1, { result: { ok: true, summary: 'ok', extra: 1 } })], jobSeq: 1 }), 'unknown result field')
  bad(baseState({ jobs: [completedRow(1, { status: 'failed', result: null, error: { code: 'tests-failed', message: 'x'.repeat(JOB_PAYLOAD_MAX_BYTES + 100) } })], jobSeq: 1 }), 'oversize error')
  bad(baseState({ jobs: [completedRow(1, { status: 'failed', result: null, error: null })], jobSeq: 1 }), 'failed without error')
  bad(baseState({ jobs: [completedRow(1, { status: 'failed' })], jobSeq: 1 }), 'failed with a result')
  bad(baseState({ jobs: [completedRow(1, { status: 'unknown' })], jobSeq: 1 }), 'unknown with a result')
  bad(baseState({ jobs: [runningRow(1), runningRow(2)], jobSeq: 2 }), 'two running merge jobs')
  bad(baseState({ jobs: [runningRow(1, { kind: 'verify' }), runningRow(2, { kind: 'test' })], jobSeq: 2 }), 'two repo-code jobs for one mission')
  const validOneMergeOneRepoCode = baseState({ jobs: [runningRow(1), runningRow(2, { kind: 'verify' })], jobSeq: 2 })
  validateState(validOneMergeOneRepoCode)
})

test('acceptance dedupes the same running key, refuses a conflicting key with job-active, and settles first-wins with one notice', async () => {
  const store = memoryStore(baseState())
  const t1 = store.tower()
  const t2 = store.tower()
  const request = { kind: 'merge', missionId: 'M1', agentId: 'agent-tower', agentName: 'tower', inputDigest: DIGEST('a'), host: HOST, isAlive, now: 100 }

  const first = await acceptJob(t1, request)
  assert.equal(first.created, true)
  assert.equal(first.deduplicated, false)
  assert.equal(first.job.id, 'job-1')
  assert.equal(first.response.accepted, true)
  assert.equal(Object.hasOwn(first.response, 'ok'), false, 'accepted handle has no ok flag')
  assert.deepEqual(Object.keys(first.response.job), ['id', 'kind', 'status', 'missionId', 'requestedAt'])
  assert.equal(first.response.job.status, 'running')
  assert.equal(typeof first.response.nextAction, 'string')
  assert.equal(store.state.jobSeq, 1)
  assert.equal(store.state.jobs.length, 1)
  assert.deepEqual(store.state.jobs[0].host, HOST)
  assert.equal(store.state.jobs[0].noticeId, null)
  assert.equal(store.state.jobs[0].notifiedAt, null)

  const duplicate = await acceptJob(t2, { ...request, now: 110 })
  assert.equal(duplicate.created, false)
  assert.equal(duplicate.deduplicated, true)
  assert.equal(duplicate.response.job.id, 'job-1')
  assert.equal(duplicate.response.deduplicated, true)
  assert.equal(store.state.jobSeq, 1, 'a duplicate starts nothing and mints no id')
  assert.equal(store.state.jobs.length, 1)

  await assert.rejects(
    acceptJob(t2, { ...request, inputDigest: DIGEST('b'), now: 120 }),
    (error) => error?.code === 'job-active' && error.details?.holder?.id === 'job-1' && /job-1/.test(error.message),
  )
  assert.equal(store.state.jobs.length, 1)
  assert.equal(store.state.jobSeq, 1)

  const settled = await settleJob(t2, { jobId: 'job-1', boot: HOST.boot, status: 'completed', result: { ok: true, summary: 'merged M1 at deadbee', data: { mergedCommit: 'deadbeef'.repeat(5) } }, now: 200 })
  assert.equal(settled.settled, true)
  assert.equal(settled.notice.id, 'msg-1')
  let row = store.state.jobs[0]
  assert.equal(row.status, 'completed')
  assert.equal(row.settledAt, 200)
  assert.equal(row.result.ok, true)
  assert.equal(row.error, null)
  assert.equal(row.noticeId, 'msg-1')
  assert.equal(row.notifiedAt, null, 'app settlement does not wake; the runtime marker is a later best-effort write')
  assert.equal(store.state.messages.length, 1)
  assert.equal(store.state.messages[0].from, 'tower-jobs')
  assert.equal(store.state.messages[0].to, 'tower')
  assert.match(store.state.messages[0].subject, /job-1 completed/)
  assert.match(store.state.messages[0].body, /merged M1 at deadbee/)
  validateState(store.state)
  assert.ok(t1.activities.some((entry) => entry.type === 'job' && /job-1 merge accepted/.test(entry.text)), 'acceptance appends a job activity line')
  assert.ok(t2.activities.some((entry) => entry.type === 'job' && /job-1 merge M1 settled as completed/.test(entry.text)), 'settlement appends a job activity line')

  const fresh = await acceptJob(t2, { ...request, now: 210 })
  assert.equal(fresh.created, true)
  assert.equal(fresh.deduplicated, false)
  assert.equal(fresh.job.id, 'job-2', 'a settled matching row never blocks or deduplicates a fresh call')
  assert.equal(store.state.jobSeq, 2)

  const failed = await settleJob(t2, { jobId: 'job-2', boot: HOST.boot, status: 'failed', error: { code: 'merge-conflict', message: 'both modified src/a.txt', details: { blockers: [{ code: 'merge-conflict' }] } }, now: 300 })
  assert.equal(failed.settled, true)
  row = store.state.jobs.find((entry) => entry.id === 'job-2')
  assert.equal(row.status, 'failed')
  assert.equal(row.result, null)
  assert.equal(row.error.code, 'merge-conflict')
  assert.match(row.error.message, /both modified/)
  assert.equal(row.noticeId, 'msg-2')
  assert.equal(store.state.messages.length, 2)
  assert.match(store.state.messages[1].subject, /job-2 failed/)
  assert.match(store.state.messages[1].body, /merge-conflict/)

  const late = await settleJob(t2, { jobId: 'job-2', boot: HOST.boot, status: 'completed', result: { ok: true, summary: 'late overwrite attempt' }, now: 400 })
  assert.equal(late.settled, false)
  assert.equal(late.reason, 'already-terminal')
  const lateAgain = await settleJob(t2, { jobId: 'job-2', boot: HOST.boot, status: 'cancelled', error: { code: 'cancelled', message: 'late cancel' }, now: 410 })
  assert.equal(lateAgain.settled, false)
  row = store.state.jobs.find((entry) => entry.id === 'job-2')
  assert.equal(row.status, 'failed')
  assert.equal(row.error.code, 'merge-conflict')
  assert.equal(row.noticeId, 'msg-2')
  assert.equal(store.state.messages.length, 2, 'a late second settlement cannot append a second notice')
  validateState(store.state)

  const third = await acceptJob(t2, { ...request, missionId: 'M2', inputDigest: DIGEST('c'), now: 420 })
  assert.equal(third.job.id, 'job-3')
  const foreign = await settleJob(t2, { jobId: 'job-3', boot: 'another-plugin-instance', status: 'completed', result: { ok: true, summary: 'wrong host' }, now: 430 })
  assert.equal(foreign.settled, false)
  assert.equal(foreign.reason, 'foreign-host')
  assert.equal(store.state.jobs.find((entry) => entry.id === 'job-3').status, 'running')
  const cancelled = await settleJob(t2, { jobId: 'job-3', boot: HOST.boot, status: 'cancelled', error: { code: 'cancelled', message: 'plugin instance disposed' }, now: 440 })
  assert.equal(cancelled.settled, true)
  row = store.state.jobs.find((entry) => entry.id === 'job-3')
  assert.equal(row.status, 'cancelled')
  assert.equal(row.result, null)
  assert.equal(row.error.code, 'cancelled')
  assert.equal(row.noticedAt, undefined)
  assert.equal(row.notifiedAt, null)
  assert.equal(store.state.messages.length, 3)
  assert.match(store.state.messages[2].subject, /job-3 cancelled/)
  validateState(store.state)
})

test('two concurrent acceptances of the same key mint exactly one job', async () => {
  const store = memoryStore(baseState())
  const request = { kind: 'merge', missionId: 'M1', agentId: 'agent-tower', agentName: 'tower', inputDigest: DIGEST('a'), host: HOST, isAlive, now: 100 }
  const [a, b] = await Promise.all([acceptJob(store.tower(), request), acceptJob(store.tower(), { ...request, now: 101 })])
  assert.deepEqual([a.created, b.created].sort(), [false, true], 'one creator and one deduplicating call')
  assert.equal(a.job.id, 'job-1')
  assert.equal(b.job.id, 'job-1')
  assert.equal([a.response, b.response].filter((response) => response.deduplicated === true).length, 1)
  assert.equal(store.state.jobs.length, 1)
  assert.equal(store.state.jobSeq, 1)
})

test('a notice-store failure cannot hide the terminal row, and settled results/errors are re-bounded', async () => {
  const store = memoryStore(baseState(), { freezeMessages: true })
  const tower = store.tower()
  const request = { kind: 'merge', missionId: 'M1', agentId: 'agent-tower', agentName: 'tower', inputDigest: DIGEST('a'), host: HOST, isAlive, now: 100 }
  const accepted = await acceptJob(tower, request)
  assert.equal(accepted.job.id, 'job-1')
  const settled = await settleJob(tower, { jobId: 'job-1', boot: HOST.boot, status: 'completed', result: { ok: true, summary: 'merged M1 at deadbee' }, now: 200 })
  assert.equal(settled.settled, true, 'the outcome settles even though the notice store refused')
  assert.equal(settled.job.noticeId, null)
  const row = store.state.jobs[0]
  assert.equal(row.status, 'completed')
  assert.equal(row.noticeId, null)
  assert.equal(row.result.ok, true)
  assert.equal(row.notifiedAt, null)
  assert.deepEqual(store.state.messages, [])
  validateState(store.state)

  const store2 = memoryStore(baseState())
  const t2 = store2.tower()
  const second = await acceptJob(t2, { ...request, inputDigest: DIGEST('d'), now: 100 })
  const bounded = await settleJob(t2, { jobId: second.job.id, boot: HOST.boot, status: 'completed', result: { ok: true, summary: 'S'.repeat(20000), data: { blob: 'D'.repeat(30000) } }, now: 200 })
  assert.equal(bounded.settled, true)
  assert.ok(bytes(store2.state.jobs[0].result) <= JOB_PAYLOAD_MAX_BYTES)
  assert.ok(store2.state.jobs[0].result.summary.includes('truncated'))
  const third = await acceptJob(t2, { ...request, inputDigest: DIGEST('e'), now: 210 })
  const failed = await settleJob(t2, { jobId: third.job.id, boot: HOST.boot, status: 'failed', error: { code: 'git-failed', message: 'M'.repeat(30000), details: { stdout: 'O'.repeat(30000) } }, now: 220 })
  assert.equal(failed.settled, true)
  const failedRow = store2.state.jobs.find((entry) => entry.id === third.job.id)
  assert.equal(failedRow.error.code, 'git-failed')
  assert.ok(bytes(failedRow.error) <= JOB_PAYLOAD_MAX_BYTES)
  assert.ok(failedRow.error.message.includes('truncated'))
  validateState(store2.state)
})

test('crash reconciliation rewrites only untrusted running rows to unknown with one notice, idempotently and single-flight; rettrusted live boot is left alone', async () => {
  const rows = [
    runningRow(1, { host: { pid: HOST.pid, boot: 'old-plugin-boot' }, agentName: 'tower' }),
    runningRow(2, { kind: 'verify', missionId: 'M2', host: { pid: 9999, boot: HOST.boot } }),
    runningRow(3, { kind: 'verify', missionId: 'M1', host: { pid: HOST.pid, boot: HOST.boot } }),
    completedRow(4, { kind: 'test', missionId: 'M3', host: { pid: 777, boot: 'old' }, noticeId: null }),
  ]
  const initial = baseState({ jobs: rows, jobSeq: 4 })
  validateState(initial)
  const store = memoryStore(initial)
  const t1 = store.tower()
  const t2 = store.tower()
  const [first, second] = await Promise.all([
    reconcileJobs(t1, { host: HOST, isAlive, now: 500 }),
    reconcileJobs(t2, { host: HOST, isAlive, now: 501 }),
  ])
  const reconciledIds = [...first.reconciled, ...second.reconciled].map((job) => job.id).sort()
  assert.deepEqual(reconciledIds, ['job-1', 'job-2'], 'only the boot-mismatched live pid and the dead pid are rewritten')
  assert.equal([first, second].reduce((sum, result) => sum + result.notices.length, 0), 2, 'one notice per reconciled row, never two from the concurrent caller')
  const state = store.state
  assert.equal(state.revision, 2, 'exactly one write happened under the lock')
  const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]))
  assert.equal(byId['job-1'].status, 'unknown')
  assert.equal(byId['job-1'].settledAt, 500)
  assert.equal(byId['job-1'].result, null)
  assert.equal(byId['job-1'].error, null)
  assert.equal(byId['job-1'].notifiedAt, null, 'reconcileJobs is only the state write; notifiedAt stays null until a live runtime attempt records it')
  assert.equal(byId['job-1'].noticeId, 'msg-1')
  assert.equal(byId['job-2'].status, 'unknown')
  assert.equal(byId['job-2'].noticeId, 'msg-2')
  assert.equal(byId['job-3'].status, 'running', 'live pid plus this plugin boot stays running')
  assert.deepEqual(byId['job-3'].host, HOST)
  assert.equal(byId['job-3'].settledAt, null)
  assert.equal(byId['job-4'].status, 'completed')
  assert.equal(byId['job-4'].result.ok, true)
  assert.equal(state.messages.length, 2)
  for (const message of state.messages) {
    assert.equal(message.from, 'tower-jobs')
    assert.equal(message.to, 'tower')
    assert.match(message.subject, /unknown/)
  }
  assert.ok(t1.activities.concat(t2.activities).some((entry) => entry.type === 'job' && /running -> unknown/.test(entry.text)))
  validateState(state)

  const again = await reconcileJobs(store.tower(), { host: HOST, isAlive, now: 510 })
  assert.equal(again.reconciled.length, 0)
  assert.equal(store.state.messages.length, 2)
  assert.equal(store.state.revision, 2)

  // HMR/reload: same live pid, different boot id => the previously trusted row
  // is now untrusted and becomes unknown with one notice.
  const reloaded = await reconcileJobs(store.tower(), { host: { pid: HOST.pid, boot: 'boot-reloaded' }, isAlive, now: 600 })
  assert.deepEqual(reloaded.reconciled.map((job) => job.id), ['job-3'])
  assert.equal(store.state.jobs.find((job) => job.id === 'job-3').status, 'unknown')
  assert.equal(store.state.jobs.find((job) => job.id === 'job-3').notifiedAt, null)
  assert.equal(store.state.messages.length, 3)
  assert.match(store.state.messages[2].subject, /job-3 unknown/)
  validateState(store.state)
  const reloadedAgain = await reconcileJobs(store.tower(), { host: { pid: HOST.pid, boot: 'boot-reloaded' }, isAlive, now: 610 })
  assert.equal(reloadedAgain.reconciled.length, 0)
  assert.equal(store.state.messages.length, 3)
})

test('retention keeps the newest 100 terminal rows, never prunes a running row, and jobSeq only moves forward', async () => {
  const pure = baseState({
    jobs: [
      runningRow(1),
      ...Array.from({ length: JOB_HISTORY_LIMIT + 2 }, (_, index) => completedRow(index + 2)),
    ],
    jobSeq: JOB_HISTORY_LIMIT + 2,
  })
  const dropped = pruneJobs(pure)
  assert.deepEqual(dropped, ['job-2', 'job-3'])
  assert.equal(pure.jobs.filter((job) => job.status === 'running').length, 1, 'running is never pruned')
  assert.equal(pure.jobs.filter((job) => job.status === 'completed').length, JOB_HISTORY_LIMIT)
  assert.equal(pure.jobs.find((job) => job.id === 'job-1').status, 'running')

  // Seed an old running row plus 100 terminal rows with a deliberately higher
  // jobSeq, then mint and settle one new job through the real acceptance path.
  const seededJobs = [
    runningRow(1, { kind: 'verify', missionId: 'M1', requestedAt: 1, startedAt: 1, host: HOST }),
    ...Array.from({ length: JOB_HISTORY_LIMIT }, (_, index) => completedRow(index + 2, { kind: 'test', missionId: 'M3' })),
  ]
  const store = memoryStore(baseState({ jobs: seededJobs, jobSeq: 500 }))
  validateState(store.state)
  const request = { kind: 'merge', missionId: 'M1', agentId: 'agent-tower', agentName: 'tower', inputDigest: DIGEST('a'), host: HOST, isAlive, now: 1000 }
  const accepted = await acceptJob(store.tower(), request)
  assert.equal(accepted.created, true)
  assert.equal(accepted.job.id, 'job-501')
  assert.equal(store.state.jobSeq, 501)
  assert.equal(store.state.jobs.length, JOB_HISTORY_LIMIT + 2, '100 terminal + old running + new running')
  assert.ok(store.state.jobs.some((job) => job.id === 'job-1' && job.status === 'running'))
  const settled = await settleJob(store.tower(), { jobId: 'job-501', boot: HOST.boot, status: 'completed', result: { ok: true, summary: 'merged M1 at deadbee' }, now: 2000 })
  assert.equal(settled.settled, true)
  const ids = store.state.jobs.map((job) => job.id)
  assert.equal(store.state.jobs.length, JOB_HISTORY_LIMIT + 1, '100 terminal + the retained running row')
  assert.ok(ids.includes('job-1') && ids.includes('job-501'), 'old running row survives; newest terminal row is kept')
  assert.equal(ids.includes('job-2'), false, 'oldest terminal row is the one pruned')
  assert.equal(store.state.jobs.filter((job) => job.status !== 'running').length, JOB_HISTORY_LIMIT)
  assert.equal(store.state.jobSeq, 501, 'jobSeq is monotonic and never rewinds on prune')
  assert.equal(store.state.messages.length, 1, 'only the new settlement notice exists')
  validateState(store.state)
})
