import './helpers/ptc-stub.mjs'
// #286: a catalog read is bounded, and a timed-out read is never an empty one.
//
// The defect: one parent read (`subagents.listDescendants`) validates that
// parent against its whole session log. On this repository's parent session
// (~50 MB) the read outlived a 180 s spawn pre-flight, wedged `tower_init
// op:"adopt"` with no bound at all, and left `tower_merge` reporting
// `worker-status-unknown` with no supported escape but hand-editing state.json.
//
// These tests pin the properties the fix must have, and each one hangs (or
// fails) against the unbounded implementation:
//   1. a gate-style observation reports `unavailable: observe-timeout` and
//      `timedOut` instead of waiting for a catalog that ignores its signal;
//   2. `tower_init op:"adopt"` returns within the reader deadline, keeps the
//      row unjudged and never retires it from an unreadable catalog;
//   3. a spawn pre-flight refuses `spawn-unavailable phase observe` at the
//      reader deadline instead of burning the whole configured spawn budget;
//   4. the operator escape (`retireUnreadable`) retires exactly the rows whose
//      parent could not be read, requires its confirmation, and refuses a row
//      the catalog answered for;
//   5. the watchdog is single-flight, records its last-tick counters, and the
//      doctor renders a timed-out tick as degraded.
//
// Assertions match substrings only: messages are `[tower:<code>] ` prefixed.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-observation-home-'))
process.env.DSH_HOME = home
const { apply } = await import('./helpers/legacy-registry.mjs')
const { Tower } = await import('../host/tower.js')
const { observeActivity } = await import('../host/tool-observers.js')

after(() => removeTemp(home))

const RETIRE_CONFIRM = 'RETIRE_UNREADABLE_CATALOG'
const OBSERVE_DEADLINE_MS = 20_000

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

/** A temp root containing `repo`, seeded with one commit (Tower needs a base). */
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

/** @param {string} repo @param {any} value */
function writeRepoConfig(repo, value) {
  const dir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(value, null, 2))
}

/**
 * A catalog that never answers and ignores the signal it is handed. This is the
 * Host behavior that wedged the tower: a cooperative abort never reaches the
 * read, so only a raced deadline can settle the caller.
 */
