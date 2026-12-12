// tower_wait (#201): one bounded blocking wait for a mission or roster agent.
//
// The call returns exactly one conclusion — `reached`, `timeout` (with the last
// bounded observation) or `unknown` (a target/catalog that could not be read,
// which is not a timeout). It never holds the state lock, never writes state,
// and never blocks longer than one poll interval: the poll interval is 500 ms
// and each round re-reads `state.json` once through the read-only load path (no
// `persist`, so a wait can never migrate or write). #315: a failed read backs off
// 250 ms, doubling to a 2 s cap and never past the deadline, and an expired
// deadline answers `unknown`. A first read that reports `not-initialized` or
// `ENOENT` is terminal at once (`attempts:1`) and does not wait for the deadline.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import {
  WaitInput,
  WAIT_DEFAULT_TIMEOUT_MS,
  WAIT_MAX_TIMEOUT_MS,
  WAIT_MIN_TIMEOUT_MS,
  WAIT_UNTILS,
} from '../domain/contracts/tool-inputs/index.js'
import {
  agentSummary,
  observationFingerprint,
  observeWaitTarget,
  waitConditionMet,
  waitReachedDetail,
  waitTimeoutLast,
} from '../domain/read/views.js'
import { assertNotCancelled, raceCancellation } from '../host/tool-deadline.js'

/** Maximum time one poll pass sleeps before re-reading state. */
const WAIT_POLL_MS = 500
// #315: a failed state read is retried inside the wait's own budget with this
// bounded exponential backoff: short at first (a writer renaming `state.json`
// is often gone by the next poll), capped at two seconds, never past the
// deadline.
const WAIT_RETRY_BASE_MS = 250
const WAIT_RETRY_MAX_MS = 2000

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/**
 * Read `state.json` once for one poll. `tower.load()` without `persist` is the
 * read-only path: no state lock, no write, no migration. `code` separates a
 * first-round `not-initialized`/`ENOENT` (terminal) from every other failure
 * (transient inside the wait's budget, #315).
 * @param {any} tower
 */
async function readState(tower) {
  try {
    return { state: await tower.load(), reason: null, code: null }
  } catch (error) {
    // F118: `load()` checks existence and then reads, so a state file removed
    // between the two steps surfaces as a raw ENOENT rather than the
    // `not-initialized` the existence check raised a moment earlier. Both mean
    // the same thing to a waiting caller: there is no state to observe.
    const missing = error?.code === 'not-initialized' || error?.code === 'ENOENT'
    const reason = missing
      ? `Tower state is not initialized for ${tower.root}; run tower_init first`
      : `Tower state is unreadable: ${String(error?.message ?? error)}`
    return { state: null, reason, code: missing ? String(error.code) : 'unreadable' }
  }
}

/**
 * @param {any} ctx
 * @param {{
 *   define: import('../types/index.js').DefineTool,
 *   openTower: any,
 *   requireTowerActor?: (actor: any, action: string) => void,
 * }} deps
 */
