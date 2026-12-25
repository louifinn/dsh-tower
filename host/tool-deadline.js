// #245/#246: one cancellation contract and one declared deadline per tool.
//
// Two facts live here because both are about the same boundary — what the Host
// may do to a call that is still running:
//
//   * `cancelled` is the single catalogued outcome of an aborted call. The tool
//     name and the phase it reached are facts (`details.tool`, `details.phase`),
//     never prose, so a caller can tell "the host cancelled me while I waited in
//     the spawn queue" from "my merge failed".
//   * every tool declares one outer `ToolDefinition.timeoutMs`. The declared
//     value is derived from the internal budget the tool already owns (the
//     merge window, the discovery window, the wait cap, the verify per-check
//     budget) plus slack, so the Host's timeout policy is a backstop rather than
//     a shorter second deadline. Deriving it here — instead of hand-picking a
//     number per tool — is what makes "no tool declares timeoutMs" (#246)
//     impossible to regress: `tests/cancellation.test.mjs` walks the registered
//     surface and fails on an undeclared tool or on a declaration that does not
//     outlast its budget.
//
// This module is deliberately dependency-light: it imports the config/defaults,
// the catalogue and the shared lock-budget policy, but no tool and no I/O. New
// blocking phases call `assertNotCancelled`/`raceCancellation`; the deadline
// table is read by `define()` and by `tower_mode`'s direct registration.
import { TowerToolError } from '../domain/errors.js'
import { GIT_LOCK_MARGIN_MS, DEFAULT_MERGE_TIMEOUT_MS } from '../domain/lockBudget.js'
import { DEFAULT_SPAWN_PREFLIGHT_TIMEOUT_MS } from '../domain/config/schema.js'
import { VERIFY_MAX_CHECKS, VERIFY_MAX_TIMEOUT_MS } from '../domain/contracts/tool-inputs/verify.js'

/**
 * Headroom over the wrapped internal budget. A tool that legitimately spends
 * its whole budget must still be allowed to return its own structured outcome
 * (a merge conflict, a discovery receipt, a wait timeout) before the Host's
 * deadline fires. 60s is the same margin `domain/lockBudget.js` grants the git
 * mutex waiter over a merge.
 */
export const TOOL_DEADLINE_SLACK_MS = 60000

/** The state lock's schema ceiling (`mode.lockTimeoutMs` max is 60000). */
export const STATE_LOCK_BUDGET_MS = 60000

/**
 * #286: no single parent-catalog read may run unbounded. The Host validates a
 * parent against its whole session log, so one dead parent could otherwise spend
 * the caller's whole budget. The reader (`host/tool-observers.js`) races every
 * read against this deadline. It lives here because the deadline table also
 * consumes it: `tower_init`'s adopt path reads one parent catalog per distinct
 * parent, and its declaration must count those bounded reads.
 */
export const OBSERVATION_DEADLINE_MS = 20_000

/**
 * #239: the whole-run budget of one catalog observation. The per-parent deadline
 * (`OBSERVATION_DEADLINE_MS`) bounds one Host validation; this budget bounds the
 * observation itself, so a wide roster of slow parents cannot add up to an
 * unbounded wait. It stays below the shortest Host call deadline that makes a
 * catalog read (the preflight view answers partial at 60000 ms, `tower_inspect`
 * declares 90000 ms) and above the per-parent term, so one healthy large read
 * always gets its full window. A code constant, like the concurrency cap.
 */
export const OBSERVE_DEADLINE_MS = 30_000

/**
 * #239: the per-parent default under the reader's own name. The canonical value
 * still lives next to the deadline table, so the declared `tower_init` budget and
 * the reader cannot drift (#286 Task E).
 */
export const OBSERVE_PER_PARENT_MS = OBSERVATION_DEADLINE_MS

/**
 * The largest value every accepted config key / per-call argument can name.
 * These are the schema maxima (`domain/config/schema.js`) plus the documented
 * per-call merge cap (`docs/faq.md`): `merge.timeoutMs` itself has no schema
 * maximum, so the cap is the number the tool documents.
 *
 * Why maxima and not the resolved config: `ToolDefinition.timeoutMs` is fixed
 * once at registration, while the repository config is resolved per call. A
 * declaration derived from the profile-only config would be cut short by a
 * repository that raised one of these keys, so the declared value is the
 * ceiling over every value a call can legitimately use. `app/merge.js` clamps
 * the effective merge window to `mergeWindowMs` for the same reason.
 * @type {Readonly<{ stateLockMs: number, spawnPreflightMs: number, testsTimeoutMs: number, mergeWindowMs: number, liveWorkers: number }>}
 */
