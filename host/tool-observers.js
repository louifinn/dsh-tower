// Cross-cutting tool observers (W5-A): the read-only views a tool handler needs
// but does not own. Ownership snapshots, roster activity observation, test
// discovery, batch receipt verification and the interrupt helper live here so
// the registration aggregator stays a table of register calls.
import path from 'node:path'
import crypto from 'node:crypto'
import { TowerToolError } from '../domain/errors.js'
import {
  PARENT_STATUS_OK,
  ROSTER_ACTIVITY,
  isRunningActivity,
} from '../domain/vocabulary.js'
import { ROSTER_INACTIVE_STATES } from '../domain/roster.js'
import { readOwnership } from './ownership.js'
import { readDiscoveryConfig, normalizeDiscovery, runDiscovery } from '../adapters/tests.js'
import { fsp } from '../adapters/store-fs.js'
import { callContext, withCallContext } from '../adapters/call-context.js'
import { componentEnabled, disabledReason } from './capability-registry.js'
import { recordInterruptRequest, retireGoneEntry } from '../app/attempts.js'
import {
  OBSERVATION_DEADLINE_MS,
  OBSERVE_DEADLINE_MS,
  OBSERVE_PER_PARENT_MS,
  observationBounds,
  asCancelled,
  assertNotCancelled,
  cancelledError,
  isCancelled,
} from './tool-deadline.js'

// The reader's own deadline is defined in `tool-deadline.js` (#286 Task E): the
// declared `tower_init` budget must count the same 20000ms per-parent term, and
// one constant in one module is what keeps the reader and the declaration from
// drifting. The whole-run budget (#239) and the spawn pre-flight share (#316)
// live in the same table. Re-exported here because the watchdog, the spawn
// pre-flight and the observation tests read them from the reader they exercise.
export { OBSERVATION_DEADLINE_MS, OBSERVE_DEADLINE_MS, OBSERVE_PER_PARENT_MS }

// #240: the per-call facts every step of one tool call would otherwise resolve
// again. The frame is ambient (AsyncLocalStorage) because the layers that resolve
// a repository (`adapters/git.js`) and open a Tower (`host/tool-runtime.js`) are
// not all on the handler's call stack: authorization runs before the handler and
// its workspace-lock hook resolves the repository again. One frame per call lets
// both steps share the resolution, the Tower instance and the parsed state,
// without every layer threading a context argument through its public shape.
// These helpers live here, not in tool-runtime.js, because that file is close to
// the 800-line aggregate ceiling (scripts/architecture.mjs).
//
// The frame never carries `signal`: the pre-handler steps run in a frame without
// it, exactly as before #240, so the #245 cancellation phases are unchanged. The
// handler runs in a derived frame that adds the signal.

/** @param {string} tool */
export function createCallFrame(tool) {
  return { tool, towers: new Map(), repoResolutions: new Map() }
}

/**
 * Run the pre-handler part of one call (repository resolution, authorization,
 * workspace lock) in the frame.
 * @param {any} frame
 * @param {() => Promise<any>} fn
 */
export function withToolFrame(frame, fn) {
  return withCallContext(frame, fn)
}

/**
 * Run the handler in a derived frame that keeps the shared maps and adds the
 * ambient cancellation signal (#245).
 * @param {any} frame
 * @param {any} exec
 * @param {() => Promise<any>} fn
 */
export function withHandlerFrame(frame, exec, fn) {
  return withCallContext({ ...frame, signal: exec?.signal }, fn)
}

/**
 * Open (or reuse) the Tower for one repository within the current call. The
 * promise is memoised before it settles so concurrent steps share one open, and
 * a rejected open is dropped: a degraded authorization open must not turn the
 * handler's own attempt into a cached failure.
 * @param {(repoRoot: string) => Promise<any>} open
 * @param {string} repoRoot
 */
export function openTowerInCall(open, repoRoot) {
  const frame = callContext()
  const memo = frame?.towers instanceof Map ? frame.towers : null
  const key = memo && typeof repoRoot === 'string' && repoRoot.length > 0 ? path.resolve(repoRoot) : null
  if (key !== null) {
    const pending = memo.get(key)
    if (pending !== undefined) return pending
  }
  // #240: share one parsed state document only for the read-only inspector. A
  // two-phase write prepares against a revision and revalidates it after its git
  // work; letting another step on the same instance mutate that document in
  // place would erase the mismatch the guard exists to catch, so every other
  // tool keeps a fresh document per load.
  const readOnly = frame?.tool === 'tower_inspect'
  const opened = open(repoRoot).then((tower) => {
    if (tower !== null && typeof tower === 'object') tower.stateMemo = readOnly
    return tower
  })
  if (key === null) return opened
  memo.set(key, opened)
  opened.then(
    (tower) => {
      const root = typeof tower?.root === 'string' ? path.resolve(tower.root) : null
      if (root !== null && memo.get(key) === opened && !memo.has(root)) memo.set(root, opened)
    },
    () => {
      if (memo.get(key) === opened) memo.delete(key)
    },
  )
  return opened
}

