// Tower tool registration aggregators (W5-A).
//
// The Host entry and the optional capability rows call the functions here; the
// runtime/dispatch primitive lives in `tool-runtime.js`, the cross-cutting
// observers in `tool-observers.js`, and `tool-registry.js` re-exports this
// module's stable public names. Registration order in `registerCoreTowerTools`
// is the shipped tool order and must not change.
import {
  PARENT_STATUS_OK,
  ROSTER_ACTIVITY,
  ROSTER_INACTIVE_STATES,
} from '../domain/vocabulary.js'
import {
  requireKnownActor,
  requireMissionParticipant,
  requireTowerActor,
} from './authorization.js'
import { resolveRepo } from '../adapters/git.js'
import { createGitHubForge } from '../adapters/forge-github.js'
import { resolveTowerConfig, runtimeConfig } from './config.js'
import { isConfigResolutionError } from './authorization.js'
import { reviewUnavailable } from '../domain/integration/review.js'
import { runDoctor } from './doctor.js'
import { createHmrBridge } from './hmr.js'
import { createJobRuntime } from './job-runtime.js'
import { createSchedulerRuntime } from './scheduler-runtime.js'
import { runInBackground } from '../app/foreground-gate.js'
import { createCleanupRuntime } from './cleanup-runtime.js'
import { flushAutomaticEventWakes } from './auto-event-wake.js'
import { requestHumanAcceptance } from './acceptance.js'
import { assertRuntimePreconditions } from './presets.js'
import { readStateLock } from '../adapters/store.js'
import { lockTiming } from '../adapters/persistence.js'
import { acquireLease, releaseLease, inspectLeases } from '../adapters/leases.js'
import { importLegacySnapshot, validateLegacyMap } from '../adapters/legacy.js'
import { registerInspectTool } from '../tools/inspect.js'
import { registerRecoverTool } from '../tools/recover.js'
import { registerTestTool } from '../tools/test.js'
import { registerVerifyTool } from '../tools/verify.js'
import { runVerification } from '../adapters/verify.js'
import { registerBatchTool } from '../tools/batch.js'
import { registerResourceTool } from '../tools/resource.js'
import { registerImportTool } from '../tools/import.js'
import { registerReloadTool } from '../tools/reload.js'
import { registerInitTool } from '../tools/init.js'
import { registerPlanTool } from '../tools/plan.js'
import { registerMissionTool } from '../tools/mission.js'
import { registerInterruptTool } from '../tools/interrupt.js'
import { registerSendTool } from '../tools/send.js'
import { registerInboxTool } from '../tools/inbox.js'
import { registerReviewTool } from '../tools/review.js'
import { registerMergeTool } from '../tools/merge.js'
import { registerRebaseTool } from '../tools/rebase.js'
import { registerTeardownTool } from '../tools/teardown.js'
import { registerSpawnTool } from '../tools/spawn.js'
import { registerCompleteTool } from '../tools/complete.js'
import { registerFindingTool } from '../tools/finding.js'
import { summarize as summarizeBatch } from '../domain/batch.js'
import { assertPorts } from '../ports/index.js'
import {
  COMPONENT_TOOLS,
  componentEnabled,
  componentReport,
  holdComponent,
  disabledReason,
  presetAvailable,
  PRESET_ROW_COMPONENTS,
} from './capability-registry.js'
import { createDefaultDeps } from '../adapters/default.js'
import {
  actorFor,
  checkSendRate,
  createTower,
  define,
  definedToolCount,
  enqueueSpawn,
  openTower,
  recordSpawnSuccess,
  recordSpawnThrottle,
  recordToolRegistration,
  runtimeState,
  spawnBackoffState,
  spawnBackoffView,
  spawnQueueView,
  textOf,
  watchedRepos,
} from './tool-runtime.js'
import {
  beginObservationTick,
  interruptRosterAgent,
  noteObservationSkip,
  observeActivity,
  ownershipView,
  recordObservationTick,
  runMissionDiscovery,
  verifyBatchReceiptFiles,
} from './tool-observers.js'
import { recordRosterProgress, STALLED_WINDOW_MS } from './tool-progress.js'
import { ensureRepository } from './repo-init.js'
import { rememberChildRepo } from './tool-repo.js'
import { createTowerScriptDefinition } from './facade-runtime.js'
import { registerModelRoutingContext } from './model-routing.js'
import { assertHostPtcRuntime } from './ptc-floor.js'
import { exposureWhen } from './exposure.js'
import { timedTool } from './tool-timing.js'
import { declareToolDeadline } from './tool-deadline.js'
import { plainSchema } from './tool-runtime.js'
import { attachDshGoCard } from '../domain/dsh-go-cards.js'

