// #408: Host-owned debounced automatic cleanup runtime.
//
// One runtime lives per plugin instance (created in host/tool-capabilities.js
// and disposed through ctx.effect on plugin teardown/HMR). It owns only timers,
// single-flight state and disposal; one cleanup round is the app-layer
// `runCleanupRound` in app/autoCleanup.js. It is deliberately independent of
// the mission scheduler: no owner-live gate, no scheduler enabled/paused check,
// no scheduler startup and no shared timers.
//
// Scheduling contract (#403/#408):
//  - fixed 250 ms debounce window after the first notification for a repo;
//  - notifications while the window is pending coalesce into that same round
//    and never reset/extend the window;
//  - one round per repository at a time (keyed by resolved Git common dir);
//    notifications while a round runs only set `again`, and after the round
//    finishes the bounded queued rerun drains against fresh persisted state;
//  - attach arms the same initial round for a newly attached Tower/repository;
//    repeating attach for the same Tower instance is idempotent;
//  - a state commit hook only schedules (try/catch in app/merge-write.js), so
//    timer or attach failure can never fail the merge/state write;
//  - dispose cancels every future timer, aborts in-flight signals and drops
//    future notifications; idempotent;
//  - clock (`now`), timers, log and the round runner are injectable; explicit
//    `tick`/`drain` run pending work deterministically without sleeping.
//
// Timers are unref'ed where the platform supports it so a pending 250 ms window
// never keeps the Node process alive unnecessarily.
// @ts-check
import path from 'node:path'
import { runCleanupRound } from '../app/autoCleanup.js'

/** Fixed debounce window in milliseconds. Not configurable by design. */
export const CLEANUP_DEBOUNCE_MS = 250

const CASE_INSENSITIVE_PATHS = process.platform === 'win32'

/** @param {string} value @returns {string} */
function repoKey(value) {
  const resolved = path.resolve(value)
  return CASE_INSENSITIVE_PATHS ? resolved.toLowerCase() : resolved
}

/** @param {unknown} error @returns {string} */
function errorText(error) {
  return String(/** @type {{ message?: unknown } | null} */ (error)?.message ?? error).slice(0, 400)
}

/**
 * @typedef {object} CleanupRuntimeTimerBag
 * @property {(callback: () => void, ms: number) => any} setTimeout
 * @property {(id: any) => void} clearTimeout
 */

/**
 * @typedef {object} CleanupRuntimeLog
 * @property {(...args: any[]) => void} [warn]
 * @property {(...args: any[]) => void} [debug]
 * @property {(...args: any[]) => void} [info]
 */

/**
 * @typedef {object} CleanupRuntimeOptions
 * @property {() => number} [now]
 * @property {{ now?: () => number }} [clock]
 * @property {CleanupRuntimeTimerBag} [timers]
 * @property {CleanupRuntimeLog} [log]
 * @property {(tower: any, context: any) => Promise<any>} [runRound] internal test seam; defaults to runCleanupRound
 * @property {{ attempts?: number, delayMs?: number }} [removal] internal test seam forwarded to the #405 physical helper
 */

/**
 * @typedef {object} CleanupRepoState
 * @property {string} key
 * @property {any} tower
 * @property {any} attachedTower
 * @property {any} timer
 * @property {boolean} running
 * @property {boolean} again
 * @property {Promise<any> | null} promise
 * @property {number} rounds
 * @property {any} last
 */

/**
 * Create the plugin-instance cleanup runtime. No repository work starts until
 * `attach` (from `openTower`) or `onStateCommitted` (from the committed state
 * write hook) reaches a Tower instance.
 *
 * @param {any} ctx Cordis context (optional; only the default logger reads it)
 * @param {CleanupRuntimeOptions} [options]
 */