// #239: how many parent catalogs one observation reads at once. One parent read
// validates against its whole session log (seconds to tens of seconds on a
// large Host), so overlapping a few bounds the wall clock of a multi-parent
// observation without fanning out against the subagent service. A code
// constant, not a config key: it is a property of the reader, not an operator
// tuning knob.
const OBSERVE_CONCURRENCY = 4

// #239/#316: the observation's own bounds (a 20000 ms read inside a 30000 ms
// observation, and the share of a spawn pre-flight's budget) live next to the
// deadline table that derives them (`host/tool-deadline.js`) and are re-exported
// above. Keeping the arithmetic there is what lets the spawn pre-flight bound
// its read by a budget the reader never hard-codes.

// #286: the watchdog's last-tick facts, read by the doctor row. Module state,
// not a tool result: the tick runs on a timer no tool handler owns.
// #239: the counters are scoped to one repository. A skip or a hang is a fact
// about the catalogs that repository's pass touched; another repository's health
// must never inherit it, and a healthy pass must be able to clear it.
/**
 * @typedef {{ completed: number, skipped: number, hung: number }} ObservationCounters
 * @type {{ inFlight: boolean, last: null | Record<string, any>, counters: { started: number, completed: number, skipped: number, hung: number }, byRepo: Map<string, { last: null | Record<string, any>, counters: ObservationCounters }> }}
 */
const observationTicks = {
  inFlight: false,
  last: null,
  counters: { started: 0, completed: 0, skipped: 0, hung: 0 },
  byRepo: new Map(),
}

/** The per-repository record a doctor read uses, keyed by the repository root. */
function repoObservationTicks(repoRoot) {
  const key = String(repoRoot)
  let entry = observationTicks.byRepo.get(key)
  if (!entry) {
    entry = { last: null, counters: { completed: 0, skipped: 0, hung: 0 } }
    observationTicks.byRepo.set(key, entry)
  }
  return entry
}
/** A pass that was refused or cut short, as opposed to an ordinary healthy beat. */
function skippedPass(facts) {
  const skipped = typeof facts.skipped === 'string' ? facts.skipped : null
  return Boolean(skipped && skipped !== 'ok' && skipped !== 'no-live-workers' && skipped !== 'no-repos' && skipped !== 'disabled')
}

/** A pass that left at least one parent unread (or hit the watchdog's deadline). */
function hungPass(facts) {
  const skipped = typeof facts.skipped === 'string' ? facts.skipped : null
  return (
    Number(facts.hung) > 0 ||
    Number(facts.unfinished) > 0 ||
    Number(facts.timedOut) > 0 ||
    skipped === 'deadline' ||
    skipped === 'observe-timeout'
  )
}

/** Mark one watchdog tick as started, so a health read can tell a slow tick from a dead one. */
export function beginObservationTick() {
  observationTicks.inFlight = true
  observationTicks.counters.started += 1
}

/**
 * Record the facts of the tick that just finished; with a repository root they
 * are also filed under it, which is what the doctor row reads.
 * @param {Record<string, any>} facts
 * @param {string | null} [repoRoot]
 */
export function recordObservationTick(facts = {}, repoRoot = null) {
  if (repoRoot !== null && repoRoot !== undefined) {
    const entry = repoObservationTicks(repoRoot)
    entry.last = { at: Date.now(), ...facts }
    entry.counters.completed += 1
    if (skippedPass(facts)) entry.counters.skipped += 1
    if (hungPass(facts)) entry.counters.hung += 1
    return
  }
  observationTicks.inFlight = false
  observationTicks.last = { at: Date.now(), ...facts }
  observationTicks.counters.completed += 1
  if (skippedPass(facts)) observationTicks.counters.skipped += 1
  if (hungPass(facts)) observationTicks.counters.hung += 1
}

/**
 * Count a pass the single-flight latch refused: a skip, not a completed tick. A
 * refused beat belongs to no repository — the pass it collided with filed its own
 * facts — so the count stays process-wide unless a caller names a repository.
 * @param {string | null} [repoRoot]
 */
