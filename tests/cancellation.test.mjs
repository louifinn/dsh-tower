import './helpers/ptc-stub.mjs'
// #245/#246: a started Tower call is cancellable, and every shipped tool
// declares an outer deadline the Host policy can enforce.
//
// #245: `exec.signal` is threaded into the blocking phases that can outlive a
// turn — the spawn queue wait, the catalog read and the state/git lock wait. A
// cancelled call stops there, names the tool and the phase it was in, and never
// mutates state afterwards. #246: each tool carries `ToolDefinition.timeoutMs`
// above the internal budget it wraps, so a mounted timeout policy can report
// `TOOL_TIMEOUT` instead of the call outliving the turn.
//
// Assertions match substrings only: messages are `[tower:<code>] ` prefixed.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

// index.js reads the mode store at import time; isolate it before the import.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancellation-home-'))
process.env.DSH_HOME = home
after(() => removeTemp(home))

const { enqueueSpawn, spawnQueueView } = await import('../host/tool-runtime.js')
const { interruptRosterAgent, runMissionDiscovery } = await import('../host/tool-observers.js')
const { withCallContext, withLock, withGitLock, pathsFor, ensureDir } = await import('../adapters/store.js')
const { acquireLock } = await import('../adapters/lock.js')
const {
  DEADLINE_CEILING_CONFIG,
  OBSERVATION_DEADLINE_MS,
  STATE_LOCK_BUDGET_MS,
  TOOL_DEADLINE_MAXIMUMS,
  TOOL_DEADLINE_RULES,
  TOOL_DEADLINE_SLACK_MS,
  deadlineFor,
  declareToolDeadline,
} = await import('../host/tool-deadline.js')
const { GIT_LOCK_MARGIN_MS } = await import('../domain/lockBudget.js')
const { readDiscoveryConfig, runDiscovery } = await import('../adapters/tests.js')
const { loadShippedToolSurface } = await import('../scripts/lib/tool-surface.mjs')
const { registerComponent, __testResetComponentRegistry } = await import('../host/capability-registry.js')
const { Tower } = await import('../host/tower.js')
const { TowerToolError } = await import('../domain/errors.js')
const { registerMergeTool } = await import('../tools/merge.js')
const { provisionRefusalSafe } = await import('../app/spawn-support.js')
const { shapeFor } = await import('../domain/shapes/index.js')
const { MERGE_WINDOW_CEILING_MS } = await import('../app/merge.js')
const { git: towerGit } = await import('../adapters/git.js')

/** Sleep for a few milliseconds so a poll loop gets a chance to run. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A cancelled call must settle at abort time, not when its long budget expires.
 * Racing it against a short clock turns that contract into a failure instead of
 * a hung test: the pre-#245 code ignored `exec.signal` and waited out the budget.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} what
 * @returns {Promise<T>}
 */