// #286: the catalog-read phase of one watchdog tick is bounded at 180 s.
// Observation is bounded per parent by OBSERVATION_DEADLINE_MS; the tick also
// bounds the whole pass so a state-lock wait or a huge roster cannot hold the
// single-flight slot forever. The bound covers the reads, not the sweep that
// follows them: `sweepRoster` runs after the last abort check and is not
// interruptible, so a tick can finish its sweep past this deadline and still
// report `ok`. The single-flight latch and the per-parent deadline still keep
// passes from stacking or hanging.
export const WATCHDOG_TICK_DEADLINE_MS = 180_000

/**
 * One roster-watchdog pass over one watched repository (#F73).
 *
 * Exported so the policy can be driven deterministically by
 * `tests/roster-watchdog.test.mjs` instead of waiting on the live interval.
 *
 * Two independent guards keep a live worker from being judged dead:
 * 1. `observeActivity` marks a parent whose descendant list is empty as
 *    non-authoritative, and this pass returns before writing anything unless
 *    every parent is reachable and reported at least one descendant.
 * 2. An absence needs consecutive observations spanning at least twice
 *    `spawn.staleMs` before it may reach the staleness rule. Unconfirmed
 *    absences are passed to the sweep as `unknown`, which the pure
 *    `rosterEntryStale` rule already refuses to mark.
 *
 * The invariant behind guard 2 is worth stating on its own because the sweep
 * runs in its own state-lock transaction, after this tick's snapshot:
 * **no observation is not an observation of absence.** A row that was not in
 * the snapshot this tick judged (inactive/stale at `rosterView()`, or revived
 * or spawned while the tick was running) has no evidence either way, so it is
 * handed to the sweep as `unknown` rather than left out. Leaving it out would
 * let `rosterEntryStale` fire on `observed === undefined`, which is exactly how
 * a worker that revived itself and reported completion mid-tick could be
 * re-marked stale — a completed mission then blocked by `worker-stale`. The
 * roster is re-read after the observations are recorded precisely to cover
 * rows that the snapshot predates.
 *
 * #286: every parent read is bounded by `options.observeDeadlineMs` (the reader
 * default when omitted) and the whole tick by `options.deadlineMs`
 * (`WATCHDOG_TICK_DEADLINE_MS` by default). A tick that hits either bound
 * reports `skipped: 'deadline' | 'observe-timeout'` with the timed-out count and
 * writes nothing: a partial catalog is never an authoritative sweep.
 *
 * #309: a successful tick also samples the progress facts of every live row
 * from its mission worktree (`recordRosterProgress`). A catalog sighting proves
 * the child exists, not that it is doing anything; the facts let the roster view
 * call a live child that produces nothing `stalled`. The sample runs outside
 * the state lock and after the sweep, so a row the sweep just marked inactive is
 * not sampled again. `options.now` and `options.sampler` are the deterministic
 * seams the stalled-child tests drive; production passes neither.
 * @param {any} ctx
 * @param {any} tower
 * @param {number} staleMs effective spawn.staleMs (0 disables all watchdog writes)
 * @param {{ deadlineMs?: number | undefined, observeDeadlineMs?: number | undefined, now?: number | undefined, sampler?: ((tower: any, rows: any[], input: any) => Promise<Map<string, any>>) | undefined }} [options]
 * @returns {Promise<{ skipped?: string, marked?: string[], idled?: string[], confirmed?: string[], timedOut?: number, parents?: number, deadlineMs?: number, unfinished?: number, progress?: any }>}
 */
