// #470 process-local foreground/background serialization gate.
//
// One gate per repository serializes Tower's own automatic background writers
// (scheduler drain, roster-watchdog pass and cleanup rounds) with mutating
// foreground calls (Host tool/facade wrappers, durable foreground jobs and
// direct merge/teardown entry points):
//  - a mutating foreground call holds one foreground section from before it
//    reads a state revision until it settles; new background sections are
//    skipped with `{ ran:false, reason:'foreground' }` (never half-written);
//  - `beginForeground` increments synchronously, flushes queued background
//    waiters as skipped, then waits for the already-active background section
//    to settle before the foreground caller reads state;
//  - at most one background section runs for a repository at a time. Further
//    automatic writers queue behind it and start only when it settles and no
//    foreground section is active, so scheduler auto-spawn/auto-merge, reviewer
//    spawn, watchdog and cleanup can never race one another;
//  - a scheduler drain holds the background section's opaque ownership token.
//    Work already inside that own section (an automatic merge through
//    `Tower.withCleanupForeground(..., backgroundToken)`) does not wait on
//    itself; it is already excluded from independent foreground calls and other
//    automatic writers by the active background section;
//  - `whenForegroundIdle` lets deferred scheduler work re-arm after the last
//    foreground section ends, so delayed ticks are not lost.
// This serializes only Tower's own background work: external state writers are
// unaffected and still lose the caller's revision CAS with the existing
// fail-closed `stale-base` result.
// @ts-check

/** @typedef {{ token: object, promise: Promise<void> }} ActiveBackground */
/** @typedef {{ task: (owner: object) => Promise<any>, resolve: (result: any) => void, reject: (error: any) => void }} QueuedBackground */
/** @typedef {{ foreground: number, active: ActiveBackground | null, queue: QueuedBackground[], idle: Set<() => void> }} GateEntry */

/** @type {Map<string, GateEntry>} */
const GATES = new Map()