export const TOOL_DEADLINE_MAXIMUMS = Object.freeze({
  stateLockMs: STATE_LOCK_BUDGET_MS,
  spawnPreflightMs: 600000,
  testsTimeoutMs: 1800000,
  mergeWindowMs: 1800000,
  // `spawn.maxLiveWorkers` schema maximum (domain/config/schema.js:206-210):
  // the documented ceiling on live roster entries per repository, which is the
  // declared parent count for one adopt observation (#286 Task E).
  liveWorkers: 64,
})

/**
 * The config whose budgets define a declaration: every key at its accepted
 * maximum. `deadlineFor(name)` with no argument uses it, so registration and
 * the docs table are the ceiling; an explicit config answers the budget a
 * particular repository would actually spend.
 */
export const DEADLINE_CEILING_CONFIG = Object.freeze({
  mode: { lockTimeoutMs: TOOL_DEADLINE_MAXIMUMS.stateLockMs },
  spawn: { preflightTimeoutMs: TOOL_DEADLINE_MAXIMUMS.spawnPreflightMs, maxLiveWorkers: TOOL_DEADLINE_MAXIMUMS.liveWorkers },
  tests: { timeoutMs: TOOL_DEADLINE_MAXIMUMS.testsTimeoutMs },
  merge: { timeoutMs: TOOL_DEADLINE_MAXIMUMS.mergeWindowMs },
})

/** #237: the spawn pre-flight's own budget; a repo may raise it to the cap. */
const spawnBudget = (config) =>
  Math.min(
    positive(config?.spawn?.preflightTimeoutMs, DEFAULT_SPAWN_PREFLIGHT_TIMEOUT_MS),
    TOOL_DEADLINE_MAXIMUMS.spawnPreflightMs,
  )

/** Test discovery's run budget (`tests.timeoutMs`, max 1800000). */
const testsBudget = (config) =>
  Math.min(positive(config?.tests?.timeoutMs, 60000), TOOL_DEADLINE_MAXIMUMS.testsTimeoutMs)

/** One merge window: config, clamped to the documented per-call cap. */
const mergeWindow = (config) =>
  Math.min(positive(config?.merge?.timeoutMs, DEFAULT_MERGE_TIMEOUT_MS), TOOL_DEADLINE_MAXIMUMS.mergeWindowMs)

/**
 * #246 R234 P2-2: a merge tool waits on the state lock twice (record the merge
 * intent, then commit the outcome) and the merge holder can spend both waits
 * while it owns the git mutex. A declaration that ignores those waits is
 * shorter than the path it bounds, so every rule below adds its own lock waits
 * and the git-mutex budget covers the holder's.
 */
const MERGE_STATE_LOCKS = 2

/** A merge holds the git mutex for its window plus its state-lock writes. */
const mergeHolderBudget = (config) => mergeWindow(config) + MERGE_STATE_LOCKS * STATE_LOCK_BUDGET_MS

/** Any tool that takes the git mutex can wait behind one whole merge holder. */
const gitMutexBudget = (config) => mergeHolderBudget(config) + GIT_LOCK_MARGIN_MS

/** A merge may wait behind another merge, then run its own window and locks. */
const mergeBudget = (config) =>
  gitMutexBudget(config) + mergeWindow(config) + MERGE_STATE_LOCKS * STATE_LOCK_BUDGET_MS

/**
 * `tower_verify` runs at most `VERIFY_MAX_CHECKS` checks at the per-check cap,
 * and records each receipt under the state lock before starting the next one
 * (N233.2): the write is part of the sequential budget, not slack.
 */
const verifyBudget = () => VERIFY_MAX_CHECKS * (VERIFY_MAX_TIMEOUT_MS + STATE_LOCK_BUDGET_MS)