export async function watchdogTick(ctx, tower, staleMs, options = {}) {
  const window = Number(staleMs) || 0
  if (window <= 0) return { skipped: 'disabled', unfinished: 0 }
  const view = await tower.rosterView()
  const live = view.roster.filter((entry) => !ROSTER_INACTIVE_STATES.includes(entry.state))
  if (live.length === 0) return { skipped: 'no-live-workers', unfinished: 0 }
  const parents = [...new Set(live.map((entry) => entry.parentSessionId).filter(Boolean))]
  if (parents.length === 0) return { skipped: 'unknown-parent', unfinished: 0 }
  const requestedDeadline = Number(options?.deadlineMs)
  const deadlineMs = Number.isFinite(requestedDeadline) && requestedDeadline > 0 ? requestedDeadline : WATCHDOG_TICK_DEADLINE_MS
  const requestedObserve = Number(options?.observeDeadlineMs)
  const controller = new AbortController()
  /** @type {{ signal: AbortSignal, deadlineMs?: number }} */
  const observationOptions = { signal: controller.signal }
  if (Number.isFinite(requestedObserve) && requestedObserve > 0) observationOptions.deadlineMs = requestedObserve
  const timer = setTimeout(() => controller.abort(new Error('watchdog tick deadline')), deadlineMs)
  timer.unref?.()
  try {
    const observed = await observeActivity(ctx, tower, observationOptions)
    // #239: every parent the reader did not answer for is counted, not just
    // the timed-out ones; the count rides the doctor's warn-only row.
    const unfinished = Array.isArray(observed.unfinished) ? observed.unfinished.length : 0
    // The whole-tick bound and the per-read bound are separate facts: a tick
    // aborted at the tick deadline never records observations, even with some
    // parents answered.
    if (controller.signal.aborted) {
      return { skipped: 'deadline', timedOut: observed.timedOut, parents: observed.parents, deadlineMs, unfinished }
    }
    if (Number(observed.timedOut) > 0) {
      // Same rule as an empty answer (#F73/#F83): a timed-out parent explains
      // every missing row, so there is no authoritative absence to confirm.
      return { skipped: 'observe-timeout', timedOut: observed.timedOut, parents: observed.parents, deadlineMs, unfinished }
    }
    const { activity, parentStatus, parentAuthoritative } = observed
    const authoritative = parents.every(
      (parent) => parentStatus[parent] === PARENT_STATUS_OK && parentAuthoritative[parent] === true,
    )
    if (!authoritative) {
      // Never sweep on an empty/partial catalog: an unknown parent can explain
      // every missing row, so there is no authoritative absence to confirm. The
      // empty-answer bit lives in `parentAuthoritative` (not `parentStatus`) so
      // spawn takeover keeps its "reachable, child not listed" refusal path.
      return { skipped: 'catalog-unknown', timedOut: 0, parents: observed.parents, deadlineMs, unfinished }
    }
    const present = Object.keys(activity)
    const absent = live
      .filter((entry) => entry.agentId && activity[entry.agentId] === undefined)
      .map((entry) => /** @type {string} */ (entry.agentId))
    const { candidates } = await tower.recordRosterObservations({
      present,
      absent,
      confirmations: 2,
      windowMs: window * 2,
    })
    // Re-read: `recordRosterObservations` took its own lock, so a worker that
    // revived itself (or spawned) while this tick was running is visible now but
    // was in neither `present` nor `absent`. It must reach the sweep as
    // `unknown`, never as an implicit absence.
    const observedIds = new Set([...present, ...candidates])
    const current = await tower.rosterView()
    const sweepActivity = { ...activity }
    for (const entry of current.roster ?? []) {
      const agentId = entry?.agentId ? String(entry.agentId) : ''
      if (agentId && !observedIds.has(agentId) && sweepActivity[agentId] === undefined) {
        sweepActivity[agentId] = ROSTER_ACTIVITY.unknown
      }
    }
    for (const agentId of absent) {
      if (!candidates.includes(agentId)) sweepActivity[agentId] = ROSTER_ACTIVITY.unknown
    }
    // The tick deadline may have expired during the state writes; a tick that
    // ran past its bound must not report a sweep it could not complete.
    if (controller.signal.aborted) {
      return { skipped: 'deadline', timedOut: 0, parents: observed.parents, deadlineMs, unfinished }
    }
    const result = await tower.sweepRoster({ staleMs: window, activity: sweepActivity, authoritative: true })
    // ADR 0025: agent inactive/died and attempt-settlement events committed by
    // the watchdog sweep are delivered after its write and lock release. One
    // best-effort wake each; absence/cold owner stays notice-only.
    await flushAutomaticEventWakes(ctx, tower)
    // #309: progress is evidence about work, not a second liveness rule, so a
    // sampling failure must not turn a completed sweep into a failed tick. The
    // facts are still read from the same live rows after the sweep, which is the
    // one place a roster row is already being judged.
    /** @type {any} */
    let progress
    try {
      progress = await recordRosterProgress(tower, {
        windowMs: STALLED_WINDOW_MS,
        ...(Number.isFinite(Number(options?.now)) ? { now: Number(options.now) } : {}),
        ...(typeof options?.sampler === 'function' ? { sampler: options.sampler } : {}),
      })
    } catch (error) {
      progress = {
        recorded: false,
        sampled: 0,
        entered: [],
        recovered: [],
        failed: error instanceof Error ? error.message : String(error),
      }
    }
    return {
      ...result,
      confirmed: candidates,
      timedOut: 0,
      parents: observed.parents,
      deadlineMs,
      unfinished,
      progress,
    }
  } finally {
    clearTimeout(timer)
  }
}

