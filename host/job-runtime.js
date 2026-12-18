// Host-side durable job runtime (#259/#260, ADR 0013).
//
// One runtime exists per plugin instance. It carries the instance boot id that
// distinguishes this apply() from a previous plugin instance in the same
// process (HMR reload), opens a fresh Tower for background work outside every
// tool call's async-local frame, catches every background rejection, and
// settles through the first-wins ledger. #262 wakes the captured live owner
// once on an actual terminal completed/failed outcome: only AFTER the terminal
// row + durable tower-jobs notice committed and the state lock released, via
// the optional ctx.get('agents') lookup in host/job-wake.js. The wake is best
// effort, never retried, never changes the job outcome or notice, and its
// attempt timestamp is persisted in a second short best-effort transaction.
// #260 links the submitting turn's signal only for verify/test/complete, and
// never converts a successful result whose final write already landed into
// cancelled after the fact: cancellation is enforced by the pipelines at
// explicit boundaries before new commands/writes.
import { randomUUID } from 'node:crypto'
import { Tower } from '../app/tower.js'
import { processAlive } from '../adapters/lock.js'
import { withCallContext } from '../adapters/call-context.js'
import { acceptJob, findActiveJob, jobActiveError, markJobNotified, reconcileJobs, settleJob } from '../app/jobs.js'
import { REPO_CODE_JOB_KINDS, jobOutcomeForError, jobOutcomeForResult } from '../domain/jobs.js'
import { TowerToolError } from '../domain/errors.js'
import { towerDeps } from './tool-runtime.js'
import { buildJobWakeMessage, wakeJobOwner } from './job-wake.js'

/**
 * An AbortError carrying the runtime/disposal reason, raised only at the
 * background task boundary when its own controller aborted.
 * @param {any} signal
 */
