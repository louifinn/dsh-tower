// #259 durable job ledger + optional async tower_merge (ADR 0013) — real tool
// and runtime integration on temporary Git repositories.
//
// Covers: sync bytes unchanged (normal, blocked, record paths); accepted
// handle shape and prompt return; durable completion row, one tower-jobs inbox
// notice and activity lines; same-key dedupe, conflicting-key/per-repo
// job-active and sync collision; settled key mints a fresh id; merge survives
// the submitting turn interrupt after acceptance; background failure settles
// failed with the underlying code, first-wins late settlement; crash/reload
// reconciliation at first host open; old disposed runner cannot overwrite a
// new instance's row; output union/description budget.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools } from '../host/tool-registry.js'
import { runtimeState } from '../host/tool-runtime.js'
import { Tower } from '../host/tower.js'
import { validateState } from '../domain/state.js'
import { createJobRow, jobInputDigest } from '../domain/jobs.js'
import { settleJob } from '../app/jobs.js'
import { SCHEMAS } from '../domain/contracts/outputs.js'
import { validateJsonSchema } from './schema-validator.mjs'

const TOWER_EXEC = { agent: { id: 'tower-agent' } }
const DIGEST = (ch) => String(ch).repeat(64)

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function writeState(tower, state) {
  fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
}

function makeCtx() {
  const tools = new Map()
  const disposers = []
  const subagents = { list: () => [], listDescendants: async () => [], sendMessage: async () => {} }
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
      return name === 'subagents' ? subagents : undefined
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

/** Build a repository with one completed mission ready to merge (clean review or p2 fix-then-merge). */
async function reviewedMission(prefix, { review = 'clean' } = {}) {
  const { root, repo } = seedRepo(prefix)
  if (review === 'p2') {
    const configDir = path.join(repo, '.git', 'dsh-tower')
    fs.mkdirSync(configDir, { recursive: true })
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))
  }
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Durable merge job', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-durable-merge'
  await tower.recordSpawn({ missionId: 'M1', name: 'worker-durable', role: 'worker', agentId, parentSessionId: 'session-durable', cwd: wt, branch: provisioned.worktree.branch })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  const p2 = review === 'p2'
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: p2 ? 'p2-1items' : 'clean',
    merge: p2 ? 'fix-then-merge' : 'merge',
    findings: p2 ? [{ severity: 'p2', file: 'src/a.txt', line: 1, requirement: 'resolves the p2 finding' }] : [],
    decision: p2 ? 'fix it and merge' : 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'durable merge test fixture has no independent reviewer',
  })
  if (p2) {
    // A p2 fix-then-merge verdict reopens the mission. The tower resolves the
    // finding in a follow-up commit (the reviewed tip is now behind) and
    // records completion again — the exact landed-record shape.
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'fixed\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 a: resolve the p2 finding'])
    await tower.mission({ id: 'M1', status: 'completed', note: 'tower resolved the p2 finding by hand' })
  }
  return { root, repo, tower, wt, branch: provisioned.worktree.branch, agentId, tip: git(wt, ['rev-parse', 'HEAD']) }
}

/** A bare initialized repository is enough for ledger/reconciliation/open tests. */
async function initializedRepo(prefix) {
  const { root, repo } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  return { root, repo, tower }
}

async function driveIdle(runtime) {
  await runtime.waitForIdle()
  // Let the final `finally` removal run before the caller reads files.
  await new Promise((resolve) => setImmediate(resolve))
}