// The single-flight latch for the interval pass. Module state, like the tick
// counters: the interval owns it and no tool handler can start a second pass.
let watchdogInFlight = false

/**
 * Run one watchdog pass over every watched repository (#286).
 *
 * Single-flight: a slow tick (a bounded catalog read, a huge roster) must not
 * stack passes behind the interval. A call that arrives while one is running —
 * the timer's next beat, or the doctor's status read — returns
 * `{ skipped: 'in-flight' }` instead of starting another read. The last tick's
 * counters (duration, parents, timed-out parents, skipped reason) are recorded
 * for the doctor's `observation` row.
 * @param {any} ctx
 * @param {{ deadlineMs?: number | undefined, observeDeadlineMs?: number | undefined, repos?: Iterable<string> | undefined }} [options]
 */
export async function watchdogPass(ctx, options = {}) {
  // Synchronous latch: the check and the latch are in the same turn, so two
  // callers cannot both pass it.
  if (watchdogInFlight) {
    // #239: a beat that was refused still arrived; the doctor's counters must
    // show it, or a permanently wedged pass looks like no passes at all.
    noteObservationSkip()
    return { skipped: 'in-flight' }
  }
  if (!ctx.get?.('subagents')) return { skipped: 'disabled' }
  watchdogInFlight = true
  beginObservationTick()
  const startedAt = Date.now()
  /** @type {{ at: number, durationMs: number | null, parents: number, timedOut: number, unfinished: number, repos: number, skipped: string | null, failed: number }} */
  const facts = { at: startedAt, durationMs: null, parents: 0, timedOut: 0, unfinished: 0, repos: 0, skipped: null, failed: 0 }
  try {
    const repoRoots = options.repos ? [...options.repos] : [...watchedRepos()]
    facts.repos = repoRoots.length
    /** @type {string[]} */
    const skipped = []
    for (const repoRoot of repoRoots) {
      const repoStartedAt = Date.now()
      // #239: facts are keyed by the resolved repository root, never by the
      // caller-supplied path: the doctor reads tower.root, so a subdirectory
      // argument must still land on the same key.
      let repoKey = repoRoot
      try {
        const tower = await openTower(repoRoot)
        repoKey = tower.root ?? repoRoot
        // #470: keep a mutating foreground call's provisioning revision stable.
        // An in-flight pass settles before the foreground call begins; a pass
        // that starts beside one is skipped for this beat, never half-written.
        const run = await runInBackground(tower, () => watchdogTick(ctx, tower, Number(tower.config.spawn?.staleMs) || 0, {
          deadlineMs: options.deadlineMs,
          observeDeadlineMs: options.observeDeadlineMs,
        }))
        if (!run.ran) {
          skipped.push(run.reason)
          recordObservationTick({ at: repoStartedAt, durationMs: Date.now() - repoStartedAt, repos: 1, skipped: run.reason, failed: 0 }, repoKey)
          continue
        }
        const result = run.value
        facts.parents += Number(result?.parents) || 0
        facts.timedOut += Number(result?.timedOut) || 0
        facts.unfinished += Number(result?.unfinished) || 0
        if (result?.skipped) skipped.push(result.skipped)
        if (result?.skipped === 'no-live-workers') watchedRepos().delete(repoRoot)
        // #239: file the facts under this repository too, so this checkout's
        // doctor row can warn and recover on its own passes alone.
        recordObservationTick(
          {
            at: repoStartedAt,
            durationMs: Date.now() - repoStartedAt,
            parents: Number(result?.parents) || 0,
            timedOut: Number(result?.timedOut) || 0,
            unfinished: Number(result?.unfinished) || 0,
            repos: 1,
            skipped: result?.skipped ?? null,
            failed: 0,
          },
          repoKey,
        )
      } catch (error) {
        facts.failed += 1
        // #265: a watchdog failure is not an ending and must never be read as
        // one. Open attempts stay `started` (the auditable in-flight state)
        // until the next authoritative tick resolves them; the failure itself
        // is recorded where the operator reads activity, so a wedged sweep is
        // no longer invisible.
        try {
          const tower = await openTower(repoRoot)
          repoKey = tower.root ?? repoKey
          await tower.appendActivity({
            at: Date.now(),
            type: 'watchdog',
            text: `watchdog tick failed: ${String(error?.message ?? error).slice(0, 300)}; open attempts stay started until the next authoritative tick`,
          })
        } catch {
          // One repository that cannot record its failure must not stop the
          // pass for the others; the next tick retries the sweep.
        }
        // #239: file the failure under the resolved root when the repository can
        // still be opened; only a repository that cannot be opened at all falls
        // back to the caller's path.
        recordObservationTick(
          { at: repoStartedAt, durationMs: Date.now() - repoStartedAt, repos: 1, skipped: 'failed', failed: 1 },
          repoKey,
        )
      }
    }
    // The skipped reason the doctor shows: a timeout is the most important fact,
    // then a failure, then the first ordinary skip.
    facts.skipped = facts.timedOut > 0
      ? (skipped.includes('deadline') ? 'deadline' : 'observe-timeout')
      : facts.failed > 0
        ? 'failed'
        : (skipped[0] ?? (facts.repos === 0 ? 'no-repos' : 'ok'))
    return {
      skipped: facts.skipped,
      repos: facts.repos,
      parents: facts.parents,
      timedOut: facts.timedOut,
      unfinished: facts.unfinished,
      failed: facts.failed,
    }
  } finally {
    facts.durationMs = Date.now() - startedAt
    recordObservationTick(facts)
    watchdogInFlight = false
  }
}

