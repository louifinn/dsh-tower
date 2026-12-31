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
//  - production `openTower` only calls passive `attachPassive`: it installs the
//    commit-hook adapter on the Tower without arming any timer, so pure reads
//    (repo.cleanup/repo.status, tower_inspect cleanup), dryRun plans and
//    refused/unauthorized calls never arm cleanup or trigger a round;
//  - the initial round is armed at most once per repository/runtime after the
//    first successful authorized non-read/non-dryRun operation (`armInitial`),
//    or by an actual durable state commit through the hook below; a pure read
//    or dryRun preview alone never reaches either. Explicit public
//    `attach(tower)` keeps its documented arm-on-attach semantics for explicit
//    callers/tests only;
//  - the same passive mode is used for background job Towers, takeover Towers
//    opened via openTowerFor, and linked-worktree raw-cwd opens. A repository's
//    execution Tower is always pinned to the main checkout root: a linked
//    worktree Tower sharing the common dir never replaces it (and if only a
//    linked Tower is seen, a main-rooted Tower is derived from `<main>/.git`),
//    so cleanup derives the main worktree root rather than a nested one;
//  - a state commit hook only schedules (try/catch in app/merge-write.js), so
//    timer or attach failure can never fail the merge/state write;
//  - dispose cancels every future timer, aborts the in-flight signal and drops
//    future notifications; idempotent. It is cooperative: a round that already
//    passed its last disposal checkpoint may still finish a committed success
//    state write and best-effort activity append;
//  - clock (`now`), timers, log and the round runner are injectable; explicit
//    `tick`/`drain` run pending work deterministically without sleeping.
//
// #418 foreground coordination:
//  - host tool calls, facade calls, background job runners and the direct Tower
//    merge/teardown entry points call `beginForeground(tower)` before they read
//    a state revision and `endForeground(tower)` when they settle;
//  - `beginForeground` waits for a cleanup round already running for that repo
//    to finish (including its bounded queued rerun), so foreground work always
//    prepares from the state that round committed;
//  - while any foreground section is active for a repo, a timer that fires,
//    an explicit tick/drain, or a queued rerun never starts cleanup work: the
//    notification only sets one per-repo `deferred` flag (coalesced);
//  - when the last foreground section ends, one deferred round is re-armed at
//    the same fixed debounce window; nothing is lost and nothing runs twice;
//  - this only serializes Tower's own cleanup. External state writers are not
//    deferred, so a genuine concurrent change still loses the foreground CAS
//    and fails closed exactly as before.
//
// Timers are unref'ed where the platform supports it so a pending 250 ms window
// never keeps the Node process alive unnecessarily.
// @ts-check
import path from 'node:path'
import { runCleanupRound } from '../app/autoCleanup.js'
import { observeActivity } from './tool-observers.js'
import { runInBackground, whenForegroundIdle } from '../app/foreground-gate.js'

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
 * Whether a Tower is rooted at the repository's main checkout. A standard
 * common dir is `<mainRoot>/.git`; a linked worktree Tower shares that common
 * dir but has `root` at the worktree path. Non-standard git-dir layouts are
 * treated as main-rooted to preserve their existing behaviour.
 * @param {any} tower
 */