export function noteObservationSkip(repoRoot = null) {
  observationTicks.counters.skipped += 1
  if (repoRoot !== null && repoRoot !== undefined) repoObservationTicks(repoRoot).counters.skipped += 1
}

/** Read the counters without starting a tick: scoped to a repository root, else process-wide. */
export function observationTickStatus(repoRoot = null) {
  if (repoRoot !== null && repoRoot !== undefined) {
    const entry = observationTicks.byRepo.get(String(repoRoot)) ?? null
    return {
      inFlight: observationTicks.inFlight,
      scoped: true,
      last: entry === null ? null : { ...entry.last },
      counters: entry === null ? { completed: 0, skipped: 0, hung: 0 } : { ...entry.counters },
      global: { ...observationTicks.counters },
    }
  }
  return {
    inFlight: observationTicks.inFlight,
    last: observationTicks.last === null ? null : { ...observationTicks.last },
    counters: { ...observationTicks.counters },
  }
}

/** Last-pass shapes the doctor must warn about: it timed out, failed, or left a parent unread. */
const DEGRADED_SKIPS = new Set(['deadline', 'observe-timeout', 'failed', 'catalog-unknown'])

/**
 * #239: warn-only doctor row over one repository's observation record. The
 * verdict follows the last completed pass for that repository: a skipped or hung
 * pass warns, and the next healthy pass clears it while the lifetime counters
 * stay in the detail. The row is never a `fail` — health cannot depend on a
 * remote catalog timing out.
 * @param {{ inFlight?: boolean, scoped?: boolean, counters?: { started?: number, completed?: number, skipped?: number, hung?: number }, global?: { started?: number, completed?: number, skipped?: number, hung?: number }, last?: null | Record<string, any> }} status
 */
export function catalogObservationCheck(status) {
  const id = 'catalog-observations'
  const counters = status?.counters ?? {}
  const completed = Number(counters.completed) || 0
  const skipped = Number(counters.skipped) || 0
  const hung = Number(counters.hung) || 0
  const last = status?.last ?? null
  const scope = status?.scoped ? ' for this repository' : ''
  const facts = last
    ? `; last tick read ${Number(last.parents) || 0} parent catalog(s) in ${milliseconds(last.durationMs)}` +
      `${Number(last.timedOut) ? `, ${Number(last.timedOut)} timed out` : ''}` +
      `${Number(last.unfinished) ? `, ${Number(last.unfinished)} unfinished` : ''}` +
      `${Number(last.failed) ? `, ${Number(last.failed)} failed` : ''}` +
      `${last.skipped && last.skipped !== 'ok' ? `, skipped: ${last.skipped}` : ''}`
    : ''
  const globalSkipped = Number(status?.global?.skipped) || 0
  const globalHung = Number(status?.global?.hung) || 0
  const hostWide = status?.global && (globalSkipped > 0 || globalHung > 0)
    ? `; process-wide ${globalSkipped} skipped, ${globalHung} hung (a refused beat belongs to no repository)`
    : ''
  const detail = `${completed} completed, ${skipped} skipped, ${hung} hung${scope}${facts}${hostWide}`
  const degraded =
    last !== null &&
    (Number(last.timedOut) > 0 ||
      Number(last.unfinished) > 0 ||
      Number(last.failed) > 0 ||
      DEGRADED_SKIPS.has(String(last.skipped ?? '')))
  if (!degraded) {
    const verdict = last ? 'the last completed pass was clean' : 'no catalog observation has completed yet for this repository'
    return {
      id,
      status: 'pass',
      detail: `${detail}; ${verdict}${status?.inFlight ? ' and a tick is running now' : ''}`,
    }
  }
  return {
    id,
    status: 'warn',
    detail: `${detail}; a skipped or hung observation is not evidence about any roster row`,
    action:
      'catalog observation is degraded: check that the Host subagent service answers, re-run tower_inspect view:"roster" for the rows in play, and use the adopt retireUnreadable operator confirmation only for a row whose parent stays unreadable',
  }
}

/** Render a millisecond count compactly for the observation row. */
function milliseconds(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return 'an unknown duration'
  return `${Math.max(0, Math.round(ms))}ms`
}

/**
 * The `observation` doctor check over the roster watchdog's last-tick counters
 * (#286). A timed-out tick is a warning, never a pass: the tick did not read
 * every parent, so it could not confirm any absence. In-flight is reported as
 * state, not as health: the counters describe the last completed tick.
 * @param {{ inFlight?: boolean, last?: null | { durationMs?: number, parents?: number, timedOut?: number, repos?: number, skipped?: string | null, failed?: number } }} status
 */