async function bounded(promise, ms, what) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${what} did not settle within ${ms}ms; a cancelled call must return when the signal aborts`))
        }, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// --- #246: declared deadlines -------------------------------------------------

/**
 * The gate the surface walk enforces: every registered tool declares a positive
 * finite `timeoutMs` that is strictly above the internal budget it wraps.
 * @param {Map<string, any>} definitions
 * @param {string[]} names
 */
function assertEveryToolDeclaresDeadline(definitions, names) {
  for (const name of names) {
    const definition = definitions.get(name)
    assert.ok(definition, `${name}: the tool is registered`)
    // No config means the declaration: the ceiling over every accepted value.
    const rule = deadlineFor(name)
    assert.ok(rule, `${name}: the deadline table covers the tool`)
    assert.equal(typeof definition.timeoutMs, 'number', `${name}: the ToolDefinition declares timeoutMs`)
    assert.ok(
      Number.isFinite(definition.timeoutMs) && definition.timeoutMs > 0,
      `${name}: timeoutMs is a positive finite number (saw ${definition.timeoutMs})`,
    )
    assert.equal(definition.timeoutMs, rule.timeoutMs, `${name}: the declared value is the table value`)
    assert.ok(
      definition.timeoutMs > rule.budgetMs,
      `${name}: the outer deadline ${definition.timeoutMs}ms exceeds the wrapped budget ${rule.budgetMs}ms`,
    )
  }
}

test('#246: every shipped tool declares an outer deadline above its internal budget', () => {
  const surface = loadShippedToolSurface()
  try {
    // No omissions and no extra rules: the shell of the gate is exact.
    assert.deepEqual(
      [...surface.names].sort(),
      Object.keys(TOOL_DEADLINE_RULES).sort(),
      'the deadline table covers exactly the shipped surface',
    )
    assert.equal(surface.names.length, 22, 'the shipped surface is the 22 tools after ADR 0025 removed tower_wait')
    assert.equal(surface.definitions.has('tower_wait'), false, 'tower_wait is not registered and owns no deadline rule')
    assertEveryToolDeclaresDeadline(surface.definitions, surface.names)

    // The wrappers that own a documented budget stay below their declared bound.
    assert.ok(surface.definitions.get('tower_merge').timeoutMs > 900000, 'merge outlives merge.timeoutMs')
    assert.ok(surface.definitions.get('tower_test').timeoutMs > 60000, 'test outlives tests.timeoutMs')
    assert.ok(surface.definitions.get('tower_spawn').timeoutMs > 180000, 'spawn outlives spawn.preflightTimeoutMs')
  } finally {
    surface.dispose()
  }
})

test('#246: one tool left undeclared reddens the surface walk', () => {
  const surface = loadShippedToolSurface()
  try {
    const broken = new Map(surface.definitions)
    const victim = broken.get('tower_merge')
    const undeclared = { ...victim }
    delete undeclared.timeoutMs
    broken.set('tower_merge', undeclared)
    // The same walk the green test uses must reject a missing declaration, so
    // the gate cannot pass by iterating nothing.
    assert.throws(
      () => assertEveryToolDeclaresDeadline(broken, surface.names),
      /tower_merge: the ToolDefinition declares timeoutMs/,
    )
  } finally {
    surface.dispose()
  }
})

/**
 * A stand-in for the Host timeout policy #246 exists for: it reads the declared
 * `ToolDefinition.timeoutMs` and rejects a call that outruns it with the Host's
 * `TOOL_TIMEOUT` code. This DSH does not mount that policy, so the test proves
 * the contract the declaration is for.
 * @param {any} definition
 */
function mountTimeoutPolicy(definition) {
  const limit = definition.timeoutMs
  return {
    name: definition.name,
    timeoutMs: limit,
    execute(args) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new Error(`tool ${definition.name} exceeded its declared timeout of ${limit}ms`)
          error.code = 'TOOL_TIMEOUT'
          reject(error)
        }, limit)
        Promise.resolve()
          .then(() => definition.execute(args))
          .then(
            (value) => {
              clearTimeout(timer)
              resolve(value)
            },
            (error) => {
              clearTimeout(timer)
              reject(error)
            },
          )
      })
    },
  }
}

test('#246: a declared deadline surfaces TOOL_TIMEOUT instead of outliving the turn', async () => {
  // `declareToolDeadline` is what `define()` and `tower_mode` apply, so the
  // policy sees the same number the table specifies for a real tool.
  const declared = declareToolDeadline({ name: 'tower_merge', execute: () => new Promise(() => {}) }, {})
  assert.equal(declared.timeoutMs, deadlineFor('tower_merge', {}).timeoutMs, 'the declared value comes from the table')

  // A synthetic 25ms declaration keeps the test fast; the policy code path is
  // the same one a real 660000ms declaration would take.
  const probe = mountTimeoutPolicy({ name: 'tower_probe', timeoutMs: 25, execute: () => new Promise(() => {}) })
  await assert.rejects(probe.execute({}), (error) => {
    assert.equal(error.code, 'TOOL_TIMEOUT', 'the policy reports the Host timeout code')
    assert.match(String(error.message), /exceeded its declared timeout of 25ms/)
    return true
  })
})

test('#246 R233 F5: a declaration is a ceiling over every accepted config and per-call value', () => {
  // The declaration is computed, not re-documented: a lower repository config
  // produces a smaller budget, while the registered value stays the ceiling
  // because the Host snapshots it before any repository is resolved.
  // #246 R234 P2-2: a merge budget is the wait behind a holder (one window plus
  // the holder's two state-lock waits and the git-lock margin), then this
  // merge's own two windows and its two state-lock waits.
  const stateLock = STATE_LOCK_BUDGET_MS
  const slack = TOOL_DEADLINE_SLACK_MS
  const lowMerge = deadlineFor('tower_merge', { merge: { timeoutMs: 60000 } })
  const highMerge = deadlineFor('tower_merge', { merge: { timeoutMs: 1800000 } })
  assert.equal(lowMerge.budgetMs, 2 * 60000 + 4 * stateLock + GIT_LOCK_MARGIN_MS, 'config changes the budget')
  assert.equal(highMerge.budgetMs, 2 * 1800000 + 4 * stateLock + GIT_LOCK_MARGIN_MS)
  assert.equal(highMerge.timeoutMs, highMerge.budgetMs + slack, 'the outer timeout is the budget plus the slack')
  assert.ok(lowMerge.timeoutMs < highMerge.timeoutMs, 'a non-default config changes the declared value')

  // The registered declaration covers every value a repository or caller may
  // use: spawn/tests have schema maxima, merge is clamped to the documented cap.
  const testsCeiling = TOOL_DEADLINE_MAXIMUMS.testsTimeoutMs
  const preflightCeiling = TOOL_DEADLINE_MAXIMUMS.spawnPreflightMs
  const mergeWindow = TOOL_DEADLINE_MAXIMUMS.mergeWindowMs
  const surface = loadShippedToolSurface()
  try {
    assert.equal(DEADLINE_CEILING_CONFIG.merge.timeoutMs, MERGE_WINDOW_CEILING_MS, 'the ceiling and the merge clamp agree')
    assert.equal(
      surface.definitions.get('tower_spawn').timeoutMs,
      testsCeiling + preflightCeiling + slack,
      'a spawn covers a full discovery run plus its pre-flight window',
    )
    assert.equal(
      surface.definitions.get('tower_test').timeoutMs,
      testsCeiling + stateLock + slack,
      'a test run covers discovery plus the receipt write under the state lock',
    )
    assert.equal(
      surface.definitions.get('tower_complete').timeoutMs,
      testsCeiling + 2 * stateLock + slack,
      'a completion covers discovery plus the receipt and completion state-lock waits',
    )
    assert.equal(
      surface.definitions.get('tower_merge').timeoutMs,
      2 * mergeWindow + 4 * stateLock + GIT_LOCK_MARGIN_MS + slack,
      'the merge declaration outlasts the mutex wait, two maximum windows and four lock waits',
    )
    assert.equal(
      surface.definitions.get('tower_verify').timeoutMs,
      10 * (600000 + 60000) + slack,
      'each check budget includes its receipt write under the state lock (N233.2)',
    )
    // #301: the preflight view owns a 60000ms budget and answers partial there,
    // so its declaration only needs 30000ms of slack — still below the Host limit.
    assert.equal(surface.definitions.get('tower_inspect').timeoutMs, 90000, 'preflight declares 90000ms')
    assert.ok(surface.definitions.get('tower_inspect').timeoutMs < 120000, 'the declaration stays below the Host call limit')
    for (const [name, definition] of surface.definitions) {
      const ceiling = deadlineFor(name)
      assert.equal(definition.timeoutMs, ceiling.timeoutMs, `${name}: registered value is the ceiling`)
      // The largest accepted config can never outrun its declaration.
      const ruleSlack = TOOL_DEADLINE_RULES[name]?.slackMs ?? slack
      assert.ok(ceiling.budgetMs + ruleSlack === definition.timeoutMs, `${name}: the declaration is the budget plus its slack`)
      for (const facts of [
        deadlineFor(name, { spawn: { preflightTimeoutMs: 600000, maxLiveWorkers: 64 }, tests: { timeoutMs: 1800000 }, merge: { timeoutMs: 1800000 } }),
        deadlineFor(name, { spawn: { preflightTimeoutMs: 1000, maxLiveWorkers: 1 }, tests: { timeoutMs: 1000 }, merge: { timeoutMs: 1000 } }),
      ]) {
        if (!facts) continue
        assert.ok(facts.timeoutMs <= definition.timeoutMs + 1, `${name}: every accepted config fits the declaration`)
      }
    }
  } finally {
    surface.dispose()
  }
})

test('#246 R234 P2-2: every declaration counts the lock waits its path can enter', () => {
  // Each part is named here from the same exported constants the table uses;
  // no declaration total is typed twice. A path may wait behind another lock
  // holder while it already holds one, so the holder's own in-mutex waits are
  // part of the waiter's budget.
  const S = STATE_LOCK_BUDGET_MS
  const W = TOOL_DEADLINE_MAXIMUMS.mergeWindowMs
  const holder = W + 2 * S + GIT_LOCK_MARGIN_MS
  // #286 Task E: `tower_init`'s adopt path also reads one parent catalog per
  // distinct parent, each raced against the reader's observation deadline. The
  // declared parent count is the live-roster ceiling (`spawn.maxLiveWorkers`),
  // and the reads are counted serially, so an adoption at that ceiling is inside
  // the declaration even though the reader runs four at a time. Adopt reads
  // every roster row's parent (retired rows included), so a roster wider than the ceiling can
  // outlast the declaration; the per-parent deadline still bounds each read.
  const observed = TOOL_DEADLINE_MAXIMUMS.liveWorkers * OBSERVATION_DEADLINE_MS
  const parts = {
    tower_complete: TOOL_DEADLINE_MAXIMUMS.testsTimeoutMs + 2 * S,
    tower_test: TOOL_DEADLINE_MAXIMUMS.testsTimeoutMs + S,
    tower_spawn: TOOL_DEADLINE_MAXIMUMS.testsTimeoutMs + TOOL_DEADLINE_MAXIMUMS.spawnPreflightMs,
    tower_init: 2 * holder + S + observed,
    tower_rebase: holder + 3 * S,
    tower_review: 2 * holder + 2 * S,
    tower_teardown: 2 * holder + 3 * S,
    tower_merge: holder + W + 2 * S,
  }
  for (const [name, sum] of Object.entries(parts)) {
    const facts = deadlineFor(name)
    assert.ok(facts.budgetMs >= sum, `${name}: the budget ${facts.budgetMs}ms covers its lock waits (${sum}ms)`)
    assert.equal(facts.timeoutMs, facts.budgetMs + TOOL_DEADLINE_SLACK_MS, `${name}: the slack is on top`)
  }
  // A path may enter the git mutex more than once, and each entry can wait
  // behind a merge holder that itself waits for two state locks.
  assert.ok(deadlineFor('tower_init').budgetMs >= 2 * holder, 'init covers its act and restore mutex sections')
  assert.ok(deadlineFor('tower_teardown').budgetMs >= 2 * holder, 'teardown covers both checkout-removal sections')
  assert.ok(deadlineFor('tower_merge').budgetMs >= holder + W, 'a merge outlasts a holder plus its own window')
})

test('#246 R234 P2-1: one discovery run shares tests.timeoutMs across its commands', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-discovery-budget-'))
  const worktreePath = path.join(root, 'worktree')
  fs.mkdirSync(worktreePath)
  const config = readDiscoveryConfig(
    JSON.stringify({
      tower: {
        testDiscovery: {
          version: 1,
          commands: [
            { id: 'first', command: 'ignored', format: 'node-tap', minCount: 0 },
            { id: 'second', command: 'ignored', format: 'node-tap', minCount: 0 },
          ],
        },
      },
    }),
  )
  const seen = []
  try {
    const receipt = await runDiscovery({
      worktreePath,
      diagnosticsDir: path.join(root, 'diagnostics'),
      timeoutMs: 150,
      maxBytes: 4096,
      config,
      runner: async (payload) => {
        seen.push(payload.timeoutMs)
        fs.writeFileSync(payload.stdoutPath, 'TAP version 13\nok 1 - a\n1..1\n')
        fs.writeFileSync(payload.stderrPath, '')
        // Spend more than the whole run budget in the first command.
        await sleep(400)
        return { exitCode: 0, signal: null, timedOut: false, overflow: false, spawnError: null, durationMs: 400 }
      },
    })
    assert.deepEqual(seen, [150], 'the first command receives the configured run budget verbatim')
    assert.equal(receipt.commands.length, 2, 'the later command is recorded, not silently skipped')
    assert.equal(receipt.commands[1].ok, false)
    assert.match(receipt.commands[1].error, /run budget was spent/, 'the receipt names the spent run budget')
    assert.equal(receipt.ok, false, 'a run with unstarted commands never passes admission')
  } finally {
    removeTemp(root)
  }
})

// --- #245: cancellation -------------------------------------------------------

test('#245 R233 F1: aborting one git command kills the child and reports cancelled, not timedOut', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-git-cancel-'))
  git(root, ['init', '-q'])
  try {
    const controller = new AbortController()
    const started = Date.now()
    // A git alias that sleeps 30s: the abort must kill the child tree instead
    // of waiting out the 60000ms budget.
    const pending = towerGit(root, ['-c', 'alias.tower-sleep=!sleep 30', 'tower-sleep'], {
      timeoutMs: 60000,
      signal: controller.signal,
    }).catch((caught) => caught)
    setTimeout(() => controller.abort(new Error('the caller left while git slept')), 150)
    const error = await bounded(pending, 8000, 'the aborted git child')
    assert.ok(error instanceof Error, 'an aborted git command rejects instead of hanging')
    assert.equal(error.name, 'GitError')
    assert.equal(error.cancelled, true, 'the error is a cancellation, not a failure')
    assert.equal(error.timedOut, false, 'a cancelled child is never reported as a timeout')
    assert.ok(Date.now() - started < 8000, 'the abort settles promptly, not at the 60000ms budget')
  } finally {
    removeTemp(root)
  }
})

test('#245 R234 P2-3: a tool blocked on a lock is cancelled through the ambient call signal', async () => {
  // The signal is threaded once, by the tool wrapper, not by every app call
  // site: tower_init takes its git mutex with no signal in its own handler.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-cancel-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init', '-q'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'seed'])
  const opened = await Tower.open(repo)
  /** @type {any} */
  let holder = null
  const surface = loadShippedToolSurface()
  try {
    fs.mkdirSync(path.dirname(opened.paths.gitLock), { recursive: true })
    holder = await acquireLock(opened.paths.gitLock, { timeoutMs: 1000, pollMs: 10 })
    assert.ok(holder, 'the test holds the git mutex the tool will wait for')
    const definition = surface.definitions.get('tower_init')
    assert.ok(definition, 'tower_init is registered')
    const controller = new AbortController()
    const pending = definition.execute({}, { signal: controller.signal, agent: { id: 'tower-agent', session: { header: { cwd: repo } } } })
    setTimeout(() => controller.abort(new Error('the caller left while init waited for the git mutex')), 50)
    const error = await bounded(pending.catch((caught) => caught), 5000, 'the cancelled tower_init')
    assert.ok(error instanceof Error, 'the abort rejects the tool call instead of leaving it queued')
    assert.equal(error.code, 'cancelled', `the wait is the catalogue code (saw ${error.code}: ${error.message})`)
    assert.equal(error.details?.cancelled, true)
    assert.equal(error.details?.tool, 'tower_init')
    assert.equal(error.details?.phase, 'init', 'the phase names where the call stopped')
    assert.equal(fs.existsSync(opened.paths.state), false, 'the cancelled init took no lock and wrote no state')
  } finally {
    surface.dispose()
    if (holder) await holder.release()
    removeTemp(root)
  }
})

test('#245 R234 P2-3: a call that begins after the abort is refused before it writes', async () => {
  const surface = loadShippedToolSurface()
  try {
    const definition = surface.definitions.get('tower_batch')
    assert.ok(definition, 'tower_batch is registered')
    const controller = new AbortController()
    controller.abort(new Error('the turn ended before the call started'))
    const error = await definition.execute({}, { signal: controller.signal, agent: { id: 'tower-agent' } }).catch((caught) => caught)
    assert.equal(error.code, 'cancelled', `the entry refusal is the catalogue code (saw ${error.code})`)
    assert.equal(error.details?.tool, 'tower_batch')
    assert.equal(error.details?.phase, 'entry', 'the phase names the entry, before any lock or write')
  } finally {
    surface.dispose()
  }
})

test('#245 R234 P2-3: a rollback can take the state lock after the caller aborted', async () => {
  // A cancelled call still has to release what it wrote before the abort. Its
  // cleanup marks the call context, so that rollback's own lock wait is not
  // cancelled; every other wait in the call keeps the signal.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cleanup-lock-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init', '-q'])
  const opened = await Tower.open(repo)
  fs.mkdirSync(path.dirname(opened.paths.lock), { recursive: true })
  const controller = new AbortController()
  controller.abort(new Error('the caller left'))
  opened.paths.cancellationSuppressed = true
  try {
    const ran = await withCallContext({ signal: controller.signal }, () =>
      withLock(opened.paths, async () => 'released', { timeoutMs: 1000, pollMs: 10 }))
    assert.equal(ran, 'released', 'the cleanup path acquired the lock and ran')
  } finally {
    delete opened.paths.cancellationSuppressed
    removeTemp(root)
  }
})

test('#245: a spawn queue wait rejects as cancelled and leaves the queue clean', async () => {
  const key = 'dsh-tower-cancellation-queue'
  /** @type {(value?: any) => void} */
  let release = () => {}
  const blocker = enqueueSpawn(key, () => new Promise((resolve) => {
    release = resolve
  }), { timeoutMs: 60000 })
  const controller = new AbortController()
  const startedAt = Date.now()
  const pending = enqueueSpawn(key, async () => 'never runs', { timeoutMs: 60000, signal: controller.signal })
  // Give the waiter a moment to enqueue, then cancel it like a finished turn.
  setTimeout(() => controller.abort(new Error('the caller left while queued')), 40)
  const error = await bounded(pending.catch((caught) => caught), 5000, 'the queued spawn call')
  assert.ok(error instanceof Error, 'a cancelled queue wait rejects instead of hanging')
  assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
  assert.equal(error.details?.cancelled, true, 'details marks the cancellation')
  assert.equal(error.details?.tool, 'tower_spawn', 'details names the tool')
  assert.equal(error.details?.phase, 'queue', 'details names the phase the call was in')
  assert.equal(error.details?.depth, 2, 'details reports the queue depth it saw')
  assert.ok(Number.isFinite(error.details?.waitedMs) && error.details.waitedMs >= 20, 'details reports the wait')
  assert.ok(Date.now() - startedAt < 5000, 'the cancellation is immediate, not the 60000ms deadline')
  assert.match(String(error.message), /cancelled in phase queue/)
  // The abandoned waiter releases its slot: the holder completes and the queue drains.
  release('done')
  await blocker.catch(() => {})
  await sleep(20)
  assert.deepEqual(spawnQueueView(key), { depth: 0, oldestWaitMs: 0 }, 'the queue drains after a cancelled waiter')
})

test('#245: an aborted catalog read stops tower_interrupt before it writes', async () => {
  const interrupted = []
  const recorded = []
  const activity = []
  const subagents = {
    list: () => ['spawn'],
    async listDescendants(_parent, signal) {
      return await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
      })
    },
    interrupt(agentId) {
      interrupted.push(agentId)
    },
  }
  const tower = {
    async rosterView() {
      return {
        roster: [
          { agentId: 'child-1', name: 'worker-1', parentSessionId: 'parent-1', missionId: 'M1', state: 'running' },
        ],
      }
    },
    // #319: the request row is the evidence a call reached the tool, and it is
    // written before the catalog read it may not survive.
    async appendActivity(row) {
      activity.push(row)
    },
    async recordInterrupt(input) {
      recorded.push(input)
      return input
    },
  }
  const ctx = { get: (name) => (name === 'subagents' ? subagents : undefined) }
  const controller = new AbortController()
  const pending = interruptRosterAgent(ctx, tower, { agent: { id: 'tower-agent' }, signal: controller.signal }, { to: 'worker-1' })
  setTimeout(() => controller.abort(new Error('the caller left during the catalog read')), 40)
  const error = await bounded(pending.catch((caught) => caught), 5000, 'the catalog read')
  assert.ok(error instanceof Error, 'a cancelled catalog read rejects instead of hanging')
  assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
  assert.equal(error.details?.cancelled, true, 'details marks the cancellation')
  assert.equal(error.details?.tool, 'tower_interrupt', 'details names the tool')
  assert.equal(error.details?.phase, 'catalog', 'details names the catalog phase')
  assert.deepEqual(interrupted, [], 'no agent was interrupted')
  assert.deepEqual(recorded, [], 'no interrupt was recorded after the cancelled read')
  // #319: the request was written before the wait, so a caller that left during
  // the catalog read still left one honest row behind — and only one.
  assert.equal(activity.length, 1, 'exactly one interrupt.requested row was written')
  assert.equal(activity[0].type, 'interrupt.requested')
  assert.equal(activity[0].name, 'worker-1')
  assert.equal(activity[0].actor, 'tower-agent')
})

test('#245: a cancelled state-lock wait takes no lock and writes nothing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancellation-lock-'))
  const paths = pathsFor(path.join(root, '.git'))
  await ensureDir(paths.dir)
  const holder = await acquireLock(paths.lock, { timeoutMs: 1000, pollMs: 10 })
  try {
    const controller = new AbortController()
    let ran = false
    const pending = withLock(paths, async () => {
      ran = true
    }, { timeoutMs: 60000, pollMs: 10, signal: controller.signal, tool: 'tower_batch', phase: 'state-lock' })
    setTimeout(() => controller.abort(new Error('the caller left while waiting for the lock')), 40)
    const error = await bounded(pending.catch((caught) => caught), 5000, 'the state-lock wait')
    assert.ok(error instanceof Error, 'a cancelled lock wait rejects instead of waiting out its budget')
    assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
    assert.equal(error.details?.cancelled, true, 'details marks the cancellation')
    assert.equal(error.details?.tool, 'tower_batch', 'details names the tool')
    assert.equal(error.details?.phase, 'state-lock', 'details names the lock phase')
    assert.equal(typeof error.details?.elapsedMs, 'number', 'details reports the elapsed time')
    assert.equal(ran, false, 'the locked critical section never ran')
  } finally {
    await holder.release()
    removeTemp(root)
  }
})

test('#245: a cancelled git-mutex wait reports the tool and the git phase', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancellation-gitlock-'))
  const paths = pathsFor(path.join(root, '.git'))
  await ensureDir(paths.dir)
  const holder = await acquireLock(paths.gitLock, { timeoutMs: 1000, pollMs: 10 })
  try {
    const controller = new AbortController()
    let ran = false
    const pending = withGitLock(paths, async () => {
      ran = true
    }, { timeoutMs: 60000, pollMs: 10, signal: controller.signal, tool: 'tower_merge' })
    setTimeout(() => controller.abort(new Error('the caller left while waiting for the git mutex')), 40)
    const error = await bounded(pending.catch((caught) => caught), 5000, 'the git-mutex wait')
    assert.ok(error instanceof Error, 'a cancelled git-mutex wait rejects instead of waiting out its budget')
    assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code})`)
    assert.equal(error.details?.phase, 'git-mutex', 'details names the git-mutex phase')
    assert.equal(error.details?.tool, 'tower_merge', 'details names the tool')
    assert.equal(ran, false, 'the git mutation never ran')
  } finally {
    await holder.release()
    removeTemp(root)
  }
})