test('#259 contract: tower_merge advertises optional async, stays inside the 300-char budget, and declares an exact-one output union without changing the sync branch', () => {
  const { tools, disposeAll } = installTools()
  try {
    const merge = tools.get('tower_merge')
    assert.ok(merge.description.length <= 300, `description ${merge.description.length} <= 300`)
    assert.match(merge.description, /async:true/)
    assert.equal(merge.parameters.properties.async.type, 'boolean')
    assert.ok(!(merge.parameters.required ?? []).includes('async'), 'async is optional')
    assert.equal(SCHEMAS.merge.required.includes('ok'), true, 'the sync branch still requires ok')
    assert.equal(merge.output.schema.type, 'object')
    assert.equal(Array.isArray(merge.output.schema.oneOf), true)
    assert.equal(merge.output.schema.oneOf.length, 2)
    assert.equal(merge.output.schema.oneOf[0], SCHEMAS.merge)
    assert.equal(merge.output.schema.oneOf[1], SCHEMAS.mergeAccepted)
    for (const branch of merge.output.schema.oneOf) {
      assert.equal(branch.properties.timing, SCHEMAS.mergeAccepted.properties.timing ?? branch.properties.timing)
      assert.ok(branch.properties.timing, 'both branches declare the optional timing envelope')
      assert.ok(branch.properties.inbox, 'both branches declare the optional inbox note')
    }
    const accepted = { accepted: true, job: { id: 'job-1', kind: 'merge', status: 'running', missionId: 'M1', requestedAt: 123 }, nextAction: 'keep working' }
    assert.deepEqual(validateJsonSchema(merge.output.schema, accepted), [], 'accepted handle matches exactly the accepted branch')
    assert.equal(Object.hasOwn(accepted, 'ok'), false)
    const sync = { ok: false, missionId: 'M1', blockers: [{ code: 'not-clean', detail: 'review required' }] }
    assert.deepEqual(validateJsonSchema(merge.output.schema, sync), [], 'sync result matches exactly the sync branch')
    const dedup = { ...accepted, deduplicated: true }
    assert.deepEqual(validateJsonSchema(merge.output.schema, dedup), [])
    assert.ok(validateJsonSchema(SCHEMAS.mergeAccepted, { ...accepted, ok: true }).length > 0, 'the accepted branch itself refuses an ok flag')
    assert.ok(validateJsonSchema(SCHEMAS.mergeAccepted, { accepted: true }).length > 0, 'the accepted branch requires the handle and nextAction')
    assert.equal(SCHEMAS.mergeAccepted.properties.ok, undefined, 'the accepted branch declares no ok property')
  } finally {
    disposeAll()
  }
})