export function observationTickCheck(status) {
  const id = 'observation'
  const last = status?.last
  if (!last) return { id, status: 'pass', detail: 'no roster-watchdog tick has completed in this process yet' }
  const timedOut = Number(last.timedOut) || 0
  const parents = Number(last.parents) || 0
  const detail = [
    `last tick ${milliseconds(last.durationMs)} read ${parents} parent catalog(s)`,
    `${timedOut} timed out`,
    ...(Number(last.repos) ? [`${Number(last.repos)} watched repo(s)`] : []),
    ...(Number(last.failed) ? [`${Number(last.failed)} failed`] : []),
    // `skipped: 'ok'` is the healthy tick's ordinary reason, not a skip the
    // operator can act on (#F163 N250.6): a fresh pass renders no skip line.
    ...(last.skipped && last.skipped !== 'ok' ? [`skipped: ${last.skipped}`] : []),
    ...(status?.inFlight ? ['a tick is running now'] : []),
  ].join('; ')
  if (timedOut > 0 || last.skipped === 'deadline' || last.skipped === 'observe-timeout') {
    return {
      id,
      status: 'warn',
      detail: `${detail}; the timed-out tick confirmed no absence and wrote nothing`,
      action:
        'a parent catalog read hit the watchdog deadline, so that tick confirmed no absence and wrote nothing; re-run the health check once the Host responds, and retire a row whose parent stays unreadable only through the adopt step with its retireUnreadable operator confirmation',
    }
  }
  return { id, status: 'pass', detail }
}

/**
 * Reject as soon as `signal` aborts, even when the read ignores the signal it
 * was handed. A Host that honors the signal settles either way; one that does
 * not must not keep the caller waiting (#286).
 * @param {Promise<any>} promise
 * @param {AbortSignal} [signal]
 */
