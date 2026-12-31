// #470 process-local foreground/background serialization gate.
//
// A mutating foreground tower call (the Host tool wrapper, facade or direct
// merge/teardown entry) holds one foreground section for its repository from
// before it reads a state revision until it settles. Tower-owned automatic
// background writers (the scheduler drain and the roster watchdog pass) run
// inside `runInBackground`, which refuses to start while a foreground section
// is active; `beginForeground` waits for an already-running background section
// to settle before the foreground caller reads state. The background caller
// can register an idle retry through `whenForegroundIdle`, so its work is
// delayed, never lost. This serializes only Tower's own background work:
// external state writers are unaffected and still lose the caller's revision
// CAS with the existing fail-closed `stale-base` result.
// @ts-check

/** @typedef {{ foreground: number, active: Set<Promise<void>>, idle: Set<() => void> }} GateEntry */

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
    entry = { foreground: 0, active: new Set(), idle: new Set() }
    GATES.set(key, entry)
  }
  return entry
}

/** @param {any} target */
function prune(target) {
  const key = gateKey(target)
  if (key === null) return
  const entry = GATES.get(key)
  if (!entry) return
  if (entry.foreground === 0 && entry.active.size === 0 && entry.idle.size === 0) GATES.delete(key)
}

/** @param {any} target @returns {boolean} */
export function isForegroundActive(target) {
  const entry = entryFor(target)
  return entry !== null && entry.foreground > 0
}

/**
 * Enter one foreground section for the repository behind `target`. Increments
 * synchronously, so no background section can start from this point on, then
 * waits for any background section already in flight to settle. Never throws.
 * @param {any} target
 * @returns {Promise<void>}
 */
export async function beginForeground(target) {
  const entry = entryFor(target)
  if (!entry) return
  entry.foreground += 1
  while (entry.active.size > 0) {
    await Promise.allSettled([...entry.active])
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
  prune(target)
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

/**
 * Run one bounded automatic background section for `target`. Returns
 * `{ ran:false, reason:'foreground' }` without invoking `task` while a
 * foreground section is active, otherwise `{ ran:true, value }`. An error from
 * `task` rejects after the active section is released.
 * @template T
 * @param {any} target
 * @param {() => Promise<T>} task
 * @returns {Promise<{ ran: true, value: T } | { ran: false, reason: 'foreground' }>}
 */
export async function runInBackground(target, task) {
  const entry = entryFor(target)
  if (!entry) return { ran: true, value: await task() }
  if (entry.foreground > 0) return { ran: false, reason: 'foreground' }
  /** @type {() => void} */
  let release = () => {}
  const active = new Promise((resolve) => { release = () => resolve(undefined) })
  entry.active.add(active)
  try {
    return { ran: true, value: await task() }
  } finally {
    entry.active.delete(active)
    release()
    prune(target)
  }
}