/**
 * Register the mandatory Tower host surface (#121).
 *
 * The host owns planning, mode integration, the health contract
 * (`tower_doctor`) and the recovery escape (`tower_recover`); neither is a
 * component and neither can be switched off. The optional capabilities
 * (batch/import/leases/tests/reload) are registered by their own entry points
 * (`registerBatchCapability`, ...), so switching a component row off removes
 * exactly that capability while the host keeps working.
 */
/**
 * #266 (ADR 0020): assemble the Tower-owned GitHub forge adapter from the Host
 * context. The optional Cordis `credentials` service is read with the safe
 * `ctx.get('credentials')` seam (property access throws on rc.4 when absent);
 * its per-call `resolve(ref)` stays inside the adapter and no secret is copied
 * into Tower config, state, prompts, logs or activity. No service mounted is
 * valid: the adapter then falls back to the configured GITHUB_TOKEN environment
 * reference or the gh CLI's own credential store, else `unauthenticated`.
 */
function createHostForge(ctx) {
  let credentials = null
  try {
    credentials = typeof ctx?.get === 'function' ? ctx.get('credentials') ?? null : null
  } catch {
    credentials = null
  }
  return createGitHubForge({ credentials: credentials && typeof credentials === 'object' ? credentials : null })
}

export function registerCoreTowerTools(ctx, options = {}) {
  // Hard 3.0.0 Host floor (ADR 0026): fail startup clearly when the Host has
  // no usable ctx.ptcRuntime; no legacy tool surface is registered as fallback.
  assertHostPtcRuntime(ctx)
  runtimeState.workspaceHook = options.workspace ?? null
  runtimeState.hmrBridge = options.hmrBridge ?? null
  runtimeState.facadeHandlers.clear()
  // #259 (ADR 0013): one durable-job runtime per plugin instance. Its boot id
  // is minted here; define() calls jobs.reconcileAuthorizedMutation only for
  // authorized, non-cancelled mutating calls (inside the handler frame), never
  // for pure reads or pre-authorization opens. ctx.effect disposes it on
  // plugin teardown/HMR.
  const jobs = createJobRuntime(ctx, options.jobs ?? {})
  Object.assign(runtimeState, { jobsRuntime: jobs })
  // M326 (#263/#267): one Host scheduler runtime per plugin instance, disposed
  // with the plugin. It owns only timers and internal-service adapters; the
  // durable state machine lives in domain/plan + app/scheduler.js.
  // #470: `scheduler: false` is the explicit ordinary-host test/embedder seam
  // for suites that drive manual spawning themselves; production composes
  // registerCoreTowerTools without it and keeps the scheduler default-on.
  const schedulerRuntime = options.scheduler === false ? null : createSchedulerRuntime(ctx, { getHandlers: () => runtimeState.facadeHandlers })
  runtimeState.schedulerRuntime = schedulerRuntime
  // #408: one Host-owned debounced automatic cleanup runtime per plugin
  // instance, independent of the scheduler and its owner-live gate. Tests and
  // embedders may inject clock/timers/log/round seams through
  // `options.cleanupRuntime`; production uses the real clock and unref'ed timers.
  // #418: `cleanup: false` is the supported ordinary-host cleanup-off seam: no
  // runtime object is created, no timer/effect is installed, and no state-write
  // hook arms anything. `cleanupRuntime` remains the internal runtime-options
  // seam for cleanup's own tests and never needs to be a partial mock.
  const cleanupRuntime = options.cleanup === false ? null : createCleanupRuntime(ctx, options.cleanupRuntime ?? {})
  runtimeState.cleanupRuntime = cleanupRuntime
  if (typeof ctx.effect === 'function') {
    if (schedulerRuntime) {
      ctx.effect(() => () => {
        schedulerRuntime.dispose()
        if (runtimeState.schedulerRuntime === schedulerRuntime) runtimeState.schedulerRuntime = null
      })
    }
    // HMR/plugin teardown cancels every future cleanup timer and aborts safe
    // in-flight work; the runtime is idempotent under repeated disposal.
    if (cleanupRuntime) {
      ctx.effect(() => () => {
        cleanupRuntime.dispose()
        if (runtimeState.cleanupRuntime === cleanupRuntime) runtimeState.cleanupRuntime = null
      })
    }
  }
  // #121/#122: capability tools are part of this build even while their
  // component row is off. A row's entry point only runs when the row is on, so
  // record the declared capability names here — before any row gates
  // registration — and the concept budget reports the full 29-tool build
  // surface in every profile. `componentReport` is what names the subset that
  // is actually mounted; this count never shrinks because a user switched a
  // component off.
  // M323: the only model-facing tools are tower_script (registered below),
  // tower_mode (index.js) and optional tower_reload (tower-hmr row). Record the
  // declared direct-tool build surface before any row gates registration.
  for (const toolIds of Object.values(COMPONENT_TOOLS)) {
    for (const toolId of toolIds) {
      if (typeof toolId === 'string' && toolId.startsWith('tower_')) recordToolRegistration(toolId)
    }
  }
  // #69: the host entry (index.js) is the composition root. When it supplies the
  // port set, adopt it — validated once — instead of constructing a second set
  // here. Tests/embedders that omit deps fall back to one lazily built set.
  // #75: the event port is bound here to the live Cordis emitter; emitting is
  // best effort so a listener can never fail the tool that produced the fact.
  const baseDeps = options.deps ? assertPorts(options.deps) : (runtimeState.deps ?? createDefaultDeps())
  runtimeState.deps = {
    ...baseDeps,
    // #140: the merge gate lives in the pure domain, which cannot read the
    // component registry. Publish the two probes it needs on the port bag the
    // store already receives, so `evaluateGate` can name a disabled row as the
    // cause instead of guessing from config.
    components: {
      enabled: (id) => componentEnabled(id),
      reason: (id) => disabledReason(id),
      // Preset rows are declarative and invisible to the code registry, so the
      // synchronous `enabled` probe cannot answer for them. Callers that gate a
      // shape read this async probe, which returns null when `agentPresets` is
      // absent (unknown, not disabled).
      available: async (id) => {
        const presetId = PRESET_ROW_COMPONENTS[id]
        if (presetId) return presetAvailable(ctx, presetId)
        return componentEnabled(id)
      },
    },
    events: {
      emit(name, payload) {
        try {
          ctx.emit?.(name, payload)
        } catch {
          // events are an optional side channel; never fail a tool for them
        }
      },
    },
    // #266: Tower's own forge adapter; tests/embedders may inject options.forge
    // or a deps.forge fake provider. It is optional: branch mode never touches it.
    forge: options.forge ?? /** @type {any} */ (baseDeps).forge ?? createHostForge(ctx),
  }
  // A lightweight roster watchdog: the authoritative activity comes from the
  // subagents catalog; a missing observation after the confirmation window is
  // marked stale (never silently treated as stopped) and blocks merge via the
  // gate. watchdogTick owns the F73 guards and is tested directly.
  // #470: `watchdog: false` is the explicit ordinary-host test/embedder seam:
  // no interval is installed and no background progress pass can write state.
  if (options.watchdog !== false) {
    const watchMs = Math.max(1000, Number(runtimeConfig().mode?.heartbeatMs) || 10000)
    const timer = setInterval(() => {
      // #286: every repo, one pass, single-flight. A tick that is still reading
      // makes the next beat a recorded `in-flight` skip instead of a second
      // catalog fan-out; a rejected pass is already recorded by watchdogPass.
      void watchdogPass(ctx).catch(() => {})
    }, watchMs)
    timer.unref?.()
    ctx.effect(() => () => clearInterval(timer))
  }
  // M323: the legacy registrars below build the internal command catalog only.
  // define() stores each raw definition in runtimeState.facadeHandlers and
  // registers no Host tool while collectOnly is true.
  runtimeState.collectOnly = true
  try {
  registerInitTool(ctx, { openTower, define, actorFor, requireTowerActor, workspaceHook: runtimeState.workspaceHook, ensureRepository, resolveRepo, runtimeConfig })

  // #121: planning validates the mounted component rows as well as the presets,
  // so a review gate without its reviewer row is refused before work starts.
  registerPlanTool(ctx, { openTower, define, actorFor, requireTowerActor, assertPresetsAvailable: assertRuntimePreconditions })

  registerMissionTool(ctx, { openTower, define, actorFor, requireKnownActor, requestHumanAcceptance })

  // #163 Phase 3: the read-only views (status, roster, diff, preflight,
  // findings, doctor) share one state and three arguments; one tool with a view
  // enum replaces their separate descriptions and schemas. #406 adds the
  // seventh read-only view cleanup (autoCleanup settings + state inventory +
  // advisory), routed by the same tool without any write capability.
  registerInspectTool(ctx, {
    define,
    openTower,
    workspaceHook: runtimeState.workspaceHook,
    spawnBackoffView,
    spawnQueueView,
    observeActivity,
    componentReport,
    ownershipView,
    createTower,
    resolveRepo,
    runtimeConfig,
    resolveTowerConfig,
    isConfigResolutionError,
    runDoctor,
    // #84/#122: the doctor view reports the full registered surface. It is always
    // registered itself, and it is the reporter that names a disabled component.
    surface: () => ({ tools: definedToolCount() }),
  })

  // #131: the lease precondition needs the row state, and the app layer may not
  // import the registry, so the probe travels with the other spawn deps.
  registerSpawnTool(ctx, { openTower, define, actorFor, requireTowerActor, enqueueSpawn, observeActivity, spawnBackoffState, recordSpawnThrottle, recordSpawnSuccess, runMissionDiscovery, textOf, inspectLeases, rememberChildRepo, leaseComponent: () => ({ enabled: componentEnabled('tower-leases'), reason: disabledReason('tower-leases') }) })

  registerInterruptTool(ctx, { openTower, define, actorFor, requireTowerActor, interruptRosterAgent })


  registerSendTool(ctx, { openTower, define, actorFor, checkSendRate, observeActivity })

  registerInboxTool(ctx, { openTower, define })

  // #260: the repository-code tools share the durable-job runtime for async
  // acceptance and sync single-flight collisions.
  registerCompleteTool(ctx, { openTower, define, runMissionDiscovery, jobs, actorFor })

  registerFindingTool(ctx, { openTower, define, actorFor, requireKnownActor })


  // #M39: `review.mode:off` is the one configuration that removes tower_review
  // from the mounted surface. The name is still recorded before the decision so
  // the concept budget keeps measuring the build surface (the same rule the
  // shipped-off component rows follow), and status/doctor report the mode as
  // intentionally unavailable. A repository layer cannot re-enable the tool
  // (host/config.js refuses that); the profile owns the mounted surface.
  if (!reviewUnavailable(runtimeConfig())) registerReviewTool(ctx, { openTower, define, actorFor })

  registerMergeTool(ctx, { openTower, define, actorFor, requireTowerActor, observeActivity, jobs })

  registerRebaseTool(ctx, { openTower, define, actorFor, requireTowerActor, observeActivity })

  registerTeardownTool(ctx, { openTower, define, actorFor, requireTowerActor, observeActivity })

  // #122: the recovery escape is registered for every configuration. The lock it
  // repairs can be left behind by any crashed mutation, so an off state would be
  // worse than uninstalling the plugin.
  registerRecoverTool(ctx, { openTower, define, actorFor, requireTowerActor, readStateLock, lockTiming })
  // ADR 0025 (#357): tower_wait was removed. Automatic events replace every
  // wait/poll face; no subscription or sleep primitive exists in this layer.
  // #202: reviewer-only whitelisted execution with recorded evidence. Appended
  // last in the shipped registration order, and role-owned (see ROLE_TOOLS) so
  // it never joins the tower/host ladder. The spawn primitive lives in the adapter:
  // tools and host may not import `node:child_process`, and moving it into the
  // tool would put the very shell surface this tool exists to avoid behind the
  // reviewer's preset. `requireMissionParticipant` is the F104 binding: the role
  // gate says "a reviewer", this says "this mission's reviewer".
  registerVerifyTool(ctx, { openTower, define, actorFor, requireKnownActor, requireMissionParticipant, runVerification, jobs })
  } finally {
    runtimeState.collectOnly = false
  }
  registerTowerScript(ctx)
}