/**
 * #286 Task E: the adopt path reads one parent catalog per distinct parent,
 * and every read is raced against `OBSERVATION_DEADLINE_MS`. The reader itself
 * does not cap the number of parents, and adopt reads every roster row's
 * parent (retired rows included) rather than only the live ones, so the declaration uses the
 * documented live-roster ceiling (`spawn.maxLiveWorkers`, 64 at its schema
 * maximum) as the declared parent count and multiplies it serially. That is a
 * bound at the live-roster ceiling, not for an arbitrarily wide roster: an
 * adoption over more than 64 distinct parents can outlast the declaration. The
 * reader's concurrency (4) still makes the real read shorter at the ceiling.
 */
const observationBudget = (config) =>
  Math.min(positive(config?.spawn?.maxLiveWorkers, 4), TOOL_DEADLINE_MAXIMUMS.liveWorkers) * OBSERVATION_DEADLINE_MS

/**
 * #316: the observe-phase share of one spawn pre-flight.
 *
 * The pre-flight budget (`spawn.preflightTimeoutMs`) is the time the whole spawn
 * decision may spend; the catalog read is one phase of it. Before #316 the read
 * ran under the reader's own 20000 ms per-parent window whatever the pre-flight
 * was configured to allow, so a Host that needs longer to validate a large
 * session log was refused by a bound the operator could not see, let alone
 * raise. The share keeps one headroom term for the phases after the read, so the
 * observation expires before the pre-flight deadline and the refusal can name the
 * budget the operator is able to raise. A budget at or below that headroom keeps
 * the documented per-parent window (the shortest bound that still answers a
 * large Host) but never exceeds the budget itself, so a test-sized budget stays
 * test-sized.
 * @param {{ spawn?: { preflightTimeoutMs?: number } } | null | undefined} config
 */
export function spawnObservationMs(config) {
  const budget = spawnBudget(config)
  return Math.max(Math.min(OBSERVE_PER_PARENT_MS, budget), budget - TOOL_DEADLINE_SLACK_MS)
}

/** A positive override, or `null` when the caller did not ask for one (#316). */
function requestedMs(value) {
  const requested = Number(value)
  return Number.isFinite(requested) && requested > 0 ? requested : null
}

/**
 * #316: the two bounds one catalog observation runs under — the per-parent read
 * and the whole run.
 *
 * Explicit options win: `perParentMs` bounds one read, `budgetMs` bounds the
 * whole observation, and the legacy `deadlineMs` keeps its #239 meaning as the
 * per-parent term. A spawn pre-flight that knows its budget forwards it as
 * `preflightMs`; one that passes no bound at all — `tower_spawn`'s own read —
 * inherits the configured budget from the ambient call frame, the same
 * ambient-tool pattern the reader already uses for `tower_inspect`. Every other
 * caller keeps the reader defaults: a 20000 ms read inside a 30000 ms
 * observation, which is what the shorter tool declarations can afford.
 * @param {{ deadlineMs?: number | undefined, perParentMs?: number | undefined, budgetMs?: number | undefined, preflightMs?: number | undefined }} [options]
 * @param {{ tool?: string | null | undefined, config?: any }} [context]
 * @returns {{ perParentMs: number, budgetMs: number }}
 */
export function observationBounds(options = {}, context = {}) {
  const perParent = requestedMs(options?.perParentMs)
  const wholeRun = requestedMs(options?.budgetMs)
  if (perParent !== null || wholeRun !== null) {
    const parent = perParent ?? requestedMs(options?.deadlineMs) ?? OBSERVE_PER_PARENT_MS
    return { perParentMs: parent, budgetMs: wholeRun ?? Math.max(OBSERVE_DEADLINE_MS, parent) }
  }
  // A caller may raise the legacy per-parent term past the whole-run default; the
  // documented window is then still honored for the read it bounds.
  const legacy = requestedMs(options?.deadlineMs)
  if (legacy !== null) return { perParentMs: legacy, budgetMs: Math.max(OBSERVE_DEADLINE_MS, legacy) }
  const preflight = requestedMs(options?.preflightMs)
  if (preflight !== null) {
    const share = spawnObservationMs({ spawn: { preflightTimeoutMs: preflight } })
    return { perParentMs: share, budgetMs: share }
  }
  if (context?.tool === 'tower_spawn') {
    const share = spawnObservationMs(context?.config)
    return { perParentMs: share, budgetMs: share }
  }
  return { perParentMs: OBSERVE_PER_PARENT_MS, budgetMs: OBSERVE_DEADLINE_MS }
}

