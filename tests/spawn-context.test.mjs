import './helpers/ptc-stub.mjs'
// #264 Phase 1 / ADR 0019: worker-context spawn (in-place resume, checkpoint
// recreate), bounded mission checkpoints, and idempotent attemptId tokens.
// Real temporary git repositories + the real tools layer + fake subagent
// catalog/activation/sendMessage services (no DSH runtime, no model calls).
// Run with: node --test tests/spawn-context.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-spawn-context-home-'))
process.env.DSH_HOME = home

const { apply } = await import('./helpers/legacy-registry.mjs')
const { Tower } = await import('../host/tower.js')
const { evaluateReuseEnvironment } = await import('../app/spawn-environment.js')
const {
  CHECKPOINT_LIMIT,
  CHECKPOINT_TOTAL_BYTES_LIMIT,
  CHECKPOINT_TASK_LIMIT,
  CHECKPOINT_TASK_TEXT_MAX,
  appendCheckpointEntry,
  checkpointListProblem,
  recordedAttemptTip,
  utf8Bytes,
} = await import('../domain/missions/checkpoints.js')
const { ATTEMPT_HISTORY_LIMIT } = await import('../app/attempts.js')
const { validateState } = await import('../domain/state.js')

after(() => removeTemp(home))

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
function headOf(cwd) {
  return git(cwd, ['rev-parse', 'HEAD'])
}
function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}
function commitFile(cwd, rel, content, message) {
  const target = path.join(cwd, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
  git(cwd, ['add', '--', rel])
  git(cwd, ['commit', '-m', message])
  return headOf(cwd)
}

/** Controllable fake `subagents` service. */
function fakeSubagents(ids = null) {
  const queue = Array.isArray(ids) ? [...ids] : null
  const state = {
    activations: [],
    sendCalls: [],
    hold: false,
    catalog: async () => [{ id: 'catalog-idle', activity: 'inactive' }],
    send: async (parent, target, content, options) => `message-${state.sendCalls.length}`,
  }
  return {
    state,
    get activations() { return state.activations },
    get sendCalls() { return state.sendCalls },
    setHold(value) { state.hold = value },
    setCatalog(fn) { state.catalog = fn },
    setSend(fn) { state.send = fn },
    list: () => ['spawn'],
    async startActivation(input) {
      state.activations.push(input)
      const childId = queue ? (queue.shift() ?? `child-${state.activations.length}`) : `child-${state.activations.length}`
      return {
        childId,
        result: state.hold ? new Promise(() => {}) : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    async sendMessage(parent, target, content, options) {
      state.sendCalls.push({ parent, target, content, options })
      return state.send()
    },
    async listDescendants() {
      return state.catalog()
    },
    async interrupt() {},
  }
}

function makeHarness(subagents) {
  const agentPresets = { list: async () => ['tower-worker', 'tower-reviewer'].map((id) => ({ id })) }
  const services = { subagents, agentPresets, goals: undefined }
  const tools = new Map()
  const effects = []
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') effects.push(dispose); return () => {} },
    get(name) { return services[name] },
    inject(_deps, callback) { callback(ctx) },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, guard() { return () => {} } },
    systemPrompt: { section() {} },
    commands: { register() {} },
  }
  // Keep the roster watchdog interval out of these fixture repos: a background
  // observation write would otherwise bump revisions during state-write assertions.
  apply(ctx, { mode: { heartbeatMs: 3_600_000 } })
  withRepoRootCwd(tools)
  return { ctx, tools, subagents }
}

async function callTool(tools, name, args, exec = {}) {
  const definition = tools.get(name)
  assert.ok(definition, `${name} must be registered`)
  return definition.execute(args, { agent: { id: 'tower-agent' }, signal: undefined, ...exec })
}
function spawn(harness, args, exec = {}) {
  return callTool(harness.tools, 'tower_spawn', args, exec)
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
async function waitForRowSettled(tower, name, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = await tower.load()
    const row = state.roster.find((entry) => entry.name === name)
    if (row && row.state !== 'active' && row.state !== 'reserved') return row
    if (Date.now() > deadline) throw new Error(`roster row ${name} never settled`)
    await sleep(50)
  }
}
async function initAndPlan(repo, missions) {
  const tower = await Tower.open(repo)
  const initialized = await tower.init({ towerAgentId: 'tower-agent' })
  assert.equal(initialized.created, true)
  const planned = await tower.plan({ missions })
  return { tower, planned }
}

/**
 * Plan M1 (build, tasks), start a fresh worker through tower_spawn (fake
 * activation completes immediately), wait until its row/attempt settle, then
 * make optional committed work and an explicit checkpoint through the real tool.
 */
async function stoppedWorkerFixture({ tasks = ['first task', 'second task'], commit = true, checkpointNote = 'checkpoint after first commit', catalogIdle = true } = {}) {
  const { root, repo } = seedRepo('dsh-tower-ctx-')
  const subagents = fakeSubagents(['child-1', 'child-2', 'child-3', 'child-4'])
  const harness = makeHarness(subagents)
  const { tower } = await initAndPlan(repo, [{ title: 'Context mission', scope: ['README.md', 'work.txt'], tasks }])
  const spawned = await spawn(harness, { repoRoot: repo, missionId: 'M1' })
  assert.equal(spawned.environment ?? null, null, 'default fresh summary stays unchanged')
  const settledRow = await waitForRowSettled(tower, 'worker-m1')
  assert.equal(settledRow.agentId, 'child-1')
  let state = await tower.load()
  const worktree = state.missions[0].worktree
  let tip = headOf(worktree.path)
  if (commit) tip = commitFile(worktree.path, 'work.txt', 'first\n', 'worker commit')
  let checkpoint = null
  if (checkpointNote !== null) {
    const recorded = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', checkpoint: { note: checkpointNote } })
    checkpoint = recorded.checkpoint ?? recorded.full?.checkpoint
    assert.ok(checkpoint, 'fixture checkpoint must be recorded')
  }
  if (catalogIdle) subagents.setCatalog(async () => [{ id: 'child-1', activity: 'inactive' }])
  state = await tower.load()
  return { root, repo, tower, harness, subagents, worktree, tip, checkpoint }
}

test('spawn context validation rejects invalid combinations, roles and shapes without writes', async () => {
  const { root, repo } = seedRepo('dsh-tower-ctx-validate-')
  try {
    const subagents = fakeSubagents(['child-1'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [
      { title: 'Build mission', scope: ['README.md'], tasks: ['one'] },
      { title: 'Survey mission', kind: 'survey', scope: [], tasks: ['read'] },
    ])
    const before = await tower.load()
    const rejects = async (args, pattern, code = 'invalid-argument') => {
      await assert.rejects(() => spawn(harness, { repoRoot: repo, missionId: 'M1', ...args }), (error) => {
        assert.equal(error.code, code)
        assert.match(String(error.message), pattern)
        return true
      })
    }
    await rejects({ context: 'nonsense' }, /context must be "fresh"/)
    await rejects({ context: 'tower:worker-m1', instructions: 'summary' }, /context must be "fresh"/)
    await rejects({ context: 'fresh', environment: 'reuse' }, /environment applies only with context:"worker:<name>"/)
    await rejects({ context: 'fresh', environment: 'bogus' }, /environment must be one of/)
    await rejects({ context: 'fresh', attemptId: 'bad token!' }, /attemptId must be 1-120 safe characters/)
    await rejects({ context: 'worker:worker-m1', role: 'reviewer' }, /not available for a reviewer/i)
    await rejects({ context: 'worker:worker-m1', op: 'takeover' }, /op:"takeover" cannot be combined/i)
    // A survey has no owned branch worktree, so worker context is rejected before any read/write.
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M2', context: 'worker:anyone' }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(String(error.message), /only a build-shaped mission with an owned branch worktree/i)
        return true
      },
    )
    const after = await tower.load()
    assert.equal(after.revision, before.revision, 'invalid inputs must not write state')
    assert.deepEqual(after.roster ?? [], before.roster ?? [])
    assert.equal(subagents.activations.length, 0)
    assert.equal(subagents.sendCalls.length, 0)
  } finally {
    removeTemp(root)
  }
})

// #264 Phase 2 / ADR 0019: `context:"tower"` is a bounded Tower-authored summary
// supplied as `instructions`; it is not a transcript fork and never wakes a child.
const TOWER_SUMMARY_MAX = 8000

