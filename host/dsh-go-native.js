// ADR 0023 / #360: optional read-only DSH Go native registration.
//
// The Host half only appears when the host exposes the DSH Go plugin bridge
// (`ctx.dshGo`). It is discovered through `ctx.inject(['dshGo'], ...)` — never
// through a top-level `inject` entry — so DSH Web and hosts without the bridge
// load this package exactly as before and register nothing.
//
// Two native surfaces are registered, both read-only:
//   panel('tower-overview', { view, data }) -> bounded overview model/builder
//   strip('tower-strip', dataFn)            -> bounded one-line status model
//
// Both feeds lazily resolve the existing `towerUi` Host service for every
// read and call `snapshot({ sessionId, limit: 20 }, signal)` only for the
// subscription's own session scope. No write service is imported or called,
// no Tower state file is opened, and no `on(id)` handler exists: the manifest
// action opens the panel with a static effect. Initial data is emitted after
// the first immediate read; while subscribed a fixed 2 s interval re-reads
// (never overlapping, skipped while a read is in flight) and emits only when
// the serialized payload changed. Cancel and disposal clear the timer, abort
// the in-flight read and discard late results. Failures degrade to the honest
// unavailable model instead of throwing through the bridge.
// @ts-check
import {
  buildOverviewData,
  buildOverviewView,
  buildStripData,
} from '../domain/dsh-go-native.js'

/** Manifest contribution ids (kept in one place for registration and tests). */
export const DSH_GO_OVERVIEW_PANEL_ID = 'tower-overview'
export const DSH_GO_STRIP_ID = 'tower-strip'
export const DSH_GO_OPEN_ACTION_ID = 'tower-open'

/** Fixed bounded refresh interval; deliberately not a config key. */
export const DSH_GO_REFRESH_INTERVAL_MS = 2000
/** Fixed bounded snapshot page size; never requests unbounded data. */
export const DSH_GO_SNAPSHOT_LIMIT = 20
/**
 * Exact optional dependency array; the `ctx.inject` call also spells
 * `['dshGo']` literally so static scans see it. `dshGo?` is never used.
 */
export const DSH_GO_INJECT_DEPENDENCY = Object.freeze(['dshGo'])

/**
 * @typedef {{
 *   setInterval: (callback: () => void, ms: number) => any,
 *   clearInterval: (handle: any) => void,
 * }} DshGoScheduler
 */

/**
 * @typedef {{
 *   getTowerUi?: () => any,
 *   scheduler?: DshGoScheduler,
 *   warn?: (message: string) => void,
 * }} DshGoNativeOptions
 */

/** @type {DshGoScheduler} */
const DEFAULT_SCHEDULER = Object.freeze({
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle),
})

/**
 * Report a contained registration failure through the provided warning sink
 * or the Host console. Reporting is best-effort and must never throw.
 * @param {unknown} error
 * @param {{ warn?: (message: string) => void }} [options]
 */
function reportRegistrationError(error, options = {}) {
  const sink =
    typeof options.warn === 'function'
      ? options.warn
      : typeof console !== 'undefined' && typeof console.warn === 'function'
        ? console.warn.bind(console)
        : null
  if (typeof sink !== 'function') return
  try {
    const message = /** @type {any} */ (error)?.message ?? error
    sink(`[dsh-tower] dshGo native registration skipped: ${String(message)}`)
  } catch {
    // A reporting sink must not break plugin activation either.
  }
}

/**
 * Pick the scheduler from options, falling back to the Host timers when the
 * injected object is incomplete.
 * @param {DshGoNativeOptions} options
 * @returns {DshGoScheduler}
 */
function schedulerFrom(options) {
  const scheduler = options.scheduler
  if (
    scheduler &&
    typeof scheduler.setInterval === 'function' &&
    typeof scheduler.clearInterval === 'function'
  ) {
    return scheduler
  }
  return DEFAULT_SCHEDULER
}

/**
 * Start one bounded read-only data feed for a panel or strip subscription.
 *
 * @param {'overview' | 'strip'} kind
 * @param {any} scope bridge scope for this subscription (only `sessionId` is read)
 * @param {(data: any) => void} emit bridge emit callback for a full data payload
 * @param {any} caps data callback caps (`{ protocol, locale }`)
 * @param {DshGoNativeOptions} [options]
 * @returns {() => void} idempotent cancel function
 */