// --- R233 F1: a running git child is cancellable ------------------------------

/** Synchronous git for the merge fixtures. */
function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

/**
 * Build a repository with one completed, clean-reviewed mission ready to merge.
 * Mirrors tests/merge-two-phase.test.mjs so the cancellation tests exercise the
 * real merge use case (state locks, intent, the git child) instead of a stub.
 */
async function reviewedMission(prefix) {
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
  const tower = await Tower.open(repo)
  await tower.init({})
  await tower.plan({ missions: [{ title: 'Cancellable merge', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-cancel-merge',
    role: 'worker',
    agentId: 'agent-cancel-merge',
    parentSessionId: 'session-cancel-merge',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-cancel-merge', report: 'done' })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'the cancellation fixture has no independent reviewer',
  })
  return { root, repo, tower, wt }
}

test('#245 R233 F1: an aborted merge child settles as cancelled with mergeLanded:false', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-cancel-child-')
  try {
    const controller = new AbortController()
    const observedSignals = []
    const stateLockOptions = []
    const realGit = ctx.tower.git.bind(ctx.tower)
    const realStateLock = ctx.tower.withStateLock.bind(ctx.tower)
    let rejectedByAbort = false
    ctx.tower.withStateLock = async (fn, options = {}) => {
      stateLockOptions.push(options)
      return realStateLock(fn, options)
    }
    ctx.tower.git = async (cwd, args, options = {}) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        observedSignals.push(options.signal)
        return await new Promise((_resolve, reject) => {
          const onAbort = () => {
            rejectedByAbort = true
            const error = new Error('git merge was cancelled')
            error.name = 'GitError'
            error.cancelled = true
            reject(error)
          }
          if (options.signal?.aborted) {
            onAbort()
            return
          }
          options.signal?.addEventListener('abort', onAbort, { once: true })
          // Abort only once the merge child is really running: the fixture's
          // prepare phase takes longer than a fixed pre-lock timer, and an abort
          // before the git lock is the lock test, not the child test.
          setTimeout(() => controller.abort(new Error('the caller left during the merge hook')), 80)
        })
      }
      return realGit(cwd, args, options)
    }

    const baseTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const pending = ctx.tower.merge({ missionId: 'M1', activity: {}, signal: controller.signal })
    const result = await bounded(pending, 8000, 'the aborted merge child')

    assert.equal(observedSignals[0], controller.signal, 'the caller signal reaches the git child')
    assert.equal(rejectedByAbort, true, 'the fake child observed the abort')
    assert.equal(result.cancelled, true, 'the app reports a cancellation marker, not a merge failure')
    assert.equal(result.phase, 'git')
    assert.equal(result.mergeLanded, false, 'HEAD is still the base tip')
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), baseTip, 'no merge commit landed')
    assert.equal(fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD')), false, 'the checkout is safe to retry')
    const state = readState(ctx.tower)
    assert.equal(state.missions[0].status, 'completed', 'the mission was not marked merged')
    assert.equal(state.mergeIntent.missionId, 'M1', 'the intent is retained for the retry to reconcile')
    assert.ok(stateLockOptions.length > 0, 'the merge wrote its intent under the state lock')
    for (const options of stateLockOptions) {
      assert.equal(options.signal, controller.signal, 'the state-lock wait carries the caller signal')
      assert.equal(options.tool, 'tower_merge')
      assert.equal(options.phase, 'state-lock')
    }
  } finally {
    removeTemp(ctx.root)
  }
})

