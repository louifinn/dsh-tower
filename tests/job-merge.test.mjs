import './helpers/ptc-stub.mjs'
// #259 durable job ledger + optional async tower_merge (ADR 0013) — real tool
// and runtime integration on temporary Git repositories.
//
// Covers: sync bytes unchanged (normal, blocked, record paths); accepted
// handle shape and prompt return; durable completion row, one tower-jobs inbox
// notice and activity lines; same-key dedupe, conflicting-key/per-repo
// job-active and sync collision; settled key mints a fresh id; merge survives
// the submitting turn interrupt after acceptance; background failure settles
// failed with the underlying code, first-wins late settlement; crash/reload
// reconciliation at the first authorized MUTATING call (never pure reads or
// pre-authorization/cancelled opens), while tower_recover's lock self-repair
// actions skip that pre-handler reconcile and clear their own lock record, with
// pure-read/read-mode/denied/cache regressions; old disposed runner cannot
// overwrite a new instance's row; output union/description budget.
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
import { createDefaultDeps } from '../adapters/default.js'
import { createStorePort } from '../adapters/store-fs.js'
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

/** Snapshot every disk fact a pure read must leave untouched. */
function rawSnapshot(tower) {
  const stateRaw = fs.readFileSync(tower.paths.state, 'utf8')
  const activityRaw = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : ''
  return {
    stateRaw,
    activityRaw,
    activityBytes: Buffer.byteLength(activityRaw),
    stateLock: fs.existsSync(tower.paths.lock),
    gitLock: fs.existsSync(tower.paths.gitLock),
  }
}