/**
 * One rule per registered tool. `budget` is the longest legitimate internal
 * bound the tool already owns; `source` is the sentence the docs and the tests
 * use, so the declaration can never drift into a magic number.
 *
 * `slackMs` is only for a rule whose declaration must stay below the Host's
 * call limit (the default slack is {@link TOOL_DEADLINE_SLACK_MS}).
 *
 * @typedef {{ budget: (config: any) => number, slackMs?: number, source: string }} DeadlineRule
 * @type {Record<string, DeadlineRule>}
 */
const LEGACY_TOOL_DEADLINE_RULES = Object.freeze({
  // M323: the VM program's own elapsed budget is at most 120000 ms; the slack
  // lets the Host call wait for provider cleanup and result rendering.
  tower_script: { budget: () => 120000, source: 'tower_script VM execution budget (maximum timeoutMs 120000ms)' },
  tower_batch: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_complete: {
    budget: (config) => testsBudget(config) + 2 * STATE_LOCK_BUDGET_MS,
    source: 'a full discovery run (tests.timeoutMs 1800000ms) plus the receipt and completion state-lock waits',
  },
  tower_finding: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_import: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_inbox: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state read plus the inbox scan' },
  tower_init: {
    budget: (config) => 2 * gitMutexBudget(config) + STATE_LOCK_BUDGET_MS + observationBudget(config),
    source:
      'two git-mutex waits over a merge holder (the act section and the restore section), the commit state-lock wait, and the adopt catalog read: the declared parent count (spawn.maxLiveWorkers 64) x the 20000ms observation deadline',
  },
  tower_inspect: {
    budget: () => STATE_LOCK_BUDGET_MS,
    // #301: the view answers partial at its own 60000ms budget, so 30000ms of
    // slack is enough to outlast it and keeps the declaration at 90000ms,
    // below the 120000ms Host call limit that was killing the preflight.
    slackMs: 30000,
    source: 'state read plus one catalog observation; the preflight view answers partial at 60000ms, and the cleanup view adds one bounded git worktree-list read for its advisory',
  },
  tower_interrupt: { budget: () => STATE_LOCK_BUDGET_MS, source: 'catalog read plus the state lock' },
  tower_merge: {
    budget: mergeBudget,
    source: 'git-mutex wait behind a merge holder, two maximum merge windows, four state-lock waits and the git-lock margin',
  },
  tower_mission: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_mode: { budget: () => STATE_LOCK_BUDGET_MS, source: 'mode store plus ownership read' },
  tower_plan: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_rebase: { budget: (config) => gitMutexBudget(config) + 3 * STATE_LOCK_BUDGET_MS, source: 'git mutex wait over a merge holder plus three state-lock waits' },
  tower_recover: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state and workspace lock recovery' },
  tower_reload: { budget: () => STATE_LOCK_BUDGET_MS, source: 'HMR reconcile' },
  tower_resource: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_review: {
    budget: (config) => 2 * gitMutexBudget(config) + 2 * STATE_LOCK_BUDGET_MS,
    source: 'two git-mutex waits over a merge holder (the checkout and the record section) plus two state-lock waits',
  },
  tower_send: { budget: () => STATE_LOCK_BUDGET_MS, source: 'subagent delivery plus the state lock' },
  tower_spawn: { budget: (config) => testsBudget(config) + spawnBudget(config), source: 'a full discovery run (tests.timeoutMs 1800000ms) plus the whole spawn pre-flight (spawn.preflightTimeoutMs 600000ms)' },
  tower_teardown: {
    budget: (config) => 2 * gitMutexBudget(config) + 3 * STATE_LOCK_BUDGET_MS,
    source: 'two git-mutex waits over a merge holder (the checkout removals) plus three state-lock waits',
  },
  tower_test: { budget: (config) => testsBudget(config) + STATE_LOCK_BUDGET_MS, source: 'a full discovery run (tests.timeoutMs 1800000ms) plus the receipt state lock' },
  tower_verify: { budget: verifyBudget, source: `${VERIFY_MAX_CHECKS} checks x (${VERIFY_MAX_TIMEOUT_MS}ms cap + the state-lock receipt)` },
})

