// Host-owned scheduler and plan-review runtime glue (#263/#267, ADR 0018/0021).
//
// This module holds the process-local timers and turns the pure/app scheduler
// decisions into internal Tower calls. It never goes through tower_script and
// is not a model-facing surface:
//  - `onStateCommitted` is called by Tower.writeState after a state commit;
//    it schedules one coalesced detached tick (setTimeout 0, unref) plus a
//    bounded fallback timer (`scheduler.fallbackIntervalMs`, unref);
//  - `spawnScheduledAgent` calls the same internal `tower_spawn` handler the
//    facade dispatches to (with the live tower agent as parent), passing the
//    action id as the idempotency token so a repeated tick can never spawn
//    twice; `mergeScheduledAction` calls the internal merge use case;
//  - `runPlanReviewer` starts one fresh read-only child through the Host
//    `subagents` seam for plan.autoReview (default off), with the configured
//    preset and optional model-pool alias.
// Cold or absent tower sessions are never auto-resumed: automatic ticks run
// only while the tower agent is live in `ctx.get('agents')` (ADR 0025).
// @ts-check
import { buildActivationSpec, resolveSpawnProvider } from '../app/host-contract.js'
import { buildAgentOptions } from '../app/spawn-support.js'
import { tickScheduler } from '../app/scheduler.js'
import { runPlanReviewRound } from '../app/plan-review.js'
import { planAutoReviewEnabled, PLAN_REVIEW_FAILURES } from '../domain/plan/review.js'
import { isReviewerRole } from '../domain/roles.js'
import { flushPendingAutomaticWakes } from './auto-event-wake.js'
import { RESOLVED_REPO_ROOT } from './tool-repo.js'

/** Internal Host scheduler adapter failure data (deferred/refused/attention), never thrown tool codes. */
const HOST_FAILURES = Object.freeze({ disposed: 'scheduler-disposed', ownerNotLive: 'owner-not-live', mergeUnavailable: 'merge-unavailable', mergeGate: 'merge-gate' })

/**
 * @param {any} ctx Cordis context
 * @param {{ getHandlers: () => Map<string, any>, now?: () => number }} options
 */
