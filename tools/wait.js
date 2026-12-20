// tower_wait (#201): one bounded blocking wait for a mission or roster agent.
// Returns exactly one conclusion — reached, timeout (with the last bounded
// observation) or unknown (unreadable target/catalog is not a timeout). #300
// adds until:"verdict" for a mission only: reached with the watched reviewer's
// own round recorded at/after activation and, when the row has one, on its
// reviewCommit (R340: other reviewers, stale tips and tower break-glass rounds
// never count), died when that reviewer ends without one (bounded evidence), or
// timeout while it is still live; an agent target is refused with
// invalid-argument. Never holds the state lock, never writes state or blocks
// longer than one 500 ms poll; each round re-reads state.json once read-only.
// #315: failed reads back off 250 ms doubling to a 2 s cap, never past the
// deadline; an expired deadline answers unknown. A first read of
// not-initialized/ENOENT is terminal at once (attempts:1).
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
  observeVerdictWait,
  observeWaitTarget,
  verdictDiedDetail,
  verdictReachedDetail,
  waitConditionMet,
  waitReachedDetail,
  waitTimeoutLast,
  waitVerdictTimeoutLast,
} from '../domain/read/views.js'
import { assertNotCancelled, raceCancellation } from '../host/tool-deadline.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'
/** Maximum time one poll pass sleeps before re-reading state. */
const WAIT_POLL_MS = 500
// #315: failed-read backoff starts here, doubles per retry and caps at 2 s.
const WAIT_RETRY_BASE_MS = 250
const WAIT_RETRY_MAX_MS = 2000

/** @param {number} ms @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/**
 * Read state.json once, read-only (no persist, lock or write); `code` separates
 * a first-round not-initialized/ENOENT (terminal) from transient failures (#315).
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
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, requireTowerActor?: (actor: any, action: string) => void }} deps
 */
export function registerWaitTool(ctx, deps) {
  const { define } = deps
  define(ctx, {
    name: 'tower_wait',
    description:
      'Wait on a mission or roster agent: settled (default), completed, inactive, any-change or verdict (missionId only: watched reviewer\'s round, died or timeout). Returns reached, died, timeout (last seen) or unknown. timeoutMs 1000-600000 (default 30000); writes nothing. Docs: docs/reference/tools.md.',
    parameters: WaitInput,
    aliases: { missionId: ['id'] },
    // #259/F297-1: tower_wait writes nothing; it must never trigger job reconciliation.
    readOnly: true,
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
      if (args.until === 'verdict' && hasAgent) {
        throw new TowerToolError('invalid-argument', 'tower_wait until:"verdict" waits for a review round of a mission; it applies only to a missionId target, never to an agent target')
      }
      const { timeoutMs } = args
      if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < WAIT_MIN_TIMEOUT_MS || timeoutMs > WAIT_MAX_TIMEOUT_MS)) {
        throw new TowerToolError('invalid-argument', `tower_wait timeoutMs must be an integer between ${WAIT_MIN_TIMEOUT_MS} and ${WAIT_MAX_TIMEOUT_MS} (got ${JSON.stringify(timeoutMs)}); the default is ${WAIT_DEFAULT_TIMEOUT_MS} and a wait never exceeds ${WAIT_MAX_TIMEOUT_MS}`)
      }
    },
    async execute(args, exec, actor) {
      // Defence in depth: the authorization matrix already makes the row tower-only.
      deps.requireTowerActor?.(actor, 'wait for Tower targets')
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const target =
        typeof args.missionId === 'string'
          ? { missionId: args.missionId.trim() }
          : { agent: /** @type {string} */ (args.agent).trim() }
      const until = args.until ?? 'settled'
      const timeoutMs = args.timeoutMs ?? WAIT_DEFAULT_TIMEOUT_MS
      const startedAt = Date.now()
      const waitedMs = () => Math.max(0, Date.now() - startedAt)
      // #245: a cancelled caller leaves at the next poll boundary; no release write.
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
      // #300: last reviewer row seen; a row that vanishes mid-wait is `missing` (died).
      /** @type {any} */
      let lastReviewerRow = null
      // #315: failed reads retry within the budget; `failedReads` is the expired
      // deadline's evidence. A first read of an uninitialized tower is terminal.
      let reads = 0
      let failedReads = 0
      let retryDelayMs = WAIT_RETRY_BASE_MS

      for (;;) {
        assertNotCancelled(exec?.signal, cancelled)
        const { state, reason, code } = await readState(tower)
        reads += 1
        if (!state) {
          // A single failed read is not an answer; only a deadline is (#315). F118:
          // ENOENT on the first read is terminal too — waiting cannot create state.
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
        // #300: pure read-time verdict projection; mission-only (validateArgs).
        /** @type {import('../types/index.js').WaitVerdictAssessment | null} */
        let verdictWait = null
        if (until === 'verdict') {
          verdictWait = observeVerdictWait(state, /** @type {string} */ (target.missionId), lastReviewerRow)
          if (verdictWait.reviewer) lastReviewerRow = verdictWait.reviewer
          if (verdictWait.state === 'verdict') {
            return { status: 'reached', waitedMs: waitedMs(), target, detail: verdictReachedDetail(observation.mission, verdictWait) }
          }
          if (verdictWait.state === 'died') {
            return { status: 'died', waitedMs: waitedMs(), target, detail: verdictDiedDetail(observation.mission, verdictWait) }
          }
        } else if (until === 'any-change') {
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
          const revision = Number.isInteger(state.revision) ? state.revision : 0
          const last =
            until === 'verdict' && verdictWait
              ? waitVerdictTimeoutLast(observation, revision, verdictWait)
              : waitTimeoutLast(observation, revision)
          return { status: 'timeout', waitedMs: waitedMs(), target, last }
        }
        // Bounded sleep; the next round re-reads state once. No lock is held
        // between reads, so a writer never waits on a waiting caller. The sleep
        // is raced against the caller's signal so a cancelled wait returns now.
        await raceCancellation(sleep(Math.min(WAIT_POLL_MS, remaining)), exec?.signal, cancelled)
      }
    },
  })
}