test('context:"tower" requires a non-blank bounded summary and rejects unsupported roles, shapes and environment before any write or host call', async () => {
  const { root, repo } = seedRepo('dsh-tower-tower-validate-')
  try {
    const subagents = fakeSubagents(['child-1'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [
      { title: 'Build mission', scope: ['README.md'], tasks: ['one'] },
      { title: 'Survey mission', kind: 'survey', scope: [], tasks: ['read'] },
    ])
    const before = await tower.load()
    const activityBefore = fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : null
    const summary = 'Decision D1: keep the cache keyed by mission id.'
    const rejectTower = async (args, check) => {
      await assert.rejects(() => spawn(harness, { repoRoot: repo, ...args }), (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.equal(typeof error.nextAction, 'string')
        assert.ok(error.nextAction.length > 0, 'refusal carries a nextAction')
        check(error)
        return true
      })
    }
    // Missing summary: refused before any reservation, attempt or activation.
    await rejectTower({ missionId: 'M1', context: 'tower' }, (error) => {
      assert.match(error.message, /requires instructions/i)
      assert.match(error.message, new RegExp(String(TOWER_SUMMARY_MAX)))
      assert.equal(error.details?.reason, 'tower-summary-missing')
      assert.equal(error.details?.field, 'instructions')
      assert.equal(error.details?.max, TOWER_SUMMARY_MAX)
      assert.match(error.nextAction, /instructions/i)
    })
    // Blank / whitespace-only summaries are refused with their measured length and the limit.
    for (const blank of ['', '   \n\t  ']) {
      await rejectTower({ missionId: 'M1', context: 'tower', instructions: blank }, (error) => {
        assert.match(error.message, /blank|whitespace/i)
        assert.match(error.message, new RegExp(String(TOWER_SUMMARY_MAX)))
        assert.equal(error.details?.reason, 'tower-summary-blank')
        assert.equal(error.details?.length, [...blank].length)
        assert.equal(error.details?.max, TOWER_SUMMARY_MAX)
      })
    }
    // Oversized summary: names both the actual length and the limit.
    for (const oversized of ['x'.repeat(TOWER_SUMMARY_MAX + 1), '📌'.repeat(TOWER_SUMMARY_MAX + 1)]) {
      await rejectTower({ missionId: 'M1', context: 'tower', instructions: oversized }, (error) => {
        assert.match(error.message, new RegExp(`${TOWER_SUMMARY_MAX + 1} characters`))
        assert.match(error.message, new RegExp(`limit is ${TOWER_SUMMARY_MAX} characters`))
        assert.equal(error.details?.reason, 'tower-summary-too-long')
        assert.equal(error.details?.length, TOWER_SUMMARY_MAX + 1)
        assert.equal(error.details?.max, TOWER_SUMMARY_MAX)
      })
    }
    // Reviewer and survey shapes can never use the tower summary.
    await rejectTower({ missionId: 'M1', role: 'reviewer', context: 'tower', instructions: summary }, (error) => {
      assert.match(error.message, /context:"tower" is not available for a reviewer/i)
      assert.equal(error.details?.reason, 'context-not-allowed-for-role-shape')
      assert.match(error.nextAction, /context:"fresh"/)
    })
    await rejectTower({ missionId: 'M2', context: 'tower', instructions: summary }, (error) => {
      assert.match(error.message, /only available to a worker on a branch-worktree, build-shaped mission/i)
      assert.equal(error.details?.reason, 'context-not-allowed-for-role-shape')
    })
    // Takeover replaces a stale entry; tower context always starts a new worker.
    await rejectTower({ missionId: 'M1', op: 'takeover', context: 'tower', instructions: summary }, (error) => {
      assert.match(error.message, /op:"takeover" cannot be combined with context:"tower"/i)
      assert.match(error.nextAction, /op:"spawn"/)
    })
    // environment is only meaningful for worker:<name>; tower never reuses a child environment.
    for (const environment of ['auto', 'reuse', 'recreate']) {
      await rejectTower({ missionId: 'M1', context: 'tower', instructions: summary, environment }, (error) => {
        assert.match(error.message, /environment applies only with context:"worker:<name>"/)
        assert.equal(error.details?.reason, 'environment-without-worker-context')
      })
    }
    const after = await tower.load()
    assert.equal(after.revision, before.revision, 'invalid tower context calls must not write state')
    assert.deepEqual(after.roster ?? [], before.roster ?? [])
    assert.deepEqual(after.attempts ?? [], before.attempts ?? [])
    assert.equal(after.missions[0].ownerGeneration ?? 0, before.missions[0].ownerGeneration ?? 0)
    assert.equal(subagents.activations.length, 0, 'no child was started')
    assert.equal(subagents.sendCalls.length, 0, 'no warm message was sent')
    assert.ok(activityBefore !== null, 'fixture recorded its plan activity')
    const activityAfter = fs.readFileSync(tower.paths.activity, 'utf8')
    const appended = activityAfter.slice(activityBefore.length)
    assert.equal(/reserved (?:worker|reviewer)|"text":"attempt |"text":"worker |"text":"reviewer /.test(appended), false, 'no reservation, attempt or worker was recorded')
  } finally {
    removeTemp(root)
  }
})

test('parseSpawnContext accepts a summary at the 8000 Unicode-character limit and reports the same count', async () => {
  const { parseSpawnContext } = await import('../domain/collab/spawn-context.js')
  const { TOWER_SUMMARY_MAX_CHARS, TOWER_SUMMARY_SOURCE } = await import('../domain/vocabulary.js')
  assert.equal(TOWER_SUMMARY_MAX_CHARS, TOWER_SUMMARY_MAX)
  assert.equal(TOWER_SUMMARY_SOURCE, 'tower')
  const exact = 'x'.repeat(TOWER_SUMMARY_MAX)
  const parsed = parseSpawnContext({ context: 'tower', instructions: exact })
  assert.equal(parsed.mode, 'tower')
  assert.equal(parsed.contextLabel, 'tower')
  assert.equal(parsed.environment, 'auto')
  assert.equal(parsed.explicitEnvironment, false)
  assert.equal(parsed.requestId, null)
  assert.equal(parsed.summarySource, 'tower')
  assert.equal(parsed.summaryChars, TOWER_SUMMARY_MAX)
  // Characters are Unicode code points, so an 8,000-emoji summary is at the limit and 8,001 is over it.
  const emoji = '📌'.repeat(TOWER_SUMMARY_MAX)
  assert.equal(parseSpawnContext({ context: 'tower', instructions: emoji }).summaryChars, TOWER_SUMMARY_MAX)
  assert.throws(
    () => parseSpawnContext({ context: 'tower', instructions: `${emoji}📌` }),
    (error) => {
      assert.equal(error.code, 'invalid-argument')
      assert.equal(error.details?.reason, 'tower-summary-too-long')
      assert.equal(error.details?.length, TOWER_SUMMARY_MAX + 1)
      assert.equal(error.details?.max, TOWER_SUMMARY_MAX)
      return true
    },
  )
  assert.throws(
    () => parseSpawnContext({ context: 'tower', instructions: 42 }),
    (error) => error.code === 'invalid-argument' && error.details?.reason === 'tower-summary-invalid',
  )
})

test('context:"tower" briefing carries only the bounded summary once under the worker preset; fresh stays unchanged; no fork or sendMessage', async () => {
  const { root, repo } = seedRepo('dsh-tower-tower-brief-')
  try {
    const subagents = fakeSubagents(['child-tower-1', 'child-fresh-1'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [
      { title: 'Tower summary mission', scope: ['README.md', 'work.txt'], tasks: ['task one'] },
      { title: 'Fresh control mission', scope: ['README.md'], tasks: ['task two'] },
    ])
    const included = 'DECISION-7: keep the cache keyed by mission id; only facts written here travel.'
    const omitted = 'DECISION-9: this fact exists only in the Tower conversation and is not in the summary.'
    const summary = `Tower-authored note for the worker. ${included}`
    const spawned = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'tower', instructions: summary })
    assert.equal(spawned.context, 'tower')
    assert.equal(spawned.environment, 'fresh')
    assert.equal(spawned.summarySource, 'tower')
    assert.equal(spawned.summaryChars, [...summary].length)
    assert.equal(spawned.created, true)
    assert.equal(spawned.resumed, undefined)
    assert.equal(spawned.recreated, undefined)
    assert.equal(subagents.activations.length, 1)
    assert.equal(subagents.sendCalls.length, 0, 'tower context never sends a warm message')
    const activation = subagents.activations[0]
    assert.equal(activation.provider, 'spawn')
    assert.equal(activation.request.agentPreset, 'tower-worker', 'the child runs the worker preset')
    const prompt = activation.request.prompt[0].text
    // The explicit Tower-authored section is present and labelled as bounded, not a transcript.
    assert.match(prompt, /Tower-authored context summary/i)
    assert.match(prompt, /bounded/i)
    assert.match(prompt, /NOT an old transcript/i)
    assert.match(prompt, /not a forked or inherited session/i)
    // The decision present only in the summary reaches the worker; the omitted one does not.
    assert.equal(prompt.split(included).length - 1, 1, 'included decision appears exactly once')
    assert.equal(prompt.split(summary).length - 1, 1, 'summary text appears exactly once')
    assert.equal(prompt.includes(omitted), false, 'omitted decision must not reach the worker')
    assert.equal(prompt.includes('Extra tower instructions:'), false, 'the summary is not duplicated as Extra instructions')
    // Mission, protocol and worktree briefing are otherwise the worker briefing.
    assert.match(prompt, /You are the tower worker for mission M1/)
    assert.ok(prompt.includes(activation.request.cwd), 'briefing names the new worktree')
    assert.ok(prompt.includes('Scope (only files you may touch): README.md, work.txt'))
    assert.match(prompt, /Rules:/)
    assert.match(prompt, /tower\.mission\.complete\(/)
    await waitForRowSettled(tower, 'worker-m1')
    // Fresh default without instructions keeps the historical briefing: no tower section and no extra block.
    const fresh = await spawn(harness, { repoRoot: repo, missionId: 'M2' })
    assert.equal(subagents.activations.length, 2)
    assert.equal(subagents.sendCalls.length, 0)
    const freshPrompt = subagents.activations[1].request.prompt[0].text
    assert.match(freshPrompt, /You are the tower worker for mission M2/)
    assert.equal(freshPrompt.includes('Tower-authored context summary'), false)
    assert.equal(freshPrompt.includes('Extra tower instructions:'), false)
    assert.equal(Object.hasOwn(fresh, 'summarySource'), false, 'fresh spawn result keeps its historical fields')
    assert.equal(Object.hasOwn(fresh, 'context'), false)
    await waitForRowSettled(tower, 'worker-m2')
  } finally {
    removeTemp(root)
  }
})

test('context:"tower" records summary provenance on the spawn result, roster, attempt, token index and activity; one attemptId never starts twice', async () => {
  const { root, repo } = seedRepo('dsh-tower-tower-record-')
  try {
    const subagents = fakeSubagents(['child-tower-1', 'child-tower-2'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [{ title: 'Tower provenance mission', scope: ['README.md'], tasks: ['one'] }])
    const summary = '# Tower summary\nDecision: use one attemptId per retry.'
    const summaryChars = [...summary].length
    const first = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'tower', instructions: summary, attemptId: 'tower-token-1' })
    assert.equal(first.context, 'tower')
    assert.equal(first.environment, 'fresh')
    assert.equal(first.summarySource, 'tower')
    assert.equal(first.summaryChars, summaryChars)
    assert.equal(first.requestId, 'tower-token-1')
    assert.ok(first.attemptId)
    assert.equal(first.rosterEntry.summarySource, 'tower')
    assert.equal(first.rosterEntry.summaryChars, summaryChars)
    assert.equal(first.rosterEntry.context, 'tower')
    assert.equal(first.rosterEntry.environment, 'fresh')
    assert.equal(first.rosterEntry.lastAttemptId, first.attemptId)
    await waitForRowSettled(tower, 'worker-m1')
    const state = await tower.load()
    assert.equal(state.attempts.length, 1)
    const attempt = state.attempts[0]
    assert.equal(attempt.attemptId, first.attemptId)
    assert.equal(attempt.context, 'tower')
    assert.equal(attempt.environment, 'fresh')
    assert.equal(attempt.summarySource, 'tower')
    assert.equal(attempt.summaryChars, summaryChars)
    assert.equal(attempt.requestId, 'tower-token-1')
    const row = state.roster.find((entry) => entry.name === 'worker-m1')
    assert.equal(row.context, 'tower')
    assert.equal(row.summarySource, 'tower')
    assert.equal(row.summaryChars, summaryChars)
    assert.equal(state.attemptTokens.length, 1)
    assert.equal(state.attemptTokens[0].context, 'tower')
    assert.equal(state.attemptTokens[0].environment, 'fresh')
    assert.equal(state.attemptTokens[0].summarySource, 'tower')
    assert.equal(state.attemptTokens[0].summaryChars, summaryChars)
    // Only source and length are persisted; the summary body is not copied into state or activity.
    const stateText = fs.readFileSync(tower.paths.state, 'utf8')
    assert.equal(stateText.includes('use one attemptId per retry'), false, 'summary text is not persisted in state')
    const log = fs.readFileSync(tower.paths.activity, 'utf8')
    assert.equal(log.includes('use one attemptId per retry'), false, 'summary text is not written to activity')
    const activityText = log.trim().split('\n').map((line) => JSON.parse(line).text).join('\n')
    assert.match(activityText, /context "tower", summarySource "tower", summaryChars \d+/)
    assert.ok(activityText.includes(`summaryChars ${summaryChars}`), 'activity names the summary length')
    assert.ok(activityText.includes(`attempt ${first.attemptId} started`), 'activity names the attempt')
    assert.ok(activityText.includes(`worker-m1 (child-tower-1)`), 'activity names the started worker')
    // tower_inspect exposes the same provenance on attempt and agent projections.
    const detail = await callTool(harness.tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    const projectedAttempt = detail.detail.attempts[0]
    assert.equal(projectedAttempt.context, 'tower')
    assert.equal(projectedAttempt.environment, 'fresh')
    assert.equal(projectedAttempt.summarySource, 'tower')
    assert.equal(projectedAttempt.summaryChars, summaryChars)
    const agent = await callTool(harness.tools, 'tower_inspect', { view: 'roster', repoRoot: repo, agent: 'worker-m1' })
    assert.equal(agent.agent.context, 'tower')
    assert.equal(agent.agent.summarySource, 'tower')
    assert.equal(agent.agent.summaryChars, summaryChars)
    // Retrying the same attemptId with the same summary is refused deterministically: no second start/send/write.
    const beforeRetry = await tower.load()
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'tower', instructions: summary, attemptId: 'tower-token-1' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details?.reason, 'duplicate-attempt-token')
        assert.equal(error.details?.requestId, 'tower-token-1')
        assert.equal(error.details?.attemptId, first.attemptId)
        assert.equal(error.details?.existing.context, 'tower')
        assert.equal(error.details?.existing.summarySource, 'tower')
        assert.equal(error.details?.existing.summaryChars, summaryChars)
        assert.match(String(error.nextAction), /new token or omit attemptId/i)
        return true
      },
    )
    const afterRetry = await tower.load()
    assert.equal(afterRetry.revision, beforeRetry.revision, 'duplicate refusal writes nothing')
    assert.equal(afterRetry.attempts.length, 1)
    assert.equal(afterRetry.roster.length, 1)
    assert.equal(subagents.activations.length, 1, 'only the first call activated a child')
    assert.equal(subagents.sendCalls.length, 0, 'tower context never calls sendMessage, even on retry')
    // Additive provenance passes state semantics and malformed values are rejected.
    const { attemptProvenanceProblem, attemptTokenIndexProblem, rosterContextProblem } = await import('../domain/state/attempt-provenance.js')
    assert.equal(attemptProvenanceProblem(afterRetry.attempts), null)
    assert.equal(rosterContextProblem(row), null)
    assert.equal(attemptTokenIndexProblem(afterRetry.attemptTokens), null)
    assert.match(attemptProvenanceProblem([{ ...attempt, summarySource: 'host' }]) ?? '', /unknown summarySource/)
    assert.match(attemptProvenanceProblem([{ ...attempt, context: 'fresh' }]) ?? '', /summarySource without context "tower"/)
    assert.match(attemptProvenanceProblem([{ ...attempt, summaryChars: TOWER_SUMMARY_MAX + 1 }]) ?? '', /invalid summaryChars/)
    assert.match(attemptProvenanceProblem([{ ...attempt, summaryChars: 0 }]) ?? '', /invalid summaryChars/)
    assert.match(rosterContextProblem({ ...row, summarySource: undefined }) ?? '', /summaryChars without summarySource/)
    assert.match(rosterContextProblem({ ...row, summaryChars: 8001 }) ?? '', /invalid summaryChars/)
    assert.match(attemptTokenIndexProblem([{ ...afterRetry.attemptTokens[0], summarySource: 'host' }]) ?? '', /unknown summarySource/)
    assert.match(attemptTokenIndexProblem([{ ...afterRetry.attemptTokens[0], summaryChars: null }]) ?? '', /invalid summaryChars/)
  } finally {
    removeTemp(root)
  }
})