function activityRows(tower) {
  const file = tower.paths.activity
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/**
 * Seed stale running rows on an initialized/planned repository:
 * job-1 live pid but old plugin boot, job-2 dead pid with current boot,
 * job-3 live pid + current boot (trusted, stays running), job-4 completed.
 * Optionally add a registered worker roster row for default-deny checks.
 */
function seedStaleJobs(tower, { worker = false } = {}) {
  const state = readState(tower)
  state.jobs = [
    createJobRow({ seq: 1, kind: 'merge', missionId: 'M1', agentId: 'agent-a', agentName: 'tower', inputDigest: DIGEST('a'), host: { pid: process.pid, boot: 'old-plugin-boot' }, now: 10 }),
    createJobRow({ seq: 2, kind: 'verify', missionId: 'M2', agentId: 'agent-b', agentName: 'worker-a', inputDigest: DIGEST('b'), host: { pid: 987654321, boot: 'boot-live' }, now: 20 }),
    createJobRow({ seq: 3, kind: 'verify', missionId: 'M1', agentId: 'agent-c', agentName: 'worker-c', inputDigest: DIGEST('c'), host: { pid: process.pid, boot: 'boot-live' }, now: 30 }),
    { ...createJobRow({ seq: 4, kind: 'test', missionId: 'M3', agentId: 'agent-d', agentName: 'worker-d', inputDigest: DIGEST('d'), host: { pid: 424242, boot: 'ancient' }, now: 40 }), status: 'completed', settledAt: 50, result: { ok: true, summary: 'tests passed' }, noticeId: 'msg-old' },
  ]
  state.jobSeq = 4
  state.messages = []
  state.messageSeq = 0
  state.events = []
  state.eventSeq = 0
  if (worker) {
    state.roster = [
      ...(state.roster ?? []),
      { name: 'worker-denied', role: 'worker', state: 'active', agentId: 'agent-denied-worker', missionId: 'M1' },
    ]
  }
  validateState(state)
  writeState(tower, state)
  return state
}

function planArgs(repo, title) {
  return { repoRoot: repo, missions: [{ title, scope: ['src/**'], tasks: ['write it'] }] }
}

/** Drive every pure-read shape under test against the same raw stale ledger. */
async function assertPureReadsLeaveStateRaw(tools, fix) {
  const before = rawSnapshot(fix.tower)
  const inspect = tools.get('tower_inspect')
  const status = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
  assert.deepEqual(validateJsonSchema(inspect.output.schema, status), [])
  assert.equal(status.messages, 0, 'the raw state has no notices before any authorized mutation')
  assert.equal(status.unreadTower, 0)
  assert.equal(JSON.stringify(status).includes('tower-jobs'), false)
  for (const extra of [{ view: 'roster' }, { view: 'findings', missionId: 'M1' }, { view: 'doctor' }]) {
    const result = await inspect.execute({ repoRoot: fix.repo, ...extra }, TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(inspect.output.schema, result), [], `inspect ${extra.view}`)
  }
  // ADR 0025: tower_inbox is a pure read; it must not acknowledge, lock or reconcile stale jobs.
  const inboxRead = await tools.get('tower_inbox').execute({ repoRoot: fix.repo }, TOWER_EXEC)
  assert.equal(inboxRead.messages.length, 0)
  assert.deepEqual(validateJsonSchema(tools.get('tower_inbox').output.schema, inboxRead), [])

  // Mixed tools: default/list finding reads, batch status, resource status, recover status.
  for (const args of [{ repoRoot: fix.repo }, { repoRoot: fix.repo, op: 'list' }]) {
    const findings = await tools.get('tower_finding').execute(args, TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(tools.get('tower_finding').output.schema, findings), [])
  }
  const batches = await tools.get('tower_batch').execute({ repoRoot: fix.repo, action: 'status' }, TOWER_EXEC)
  assert.equal(batches.action, 'status')
  assert.deepEqual(validateJsonSchema(tools.get('tower_batch').output.schema, batches), [])
  const leases = await tools.get('tower_resource').execute({ repoRoot: fix.repo, action: 'status' }, TOWER_EXEC)
  assert.equal(leases.action, 'status')
  assert.deepEqual(validateJsonSchema(tools.get('tower_resource').output.schema, leases), [])
  const recovery = await tools.get('tower_recover').execute({ repoRoot: fix.repo, action: 'status' }, TOWER_EXEC)
  assert.equal(recovery.action, 'status')
  assert.deepEqual(validateJsonSchema(tools.get('tower_recover').output.schema, recovery), [])

  // tower_import's audit status read is pure, both with explicit op:"map" and
  // with map inferred from an omitted op (no sourcePath).
  for (const args of [{ repoRoot: fix.repo, op: 'map', action: 'status' }, { repoRoot: fix.repo, action: 'status' }]) {
    const imported = await tools.get('tower_import').execute(args, TOWER_EXEC)
    assert.equal(imported.ok, true)
    assert.equal(Array.isArray(imported.maps), true)
    assert.deepEqual(validateJsonSchema(tools.get('tower_import').output.schema, imported), [])
  }

  // Preview/inspection modes are pure too (and must not refresh the derived board).
  const planPreview = await tools.get('tower_plan').execute({ repoRoot: fix.repo, ...planArgs(fix.repo, 'Preview only'), dry_run: true }, TOWER_EXEC)
  assert.deepEqual(validateJsonSchema(tools.get('tower_plan').output.schema, planPreview), [])
  const teardownPreview = await tools.get('tower_teardown').execute({ repoRoot: fix.repo, dry_run: true }, TOWER_EXEC)
  assert.deepEqual(validateJsonSchema(tools.get('tower_teardown').output.schema, teardownPreview), [])
  assert.equal(teardownPreview.dryRun, true)
  let rebaseInspection = null
  try {
    rebaseInspection = await tools.get('tower_rebase').execute({ repoRoot: fix.repo, missionId: 'M1', externalTip: true }, TOWER_EXEC)
  } catch (error) {
    // A planned mission without a worktree may be refused; whatever the
    // read-only handler decides, it must not have reconciled or written state.
    assert.equal(error?.code !== 'tool-internal', true)
  }
  if (rebaseInspection !== null) assert.deepEqual(validateJsonSchema(tools.get('tower_rebase').output.schema, rebaseInspection), [])

  const after = rawSnapshot(fix.tower)
  assert.equal(after.stateRaw, before.stateRaw, 'every pure read left state.json byte-identical')
  assert.equal(after.activityRaw, before.activityRaw, 'every pure read left the activity log untouched')
  assert.equal(after.activityBytes, before.activityBytes)
  assert.equal(after.stateLock, false)
  assert.equal(after.gitLock, false)
  const raw = JSON.parse(after.stateRaw)
  assert.equal(raw.jobs.find((job) => job.id === 'job-1').status, 'running')
  assert.equal(raw.jobs.find((job) => job.id === 'job-2').status, 'running')
  assert.equal(raw.messages.length, 0, 'no notices were appended by a read')
  assert.equal(raw.revision, JSON.parse(before.stateRaw).revision)
  assert.equal(activityRows(fix.tower).some((entry) => entry.type === 'job'), false, 'no reconciliation activity rows')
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
    assert.equal(Object.hasOwn(merge.output.schema, 'type'), false, 'the union has no outer type beside oneOf (Host strict validator rejects both)')
    assert.deepEqual(Object.keys(merge.output.schema), ['oneOf'])
    assert.equal(Array.isArray(merge.output.schema.oneOf), true)
    assert.equal(merge.output.schema.oneOf.length, 2)
    assert.equal(merge.output.schema.oneOf[0], SCHEMAS.merge)
    assert.equal(merge.output.schema.oneOf[1], SCHEMAS.mergeAccepted)
    assert.equal(merge.output.schema.oneOf[0].type, 'object', 'the sync branch keeps its own object type')
    assert.equal(merge.output.schema.oneOf[1].type, 'object', 'the accepted branch keeps its own object type')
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
    assert.equal(job.notifiedAt, null, 'this fake Host has no agents service: #262 wake is skipped without an attempt marker')
    assert.match(job.noticeId, /^msg-\d+$/)
    assert.equal(job.result.data.mergedCommit, state.missions[0].mergedCommit)
    assert.equal(state.missions[0].status, 'merged')

    const notices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(notices.length, 1, 'one durable settlement notice')
    assert.equal(notices[0].to, 'tower')
    assert.equal(notices[0].id, job.noticeId)
    assert.match(notices[0].subject, /job-1 completed: merge M1/)
    assert.match(notices[0].body, /merged M1 at/)
    assert.match(notices[0].body, /tower_inbox/)
    const missionEvents = state.events.filter((event) => event.type === 'mission.merged')
    assert.equal(missionEvents.length, 1, 'the merged key transition is one automatic event in the same commit')
    assert.equal(state.events.filter((event) => event.type === 'job.settled').length, 1, 'the job settlement is one automatic event')
    const inbox = await tools.get('tower_inbox').execute({ repoRoot: fix.repo }, TOWER_EXEC)
    assert.equal(inbox.messages.some((message) => message.id === job.noticeId && message.from === 'tower-jobs'), true, 'the durable notice is visible to the tower inbox')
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
      assert.equal((state.messages ?? []).filter((message) => message.from === 'tower-jobs').length, 0, 'no job notice on the sync path')
      assert.equal((state.events ?? []).some((event) => event.type === 'mission.merged' && event.missionId === 'M1'), true, 'the real merged transition still emits its one automatic event')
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
      assert.equal((after.messages ?? []).filter((message) => message.from === 'tower-jobs').length, 0)
      assert.equal((after.events ?? []).some((event) => event.type === 'mission.merged'), false, 'a refused sync merge changes no key status')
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
      assert.equal((state.messages ?? []).filter((message) => message.from === 'tower-jobs').length, 0)
      assert.equal((state.events ?? []).filter((event) => event.type === 'mission.merged' && event.missionId === 'M1').length, 1, 'the recorded merged transition emits its one automatic event')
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
      // #277: repoRoot is only the legacy fixture cwd marker, never a tool
      // input, so the substantive digest is computed over the declared fields.
      inputDigest: jobInputDigest({ missionId: 'M1', async: true }),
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
    assert.equal((state.messages ?? []).filter((message) => message.from === 'tower-jobs').length, 0, 'acceptance mints no job event or notice')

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
    const jobNotices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(jobNotices.length, 1)
    assert.equal(jobNotices[0].from, 'tower-jobs')
    assert.match(jobNotices[0].subject, /job-1 completed/)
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
    assert.match(job.noticeId, /^msg-\d+$/)
    assert.equal(job.notifiedAt, null)
    const failedNotices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(failedNotices.length, 1)
    assert.equal(failedNotices[0].id, job.noticeId)
    assert.equal(failedNotices[0].to, 'tower')
    assert.match(failedNotices[0].subject, /job-1 failed: merge M1/)
    assert.match(failedNotices[0].body, /stale-base/)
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
    assert.equal(afterLate.jobs[0].noticeId, job.noticeId)
    assert.equal(afterLate.messages.filter((message) => message.from === 'tower-jobs').length, 1, 'the late producer appended no second notice')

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
    assert.match(job.noticeId, /^msg-\d+$/)
    const jobNotices = state.messages.filter((message) => message.from === 'tower-jobs')
    assert.equal(jobNotices.length, 2)
    const secondNotice = jobNotices.find((message) => message.id === job.noticeId)
    assert.match(secondNotice.subject, /job-2 failed: merge M1/)
    assert.match(secondNotice.body, /git-failed/)
    assert.equal(runtime.lastSettlement.jobId, 'job-2')
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
    disposeAll()
    removeTemp(fix.root)
  }
})