export function startDshGoFeed(kind, scope, emit, caps, options = {}) {
  if (typeof emit !== 'function') return () => {}
  const locale = caps && typeof caps === 'object' ? caps.locale : undefined
  const build =
    kind === 'strip'
      ? (/** @type {unknown} */ snapshot) => buildStripData(snapshot, locale)
      : (/** @type {unknown} */ snapshot) => buildOverviewData(snapshot, locale)
  const unavailable = () => build(null)
  const sessionId =
    scope && typeof scope === 'object' && typeof scope.sessionId === 'string' && scope.sessionId.trim() !== ''
      ? scope.sessionId
      : null

  let active = true
  let inFlight = false
  /** @type {any} */
  let timer = null
  let lastSerialized
  const controller = typeof AbortController === 'function' ? new AbortController() : null

  /**
   * Emit only when the complete data payload actually changed. Serialization
   * also proves the payload is plain JSON; a failure is contained.
   * @param {any} data
   */
  const publish = (data) => {
    if (!active) return
    let serialized
    try {
      serialized = JSON.stringify(data)
    } catch {
      return
    }
    if (serialized === undefined || serialized === lastSerialized) return
    lastSerialized = serialized
    try {
      emit(data)
    } catch {
      // The bridge owns the subscription; an emit failure never escapes.
    }
  }

  const clearTimer = () => {
    if (timer === null) return
    const handle = timer
    timer = null
    try {
      schedulerFrom(options).clearInterval(handle)
    } catch {
      // Clearing an already-released timer is harmless.
    }
  }

  const stop = () => {
    if (!active) return
    active = false
    clearTimer()
    if (controller) {
      try {
        controller.abort()
      } catch {
        // Abort is best-effort; the active flag still discards late results.
      }
    }
  }

  // A scope without a session id must never read another session or repository.
  if (sessionId === null) {
    publish(unavailable())
    return stop
  }

  /**
   * Resolve the read-only projection lazily for each read. A missing or
   * throwing resolver degrades to the unavailable model.
   * @returns {any}
   */
  const resolveTowerUi = () => {
    try {
      return typeof options.getTowerUi === 'function' ? options.getTowerUi() : undefined
    } catch {
      return undefined
    }
  }

  /** One non-overlapping read; results after cancellation are discarded. */
  const read = () => {
    if (!active || inFlight) return
    const service = resolveTowerUi()
    if (!service || typeof service.snapshot !== 'function') {
      publish(unavailable())
      return
    }
    inFlight = true
    void (async () => {
      try {
        let pending
        try {
          pending = service.snapshot(
            { sessionId, limit: DSH_GO_SNAPSHOT_LIMIT },
            controller ? controller.signal : undefined,
          )
        } catch {
          if (active) publish(unavailable())
          return
        }
        const snapshot = await pending
        if (!active) return
        let data
        try {
          data = build(snapshot)
        } catch {
          data = unavailable()
        }
        publish(data)
      } catch {
        // Rejected reads, aborted reads and malformed thenables all degrade.
        if (active) publish(unavailable())
      } finally {
        inFlight = false
      }
    })()
  }

  // Arm the fixed bounded refresh, then start the immediate first read. A
  // timer handle is always unreffed when the Host provides `unref`.
  const scheduler = schedulerFrom(options)
  try {
    const handle = scheduler.setInterval(read, DSH_GO_REFRESH_INTERVAL_MS)
    if (handle !== null && handle !== undefined) {
      timer = handle
      if (typeof handle.unref === 'function') handle.unref()
    }
  } catch {
    timer = null
  }
  read()
  return stop
}

/**
 * Register the two read-only surfaces on an already-resolved bridge service.
 * Returns a disposer that withdraws both registrations and is safe to call
 * more than once. Never throws: registration failures are contained and
 * reported, so core Tower activation is unaffected.
 *
 * @param {any} inner injected context providing `dshGo` (property or `get`) and `get('towerUi')`
 * @param {DshGoNativeOptions} [options]
 * @returns {() => void}
 */