test('a tower-started worker can later be resumed in place with context:"worker:<name>"; the row clears summary fields while the tower attempt keeps them', async () => {
  const { root, repo } = seedRepo('dsh-tower-tower-then-reuse-')
  try {
    const subagents = fakeSubagents(['child-tower-1'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [{ title: 'Tower then reuse', scope: ['README.md', 'work.txt'], tasks: ['one'] }])
    const summary = 'Tower summary: finish the cached lookup before touching the parser.'
    const first = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'tower', instructions: summary, attemptId: 'tower-then-reuse-1' })
    assert.equal(first.summarySource, 'tower')
    await waitForRowSettled(tower, 'worker-m1')
    subagents.setCatalog(async () => [{ id: 'child-tower-1', activity: 'inactive' }])
    const resumed = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse' })
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.environment, 'reused')
    assert.equal(resumed.context, 'worker:worker-m1')
    assert.equal(Object.hasOwn(resumed, 'summarySource'), false, 'a worker-context resume reports no tower summary')
    assert.equal(subagents.activations.length, 1, 'no second cold activation for in-place reuse')
    assert.equal(subagents.sendCalls.length, 1, 'exactly one warm message')
    const state = await tower.load()
    const row = state.roster.find((entry) => entry.name === 'worker-m1')
    assert.equal(row.environment, 'reused')
    assert.equal(row.context, 'worker:worker-m1')
    assert.equal(Object.hasOwn(row, 'summarySource'), false, 'the live row no longer claims a tower summary')
    assert.equal(Object.hasOwn(row, 'summaryChars'), false)
    const [towerAttempt, resumedAttempt] = state.attempts
    assert.equal(towerAttempt.context, 'tower')
    assert.equal(towerAttempt.summarySource, 'tower')
    assert.equal(towerAttempt.summaryChars, [...summary].length)
    assert.equal(resumedAttempt.context, 'worker:worker-m1')
    assert.equal(Object.hasOwn(resumedAttempt, 'summarySource'), false)
    assert.equal(state.attemptTokens[0].summarySource, 'tower')
    assert.equal(state.attemptTokens[0].summaryChars, [...summary].length)
    // The warm briefing is the worker-context resume briefing, not the old tower summary section.
    const warm = subagents.sendCalls[0].content[0].text
    assert.match(warm, /Tower checkpoint briefing/)
    assert.equal(warm.includes('Tower-authored context summary'), false)
  } finally {
    removeTemp(root)
  }
})

test('checkpoints: tower-only explicit, automatic task_done, bounded pruning, inspect visibility', async () => {
  const { root, repo } = seedRepo('dsh-tower-ctx-checkpoints-')
  try {
    const subagents = fakeSubagents(['child-1'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [{ title: 'Checkpoint mission', scope: ['README.md', 'work.txt'], tasks: ['first task', 'second task'] }])
    // No provisioned branch yet: explicit checkpoint refuses cleanly and writes nothing.
    const beforeNoTip = await tower.load()
    await assert.rejects(
      () => callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', checkpoint: { note: 'too early' } }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details?.reason, 'no-valid-checkpoint-tip')
        assert.equal(error.details?.resumable, false)
        assert.match(String(error.message), /no owned branch worktree|no valid branch\/commit tip|no recorded branch worktree/i)
        return true
      },
    )
    assert.equal((await tower.load()).revision, beforeNoTip.revision)
    // Spawn a real worker + commit work.
    await spawn(harness, { repoRoot: repo, missionId: 'M1' })
    await waitForRowSettled(tower, 'worker-m1')
    let state = await tower.load()
    const wt = state.missions[0].worktree
    const tip = commitFile(wt.path, 'work.txt', 'first\n', 'worker commit')
    // Explicit tower checkpoint succeeds at the mission branch tip.
    const explicit = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', checkpoint: { note: 'manual anchor' } })
    assert.equal(explicit.changed.includes('checkpoint'), true)
    assert.equal(explicit.checkpoint.id, 'ckpt-M1-1')
    assert.equal(explicit.checkpoint.seq, 1)
    assert.equal(explicit.checkpoint.tip, tip)
    assert.equal(explicit.checkpoint.note, 'manual anchor')
    assert.equal(explicit.checkpoint.source, 'explicit')
    assert.equal(explicit.checkpoint.attemptId, state.attempts[0].attemptId)
    assert.equal(explicit.checkpoint.rosterName, 'worker-m1')
    assert.deepEqual(explicit.checkpoint.tasks.map((task) => task.status), ['open', 'open'])
    assert.equal((await tower.load()).attempts[0].lastTip, tip)
    // A worker cannot record a checkpoint (same authorization pattern as fold_notes/widen).
    const beforeWorkerCheckpoint = await tower.load()
    await assert.rejects(
      () => callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', checkpoint: { note: 'worker attempt' } }, { agent: { id: 'child-1' } }),
      (error) => {
        assert.equal(error.code, 'not-authorized')
        assert.match(String(error.message), /only the tower can record a checkpoint/i)
        return true
      },
    )
    assert.equal((await tower.load()).revision, beforeWorkerCheckpoint.revision)
    // Bulk form carries no checkpoint input.
    await assert.rejects(
      () => callTool(harness.tools, 'tower_mission', { repoRoot: repo, missions: [{ id: 'M1', note: 'x' }], checkpoint: { note: 'nope' } }),
      /checkpoint is only available on the single-mission form/,
    )
    await assert.rejects(
      () => callTool(harness.tools, 'tower_mission', { repoRoot: repo, missions: [{ id: 'M1', checkpoint: { note: 'nope' } }] }),
      /checkpoint is only available on the single-mission form/,
    )
    // Automatic capture on task_done (single form) keeps task_done behavior.
    const taskDone = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'first task' })
    assert.equal(taskDone.changed.includes('tasks'), true)
    state = await tower.load()
    assert.equal(state.missions[0].tasks[0].status, 'done')
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].checkpoints.length, 2)
    const auto = state.missions[0].checkpoints[1]
    assert.equal(auto.source, 'task_done')
    assert.equal(auto.note, 'task done: first task')
    assert.equal(auto.tip, tip)
    assert.deepEqual(auto.tasks.map((task) => task.status), ['done', 'open'])
    // Bulk atomic task_done also captures one coherent checkpoint.
    const bulk = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, missions: [{ id: 'M1', task_done: 'second task' }] })
    assert.equal(bulk.atomic, true)
    state = await tower.load()
    assert.equal(state.missions[0].tasks[1].status, 'done')
    assert.equal(state.missions[0].checkpoints.length, 3)
    assert.equal(state.missions[0].checkpoints[2].source, 'task_done')
    assert.equal(state.missions[0].checkpoints[2].note, 'task done: second task')
    // Fill past the bounded count: oldest entries are pruned, seq never reused.
    for (let i = 0; i < 26; i += 1) {
      await tower.mission({ id: 'M1', checkpoint: { note: `fill ${i}` }, actor: { name: 'tower', role: 'tower' } })
    }
    state = await tower.load()
    const checkpoints = state.missions[0].checkpoints
    assert.equal(checkpoints.length, CHECKPOINT_LIMIT)
    assert.equal(state.missions[0].checkpointSeq, 29)
    assert.equal(checkpoints[0].seq, 6)
    assert.equal(checkpoints[checkpoints.length - 1].seq, 29)
    assert.equal(new Set(checkpoints.map((entry) => entry.id)).size, CHECKPOINT_LIMIT)
    assert.ok(utf8Bytes(JSON.stringify(checkpoints)) <= CHECKPOINT_TOTAL_BYTES_LIMIT)
    assert.equal(checkpointListProblem(state.missions[0]), null)
    // Inspect: bounded checkpoint list + provenance in mission detail; list views stay lean.
    const detail = await callTool(harness.tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.equal(detail.detail.mission.checkpoints.length, CHECKPOINT_LIMIT)
    assert.equal(detail.detail.checkpoints.length, CHECKPOINT_LIMIT)
    assert.equal(detail.detail.checkpoints[0].id, 'ckpt-M1-6')
    const projected = detail.detail.attempts[0]
    assert.equal(projected.environment, 'fresh')
    assert.equal(projected.context, 'fresh')
    assert.equal(projected.startTip, state.attempts[0].startTip)
    assert.equal(projected.lastTip, tip)
    assert.equal(projected.tip, tip)
    const dashboard = await callTool(harness.tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assert.equal(dashboard.missions[0].checkpoints, undefined, 'dashboard rows do not carry checkpoint history')
    assert.equal(JSON.stringify(dashboard.missions).includes('ckpt-M1-'), false)
    const roster = await callTool(harness.tools, 'tower_inspect', { view: 'roster', repoRoot: repo, agent: 'worker-m1' })
    assert.equal(roster.agent.environment, 'fresh')
    assert.equal(roster.agent.context, 'fresh')
    assert.equal(roster.agent.lastAttemptId, state.attempts[0].attemptId)
    // Pure bounds: long task lists and many edits stay within count/byte caps.
    const synthetic = { id: 'M9', tasks: Array.from({ length: 55 }, (_, i) => ({ text: `task-${i} ${'x'.repeat(190)}`, status: 'open' })) }
    for (let i = 0; i < 32; i += 1) {
      appendCheckpointEntry(synthetic, { tip: 'a'.repeat(40), at: Date.now() + i, note: 'n'.repeat(500), source: 'explicit', tasks: synthetic.tasks })
    }
    // The byte bound can prune a few very large entries well before the count cap; both bounds hold.
    assert.ok(synthetic.checkpoints.length > 0 && synthetic.checkpoints.length <= CHECKPOINT_LIMIT)
    assert.ok(utf8Bytes(JSON.stringify(synthetic.checkpoints)) <= CHECKPOINT_TOTAL_BYTES_LIMIT)
    assert.ok(synthetic.checkpoints.every((entry) => entry.tasks.length <= CHECKPOINT_TASK_LIMIT))
    assert.ok(synthetic.checkpoints.every((entry) => entry.tasks.every((task) => task.text.length <= CHECKPOINT_TASK_TEXT_MAX)))
    const small = { id: 'M10', tasks: [{ text: 'short', status: 'open' }] }
    for (let i = 0; i < 31; i += 1) appendCheckpointEntry(small, { tip: 'b'.repeat(40), note: 'small', source: 'explicit', tasks: small.tasks })
    assert.equal(small.checkpoints.length, CHECKPOINT_LIMIT)
    assert.equal(small.checkpointSeq, 31)
    assert.equal(small.checkpoints[0].seq, 8, 'oldest entries are pruned first')
    assert.equal(checkpointListProblem(synthetic), null)
    // Corrupt checkpoint lists are refused by the state semantics.
    const bad = structuredClone(state.missions[0])
    bad.checkpoints[1].id = bad.checkpoints[0].id
    assert.match(checkpointListProblem(bad) ?? '', /repeats checkpoint id/)
    const badTip = structuredClone(state.missions[0])
    badTip.checkpoints[0].tip = 'not-a-sha'
    assert.match(checkpointListProblem(badTip) ?? '', /full 40-hex commit/)
  } finally {
    removeTemp(root)
  }
})

