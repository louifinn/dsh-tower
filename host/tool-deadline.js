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
import { WAIT_MAX_TIMEOUT_MS } from '../domain/contracts/tool-inputs/wait.js'
import { runtimeConfig } from './config.js'

/**
 * Headroom over the wrapped internal budget. A tool that legitimately spends
 * its whole budget must still be allowed to return its own structured outcome
 * (a merge conflict, a discovery receipt, a wait timeout) before the Host's
 * deadline fires. 60s is the same margin `domain/lockBudget.js` grants the git
 * mutex waiter over a merge.
 */
export const TOOL_DEADLINE_SLACK_MS = 60000

/** The state lock's schema ceiling (`mode.lockTimeoutMs` max is 60000). */
const STATE_LOCK_BUDGET_MS = 60000

/** #237: the spawn pre-flight's own default; a repo may raise it. */
const spawnBudget = (config) =>
  positive(config?.spawn?.preflightTimeoutMs, DEFAULT_SPAWN_PREFLIGHT_TIMEOUT_MS)

/** Test discovery's per-command budget (`tests.timeoutMs`, max 1800000). */
const testsBudget = (config) => positive(config?.tests?.timeoutMs, 60000)

/** A merge may wait for the git mutex and then run the merge itself. */
const mergeBudget = (config) => {
  const merge = positive(config?.merge?.timeoutMs, DEFAULT_MERGE_TIMEOUT_MS)
  return merge * 2 + GIT_LOCK_MARGIN_MS
}

/** Any tool that takes the git mutex can wait for a whole merge window. */
const gitMutexBudget = (config) =>
  positive(config?.merge?.timeoutMs, DEFAULT_MERGE_TIMEOUT_MS) + GIT_LOCK_MARGIN_MS

/** `tower_verify` runs at most `VERIFY_MAX_CHECKS` checks at the per-check cap. */
const verifyBudget = () => VERIFY_MAX_CHECKS * VERIFY_MAX_TIMEOUT_MS

/**
 * One rule per registered tool. `budget` is the longest legitimate internal
 * bound the tool already owns; `source` is the sentence the docs and the tests
 * use, so the declaration can never drift into a magic number.
 *
 * @typedef {{ budget: (config: any) => number, source: string }} DeadlineRule
 * @type {Record<string, DeadlineRule>}
 */
export const TOOL_DEADLINE_RULES = Object.freeze({
  tower_batch: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_complete: {
    budget: (config) => Math.max(testsBudget(config), STATE_LOCK_BUDGET_MS),
    source: 'tests.timeoutMs (discovery admission) plus the state lock',
  },
  tower_finding: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_import: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_inbox: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state read plus the inbox scan' },
  tower_init: { budget: gitMutexBudget, source: 'git mutex wait over a merge window (merge.timeoutMs + 60000ms)' },
  tower_inspect: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state read plus one catalog observation' },
  tower_interrupt: { budget: () => STATE_LOCK_BUDGET_MS, source: 'catalog read plus the state lock' },
  tower_merge: { budget: mergeBudget, source: 'two merge.timeoutMs windows (git mutex wait + the merge child)' },
  tower_mission: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_mode: { budget: () => STATE_LOCK_BUDGET_MS, source: 'mode store plus ownership read' },
  tower_plan: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_rebase: { budget: gitMutexBudget, source: 'git mutex wait over a merge window (merge.timeoutMs + 60000ms)' },
  tower_recover: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state and workspace lock recovery' },
  tower_reload: { budget: () => STATE_LOCK_BUDGET_MS, source: 'HMR reconcile' },
  tower_resource: { budget: () => STATE_LOCK_BUDGET_MS, source: 'state lock (lockTimeoutMs ceiling 60000ms)' },
  tower_review: { budget: gitMutexBudget, source: 'review checkout under the git mutex' },
  tower_send: { budget: () => STATE_LOCK_BUDGET_MS, source: 'subagent delivery plus the state lock' },
  tower_spawn: { budget: spawnBudget, source: 'spawn.preflightTimeoutMs (the whole pre-flight)' },
  tower_teardown: { budget: gitMutexBudget, source: 'git mutex wait over a merge window (merge.timeoutMs + 60000ms)' },
  tower_test: { budget: testsBudget, source: 'tests.timeoutMs (one discovery command)' },
  tower_verify: { budget: verifyBudget, source: `${VERIFY_MAX_CHECKS} checks x ${VERIFY_MAX_TIMEOUT_MS}ms per-check cap` },
  tower_wait: { budget: () => WAIT_MAX_TIMEOUT_MS, source: 'WAIT_MAX_TIMEOUT_MS (600000ms) plus the poll tail' },
})

/** @param {unknown} value @param {number} fallback */
function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * The declared deadline for one tool, derived from its wrapped budget.
 * @param {string} name
 * @param {any} [config]
 * @returns {{ name: string, budgetMs: number, timeoutMs: number, source: string } | null}
 */
export function deadlineFor(name, config = runtimeConfig()) {
  const rule = TOOL_DEADLINE_RULES[name]
  if (!rule) return null
  const budgetMs = Math.max(1, Math.ceil(rule.budget(config)))
  return { name, budgetMs, timeoutMs: budgetMs + TOOL_DEADLINE_SLACK_MS, source: rule.source }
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
export function declareToolDeadline(definition, config = runtimeConfig()) {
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
export function toolDeadlineTable(config = runtimeConfig()) {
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
 * }} facts
 * @returns {TowerToolError}
 */
export function cancelledError({ tool, phase, startedAt, details, reason, message }) {
  const start = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : Date.now()
  const elapsedMs = Math.max(0, Date.now() - start)
  const bag = { cancelled: true, tool, phase, elapsedMs, ...(details ?? {}) }
  return new TowerToolError(
    'cancelled',
    typeof message === 'string' && message.length > 0
      ? message
      : `${tool} was cancelled in phase ${phase} after ${elapsedMs}ms; it stopped there, changed nothing further, and details.rollback reports anything it had already written`,
    { cause: reason, details: bag },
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