/**
 * Register the sole model-facing orchestration tool (ADR 0026). Its schema is
 * stable ({code, timeoutMs?}); role-filtered methods exist only inside the
 * generated tower.* bindings and in docs generated from the ACL matrix.
 * @param {any} ctx
 */
function registerTowerScript(ctx) {
  recordToolRegistration('tower_script')
  const raw = createTowerScriptDefinition(ctx)
  const output = attachDshGoCard(raw.output, 'tower_script')
  const definition = declareToolDeadline(timedTool({ ...raw, output, parameters: plainSchema(raw.parameters) }))
  const exposure = exposureWhen('tower_script')
  ctx.effect(() => ctx.tools.register(definition, exposure ? { when: exposure } : {}))
  // ADR 0027: live bounded model-pool/rule runtime context, outside the stable
  // tower_script method schema. Hosts without systemPrompt.context skip it.
  ctx.effect(() => registerModelRoutingContext(ctx))
}

/** Collect one optional capability's internal handler without registering a tool. */
function collectFacadeDefinition(register) {
  const previous = runtimeState.collectOnly
  runtimeState.collectOnly = true
  try {
    return register()
  } finally {
    runtimeState.collectOnly = previous
  }
}

/** Evidence batches — the `tower-batch` component (batch.* methods). */
export function registerBatchCapability(ctx) {
  collectFacadeDefinition(() => registerBatchTool(ctx, { openTower, define, actorFor, requireTowerActor, summarizeBatch, verifyBatchReceiptFiles }))
}