test('automatic task_done checkpoint skips honestly when no branch tip exists and never breaks task_done', async () => {
  const { root, repo } = seedRepo('dsh-tower-ctx-skip-')
  try {
    const subagents = fakeSubagents(['child-1'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [{ title: 'Planned only', scope: ['README.md'], tasks: ['first'] }])
    const result = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'first' })
    assert.equal(result.mission.tasks[0].status, 'done')
    const state = await tower.load()
    assert.equal(state.missions[0].tasks[0].status, 'done')
    assert.equal(state.missions[0].checkpoints, undefined)
    const log = fs.readFileSync(tower.paths.activity, 'utf8')
    assert.match(log, /checkpoint skipped after task_done: mission has no recorded branch worktree/)
    assert.equal(subagents.activations.length, 0)
  } finally {
    removeTemp(root)
  }
})

test('attemptId tokens: one fresh start, deterministic duplicate refusal, cross-mission refusal, refused pre-write calls consume nothing', async () => {
  const { root, repo } = seedRepo('dsh-tower-ctx-token-')
  try {
    const subagents = fakeSubagents(['child-1', 'child-2'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [
      { title: 'Token mission', scope: ['README.md'], tasks: ['one'] },
      { title: 'Other mission', scope: ['README.md'], tasks: ['two'] },
    ])
    const first = await spawn(harness, { repoRoot: repo, missionId: 'M1', attemptId: 'token-1' }, { agent: { id: 'tower-agent' } })
    assert.equal(first.requestId, 'token-1')
    assert.ok(first.attemptId)
    assert.equal(subagents.activations.length, 1)
    await waitForRowSettled(tower, 'worker-m1')
    const stateAfterFirst = await tower.load()
    assert.equal(stateAfterFirst.attempts.length, 1)
    assert.equal(stateAfterFirst.attempts[0].requestId, 'token-1')
    assert.equal(stateAfterFirst.attempts[0].environment, 'fresh')
    assert.equal(stateAfterFirst.attempts[0].context, 'fresh')
    assert.match(stateAfterFirst.attempts[0].startTip, /^[0-9a-f]{40}$/)
    assert.equal(stateAfterFirst.roster[0].lastAttemptId, stateAfterFirst.attempts[0].attemptId)
    assert.equal(stateAfterFirst.roster[0].environment, 'fresh')
    // Same token retry: deterministic refusal, exactly one activation/attempt/row.
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', attemptId: 'token-1' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details.reason, 'duplicate-attempt-token')
        assert.equal(error.details.requestId, 'token-1')
        assert.equal(error.details.attemptId, stateAfterFirst.attempts[0].attemptId)
        assert.equal(error.details.resumable, true)
        assert.match(error.details.remedy, /Retry with a new token or omit attemptId/)
        return true
      },
    )
    // Same token reused for a different mission is also refused with mismatch info.
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M2', attemptId: 'token-1' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details.reason, 'duplicate-attempt-token')
        assert.ok(error.details.mismatch.some((line) => line.startsWith('missionId M2')))
        return true
      },
    )
    assert.equal(subagents.activations.length, 1)
    let state = await tower.load()
    assert.equal(state.attempts.length, 1)
    assert.equal(state.roster.length, 1)
    // A refused call before any write consumes no token: a warm attempt refused
    // on unverified/live stop state writes nothing, so the same token still
    // starts a first real worker afterwards.
    const ctxFixture = await stoppedWorkerFixture({ tasks: ['one'], catalogIdle: true, checkpointNote: null })
    try {
      ctxFixture.subagents.setCatalog(async () => [{ id: 'child-1', activity: 'running' }])
      const beforeRefused = await ctxFixture.tower.load()
      await assert.rejects(
        () => spawn(ctxFixture.harness, { repoRoot: ctxFixture.repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'token-retry' }),
        (error) => error.code === 'invalid-transition' && error.details?.reason === 'target-running',
      )
      const unchanged = await ctxFixture.tower.load()
      assert.equal(unchanged.revision, beforeRefused.revision)
      assert.equal(unchanged.attempts.some((attempt) => attempt.requestId === 'token-retry'), false)
      // ...so the same token can start the first real worker afterwards.
      const fresh = await spawn(ctxFixture.harness, { repoRoot: ctxFixture.repo, missionId: 'M1', context: 'fresh', attemptId: 'token-retry' })
      assert.equal(fresh.requestId, 'token-retry')
      const afterFresh = await ctxFixture.tower.load()
      const tokenAttempt = afterFresh.attempts.find((attempt) => attempt.requestId === 'token-retry')
      assert.ok(tokenAttempt, 'first durable write consumes the token')
      assert.equal(tokenAttempt.environment, 'fresh')
      assert.equal(tokenAttempt.context, 'fresh')
      assert.equal(afterFresh.roster.find((row) => row.name === tokenAttempt.rosterName).environment, 'fresh')
      assert.equal(ctxFixture.subagents.sendCalls.length, 0)
      assert.equal(ctxFixture.subagents.activations.length, 2)
    } finally {
      removeTemp(ctxFixture.root)
    }
  } finally {
    removeTemp(root)
  }
})

test('valid environment: auto and explicit reuse send one warm message, never startActivation, record new attempt/turn/generation and preserve prior outcome', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents, worktree, tip, checkpoint } = fixture
  try {
    const before = await tower.load()
    const oldAttempt = before.attempts[0]
    const oldRow = before.roster[0]
    const oldGeneration = oldRow.generation
    // Uncommitted/untracked work is allowed by the reuse predicate.
    fs.writeFileSync(path.join(worktree.path, 'scratch.tmp'), 'untracked\n')
    subagents.setHold(true)
    // In-place reuse keeps the target roster name; a different explicit name is refused before any write.
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', name: 'someone-else', attemptId: 'reuse-bad-name' }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.equal(error.details.reason, 'reuse-name-mismatch')
        assert.equal(error.details.resumable, true)
        assert.match(error.details.remedy, /environment:"recreate"/)
        return true
      },
    )
    assert.equal(subagents.sendCalls.length, 0)
    assert.equal((await tower.load()).revision, before.revision)
    const result = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'reuse-1' })
    assert.equal(subagents.activations.length, 1, 'in-place reuse must not call startActivation')
    assert.equal(subagents.sendCalls.length, 1, 'exactly one guarded sendMessage call')
    const sent = subagents.sendCalls[0]
    assert.equal(sent.target, 'child-1')
    assert.equal(sent.parent.id, 'tower-agent')
    assert.equal(sent.content.length, 1)
    assert.equal(sent.content[0].type, 'text')
    assert.ok(sent.content[0].text.length <= 6000, 'resume briefing addition is bounded')
    assert.match(sent.content[0].text, /RESUMED attempt \(environment: reused/)
    assert.match(sent.content[0].text, /ckpt-M1-1/)
    assert.match(sent.content[0].text, new RegExp(tip))
    assert.match(sent.content[0].text, /Open tasks now/)
    assert.match(sent.content[0].text, /1 uncommitted\/untracked path/)
    assert.ok(sent.options && sent.options.signal, 'sendMessage carries the bounded spawn signal')
    assert.equal(result.environment, 'reused')
    assert.equal(result.resumed, true)
    assert.equal(result.context, 'worker:worker-m1')
    assert.equal(result.checkpointId, 'ckpt-M1-1')
    assert.equal(result.resumeOf, oldAttempt.attemptId)
    assert.equal(result.requestId, 'reuse-1')
    assert.equal(result.messageId, 'message-1')
    assert.equal(result.agentId, 'child-1')
    assert.equal(result.name, 'worker-m1')
    assert.equal(result.previousOutcome, oldRow.outcome ?? oldRow.failureReason ?? null)
    assert.equal(result.rosterEntry.state, 'active')
    assert.equal(result.activation.childId, 'child-1')
    assert.equal(result.activation.messageId, 'message-1')
    const state = await tower.load()
    assert.equal(state.roster.length, 1, 'reuse keeps one roster row / agentId')
    assert.equal(state.roster[0].name, 'worker-m1')
    assert.equal(state.roster[0].agentId, 'child-1')
    assert.equal(state.roster[0].state, 'active')
    assert.equal(state.roster[0].environment, 'reused')
    assert.equal(state.roster[0].context, 'worker:worker-m1')
    assert.equal(state.roster[0].checkpointId, 'ckpt-M1-1')
    assert.equal(state.roster[0].resumeOf, oldAttempt.attemptId)
    assert.equal(state.roster[0].previousState, oldRow.state)
    assert.equal(state.roster[0].previousOutcome, oldRow.outcome ?? oldRow.failureReason ?? null)
    assert.equal(state.roster[0].resumeClaim, undefined, 'claim is cleared after delivery')
    assert.equal(state.roster[0].generation, oldGeneration + 1)
    assert.equal(state.missions[0].ownerGeneration, oldGeneration + 1)
    assert.equal(state.missions[0].owner, 'worker-m1')
    assert.equal(state.attempts.length, 2)
    assert.equal(state.attempts[0].state, 'ended', 'old attempt remains auditable')
    const freshAttempt = state.attempts[1]
    assert.notEqual(freshAttempt.attemptId, oldAttempt.attemptId)
    assert.equal(freshAttempt.state, 'started')
    assert.equal(freshAttempt.agentId, 'child-1')
    assert.equal(freshAttempt.environment, 'reused')
    assert.equal(freshAttempt.context, 'worker:worker-m1')
    assert.equal(freshAttempt.requestId, 'reuse-1')
    assert.equal(freshAttempt.checkpointId, 'ckpt-M1-1')
    assert.equal(freshAttempt.resumeOf, oldAttempt.attemptId)
    assert.equal(freshAttempt.priorCause, oldAttempt.cause)
    assert.equal(freshAttempt.priorResumable, oldAttempt.resumable)
    assert.equal(freshAttempt.startTip, tip)
    assert.equal(freshAttempt.lastTip, tip)
    const turns = state.turns.filter((turn) => turn.agentId === 'child-1')
    assert.equal(turns.length, 2)
    const resumedTurn = turns.find((turn) => turn.closedAt === null)
    assert.ok(resumedTurn, 'a fresh open turn exists for the resumed attempt')
    assert.equal(resumedTurn.reason, 'wake')
    assert.equal(resumedTurn.promptedBy, 'message-1')
    assert.equal(resumedTurn.tip, tip)
    assert.equal(state.turns.filter((turn) => turn.closedAt === null && turn.agentId === 'child-1').length, 1)
    // Later outcome writer closes the reused attempt and row honestly.
    const interrupted = await tower.recordInterrupt({ name: 'worker-m1', reason: 'test stop after resume' })
    assert.equal(interrupted.state, 'interrupted')
    const afterStop = await tower.load()
    assert.equal(afterStop.attempts[1].state, 'ended')
    assert.equal(afterStop.attempts[1].cause, 'interrupted')
    assert.equal(afterStop.turns.filter((turn) => turn.closedAt === null && turn.agentId === 'child-1').length, 0)
    // Explicit environment:"reuse" works identically while the checkout still proves valid.
    const second = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'reuse-2' })
    assert.equal(second.environment, 'reused')
    assert.equal(subagents.sendCalls.length, 2)
    assert.equal(subagents.activations.length, 1)
    const afterSecond = await tower.load()
    assert.equal(afterSecond.roster.length, 1)
    assert.equal(afterSecond.roster[0].state, 'active')
    assert.equal(afterSecond.attempts.length, 3)
    assert.equal(afterSecond.attempts[2].resumeOf, afterStop.attempts[1].attemptId)
    assert.equal(afterSecond.attempts[2].priorCause, 'interrupted')
  } finally {
    removeTemp(root)
  }
})