test('#245 R233 F1: a cancel after the merge commit landed reports mergeLanded:true and retry reconciles', async () => {
  const ctx = await reviewedMission('dsh-tower-merge-cancel-landed-')
  try {
    const controller = new AbortController()
    const realGit = ctx.tower.git.bind(ctx.tower)
    ctx.tower.git = async (cwd, args, options = {}) => {
      if (args[0] === 'merge' && args[1] === '--no-ff') {
        // The merge child creates the commit, then the abort lands before the
        // adapter can report the child's success.
        await realGit(cwd, args, options)
        controller.abort(new Error('the caller left just after the merge commit landed'))
        const error = new Error('git merge was cancelled after the commit')
        error.name = 'GitError'
        error.cancelled = true
        throw error
      }
      return realGit(cwd, args, options)
    }

    const result = await bounded(
      ctx.tower.merge({ missionId: 'M1', activity: {}, signal: controller.signal }),
      8000,
      'the merge cancelled after landing',
    )
    assert.equal(result.cancelled, true)
    assert.equal(result.mergeLanded, true, 'the merge commit exists')
    const landed = result.newTip
    assert.deepEqual(git(ctx.repo, ['rev-list', '--parents', '-n', '1', landed]).split(' ').slice(1).length, 2, 'the landed commit is a merge')
    let state = readState(ctx.tower)
    assert.equal(state.missions[0].status, 'completed', 'the cancelled call did not record the merge')
    assert.equal(state.mergeIntent.missionId, 'M1', 'the intent is retained, so the next call reconciles rather than merging twice')

    const retried = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.equal(retried.reconciled, true)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), landed, 'the retry must not create a second merge commit')
    state = readState(ctx.tower)
    assert.equal(state.missions[0].status, 'merged')
    assert.equal(state.missions[0].mergedCommit, landed)
  } finally {
    removeTemp(ctx.root)
  }
})