/** Advisory leases — the `tower-leases` component (lease.* methods). */
export function registerLeasesCapability(ctx) {
  collectFacadeDefinition(() => registerResourceTool(ctx, { openTower, define, actorFor, requireTowerActor, acquireLease, releaseLease, inspectLeases }))
}

/** Legacy import and its audit map — the `tower-import` component (import.* methods). */
export function registerImportCapability(ctx) {
  collectFacadeDefinition(() => registerImportTool(ctx, { openTower, define, actorFor, requireTowerActor, importLegacySnapshot, validateLegacyMap }))
}

/** Declared test discovery — the `tower-tests` component (test.run method). */
export function registerTestsCapability(ctx) {
  // #260: the tests capability may register after core; read the runtime the
  // core attached to this plugin instance for async acceptance/sync collision.
  const jobs = /** @type {any} */ (runtimeState).jobsRuntime
  collectFacadeDefinition(() => registerTestTool(ctx, { openTower, define, actorFor, requireKnownActor, runMissionDiscovery, jobs }))
}

/**
 * Dev hot reload — the `tower-hmr` component (shipped off).
 * The returned bridge is the one `/tower reload` and `tower_mode` report.
 */
export function registerHmrCapability(ctx, options = {}) {
  const dev = runtimeConfig().dev ?? {}
  const bridge =
    options.bridge ??
    runtimeState.hmrBridge ??
    createHmrBridge(ctx, {
      requiredIds: dev.reloadRequiredIds,
      delayMs: dev.reloadDelayMs,
      logger: ctx.logger ?? console,
    })
  registerReloadTool(ctx, { openTower, define, actorFor, requireTowerActor, sharedHmrBridge: bridge, runtimeConfig, createHmrBridge })
  return bridge
}