test('async:true returns the accepted handle promptly, runs the real merge in background, and settles completed with bounded facts, one tower-jobs inbox notice and job activity lines', async () => {
  const { tools, runtime, disposeAll } = installTools()
  const fix = await reviewedMission('dsh-tower-job-merge-ok-')
  try {
    const tool = tools.get('tower_merge')
    const started = Date.now()
    const accepted = await tool.execute({ repoRoot: fix.repo, missionId: 'M1', async: true }, TOWER_EXEC)
    const acceptedMs = Date.now() - started
    assert.ok(acceptedMs < 1500, `acceptance returned in ${acceptedMs}ms without waiting for the merge`)
    assert.deepEqual(Object.keys(accepted), ['accepted', 'job', 'nextAction'])
    assert.equal(accepted.accepted, true)
    assert.equal(Object.hasOwn(accepted, 'ok'), false, 'there is no ok flag on the accepted shape')
    assert.deepEqual(Object.keys(accepted.job), ['id', 'kind', 'status', 'missionId', 'requestedAt'])
    assert.equal(accepted.job.id, 'job-1')
    assert.equal(accepted.job.kind, 'merge')
    assert.equal(accepted.job.status, 'running')
    assert.equal(accepted.job.missionId, 'M1')
    assert.equal(Number.isInteger(accepted.job.requestedAt), true)
    assert.equal(accepted.deduplicated, undefined)
    assert.equal(typeof accepted.nextAction, 'string')
    assert.match(accepted.nextAction, /tower_inbox/)
    assert.deepEqual(validateJsonSchema(tool.output.schema, accepted), [])
    assert.ok(runtime.pendingJobIds.includes('job-1'), 'the background task is scheduled before the handle returns')

    await driveIdle(runtime)
    const state = readState(fix.tower)
    validateState(state)
    assert.equal(state.schemaVersion, 5, 'no schema bump for the optional jobs ledger')
    assert.equal(state.jobs.length, 1)
    const job = state.jobs[0]
    assert.equal(job.id, 'job-1')
    assert.equal(job.kind, 'merge')
    assert.equal(job.status, 'completed')
    assert.equal(job.missionId, 'M1')
    assert.equal(job.agentId, 'tower-agent')
    assert.equal(job.agentName, 'tower', 'the tower root is addressed as tower')
    assert.equal(job.inputDigest, jobInputDigest({ missionId: 'M1' }))
    assert.deepEqual(job.host, runtime.host)
    assert.equal(job.requestedAt, accepted.job.requestedAt)
    assert.ok(job.startedAt >= job.requestedAt)
    assert.ok(job.settledAt >= job.startedAt)
    assert.equal(job.error, null)
    assert.equal(job.result.ok, true)
    assert.match(job.result.summary, /merged M1 at [0-9a-f]{7}/)
    assert.equal(job.result.data.mergedCommit, git(fix.repo, ['rev-parse', 'HEAD']))
    assert.deepEqual(job.result.data.parents, job.result.data.parents.slice(0, 2))
    assert.ok(Buffer.byteLength(JSON.stringify(job.result), 'utf8') <= 8192)
    assert.equal(job.notifiedAt, null, 'M297 does not wake the owner')
    assert.equal(job.noticeId, 'msg-1')
    assert.equal(job.result.data.mergedCommit, state.missions[0].mergedCommit)
    assert.equal(state.missions[0].status, 'merged')

    const notices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(notices.length, 1, 'one durable settlement notice')
    assert.equal(notices[0].to, 'tower')
    assert.equal(notices[0].id, job.noticeId)
    assert.match(notices[0].subject, /job-1 completed: merge M1/)
    assert.match(notices[0].body, /merged M1 at/)
    assert.match(notices[0].body, /tower_inbox/)
    const inbox = await tools.get('tower_inbox').execute({ repoRoot: fix.repo }, TOWER_EXEC)
    assert.equal(inbox.messages.some((message) => message.id === 'msg-1' && message.from === 'tower-jobs'), true, 'the durable notice is visible to the tower inbox')
    assert.deepEqual(validateJsonSchema(tools.get('tower_inbox').output.schema, inbox), [])

    const activity = fs.readFileSync(fix.tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 merge accepted for M1/.test(entry.text)), 'acceptance activity line')
    assert.ok(activity.some((entry) => entry.type === 'job' && /job-1 merge M1 settled as completed/.test(entry.text)), 'settlement activity line')
    assert.equal(JSON.stringify(activity).includes('tower-jobs delivered'), false)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('sync tower_merge output bytes stay unchanged on the normal, blocker and record paths and create no job rows', async () => {
  // Normal path: absent async and explicit false produce the same legacy shape.
  for (const asyncValue of [undefined, false]) {
    const fix = await reviewedMission(`dsh-tower-job-sync-${String(asyncValue)}-`)
    const { tools, disposeAll } = installTools()
    try {
      const args = { repoRoot: fix.repo, missionId: 'M1', ...(asyncValue === undefined ? {} : { async: asyncValue }) }
      const result = await tools.get('tower_merge').execute(args, TOWER_EXEC)
      const head = git(fix.repo, ['rev-parse', 'HEAD'])
      const baseTip = git(fix.repo, ['rev-parse', 'HEAD^1'])
      const branchTip = git(fix.repo, ['rev-parse', 'HEAD^2'])
      const expected = { ok: true, mergedCommit: head, baseTip, branchTip, parents: [baseTip, branchTip] }
      assert.equal(JSON.stringify(result), JSON.stringify(expected), 'normal sync bytes are the historical object')
      assert.equal(Object.hasOwn(result, 'accepted'), false)
      const state = readState(fix.tower)
      validateState(state)
      assert.equal(state.jobs ?? null, null, 'no job row is minted for the synchronous path')
      assert.equal((state.messages ?? []).length, 0)
    } finally {
      disposeAll()
      removeTemp(fix.root)
    }
  }

  // Blocker path: moving the base after review produces the existing ok:false blockers result.
  {
    const fix = await reviewedMission('dsh-tower-job-sync-blocked-')
    const { tools, disposeAll } = installTools()
    try {
      fs.writeFileSync(path.join(fix.repo, 'README.md'), 'base moved after review\n')
      git(fix.repo, ['add', '-A'])
      git(fix.repo, ['commit', '-m', 'base moved after review'])
      const before = git(fix.repo, ['rev-parse', 'HEAD'])
      const result = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1' }, TOWER_EXEC)
      assert.equal(result.ok, false)
      assert.equal(Object.hasOwn(result, 'accepted'), false)
      assert.deepEqual(Object.keys(result), ['ok', 'blockers', 'missionId'])
      assert.equal(Array.isArray(result.blockers) && result.blockers.length > 0, true)
      assert.equal(result.blockers[0].code, 'stale-base')
      assert.equal(result.missionId, 'M1')
      assert.equal(git(fix.repo, ['rev-parse', 'HEAD']), before, 'a blocker merges nothing')
      const after = readState(fix.tower)
      validateState(after)
      assert.equal(after.jobs ?? null, null)
      assert.equal((after.messages ?? []).length, 0)
    } finally {
      disposeAll()
      removeTemp(fix.root)
    }
  }

  // Record path: p2 at the tip, landed by hand, then recorded synchronously.
  {
    const fix = await reviewedMission('dsh-tower-job-sync-record-', { review: 'p2' })
    const { tools, disposeAll } = installTools()
    try {
      git(fix.repo, ['merge', '--no-ff', '-m', 'land M1 by hand', fix.branch])
      const landing = git(fix.repo, ['rev-parse', 'HEAD'])
      const result = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1', record: { reason: 'tower resolved the p2 finding; the branch shipped by hand' } }, TOWER_EXEC)
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.recorded, true)
      assert.equal(result.reconciled, true)
      assert.equal(result.alreadyLanded, true)
      assert.equal(result.basis, 'review-superseded')
      assert.equal(result.mergedCommit, landing)
      assert.equal(result.reason, 'tower resolved the p2 finding; the branch shipped by hand')
      assert.deepEqual(Object.keys(result), ['ok', 'reconciled', 'alreadyLanded', 'recorded', 'basis', 'reason', 'commits', 'mergedCommit', 'baseTip', 'branchTip', 'parents', 'review'], 'record sync bytes keep the historical key order')
      const state = readState(fix.tower)
      validateState(state)
      assert.equal(state.missions[0].status, 'merged')
      assert.equal(state.jobs ?? null, null)
      assert.equal((state.messages ?? []).length, 0)
    } finally {
      disposeAll()
      removeTemp(fix.root)
    }
  }
})

test('same running key dedupes without a second runner, a different key and a sync call are refused with job-active naming the holder, and a settled key mints a fresh id', async () => {
  const { tools, runtime, disposeAll } = installTools({ jobs: { boot: 'boot-dedupe', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await reviewedMission('dsh-tower-job-dedupe-')
  try {
    const tool = tools.get('tower_merge')
    const args = { repoRoot: fix.repo, missionId: 'M1', async: true }
    let calls = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const first = await runtime.accept({
      tower: fix.tower,
      kind: 'merge',
      missionId: 'M1',
      agentId: 'tower-agent',
      agentName: 'tower',
      inputDigest: jobInputDigest(args),
      run: async () => {
        calls += 1
        return await gate
      },
    })
    assert.equal(first.job.id, 'job-1')
    assert.equal(calls, 0, 'the runner starts asynchronously after acceptance returns')

    // The legacy `id` alias is the same substantive request as `missionId`.
    const duplicate = await tool.execute({ repoRoot: fix.repo, id: 'M1', async: true }, TOWER_EXEC)
    assert.equal(duplicate.accepted, true)
    assert.equal(duplicate.deduplicated, true)
    assert.equal(duplicate.job.id, 'job-1')
    assert.equal(Object.hasOwn(duplicate, 'ok'), false)
    assert.deepEqual(validateJsonSchema(tool.output.schema, duplicate), [])
    assert.equal(calls, 1, 'dedupe starts no second runner')
    assert.deepEqual(runtime.pendingJobIds, ['job-1'])
    let state = readState(fix.tower)
    validateState(state)
    assert.equal(state.jobs.length, 1)
    assert.equal(state.jobSeq, 1)
    assert.equal((state.messages ?? []).length, 0)

    await assert.rejects(
      tool.execute({ ...args, timeoutMs: 12345 }, TOWER_EXEC),
      (error) => error?.code === 'job-active' && /job-1/.test(error.message) && /merge for M1/.test(error.message) && error.details?.holder?.id === 'job-1',
    )
    assert.equal(calls, 1, 'a conflicting async key is refused, never queued')
    state = readState(fix.tower)
    assert.equal(state.jobs.length, 1)
    assert.equal(state.jobSeq, 1)
    const headBefore = git(fix.repo, ['rev-parse', 'HEAD'])
    await assert.rejects(
      tool.execute({ repoRoot: fix.repo, missionId: 'M1' }, TOWER_EXEC),
      (error) => error?.code === 'job-active' && /job-1/.test(error.message) && error.details?.holder?.id === 'job-1',
    )
    assert.equal(git(fix.repo, ['rev-parse', 'HEAD']), headBefore, 'the refused synchronous call did no git work')
    assert.equal(readState(fix.tower).missions[0].status, 'completed')
    assert.equal(calls, 1)

    const manual = { ok: true, mergedCommit: 'deadbeef'.repeat(5), baseTip: 'a'.repeat(40), branchTip: 'b'.repeat(40), parents: ['a'.repeat(40), 'b'.repeat(40)] }
    release(manual)
    await driveIdle(runtime)
    state = readState(fix.tower)
    validateState(state)
    assert.equal(calls, 1)
    assert.equal(state.jobs[0].status, 'completed')
    assert.match(state.jobs[0].result.summary, /merged M1 at deadbee/)
    assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 1)
    assert.equal(state.missions[0].status, 'completed', 'the deferred test runner did not merge; the ledger outcome still settled')

    const fresh = await tool.execute(args, TOWER_EXEC)
    assert.equal(fresh.accepted, true)
    assert.equal(fresh.job.id, 'job-2', 'a settled matching row does not block a fresh call')
    assert.equal(fresh.deduplicated, undefined)
    assert.deepEqual(validateJsonSchema(tool.output.schema, fresh), [])
    await driveIdle(runtime)
    state = readState(fix.tower)
    validateState(state)
    assert.deepEqual(state.jobs.map((job) => job.id), ['job-1', 'job-2'])
    assert.equal(state.jobSeq, 2)
    assert.equal(state.jobs[1].status, 'completed')
    assert.equal(state.jobs[1].result.data.mergedCommit, git(fix.repo, ['rev-parse', 'HEAD']))
    assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 2)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(runtime.lastSettlement.jobId, 'job-2')
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('a merge job survives the submitting turn interrupt after acceptance while the accepted handle returns before the slow hook finishes', async () => {
  const { tools, runtime, disposeAll } = installTools()
  const fix = await reviewedMission('dsh-tower-job-interrupt-')
  try {
    const hooks = path.join(fix.repo, '.git', 'hooks')
    fs.mkdirSync(hooks, { recursive: true })
    const hook = path.join(hooks, 'pre-merge-commit')
    fs.writeFileSync(hook, '#!/bin/sh\nsleep 1\n')
    try {
      fs.chmodSync(hook, 0o755)
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }
    const controller = new AbortController()
    const exec = { agent: { id: 'tower-agent' }, signal: controller.signal }
    const started = Date.now()
    const accepted = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1', async: true }, exec)
    const acceptedMs = Date.now() - started
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    assert.ok(acceptedMs < 950, `accepted in ${acceptedMs}ms while the pre-merge hook sleeps 1s`)
    assert.deepEqual(runtime.pendingJobIds, ['job-1'])
    let state = readState(fix.tower)
    assert.equal(state.jobs[0].status, 'running', 'work is still in flight when the turn gets the handle back')
    assert.equal(state.missions[0].status, 'completed')

    await new Promise((resolve) => setTimeout(resolve, 250))
    controller.abort(new Error('the submitting turn was interrupted'))
    await driveIdle(runtime)
    state = readState(fix.tower)
    validateState(state)
    assert.equal(state.jobs[0].status, 'completed', 'the merge job was not cancelled by the turn abort')
    assert.equal(state.jobs[0].error, null)
    assert.equal(state.jobs[0].result.ok, true)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(state.messages.length, 1)
    assert.equal(state.messages[0].from, 'tower-jobs')
    assert.match(state.messages[0].subject, /job-1 completed/)
    assert.equal(state.jobs[0].notifiedAt, null)

    // The synchronous path still honours the caller's signal at entry: an
    // already-aborted call is the existing cancelled refusal and mints no row.
    const aborted = new AbortController()
    aborted.abort(new Error('already stopped'))
    const before = git(fix.repo, ['rev-parse', 'HEAD'])
    await assert.rejects(
      tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1' }, { agent: { id: 'tower-agent' }, signal: aborted.signal }),
      (error) => error?.code === 'cancelled',
    )
    assert.equal(git(fix.repo, ['rev-parse', 'HEAD']), before)
    assert.equal(readState(fix.tower).jobs.length, 1, 'the cancelled sync call created no job')
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('a background merge blocker settles failed with its underlying code and one notice; late settlement is first-wins; a thrown background error settles failed with its catalogued code', async () => {
  const { tools, runtime, disposeAll } = installTools()
  const fix = await reviewedMission('dsh-tower-job-failed-')
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    // Move the base after review: the real pipeline returns its historical
    // ok:false stale-base blocker, which the job maps to a failed outcome whose
    // error.code is the underlying blocker code. (The merge-conflict mapping is
    // covered by the domain outcome test; a true git conflict is unreachable
    // past this gate because the gate requires the branch to contain the base.)
    fs.writeFileSync(path.join(fix.repo, 'README.md'), 'base moved after review\n')
    git(fix.repo, ['add', '-A'])
    git(fix.repo, ['commit', '-m', 'base moved after review'])
    const accepted = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1', async: true }, TOWER_EXEC)
    assert.equal(accepted.accepted, true)
    assert.equal(accepted.job.id, 'job-1')
    await driveIdle(runtime)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [], 'no background rejection escaped')
    let state = readState(fix.tower)
    validateState(state)
    let job = state.jobs[0]
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null, 'a failed job carries error, not result')
    assert.equal(typeof job.error.code, 'string')
    assert.equal(job.error.code, 'stale-base', JSON.stringify(job.error))
    assert.match(job.error.message, /stale-base/)
    assert.match(job.error.message, /does not contain base/)
    assert.ok(job.error.message.length > 0)
    assert.equal(job.noticeId, 'msg-1')
    assert.equal(job.notifiedAt, null)
    assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 1)
    assert.equal(state.messages[0].to, 'tower')
    assert.match(state.messages[0].subject, /job-1 failed: merge M1/)
    assert.match(state.messages[0].body, /stale-base/)
    assert.notEqual(state.missions[0].status, 'merged')
    assert.equal(state.mergeIntent ?? null, null, 'the refused merge recorded no intent')
    assert.ok(runtime.lastSettlement.settled === true && runtime.lastSettlement.status === 'failed')

    const late = await settleJob(fix.tower, { jobId: 'job-1', boot: runtime.boot, status: 'completed', result: { ok: true, summary: 'a late producer tries to overwrite' } })
    assert.equal(late.settled, false)
    assert.equal(late.reason, 'already-terminal')
    const afterLate = readState(fix.tower)
    assert.equal(afterLate.jobs[0].status, 'failed')
    assert.equal(afterLate.jobs[0].error.code, 'stale-base')
    assert.equal(afterLate.jobs[0].result, null)
    assert.equal(afterLate.jobs[0].noticeId, 'msg-1')
    assert.equal(afterLate.messages.length, 1, 'the late producer appended no second notice')

    // A thrown background error keeps the underlying catalogued code as a job outcome.
    const second = await runtime.accept({
      tower: fix.tower,
      kind: 'merge',
      missionId: 'M1',
      agentId: 'tower-agent',
      agentName: 'tower',
      inputDigest: jobInputDigest({ missionId: 'M1', probe: 'thrown-error' }),
      run: async () => {
        throw Object.assign(new Error('the git adapter failed unexpectedly'), { code: 'git-failed' })
      },
    })
    assert.equal(second.job.id, 'job-2')
    await driveIdle(runtime)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [], 'the thrown background error was caught as a job outcome')
    state = readState(fix.tower)
    validateState(state)
    job = state.jobs.find((entry) => entry.id === 'job-2')
    assert.equal(job.status, 'failed')
    assert.equal(job.result, null)
    assert.equal(job.error.code, 'git-failed')
    assert.match(job.error.message, /failed unexpectedly/)
    assert.equal(job.noticeId, 'msg-2')
    assert.equal(state.messages.length, 2)
    assert.match(state.messages[1].subject, /job-2 failed: merge M1/)
    assert.match(state.messages[1].body, /git-failed/)
    assert.equal(runtime.lastSettlement.jobId, 'job-2')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    disposeAll()
    removeTemp(fix.root)
  }
})

test('first host open reconciles stale running rows to unknown with one notice and no wake, leaves this live boot running, is idempotent, and a reloaded boot reconciles the same-pid row', async () => {
  const first = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-reconcile-')
  let second = null
  try {
    assert.equal(first.runtime.boot, 'boot-live')
    const state = readState(fix.tower)
    const rows = [
      { ...createJobRow({ seq: 1, kind: 'merge', missionId: 'M1', agentId: 'agent-a', agentName: 'tower', inputDigest: DIGEST('a'), host: { pid: process.pid, boot: 'old-plugin-boot' }, now: 10 }) },
      { ...createJobRow({ seq: 2, kind: 'verify', missionId: 'M2', agentId: 'agent-b', agentName: 'worker-a', inputDigest: DIGEST('b'), host: { pid: 987654321, boot: 'boot-live' }, now: 20 }) },
      { ...createJobRow({ seq: 3, kind: 'verify', missionId: 'M1', agentId: 'agent-c', agentName: 'worker-c', inputDigest: DIGEST('c'), host: { pid: process.pid, boot: 'boot-live' }, now: 30 }) },
      { ...createJobRow({ seq: 4, kind: 'test', missionId: 'M3', agentId: 'agent-d', agentName: 'worker-d', inputDigest: DIGEST('d'), host: { pid: 424242, boot: 'ancient' }, now: 40 }), status: 'completed', settledAt: 50, result: { ok: true, summary: 'tests passed' }, noticeId: 'msg-old' },
    ]
    state.jobs = rows
    state.jobSeq = 4
    state.messages = []
    state.messageSeq = 0
    validateState(state)
    writeState(fix.tower, state)

    const inspect = first.tools.get('tower_inspect')
    const status = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(inspect.output.schema, status), [])
    let after = readState(fix.tower)
    validateState(after)
    let byId = Object.fromEntries(after.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown', 'same live pid but a different boot is not this plugin instance')
    assert.equal(byId['job-1'].result, null)
    assert.equal(byId['job-1'].error, null)
    assert.equal(byId['job-1'].notifiedAt, null, 'reconciled unknown never wakes')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].status, 'unknown', 'a dead pid is not trusted even with the current boot id')
    assert.equal(byId['job-2'].notifiedAt, null)
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'running', 'live pid plus this plugin instance boot stays running')
    assert.deepEqual(byId['job-3'].host, { pid: process.pid, boot: 'boot-live' })
    assert.equal(byId['job-3'].settledAt, null)
    assert.equal(byId['job-3'].noticeId, null)
    assert.equal(byId['job-4'].status, 'completed')
    assert.deepEqual(byId['job-4'].result, { ok: true, summary: 'tests passed' })
    assert.equal(byId['job-4'].noticeId, 'msg-old')
    assert.equal(after.messages.length, 2)
    assert.deepEqual(after.messages.map((message) => message.from), ['tower-jobs', 'tower-jobs'])
    assert.equal(after.messages.filter((message) => message.subject.includes('job-1 unknown')).length, 1)
    assert.equal(after.messages.filter((message) => message.subject.includes('job-2 unknown')).length, 1)
    assert.equal(after.messages.some((message) => message.subject.includes('job-3')), false)
    const reconciledRevision = after.revision
    const activity = fs.readFileSync(fix.tower.paths.activity, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(activity.filter((entry) => entry.type === 'job' && /running -> unknown/.test(entry.text)).length, 2)

    await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    const again = readState(fix.tower)
    assert.equal(again.revision, reconciledRevision, 'a second open is a read, not another reconcile write')
    assert.equal(again.messages.length, 2)
    assert.equal(again.jobs.find((job) => job.id === 'job-3').status, 'running')

    // In-process plugin reload/HMR: same pid, a fresh plugin instance boot id.
    first.disposeAll()
    second = installTools({ jobs: { boot: 'boot-reloaded', pid: process.pid, isAlive: (pid) => pid === process.pid } })
    assert.notEqual(second.runtime.boot, first.runtime.boot)
    await second.tools.get('tower_inspect').execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    after = readState(fix.tower)
    validateState(after)
    byId = Object.fromEntries(after.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-3'].status, 'unknown', 'the reloaded instance reconciled the old live-boot row')
    assert.equal(byId['job-3'].notifiedAt, null)
    assert.equal(byId['job-3'].noticeId, 'msg-3')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(after.messages.length, 3)
    assert.match(after.messages[2].subject, /job-3 unknown/)
    const reloadRevision = after.revision
    await second.tools.get('tower_inspect').execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(readState(fix.tower).revision, reloadRevision, 'reload reconciliation is idempotent')
    assert.equal(readState(fix.tower).messages.length, 3)
  } finally {
    first.disposeAll()
    second?.disposeAll()
    removeTemp(fix.root)
  }
})

test('a disposed old instance runner cannot settle or overwrite the row a new instance reconciled to unknown', async () => {
  const first = installTools({ jobs: { boot: 'boot-old', pid: process.pid, isAlive: () => true } })
  const fix = await initializedRepo('dsh-tower-job-hmr-runner-')
  let second = null
  try {
    let calls = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const accepted = await first.runtime.accept({
      tower: fix.tower,
      kind: 'merge',
      missionId: 'M1',
      agentId: 'tower-agent',
      agentName: 'tower',
      inputDigest: DIGEST('a'),
      run: async () => {
        calls += 1
        return await gate
      },
    })
    assert.equal(accepted.job.id, 'job-1')
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls, 1)
    let state = readState(fix.tower)
    assert.equal(state.jobs[0].status, 'running')
    assert.deepEqual(state.jobs[0].host, { pid: process.pid, boot: 'boot-old' })

    first.disposeAll()
    assert.equal(first.runtime.disposed, true)
    second = installTools({ jobs: { boot: 'boot-new', pid: process.pid, isAlive: () => true } })
    await second.tools.get('tower_inspect').execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    state = readState(fix.tower)
    validateState(state)
    assert.equal(state.jobs[0].status, 'unknown')
    assert.equal(state.jobs[0].noticeId, 'msg-1')
    assert.equal(state.messages.length, 1)

    release({ ok: true, mergedCommit: 'deadbeef'.repeat(5), baseTip: 'a'.repeat(40), branchTip: 'b'.repeat(40), parents: ['a'.repeat(40), 'b'.repeat(40)] })
    await first.runtime.waitForIdle()
    await new Promise((resolve) => setTimeout(resolve, 30))
    state = readState(fix.tower)
    validateState(state)
    assert.equal(state.jobs[0].status, 'unknown', 'the old runner was suppressed on disposal; it did not overwrite with completed')
    assert.equal(state.jobs[0].result, null)
    assert.equal(state.jobs[0].error, null)
    assert.equal(state.jobs[0].noticeId, 'msg-1')
    assert.equal(state.messages.length, 1, 'still exactly the one reconcile notice')
    assert.equal(first.runtime.lastSettlement, null)
    const reconciled = await second.runtime.reconcile(fix.tower)
    assert.equal(reconciled.reconciled.length, 0)
    assert.equal(readState(fix.tower).messages.length, 1)
  } finally {
    first.disposeAll()
    second?.disposeAll()
    removeTemp(fix.root)
  }
})