test('#245 R233 F1: the merge tool surfaces the cancelled child with a mergeLanded nextAction', async () => {
  let definition
  const fakeTower = {
    merge: async () => ({
      cancelled: true,
      phase: 'git',
      mergeLanded: true,
      newTip: 'a'.repeat(40),
      branchTip: 'b'.repeat(40),
      baseTip: 'c'.repeat(40),
      cleanup: 'none',
    }),
  }
  registerMergeTool({}, {
    define: (_ctx, value) => {
      definition = value
    },
    openTower: async () => fakeTower,
    actorFor: async () => ({ name: 'tower', role: 'tower' }),
    requireTowerActor: () => {},
    observeActivity: async () => ({ activity: {}, parentStatus: {} }),
  })
  const exec = { signal: new AbortController().signal }
  await assert.rejects(definition.execute({ missionId: 'M1' }, exec), (error) => {
    assert.equal(error.code, 'cancelled')
    assert.equal(error.details.cancelled, true)
    assert.equal(error.details.tool, 'tower_merge')
    assert.equal(error.details.phase, 'git')
    assert.equal(error.details.mergeLanded, true)
    assert.equal(error.details.newTip, 'a'.repeat(40))
    assert.match(String(error.nextAction), /reconcil/i)
    assert.match(String(error.nextAction), /do not treat this as a failed merge/)
    return true
  })

  fakeTower.merge = async () => ({ cancelled: true, phase: 'git', mergeLanded: false, newTip: 'c'.repeat(40), branchTip: 'b'.repeat(40), baseTip: 'c'.repeat(40), cleanup: 'aborted' })
  await assert.rejects(definition.execute({ missionId: 'M1' }, exec), (error) => {
    assert.equal(error.code, 'cancelled')
    assert.equal(error.details.mergeLanded, false)
    assert.match(String(error.nextAction), /nothing landed/)
    return true
  })
})