export function registerDshGoBridge(inner, options = {}) {
  /** @type {any} */
  let bridge
  try {
    bridge = inner && inner.dshGo !== undefined
      ? inner.dshGo
      : inner && typeof inner.get === 'function'
        ? inner.get('dshGo')
        : undefined
  } catch (error) {
    reportRegistrationError(error, options)
    return () => {}
  }
  if (!bridge || (typeof bridge !== 'object' && typeof bridge !== 'function')) return () => {}
  if (typeof bridge.panel !== 'function' && typeof bridge.strip !== 'function') return () => {}

  /** @type {Array<() => void>} */
  const disposers = []
  /** Active feed cancellers created by this registration's data callbacks. */
  const feedCancels = new Set()
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    for (const cancel of [...feedCancels]) {
      try {
        cancel()
      } catch {
        // Cancellation is best-effort and idempotent.
      }
    }
    feedCancels.clear()
    for (const release of disposers.reverse()) {
      try {
        release()
      } catch {
        // Withdrawal is best-effort and idempotent.
      }
    }
    disposers.length = 0
  }

  /**
   * Track one subscription feed so withdrawing the registration also cancels
   * its timer and in-flight read, even when the bridge does not call back.
   * @param {() => () => void} start
   * @returns {() => void}
   */
  const trackFeed = (start) => {
    let cancel = () => {}
    try {
      cancel = start()
    } catch (error) {
      reportRegistrationError(error, options)
      return () => {}
    }
    let finished = false
    const release = () => {
      if (finished) return
      finished = true
      feedCancels.delete(release)
      try {
        cancel()
      } catch {
        // Feed cancellation never throws through this wrapper.
      }
    }
    feedCancels.add(release)
    return release
  }

  const getTowerUi =
    typeof options.getTowerUi === 'function'
      ? options.getTowerUi
      : () => {
          try {
            return inner && typeof inner.get === 'function' ? inner.get('towerUi') : undefined
          } catch {
            return undefined
          }
        }
  /** @type {DshGoNativeOptions} */
  const feedOptions = {
    getTowerUi,
    scheduler: options.scheduler,
    warn: options.warn,
  }

  try {
    if (typeof bridge.panel === 'function') {
      const release = bridge.panel(DSH_GO_OVERVIEW_PANEL_ID, {
        view: (_scope, caps) => buildOverviewView(caps),
        data: (scope, emit, caps) =>
          trackFeed(() => startDshGoFeed('overview', scope, emit, caps, feedOptions)),
      })
      if (typeof release === 'function') disposers.push(release)
    }
    if (typeof bridge.strip === 'function') {
      const release = bridge.strip(DSH_GO_STRIP_ID, (scope, emit, caps) =>
        trackFeed(() => startDshGoFeed('strip', scope, emit, caps, feedOptions)),
      )
      if (typeof release === 'function') disposers.push(release)
    }
  } catch (error) {
    dispose()
    reportRegistrationError(error, options)
    return () => {}
  }
  return dispose
}

/**
 * Install the optional DSH Go native integration for the plugin lifetime.
 *
 * The returned disposer stops any active registration and cancels every feed
 * started by it; the injected callback is tied into the injected scope's
 * effects when available. Hosts without `ctx.inject` or without the `dshGo`
 * bridge simply never call the callback and keep the ordinary Web behavior.
 *
 * @param {any} ctx Cordis plugin context (or a test double with `inject`)
 * @param {DshGoNativeOptions} [options]
 * @returns {() => void} idempotent disposer for plugin teardown
 */
export function installDshGoNative(ctx, options = {}) {
  if (!ctx || typeof ctx.inject !== 'function') return () => {}
  let currentDispose = null
  let stopped = false

  const stopAll = () => {
    if (stopped) {
      // Let a repeat teardown re-run the active registration cleanup only if
      // one somehow survived; normal calls after the first are no-ops.
      return
    }
    stopped = true
    const dispose = currentDispose
    currentDispose = null
    if (typeof dispose === 'function') {
      try {
        dispose()
      } catch {
        // Teardown never throws.
      }
    }
  }

  try {
    // Exact optional service name: `['dshGo']`, never `['dshGo?']`, and never a
    // top-level `inject` entry on the plugin.
    ctx.inject(['dshGo'], (inner) => {
      if (stopped) return
      // A reload may invoke the injected callback again in the same plugin
      // scope: withdraw the previous registration before replacing it.
      if (currentDispose !== null) {
        const previous = currentDispose
        currentDispose = null
        try {
          previous()
        } catch {
          // Replacing a registration never throws.
        }
      }
      let registeredDispose = () => {}
      try {
        const outerGet = typeof ctx.get === 'function' ? ctx.get.bind(ctx) : null
        const getTowerUi =
          typeof options.getTowerUi === 'function'
            ? options.getTowerUi
            : () => {
                try {
                  if (inner && typeof inner.get === 'function') {
                    const service = inner.get('towerUi')
                    if (service !== undefined) return service
                  }
                } catch {
                  // fall through to the outer context lookup
                }
                try {
                  return outerGet ? outerGet('towerUi') : undefined
                } catch {
                  return undefined
                }
              }
        registeredDispose = registerDshGoBridge(inner, { ...options, getTowerUi })
      } catch (error) {
        reportRegistrationError(error, options)
        return
      }
      currentDispose = registeredDispose
      if (inner && typeof inner.effect === 'function') {
        try {
          inner.effect(() => () => {
            if (currentDispose === registeredDispose) currentDispose = null
            try {
              registeredDispose()
            } catch {
              // Already released with the plugin lifetime.
            }
          })
        } catch {
          // The outer plugin disposer still withdraws the registration.
        }
      }
    })
  } catch (error) {
    reportRegistrationError(error, options)
  }
  return stopAll
}