function abortReason(signal) {
  const error = new Error(signal?.reason instanceof Error ? signal.reason.message : 'the background job was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Create the job runtime for one plugin instance.
 *
 * Reconciliation point: only an authorized, non-cancelled MUTATING tool call
 * reaches `reconcileAuthorizedMutation`, invoked by define() after
 * authorization, the role check, the workspace lock and inside the handler
 * frame. It reconciles that repository once per plugin instance and caches
 * the no-op for later mutations. Pure reads (tower_inspect, tower_wait and
 * read-only modes of mixed tools), a tool that opts out with `skipReconcile`
 * (tower_recover's lock-record self-repair actions), authorization pre-opens,
 * denied calls and already-cancelled calls never reconcile and never write.
 * Reconciliation
 * never mutates a read-only memoized Tower: a fresh non-memoized instance is
 * used if one is passed. A failed reconcile is not cached, so a later
 * authorized mutation retries it; an explicit `reconcile(tower)` exists for
 * embedders/tests and uses the same non-memoized guard.
 *
 * Test seams: `boot`, `pid`, `isAlive`, `now`, `openTower` may be injected.
 * @param {any} ctx Cordis context (uses ctx.effect for disposal)
 * @param {{ boot?: string, pid?: number, isAlive?: (pid: number) => boolean | null, now?: () => number, openTower?: (repoRoot: string) => Promise<any> }} [options]
 */
export function createJobRuntime(ctx, options = {}) {
  const boot = typeof options.boot === 'string' && options.boot.length > 0 ? options.boot : randomUUID()
  const requestedPid = options.pid
  const pid = typeof requestedPid === 'number' && Number.isInteger(requestedPid) && requestedPid > 0 ? requestedPid : process.pid
  /** @type {{ pid: number, boot: string }} */
  const host = Object.freeze({ pid, boot })
  const isAlive = typeof options.isAlive === 'function' ? options.isAlive : processAlive
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const openTower = typeof options.openTower === 'function' ? options.openTower : (repoRoot) => Tower.open(repoRoot, towerDeps())

  let disposed = false
  /** Repositories whose first authorized mutation in this runtime reconciled successfully. @type {Set<string>} */
  const reconciled = new Set()
  /** Single-flight map for the authorized-mutation reconciliation. @type {Map<string, Promise<any>>} */
  const reconciling = new Map()
  /** In-flight background controllers keyed by job id. @type {Map<string, { controller: AbortController, promise: Promise<void> }>} */
  const runners = new Map()
  /** @type {{ jobId: string, status: string, settled: boolean, reason?: string } | null} */
  let lastSettlement = null
  /** @type {any[]} */
  const errors = []

  /** Bounded diagnostic log; a background or wake failure is never thrown to settlement. */
  function recordRuntimeError(entry) {
    errors.push(entry)
    if (errors.length > 20) errors.shift()
  }

  /**
   * Reconciliation must never mutate a read-only Tower's shared memoized state
   * snapshot. A normal mutating tool's Tower already has stateMemo=false and is
   * used directly (fresh parse/validation, no STATE_SNAPSHOTS read/write); if a
   * memoized instance is ever passed, a fresh non-memoized instance is opened
   * instead so a failed write can never poison the read cache.
   * @param {any} tower
   */
  async function reconcileTower(tower) {
    if (!tower || typeof tower.root !== 'string') return null
    if (tower.stateMemo !== true) return tower
    try {
      const fresh = await openTower(tower.root)
      return fresh && typeof fresh === 'object' ? fresh : null
    } catch {
      return null
    }
  }

  /** @param {any} tower */
  async function reconcileOnce(tower) {
    if (disposed || !tower || typeof tower.root !== 'string') return
    const key = tower.root
    if (reconciled.has(key)) return
    let pending = reconciling.get(key)
    if (!pending) {
      pending = (async () => {
        try {
          const target = await reconcileTower(tower)
          if (!target) return
          await reconcileJobs(target, { host, isAlive, now: now() })
          reconciled.add(key)
        } catch (error) {
          // A missing state (not-initialized) is not a failure and a transient
          // lock must not break a mutating call; do not cache the failure so a
          // later authorized mutation retries reconciliation.
          recordRuntimeError({ phase: 'reconcile', repoRoot: key, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) })
        } finally {
          reconciling.delete(key)
        }
      })()
      reconciling.set(key, pending)
    }
    await pending
  }

  /**
   * One best-effort wake for the runner that performed a first-wins actual
   * `completed`/`failed` settlement (#262). Runs after `settleJob` resolved,
   * i.e. after the terminal row and durable tower-jobs notice committed and
   * the Tower state lock was released. The synchronous handoff itself is never
   * inside a state lock and never awaited for turn completion: an idle owner's
   * `followup` may immediately run Tower tools and request the state lock
   * again. `notifiedAt` records only an actual delivery attempt
   * (`wakeJobOwner(...).attempted === true`) and is persisted by a separate
   * short best-effort transaction without a second notice. A missing service
   * or owner is skipped without a marker; a notice that failed to commit is
   * never woken; a wake or marker failure is contained and never retried,
   * never changes the terminal row/result/error/noticeId and never rejects
   * into the background task.
   * @param {any} tower fresh Tower opened inside the background frame
   * @param {{ job?: Record<string, any> }} settled first-wins settlement result
   */
  async function wakeAfterSettlement(tower, settled) {
    try {
      const job = settled?.job
      if (!job) return
      if (job.status !== 'completed' && job.status !== 'failed') return
      const noticeId = typeof job.noticeId === 'string' && job.noticeId.length > 0 ? job.noticeId : null
      if (!noticeId) return
      let message
      try {
        message = buildJobWakeMessage({ jobId: job.id, kind: job.kind, status: job.status, missionId: job.missionId, noticeId })
      } catch (error) {
        recordRuntimeError({ phase: 'wake', jobId: job.id, code: error?.code ?? null, message: `wake message was not built: ${String(error?.message ?? error).slice(0, 300)}` })
        return
      }
      if (disposed) return
      const attemptedAt = now()
      let wake
      try {
        wake = wakeJobOwner(ctx, { ownerId: typeof job.agentId === 'string' ? job.agentId : '', message })
      } catch (error) {
        wake = { attempted: true, delivery: 'skipped', reason: 'wake-threw' }
        recordRuntimeError({ phase: 'wake', jobId: job.id, code: error?.code ?? null, message: `wake threw: ${String(error?.message ?? error).slice(0, 300)}` })
      }
      if (wake?.attempted !== true) {
        if (wake?.reason === 'agents-lookup-threw' || wake?.reason === 'owner-lookup-threw' || wake?.reason === 'wake-threw') {
          recordRuntimeError({ phase: 'wake', jobId: job.id, code: null, message: `wake lookup failed: ${String(wake.reason)}` })
        }
        return
      }
      if (wake.delivery === 'skipped') {
        recordRuntimeError({ phase: 'wake', jobId: job.id, code: null, message: `wake attempt skipped: ${String(wake.reason ?? 'wake-threw')}` })
      }
      // One short state-lock transaction, after the wake handoff returned:
      // only notifiedAt changes. A marker failure never retries the wake,
      // never rolls back the terminal row and never becomes a job failure.
      try {
        const marked = await markJobNotified(tower, { jobId: job.id, boot, notifiedAt: attemptedAt })
        if (marked?.recorded !== true && marked?.reason !== 'already-recorded') {
          recordRuntimeError({ phase: 'wake-mark', jobId: job.id, code: null, message: `notifiedAt was not recorded: ${String(marked?.reason ?? 'unknown')}` })
        }
      } catch (error) {
        recordRuntimeError({ phase: 'wake-mark', jobId: job.id, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) })
      }
    } catch (error) {
      recordRuntimeError({ phase: 'wake', jobId: settled?.job?.id ?? null, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) })
    }
  }

  /**
   * Record one settlement attempt; never throws from a background task.
   * @param {any} tower fresh Tower opened inside the background frame
   * @param {Record<string, any>} job minted row (id/boot)
   * @param {{ status: 'completed'|'failed'|'cancelled'|'unknown', result?: any, error?: any }} outcome
   */
  async function settleOutcome(tower, job, outcome) {
    if (disposed) return
    let settled
    try {
      settled = await settleJob(tower, {
        jobId: job.id,
        boot,
        status: outcome.status,
        ...(outcome.status === 'completed' ? { result: outcome.result } : { error: outcome.error }),
        now: now(),
      })
      lastSettlement = { jobId: job.id, status: outcome.status, settled: settled?.settled === true, ...(settled?.reason ? { reason: settled.reason } : {}) }
    } catch (error) {
      // The terminal write itself failed (for example the state lock was held
      // past its budget or the disk refused the write). The row stays running
      // on disk and the next instance reconciles it to unknown; never leak an
      // unhandled rejection or retry here.
      recordRuntimeError({ phase: 'settle', jobId: job.id, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) })
      return
    }
    // A duplicate/late producer (`settled:false`), a cancelled outcome or a
    // runtime disposed while the settlement was in flight never wakes.
    if (settled?.settled !== true || disposed) return
    await wakeAfterSettlement(tower, settled)
  }

  /**
   * Start one minted job in a detached async-local frame. The whole task
   * (fresh open, run, settlement) lives inside that frame so neither the
   * submitting turn's call-scoped Tower/state cache nor its ambient signal can
   * leak in. The run always receives the runtime's own controller signal; for
   * the repository-code kinds (verify/test/complete) an optional turn signal is
   * additionally linked to that controller after acceptance (owner decision 2):
   * an explicit turn abort cancels the job, kills its child through the
   * existing adapter signal rules, and settles it `cancelled` first-wins. A
   * merge job ignores `turnSignal` and keeps surviving the turn interrupt.
   * @param {Record<string, any>} job
   * @param {string} repoRoot
   * @param {(tower: any, context: { signal: AbortSignal }) => Promise<any>} run
   * @param {(result: any) => { status: string, result?: any, error?: any }} [interpret]
   * @param {{ turnSignal?: any }} [options]
   */
  function startJob(job, repoRoot, run, interpret, options = {}) {
    const controller = new AbortController()
    const turnSignal = REPO_CODE_JOB_KINDS.includes(job.kind) ? options.turnSignal : null
    let detachTurn = () => {}
    const cancelForTurn = (reason) => {
      if (controller.signal.aborted) return
      controller.abort(reason instanceof Error ? reason : new Error('the submitting turn was interrupted; the background job was cancelled'))
    }
    if (turnSignal) {
      if (turnSignal.aborted === true) {
        // Abort raced acceptance itself: no work starts and the minted row is
        // settled cancelled first-wins by the task below.
        cancelForTurn(turnSignal.reason)
      } else if (typeof turnSignal.addEventListener === 'function') {
        const onAbort = () => cancelForTurn(turnSignal.reason)
        try {
          turnSignal.addEventListener('abort', onAbort, { once: true })
          detachTurn = () => {
            try {
              turnSignal.removeEventListener('abort', onAbort)
            } catch {
              // listener detach is best effort
            }
          }
        } catch {
          detachTurn = () => {}
        }
      }
    }
    const task = withCallContext({}, async () => {
      let freshTower = null
      /** @type {{ status: 'completed'|'failed'|'cancelled'|'unknown', result?: any, error?: any } | null} */
      let outcome = null
      try {
        freshTower = await openTower(repoRoot)
        if (controller.signal.aborted) throw abortReason(controller.signal)
        const result = await run(freshTower, { signal: controller.signal })
        // #260/F298-1/F298-2: a successful return is never blanket-converted to
        // cancelled after the fact. The run's own cancellation boundaries stop
        // before every new command/write; once the final irreversible write
        // (completion state write, receipt/red-proof commit) has landed and the
        // pipeline returns its actual result, that outcome is the truthful one.
        // A turn abort observed before a boundary is thrown by the run itself
        // and handled below as cancelled.
        outcome = /** @type {any} */ (typeof interpret === 'function' ? interpret(result) : jobOutcomeForResult(job.kind, job.missionId, result))
      } catch (error) {
        if (!disposed) {
          // Keep a run's own catalogued cancellation error (it names the exact
          // boundary and what already landed). Any other error while the linked
          // controller is aborted is a plain adapter abort: map it to the
          // catalogued cancelled outcome instead of tool-internal. A real
          // failure with a non-cancelled code keeps its underlying code.
          const mapped = jobOutcomeForError(error)
          outcome = mapped.status === 'cancelled' || !controller.signal.aborted ? mapped : jobOutcomeForError(abortReason(controller.signal))
        }
      }
      if (disposed || outcome === null) return
      if (!freshTower) {
        try {
          freshTower = await openTower(repoRoot)
        } catch (error) {
          recordRuntimeError({ phase: 'settle-open', jobId: job.id, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 300) })
          return
        }
      }
      await settleOutcome(freshTower, job, outcome)
    })
    const guarded = task.catch(() => {}).finally(() => {
      // Settlement (or disposal suppression) is final for this runner: the
      // submitting turn's listener is removed so a later turn abort can never
      // touch a settled job or retain the signal past its lifetime.
      detachTurn()
      runners.delete(job.id)
    })
    runners.set(job.id, { controller, promise: guarded })
  }

  const runtime = {
    boot,
    host,
    pid,
    get disposed() {
      return disposed
    },
    get lastSettlement() {
      return lastSettlement
    },
    get errors() {
      return [...errors]
    },
    get pendingJobIds() {
      return [...runners.keys()]
    },
    /**
     * Authorized-mutation reconciliation seam, called by define() only after
     * authorization, role check and workspace lock, inside the handler frame
     * and only when the call is not cancelled and not classified read-only.
     * @param {any} tower
     * @param {{ tool?: string }} [context]
     */
    async reconcileAuthorizedMutation(tower, context = {}) {
      if (disposed) return
      await reconcileOnce(tower)
    },
    /** Explicit reconciliation primitive for tests/embedders (awaited); never uses a memoized read snapshot. */
    async reconcile(tower) {
      const target = await reconcileTower(tower)
      if (!target) return { reconciled: [], notices: [] }
      const result = await reconcileJobs(target, { host, isAlive, now: now() })
      if (tower && typeof tower.root === 'string') reconciled.add(tower.root)
      return result
    },
    /**
     * Accept an async call and launch its background runner only when a new
     * row was minted. Returns the accepted handle with no `ok` flag.
     * `turnSignal` (#260) is the submitting tool call's live turn signal,
     * captured after acceptance. Only verify/test/complete jobs honor it: a
     * real turn interrupt aborts their run signal and settles them cancelled.
     * Merge ignores it and keeps its turn-independent lifetime.
     * @param {{ tower: any, kind: string, missionId: string, agentId: string, agentName: string, inputDigest: string, run: (tower: any, context: { signal: AbortSignal }) => Promise<any>, interpret?: (result: any) => any, turnSignal?: any }} input
     */
    async accept(input) {
      if (disposed) throw new TowerToolError('tool-internal', 'this job runtime was disposed; no new background job can be accepted')
      const accepted = await acceptJob(input.tower, {
        kind: input.kind,
        missionId: input.missionId,
        agentId: input.agentId,
        agentName: input.agentName,
        inputDigest: input.inputDigest,
        host,
        isAlive,
        now: now(),
      })
      if (accepted.created) {
        const repoRoot = input.tower.root
        if (disposed) {
          // Minted but the plugin instance went away before launch: leave the
          // running row for the next instance's authorized-mutation reconcile
          // to mark unknown, never start work from a disposed runtime.
        } else {
          startJob(accepted.job, repoRoot, input.run, input.interpret, { turnSignal: input.turnSignal })
        }
      }
      return accepted.response
    },
    /**
     * Refuse a synchronous call that collides with an active single-flight job.
     * Reconciles this repository first (no-op after the authorized-mutation
     * hook) so a stale running row never blocks a synchronous call forever.
     * @param {any} tower
     * @param {'merge'|'verify'|'test'|'complete'} kind
     * @param {{ missionId?: string, tool?: string }} [request]
     */
    async assertSyncAllowed(tower, kind, request = {}) {
      await reconcileOnce(tower)
      const holder = await findActiveJob(tower, { kind, missionId: request.missionId })
      if (holder) throw jobActiveError(holder, { tool: request.tool ?? `tower_${kind}`, requested: { kind, missionId: request.missionId } })
    },
    /** Await every background runner that is in flight at call time (tests/shutdown helpers). */
    async waitForIdle() {
      await Promise.all([...runners.values()].map((entry) => entry.promise))
    },
    /**
     * Plugin teardown/HMR disposer. Aborts in-flight work and suppresses this
     * instance's settlements: the rows stay running until the next instance's
     * first authorized mutation reconciles them to unknown with one notice. A
     * disposed runner therefore cannot overwrite a new instance's row.
     */
    dispose() {
      if (disposed) return
      disposed = true
      for (const entry of runners.values()) {
        try {
          entry.controller.abort(new Error('the Tower plugin instance was disposed'))
        } catch {
          // abort is best effort
        }
      }
    },
  }
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => runtime.dispose())
  }
  return runtime
}