// --- R233 F2/F4: discovery cancellation is catalogued and writes no receipt ---

/** A package.json whose discovery command stays alive until it is killed. */
function hangDiscoveryPackage() {
  // A standalone script avoids shell quoting: PowerShell rejects the arrow
  // inside a `-e` argument and exits before the abort lands, so the test would
  // race a parser error instead of the cancellation it is asserting. PowerShell
  // also needs its call operator to run a quoted executable path.
  const command =
    process.platform === 'win32'
      ? `& "${process.execPath}" hang-discovery.mjs`
      : `"${process.execPath}" hang-discovery.mjs`
  return JSON.stringify({
    tower: { testDiscovery: { version: 1, commands: [{ id: 'hang', command, format: 'node-tap', minCount: 0 }] } },
  })
}

function discoveryWorktree(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const wt = path.join(root, 'wt')
  fs.mkdirSync(wt)
  fs.writeFileSync(path.join(wt, 'package.json'), hangDiscoveryPackage())
  // Stay alive well past the abort, but self-exit inside removeTemp's ~30 s
  // Windows cleanup budget if killing the shell tree transiently failed.
  fs.writeFileSync(path.join(wt, 'hang-discovery.mjs'), 'setTimeout(() => {}, 10000)\n')
  return { root, wt }
}