/**
 * Register every optional capability in-process. This is the aggregate used by
 * tests and embedders; the shipped profile mounts the capability rows instead,
 * so one row can be off without removing the rest.
 */
export function registerAllCapabilities(ctx, options = {}) {
  for (const id of ['tower-batch', 'tower-import', 'tower-leases', 'tower-tests', 'tower-hmr']) holdComponent(ctx, id)
  registerBatchCapability(ctx)
  registerImportCapability(ctx)
  registerLeasesCapability(ctx)
  registerTestsCapability(ctx)
  registerHmrCapability(ctx, options)
}

/**
 * Backwards-compatible aggregate: the mandatory host surface plus every
 * optional capability. Tests and embedders call this; the shipped composition
 * calls `registerCoreTowerTools` and lets the component rows register their own
 * capability.
 */
export function registerTowerTools(ctx, options = {}) {
  // #418: this backwards-compatible aggregate is the ordinary host-test and
  // embedder entry. It defaults background cleanup OFF so unrelated host tests
  // never start a real background state writer competing with the measured
  // call. Production composes `registerCoreTowerTools` directly (default-on),
  // and a test opts back in explicitly with `cleanup: true` or the supported
  // runtime options `cleanupRuntime: { now, timers, ... }`.
  // #470: `scheduler: false` and `watchdog: false` are the matching explicit
  // ordinary-host opt-out seams for tests that drive manual spawning/merging
  // from plan nodes themselves. They install no scheduler timer and no
  // watchdog interval; production core registration keeps both default-on.
  const opts = /** @type {Record<string, any>} */ (options && typeof options === 'object' ? options : {})
  const optIn = opts.cleanup === true || (opts.cleanup !== false && opts.cleanupRuntime !== undefined && opts.cleanupRuntime !== null)
  registerCoreTowerTools(ctx, { ...opts, cleanup: optIn })
  registerAllCapabilities(ctx, opts)
}