/** @param {any} target */
function gateKey(target) {
  const raw = typeof target === 'string'
    ? target
    : target && typeof target === 'object' && typeof target.root === 'string'
      ? target.root
      : null
  if (raw === null || raw.length === 0) return null
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** @param {any} target @returns {GateEntry | null} */
function entryFor(target) {
  const key = gateKey(target)
  if (key === null) return null
  let entry = GATES.get(key)
  if (!entry) {
    entry = { foreground: 0, active: null, queue: [], idle: new Set() }
    GATES.set(key, entry)
  }
  return entry
}

/** @param {string} key @param {GateEntry} entry */
function pruneEntry(key, entry) {
  if (entry.foreground === 0 && entry.active === null && entry.queue.length === 0 && entry.idle.size === 0 && GATES.get(key) === entry) {
    GATES.delete(key)
  }
}

/** @param {any} target */
function prune(target) {
  const key = gateKey(target)
  if (key === null) return
  const entry = GATES.get(key)
  if (entry) pruneEntry(key, entry)
}

/** @param {any} target @returns {boolean} */
export function isForegroundActive(target) {
  const entry = entryFor(target)
  return entry !== null && entry.foreground > 0
}

/** @param {any} target @returns {boolean} */
export function isBackgroundActive(target) {
  const key = gateKey(target)
  const entry = key === null ? undefined : GATES.get(key)
  return Boolean(entry && entry.active !== null)
}

/**
 * Whether `token` owns the currently active background section for `target`.
 * This is the ownership/reentrancy check for work already running inside its
 * own `runInBackground` section.
 * @param {any} target
 * @param {any} token
 * @returns {boolean}
 */
export function isBackgroundOwner(target, token) {
  if (token === null || token === undefined) return false
  const key = gateKey(target)
  if (key === null) return false
  const entry = GATES.get(key)
  return Boolean(entry && entry.active !== null && entry.active.token === token)
}

/**
 * Enter one foreground section for the repository behind `target`. Increments
 * synchronously, so no background section can start from this point on, skips
 * queued background waiters, then waits for any background section already in
 * flight to settle. Never throws.
 * @param {any} target
 * @returns {Promise<void>}
 */
export async function beginForeground(target) {
  const key = gateKey(target)
  if (key === null) return
  const entry = entryFor(target)
  if (!entry) return
  entry.foreground += 1
  if (entry.queue.length > 0) {
    const waiting = entry.queue.splice(0)
    for (const item of waiting) item.resolve({ ran: false, reason: 'foreground' })
  }
  while (entry.active !== null) {
    await entry.active.promise
  }
}

/**
 * Leave one foreground section. Only the last holder notifies deferred
 * background work registered through `whenForegroundIdle`.
 * @param {any} target
 */
export function endForeground(target) {
  const key = gateKey(target)
  if (key === null) return
  const entry = GATES.get(key)
  if (!entry || entry.foreground <= 0) return
  entry.foreground -= 1
  if (entry.foreground > 0) return
  const callbacks = [...entry.idle]
  entry.idle.clear()
  for (const callback of callbacks) {
    try {
      callback()
    } catch {
      // deferred background work is best effort and never fails the foreground call
    }
  }
  pruneEntry(key, entry)
}

/**
 * Register a callback that runs once the repository's foreground sections all
 * settle. When already idle it is scheduled on a microtask.
 * @param {any} target
 * @param {() => void} callback
 */
export function whenForegroundIdle(target, callback) {
  const entry = entryFor(target)
  if (!entry) {
    queueMicrotask(() => {
      try { callback() } catch { /* best effort */ }
    })
    return
  }
  if (entry.foreground === 0) {
    queueMicrotask(() => {
      try { callback() } catch { /* best effort */ }
    })
    return
  }
  entry.idle.add(callback)
}

/** @param {string} key @param {GateEntry} entry */
function pump(key, entry) {
  if (entry.active !== null) return
  if (entry.foreground > 0) {
    if (entry.queue.length > 0) {
      const waiting = entry.queue.splice(0)
      for (const item of waiting) item.resolve({ ran: false, reason: 'foreground' })
    }
    pruneEntry(key, entry)
    return
  }
  const next = entry.queue.shift()
  if (!next) {
    pruneEntry(key, entry)
    return
  }
  startBackground(key, entry, next.task).then(next.resolve, next.reject)
}

/**
 * Start one background section. `task` receives the opaque ownership token for
 * this section; reentrant foreground work already inside it carries that token.
 * @template T
 * @param {string} key
 * @param {GateEntry} entry
 * @param {(owner: object) => Promise<T>} task
 * @returns {Promise<{ ran: true, value: T }>}
 */
function startBackground(key, entry, task) {
  const token = {}
  let release = () => {}
  const promise = new Promise((resolve) => { release = () => resolve(undefined) })
  entry.active = { token, promise }
  /** @type {Promise<{ ran: true, value: T }>} */
  const running = (async () => {
    try {
      return { ran: true, value: await task(token) }
    } finally {
      if (entry.active !== null && entry.active.token === token) entry.active = null
      release()
      pump(key, entry)
    }
  })()
  return running
}

/**
 * Run one automatic background section for `target`. Serializes with other
 * background sections per repository (queueing behind the active one), skips
 * while any foreground section is active, and passes the section's ownership
 * token to `task`. An error from `task` rejects after the active section is
 * released and the next queued writer (if any) has been pumped.
 * @template T
 * @param {any} target
 * @param {(owner: object) => Promise<T>} task
 * @returns {Promise<{ ran: true, value: T } | { ran: false, reason: 'foreground' }>}
 */
export async function runInBackground(target, task) {
  const key = gateKey(target)
  if (key === null) return { ran: true, value: await task({}) }
  const entry = entryFor(target)
  if (!entry) return { ran: true, value: await task({}) }
  if (entry.foreground > 0) return { ran: false, reason: 'foreground' }
  if (entry.active !== null || entry.queue.length > 0) {
    return new Promise((resolve, reject) => entry.queue.push({ task, resolve, reject }))
  }
  return startBackground(key, entry, task)
}