/** M323 / ADR 0026: the live 3.0 model-facing tools and their declared outer deadlines. */
export const TOOL_DEADLINE_RULES = Object.freeze({
  tower_script: LEGACY_TOOL_DEADLINE_RULES.tower_script,
  tower_mode: LEGACY_TOOL_DEADLINE_RULES.tower_mode,
  tower_reload: LEGACY_TOOL_DEADLINE_RULES.tower_reload,
})

/** @param {unknown} value @param {number} fallback */
function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * The declared deadline for one tool, derived from its wrapped budget.
 *
 * No config means "the declaration": the ceiling config, so the registered
 * `ToolDefinition.timeoutMs` outlasts every repository and per-call value. Pass
 * an explicit config to ask what one repository would actually spend — that is
 * what the F5 regression test does.
 * @param {string} name
 * @param {any} [config] defaults to {@link DEADLINE_CEILING_CONFIG}
 * @returns {{ name: string, budgetMs: number, timeoutMs: number, source: string } | null}
 */
export function deadlineFor(name, config = DEADLINE_CEILING_CONFIG) {
  const rule = TOOL_DEADLINE_RULES[name] ?? LEGACY_TOOL_DEADLINE_RULES[name]
  if (!rule) return null
  const budgetMs = Math.max(1, Math.ceil(rule.budget(config)))
  const slackMs = Math.max(0, Math.ceil(rule.slackMs ?? TOOL_DEADLINE_SLACK_MS))
  return { name, budgetMs, timeoutMs: budgetMs + slackMs, source: rule.source }
}

/**
 * Add the declaration to one registration. An unknown name is returned
 * unchanged on purpose: fixture tools in the test suite are not part of the
 * shipped surface, while the surface walk in `tests/cancellation.test.mjs`
 * fails for any *registered* tool that has no rule.
 * @template {{ name?: string }} T
 * @param {T} definition
 * @param {any} [config]
 * @returns {T}
 */
export function declareToolDeadline(definition, config = DEADLINE_CEILING_CONFIG) {
  const name = definition && typeof definition.name === 'string' ? definition.name : ''
  const facts = deadlineFor(name, config)
  return facts ? { ...definition, timeoutMs: facts.timeoutMs } : definition
}

/**
 * The whole declared table for one config — used by the docs table and by the
 * surface walk.
 * @param {any} [config]
 * @returns {Record<string, { budgetMs: number, timeoutMs: number, source: string }>}
 */
export function toolDeadlineTable(config = DEADLINE_CEILING_CONFIG) {
  /** @type {Record<string, any>} */
  const table = {}
  for (const name of Object.keys(TOOL_DEADLINE_RULES)) {
    const facts = deadlineFor(name, config)
    if (!facts) continue
    table[name] = { budgetMs: facts.budgetMs, timeoutMs: facts.timeoutMs, source: facts.source }
  }
  return table
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

/**
 * Duck-typed on purpose: the Host passes a real `AbortSignal`, while the test
 * suite and older mock hosts pass `{ aborted }`. Both mean the same fact.
 * @param {any} signal
 * @returns {boolean}
 */
export function isCancelled(signal) {
  return signal !== null && signal !== undefined && signal.aborted === true
}

/** @param {any} signal */
export function isListenable(signal) {
  return signal !== null && signal !== undefined && typeof signal.addEventListener === 'function'
}

/**
 * The one cancelled error. `details` always carries the machine facts the
 * contract promises: `cancelled: true`, the tool, the phase and the elapsed
 * time; an added `details` bag contributes phase-specific facts (queue depth,
 * rollback, a started worker) without replacing them.
 *
 * @param {{
 *   tool: string,
 *   phase: string,
 *   startedAt?: number,
 *   details?: Record<string, unknown> | null,
 *   reason?: unknown,
 *   message?: string,
 *   nextAction?: string,
 * }} facts
 * @returns {TowerToolError}
 */
export function cancelledError({ tool, phase, startedAt, details, reason, message, nextAction }) {
  const start = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : Date.now()
  const elapsedMs = Math.max(0, Date.now() - start)
  const bag = { cancelled: true, tool, phase, elapsedMs, ...(details ?? {}) }
  return new TowerToolError(
    'cancelled',
    typeof message === 'string' && message.length > 0
      ? message
      : `${tool} was cancelled in phase ${phase} after ${elapsedMs}ms; it stopped there, changed nothing further, and details.rollback reports anything it had already written`,
    { cause: reason, details: bag, ...(typeof nextAction === 'string' && nextAction.length > 0 ? { nextAction } : {}) },
  )
}

/**
 * Refuse before entering a phase when the caller is already gone.
 * @param {any} signal
 * @param {{ tool: string, phase: string, startedAt?: number, details?: Record<string, unknown> | null }} facts
 */
export function assertNotCancelled(signal, facts) {
  if (isCancelled(signal)) {
    const reason = signal?.reason
    throw cancelledError({ ...facts, reason })
  }
}

/**
 * The one classifier for an error that came out of a cancellable child process
 * or a host await (#245 R233 F2): a raw `AbortError`, an aborted child, or a
 * `cancelled` value becomes the catalogued `cancelled` with the tool and phase
 * that were running; anything else is returned untouched so its own
 * classification survives.
 *
 * This exists because the hope that no abort would escape the phase boundary
 * was wrong: `adapters/tests.js` rethrows the signal's reason, and the Host may
 * abort with a plain Error, which used to reach the model as `tool-internal`.
 * @param {any} error
 * @param {{ tool: string, phase: string, startedAt?: number, details?: Record<string, unknown> | null }} facts
 * @returns {any}
 */
export function asCancelled(error, facts) {
  if (error instanceof TowerToolError) return error
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.cancelled === true) {
    return cancelledError({ ...facts, reason: error, details: error?.details ?? null })
  }
  return error
}