export function registerWaitTool(ctx, deps) {
  const { define } = deps
  define(ctx, {
    name: 'tower_wait',
    description:
      'Wait, bounded, for one mission or roster agent until settled (default), completed, inactive or any-change. Returns reached, timeout (with the last observation) or unknown; timeoutMs is 1000-600000 (default 30000) and a wait never blocks forever. Never writes state. Details: docs/reference/tools.md.',
    parameters: WaitInput,
    aliases: { missionId: ['id'] },
    output: output(SCHEMAS.wait),
    validateArgs(args) {
      const hasMission = typeof args.missionId === 'string' && args.missionId.trim().length > 0
      const hasAgent = typeof args.agent === 'string' && args.agent.trim().length > 0
      if (hasMission === hasAgent) {
        throw new TowerToolError('invalid-argument', 'tower_wait takes exactly one of missionId or agent (pass a mission id, or a roster name/agent id)')
      }
      if (args.until !== undefined && !WAIT_UNTILS.includes(args.until)) {
        throw new TowerToolError('invalid-argument', `tower_wait until must be one of ${WAIT_UNTILS.join('|')}`)
      }
      const { timeoutMs } = args
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < WAIT_MIN_TIMEOUT_MS || timeoutMs > WAIT_MAX_TIMEOUT_MS)) {
        throw new TowerToolError('invalid-argument', `tower_wait timeoutMs must be an integer between ${WAIT_MIN_TIMEOUT_MS} and ${WAIT_MAX_TIMEOUT_MS} (got ${JSON.stringify(timeoutMs)}); the default is ${WAIT_DEFAULT_TIMEOUT_MS} and a wait never exceeds ${WAIT_MAX_TIMEOUT_MS}`)
      }
    },
    async execute(args, exec, actor) {
      // Defence in depth: the authorization matrix already makes the row
      // tower-only, and this mirror keeps a direct handler call honest.
      deps.requireTowerActor?.(actor, 'wait for Tower targets')
      const tower = await deps.openTower(args.repoRoot)
      const target =
        typeof args.missionId === 'string'
          ? { missionId: args.missionId.trim() }
          : { agent: /** @type {string} */ (args.agent).trim() }
      const until = args.until ?? 'settled'
      const timeoutMs = args.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS
      const startedAt = Date.now()
      const waitedMs = () => Math.max(0, Date.now() - startedAt)
      // #245: a wait is the longest blocking phase a tool has. A cancelled
      // caller leaves at the next poll boundary instead of sleeping out the
      // rest of the requested window; the wait writes nothing to release.
      const cancelled = { tool: 'tower_wait', phase: 'wait', startedAt }
      assertNotCancelled(exec?.signal, cancelled)
      /** @type {string | null} */
      let baseline = null
      // The last roster row observed for an agent target. A row that vanishes
      // mid-wait is `missing` (a settled state) rather than an unknown target:
      // the target existed when the wait began, so its absence is the target's
      // final state, not a typo. `any-change` observes the same target, so a
      // disappearance there is also a reached change, reported as `missing`.
      /** @type {any} */
      let lastAgentRow = null
      // #315: a failed read is retried inside this wait's own budget (250ms,
      // doubling to a 2s cap, never past the deadline). `reads` keeps the
      // first-round terminal case exact; `failedReads` is the evidence an
      // expired deadline carries. The first read of a wait that reports an
      // uninitialized tower stays terminal: waiting cannot create the catalog.
      let reads = 0
      let failedReads = 0
      let retryDelayMs = WAIT_RETRY_BASE_MS

      for (;;) {
        assertNotCancelled(exec?.signal, cancelled)
        const { state, reason, code } = await readState(tower)
        reads += 1
        if (!state) {
          // A single failed read is not an answer; only a deadline is (#315).
          // F118: a state file that disappears between load()'s existence check
          // and its read surfaces as a raw ENOENT, so the first read treats both
          // codes as the same terminal condition — waiting cannot create state.
          if ((code === 'not-initialized' || code === 'ENOENT') && reads === 1) {
            return { status: 'unknown', waitedMs: waitedMs(), target, reason, attempts: 1, lastReason: reason }
          }
          failedReads += 1
          const failedRemaining = timeoutMs - (Date.now() - startedAt)
          if (failedRemaining <= 0) {
            return { status: 'unknown', waitedMs: waitedMs(), target, reason, attempts: failedReads, lastReason: reason }
          }
          await raceCancellation(sleep(Math.min(retryDelayMs, failedRemaining)), exec?.signal, cancelled)
          retryDelayMs = Math.min(retryDelayMs * 2, WAIT_RETRY_MAX_MS)
          continue
        }
        retryDelayMs = WAIT_RETRY_BASE_MS
        const observation = observeWaitTarget(state, target)
        if (!observation.found) {
          if (lastAgentRow && (until === 'settled' || until === 'inactive' || until === 'any-change')) {
            return { status: 'reached', waitedMs: waitedMs(), target, detail: { until, agent: { ...agentSummary(lastAgentRow), state: 'missing' } } }
          }
          return { status: 'unknown', waitedMs: waitedMs(), target, reason: observation.reason }
        }
        if (observation.row) lastAgentRow = observation.row
        if (until === 'any-change') {
          const fingerprint = observationFingerprint(observation)
          if (baseline !== null && fingerprint !== baseline) {
            return { status: 'reached', waitedMs: waitedMs(), target, detail: waitReachedDetail(observation, until) }
          }
          baseline = fingerprint
        } else if (waitConditionMet(observation, until)) {
          return { status: 'reached', waitedMs: waitedMs(), target, detail: waitReachedDetail(observation, until) }
        }
        const remaining = timeoutMs - (Date.now() - startedAt)
        if (remaining <= 0) {
          return { status: 'timeout', waitedMs: waitedMs(), target, last: waitTimeoutLast(observation, Number.isInteger(state.revision) ? state.revision : 0) }
        }
        // Bounded sleep; the next round re-reads state once. No lock is held
        // between reads, so a writer never waits on a waiting caller. The sleep
        // is raced against the caller's signal so a cancelled wait returns now.
        await raceCancellation(sleep(Math.min(WAIT_POLL_MS, remaining)), exec?.signal, cancelled)
      }
    },
  })
}