function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('observation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** A positive whole-run/per-parent override, else the reader default. */
function positiveDeadline(value, fallback) {
  const requested = Number(value)
  return Number.isFinite(requested) && requested > 0 ? requested : fallback
}

/**
 * #239: the parent ids one observation covers. `options.parents` names them
 * directly (a caller that already selected rows must not pay a second roster
 * read); otherwise the roster supplies them, filtered by `options.missions`
 * exactly as `observeActivity` always has.
 * @param {any} tower
 * @param {{ parents?: string[] | undefined, missions?: string[] | undefined }} [options]
 * @returns {Promise<string[]>}
 */
async function observationParents(tower, options = {}) {
  if (Array.isArray(options.parents)) {
    return [...new Set(options.parents.map((parent) => (typeof parent === 'string' ? parent : '')).filter(Boolean))]
  }
  const view = await tower.rosterView()
  const inPlay = options.missions
  const rows = Array.isArray(inPlay)
    ? view.roster.filter(
        (entry) =>
          inPlay.includes(String(entry.missionId)) && !ROSTER_INACTIVE_STATES.includes(entry.state),
      )
    : view.roster
  return [...new Set(rows.map((entry) => entry.parentSessionId).filter(Boolean))]
}

/**
 * #239: the one bounded reader behind every roster observation.
 *
 * A parent catalog read is the expensive part of a decision (the Host validates
 * a parent against its whole session log), so it needs two bounds and a name
 * for what did not finish:
 *   - `perParentMs` (default `OBSERVE_PER_PARENT_MS`, 20000 ms) bounds one read;
 *   - `deadlineMs` (default `OBSERVE_DEADLINE_MS`, 30000 ms) bounds the whole
 *     observation, so a wide roster of slow parents cannot add up to an
 *     unbounded wait;
 *   - `signal` is the caller's cancellation, and parents are read at most
 *     `OBSERVE_CONCURRENCY` at a time.
 *
 * Timeouts and aborts are normal outcomes, never thrown: every requested parent
 * gets one `entries[parent]` row (with the legacy `parentStatus` string, the
 * authority bit, the descendant count and that parent's observed activity), and
 * a parent that did not answer is also named in `unfinished` as
 * `{parent, reason, elapsedMs}` with `reason` `deadline`, `aborted` or
 * `unreadable`. A successful read that returns no descendants is *not*
 * unfinished: the catalog answered, and `authoritative: false` is the #F73
 * absence-of-evidence fact. Only a programming error (a broken roster view)
 * throws.
 *
 * @param {any} ctx
 * @param {any} tower
 * @param {{ signal?: AbortSignal | undefined, deadlineMs?: number | undefined, perParentMs?: number | undefined, parents?: string[] | undefined, missions?: string[] | undefined, tool?: string | undefined }} [options]
 * @returns {Promise<{ entries: Record<string, { status: string, authoritative: boolean, descendants: number | null, activity: Record<string, string> }>, unfinished: Array<{ parent: string, reason: string, elapsedMs: number }>, elapsedMs: number, deadlineMs: number, perParentMs: number, parents: number, timedOut: number }>}
 */
export async function observeCatalog(ctx, tower, options = {}) {
  const startedAt = Date.now()
  const signal = options?.signal
  const deadlineMs = positiveDeadline(options?.deadlineMs, OBSERVE_DEADLINE_MS)
  const perParentMs = positiveDeadline(options?.perParentMs, OBSERVE_PER_PARENT_MS)
  /** @type {Record<string, { status: string, authoritative: boolean, descendants: number | null, activity: Record<string, string> }>} */
  const entries = {}
  /** @type {Array<{ parent: string, reason: string, elapsedMs: number }>} */
  const unfinished = []
  const subagents = ctx.get('subagents')
  // No catalog service: the same empty observation `observeActivity` always
  // returned. Nothing was read, so nothing is named unfinished.
  if (!subagents) {
    return {
      entries,
      unfinished,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      deadlineMs,
      perParentMs,
      parents: 0,
      timedOut: 0,
    }
  }
  const parents = await observationParents(tower, options)
  /** @type {Record<string, number>} */
  const order = Object.fromEntries(parents.map((parent, index) => [parent, index]))
  let timedOut = 0
  const record = (parent, status, authoritative, descendants, activity, reason) => {
    entries[parent] = { status, authoritative, descendants, activity }
    if (reason !== null) unfinished.push({ parent, reason, elapsedMs: Math.max(0, Date.now() - startedAt) })
  }
  const cancelled = (parent) => record(parent, 'unavailable: observation cancelled', false, null, {}, 'aborted')
  const expired = (parent) => {
    timedOut += 1
    record(parent, 'unavailable: observe-timeout', false, null, {}, 'deadline')
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('observation deadline')), deadlineMs)
  timer.unref?.()
  const whole = controller.signal
  const readParent = async (parent) => {
    if (signal?.aborted) return cancelled(parent)
    // The whole-run deadline may have fired while this parent waited in the
    // concurrency pool: it was never read, so it is unfinished, not empty.
    if (whole.aborted) return expired(parent)
    const timeout = AbortSignal.timeout(perParentMs)
    const combined = AbortSignal.any(signal ? [signal, timeout, whole] : [timeout, whole])
    try {
      const descendants = await raceAbort(
        Promise.resolve().then(() => subagents.listDescendants(parent, combined)),
        combined,
      )
      const activity = {}
      for (const row of descendants) activity[String(row.id)] = row.activity ?? ROSTER_ACTIVITY.unknown
      // An empty list is absence of evidence, not evidence of absence (#F73) —
      // and it answered, so it is complete, not unfinished.
      record(parent, PARENT_STATUS_OK, descendants.length > 0, descendants.length, activity, null)
    } catch (error) {
      if (signal?.aborted) return cancelled(parent)
      if (whole.aborted || timeout.aborted) return expired(parent)
      record(parent, `unavailable: ${String(error?.message ?? error)}`, false, null, {}, 'unreadable')
    }
  }
  try {
    const concurrency = Math.min(OBSERVE_CONCURRENCY, parents.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < parents.length) {
        const parent = parents[cursor]
        cursor += 1
        await readParent(parent)
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
  } finally {
    clearTimeout(timer)
  }
  unfinished.sort((a, b) => (order[a.parent] ?? 0) - (order[b.parent] ?? 0))
  return {
    entries,
    unfinished,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    deadlineMs,
    perParentMs,
    parents: parents.length,
    timedOut,
  }
}

/**
 * #239: the additive partial-result envelope a view returns when its catalog
 * observation did not cover every parent. `deadlineMs` is the whole-run budget;
 * the per-parent budget stays on the observation itself.
 * @param {any} observed
 * @returns {{ unfinished: Array<{ parent: string, reason: string, elapsedMs: number }>, elapsedMs: number, deadlineMs: number } | null}
 */
export function observationSummary(observed) {
  const unfinished = Array.isArray(observed?.unfinished) ? observed.unfinished : []
  if (unfinished.length === 0) return null
  return {
    unfinished,
    elapsedMs: Number(observed?.elapsedMs) || 0,
    deadlineMs: Number(observed?.budgetMs ?? observed?.deadlineMs) || 0,
  }
}

/**
 * #239: one bounded observation over the roster rows a delivery decision is
 * about, adapted to the `{activity Map, catalogs Map}` shape `tower_send` has
 * always consumed. The partial envelope rides along, so the caller adds it to
 * its result instead of re-deriving the deadline.
 * @param {any} ctx
 * @param {any} tower
 * @param {Array<{ parentSessionId?: string }>} recipients
 * @param {{ signal?: AbortSignal | undefined, observe?: any, tool?: string | undefined }} [options]
 */
export async function observeDelivery(ctx, tower, recipients, options = {}) {
  const parents = [...new Set(recipients.map((entry) => entry.parentSessionId).filter(Boolean))]
  const observed = await (options.observe ?? observeActivity)(ctx, tower, {
    parents,
    signal: options.signal,
    tool: options.tool,
  })
  const activity = new Map(Object.entries(observed.activity ?? {}))
  const catalogs = new Map(
    Object.entries(observed.catalog ?? {}).map(([parent, entry]) => [
      parent,
      {
        readable: entry.status === PARENT_STATUS_OK,
        rows: Number(entry.descendants) || 0,
        error: entry.status === PARENT_STATUS_OK ? null : String(entry.status).replace(/^unavailable:\s*/, ''),
      },
    ]),
  )
  return { parents, activity, catalogs, partial: observationSummary(observed) }
}

/**
 * Observe catalog activity for the roster rows a caller decides about; read-only.
 *
 * #F73: reaching the catalog and receiving an empty descendant list is not
 * evidence that a roster child stopped: a just-spawned child, a catalog race,
 * or a momentarily empty parent list all produce `[]`. `parentStatus` keeps
 * its legacy meaning ("the parent catalog was reachable") because spawn
 * takeover uses it to choose between "parent unavailable" and "the child is
 * not in the live catalog" (both refusals). `parentAuthoritative` carries the
 * actual evidence bit: true only when the parent answered with at least one
 * descendant, so the watchdog can require it before trusting an absence.
 *
 * #239: reading one parent validates it against its whole session log, so a
 * bulk observation of a large roster is the dominant cost of the tools that
 * make it. The read is delegated to `observeCatalog`: callers keep the maps
 * they always read (`activity`, `parentStatus`, `parentAuthoritative`,
 * `catalog`) and gain `unfinished` / `elapsedMs`, so a partial read is named
 * instead of silently looking complete. `options.missions` names the missions
 * in play (terminal rows can never be live again); `options.parents` lets a
 * caller that already selected rows name their parents without a second roster
 * read. `deadlineMs` keeps its legacy meaning — the per-parent budget — because
 * callers and tests measure that term; an explicit `budgetMs` sizes the whole
 * run instead, and when neither is passed the whole-run budget is
 * `max(OBSERVE_DEADLINE_MS, deadlineMs)` — or the `tower_spawn` share — and is
 * reported as `budgetMs`.
 *
 * #316: the spawn pre-flight's own read is bounded by that pre-flight's budget,
 * not by the reader defaults. A pre-check that knows the resolved budget forwards
 * it as `preflightMs`; the tool's own read passes no bound at all and inherits
 * one from the ambient `tower_spawn` call frame. The derived share is
 * `spawnObservationMs`, so the arithmetic stays next to the deadline table.
 *
 * #286: a timed-out parent is `unavailable: observe-timeout` and
 * non-authoritative — never an empty catalog, so no caller can mistake a dead
 * read for evidence that every child stopped. The returned `timedOut` count
 * lets a caller refuse to act on a partial observation.
 * @param {any} ctx
 * @param {any} tower
 * @param {{ signal?: AbortSignal | undefined, missions?: string[] | undefined, parents?: string[] | undefined, deadlineMs?: number | undefined, perParentMs?: number | undefined, budgetMs?: number | undefined, preflightMs?: number | undefined, tool?: string | undefined }} [options]
 *   `deadlineMs` is the per-parent budget (legacy meaning); `perParentMs` and
 *   `budgetMs` are explicit per-read and whole-run overrides; `preflightMs` is
 *   the spawn pre-flight budget the read lives inside.
 * @returns {Promise<{ activity: Record<string, string>, parentStatus: Record<string, string>, parentAuthoritative: Record<string, boolean>, catalog: Record<string, { status: string, authoritative: boolean, descendants: number | null }>, parents: number, timedOut: number, deadlineMs: number, perParentMs: number, budgetMs: number, unfinished: Array<{ parent: string, reason: string, elapsedMs: number }>, elapsedMs: number }>}
 */
export async function observeActivity(ctx, tower, options = {}) {
  const { perParentMs, budgetMs } = observationBounds(options, { tool: callContext()?.tool, config: tower?.config })
  const observed = await observeCatalog(ctx, tower, {
    signal: options?.signal,
    missions: options?.missions,
    parents: options?.parents,
    deadlineMs: budgetMs,
    perParentMs,
    tool: options?.tool,
  })
  /** @type {Record<string, string>} */
  const activity = {}
  /** @type {Record<string, string>} */
  const parentStatus = {}
  /** @type {Record<string, boolean>} */
  const parentAuthoritative = {}
  /** @type {Record<string, { status: string, authoritative: boolean, descendants: number | null }>} */
  const catalog = {}
  for (const [parent, entry] of Object.entries(observed.entries)) {
    for (const [agentId, state] of Object.entries(entry.activity)) activity[agentId] = state
    parentStatus[parent] = entry.status
    parentAuthoritative[parent] = entry.authoritative
    catalog[parent] = { status: entry.status, authoritative: entry.authoritative, descendants: entry.descendants }
  }
  return {
    activity,
    parentStatus,
    parentAuthoritative,
    catalog,
    parents: observed.parents,
    timedOut: observed.timedOut,
    deadlineMs: perParentMs,
    perParentMs,
    budgetMs,
    unfinished: observed.unfinished,
    elapsedMs: observed.elapsedMs,
  }
}

export async function verifyBatchReceiptFiles(root, batch, args) {
  const problems = []
  const frozen = new Set(batch.receiptPaths ?? [])
  const declared = new Map()
  for (const [rawPath, rawHash] of Object.entries(args.receiptHashes ?? {})) {
    declared.set(String(rawPath), String(rawHash).trim().toLowerCase())
  }
  for (const entry of args.receipts ?? []) {
    if (entry && typeof entry.path === 'string' && typeof entry.hash === 'string') {
      declared.set(entry.path, entry.hash.trim().toLowerCase())
    }
  }
  for (const [rel, reported] of declared) {
    if (frozen.size > 0 && !frozen.has(rel)) continue
    let actual
    try {
      const abs = path.resolve(root, rel)
      const relative = path.relative(root, abs)
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new TowerToolError('invalid-argument', 'path escapes the repository')
      actual = crypto.createHash('sha256').update(await fsp.readFile(abs)).digest('hex')
    } catch (error) {
      problems.push({ code: 'batch-invalid', detail: `receipt "${rel}" cannot be read: ${String(error?.message ?? error)}` })
      continue
    }
    if (reported && reported !== actual) {
      problems.push({ code: 'batch-invalid', detail: `receipt "${rel}" hash ${reported.slice(0, 12)} does not match the file (${actual.slice(0, 12)})` })
    }
  }
  return problems
}

export async function interruptRosterAgent(ctx, tower, exec, input) {
  const startedAt = Date.now()
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.interrupt !== 'function') {
    throw new TowerToolError('spawn-unavailable', 'subagents service is unavailable; cannot interrupt')
  }
  // #319: the request is evidence before any wait; a tool that already wrote it
  // passes requested:true so one call writes exactly one interrupt.requested row.
  if (!input.requested) await recordInterruptRequest(tower, { to: input.to, agentId: input.agentId, reason: input.reason, actor: exec?.agent?.id ?? null })
  const view = await tower.rosterView()
  const entry = view.roster.find(
    (row) =>
      (input.agentId !== undefined && row.agentId === String(input.agentId)) ||
      (input.to !== undefined && row.name === input.to),
  )
  if (!entry) throw new TowerToolError('invalid-argument', `unknown roster agent "${input.to ?? input.agentId}"`)
  // #245: the catalog read is a blocking phase. The caller's signal decides how
  // long it may run; a stale read must not be followed by an interrupt write.
  const cancelled = { tool: 'tower_interrupt', phase: 'catalog', startedAt }
  let observed = input.observation
  if (!observed) {
    try {
      // #319: this phase is bounded by the time left, never by the whole budget.
      const budgetMs = input.deadline ? Math.max(1, input.deadline - Date.now()) : undefined
      observed = await observeActivity(ctx, tower, { signal: exec?.signal, budgetMs })
    } catch (error) {
      if (isCancelled(exec?.signal)) throw cancelledError({ ...cancelled, reason: error })
      throw asCancelled(error, cancelled)
    }
  }
  const { activity } = observed
  assertNotCancelled(exec?.signal, cancelled)
  const previousActivity = activity[entry.agentId] ?? ROSTER_ACTIVITY.unknown
  if (!isRunningActivity(previousActivity)) {
    // #319: a catalog-dead row must not stay active; retirement is the adopt
    // path's own state write, so reuse it instead of leaving the row behind.
    const retired = await retireGoneEntry(tower, entry)
    const receipt = { interrupted: false, requested: false, retired: retired.retired, entry: retired.entry ?? entry }
    return { ...receipt, reason: `agent is ${previousActivity}, not running` }
  }
  subagents.interrupt(entry.agentId, { kind: 'ancestor', agent: exec.agent })
  input.onRequested?.() // #319: the stop is delivered; the outer race may now answer requested:true
  const updated = await tower.recordInterrupt({
    agentId: entry.agentId,
    name: entry.name,
    reason: input.reason ?? 'interrupted by tower',
  })
  return { interrupted: true, previousActivity, entry: updated }
}