/**
 * A rejection that lands when `signal` aborts, plus a disposer that removes the
 * listener. A stub that only implements `{ aborted }` cannot be subscribed to;
 * callers must check it with `assertNotCancelled` first.
 * @param {any} signal
 * @param {{ tool: string, phase: string, startedAt?: number, details?: Record<string, unknown> | null }} facts
 * @returns {{ promise: Promise<never>, dispose: () => void }}
 */
export function abortRace(signal, facts) {
  /** @type {() => void} */
  let dispose = () => {}
  const promise = /** @type {Promise<never>} */ (new Promise((_resolve, reject) => {
    if (!isListenable(signal)) return
    if (signal.aborted) {
      reject(cancelledError({ ...facts, reason: signal.reason }))
      return
    }
    const onAbort = () => reject(cancelledError({ ...facts, reason: signal.reason }))
    signal.addEventListener('abort', onAbort, { once: true })
    dispose = () => signal.removeEventListener('abort', onAbort)
  }))
  // A race that the value wins must not leave an unhandled rejection behind.
  promise.catch(() => {})
  return { promise, dispose }
}

/**
 * Await `value`, but reject with the one cancelled error as soon as `signal`
 * aborts. The listener is always removed; an already-aborted stub signal must be
 * checked by the caller first (`assertNotCancelled`) because a stub cannot be
 * subscribed to.
 * @template T
 * @param {T | Promise<T>} value
 * @param {any} signal
 * @param {{ tool: string, phase: string, startedAt?: number, details?: Record<string, unknown> | null }} facts
 * @returns {Promise<T>}
 */
export async function raceCancellation(value, signal, facts) {
  const { promise, dispose } = abortRace(signal, facts)
  try {
    return await Promise.race([value, promise])
  } finally {
    dispose()
  }
}

/**
 * #319: race a value against one absolute deadline. `onTimeout` builds the
 * caller's receipt, so an expiring tool call answers instead of throwing. The
 * losing work is left to settle on its own: a stop may still land after the
 * receipt, and the Host never cuts the call with a bare timeout.
 * @param {Promise<any>} value
 * @param {number} deadline absolute epoch ms
 * @param {() => any} onTimeout
 * @returns {Promise<any>}
 */
export async function raceDeadline(value, deadline, onTimeout) {
  const timedOut = Symbol('deadline reached')
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(timedOut), Math.max(1, deadline - Date.now()))
  })
  try {
    const settled = await Promise.race([value, timeout])
    return settled === timedOut ? onTimeout() : settled
  } finally {
    clearTimeout(timer)
  }
}