function isMainCheckoutTower(tower) {
  const root = typeof tower?.root === 'string' && tower.root.length > 0 ? path.resolve(tower.root) : ''
  const common = typeof tower?.commonDir === 'string' && tower.commonDir.length > 0 ? path.resolve(tower.commonDir) : ''
  if (!root || !common) return true
  if (path.basename(common).toLowerCase() !== '.git') return true
  return repoKey(path.dirname(common)) === repoKey(root)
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
 * @property {(tower: any, request: { missions: string[], signal?: any }) => Promise<any>} [observeLiveness] read-only catalog observation capability for #409 category C; defaults to the Host `observeActivity` reader when a Cordis context is available
 */

/**
 * @typedef {object} CleanupRepoState
 * @property {string} key
 * @property {any} tower
 * @property {any} attachedTower
 * @property {any} timer
 * @property {boolean} running
 * @property {boolean} again
 * @property {boolean} initialScheduled whether any automatic (non-passive) round was ever scheduled
 * @property {number} foreground active foreground operations deferring this repo's cleanup
 * @property {boolean} deferred an armed or queued round was deferred by foreground work
 * @property {Promise<any> | null} promise
 * @property {number} rounds
 * @property {any} last
 */

/**
 * Create the plugin-instance cleanup runtime. No repository work is ever armed
 * by merely opening a Tower for a read: production `openTower` only uses the
 * passive `attachPassive` mode, which installs the state-commit hook without a
 * timer. Rounds are armed by `onStateCommitted` after a durable commit, by
 * `armInitial` after the first successful authorized non-read/non-dryRun
 * operation, or by the explicit public `attach` API used by tests/embedders.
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
  // #409: category C revalidates liveness through a read-only catalog
  // observation capability. Tests/embedders may inject `observeLiveness`;
  // production uses the bounded Host reader when a Cordis context exists.
  const observeLiveness = typeof options?.observeLiveness === 'function'
    ? options.observeLiveness
    : ctx && typeof ctx.get === 'function'
      ? (tower, request) => observeActivity(ctx, tower, { missions: request.missions, signal: request.signal, tool: 'auto-cleanup' })
      : null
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

  /**
   * Select the Tower cleanup execution uses for a repo. A main-checkout-rooted
   * Tower always wins and is never overwritten by a linked-worktree Tower
   * (worker/reviewer raw-cwd facade opens share the same Git common dir but
   * their default worktree root would be nested/nonexistent). If only a linked
   * worktree Tower is observed, derive a main-rooted Tower from its standard
   * `.git` common dir with the same resolved config/deps so cleanup still
   * targets the main checkout's worktree root.
   * @param {CleanupRepoState} repo
   * @param {any} tower
   */
  function adoptExecutionTower(repo, tower) {
    if (!tower) return repo.tower
    if (isMainCheckoutTower(tower)) {
      repo.tower = tower
      return tower
    }
    if (repo.tower && isMainCheckoutTower(repo.tower)) return repo.tower
    const common = typeof tower.commonDir === 'string' && tower.commonDir.length > 0 ? path.resolve(tower.commonDir) : ''
    if (common && path.basename(common).toLowerCase() === '.git' && typeof tower.constructor === 'function' && tower.paths && typeof tower.git === 'function' && tower.deps && tower.config) {
      try {
        const mainRoot = path.dirname(common)
        const derived = new tower.constructor(
          { root: mainRoot, commonDir: common, branch: typeof tower.branch === 'string' ? tower.branch : null },
          tower.config,
          tower.deps,
        )
        repo.tower = derived
        return derived
      } catch (error) {
        warn(log, 'cleanup runtime could not derive a main-checkout Tower', error)
      }
    }
    return repo.tower
  }

  /** @param {any} tower @returns {CleanupRepoState} */
  function entryFor(tower) {
    const key = keyOf(tower)
    let repo = repos.get(key)
    if (!repo) {
      repo = {
        key,
        tower: null,
        attachedTower: null,
        timer: null,
        running: false,
        again: false,
        initialScheduled: false,
        foreground: 0,
        deferred: false,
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
   * @returns {boolean} whether work is now pending/running/queued for this repo
   */
  function arm(repo, tower) {
    if (disposed || !tower) return false
    const executionTower = adoptExecutionTower(repo, tower)
    if (!executionTower) return false
    if (repo.running) {
      repo.again = true
      repo.initialScheduled = true
      return true
    }
    if (repo.timer !== null) {
      repo.initialScheduled = true
      return true
    }
    try {
      const id = timers.setTimeout(() => {
        repo.timer = null
        if (disposed) return
        // #418: an interactive/background Tower operation is preparing or
        // committing state for this repo. Do not start a competing round;
        // coalesce this fired window into one deferred round.
        if (repo.foreground > 0) {
          repo.deferred = true
          return
        }
        void startDrain(repo).catch((error) => warn(log, 'cleanup runtime round failed', error))
      }, CLEANUP_DEBOUNCE_MS)
      repo.timer = id === undefined ? null : id
      unrefTimer(repo.timer)
      repo.initialScheduled = true
      return true
    } catch (error) {
      repo.timer = null
      warn(log, 'cleanup runtime could not arm its timer', error)
      return false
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
          // #418: a foreground section began while a round or its queued rerun
          // was between iterations. Never start another round beside it; keep
          // at most one deferred flag and let endForeground re-arm the window.
          if (repo.foreground > 0) {
            if (repo.again) repo.deferred = true
            repo.again = false
            break
          }
          repo.again = false
          const tower = repo.tower
          try {
            // #470: a cleanup round is Tower-owned automatic background work:
            // serialize it with scheduler drains/watchdog passes and defer it
            // while a foreground call is active (delayed, not lost).
            const run = await runInBackground(tower, async () => {
              repo.rounds += 1
              return await runRound(tower, {
                now: () => now(),
                signal: controller.signal,
                disposed: () => disposed,
                log,
                repoKey: repo.key,
                debounceMs: CLEANUP_DEBOUNCE_MS,
                ...(removal ? { removal } : {}),
                ...(observeLiveness ? { observeLiveness } : {}),
              })
            })
            if (!run.ran) {
              if (!repo.deferred) {
                repo.deferred = true
                whenForegroundIdle(tower, () => {
                  if (disposed || !repo.deferred) return
                  repo.deferred = false
                  arm(repo, repo.tower ?? tower)
                })
              }
              break
            }
            last = run.value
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
   * Explicitly fire an armed pending debounce window (or await a running drain)
   * for a Tower/repo key, or all repos with pending work when omitted. An idle
   * repo with no armed window is a no-op, never a new round: this lets tests
   * prove pure reads/tick leave everything untouched until a real trigger.
   * Never sleeps; awaits the single-flight drain including a queued rerun.
   * Returns the last round summary (or array for a multi-repo implicit target).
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
      // #418: never fire an armed window or queued rerun beside foreground
      // work; coalesce it into deferred work and only await an already-running
      // round so callers never observe a half-settled foreground overlap.
      if (repo.foreground > 0) {
        if (repo.timer !== null) {
          clearTimer(repo)
          repo.deferred = true
        } else if (repo.again) {
          repo.deferred = true
          repo.again = false
        }
        if (repo.promise) await repo.promise.catch(() => null)
        results.push(repo.last ?? null)
        continue
      }
      const hadTimer = repo.timer !== null
      clearTimer(repo)
      if (repo.promise) {
        repo.again = true
        results.push(await repo.promise)
      } else if (hadTimer) {
        results.push(await startDrain(repo))
      } else {
        // No armed debounce window and no in-flight drain: like drain, an
        // explicit tick never starts work for an unarmed repository. This is
        // what proves read-only calls stay inert after clock advance/tick.
        results.push(repo.last ?? null)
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
      if (repo.foreground > 0) {
        if (repo.timer !== null) {
          clearTimer(repo)
          repo.deferred = true
        } else if (repo.again) {
          repo.deferred = true
          repo.again = false
        }
        if (repo.promise) await repo.promise.catch(() => null)
        results.push(repo.last ?? null)
        continue
      }
      if (repo.timer !== null) {
        clearTimer(repo)
        if (!repo.promise) startDrain(repo)
      }
      if (repo.promise) await repo.promise.catch(() => null)
      results.push(repo.last ?? null)
    }
    return target === undefined ? results : (results[0] ?? null)
  }

  /**
   * #418: enter one foreground section for the repo behind `tower`. The count
   * goes up synchronously, so no timer callback, explicit tick/drain or queued
   * rerun can start cleanup for this repo from this point on. If a round was
   * already running when the section began, wait for it (and its bounded queued
   * rerun) to settle before the foreground caller reads a state revision. Never
   * throws: coordination is advisory to a tool, never a failure source.
   * @param {any} tower
   * @returns {Promise<void>}
   */
  async function beginForeground(tower) {
    if (!tower) return
    let repo
    try {
      repo = entryFor(tower)
      if (!repo.tower) adoptExecutionTower(repo, tower)
    } catch (error) {
      warn(log, 'cleanup runtime could not enter foreground mode', error)
      return
    }
    repo.foreground += 1
    while (repo.promise) {
      try {
        await repo.promise
      } catch {
        // the drain already logged its own failure; waiting is still safe
      }
    }
  }

  /**
   * #418: leave one foreground section. Only the last holder re-arms deferred
   * cleanup work, as one coalesced round at the fixed debounce window. Nothing
   * is scheduled when nothing was deferred, and a disposed runtime stays inert.
   * @param {any} tower
   */
  function endForeground(tower) {
    if (!tower) return
    const key = keyOf(tower)
    const repo = repos.get(key)
    if (!repo || repo.foreground <= 0) return
    repo.foreground -= 1
    if (repo.foreground > 0 || disposed) return
    if (!repo.deferred) return
    repo.deferred = false
    arm(repo, repo.tower ?? tower)
  }

  const adapter = {
    /** Called by writeStateWithClosures after every durable state commit; only schedules. */
    onStateCommitted(tower, _committedState) {
      if (disposed || !tower) return
      try {
        const repo = entryFor(tower)
        arm(repo, tower)
      } catch (error) {
        // Scheduling is advisory; a committed state write must never fail here.
        warn(log, 'cleanup runtime notification failed', error)
      }
    },
    /** #418: foreground start/end hooks available to an app Tower instance. */
    beginForeground,
    endForeground,
  }

  /** @type {any} */
  const api = {
    /** Fixed debounce window used for every repo (ms). */
    debounceMs: CLEANUP_DEBOUNCE_MS,
    adapter,
    beginForeground,
    endForeground,
    /**
     * Explicit public attach for tests/embedders that want the #408 initial
     * round semantics: the first attach for a Tower/repository arms the fixed
     * 250 ms window. Repeating attach for the same Tower instance is
     * idempotent; a newly opened Tower for the same repo coalesces with or
     * queues behind existing work. Production `openTower` does NOT call this;
     * it calls `attachPassive` so reads never arm.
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
    /**
     * Passive production attach used by `openTower`: installs the committed
     * state-write hook on this Tower and records the observed repo, but arms no
     * timer and never marks the initial round as scheduled. Pure reads, dryRun
     * plans and refused/unauthorized calls can therefore open a Tower safely;
     * a later durable commit (`onStateCommitted`) or first successful
     * authorized mutating call (`armInitial`) still arms normal work.
     * @param {any} tower
     */
    attachPassive(tower) {
      if (disposed || !tower) return tower
      try {
        const repo = entryFor(tower)
        tower.cleanupRuntime = adapter
        // R451/F340-2: never let a linked-worktree raw-cwd Tower replace the
        // main-checkout-rooted execution Tower; derive/pin main root instead.
        adoptExecutionTower(repo, tower)
      } catch (error) {
        warn(log, 'cleanup runtime passive attach failed', error)
      }
      return tower
    },
    /**
     * Arm at most one initial round per repository/runtime after a genuinely
     * authorized, successful, non-read/non-dryRun operation. Idempotent after
     * any automatic round was already scheduled by attach/commit: later normal
     * triggers are durable commit hooks and ordinary debounce notifications.
     * Returns true only when this call armed the initial round.
     * @param {any} tower
     */
    armInitial(tower) {
      if (disposed || !tower) return false
      try {
        const repo = entryFor(tower)
        if (repo.initialScheduled) return false
        return arm(repo, tower)
      } catch (error) {
        warn(log, 'cleanup runtime initial arm failed', error)
        return false
      }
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
    /** #418: whether a foreground section currently defers cleanup for the target. */
    isForeground(target) {
      const rows = target === undefined ? [...repos.values()] : targets(target)
      return rows.some((repo) => repo.foreground > 0)
    },
    /** #418: whether foreground work deferred a cleanup round for the target. */
    isDeferred(target) {
      const rows = target === undefined ? [...repos.values()] : targets(target)
      return rows.some((repo) => repo.deferred)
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
        if (chosen.length === 0) return { key: null, running: false, again: false, pending: false, scheduled: false, rounds: 0, attached: false, disposed, foreground: 0, deferred: false }
        const repo = chosen[0]
        return {
          key: repo.key,
          running: repo.running,
          again: repo.again,
          pending: repo.timer !== null,
          scheduled: repo.initialScheduled,
          rounds: repo.rounds,
          attached: repo.attachedTower !== null,
          foreground: repo.foreground,
          deferred: repo.deferred,
          disposed,
        }
      }
      const rows = [...repos.values()].map((repo) => ({
        key: repo.key,
        running: repo.running,
        again: repo.again,
        pending: repo.timer !== null,
        scheduled: repo.initialScheduled,
        rounds: repo.rounds,
        attached: repo.attachedTower !== null,
        foreground: repo.foreground,
        deferred: repo.deferred,
      }))
      return {
        running: rows.some((row) => row.running),
        again: rows.some((row) => row.again),
        pending: rows.some((row) => row.pending),
        scheduled: rows.some((row) => row.scheduled),
        foreground: rows.some((row) => row.foreground > 0),
        deferred: rows.some((row) => row.deferred),
        disposed,
        repos: rows,
      }
    },
    /**
     * Cancel every future timer, drop notifications and abort the in-flight
     * work signal. Idempotent. This is cooperative, not transactional: the app
     * round checks `disposed`/the aborted signal before starting Git work and
     * again before stamping state, but a round that already passed those
     * checkpoints may still finish its committed success state write and its
     * best-effort success activity append before returning. A physical deletion
     * that raced disposal before recording is reconciled as B by the next
     * normal trigger (durable commit or authorized mutating operation) instead
     * of being stamped after teardown.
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

/**
 * #418: run one foreground operation against `runtime` for `tower`'s repo.
 * Enters the runtime's foreground section before `operation` reads state and
 * leaves it after the operation settles, so an enabled cleanup runtime defers
 * its debounced round instead of committing a competing revision. A missing,
 * disabled or disposed runtime, or a null/degraded Tower, runs the operation
 * unchanged. Coordination failures are advisory and never fail the tool.
 * @template T
 * @param {any} tower
 * @param {any} runtime
 * @param {() => Promise<T>} operation
 * @returns {Promise<T>}
 */
export async function withForegroundCleanup(tower, runtime, operation) {
  let held = false
  if (tower && runtime && typeof runtime.beginForeground === 'function') {
    try {
      await runtime.beginForeground(tower)
      held = true
    } catch {
      held = false
    }
  }
  try {
    return await operation()
  } finally {
    if (held && typeof runtime.endForeground === 'function') {
      try {
        runtime.endForeground(tower)
      } catch {
        // leaving foreground mode is advisory; the operation already settled
      }
    }
  }
}