function neverAnsweringSubagents() {
  return {
    list: () => ['spawn'],
    listDescendants: () => new Promise(() => {}),
    async startActivation() {
      return {
        childId: 'child-new',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    async sendMessage() {},
    interrupt() {},
  }
}

/** A catalog whose read fails fast, with the message the test asserts on. */
function throwingSubagents(message) {
  const service = neverAnsweringSubagents()
  service.listDescendants = async () => {
    throw new Error(message)
  }
  return service
}

/** A catalog that answers with `descendants` for every parent. */
function answeringSubagents(descendants) {
  const service = neverAnsweringSubagents()
  service.listDescendants = async () => descendants
  return service
}

/** @param {{ subagents?: any, agentPresets?: any }} [options] */
function makeHarness(options = {}) {
  const services = {
    subagents: options.subagents,
    agentPresets: options.agentPresets ?? { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] },
    goals: undefined,
  }
  const tools = new Map()
  /** @type {any} */
  const ctx = {
    effect(fn) {
      const dispose = fn()
      void dispose
      return () => {}
    },
    get(name) {
      return services[name]
    },
    inject(_deps, callback) {
      callback(ctx)
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
    },
    commands: {
      register() {
        return () => {}
      },
    },
  }
  apply(ctx, {})
  withRepoRootCwd(tools)
  return { ctx, tools }
}

/** @param {Map<string, any>} tools @param {string} name @param {any} args */
function callTool(tools, name, args) {
  const definition = tools.get(name)
  assert.ok(definition, `tool ${name} is registered`)
  return definition.execute(args, { agent: { id: 'tower-agent' }, signal: undefined })
}

/**
 * Run `factory` with a hard wall clock. A test that would wedge the suite is
 * itself a failure of the property under test.
 * @param {() => Promise<any>} factory @param {number} ms
 */
async function within(factory, ms) {
  let timer
  const bound = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms (the call is unbounded)`)), ms)
  })
  try {
    return await Promise.race([factory(), bound])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Plan one mission and record one live roster row, so the catalog read is on
 * the adopt/spawn/watchdog path exactly as in the reported wedge.
 * @param {string} repo
 */
async function initPlanAndSeedLiveRow(repo) {
  const harness = makeHarness()
  await callTool(harness.tools, 'tower_init', { repoRoot: repo })
  await callTool(harness.tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Mission one', scope: ['README.md'], tasks: ['do the thing'] }],
  })
  const tower = await Tower.open(repo)
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-live',
    role: 'worker',
    agentId: 'child-live',
    parentSessionId: 'tower-agent',
  })
  return { tower }
}

/** One fake tower exposing the only method observeActivity calls. */
function observationTower(roster) {
  return { rosterView: async () => ({ roster }) }
}

/** A fake ctx whose catalog runs `read` for every parent. */
function catalogCtx(service) {
  return { get: (name) => (name === 'subagents' ? service : undefined) }
}

/** One active roster row naming `parent`. */
function liveRow(parent, agentId = 'agent-a') {
  return {
    name: 'worker-a',
    missionId: 'M1',
    parentSessionId: parent,
    state: 'active',
    agentId,
  }
}

// This test runs first in the file on purpose: the single-flight latch is
// process state, and a mounted host from an earlier test starts the real
// interval timer. Running first means no other tick can be in flight, so the
// assertion below is about this test's two passes and nothing else.
test('#286 F: the watchdog is single-flight and records a timed-out tick', async () => {
  const { root, repo } = seedRepo('dsh-tower-observation-watchdog-')
  try {
    const { watchdogPass } = await import('../host/tool-capabilities.js')
    const { observationTickStatus } = await import('../host/tool-observers.js')
    const { watchRepo, watchedRepos } = await import('../host/tool-runtime.js')
    await initPlanAndSeedLiveRow(repo)
    writeRepoConfig(repo, { spawn: { staleMs: 600_000 } })
    watchRepo(repo)
    // No `apply()` here: a mounted host starts the real interval timer.
    const ctx = catalogCtx(neverAnsweringSubagents())
    // The first pass blocks in the catalog read; the second must not start one.
    const first = watchdogPass(ctx, { repos: [repo], observeDeadlineMs: 300, deadlineMs: 5000 })
    const second = await watchdogPass(ctx, { repos: [repo], observeDeadlineMs: 300, deadlineMs: 5000 })
    assert.equal(second.skipped, 'in-flight', 'a running tick makes the next pass a recorded skip')
    const result = await first
    assert.equal(result.skipped, 'observe-timeout')
    assert.equal(result.timedOut, 1)
    assert.equal(result.parents, 1)

    const status = observationTickStatus()
    assert.equal(status.inFlight, false, 'the latch is released when the tick settles')
    assert.ok(status.last, 'the tick counters are recorded')
    assert.ok(Number.isFinite(status.last.durationMs), 'the last tick carries its duration')
    assert.equal(status.last.timedOut, 1, 'the last tick carries its timed-out parent count')
    assert.equal(status.last.skipped, 'observe-timeout')
    watchedRepos().delete(repo)
  } finally {
    removeTemp(root)
  }
})

test('#286: a gate observation reports a timed-out parent instead of hanging', async () => {
  const ctx = catalogCtx(neverAnsweringSubagents())
  const tower = observationTower([liveRow('parent-a')])
  const observed = await within(() => observeActivity(ctx, tower, { deadlineMs: 150 }), 3000)

  assert.equal(observed.timedOut, 1, 'the read is reported as timed out')
  assert.equal(observed.deadlineMs, 150)
  assert.equal(observed.parentStatus['parent-a'], 'unavailable: observe-timeout')
  assert.equal(observed.parentAuthoritative['parent-a'], false, 'a timed-out read proves nothing')
  assert.equal(observed.catalog['parent-a'].descendants, null, 'no descendant count is invented')
  assert.deepEqual(observed.activity, {}, 'no activity is invented for a parent that did not answer')
})

test('#286: tower_init op:"adopt" returns and leaves the row unjudged when the catalog never answers', async () => {
  const { root, repo } = seedRepo('dsh-tower-observation-adopt-')
  try {
    await initPlanAndSeedLiveRow(repo)
    const harness = makeHarness({ subagents: neverAnsweringSubagents() })
    const startedAt = Date.now()
    const result = await within(
      () => callTool(harness.tools, 'tower_init', { repoRoot: repo, op: 'adopt' }).catch((error) => error),
      30_000,
    )
    const elapsedMs = Date.now() - startedAt

    assert.ok(!(result instanceof Error), `adopt returns an observation instead of throwing: ${result?.message ?? ''}`)
    assert.equal(result.parentStatus['tower-agent'], 'unavailable: observe-timeout')
    assert.equal(result.counters.timedOut, 1)
    assert.equal(result.counters.parents, 1)
    assert.equal(result.counters.deadlineMs, OBSERVE_DEADLINE_MS)
    assert.equal(result.counters.empty, 0, 'a timed-out catalog is never counted as empty')
    const unjudged = result.unjudged.find((entry) => entry.name === 'worker-live')
    assert.ok(unjudged, 'the row is reported unjudged, not present or absent')
    assert.equal(unjudged.reason, 'unavailable: observe-timeout')
    assert.deepEqual(result.retired, [], 'an unreadable catalog retires nothing implicitly')
    // Slow-but-bounded, not instant: the read was allowed its deadline.
    assert.ok(elapsedMs >= 15_000, `adopt waited for the reader deadline (${elapsedMs}ms)`)
    assert.ok(elapsedMs < 30_000, `adopt returned within its bound (${elapsedMs}ms)`)
    const after = await (await Tower.open(repo)).load()
    const row = after.roster.find((entry) => entry.name === 'worker-live')
    assert.equal(row.state, 'active', 'the row is untouched by a partial catalog')
    assert.equal(row.outcome ?? null, null)
    const activity = fs.readFileSync((await Tower.open(repo)).paths.activity, 'utf8')
    assert.match(activity, /adopt: catalog: 1 parent\(s\) read with a 20000ms deadline each; 1 timed out/)
    assert.match(activity, /adopt: worktrees:/)
  } finally {
    removeTemp(root)
  }
})

test('#286: a spawn pre-flight refuses a timed-out observation at the reader deadline', async () => {
  const { root, repo } = seedRepo('dsh-tower-observation-spawn-')
  try {
    await initPlanAndSeedLiveRow(repo)
    // The configured spawn budget must be larger than the reader deadline, so
    // the refusal the test sees is the per-read timeout, not the outer bound.
    writeRepoConfig(repo, { spawn: { preflightTimeoutMs: 60_000 } })
    const harness = makeHarness({ subagents: neverAnsweringSubagents() })
    const startedAt = Date.now()
    const error = await within(
      () => callTool(harness.tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' }).catch((caught) => caught),
      30_000,
    )
    const elapsedMs = Date.now() - startedAt

    assert.ok(error instanceof Error, 'the pre-flight rejects instead of hanging')
    assert.match(String(error.message), /spawn-unavailable/)
    assert.equal(error.details?.phase, 'observe')
    assert.equal(error.details?.reason, 'observe-timeout')
    assert.equal(error.details?.observation?.timedOut, 1)
    // #316: the read is bounded by the pre-flight budget it belongs to. With a
    // 60000 ms budget the share is the reader's 20000 ms per-parent window, so
    // the refusal names the 60000 ms budget and the 20000 ms window it gave the
    // read, and the next action names the knob that raises it.
    assert.match(
      String(error.message),
      /did not finish inside the spawn preflight budget \(spawn\.preflightTimeoutMs = 60000ms\)/,
    )
    assert.match(String(error.message), /was bounded to 20000ms/)
    assert.match(String(error.message), /stays unproven rather than stopped/)
    assert.match(String(error.message), /retireUnreadable/)
    assert.match(String(error.message), /raise spawn\.preflightTimeoutMs so one full catalog read fits/)
    assert.ok(elapsedMs >= 15_000, `the pre-flight waited for the reader deadline (${elapsedMs}ms)`)
    assert.ok(elapsedMs < 30_000, `the pre-flight returned within its bound (${elapsedMs}ms)`)
    const after = await (await Tower.open(repo)).load()
    assert.equal(after.roster.filter((row) => row.name === 'worker-live').length, 1, 'no second roster row is written')
  } finally {
    removeTemp(root)
  }
})

test('#286 D: retireUnreadable retires the row through the registered tower_init tool', async () => {
  const { root, repo } = seedRepo('dsh-tower-observation-retire-')
  try {
    await initPlanAndSeedLiveRow(repo)
    // Through the registered tool, not the app layer: the declared InitInput
    // and the runtime's undeclared-argument refusal are part of the property.
    const harness = makeHarness({ subagents: throwingSubagents('catalog unreachable') })
    const result = await callTool(harness.tools, 'tower_init', {
      repoRoot: repo,
      op: 'adopt',
      retireUnreadable: true,
      confirm: RETIRE_CONFIRM,
    })

    assert.equal(result.retireUnreadable.requested, true)
    assert.equal(result.retireUnreadable.confirm, RETIRE_CONFIRM)
    assert.equal(result.counters.parents, 1)
    assert.deepEqual(result.retireUnreadable.retired.map((entry) => entry.name), ['worker-live'])
    assert.equal(result.retireUnreadable.retired[0].parent, 'tower-agent')
    assert.match(result.retireUnreadable.retired[0].reason, /catalog unreachable/)
    assert.equal(result.parentStatus['tower-agent'], 'unavailable: catalog unreachable')

    const tower = await Tower.open(repo)
    const state = await tower.load()
    const row = state.roster.find((entry) => entry.name === 'worker-live')
    assert.equal(row.state, 'retired')
    assert.equal(row.retiredBy, 'tower')
    assert.ok(Number.isFinite(row.retiredAt), 'the retirement timestamp is recorded')
    assert.ok(Number.isFinite(row.outcomeAt), 'the outcome timestamp is recorded')
    assert.match(row.outcome, /parent tower-agent/)
    assert.match(row.outcome, /catalog unreachable/)
    const activity = fs.readFileSync(tower.paths.activity, 'utf8')
    assert.match(activity, /retired worker-live \(parent tower-agent: unavailable: catalog unreachable\)/)
    assert.match(activity, new RegExp(`operator confirmation ${RETIRE_CONFIRM}`))
  } finally {
    removeTemp(root)
  }
})

test('#286 D: retireUnreadable refuses without the operator confirmation', async () => {
  const { root, repo } = seedRepo('dsh-tower-observation-confirm-')
  try {
    await initPlanAndSeedLiveRow(repo)
    const harness = makeHarness({ subagents: throwingSubagents('catalog unreachable') })
    const error = await callTool(harness.tools, 'tower_init', {
      repoRoot: repo,
      op: 'adopt',
      retireUnreadable: true,
    }).catch((caught) => caught)

    assert.ok(error instanceof Error)
    assert.equal(error.code, 'invalid-argument')
    assert.match(String(error.message), /requires confirm:"RETIRE_UNREADABLE_CATALOG"/)
    const row = (await (await Tower.open(repo)).load()).roster.find((entry) => entry.name === 'worker-live')
    assert.equal(row.state, 'active', 'a refused action writes nothing')
    assert.equal(row.outcome ?? null, null)
  } finally {
    removeTemp(root)
  }
})

test('#286 D: retireUnreadable refuses a row the catalog answered for', async () => {
  const { root, repo } = seedRepo('dsh-tower-observation-refuse-')
  try {
    await initPlanAndSeedLiveRow(repo)
    // The snake_case spelling is declared on InitInput too (both spellings are
    // accepted); the answer for this parent still forbids the retirement.
    const harness = makeHarness({ subagents: answeringSubagents([{ id: 'other-child', activity: 'running' }]) })
    const error = await callTool(harness.tools, 'tower_init', {
      repoRoot: repo,
      op: 'adopt',
      retire_unreadable: 'worker-live',
      confirm: RETIRE_CONFIRM,
    }).catch((caught) => caught)

    assert.ok(error instanceof Error)
    assert.equal(error.code, 'invalid-transition')
    assert.match(String(error.message), /the catalog answered for parent tower-agent/)
    const row = (await (await Tower.open(repo)).load()).roster.find((entry) => entry.name === 'worker-live')
    assert.equal(row.state, 'active', 'the operator escape never takes a judgeable row')
    assert.equal(row.outcome ?? null, null)
  } finally {
    removeTemp(root)
  }
})

test('#286 F: the doctor renders a timed-out tick as degraded, never healthy', async () => {
  const { observationTickCheck } = await import('../host/tool-observers.js')
  const timedOut = observationTickCheck({
    inFlight: false,
    last: { at: Date.now(), durationMs: 180123, parents: 3, timedOut: 1, repos: 1, skipped: 'observe-timeout', failed: 0 },
  })
  assert.equal(timedOut.id, 'observation')
  assert.equal(timedOut.status, 'warn', 'a timed-out tick is degraded')
  assert.match(timedOut.detail, /180123ms/)
  assert.match(timedOut.detail, /3 parent catalog\(s\)/)
  assert.match(timedOut.detail, /1 timed out/)
  assert.match(timedOut.detail, /confirmed no absence/)
  assert.match(String(timedOut.action), /retireUnreadable/)

  const healthy = observationTickCheck({
    inFlight: false,
    last: { at: Date.now(), durationMs: 42, parents: 2, timedOut: 0, repos: 1, skipped: 'ok', failed: 0 },
  })
  assert.equal(healthy.status, 'pass')
  // A healthy tick's `skipped:'ok'` is not a skip: the doctor renders no skip
  // line for it (#F163 N250.6), so "skipped: ok" can never read as a problem.
  assert.doesNotMatch(healthy.detail, /skipped/)
  assert.equal(observationTickCheck({ inFlight: false, last: null }).status, 'pass', 'no tick is not a failure')
})