test('reuse predicate: dirty allowed; missing, wrong-branch, detached, junction, unregistered and stale HEAD are invalid', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, worktree, checkpoint } = fixture
  try {
    const state = await tower.load()
    const mission = state.missions[0]
    const target = state.roster[0]
    const priorAttempt = state.attempts[0]
    const recordedTip = priorAttempt.lastTip ?? priorAttempt.startTip
    const exec = { agent: { id: 'tower-agent' } }
    fs.writeFileSync(path.join(worktree.path, 'dirty.txt'), 'dirty\n')
    const valid = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(valid.valid, true, `dirty/untracked checkout must be reusable: ${valid.reasons.join('; ')}`)
    assert.equal(valid.headTip, recordedTip)
    // Stale: recorded attempt tip is a newer commit than HEAD (reset back to base).
    const base = git(worktree.path, ['rev-parse', `${recordedTip}^`])
    git(worktree.path, ['reset', '--hard', base])
    const stale = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(stale.valid, false)
    assert.ok(stale.reasons.some((reason) => /does not descend from recorded attempt tip/.test(reason)))
    git(worktree.path, ['reset', '--hard', recordedTip])
    // Wrong attached branch.
    git(worktree.path, ['checkout', '-b', 'wrong-branch'])
    const wrong = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(wrong.valid, false)
    assert.ok(wrong.reasons.some((reason) => /wrong-branch|expected tower\//.test(reason)))
    git(worktree.path, ['checkout', worktree.branch])
    // Detached HEAD.
    git(worktree.path, ['checkout', '--detach', 'HEAD'])
    const detached = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(detached.valid, false)
    assert.ok(detached.reasons.some((reason) => /detached HEAD/.test(reason)))
    git(worktree.path, ['checkout', worktree.branch])
    // Not registered with git (predicate propagates the registration refusal).
    const unregisteredTower = Object.create(tower)
    unregisteredTower.assertWorktree = async () => {
      throw new Error(`worktree ${worktree.path} is not registered with git`)
    }
    const unregistered = await evaluateReuseEnvironment(unregisteredTower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(unregistered.valid, false)
    assert.ok(unregistered.reasons.some((reason) => /not registered with git/.test(reason)))
    // Missing checkout after git worktree remove.
    git(repo, ['worktree', 'remove', '--force', worktree.path])
    assert.equal(fs.existsSync(worktree.path), false)
    const missing = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(missing.valid, false)
    assert.ok(missing.reasons.some((reason) => /missing|does not exist/.test(reason)))
    // A junction/symlink at the recorded path is never adopted.
    const targetDir = path.join(root, 'redirect-target')
    fs.mkdirSync(targetDir)
    fs.writeFileSync(path.join(targetDir, 'foreign.txt'), 'foreign\n')
    fs.symlinkSync(targetDir, worktree.path, 'junction')
    const junction = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
    assert.equal(junction.valid, false)
    assert.ok(junction.reasons.some((reason) => /symlink or junction/.test(reason)))
    assert.equal(checkpoint.id, 'ckpt-M1-1')
  } finally {
    removeTemp(root)
  }
})

test('explicit reuse refuses missing/foreign checkout with classified resumable/remedy and no writes or wake; auto recreates at the newest valid checkpoint', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents, worktree, tip, checkpoint } = fixture
  try {
    const oldBranch = worktree.branch
    const oldPath = worktree.path
    // Poison the checkpoint list with a newer invalid entry: selection must skip
    // it and pick the newest VALID ancestor checkpoint (ckpt-M1-1).
    const stateBefore = await tower.load()
    stateBefore.missions[0].checkpoints.push({
      id: 'ckpt-M1-2', seq: 2, at: Date.now(), tip: 'f'.repeat(40), tasks: [], note: 'missing commit', source: 'explicit',
    })
    stateBefore.missions[0].checkpointSeq = 2
    fs.writeFileSync(tower.paths.state, JSON.stringify(stateBefore, null, 2))
    // Remove the recorded checkout: missing environment.
    git(repo, ['worktree', 'remove', '--force', oldPath])
    const before = await tower.load()
    // Explicit reuse: refuse, no fallback, no writes, no sendMessage, no activation.
    const explicit = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'reuse-refused' })
      .then(() => ({ ok: true }))
      .catch((error) => ({ ok: false, error }))
    assert.equal(explicit.ok, false)
    assert.equal(explicit.error.code, 'invalid-transition')
    assert.equal(explicit.error.details.reason, 'reuse-environment-invalid')
    assert.equal(explicit.error.details.resumable, true)
    assert.match(explicit.error.details.remedy, /environment:"recreate".*ckpt-M1-1|ckpt-M1-1.*context:"fresh"/)
    assert.equal(explicit.error.remedy, explicit.error.details.remedy)
    assert.equal(subagents.sendCalls.length, 0, 'invalid environment must never wake the old child')
    assert.equal(subagents.activations.length, 1)
    const unchanged = await tower.load()
    assert.equal(unchanged.revision, before.revision, 'explicit reuse refusal writes nothing')
    assert.equal(unchanged.roster.length, 1)
    assert.equal(unchanged.attempts.length, 1)
    // Auto: invalid env -> recreate from newest valid checkpoint in a NEW branch/worktree.
    subagents.setHold(true)
    const recreated = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'recreate-1' })
    assert.equal(subagents.sendCalls.length, 0, 'recreate never wakes the old child')
    assert.equal(subagents.activations.length, 2, 'recreate performs exactly one fresh startActivation')
    const activation = subagents.activations[1]
    // Our fake exposes the historical nested (list()) host contract.
    const activationRequest = activation.request ?? activation
    const newPath = recreated.worktree.path
    const newBranch = recreated.worktree.branch
    assert.equal(activation.label, 'worker-m1-2')
    assert.equal(activationRequest.cwd, newPath)
    assert.equal(activationRequest.agentPreset, 'tower-worker')
    assert.notEqual(newPath, oldPath)
    assert.notEqual(newBranch, oldBranch)
    assert.equal(newBranch, `${oldBranch}-r2`)
    assert.equal(fs.existsSync(oldPath), false, 'stale/missing old checkout is not recreated in place')
    assert.equal(headOf(newPath), tip, 'new checkout is cut at the checkpoint tip')
    assert.equal(git(newPath, ['rev-parse', '--abbrev-ref', 'HEAD']), newBranch)
    assert.ok(git(repo, ['show-ref', '--verify', `refs/heads/${newBranch}`]))
    assert.ok(git(repo, ['show-ref', '--verify', `refs/heads/${oldBranch}`]), 'old branch is left untouched')
    // Prompt: fresh worker briefing + bounded checkpoint section, no transcript copy claim.
    const prompt = activationRequest.prompt[0].text
    assert.match(prompt, /RECREATED worker environment \(environment: recreated, context: "worker:worker-m1"\)/)
    assert.match(prompt, /NO transcript was copied/)
    assert.match(prompt, /ckpt-M1-1/)
    assert.doesNotMatch(prompt, /ckpt-M1-2/, 'invalid newer checkpoint is not selected')
    assert.ok(prompt.length > 1000)
    // Roster: old row retired with previousOutcome, new row active under <target>-2.
    const stateAfter = await tower.load()
    assert.equal(stateAfter.roster.length, 2)
    const oldRow = stateAfter.roster.find((row) => row.name === 'worker-m1')
    const newRow = stateAfter.roster.find((row) => row.name === 'worker-m1-2')
    assert.equal(oldRow.state, 'retired')
    assert.equal(oldRow.agentId, 'child-1')
    assert.equal(oldRow.previousOutcome, before.roster[0].outcome ?? before.roster[0].failureReason ?? null)
    assert.equal(oldRow.outcome, 'replaced by worker-m1-2')
    assert.equal(newRow.state, 'active')
    assert.equal(newRow.agentId, 'child-2')
    assert.equal(newRow.cwd, newPath)
    assert.equal(newRow.branch, newBranch)
    assert.equal(newRow.environment, 'recreated')
    assert.equal(newRow.context, 'worker:worker-m1')
    assert.equal(newRow.checkpointId, 'ckpt-M1-1')
    assert.equal(newRow.resumeOf, before.attempts[0].attemptId)
    assert.equal(newRow.spawnTip, tip)
    assert.equal(new Set(stateAfter.roster.map((row) => row.agentId)).size, 2, 'no duplicate agentId')
    // Mission worktree now points at the new checkout; baseCommit is the checkpoint.
    assert.equal(stateAfter.missions[0].worktree.path, newPath)
    assert.equal(stateAfter.missions[0].worktree.branch, newBranch)
    assert.equal(stateAfter.missions[0].worktree.baseCommit, tip)
    assert.equal(stateAfter.missions[0].baseCommit, tip)
    // New attempt carries recreated environment, checkpoint, prior cause/resumability.
    assert.equal(stateAfter.attempts.length, 2)
    const recreatedAttempt = stateAfter.attempts[1]
    assert.equal(recreatedAttempt.state, 'started')
    assert.equal(recreatedAttempt.agentId, 'child-2')
    assert.equal(recreatedAttempt.environment, 'recreated')
    assert.equal(recreatedAttempt.context, 'worker:worker-m1')
    assert.equal(recreatedAttempt.requestId, 'recreate-1')
    assert.equal(recreatedAttempt.checkpointId, 'ckpt-M1-1')
    assert.equal(recreatedAttempt.resumeOf, before.attempts[0].attemptId)
    assert.equal(recreatedAttempt.priorCause, before.attempts[0].cause)
    assert.equal(recreatedAttempt.priorResumable, before.attempts[0].resumable)
    assert.equal(recreatedAttempt.startTip, tip)
    assert.equal(recreatedAttempt.lastTip, tip)
    // Report and open turn of the new worker.
    assert.equal(recreated.environment, 'recreated')
    assert.equal(recreated.recreated, true)
    assert.equal(recreated.resumed, false)
    assert.equal(recreated.checkpointId, 'ckpt-M1-1')
    assert.equal(recreated.replacedRosterName, 'worker-m1')
    assert.equal(recreated.agentId, 'child-2')
    assert.equal(recreated.worktree.path, newPath)
    const newTurn = stateAfter.turns.find((turn) => turn.agentId === 'child-2' && turn.closedAt === null)
    assert.ok(newTurn)
    assert.equal(newTurn.reason, 'spawn')
    assert.equal(newTurn.rosterName, 'worker-m1-2')
    assert.equal(newTurn.tip, tip)
    assert.equal(checkpoint.id, 'ckpt-M1-1')
  } finally {
    removeTemp(root)
  }
})