export function createCleanupRuntime(ctx, options = {}) {
  const clockSource = options?.clock
  const clockCandidate = clockSource?.now
  const clockNow = typeof clockCandidate === 'function' ? clockCandidate.bind(clockSource) : null
  const now = typeof options?.now === 'function' ? options.now : clockNow ? () => clockNow() : () => Date.now()
  const timers = options?.timers && typeof options.timers.setTimeout === 'function' && typeof options.timers.clearTimeout === 'function'
    ? options.timers
    : {
        setTimeout: (/** @type {() => void} */ fn, /** @type {number} */ ms) => setTimeout(fn, ms),
        clearTimeout: (/** @type {any} */ id) => clearTimeout(id),
      }
  const injectedLog = options?.log && typeof options.log === 'object' ? options.log : null
  /** @type {CleanupRuntimeLog} */
  const log = injectedLog ?? {
    warn: (/** @type {any[]} */ ...args) => {
      try { ctx?.logger?.warn?.(...args) } catch { /* logging never changes safety */ }
    },
    debug: (/** @type {any[]} */ ...args) => {
      try { ctx?.logger?.debug?.(...args) } catch { /* best effort */ }
    },
  }
  const runRound = typeof options?.runRound === 'function' ? options.runRound : runCleanupRound
  const removal = options?.removal && typeof options.removal === 'object' ? { ...options.removal } : undefined
  const controller = new AbortController()
  /** @type {Map<string, CleanupRepoState>} */
  const repos = new Map()
  let disposed = false

  /** @param {any} logBag @param {string} message @param {unknown} [error] */
  function warn(logBag, message, error) {
    try {
      if (typeof logBag?.warn === 'function') logBag.warn(error === undefined ? message : `${message}: ${errorText(error)}`)
    } catch { /* logging never changes scheduling */ }
  }

  /** @param {any} id */
  function unrefTimer(id) {
    try {
      if (id && typeof id.unref === 'function') id.unref()
    } catch { /* platform timer without unref */ }
  }

  /** @param {any} tower @returns {string} */
  function keyOf(tower) {
    const common = typeof tower?.commonDir === 'string' && tower.commonDir.length > 0 ? tower.commonDir : tower?.root
    return repoKey(String(common ?? ''))
  }

  /** @param {any} tower @returns {CleanupRepoState} */
  function entryFor(tower) {
    const key = keyOf(tower)
    let repo = repos.get(key)
    if (!repo) {
      repo = {
        key,
        tower,
        attachedTower: null,
        timer: null,
        running: false,
        again: false,
        promise: null,
        rounds: 0,
        last: null,
      }
      repos.set(key, repo)
    }
    return repo
  }

  /** @param {CleanupRepoState} repo */
  function clearTimer(repo) {
    if (repo.timer === null) return
    try {
      timers.clearTimeout(repo.timer)
    } catch (error) {
      warn(log, 'cleanup runtime could not clear a timer', error)
    }
    repo.timer = null
  }

  /**
   * Arm the single fixed 250 ms window for a repo when none is pending. While a
   * round is running the notification only sets `again`; a pending window is
   * never reset or extended by later notifications.
   * @param {CleanupRepoState} repo
   * @param {any} tower
   */
  function arm(repo, tower) {
    if (disposed || !tower) return
    repo.tower = tower
    if (repo.running) {
      repo.again = true
      return
    }
    if (repo.timer !== null) return
    try {
      const id = timers.setTimeout(() => {
        repo.timer = null
        if (disposed) return
        void startDrain(repo).catch((error) => warn(log, 'cleanup runtime round failed', error))
      }, CLEANUP_DEBOUNCE_MS)
      repo.timer = id === undefined ? null : id
      unrefTimer(repo.timer)
    } catch (error) {
      repo.timer = null
      warn(log, 'cleanup runtime could not arm its timer', error)
    }
  }

  /**
   * Single-flight drain for one repo: run one round, then at most the bounded
   * queued rerun signalled by `again` while a round was in flight. Errors are
   * logged and end the loop; they never escape the timer or loop forever.
   * @param {CleanupRepoState} repo
   * @returns {Promise<any>}
   */
  function startDrain(repo) {
    if (disposed) return Promise.resolve(null)
    if (repo.promise) return repo.promise
    repo.running = true
    const promise = (async () => {
      let last = null
      try {
        do {
          if (disposed || controller.signal.aborted) break
          repo.again = false
          repo.rounds += 1
          const tower = repo.tower
          try {
            last = await runRound(tower, {
              now: () => now(),
              signal: controller.signal,
              disposed: () => disposed,
              log,
              repoKey: repo.key,
              debounceMs: CLEANUP_DEBOUNCE_MS,
              ...(removal ? { removal } : {}),
            })
            repo.last = last
          } catch (error) {
            warn(log, 'cleanup runtime round threw', error)
            repo.last = { error: errorText(error) }
            repo.again = false
            break
          }
        } while (repo.again && !disposed && !controller.signal.aborted)
      } finally {
        repo.running = false
        repo.promise = null
      }
      return last
    })()
    repo.promise = promise
    return promise
  }

  /** @param {any} target @returns {CleanupRepoState[]} */
  function targets(target) {
    if (typeof target === 'string') {
      const direct = repos.get(target)
      if (direct) return [direct]
      const keyed = repoKey(target)
      const found = repos.get(keyed)
      return found ? [found] : []
    }
    if (target && typeof target === 'object') {
      const found = repos.get(keyOf(target))
      return found ? [found] : []
    }
    return [...repos.values()].filter((repo) => repo.timer !== null || repo.running || repo.promise !== null)
  }

  /**
   * Explicitly fire the pending debounce window (or run one round when idle) for
   * a Tower/repo key, or all repos with pending work when omitted. Never sleeps;
   * awaits the single-flight drain including a queued rerun. Returns the last
   * round summary (or array for a multi-repo implicit target).
   * @param {any} [target] Tower instance, common-dir key, or omitted for all pending repos
   */
  async function tick(target) {
    if (disposed) return target === undefined ? [] : null
    const chosen = targets(target)
    if (chosen.length === 0) return target === undefined ? [] : null
    /** @type {any[]} */
    const results = []
    for (const repo of chosen) {
      if (disposed) break
      clearTimer(repo)
      if (repo.promise) {
        repo.again = true
        results.push(await repo.promise)
      } else {
        results.push(await startDrain(repo))
      }
    }
    return target === undefined && chosen.length !== 1 ? results : (results[0] ?? null)
  }

  /**
   * Explicitly fire a pending debounce window if one is armed, then wait until
   * the repo's single-flight drain (including a queued rerun) settles. When
   * nothing is pending or running it only returns the last summary and NEVER
   * starts an extra round, so `clock.advance(250); await runtime.drain(tower)`
   * observes exactly the scheduled work. Named for deterministic tests.
   * @param {any} [target]
   */
  async function drain(target) {
    if (disposed) return target === undefined ? [] : null
    /** @type {CleanupRepoState[]} */
    let chosen
    if (target === undefined) {
      chosen = [...repos.values()].filter((repo) => repo.timer !== null || repo.running || repo.promise !== null)
    } else {
      chosen = targets(target)
    }
    if (chosen.length === 0) return target === undefined ? [] : null
    /** @type {any[]} */
    const results = []
    for (const repo of chosen) {
      if (disposed) break
      if (repo.timer !== null) {
        clearTimer(repo)
        if (!repo.promise) startDrain(repo)
      }
      if (repo.promise) await repo.promise.catch(() => null)
      results.push(repo.last ?? null)
    }
    return target === undefined ? results : (results[0] ?? null)
  }

  const adapter = {
    /** Called by writeStateWithClosures after every durable state commit; only schedules. */
    onStateCommitted(tower, _committedState) {
      if (disposed || !tower) return
      try {
        const repo = entryFor(tower)
        repo.tower = tower
        if (repo.running) {
          repo.again = true
          return
        }
        arm(repo, tower)
      } catch (error) {
        // Scheduling is advisory; a committed state write must never fail here.
        warn(log, 'cleanup runtime notification failed', error)
      }
    },
  }

  /** @type {any} */
  const api = {
    /** Fixed debounce window used for every repo (ms). */
    debounceMs: CLEANUP_DEBOUNCE_MS,
    adapter,
    /**
     * Attach this runtime to a Tower instance (from `openTower`). The first
     * attach for a Tower/repository arms the initial 250 ms round. Repeating
     * attach for the same Tower instance is idempotent; a newly opened Tower
     * for the same repo coalesces with or queues behind existing work.
     * @param {any} tower
     */
    attach(tower) {
      if (disposed || !tower) return tower
      try {
        const repo = entryFor(tower)
        tower.cleanupRuntime = adapter
        if (repo.attachedTower === tower) {
          repo.tower = tower
          return tower
        }
        repo.attachedTower = tower
        arm(repo, tower)
      } catch (error) {
        warn(log, 'cleanup runtime attach failed', error)
      }
      return tower
    },
    onStateCommitted: adapter.onStateCommitted,
    tick,
    drain,
    /** Whether any repository currently has a single-flight round running. */
    get running() {
      for (const repo of repos.values()) if (repo.running) return true
      return false
    },
    /** Whether any running round has been notified that a queued rerun is needed. */
    get again() {
      for (const repo of repos.values()) if (repo.again) return true
      return false
    },
    get disposed() {
      return disposed
    },
    /** @param {any} [target] @returns {boolean} */
    isRunning(target) {
      return targets(target).some((repo) => repo.running)
    },
    /** @param {any} [target] @returns {boolean} */
    isAgain(target) {
      return targets(target).some((repo) => repo.again)
    },
    /**
     * Read-only running/again view for tests. With a Tower/key: per-repo
     * `{ key, running, again, pending, rounds, attached, disposed }`; without:
     * aggregate booleans plus each repo's status.
     * @param {any} [target]
     */
    status(target) {
      if (target !== undefined && target !== null) {
        const chosen = targets(target)
        if (chosen.length === 0) return { key: null, running: false, again: false, pending: false, rounds: 0, attached: false, disposed }
        const repo = chosen[0]
        return {
          key: repo.key,
          running: repo.running,
          again: repo.again,
          pending: repo.timer !== null,
          rounds: repo.rounds,
          attached: repo.attachedTower !== null,
          disposed,
        }
      }
      const rows = [...repos.values()].map((repo) => ({
        key: repo.key,
        running: repo.running,
        again: repo.again,
        pending: repo.timer !== null,
        rounds: repo.rounds,
        attached: repo.attachedTower !== null,
      }))
      return { running: rows.some((row) => row.running), again: rows.some((row) => row.again), disposed, repos: rows }
    },
    /**
     * Cancel every future timer and abort in-flight work signals. Idempotent.
     * The app round checks `disposed` before every state/activity write, so a
     * physical deletion that raced disposal is reconciled as B by the next
     * normal attach/commit instead of being stamped after teardown.
     */
    dispose() {
      if (disposed) return
      disposed = true
      for (const repo of repos.values()) {
        clearTimer(repo)
        repo.again = false
        repo.running = false
      }
      try {
        controller.abort(new Error('cleanup runtime disposed'))
      } catch { /* ignore */ }
    },
  }
  return api
}