/** Read `package.json tower.testDiscovery` and run it for one mission worktree.
 * Returns `{configured:false}` when the repository has no discovery block.
 * #245: `options.signal` bounds the child process and a cancelled discovery
 * records no receipt — a cancelled run must never look like `passed`. */
export async function runMissionDiscovery(tower, mission, options = {}) {
  const startedAt = Date.now()
  const signal = options?.signal
  const cancelled = { tool: options?.tool ?? 'tower_test', phase: 'discovery', startedAt }
  // #121: test discovery is the tower-tests component. With the row off there is
  // no tower_test tool and no receipt; never execute repository code silently
  // because a config key still says admission complete/spawn.
  if (!componentEnabled('tower-tests')) {
    return { configured: false, disabledBy: 'tower-tests', reason: disabledReason('tower-tests') }
  }
  const testsConfig = tower.config.tests ?? {}
  // #136: there is no second switch. The `tower-tests` row decided above; the
  // only remaining reason to skip discovery is an explicit opt-out of repository
  // package discovery.
  if (testsConfig.allowPackageDiscovery === false) {
    return { configured: false, error: 'test discovery is disabled by tests.allowPackageDiscovery:false' }
  }
  const worktreePath = mission?.worktree?.path
  if (!worktreePath) return { configured: false, error: 'mission has no worktree' }
  let packageText
  try {
    packageText = await fsp.readFile(path.join(worktreePath, 'package.json'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { configured: false }
    throw error
  }
  const read = readDiscoveryConfig(packageText)
  if (!read.configured) {
    if (read.error) throw new TowerToolError('invalid-argument', `package.json test discovery is invalid: ${read.error}`)
    return { configured: false, error: null }
  }
  const normalized = normalizeDiscovery(read.config)
  if (!normalized.ok) {
    throw new TowerToolError('invalid-argument', `invalid tower.testDiscovery: ${normalized.error}`)
  }
  let receipt
  try {
    receipt = await runDiscovery({
      worktreePath,
      config: read.config,
      timeoutMs: Number(testsConfig.timeoutMs) || 60000,
      maxBytes: Number(testsConfig.maxBytes) || 16 * 1024 * 1024,
      missionId: mission.id,
      diagnosticsDir: path.join(tower.paths.dir, 'test-runs', `${mission.id}-${Date.now()}`),
      signal,
    })
  } catch (error) {
    // #245 R233 F2: the adapter kills the child and rethrows the abort reason
    // (which may be a plain Host Error). The phase is known here, so the caller
    // gets the catalogued `cancelled` instead of `tool-internal`. A duck-typed
    // `{ aborted }` stub that raised something else still classifies through
    // the aborted fact.
    if (isCancelled(signal)) throw cancelledError({ ...cancelled, reason: error })
    throw asCancelled(error, cancelled)
  }
  // A listenable signal is asserted too: the child may have closed without the
  // adapter observing the abort, and a receipt must never follow a cancellation.
  assertNotCancelled(signal, cancelled)
  const stored = await tower.recordTestRun({ missionId: mission.id, receipt })
  // #149 W4: the recorded receipt is the only evidence shape. Consumers read it
  // through domain/evidence.js; there is no separate `check` projection.
  return { configured: true, receipt: stored }
}

export async function ownershipView(_ctx, tower, exec) {
  const agentId = exec?.agent?.id !== undefined ? String(exec.agent.id) : null
  if (!agentId) return null
  try {
    const facts = await readOwnership(tower, { caller: agentId })
    return facts.snapshot
  } catch {
    return null
  }
}