test('the first authorized MUTATING call reconciles stale running rows to unknown with one notice and no attempt in the write itself, trusted live boot stays running, later mutations are idempotent, and a reloaded boot reconciles the same-pid row only on its first mutation', async () => {
  const first = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-reconcile-')
  let second = null
  try {
    assert.equal(first.runtime.boot, 'boot-live')
    seedStaleJobs(fix.tower)
    const planTool = first.tools.get('tower_plan')
    const initial = readState(fix.tower)

    // An authorized mutation (tower_plan) is the reconciler. Its own handler
    // write lands after the reconcile transaction, so the mission it creates
    // is ordinary evidence that this was a real mutating call, not a read.
    const planned = await planTool.execute(planArgs(fix.repo, 'Reconcile on mutation'), TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(planTool.output.schema, planned), [])
    let after = readState(fix.tower)
    validateState(after)
    assert.equal(after.revision, initial.revision + 2, 'one reconcile write plus the plan write')
    assert.equal(after.missions.length, 1)
    assert.equal(after.missions[0].title, 'Reconcile on mutation')
    let byId = Object.fromEntries(after.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown', 'same live pid but a different boot is not this plugin instance')
    assert.equal(byId['job-1'].result, null)
    assert.equal(byId['job-1'].error, null)
    assert.equal(byId['job-1'].notifiedAt, null, 'the write never wakes; with no live agents service the runtime drain is skipped and records no notifiedAt')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(typeof byId['job-1'].settledAt, 'number')
    assert.equal(byId['job-2'].status, 'unknown', 'a dead pid is not trusted even with the current boot id')
    assert.equal(byId['job-2'].notifiedAt, null)
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'running', 'live pid plus this plugin instance boot stays running')
    assert.deepEqual(byId['job-3'].host, { pid: process.pid, boot: 'boot-live' })
    assert.equal(byId['job-3'].settledAt, null)
    assert.equal(byId['job-3'].noticeId, null)
    assert.equal(byId['job-4'].status, 'completed', 'settled completed rows are untouched')
    assert.deepEqual(byId['job-4'].result, { ok: true, summary: 'tests passed' })
    assert.equal(byId['job-4'].noticeId, 'msg-old')
    assert.equal(after.messages.length, 2, 'one notice for each untrusted running row; none for trusted live or completed rows')
    assert.deepEqual(after.messages.map((message) => message.from), ['tower-jobs', 'tower-jobs'])
    assert.deepEqual(after.messages.map((message) => message.to), ['tower', 'worker-a'])
    assert.equal(after.messages.filter((message) => message.subject.includes('job-1 unknown')).length, 1)
    assert.equal(after.messages.filter((message) => message.subject.includes('job-2 unknown')).length, 1)
    assert.equal(after.messages.some((message) => message.subject.includes('job-3') || message.subject.includes('job-4')), false)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job' && /running -> unknown/.test(entry.text)).length, 2, 'one reconciling activity row per rewritten job, no wake/settled row')
    const afterFirstJobs = structuredClone(after.jobs)
    const reconciledRevision = after.revision

    // A second authorized mutation is a real state write (another mission),
    // but reconciliation is cached for this boot: no new notice/job activity
    // and the job rows stay byte-identical.
    const planned2 = await planTool.execute(planArgs(fix.repo, 'Second mutation is not another reconcile'), TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(planTool.output.schema, planned2), [])
    const afterSecond = readState(fix.tower)
    validateState(afterSecond)
    assert.equal(afterSecond.revision, reconciledRevision + 1, 'only the plan handler wrote the second time')
    assert.equal(afterSecond.messages.length, 2)
    assert.deepEqual(afterSecond.jobs, afterFirstJobs)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job').length, 2)

    // In-process plugin reload/HMR: same pid, a fresh plugin instance boot id.
    first.disposeAll()
    second = installTools({ jobs: { boot: 'boot-reloaded', pid: process.pid, isAlive: (pid) => process.pid === pid } })
    assert.notEqual(second.runtime.boot, first.runtime.boot)
    const beforeReloadRead = rawSnapshot(fix.tower)
    const reloadInspect = await second.tools.get('tower_inspect').execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(reloadInspect.messages, 2, 'a read on the reloaded instance sees persisted notices but reconciles nothing')
    assert.equal(reloadInspect.unreadTower, 1)
    assert.equal(rawSnapshot(fix.tower).stateRaw, beforeReloadRead.stateRaw, 'the reloaded instance read left state raw and job-3 still running')
    assert.equal(readState(fix.tower).jobs.find((job) => job.id === 'job-3').status, 'running')

    const reloadPlan = second.tools.get('tower_plan')
    await reloadPlan.execute(planArgs(fix.repo, 'Reload reconciles'), TOWER_EXEC)
    after = readState(fix.tower)
    validateState(after)
    byId = Object.fromEntries(after.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown', 'already-reconciled rows are not rewritten again')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'unknown', 'the reloaded instance reconciled the old live-boot row on its first mutation')
    assert.equal(byId['job-3'].notifiedAt, null)
    assert.equal(byId['job-3'].noticeId, 'msg-3')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(after.messages.length, 3)
    assert.equal(after.messages[2].from, 'tower-jobs')
    assert.equal(after.messages[2].to, 'worker-c')
    assert.match(after.messages[2].subject, /job-3 unknown/)
    assert.equal(after.messages[2].notifiedAt ?? null, null)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job' && /running -> unknown/.test(entry.text)).length, 3)
    const reloadJobs = structuredClone(after.jobs)
    const reloadRevision = after.revision

    await reloadPlan.execute(planArgs(fix.repo, 'Reload second mutation is not another reconcile'), TOWER_EXEC)
    const reloadAgain = readState(fix.tower)
    assert.equal(reloadAgain.revision, reloadRevision + 1)
    assert.deepEqual(reloadAgain.jobs, reloadJobs, 'reload reconciliation is cached/idempotent after its first mutation')
    assert.equal(reloadAgain.messages.length, 3)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job').length, 3)
  } finally {
    first.disposeAll()
    second?.disposeAll()
    removeTemp(fix.root)
  }
})

test('pure reads and pure-read modes of mixed tools leave stale running rows, state bytes, revision, messages and activity untouched; a later authorized mutation reconciles once and only then does inspect report the persisted notices', async () => {
  const { tools, disposeAll } = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-pure-reads-')
  try {
    await fix.tower.plan({ missions: [{ title: 'Wait fixture', scope: ['src/**'], tasks: ['wait'] }] })
    seedStaleJobs(fix.tower)
    const rawBefore = rawSnapshot(fix.tower)
    await assertPureReadsLeaveStateRaw(tools, fix)
    assert.equal(rawSnapshot(fix.tower).stateRaw, rawBefore.stateRaw)
    assert.equal(readState(fix.tower).messages.length, 0, 'no read produced a notice for a stale running row')

    // The first authorized mutation reconciles; only now do persisted notices exist.
    const planned = await tools.get('tower_plan').execute(planArgs(fix.repo, 'Later authorized mutation'), TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(tools.get('tower_plan').output.schema, planned), [])
    const state = readState(fix.tower)
    validateState(state)
    const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].status, 'unknown')
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'running')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(state.messages.length, 2)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job').length, 2)
    const inspect = tools.get('tower_inspect')
    const status = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(status.messages, 2, 'inspect now reports the persisted tower-jobs notices')
    assert.equal(status.unreadTower, 1, 'the notice addressed to tower is visible as unread, never leaked before reconciliation')
    assert.deepEqual(validateJsonSchema(inspect.output.schema, status), [])
    const rawAfter = JSON.parse(fs.readFileSync(fix.tower.paths.state, 'utf8'))
    assert.equal(rawAfter.jobs.find((job) => job.id === 'job-1').status, 'unknown', 'inspect itself did not reconcile; the earlier mutation did')
    validateState(rawAfter)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('tower_recover clear-stale-lock repairs its lock without reconciling jobs; the next ordinary mutation reconciles the stale rows', async () => {
  const { tools, runtime, disposeAll } = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-recover-')
  try {
    assert.equal(runtime.boot, 'boot-live')
    await fix.tower.plan({ missions: [{ title: 'Recover fixture', scope: ['src/**'], tasks: ['repair'] }] })
    seedStaleJobs(fix.tower)
    const dead = { token: 'dead-token', pid: 999999, at: Date.now() }
    fs.writeFileSync(fix.tower.paths.lock, JSON.stringify(dead))
    const before = rawSnapshot(fix.tower)
    const cleared = await tools.get('tower_recover').execute(
      { repoRoot: fix.repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK' },
      TOWER_EXEC,
    )
    assert.equal(cleared.cleared, true, 'the recovery itself clears the dead state lock')
    assert.equal(fs.existsSync(fix.tower.paths.lock), false)
    assert.equal(typeof cleared.backup, 'string', 'the dead state lock is renamed to a backup')
    assert.equal(fs.existsSync(cleared.backup), true)
    const after = rawSnapshot(fix.tower)
    assert.equal(after.stateRaw, before.stateRaw, 'recover must not reconcile stale rows before its handler')
    assert.equal(after.activityRaw, before.activityRaw)
    const raw = readState(fix.tower)
    assert.equal(raw.jobs.find((job) => job.id === 'job-1').status, 'running')
    assert.equal(raw.jobs.find((job) => job.id === 'job-2').status, 'running')
    assert.equal(raw.messages.length, 0)

    const planTool = tools.get('tower_plan')
    const planned = await planTool.execute(planArgs(fix.repo, 'Next mutation reconciles'), TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(planTool.output.schema, planned), [])
    const reconciled = readState(fix.tower)
    const byId = Object.fromEntries(reconciled.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown')
    assert.equal(byId['job-2'].status, 'unknown')
    assert.equal(byId['job-3'].status, 'running')
    assert.equal(reconciled.messages.length, 2)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job').length, 2)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('tower_import map status is a pure read leaving stale rows raw, while its map write remains mutating and reconciles them first', async () => {
  const { tools, runtime, disposeAll } = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-import-read-')
  try {
    await fix.tower.plan({ missions: [{ title: 'Import fixture', scope: ['src/**'], tasks: ['map legacy id'] }] })
    const seeded = readState(fix.tower)
    seeded.legacySnapshots = [{ sourceHash: DIGEST('f'), missionIds: ['OLD1'] }]
    validateState(seeded)
    writeState(fix.tower, seeded)
    seedStaleJobs(fix.tower)
    const before = rawSnapshot(fix.tower)
    const importTool = tools.get('tower_import')
    assert.ok(importTool, 'tower_import is registered by registerTowerTools')

    // Explicit op:"map" + action:"status" and inferred map + status both read.
    const status = await importTool.execute({ repoRoot: fix.repo, op: 'map', action: 'status' }, TOWER_EXEC)
    assert.equal(status.ok, true)
    assert.deepEqual(status.maps, [])
    assert.deepEqual(validateJsonSchema(importTool.output.schema, status), [])
    const inferred = await importTool.execute({ repoRoot: fix.repo, action: 'status' }, TOWER_EXEC)
    assert.equal(inferred.ok, true)
    assert.deepEqual(inferred.maps, [])
    assert.deepEqual(validateJsonSchema(importTool.output.schema, inferred), [])
    const afterPure = rawSnapshot(fix.tower)
    assert.equal(afterPure.stateRaw, before.stateRaw, 'import map status left state.json byte-identical')
    assert.equal(afterPure.activityRaw, before.activityRaw, 'import map status appended no activity')
    assert.equal(afterPure.stateLock, false)
    assert.equal(afterPure.gitLock, false)
    const rawPure = JSON.parse(afterPure.stateRaw)
    assert.equal(rawPure.jobs.find((job) => job.id === 'job-1').status, 'running')
    assert.equal(rawPure.jobs.find((job) => job.id === 'job-2').status, 'running')
    assert.equal(rawPure.messages.length, 0, 'import map status produced no notice')
    assert.equal(activityRows(fix.tower).some((entry) => entry.type === 'job'), false, 'import map status produced no reconciliation activity')
    assert.equal(runtime.errors.length, 0)

    // Recording a map is a real mutation: the authorized hook reconciles stale
    // rows first (trusted live boot stays running), then the handler writes.
    const mapped = await importTool.execute({ repoRoot: fix.repo, op: 'map', action: 'map', sourceHash: DIGEST('f'), oldId: 'OLD1', newMissionId: 'M1' }, TOWER_EXEC)
    assert.equal(mapped.ok, true, JSON.stringify(mapped))
    assert.equal(mapped.map.oldId, 'OLD1')
    assert.equal(mapped.map.newMissionId, 'M1')
    assert.equal(mapped.map.sourceHash, DIGEST('f'))
    assert.equal(mapped.map.by, 'tower')
    assert.deepEqual(validateJsonSchema(importTool.output.schema, mapped), [])
    const state = readState(fix.tower)
    validateState(state)
    const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown', 'the map write call reconciled stale rows as a mutating import')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].status, 'unknown')
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'running')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(state.messages.length, 2)
    assert.deepEqual(state.messages.map((message) => message.from), ['tower-jobs', 'tower-jobs'])
    assert.equal(state.legacyMaps.length, 1)
    assert.equal(state.legacyMaps[0].oldId, 'OLD1')
    assert.equal(state.legacyMaps[0].newMissionId, 'M1')
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job' && /running -> unknown/.test(entry.text)).length, 2)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('default-denied and already-cancelled calls never reconcile or write state; a later authorized tower_inbox call is the first reconciler', async () => {
  const { tools, runtime, disposeAll } = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-denied-cancelled-')
  try {
    await fix.tower.plan({ missions: [{ title: 'Denied fixture', scope: ['src/**'], tasks: ['wait'] }] })
    seedStaleJobs(fix.tower, { worker: true })
    const before = rawSnapshot(fix.tower)
    const beforeEntries = activityRows(fix.tower)

    // A registered worker calling the tower-only mutating tower_merge is
    // default-denied by the authorization matrix. The pre-authorization open
    // must be pure: no reconcile write, no notice, no activity.
    const deniedExec = { agent: { id: 'agent-denied-worker' } }
    await assert.rejects(
      tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1', async: true }, deniedExec),
      (error) => error?.code === 'not-authorized' && /only the tower can merge missions/.test(error.message) && /worker-denied/.test(error.message),
    )
    let afterDenied = rawSnapshot(fix.tower)
    assert.equal(afterDenied.stateRaw, before.stateRaw, 'the denied call left state.json byte-identical')
    assert.equal(afterDenied.activityRaw, before.activityRaw, 'the denied call wrote no reconciliation or cancellation activity')
    let raw = JSON.parse(afterDenied.stateRaw)
    assert.equal(raw.jobs.find((job) => job.id === 'job-1').status, 'running', 'the denied call was not the first reconciler')
    assert.equal(raw.jobs.find((job) => job.id === 'job-2').status, 'running')
    assert.equal(raw.messages.length, 0)
    assert.equal(raw.revision, JSON.parse(before.stateRaw).revision)
    assert.equal(afterDenied.stateLock, false)

    // Info leak: a pure read before reconciliation sees the raw state and no notice.
    const inspect = tools.get('tower_inspect')
    const beforeStatus = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(beforeStatus.messages, 0)
    assert.equal(beforeStatus.unreadTower, 0)
    assert.equal(rawSnapshot(fix.tower).stateRaw, before.stateRaw)

    // An already-aborted mutating call is refused at entry. The existing #285
    // recorder appends exactly its one honest `cancelled` activity row (the
    // sanctioned exception), but state, messages, revision and job rows stay
    // byte-identical and no reconciliation/job activity is written.
    const controller = new AbortController()
    controller.abort(new Error('turn ended before the call began'))
    await assert.rejects(
      tools.get('tower_plan').execute(planArgs(fix.repo, 'Never planned'), { agent: { id: 'tower-agent' }, signal: controller.signal }),
      (error) => error?.code === 'cancelled' && error.details?.phase === 'entry',
    )
    const afterCancelled = rawSnapshot(fix.tower)
    assert.equal(afterCancelled.stateRaw, before.stateRaw, 'the cancelled call left state.json byte-identical')
    raw = JSON.parse(afterCancelled.stateRaw)
    assert.equal(raw.jobs.find((job) => job.id === 'job-1').status, 'running', 'the cancelled call was not the first reconciler')
    assert.equal(raw.jobs.find((job) => job.id === 'job-2').status, 'running')
    assert.equal(raw.messages.length, 0)
    assert.equal(raw.revision, JSON.parse(before.stateRaw).revision)
    assert.equal(afterCancelled.stateLock, false)
    const added = activityRows(fix.tower).slice(beforeEntries.length)
    assert.equal(added.length, 1, 'only the existing #285 entry-cancellation row was appended')
    assert.equal(added[0].type, 'cancelled')
    assert.equal(added[0].tool, 'tower_plan')
    assert.equal(added[0].phase, 'entry')
    assert.equal(activityRows(fix.tower).some((entry) => entry.type === 'job' || /running -> unknown/.test(String(entry.text))), false, 'no reconciliation activity came from the cancelled open')
    assert.equal(runtime.errors.filter((entry) => entry.phase === 'reconcile').length, 0)

    // A pure inspect still shows raw state after both refusals.
    const stillRaw = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(stillRaw.messages, 0)
    assert.equal(stillRaw.unreadTower, 0)
    assert.equal(rawSnapshot(fix.tower).stateRaw, before.stateRaw)

    // A pure tower_inbox read leaves the stale rows untouched; explicit ack:true
    // is a mutation, so it is the first call allowed to reconcile here. The
    // notices land durably, and the handler then acknowledges the root's notice.
    const pureInbox = await tools.get('tower_inbox').execute({ repoRoot: fix.repo }, TOWER_EXEC)
    assert.equal(pureInbox.messages.length, 0, 'the pure read returns no mail and mutates nothing')
    const inbox = await tools.get('tower_inbox').execute({ repoRoot: fix.repo, ack: true }, TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(tools.get('tower_inbox').output.schema, inbox), [])
    const state = readState(fix.tower)
    validateState(state)
    const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown', 'the authorized tower_inbox call reconciled the stale rows')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].status, 'unknown')
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'running')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(state.messages.length, 2)
    assert.deepEqual(state.messages.map((message) => message.from), ['tower-jobs', 'tower-jobs'])
    assert.equal(state.messages[0].readBy.includes('tower'), true, 'tower_inbox acknowledged the root notice')
    assert.equal(inbox.messages.some((message) => message.id === 'msg-1' && message.from === 'tower-jobs'), true)
    assert.equal(activityRows(fix.tower).filter((entry) => entry.type === 'job' && /running -> unknown/.test(entry.text)).length, 2)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('a failed reconciliation is not cached and never poisons the read snapshot; the next authorized mutation retries, and inspect only then reports persisted rows and notices', async () => {
  const baseStore = createStorePort()
  let failWrites = 0
  const store = {
    ...baseStore,
    async writeStateLocked(paths, state, token, options) {
      if (failWrites > 0) {
        failWrites -= 1
        throw Object.assign(new Error('injected reconciliation write failure'), { code: 'state-io-failed' })
      }
      return baseStore.writeStateLocked(paths, state, token, options)
    },
  }
  const deps = createDefaultDeps({ store })
  const { tools, runtime, disposeAll } = installTools({ deps, jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await initializedRepo('dsh-tower-job-reconcile-fail-')
  try {
    seedStaleJobs(fix.tower)
    const inspect = tools.get('tower_inspect')
    // Warm the read-only cross-call snapshot with the raw stale document.
    const warm = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(warm.messages, 0)
    assert.equal(warm.unreadTower, 0)
    const rawBefore = rawSnapshot(fix.tower)
    assert.equal(runtime.errors.length, 0)

    // tower_inbox ack:true is mutating, so its authorized hook attempts
    // reconciliation. The injected write refusal aborts that state write; the
    // runtime records the failed attempt without caching it.
    failWrites = 1
    const inbox = await tools.get('tower_inbox').execute({ repoRoot: fix.repo, ack: true }, TOWER_EXEC)
    assert.deepEqual(validateJsonSchema(tools.get('tower_inbox').output.schema, inbox), [])
    assert.equal(failWrites, 0, 'the reconciliation state write was attempted exactly once')
    assert.equal(runtime.errors.some((entry) => entry.phase === 'reconcile' && /injected reconciliation write failure/.test(entry.message)), true)
    const afterFailure = rawSnapshot(fix.tower)
    assert.equal(afterFailure.stateRaw, rawBefore.stateRaw, 'a failed reconcile write left state.json byte-identical')
    assert.equal(afterFailure.activityRaw, rawBefore.activityRaw, 'a failed reconcile wrote no activity')
    assert.equal(afterFailure.stateLock, false)
    let raw = JSON.parse(afterFailure.stateRaw)
    assert.equal(raw.jobs.find((job) => job.id === 'job-1').status, 'running')
    assert.equal(raw.jobs.find((job) => job.id === 'job-2').status, 'running')
    assert.equal(raw.messages.length, 0)
    assert.equal(raw.revision, JSON.parse(rawBefore.stateRaw).revision)

    // A read after the failed reconciliation must not observe the mutated,
    // unpersisted draft from the read cache: rows are still running and no
    // notice exists until a later mutation commits them.
    const afterFailedRead = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(afterFailedRead.messages, 0, 'inspect did not see unpersisted notices')
    assert.equal(afterFailedRead.unreadTower, 0)
    const afterReadRaw = rawSnapshot(fix.tower)
    assert.equal(afterReadRaw.stateRaw, rawBefore.stateRaw)
    raw = JSON.parse(afterReadRaw.stateRaw)
    assert.equal(raw.jobs.find((job) => job.id === 'job-1').status, 'running', 'inspect did not see unpersisted unknown rows')
    assert.equal(raw.jobs.find((job) => job.id === 'job-2').status, 'running')

    // The failure was not cached: the next authorized mutation retries and commits.
    await tools.get('tower_plan').execute(planArgs(fix.repo, 'Retry after failed reconcile'), TOWER_EXEC)
    const state = readState(fix.tower)
    validateState(state)
    const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].status, 'unknown')
    assert.equal(byId['job-2'].noticeId, 'msg-2')
    assert.equal(byId['job-3'].status, 'running')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(state.messages.length, 2)
    const status = await inspect.execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(status.messages, 2, 'the persisted notices are visible only after the retry commits them')
    assert.equal(status.unreadTower, 1)
  } finally {
    disposeAll()
    removeTemp(fix.root)
  }
})

test('a real synchronous tower_merge still reconciles stale untrusted rows before its job-active lookup and then merges normally', async () => {
  const { tools, runtime, disposeAll } = installTools({ jobs: { boot: 'boot-live', pid: process.pid, isAlive: (pid) => pid === process.pid } })
  const fix = await reviewedMission('dsh-tower-job-sync-reconcile-')
  try {
    seedStaleJobs(fix.tower)
    const result = await tools.get('tower_merge').execute({ repoRoot: fix.repo, missionId: 'M1' }, TOWER_EXEC)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(Object.hasOwn(result, 'accepted'), false)
    const state = readState(fix.tower)
    validateState(state)
    const byId = Object.fromEntries(state.jobs.map((job) => [job.id, job]))
    assert.equal(byId['job-1'].status, 'unknown', 'the stale running merge job was reconciled, not treated as an active holder')
    assert.equal(byId['job-1'].noticeId, 'msg-1')
    assert.equal(byId['job-2'].status, 'unknown')
    assert.equal(byId['job-3'].status, 'running', 'the trusted verify job stays running and does not block a merge')
    assert.equal(byId['job-4'].status, 'completed')
    assert.equal(state.messages.filter((message) => message.from === 'tower-jobs').length, 2)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(result.mergedCommit, state.missions[0].mergedCommit)
    assert.equal(runtime.errors.filter((entry) => entry.phase === 'reconcile').length, 0)
  } finally {
    disposeAll()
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
    // A pure read on the new instance must NOT reconcile the disposed old runner's row.
    const rawBeforeRead = rawSnapshot(fix.tower)
    const newRead = await second.tools.get('tower_inspect').execute({ repoRoot: fix.repo, view: 'status' }, TOWER_EXEC)
    assert.equal(newRead.messages, 0)
    assert.equal(rawBeforeRead.stateRaw, rawSnapshot(fix.tower).stateRaw)
    assert.equal(readState(fix.tower).jobs[0].status, 'running')
    // The new instance's first authorized mutation is the reconciler.
    await second.tools.get('tower_plan').execute(planArgs(fix.repo, 'New instance reconciles old runner'), TOWER_EXEC)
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