test('auto with invalid env and no valid checkpoint refuses cleanly (missing commit, no checkpoints) without waking or writing', async () => {
  const fixture = await stoppedWorkerFixture({ checkpointNote: null })
  const { root, repo, tower, harness, subagents, worktree } = fixture
  try {
    // Keep the checkout valid, but there is no checkpoint and no checkout defect: auto reuses; to test refusal use explicit recreate or an invalid env.
    git(repo, ['worktree', 'remove', '--force', worktree.path])
    const before = await tower.load()
    // No checkpoints at all: auto and explicit recreate refuse as no-valid-checkpoint.
    for (const environment of [undefined, 'recreate']) {
      await assert.rejects(
        () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', ...(environment ? { environment } : {}), attemptId: `no-cp-${environment ?? 'auto'}` }),
        (error) => {
          assert.equal(error.code, 'invalid-transition')
          assert.equal(error.details.reason, 'no-valid-checkpoint')
          assert.equal(error.details.resumable, false)
          assert.match(error.details.remedy, /tower_mission\(\{id:"M1",checkpoint:/)
          assert.match(error.details.remedy, /context:"fresh"/)
          return true
        },
      )
    }
    // Explicit reuse with no fallback is also a classified refusal.
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'no-cp-reuse' }),
      (error) => {
        assert.equal(error.details.reason, 'reuse-environment-invalid')
        assert.equal(error.details.resumable, false)
        assert.match(error.details.remedy, /environment:"reuse" never falls back silently/)
        return true
      },
    )
    // A checkpoint whose tip is missing from the repository is skipped, and the refusal names it.
    const withFake = structuredClone(before)
    withFake.missions[0].checkpoints = [{ id: 'ckpt-M1-1', seq: 1, at: Date.now(), tip: 'e'.repeat(40), tasks: [], note: 'ghost', source: 'explicit' }]
    withFake.missions[0].checkpointSeq = 1
    fs.writeFileSync(tower.paths.state, JSON.stringify(withFake, null, 2))
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'recreate', attemptId: 'ghost-cp' }),
      (error) => {
        assert.equal(error.details.reason, 'no-valid-checkpoint')
        assert.match(error.message, /no recorded checkpoints|no checkpoints|tip commit is missing|ckpt-M1-1|mission has no/i)
        assert.equal(error.details.resumable, false)
        return true
      },
    )
    const after = await tower.load()
    assert.equal(after.revision, withFake.revision, 'refusals write nothing')
    assert.equal(after.roster.length, 1)
    assert.equal(after.attempts.length, 1)
    assert.equal(subagents.sendCalls.length, 0)
    assert.equal(subagents.activations.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('explicit environment:"recreate" never wakes a valid old child and starts a fresh worker at the checkpoint', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents, worktree, tip } = fixture
  try {
    const before = await tower.load()
    subagents.setHold(true)
    const recreated = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'recreate', attemptId: 'force-recreate' })
    assert.equal(subagents.sendCalls.length, 0, 'explicit recreate never sends to the old child even when its checkout is valid')
    assert.equal(subagents.activations.length, 2)
    assert.equal(recreated.environment, 'recreated')
    assert.equal(recreated.checkpointId, 'ckpt-M1-1')
    assert.equal(recreated.replacedRosterName, 'worker-m1')
    assert.notEqual(recreated.name, 'worker-m1')
    assert.equal(recreated.name, 'worker-m1-2')
    assert.notEqual(recreated.worktree.path, worktree.path)
    assert.equal(recreated.worktree.branch, `${worktree.branch}-r2`)
    assert.equal(headOf(recreated.worktree.path), tip)
    assert.equal(fs.existsSync(path.join(worktree.path, 'work.txt')), true, 'old checkout is left untouched')
    const after = await tower.load()
    const oldRow = after.roster.find((row) => row.name === 'worker-m1')
    assert.equal(oldRow.state, 'retired')
    assert.equal(oldRow.previousOutcome, before.roster[0].outcome ?? before.roster[0].failureReason ?? null)
    assert.equal(after.roster.find((row) => row.name === 'worker-m1-2').state, 'active')
  } finally {
    removeTemp(root)
  }
})

test('#451 F370-10 R495: a recreated spawn refused after Host activation intent keeps its unrecorded checkout', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents, worktree } = fixture
  const controller = new AbortController()
  let pending = null
  try {
    const oldPath = worktree.path
    let markEntered = () => {}
    const entered = new Promise((resolve) => {
      markEntered = resolve
    })
    let createdPath = null
    subagents.startActivation = async (input) => {
      const request = input.request ?? input
      createdPath = request.cwd
      markEntered()
      return await new Promise((_resolve, reject) => {
        const signal = input.signal
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('activation refused')), { once: true })
      })
    }
    pending = spawn(
      harness,
      { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'recreate', attemptId: 'refused-recreate' },
      { signal: controller.signal },
    )
    await entered
    const before = await tower.load()
    const marked = before.attempts.find((entry) => entry.requestId === 'refused-recreate')
    assert.ok(marked, 'the recreated attempt is recorded before activation')
    assert.equal(marked.state, 'started')
    assert.equal(typeof marked.activationRequestedAt, 'number', 'Host activation intent is durable before startActivation answers')
    assert.ok(createdPath && createdPath !== oldPath, 'recreate provisioned a fresh checkout')
    assert.equal(fs.existsSync(createdPath), true, 'the fresh checkout exists while activation is pending')
    const createdBranch = git(createdPath, ['rev-parse', '--abbrev-ref', 'HEAD'])

    controller.abort(new Error('caller stopped while recreate activation was pending'))
    const error = await pending.catch((caught) => caught)
    assert.equal(error?.code, 'cancelled', `the refusal is a cancellation (saw ${error?.code})`)
    assert.equal(error.details?.phase, 'activate')
    assert.equal(error.details?.attemptId, marked.attemptId, 'the uncertain refusal names the preserved attempt')
    assert.match(String(error.details?.rollback?.worktree), /^kept at /, 'the new checkout is reported kept')
    assert.ok(error.details.rollback.worktree.includes(createdPath), 'the kept path is the recreated checkout')
    assert.equal(fs.existsSync(createdPath), true, 'the outer cleanup must not remove the possibly-live worker checkout')
    const registered = git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => path.resolve(line.slice('worktree '.length).trim()))
    assert.ok(
      registered.includes(path.resolve(createdPath)),
      'the recreated checkout remains registered with git',
    )
    assert.ok(git(repo, ['show-ref', '--verify', `refs/heads/${createdBranch}`]), 'the recreated branch survives for teardown inspection')
    const after = await tower.load()
    const attempt = after.attempts.find((entry) => entry.attemptId === marked.attemptId)
    assert.equal(attempt.state, 'started', 'the preserved attempt stays open, never fenced by speculative cleanup')
    assert.equal(attempt.endedAt ?? null, null)
    assert.equal(attempt.activationRequestedAt, marked.activationRequestedAt)
    assert.equal(after.missions.find((mission) => mission.id === 'M1').worktree?.path, oldPath, 'the mission still records its old checkout')
    assert.equal(fs.existsSync(oldPath), true, 'the existing worker checkout is untouched')
  } finally {
    if (!controller.signal.aborted) controller.abort(new Error('test cleanup'))
    if (pending) await pending.catch(() => {})
    removeTemp(root)
  }
})

test('a foreign checkout at the recorded path is refused and never adopted; auto recreates elsewhere and leaves the foreign repo untouched', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents, worktree, tip } = fixture
  try {
    git(repo, ['worktree', 'remove', '--force', worktree.path])
    fs.mkdirSync(worktree.path)
    git(worktree.path, ['init'])
    git(worktree.path, ['config', 'user.email', 'foreign@test'])
    git(worktree.path, ['config', 'user.name', 'Foreign'])
    fs.writeFileSync(path.join(worktree.path, 'foreign.txt'), 'foreign\n')
    git(worktree.path, ['add', '-A'])
    git(worktree.path, ['commit', '-m', 'foreign commit'])
    const foreignHead = headOf(worktree.path)
    const before = await tower.load()
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'foreign-reuse' }),
      (error) => {
        assert.equal(error.details.reason, 'reuse-environment-invalid')
        assert.ok(error.details.reasons.some((reason) => /is on |different repository|common|not a Git worktree|missing/i.test(reason)), error.details.reasons.join('; '))
        assert.equal(error.details.resumable, true)
        return true
      },
    )
    assert.equal((await tower.load()).revision, before.revision)
    subagents.setHold(true)
    const recreated = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'foreign-recreate' })
    assert.equal(subagents.sendCalls.length, 0)
    assert.equal(headOf(recreated.worktree.path), tip)
    assert.notEqual(recreated.worktree.path, worktree.path)
    // The foreign repository was never overwritten/removed.
    assert.equal(headOf(worktree.path), foreignHead)
    assert.equal(fs.readFileSync(path.join(worktree.path, 'foreign.txt'), 'utf8'), 'foreign\n')
    assert.equal(fs.existsSync(path.join(recreated.worktree.path, 'foreign.txt')), false)
  } finally {
    removeTemp(root)
  }
})