export function createSchedulerRuntime(ctx, options) {
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()
  /** @type {Record<string, any>} */
  const state = {
    disposed: false,
    immediate: null,
    fallback: null,
    running: false,
    again: false,
    tower: null,
  }

  const liveOwnerAgent = (tower, agentId) => {
    try {
      const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      const found = agents && typeof agents.get === 'function' && typeof agentId === 'string' ? agents.get(agentId) : undefined
      return found ?? null
    } catch {
      return null
    }
  }

  /** @param {any} tower @param {any} action */
  async function spawnScheduledAgent(tower, action) {
    if (state.disposed) return { ok: false, error: { code: HOST_FAILURES.disposed, message: 'scheduler runtime disposed' } }
    const definition = options?.getHandlers?.().get('tower_spawn')
    if (!definition || typeof definition.execute !== 'function') {
      return { ok: false, error: { code: 'tool-internal', message: 'internal tower_spawn handler is not mounted' } }
    }
    const snapshot = await tower.load({ persist: false })
    const ownerId = typeof snapshot.towerAgentId === 'string' ? snapshot.towerAgentId : ''
    const agent = ownerId ? liveOwnerAgent(tower, ownerId) : null
    if (!agent) {
      // Without the live parent Agent the Host activation would reject; keep
      // the intent pending for a live turn instead of recording a false death.
      return { ok: false, deferred: true, error: { code: HOST_FAILURES.ownerNotLive, message: 'the tower owner session is not live; the spawn intent stays pending for the next live turn' } }
    }
    const role = isReviewerRole(action.role) || action.kind === 'spawn-reviewer' ? 'reviewer' : 'worker'
    const args = { op: 'spawn', missionId: action.missionId, role, attemptId: action.actionId }
    // Internal handler calls use the same runtime-resolved cwd repository slot
    // the facade dispatcher binds; the scheduler never passes a selector.
    args[RESOLVED_REPO_ROOT] = tower.root
    const exec = { agent, signal: undefined, turnSignal: undefined }
    try {
      const result = await definition.execute(args, exec)
      return { ok: true, result }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /** @param {any} tower @param {any} action */
  async function mergeScheduledAction(tower, action) {
    if (state.disposed) return { ok: false, error: { code: HOST_FAILURES.disposed, message: 'scheduler runtime disposed' } }
    try {
      if (typeof tower.merge !== 'function') return { ok: false, error: { code: HOST_FAILURES.mergeUnavailable, message: 'internal merge use case is unavailable' } }
      const result = await tower.merge({ missionId: action.missionId })
      if (result && result.ok === false) {
        const blockers = Array.isArray(result.blockers) ? result.blockers.map((entry) => `${entry.code}: ${entry.detail ?? ''}`).join('; ') : ''
        return { ok: false, error: { code: HOST_FAILURES.mergeGate, message: blocksMessage(blockers, result) } }
      }
      return { ok: true, result }
    } catch (error) {
      return { ok: false, error }
    }
  }

  /** @param {string} blockers @param {any} result */
  function blocksMessage(blockers, result) {
    return (blockers || String(result?.error ?? result?.message ?? 'merge refused by the existing gate')).slice(0, 600)
  }

  /** @param {any} tower @param {any} params */
  async function runPlanReviewer(tower, params) {
    const prompt = params?.prompt
    if (typeof prompt !== 'string') throw Object.assign(new Error('plan reviewer prompt is missing'), { code: PLAN_REVIEW_FAILURES.error })
    const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw Object.assign(new Error('plan.autoReview needs the Host subagents service, which this profile does not expose; reviewer failed closed to needs-human'), { code: PLAN_REVIEW_FAILURES.unavailable })
    }
    const config = tower.config ?? {}
    let provider
    try {
      provider = resolveSpawnProvider(subagents, config)
    } catch (error) {
      throw Object.assign(new Error(String(error?.message ?? error)), { code: PLAN_REVIEW_FAILURES.unavailable })
    }
    const preset = params.reviewerPreset
    const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined
    if (presets && typeof presets.list === 'function') {
      try {
        const available = await presets.list()
        if (Array.isArray(available) && !available.some((entry) => String(entry?.id) === preset)) {
          throw Object.assign(new Error(`plan reviewer preset "${preset}" is not registered in this profile; plan.autoReview.reviewerPreset must name a registered preset`), { code: PLAN_REVIEW_FAILURES.presetMissing })
        }
      } catch (error) {
        if (error?.code === 'reviewer-preset-missing') throw error
      }
    }
    const alias = typeof params.reviewerModel === 'string' && params.reviewerModel.length > 0 ? params.reviewerModel : (typeof config.spawn?.defaults?.reviewer === 'string' ? config.spawn.defaults.reviewer : '')
    /** @type {Record<string, unknown>} */
    let agentOptions = {}
    if (alias && alias !== 'inherit') {
      const pool = config.spawn?.models?.[alias]
      if (!pool || typeof pool !== 'object') {
        throw Object.assign(new Error(`plan reviewer model alias "${alias}" is not defined in the profile spawn.models pool; reviewer failed closed to needs-human`), { code: PLAN_REVIEW_FAILURES.modelUnknown })
      }
      agentOptions = buildAgentOptions(pool)
    }
    const authorAgentId = typeof params.authorAgentId === 'string' ? params.authorAgentId : typeof tower.config?.towerAgentId === 'string' ? tower.config.towerAgentId : ''
    const ownerId = typeof params.authorAgentId === 'string' && params.authorAgentId.length > 0 ? params.authorAgentId : ''
    const parent = liveOwnerAgent(tower, ownerId) ?? { id: ownerId || 'tower' }
    const request = {
      cwd: typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : tower.root,
      agentPreset: preset,
      prompt: [{ type: 'text', text: prompt }],
      parent,
      maxDepth: 1,
      outputSchema: params.verdictSchema,
      ...(Object.keys(agentOptions).length > 0 ? { agentOptions } : {}),
    }
    const label = `tower-plan-review-r${params.expectedRevision}-round${params.round}`
    const spec = buildActivationSpec(subagents, { provider, label, name: `plan-reviewer-r${params.expectedRevision}`, request, signal: params.signal })
    let activation
    try {
      activation = await subagents.startActivation(spec)
    } catch (error) {
      throw Object.assign(new Error(`plan reviewer activation failed: ${String(error?.message ?? error).slice(0, 300)}`), { code: PLAN_REVIEW_FAILURES.activationFailed })
    }
    try {
      const result = await activation.result
      const stopReason = String(result?.stopReason ?? '')
      if (stopReason !== 'completed') {
        return { ok: false, error: { code: PLAN_REVIEW_FAILURES.incomplete, message: `plan reviewer ended with stopReason ${stopReason || 'unknown'}${result?.diagnostic ? `: ${String(result.diagnostic).slice(0, 300)}` : ''}` } }
      }
      const childId = activation?.childId !== undefined ? String(activation.childId) : ''
      return {
        ok: true,
        structured: result?.structured,
        output: result?.output,
        reviewer: {
          agentId: childId,
          name: label,
          preset,
          model: alias || 'inherit',
          ...(authorAgentId ? { parentAgentId: authorAgentId } : {}),
        },
      }
    } catch (error) {
      throw Object.assign(new Error(`plan reviewer failed: ${String(error?.message ?? error).slice(0, 300)}`), { code: PLAN_REVIEW_FAILURES.resultFailed })
    }
  }

  function clearTimers() {
    if (state.immediate) { clearTimeout(state.immediate); state.immediate = null }
    if (state.fallback) { clearTimeout(state.fallback); state.fallback = null }
  }

  /** @param {any} tower @param {number} delay */
  function arm(tower, delay) {
    if (state.disposed || !tower) return
    state.tower = tower
    if (state.running) { state.again = true; return }
    if (delay === 0) {
      if (state.immediate) return
      state.immediate = setTimeout(() => {
        state.immediate = null
        void drain(state.tower)
      }, 0)
      if (typeof state.immediate.unref === 'function') state.immediate.unref()
      return
    }
    if (state.fallback) return
    state.fallback = setTimeout(() => {
      state.fallback = null
      const towerNow = state.tower
      if (towerNow) {
        try { void Promise.resolve(towerNow.load({ persist: false })).then((loaded) => { if (loaded && typeof loaded.towerAgentId === 'string' && liveOwnerAgent(towerNow, loaded.towerAgentId)) arm(towerNow, 0) }).catch(() => {}) } catch { /* ignore */ }
      }
    }, Math.max(1000, delay))
    if (typeof state.fallback.unref === 'function') state.fallback.unref()
  }

  /** @param {any} tower */
  async function drain(tower) {
    if (state.disposed || state.running || !tower) return
    state.running = true
    try {
      do {
        state.again = false
        try {
          const loaded = await tower.load({ persist: false })
          const ownerId = typeof loaded?.towerAgentId === 'string' ? loaded.towerAgentId : ''
          if (!ownerId || !liveOwnerAgent(tower, ownerId)) break
          await tickScheduler(tower, { now: now(), runtime: adapter })
          try { await flushPendingAutomaticWakes(ctx, tower, { disposed: state.disposed }) } catch { /* best effort */ }
          if (planAutoReviewEnabled(tower.config) && !state.disposed) {
            try { await runPlanReviewRound(tower, { now: now(), runner: (params) => runPlanReviewer(tower, params) }) } catch { /* fail-closed outcomes are recorded by the runner service */ }
            try { await flushPendingAutomaticWakes(ctx, tower, { disposed: state.disposed }) } catch { /* best effort */ }
          }
          // A commit during this pass (spawn record, verdict, failure note) set
          // state.again through onStateCommitted; the loop reconciles it once
          // more and stops as soon as a tick makes no change.
        } catch {
          // A scheduled tick failure is surfaced in state/activity by the
          // service it called; the runtime never retries in a loop.
          state.again = false
        }
      } while (state.again && !state.disposed)
    } finally {
      state.running = false
    }
  }

  /** Called by writeStateWithClosures after a durable commit (still in lock); only schedules timers. */
  function onStateCommitted(tower, _committedState) {
    if (state.disposed || !tower) return
    state.tower = tower
    arm(tower, 0)
    const interval = Number(tower.config?.scheduler?.fallbackIntervalMs)
    arm(tower, Number.isFinite(interval) && interval >= 1000 ? interval : 30000)
  }

  /** @type {Record<string, any>} */
  const adapter = {
    spawnScheduledAgent,
    mergeScheduledAction,
    runPlanReviewer,
    onStateCommitted,
  }

  return {
    adapter,
    /** Attach the runtime to one Tower instance (state writes schedule detached ticks). */
    attach(tower) {
      tower.schedulerRuntime = adapter
      tower.planReviewRunner = (params) => runPlanReviewer(tower, params)
      return tower
    },
    onStateCommitted,
    /** Explicitly run one coalesced tick now (internal/tests). */
    async tick(tower, tickOptions = {}) {
      return tickScheduler(tower, { ...tickOptions, runtime: tickOptions.runtime ?? adapter })
    },
    dispose() {
      state.disposed = true
      clearTimers()
    },
  }
}
