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
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

// index.js reads the mode store at import time; isolate it before the import.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cancellation-home-'))
process.env.DSH_HOME = home
after(() => removeTemp(home))

const { enqueueSpawn, spawnQueueView } = await import('../host/tool-runtime.js')
const { interruptRosterAgent } = await import('../host/tool-observers.js')
const { withLock, withGitLock, pathsFor, ensureDir } = await import('../adapters/store.js')
const { acquireLock } = await import('../adapters/lock.js')
const {
  TOOL_DEADLINE_RULES,
  deadlineFor,
  declareToolDeadline,
} = await import('../host/tool-deadline.js')
const { loadShippedToolSurface } = await import('../scripts/lib/tool-surface.mjs')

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
    const rule = deadlineFor(name, {})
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
    assert.equal(surface.names.length, 23, 'the shipped surface is the 23 tools')
    assertEveryToolDeclaresDeadline(surface.definitions, surface.names)

    // The wrappers that own a documented budget stay below their declared bound.
    assert.ok(surface.definitions.get('tower_merge').timeoutMs > 900000, 'merge outlives merge.timeoutMs')
    assert.ok(surface.definitions.get('tower_test').timeoutMs > 60000, 'test outlives tests.timeoutMs')
    assert.ok(surface.definitions.get('tower_wait').timeoutMs > 600000, 'wait outlives its 600000ms cap')
    assert.ok(surface.definitions.get('tower_spawn').timeoutMs > 180000, 'spawn outlives spawn.preflightTimeoutMs')
  } finally {
    surface.dispose()
  }
})

test('#246: one tool left undeclared reddens the surface walk', () => {
  const surface = loadShippedToolSurface()
  try {
    const broken = new Map(surface.definitions)
    const victim = broken.get('tower_wait')
    const undeclared = { ...victim }
    delete undeclared.timeoutMs
    broken.set('tower_wait', undeclared)
    // The same walk the green test uses must reject a missing declaration, so
    // the gate cannot pass by iterating nothing.
    assert.throws(
      () => assertEveryToolDeclaresDeadline(broken, surface.names),
      /tower_wait: the ToolDefinition declares timeoutMs/,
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
  const declared = declareToolDeadline({ name: 'tower_wait', execute: () => new Promise(() => {}) }, {})
  assert.equal(declared.timeoutMs, deadlineFor('tower_wait', {}).timeoutMs, 'the declared value comes from the table')

  // A synthetic 25ms declaration keeps the test fast; the policy code path is
  // the same one a real 660000ms declaration would take.
  const probe = mountTimeoutPolicy({ name: 'tower_probe', timeoutMs: 25, execute: () => new Promise(() => {}) })
  await assert.rejects(probe.execute({}), (error) => {
    assert.equal(error.code, 'TOOL_TIMEOUT', 'the policy reports the Host timeout code')
    assert.match(String(error.message), /exceeded its declared timeout of 25ms/)
    return true
  })
})

// --- #245: cancellation -------------------------------------------------------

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