test('resume delivery failures are classified with resumable/remedy, leave the row failed (not active), close the attempt, and recovery is one explicit call', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents } = fixture
  try {
    const before = await tower.load()
    // NOT_RESUMABLE: the host refuses warm continuation; attempt closes as a crash with a recreate remedy.
    subagents.setSend(async () => {
      const error = new Error('not resumable: subagent descriptor is missing')
      error.code = 'NOT_RESUMABLE'
      throw error
    })
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'send-fail-notresumable' }),
      (error) => {
        assert.equal(error.code, 'agent-not-resumable')
        assert.equal(error.details.reason, 'not-resumable')
        assert.equal(error.details.resumable, true)
        assert.match(error.details.remedy, /environment:"recreate".*ckpt-M1-1|ckpt-M1-1.*context:"fresh"/)
        assert.match(error.message, /message was not delivered/)
        return true
      },
    )
    let state = await tower.load()
    assert.equal(state.roster.length, 1, 'failed resume does not add a new row')
    assert.equal(state.roster[0].state, 'failed', 'row must not claim active after undelivered message')
    assert.match(String(state.roster[0].outcome), /message was not delivered/)
    assert.equal(state.roster[0].resumeClaim, undefined)
    assert.equal(state.attempts.length, 2)
    const failedAttempt = state.attempts[1]
    assert.equal(failedAttempt.state, 'ended')
    assert.equal(failedAttempt.cause, 'crash')
    assert.equal(failedAttempt.resumable, true)
    assert.match(failedAttempt.remedy, /environment:"recreate".*ckpt-M1-1/)
    assert.equal(failedAttempt.priorCause, before.attempts[0].cause)
    assert.equal(failedAttempt.resumeOf, before.attempts[0].attemptId)
    assert.equal(state.turns.filter((turn) => turn.closedAt === null && turn.agentId === 'child-1').length, 0, 'no open turn claims the failed resume')
    // Quota-class failure: classified cause quota, attempt/resumable/remedy recorded, mission routed to worker-died blocker.
    subagents.setSend(async () => {
      const error = new Error('insufficient_quota: quota exceeded for provider')
      error.code = 'PROVIDER_ERROR'
      throw error
    })
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'reuse', attemptId: 'send-fail-quota' }),
      (error) => {
        assert.equal(error.details.reason, 'resume-delivery-failed')
        assert.equal(error.details.cause, 'quota')
        assert.equal(error.details.resumable, true)
        assert.match(error.details.remedy, /ckpt-M1-1/)
        return true
      },
    )
    state = await tower.load()
    assert.equal(state.roster.length, 1)
    assert.equal(state.roster[0].state, 'failed')
    assert.equal(state.attempts.length, 3)
    assert.equal(state.attempts[2].state, 'ended')
    assert.equal(state.attempts[2].cause, 'quota')
    assert.equal(state.attempts[2].resumable, true)
    assert.equal(state.attempts[2].priorCause, 'crash')
    assert.equal(state.missions[0].status, 'blocked')
    assert.ok(state.missions[0].blockers.some((line) => /worker-died/.test(line)))
    assert.equal(state.turns.filter((turn) => turn.closedAt === null && turn.agentId === 'child-1').length, 0)
    // Recovery is one explicit call with a new token; auto proves checkout valid and resumes in place.
    subagents.setSend(async () => 'message-recovered')
    subagents.setHold(true)
    const recovered = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'recover-after-quota' })
    assert.equal(subagents.activations.length, 1, 'recovery reused the valid checkout instead of starting a new child')
    assert.equal(subagents.sendCalls.length, 3)
    assert.equal(recovered.environment, 'reused')
    assert.equal(recovered.previousOutcome, state.roster[0].outcome)
    assert.equal(recovered.previousOutcome, state.attempts[2].message ?? recovered.previousOutcome)
    state = await tower.load()
    assert.equal(state.roster[0].state, 'active')
    assert.equal(state.missions[0].status, 'active')
    assert.equal(state.missions[0].blockers.length, 0)
    assert.equal(state.attempts.length, 4)
    assert.equal(state.attempts[3].priorCause, 'quota')
    assert.equal(state.attempts[3].resumable, undefined, 'new active attempt is open, not classified yet')
    assert.equal(state.attempts[3].environment, 'reused')
  } finally {
    removeTemp(root)
  }
})

test('worker context refuses a running row or unverified stop state without waking or writing', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents } = fixture
  try {
    // Terminal row stale enough that the catalog reports it running: evidence of life wins.
    subagents.setCatalog(async () => [{ id: 'child-1', activity: 'running' }])
    let before = await tower.load()
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'running-catalog' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details.reason, 'target-running')
        assert.equal(error.details.resumable, true)
        assert.match(error.details.remedy, /tower_interrupt|wait/i)
        return true
      },
    )
    let after = await tower.load()
    assert.equal(after.revision, before.revision)
    assert.equal(subagents.sendCalls.length, 0)
    assert.equal(subagents.activations.length, 1)
    // A catalog read that returns no descendants is not authoritative proof of a stop.
    subagents.setCatalog(async () => [])
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'recreate', attemptId: 'unverified-empty' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details.reason, 'stop-unverified')
        assert.equal(error.details.resumable, true)
        assert.match(error.message, /cannot prove "worker-m1" is stopped/)
        return true
      },
    )
    // An explicitly running roster row is rejected before any catalog work or claim.
    after = await tower.load()
    before = structuredClone(after)
    after.roster[0].state = 'active'
    fs.writeFileSync(tower.paths.state, JSON.stringify(after, null, 2))
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'active-row' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details.reason, 'worker-context-target-not-stopped')
        return true
      },
    )
    const finalState = await tower.load()
    assert.equal(
      finalState.revision,
      after.revision,
      `refusal wrote state; recent activity: ${fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').slice(-3).join(' | ')}`,
    )
    assert.equal(finalState.attempts.length, 1)
    assert.equal(subagents.sendCalls.length, 0)
    assert.equal(subagents.activations.length, 1)
  } finally {
    removeTemp(root)
  }
})


test('F304-1: a consumed attemptId survives ordinary attempt-ledger pruning and still refuses duplicates', async () => {
  const { root, repo } = seedRepo('dsh-tower-ctx-token-prune-')
  try {
    const subagents = fakeSubagents(['child-1', 'child-2', 'child-3'])
    const harness = makeHarness(subagents)
    const { tower } = await initAndPlan(repo, [{ title: 'Token durability', scope: ['README.md'], tasks: ['one'] }])
    const first = await spawn(harness, { repoRoot: repo, missionId: 'M1', attemptId: 'durable-token-1' })
    assert.equal(first.requestId, 'durable-token-1')
    await waitForRowSettled(tower, 'worker-m1')
    let state = await tower.load()
    const tokenAttempt = state.attempts.find((attempt) => attempt.requestId === 'durable-token-1')
    assert.ok(tokenAttempt, 'the token attempt exists before overflow')
    assert.equal(state.attempts.length, 1)
    // Fill the ordinary ledger past its 500-record cap so the oldest records are pruned on the next beginAttempt.
    const base = Date.now() + 10_000
    for (let i = 0; i < ATTEMPT_HISTORY_LIMIT; i += 1) {
      state.attempts.push({
        attemptId: 'attempt-dummy-' + i,
        missionId: 'M1',
        rosterName: 'dummy-worker',
        agentId: null,
        startedAt: base + i * 2,
        endedAt: base + i * 2 + 1,
        at: base + i * 2 + 1,
        state: 'ended',
        cause: 'report',
        code: null,
        signal: null,
        message: null,
        lastEvent: 'spawn outcome: inactive',
        checkpointId: null,
        resumable: false,
        remedy: 'review the report',
        partialOutputRef: null,
      })
    }
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    assert.ok(state.attempts.length > ATTEMPT_HISTORY_LIMIT)
    // A new token-bearing attempt triggers pruneAttempts: the original token attempt leaves state.attempts.
    await spawn(harness, { repoRoot: repo, missionId: 'M1', attemptId: 'filler-token-2' })
    await waitForRowSettled(tower, 'worker-m1-2')
    const afterFill = await tower.load()
    assert.equal(afterFill.attempts.some((attempt) => attempt.requestId === 'durable-token-1'), false, 'owning attempt was pruned from the ordinary ledger')
    assert.equal(afterFill.attempts.length, ATTEMPT_HISTORY_LIMIT, 'ordinary attempt ledger cap is still honored')
    assert.equal(afterFill.attempts.some((attempt) => attempt.requestId === 'filler-token-2'), true)
    const attemptsBefore = afterFill.attempts.length
    const revisionBefore = afterFill.revision
    const rosterBefore = afterFill.roster.map((row) => row.name)
    const activationsBefore = subagents.activations.length
    const sendsBefore = subagents.sendCalls.length
    // Retrying the original token must be a deterministic duplicate refusal with no new attempt/reservation/activation/write.
    await assert.rejects(
      () => spawn(harness, { repoRoot: repo, missionId: 'M1', attemptId: 'durable-token-1' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.equal(error.details.reason, 'duplicate-attempt-token')
        assert.equal(error.details.requestId, 'durable-token-1')
        assert.equal(error.details.attemptId, tokenAttempt.attemptId)
        assert.equal(error.details.existing.missionId, 'M1')
        assert.equal(error.details.existing.rosterName, 'worker-m1')
        assert.equal(error.details.resumable, true)
        assert.match(error.details.remedy, /Retry with a new token or omit attemptId/)
        return true
      },
    )
    const finalState = await tower.load()
    assert.equal(finalState.revision, revisionBefore, 'duplicate refusal writes nothing')
    assert.equal(finalState.attempts.length, attemptsBefore, 'no new attempt was recorded')
    assert.deepEqual(finalState.roster.map((row) => row.name), rosterBefore, 'no new roster row or replacement')
    assert.equal(subagents.activations.length, activationsBefore, 'no second activation')
    assert.equal(subagents.sendCalls.length, sendsBefore, 'no warm send either')
    assert.equal(finalState.attemptTokens.some((row) => row.requestId === 'durable-token-1' && row.attemptId === tokenAttempt.attemptId), true, 'durable token index keeps the consumed token')
    // The new additive state field validates: duplicate token rows / malformed tokens are state-corrupt.
    const { attemptTokenIndexProblem } = await import('../domain/state/attempt-provenance.js')
    const goodTokens = finalState.attemptTokens
    assert.equal(attemptTokenIndexProblem(goodTokens), null)
    assert.equal(attemptTokenIndexProblem([...goodTokens, { ...goodTokens[0] }]), `duplicate consumed attempt token ${goodTokens[0].requestId}`)
    assert.match(attemptTokenIndexProblem([{ ...goodTokens[0], requestId: 'bad token' }]) ?? '', /invalid attempt token index requestId/)
    assert.match(attemptTokenIndexProblem(/** @type {any} */ ({})) ?? '', /attemptTokens is not an array/)
  } finally {
    removeTemp(root)
  }
})

test('F304-2: checkpoint provenance and lastTip target the mission worker attempt, not a newer reviewer attempt', async () => {
  const fixture = await stoppedWorkerFixture({ tasks: ['first task', 'second task'], commit: true, checkpointNote: 'worker anchor c1' })
  const { root, repo, tower, harness, subagents, worktree } = fixture
  try {
    const c1 = fixture.tip
    let state = await tower.load()
    const workerAttemptId = state.attempts[0].attemptId
    assert.equal(state.missions[0].owner, 'worker-m1')
    assert.equal(state.attempts[0].lastTip, c1)
    // A reviewer can start once the worker completed the mission; its attempt is newer than the worker attempt.
    state.missions[0].status = 'completed'
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    const reviewer = await spawn(harness, { repoRoot: repo, missionId: 'M1', role: 'reviewer' })
    assert.equal(reviewer.role, 'reviewer')
    const reviewerRow = await waitForRowSettled(tower, 'reviewer-m1')
    assert.equal(reviewerRow.agentId, 'child-2')
    state = await tower.load()
    const workerAttemptBefore = state.attempts.find((attempt) => attempt.attemptId === workerAttemptId)
    const reviewerAttemptBefore = state.attempts.find((attempt) => attempt.rosterName === 'reviewer-m1')
    assert.ok(reviewerAttemptBefore, 'reviewer attempt was recorded')
    assert.notEqual(reviewerAttemptBefore.attemptId, workerAttemptId)
    assert.ok(Number(reviewerAttemptBefore.startedAt) >= Number(workerAttemptBefore.startedAt))
    assert.equal(workerAttemptBefore.state, 'ended')
    // The worker is woken (no new attempt record) and commits two newer tips, one captured explicitly and one by task_done.
    state.missions[0].status = 'active'
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    const sent = await callTool(harness.tools, 'tower_send', {
      repoRoot: repo, to: 'worker-m1', subject: 'continue work', body: 'continue after review', wake: true,
    })
    assert.equal(sent.deliveries[0].woke, true)
    const c2 = commitFile(worktree.path, 'work.txt', 'second after reviewer', 'worker commit after reviewer')
    const explicit = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', checkpoint: { note: 'explicit after reviewer' } })
    assert.equal(explicit.checkpoint.tip, c2)
    assert.equal(explicit.checkpoint.attemptId, workerAttemptId, 'explicit checkpoint provenance names the worker attempt')
    assert.equal(explicit.checkpoint.rosterName, 'worker-m1')
    const c3 = commitFile(worktree.path, 'work.txt', 'third task done change', 'worker task_done commit')
    const done = await callTool(harness.tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'first task' })
    assert.equal(done.mission.tasks[0].status, 'done')
    state = await tower.load()
    const checkpoints = state.missions[0].checkpoints
    assert.equal(checkpoints.length, 3)
    assert.equal(checkpoints[1].tip, c2)
    assert.equal(checkpoints[1].attemptId, workerAttemptId)
    assert.equal(checkpoints[1].rosterName, 'worker-m1')
    assert.equal(checkpoints[2].tip, c3)
    assert.equal(checkpoints[2].source, 'task_done')
    assert.equal(checkpoints[2].attemptId, workerAttemptId, 'automatic task_done checkpoint provenance names the worker attempt')
    assert.equal(checkpoints[2].rosterName, 'worker-m1')
    const workerAttempt = state.attempts.find((attempt) => attempt.attemptId === workerAttemptId)
    const reviewerAttempt = state.attempts.find((attempt) => attempt.attemptId === reviewerAttemptBefore.attemptId)
    assert.equal(recordedAttemptTip(workerAttempt), c3, 'worker recordedAttemptTip advanced to the newest captured tip')
    assert.equal(workerAttempt.lastTip, c3)
    assert.notEqual(reviewerAttempt.lastTip, c3, 'reviewer attempt lastTip was not advanced by worker checkpoints')
    assert.equal(reviewerAttempt.lastTip, reviewerAttempt.startTip)
    // Stop the woken worker and force a recreate: it must choose the newest worker checkpoint (c3), not c1.
    const stopped = await tower.recordInterrupt({ name: 'worker-m1', reason: 'stop before recreate regression' })
    assert.equal(stopped.state, 'interrupted')
    subagents.setHold(true)
    const recreated = await spawn(harness, {
      repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'recreate', attemptId: 'recreate-after-reviewer',
    })
    assert.equal(recreated.checkpointId, 'ckpt-M1-3', 'recreate selects the newest worker checkpoint captured after the reviewer ran')
    assert.equal(recreated.worktree.baseCommit, c3)
    assert.equal(headOf(recreated.worktree.path), c3, 'new checkout is cut at the newest captured worker tip')
  } finally {
    removeTemp(root)
  }
})