function fakeDiscoveryTower(root, receipts) {
  return {
    config: { tests: { admission: 'spawn', timeoutMs: 60000, maxBytes: 16 * 1024 * 1024 } },
    paths: { dir: path.join(root, 'diag') },
    async recordTestRun(input) {
      receipts.push(input)
      return { id: `run-${receipts.length}`, ...input }
    },
  }
}

test('#245 R233 F2: an aborted discovery is cancelled, never tool-internal, and records no receipt', async () => {
  const { root, wt } = discoveryWorktree('dsh-tower-discovery-cancel-')
  const receipts = []
  registerComponent('tower-tests')
  try {
    const tower = fakeDiscoveryTower(root, receipts)
    const controller = new AbortController()
    const pending = runMissionDiscovery(tower, { id: 'M1', worktree: { path: wt } }, {
      signal: controller.signal,
      tool: 'tower_test',
    })
    setTimeout(() => controller.abort(new Error('the Host left during discovery')), 300)
    // 30 s keeps the contract meaningful (the discovery budget is 60 s) while a
    // starved Windows runner cannot false-red it: the pre-#245 code waited out the
    // whole 60000 ms budget, so any value well below it still proves the point (#F170).
    const error = await bounded(pending.catch((caught) => caught), 30000, 'the cancelled discovery')
    assert.ok(error instanceof Error, 'a cancelled discovery rejects instead of hanging')
    assert.equal(error.code, 'cancelled', `the refusal is the catalogue code (saw ${error.code}: ${error.message})`)
    assert.notEqual(error.code, 'tool-internal')
    assert.equal(error.details?.cancelled, true)
    assert.equal(error.details?.tool, 'tower_test')
    assert.equal(error.details?.phase, 'discovery')
    assert.deepEqual(receipts, [], 'a cancelled discovery records no test receipt')
  } finally {
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('#245 R233 F4: the spawn pre-flight gives discovery its signal and records no receipt', async () => {
  const { root, wt } = discoveryWorktree('dsh-tower-spawn-discovery-cancel-')
  const receipts = []
  registerComponent('tower-tests')
  try {
    const tower = fakeDiscoveryTower(root, receipts)
    Object.assign(tower, {
      root,
      async provision() {
        return {
          mission: { id: 'M1', kind: 'build', title: 'cancelled spawn', scope: [], tasks: [], status: 'active', worktree: { path: wt, branch: 'cancel/merge' } },
          worktree: { path: wt, branch: 'cancel/merge', baseCommit: null },
          cwd: wt,
          created: false,
          provisioning: 'shared',
        }
      },
      async withStateLock(fn) {
        return fn({}, { token: 'test-lock' })
      },
      async load() {
        return { roster: [], revision: 1 }
      },
      async writeState() {},
      async appendActivity() {},
      async recordSpawnOutcome() {},
    })
    const controller = new AbortController()
    const observed = []
    const input = {
      name: 'worker-cancel-spawn',
      missionId: 'M1',
      context: {
        mission: { id: 'M1', kind: 'build', title: 'cancelled spawn', scope: [], tasks: [], status: 'active' },
        deps: [],
        reviews: [],
        findings: [],
      },
      role: 'worker',
      args: {},
      model: null,
      shape: shapeFor('build'),
      signal: controller.signal,
      assertLive() {},
      reach() {},
      buildAgentOptions: () => ({}),
      isSpawnAdmission: (admission) => admission === 'spawn',
      runMissionDiscovery: async (handle, mission, options) => {
        observed.push(options)
        return runMissionDiscovery(handle, mission, options)
      },
    }
    const pending = provisionRefusalSafe(tower, input)
    setTimeout(() => {
      // The pre-flight's own cancellation: withSpawnDeadline aborts it with the
      // exact catalogued error the caller sees, so refusalFromSignal recognizes
      // this run as refused (not a real discovery failure).
      controller.abort(new TowerToolError('cancelled', 'tower_spawn was cancelled during pre-flight in phase discovery', {
        details: { cancelled: true, tool: 'tower_spawn', phase: 'discovery', elapsedMs: 1 },
      }))
    }, 400)
    const error = await bounded(pending.catch((caught) => caught), 12000, 'the cancelled spawn pre-flight')
    assert.equal(observed.length, 1, 'the pre-flight ran discovery exactly once')
    assert.equal(observed[0].signal, controller.signal, 'the pre-flight forwards its own signal to discovery')
    assert.equal(observed[0].tool, 'tower_spawn')
    assert.equal(error.code, 'cancelled', `the refusal is catalogued (saw ${error.code}: ${error.message})`)
    assert.equal(error.details?.phase, 'discovery')
    assert.ok(error.details?.rollback, 'the refusal reports what the pre-flight released')
    assert.deepEqual(receipts, [], 'a cancelled spawn records no test receipt')
    assert.equal(tower.paths.cancellationSuppressed, undefined, 'the refusal released the rollback disarm')
  } finally {
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('#245 R236 F1: withLock honours the rollback disarm only while it is on the paths record', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancellation-scope-'))
  const paths = pathsFor(path.join(root, '.git'))
  await ensureDir(paths.dir)
  try {
    // The rollback tail: the record disarms the ambient signal it can no longer obey.
    paths.cancellationSuppressed = true
    const aborted = new AbortController()
    aborted.abort(new Error('the caller left while the rollback was running'))
    const released = await withCallContext({ signal: aborted.signal, tool: 'tower_spawn' }, async () =>
      withLock(paths, async () => 'released', { timeoutMs: 2000, pollMs: 10 }),
    )
    assert.equal(released, 'released', 'a disarmed record still releases its lock after the caller aborted')

    // app/spawn-support.js deletes the property on every refusal exit; with it gone
    // the same record must obey the next call's signal again.
    delete paths.cancellationSuppressed
    const later = new AbortController()
    later.abort(new Error('this call was cancelled too'))
    const inherited = await withCallContext({ signal: later.signal, tool: 'tower_merge' }, async () => {
      try {
        await withLock(paths, async () => 'ran', { timeoutMs: 2000, pollMs: 10 })
        return null
      } catch (error) {
        return error
      }
    })
    assert.ok(inherited instanceof Error, 'a cancelled call refuses instead of waiting for the lock')
    assert.equal(inherited.code, 'cancelled', `the refusal is catalogued (saw ${inherited.code})`)
    assert.equal(inherited.details?.tool, 'tower_merge', 'the refusal names the new call, not the old one')
  } finally {
    removeTemp(root)
  }
})