test('F304-3: lastTip advancement is compare-and-swap under the state lock; an older prepared capture cannot rewind a newer tip', async () => {
  const fixture = await stoppedWorkerFixture({ tasks: ['first task'], commit: true, checkpointNote: 'anchor c1' })
  const { root, repo, tower, worktree } = fixture
  try {
    const c1 = fixture.tip
    let state = await tower.load()
    const workerAttemptId = state.attempts[0].attemptId
    assert.equal(recordedAttemptTip(state.attempts[0]), c1, 'normal single capture advances lastTip to c1')
    const { prepareAutoCheckpoint, appendCheckpointToState, selectValidCheckpoint } = await import('../app/checkpoints.js')
    const commitPrepared = (prepared, note) => tower.withStateLock(async (_paths, held) => {
      const draft = await tower.load()
      const mission = draft.missions.find((entry) => entry.id === 'M1')
      const result = appendCheckpointToState(draft, mission, prepared, { note, source: 'task_done', at: Date.now() })
      draft.revision += 1
      mission.updatedAt = Date.now()
      draft.updatedAt = Date.now()
      validateState(draft, tower.paths.state)
      await tower.writeState(draft, held)
      return result
    })
    const c2 = commitFile(worktree.path, 'work.txt', 'c2 content', 'commit c2')
    const older = await prepareAutoCheckpoint(tower, 'M1')
    assert.equal(older.tip, c2)
    const c3 = commitFile(worktree.path, 'work.txt', 'c3 content', 'commit c3')
    const newer = await prepareAutoCheckpoint(tower, 'M1')
    assert.equal(newer.tip, c3)
    // Both preparations saw recordedTip c1 (lock-free). Commit the newer capture first, then the older one.
    const newerResult = await commitPrepared(newer, 'newer c3 capture')
    assert.equal(newerResult.entry.tip, c3)
    state = await tower.load()
    assert.equal(state.attempts.find((attempt) => attempt.attemptId === workerAttemptId).lastTip, c3)
    const olderResult = await commitPrepared(older, 'older stale c2 capture')
    assert.ok(olderResult.entry, 'the late capture is still recorded as a checkpoint')
    assert.equal(olderResult.entry.tip, c2)
    state = await tower.load()
    const attempt = state.attempts.find((entry) => entry.attemptId === workerAttemptId)
    assert.equal(attempt.lastTip, c3, 'older prepared capture must not rewind lastTip to c2')
    assert.equal(recordedAttemptTip(attempt), c3)
    const mission = state.missions[0]
    assert.ok(mission.checkpoints.some((entry) => entry.tip === c3))
    assert.ok(mission.checkpoints.some((entry) => entry.tip === c2))
    // Selection still prefers the most advanced valid tip (c3) even though the late c2 capture has a higher seq.
    const selection = await selectValidCheckpoint(tower, { mission, recordedTip: recordedAttemptTip(attempt) })
    assert.equal(selection.checkpoint?.tip, c3, 'selection does not regress to the late older-tip capture')
  } finally {
    removeTemp(root)
  }
})

test('N387.3: direct concurrent beginAttempt with one requestId claims only once under the state lock', async () => {
  const { root, repo } = seedRepo('dsh-tower-ctx-lock-race-')
  try {
    const { tower } = await initAndPlan(repo, [{ title: 'Lock race', scope: ['README.md'], tasks: ['one'] }])
    const towerB = await Tower.open(repo)
    const { beginAttempt } = await import('../app/attempts.js')
    const results = await Promise.allSettled([
      beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-a', requestId: 'lock-race-token', environment: 'fresh', context: 'fresh' }),
      beginAttempt(towerB, { missionId: 'M1', rosterName: 'worker-b', requestId: 'lock-race-token', environment: 'fresh', context: 'fresh' }),
    ])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'one beginAttempt wins the lock')
    assert.equal(rejected.length, 1, 'the other is refused inside the lock')
    assert.equal(rejected[0].reason.code, 'invalid-transition')
    assert.equal(rejected[0].reason.details.reason, 'duplicate-attempt-token')
    const state = await tower.load()
    assert.equal(state.attempts.filter((attempt) => attempt.requestId === 'lock-race-token').length, 1)
    assert.equal(state.attemptTokens.filter((row) => row.requestId === 'lock-race-token').length, 1)
  } finally {
    removeTemp(root)
  }
})

test('N387.1: worker context refuses a retired superseded row instead of waking it', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents } = fixture
  try {
    subagents.setHold(true)
    const recreated = await spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment: 'recreate', attemptId: 'create-replacement-row' })
    assert.equal(recreated.name, 'worker-m1-2')
    const before = await tower.load()
    assert.equal(before.roster.find((row) => row.name === 'worker-m1').state, 'retired')
    const activations = subagents.activations.length
    const sends = subagents.sendCalls.length
    for (const environment of ['reuse', 'auto']) {
      await assert.rejects(
        () => spawn(harness, { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', environment, attemptId: 'retired-target-' + environment }),
        (error) => {
          assert.equal(error.code, 'invalid-transition')
          assert.equal(error.details.reason, 'worker-context-target-retired')
          assert.match(error.details.remedy, /current owner|context:"fresh"/i)
          return true
        },
      )
    }
    const after = await tower.load()
    assert.equal(after.revision, before.revision)
    assert.equal(after.attempts.length, before.attempts.length)
    assert.equal(subagents.activations.length, activations)
    assert.equal(subagents.sendCalls.length, sends)
  } finally {
    removeTemp(root)
  }
})

test('concurrent requests with one attemptId start at most one warm resume: one sendMessage, one new attempt, deterministic duplicate refusal', async () => {
  const fixture = await stoppedWorkerFixture()
  const { root, repo, tower, harness, subagents } = fixture
  try {
    subagents.setSend(async () => {
      await sleep(60)
      return 'message-race'
    })
    subagents.setHold(true)
    const args = { repoRoot: repo, missionId: 'M1', context: 'worker:worker-m1', attemptId: 'race-token-1' }
    const results = await Promise.allSettled([spawn(harness, args), spawn(harness, args)])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    assert.equal(fulfilled.length, 1, `exactly one call may win: ${JSON.stringify(results.map((r) => r.status))}`)
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.code, 'invalid-transition')
    assert.equal(rejected[0].reason.details.reason, 'duplicate-attempt-token')
    assert.equal(subagents.sendCalls.length, 1, 'duplicate token must never send a second message')
    assert.equal(subagents.activations.length, 1)
    const state = await tower.load()
    assert.equal(state.roster.length, 1)
    assert.equal(state.roster[0].name, 'worker-m1')
    assert.equal(state.roster[0].state, 'active')
    assert.equal(state.attempts.filter((attempt) => attempt.requestId === 'race-token-1').length, 1)
    assert.equal(state.attempts.length, 2)
    assert.equal(state.turns.filter((turn) => turn.closedAt === null && turn.agentId === 'child-1').length, 1)
  } finally {
    removeTemp(root)
  }
})
