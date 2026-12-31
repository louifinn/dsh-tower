// Host-owned scheduler and plan-review runtime glue (#263/#267, ADR 0018/0021).
//
// This module holds the process-local timers and turns the pure/app scheduler
// decisions into internal Tower calls. It never goes through tower_script and
// is not a model-facing surface:
//  - `onStateCommitted` is called by Tower.writeState after a state commit;
//    it schedules one coalesced detached tick (setTimeout 0, unref) plus a
//    bounded fallback timer (`scheduler.fallbackIntervalMs`, unref) that is
//    armed on attach and rearms after every firing;
//  - `observeAgentLiveness` passes an explicit `ctx.get('agents')` observation
//    into reconciliation (missing/unreadable never proves life);
//  - `spawnScheduledAgent` calls the same internal `tower_spawn` handler the
//    facade dispatches to (with the live tower agent as parent), passing the
//    action id as the idempotency token so a repeated tick can never spawn
//    twice; `mergeScheduledAction` calls the internal merge use case;
//  - `runPlanReviewer` verifies the built-in read-only reviewer composition
//    and an explicit distinct planner/reviewer model route before/after a
//    fresh child activation through the Host `subagents` seam, recording the
//    actual resolved child route;
//  - `maybeOpenPlanReviewDialog` opens one durable tower-plan-review
//    userQuestions request after a needs-human/exhausted review commits when
//    the owner and userQuestions service are live; answers resolve through the
//    audited human decision transaction (Revise records opinion only).
// Cold or absent tower sessions are never auto-resumed: automatic ticks run
// only while the tower agent is live in `ctx.get('agents')` (ADR 0025).
// @ts-check
import { createHash } from 'node:crypto'
import { buildActivationSpec, resolveSpawnProvider } from '../app/host-contract.js'
import { buildAgentOptions } from '../app/spawn-support.js'
import { tickScheduler } from '../app/scheduler.js'
import { runPlanReviewRound, resolveHumanPlanDecision } from '../app/plan-review.js'
import { planAutoReviewEnabled, planReviewStopReasonFailure, PLAN_REVIEW_FAILURES, PLAN_REVIEW_QUESTION_ID, PLAN_REVIEW_OPTIONS } from '../domain/plan/review.js'
import { isPlainObject, boundPlanText } from '../domain/plan/state.js'
import { validateState } from '../domain/state.js'
import { isReviewerRole } from '../domain/roles.js'
import { flushPendingAutomaticWakes } from './auto-event-wake.js'
import { observePlanRecoveryViaHost } from './plan-recovery.js'
import { recordQuestionAnswer } from './human-answer-events.js'
import { RESOLVED_REPO_ROOT } from './tool-repo.js'
import { isForegroundActive, runInBackground, whenForegroundIdle } from '../app/foreground-gate.js'

/** Internal Host scheduler adapter failure data (deferred/refused/attention), never thrown tool codes. */
const HOST_FAILURES = Object.freeze({ disposed: 'scheduler-disposed', ownerNotLive: 'owner-not-live', mergeUnavailable: 'merge-unavailable', mergeGate: 'merge-gate' })

/**
 * @param {any} ctx Cordis context
 * @param {{ getHandlers: () => Map<string, any>, now?: () => number, timers?: { setTimeout: Function, clearTimeout: Function } }} options
 */
export function createSchedulerRuntime(ctx, options) {
  const now = typeof options?.now === 'function' ? options.now : () => Date.now()
  const timers = options?.timers && typeof options.timers.setTimeout === 'function' && typeof options.timers.clearTimeout === 'function'
    ? options.timers
    : { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) }
  /** @type {Record<string, any>} */
  const state = {
    disposed: false,
    immediate: null,
    fallback: null,
    running: false,
    pending: false,
    again: false,
    tower: null,
    foregroundWaiting: false,
    activeOwner: null,
  }
  /** @type {Map<string, { controller: AbortController, promise: Promise<any> }>} */
  const dialogs = new Map()

  const liveOwnerAgent = (tower, agentId) => {
    try {
      const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      const found = agents && typeof agents.get === 'function' && typeof agentId === 'string' ? agents.get(agentId) : undefined
      return found ?? null
    } catch {
      return null
    }
  }

  /**
   * Host liveness observation from the installed AgentRegistry (`ctx.get('agents')`).
   * `list()` is authoritative for registered live agents; `get(id)` is the
   * fallback when listing fails. Missing service / thrown reads yield unknown,
   * never live proof.
   * @param {any} _tower
   * @param {string[]} agentIds
   */
  function observeAgentLiveness(_tower, agentIds) {
    let agents
    try {
      agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
    } catch {
      return { status: 'unreadable', reason: 'agents-registry-lookup-threw', checkedAt: now(), agents: {} }
    }
    if (!agents || (typeof agents.get !== 'function' && typeof agents.list !== 'function')) {
      return { status: 'unavailable', reason: 'agents-registry-unavailable', checkedAt: now(), agents: {} }
    }
    let listed = null
    let listError = null
    if (typeof agents.list === 'function') {
      try {
        const rows = agents.list()
        if (Array.isArray(rows)) {
          listed = new Map()
          for (const agent of rows) if (agent && typeof agent.id === 'string') listed.set(agent.id, agent)
        } else listError = 'agents-list-not-array'
      } catch {
        listError = 'agents-list-threw'
      }
    }
    /** @type {Record<string, any>} */
    const entries = {}
    for (const rawId of Array.isArray(agentIds) ? agentIds : []) {
      const id = String(rawId ?? '')
      if (!id) continue
      if (listed && listed.has(id)) {
        const found = listed.get(id)
        entries[id] = { state: 'live', ...(typeof found?.status === 'string' ? { status: found.status } : {}) }
        continue
      }
      if (listed) {
        entries[id] = { state: 'absent' }
        continue
      }
      if (typeof agents.get === 'function') {
        try {
          const found = agents.get(id)
          if (found) entries[id] = { state: 'live', ...(typeof found.status === 'string' ? { status: found.status } : {}) }
          else entries[id] = { state: 'absent' }
        } catch {
          entries[id] = { state: 'unknown', reason: 'agents-get-threw' }
        }
      } else entries[id] = { state: 'unknown', reason: listError ?? 'agents-list-unavailable' }
    }
    return { status: 'available', checkedAt: now(), agents: entries }
  }

  /**
   * #451: fresh bounded catalog observation for durable active plan attempts.
   * Binds only to the durable attempt runtime identity collected by the app
   * layer; never reads or returns prompts/output/transcripts.
   * @param {any} tower
   * @param {any[]} targets
   * @param {{ now?: number, signal?: AbortSignal | undefined }} [options]
   */
  async function observePlanRecovery(tower, targets, options = {}) {
    return observePlanRecoveryViaHost(ctx, tower, Array.isArray(targets) ? targets : [], { now: Number.isFinite(options?.now) ? Number(options.now) : now(), ...(options?.signal ? { signal: options.signal } : {}) })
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
    // #447: private Host-side marker identifying this as the dispatch for the
    // scheduler's already-claimed durable attempt (never a public input).
    const exec = { agent, signal: undefined, turnSignal: undefined, schedulerActionId: action.actionId }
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
      // #470: inside the drain's own background section, pass its ownership
      // token so the merge never waits on the section that invoked it.
      const result = await tower.merge({ missionId: action.missionId }, state.activeOwner ? { background: state.activeOwner } : undefined)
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

  /** @param {string} code @param {string} message */
  function reviewFailure(code, message) {
    return Object.assign(new Error(message), { code })
  }

  /**
   * Read the route an Agent actually resolves to. Installed Host 0.4.0-rc.1
   * Agent exposes `model.current()` (recorded/options selection) and `options`
   * fallback; no route is returned unless provider and model are both strings.
   * @param {any} agent
   */
  function readAgentRoute(agent) {
    try {
      const current = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined
      if (current && typeof current.provider === 'string' && current.provider.length > 0 && typeof current.model === 'string' && current.model.length > 0) {
        return {
          provider: current.provider,
          model: current.model,
          ...(typeof current.reasoningEffort === 'string' && current.reasoningEffort.length > 0 ? { reasoningEffort: current.reasoningEffort } : {}),
        }
      }
    } catch { /* fall through to options */ }
    try {
      const options = agent?.options
      if (options && typeof options.provider === 'string' && options.provider.length > 0 && typeof options.model === 'string' && options.model.length > 0) {
        return {
          provider: options.provider,
          model: options.model,
          ...(typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0 ? { reasoningEffort: options.reasoningEffort } : {}),
        }
      }
    } catch { /* unreadable */ }
    return null
  }

  /** @param {any} activation */
  function disposeQuietly(activation) {
    try {
      if (activation && typeof activation.dispose === 'function') Promise.resolve(activation.dispose()).catch(() => {})
    } catch { /* best effort teardown of a refused activation */ }
  }

  /**
   * Verify that the configured reviewer preset is the built-in, read-only
   * Tower reviewer composition. Installed Host 0.4.0-rc.1 still exposes only
   * `{id,name?,description?,order?,broken?}` from `agentPresets.list()` (no
   * tool, permission or read-only metadata) and `compositionInventory()` rows
   * of `{entryId,moduleName,enabled,condition?,fiberState?}` with `enabled`
   * boolean or `'conditional'`. A custom/arbitrary preset therefore cannot be
   * proven read-only and is refused. The built-in `tower-reviewer` is accepted
   * only when its active composition contains the `dsh-tower/reviewer` policy
   * row (which installs the read-only allow-list) and only the reviewed
   * read-only file tools; `enabled` must be literally `true`, so a conditional
   * row fails closed. Missing/ambiguous metadata fails closed.
   * @param {any} tower
   * @param {string} preset
   */
  async function verifyReviewerPreset(tower, preset) {
    if (preset !== 'tower-reviewer') {
      throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotReadOnly, `plan.autoReview.reviewerPreset "${preset}" cannot be proven read-only: Host 0.4.0-rc.1 publishes no tool or read-only metadata for arbitrary presets; only the built-in read-only tower-reviewer composition is accepted`)
    }
    let presets
    try { presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined } catch { presets = undefined }
    if (!presets || typeof presets.list !== 'function') {
      throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotVerified, 'plan.autoReview needs the Host agentPresets registry to verify the read-only tower-reviewer preset; reviewer failed closed to needs-human')
    }
    let available
    try { available = await presets.list() } catch (error) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotVerified, `cannot read the agentPresets roster to verify tower-reviewer (${boundPlanText(String(error?.message ?? error), 180)}); reviewer failed closed to needs-human`)
    }
    const entry = Array.isArray(available) ? available.find((row) => row && String(row.id) === preset) : null
    if (!entry) throw reviewFailure(PLAN_REVIEW_FAILURES.presetMissing, `plan reviewer preset "${preset}" is not registered in this profile; plan.autoReview.reviewerPreset must name the built-in read-only tower-reviewer preset`)
    if (entry.broken) throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotVerified, `plan reviewer preset "${preset}" is broken in this profile: ${boundPlanText(String(entry.broken), 200)}; reviewer failed closed`)
    if (typeof presets.compositionInventory !== 'function') {
      throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotVerified, 'Host agentPresets exposes no compositionInventory, so the read-only tower-reviewer composition cannot be verified; reviewer failed closed to needs-human')
    }
    let inventory
    try { inventory = await presets.compositionInventory() } catch (error) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotVerified, `cannot read the agent preset composition inventory to verify tower-reviewer read-only tools (${boundPlanText(String(error?.message ?? error), 180)}); reviewer failed closed`)
    }
    const composition = Array.isArray(inventory) ? inventory.find((row) => row && String(row.id) === preset) : null
    if (!composition || composition.broken) throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotVerified, `plan reviewer preset "${preset}" has no readable composition; cannot verify it is read-only`)
    const rows = Array.isArray(composition.rows) ? composition.rows : []
    const policy = rows.find((row) => row && row.moduleName === 'dsh-tower/reviewer' && row.enabled === true)
    if (!policy) throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotReadOnly, `plan reviewer preset "${preset}" does not contain the active dsh-tower/reviewer read-only policy row; a writable or unverified reviewer surface is refused`)
    const allowedReadOnlyModules = new Set(['dsh-tower/reviewer', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search'])
    const unverified = rows.find((row) => row && row.enabled !== false && !allowedReadOnlyModules.has(String(row.moduleName)))
    if (unverified) throw reviewFailure(PLAN_REVIEW_FAILURES.presetNotReadOnly, `plan reviewer preset "${preset}" contains enabled module "${String(unverified.moduleName)}" outside the verified read-only reviewer composition; a writable/ambiguous reviewer preset is refused`)
  }

  /** @param {any} tower @param {any} params */
  async function runPlanReviewer(tower, params) {
    const prompt = params?.prompt
    if (typeof prompt !== 'string') throw reviewFailure(PLAN_REVIEW_FAILURES.error, 'plan reviewer prompt is missing')
    const subagents = typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
    if (!subagents || typeof subagents.startActivation !== 'function') {
      throw reviewFailure(PLAN_REVIEW_FAILURES.unavailable, 'plan.autoReview needs the Host subagents service, which this profile does not expose; reviewer failed closed to needs-human')
    }
    const config = tower.config ?? {}
    let provider
    try {
      provider = resolveSpawnProvider(subagents, config)
    } catch (error) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.unavailable, String(error?.message ?? error))
    }
    const preset = typeof params.reviewerPreset === 'string' && params.reviewerPreset.length > 0 ? params.reviewerPreset : 'tower-reviewer'
    await verifyReviewerPreset(tower, preset)
    const alias = typeof params.reviewerModel === 'string' ? params.reviewerModel.trim() : ''
    if (!alias || alias === 'inherit') {
      throw reviewFailure(PLAN_REVIEW_FAILURES.modelUnconfigured, 'plan.autoReview.reviewerModel must explicitly name a spawn.models alias for a reviewer route distinct from the tower/planner route (empty or "inherit" is refused; no silent fallback to spawn.defaults.reviewer or the parent route)')
    }
    const pool = config.spawn?.models?.[alias]
    if (!isPlainObject(pool)) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.modelUnknown, `plan reviewer model alias "${alias}" is not defined in the profile spawn.models pool; reviewer failed closed to needs-human`)
    }
    const agentOptions = buildAgentOptions(pool)
    const plannedRoute = {
      provider: typeof agentOptions.provider === 'string' ? agentOptions.provider : '',
      model: typeof agentOptions.model === 'string' ? agentOptions.model : '',
      ...(typeof agentOptions.reasoningEffort === 'string' && agentOptions.reasoningEffort.length > 0 ? { reasoningEffort: agentOptions.reasoningEffort } : {}),
    }
    if (!plannedRoute.provider || !plannedRoute.model) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.modelUnknown, `plan reviewer model alias "${alias}" must define non-empty provider and model ids in spawn.models; reviewer failed closed to needs-human`)
    }
    const authorAgentId = typeof params.authorAgentId === 'string' ? params.authorAgentId : typeof tower.config?.towerAgentId === 'string' ? tower.config.towerAgentId : ''
    const ownerId = authorAgentId
    const ownerAgent = ownerId ? liveOwnerAgent(tower, ownerId) : null
    if (!ownerAgent) throw reviewFailure(PLAN_REVIEW_FAILURES.routeUnverified, `the live tower/planner agent${ownerId ? ` ${ownerId}` : ''} is unavailable; cannot verify the reviewer route is distinct from the planner route`)
    const ownerRoute = readAgentRoute(ownerAgent)
    if (!ownerRoute) throw reviewFailure(PLAN_REVIEW_FAILURES.routeUnverified, 'the live tower/planner agent does not expose its resolved model route; refusing an unverified reviewer route')
    if (plannedRoute.provider === ownerRoute.provider && plannedRoute.model === ownerRoute.model) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.routeNotDistinct, `plan.autoReview.reviewerModel alias "${alias}" resolves to ${plannedRoute.provider}/${plannedRoute.model}, the same route as the tower/planner; configure a distinct reviewer route`)
    }
    const parent = ownerAgent
    // DSH 0.4.0-rc.1 removed `SubagentStartRequest.outputSchema`: the reviewer
    // is asked for the verdict JSON in its text prompt instead. Never send
    // `outputSchema` or any other structured-output field here.
    const request = {
      cwd: typeof params.cwd === 'string' && params.cwd.length > 0 ? params.cwd : tower.root,
      agentPreset: preset,
      prompt: [{ type: 'text', text: prompt }],
      parent,
      maxDepth: 1,
      agentOptions,
    }
    const label = `tower-plan-review-r${params.expectedRevision}-round${params.round}`
    const spec = buildActivationSpec(subagents, { provider, label, name: `plan-reviewer-r${params.expectedRevision}`, request, signal: params.signal })
    let activation
    try {
      activation = await subagents.startActivation(spec)
    } catch (error) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.activationFailed, `plan reviewer activation failed: ${String(error?.message ?? error).slice(0, 300)}`)
    }
    let actualRoute
    let childId = ''
    try {
      childId = activation?.childId !== undefined ? String(activation.childId) : ''
      if (!childId) throw reviewFailure(PLAN_REVIEW_FAILURES.routeUnverified, 'the Host activation did not expose the fresh reviewer child id; cannot verify its resolved route')
      const registry = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      const childAgent = registry && typeof registry.get === 'function' ? registry.get(childId) : undefined
      actualRoute = readAgentRoute(childAgent)
      if (!actualRoute) throw reviewFailure(PLAN_REVIEW_FAILURES.routeUnverified, `the live reviewer child ${childId} does not expose its resolved model route; refusing an unverified reviewer route`)
      if (actualRoute.provider !== plannedRoute.provider || actualRoute.model !== plannedRoute.model) {
        throw reviewFailure(PLAN_REVIEW_FAILURES.routeUnverified, `reviewer child ${childId} actually resolved ${actualRoute.provider}/${actualRoute.model}, not the explicit configured route ${plannedRoute.provider}/${plannedRoute.model}; ambiguous reviewer route refused`)
      }
      if (actualRoute.provider === ownerRoute.provider && actualRoute.model === ownerRoute.model) {
        throw reviewFailure(PLAN_REVIEW_FAILURES.routeNotDistinct, `reviewer child ${childId} resolved to the tower/planner route ${actualRoute.provider}/${actualRoute.model}; an independent distinct reviewer route is required`)
      }
    } catch (error) {
      disposeQuietly(activation)
      if (typeof error?.code === 'string' && error.code.startsWith('reviewer-')) throw error
      throw reviewFailure(PLAN_REVIEW_FAILURES.routeUnverified, `could not verify the actual reviewer route: ${String(error?.message ?? error).slice(0, 260)}`)
    }
    try {
      const result = await activation.result
      // DSH 0.4 `SubagentResult` carries only `output` (final assistant
      // ContentBlocks), optional `diagnostic` and `stopReason`; there is no
      // `structured` field. Classify the stop reason before exposing output so
      // refusal/error/truncated/aborted output can never be parsed into a pass.
      const failure = planReviewStopReasonFailure(result?.stopReason, result?.diagnostic)
      if (failure) return { ok: false, error: failure }
      return {
        ok: true,
        output: result?.output,
        reviewer: {
          agentId: childId,
          name: label,
          preset,
          model: actualRoute.model,
          modelAlias: alias,
          route: actualRoute,
          ...(authorAgentId ? { parentAgentId: authorAgentId } : {}),
        },
      }
    } catch (error) {
      throw reviewFailure(PLAN_REVIEW_FAILURES.resultFailed, `plan reviewer failed: ${String(error?.message ?? error).slice(0, 300)}`)
    }
  }

  function unrefTimer(id) {
    if (id && typeof id.unref === 'function') id.unref()
    return id
  }

  /** @param {any} tower */
  function fallbackInterval(tower) {
    const raw = Number(tower?.config?.scheduler?.fallbackIntervalMs)
    return Number.isFinite(raw) ? Math.max(1000, Math.min(3600000, raw)) : 30000
  }

  /**
   * Arm the bounded fallback wake if one is not already pending. The timer
   * rearms itself after every firing (including unchanged ticks) so pending
   * grace recovery and abandoned claims never depend on an unrelated write.
   * @param {any} tower
   */
  function armFallback(tower) {
    if (state.disposed || !tower || state.fallback) return
    state.tower = tower
    state.fallback = timers.setTimeout(() => {
      state.fallback = null
      if (state.disposed) return
      const towerNow = state.tower ?? tower
      if (!towerNow) return
      armFallback(towerNow)
      void (async () => {
        try {
          const loaded = await towerNow.load({ persist: false })
          const ownerId = typeof loaded?.towerAgentId === 'string' ? loaded.towerAgentId : ''
          if (!state.disposed && ownerId && liveOwnerAgent(towerNow, ownerId)) arm(towerNow, 0)
        } catch { /* fallback remains armed; the next firing retries read-only */ }
      })()
    }, fallbackInterval(tower))
    unrefTimer(state.fallback)
  }

  function clearTimers() {
    if (state.immediate) { timers.clearTimeout(state.immediate); state.immediate = null }
    if (state.fallback) { timers.clearTimeout(state.fallback); state.fallback = null }
  }

  /** @param {any} tower @param {number} delay */
  function arm(tower, delay) {
    if (state.disposed || !tower) return
    state.tower = tower
    if (delay !== 0) {
      armFallback(tower)
      return
    }
    if (state.running) { state.again = true; return }
    if (state.immediate) return
    state.immediate = timers.setTimeout(() => {
      state.immediate = null
      void drain(state.tower)
    }, 0)
    unrefTimer(state.immediate)
  }

  /**
   * Update the durable auto-open metadata for the same review request only.
   * A late answer for an old revision/round is never written into a new review.
   * @param {any} tower @param {any} claim @param {Record<string, any>} patch
   */
  async function markDialog(tower, claim, patch) {
    if (state.disposed) return false
    return tower.withStateLock(async (_paths, held) => {
      const st = await tower.load()
      const rev = st.plan?.review
      const req = rev?.humanRequest
      if (!isPlainObject(rev) || rev.revision !== claim.revision || Number(rev.round ?? 1) !== claim.round || !isPlainObject(req) || String(req.id) !== claim.requestId) return false
      const sameReview = ['needs-human', 'exhausted'].includes(rev.status)
      const alreadySettled = req.status === 'answered' && ['passed', 'rejected'].includes(rev.status)
      if (!sameReview && !alreadySettled) return false
      const priorState = isPlainObject(req.autoOpen) ? req.autoOpen.state : null
      if (priorState === 'answered' && patch.state !== 'answered') return false
      if (priorState === 'unavailable' && patch.state === 'opened') return false
      req.autoOpen = { ...(isPlainObject(req.autoOpen) ? req.autoOpen : {}), ...patch, updatedAt: now() }
      st.revision = (Number(st.revision) || 0) + 1
      st.updatedAt = now()
      validateState(st, tower.paths.state)
      await tower.writeState(st, held)
      return true
    })
  }

  /**
   * Persist a Revise selection from the detached decision dialog. The option
   * supplies intent/opinion only, never structured edits: the plan stays
   * parked needs-human until a caller uses mission.revisePlan with explicit
   * edits (which reopens the audited confirmation question on demand).
   * @param {any} tower @param {any} claim @param {{ opinion: string }} input
   */
  async function recordDetachedRevise(tower, claim, input) {
    if (state.disposed) return { recorded: false }
    return tower.withStateLock(async (_paths, held) => {
      const st = await tower.load()
      const rev = st.plan?.review
      const req = rev?.humanRequest
      if (!isPlainObject(rev) || rev.revision !== claim.revision || Number(rev.round ?? 1) !== claim.round || !isPlainObject(req) || String(req.id) !== claim.requestId) return { recorded: false, stale: true }
      if (!['needs-human', 'exhausted'].includes(rev.status)) return { recorded: false, stale: true }
      req.lastAnswer = { decision: 'revise', opinion: input.opinion, at: now(), nextAction: 'mission.revisePlan with explicit edits and this opinion' }
      req.autoOpen = { ...(isPlainObject(req.autoOpen) ? req.autoOpen : {}), state: 'answered', decision: 'revise', answeredAt: now() }
      if (input.opinion) rev.humanOpinion = boundPlanText(input.opinion, 2000)
      st.revision = (Number(st.revision) || 0) + 1
      st.updatedAt = now()
      validateState(st, tower.paths.state)
      await tower.writeState(st, held)
      await tower.appendActivity({ at: now(), type: 'plan.review', planRevision: claim.revision, text: `plan review r${claim.revision} round ${claim.round}: human selected REVISE without structured edits; request stays parked needs-human until mission.revisePlan supplies edits${input.opinion ? ` — ${boundPlanText(input.opinion, 300)}` : ''}` })
      return { recorded: true, decision: 'revise', awaitingEdits: true, planRevision: claim.revision, round: claim.round }
    })
  }

  /** @param {any} tower @param {any} claim @param {'pass'|'revise'|'reject'} decision @param {string} opinion @param {string} authRef */
  async function settleDetachedDialog(tower, claim, decision, opinion, authRef) {
    if (decision === 'revise') return recordDetachedRevise(tower, claim, { opinion })
    let result
    try {
      result = await resolveHumanPlanDecision(tower, { expectedRevision: claim.revision, decision, opinion, authorizationRef: authRef })
    } catch (error) {
      await markDialog(tower, claim, { state: 'answered', decision, failed: String(error?.code ?? 'error'), at: now() }).catch(() => {})
      throw error
    }
    await markDialog(tower, claim, { state: 'answered', decision, answeredAt: now() }).catch(() => {})
    return result
  }

  /**
   * A detached state commit itself opens exactly one durable Host
   * `userQuestions.ask` decision for a needs-human/exhausted plan review when a
   * live owner session and the userQuestions service are available. The
   * question uses id tower-plan-review with pass/revise/reject options.
   * Durable `humanRequest.autoOpen` plus the in-process dialog map dedupe
   * repeated ticks; a stale `opening` claim from a previous runtime is marked
   * abandoned before the new owner opens one replacement. No channel → durable
   * `unavailable` metadata, the on-demand mission.revisePlan gate remains.
   * @param {any} tower
   */
  async function maybeOpenPlanReviewDialog(tower) {
    if (state.disposed || !planAutoReviewEnabled(tower.config)) return { opened: false, reason: 'disabled' }
    const current = await tower.load({ persist: false })
    const review = current?.plan?.review
    if (!isPlainObject(review) || !['needs-human', 'exhausted'].includes(review.status)) return { opened: false, reason: 'not-needs-human' }
    const req = review.humanRequest
    if (!isPlainObject(req) || req.status !== 'open' || req.questionId !== PLAN_REVIEW_QUESTION_ID) return { opened: false, reason: 'no-open-human-request' }
    const requestId = String(req.id ?? '')
    if (!requestId) return { opened: false, reason: 'request-id-missing' }
    if (dialogs.has(requestId)) return { opened: false, reason: 'dialog-already-open' }
    const prior = isPlainObject(req.autoOpen) ? req.autoOpen : null
    if (prior && ['unavailable', 'answered'].includes(prior.state)) return { opened: false, reason: `dialog-${prior.state}` }
    const ownerId = typeof current.towerAgentId === 'string' ? current.towerAgentId : ''
    const ownerAgent = ownerId ? liveOwnerAgent(tower, ownerId) : null
    if (!ownerAgent) return { opened: false, reason: 'owner-not-live' }
    /** @type {any} */
    let claim = null
    await tower.withStateLock(async (_paths, held) => {
      const st = await tower.load()
      const rev = st.plan?.review
      const r = rev?.humanRequest
      if (!planAutoReviewEnabled(tower.config) || !isPlainObject(rev) || !['needs-human', 'exhausted'].includes(rev.status) || !isPlainObject(r) || r.status !== 'open' || r.questionId !== PLAN_REVIEW_QUESTION_ID || String(r.id) !== requestId) return
      const prev = isPlainObject(r.autoOpen) ? r.autoOpen : null
      if (prev && ['unavailable', 'answered'].includes(prev.state)) return
      r.autoOpen = {
        ...(prev && ['opening', 'opened'].includes(prev.state) ? { replacedStaleOwner: true } : {}),
        state: 'opening',
        at: now(),
        ownerAgentId: ownerId,
      }
      st.revision = (Number(st.revision) || 0) + 1
      st.updatedAt = now()
      validateState(st, tower.paths.state)
      await tower.writeState(st, held)
      claim = { requestId, revision: st.plan.revision, round: Number.isInteger(rev.round) ? rev.round : 1, status: rev.status, ownerId }
    })
    if (!claim) return { opened: false, reason: 'superseded-or-claimed' }
    const questions = typeof ctx?.get === 'function' ? ctx.get('userQuestions') : undefined
    if (!questions || typeof questions.ask !== 'function') {
      await markDialog(tower, claim, { state: 'unavailable', reason: 'user-questions-unavailable', at: now() })
      return { opened: false, reason: 'user-questions-unavailable', requestId }
    }
    const plan = current.plan ?? {}
    const missionLines = (Array.isArray(current.missions) ? current.missions : []).slice(0, 12).map((mission) => `${mission.id} ${mission.title}`)
    const lastRow = (Array.isArray(plan.reviews) ? plan.reviews : []).filter((row) => row && row.revision === claim.revision && Number(row.round ?? 1) === claim.round).pop()
    const lines = [
      `Plan revision ${claim.revision}, review round ${claim.round} (${claim.status}).`,
      missionLines.length > 0 ? `Missions: ${missionLines.join('; ')}` : 'No missions are recorded.',
      ...(lastRow ? [
        `Reviewer outcome: ${lastRow.verdict}${lastRow.error ? ` (${lastRow.error.code})` : ''}`,
        ...(Array.isArray(lastRow.findings) ? lastRow.findings.slice(0, 5).map((finding) => `- Finding: ${typeof finding === 'string' ? finding : `${finding.title}: ${finding.summary} [${finding.severity}]`}`) : []),
        ...(Array.isArray(lastRow.suggestions) ? lastRow.suggestions.slice(0, 5).map((suggestion) => `- Suggestion: ${suggestion}`) : []),
      ] : []),
      'Pass records an explicit audited human override and unblocks this revision. Revise records your intent/opinion only; the tower must then apply explicit edits through mission.revisePlan with your opinion before another review round can run. Reject keeps the plan unspawned.',
    ]
    const controller = new AbortController()
    const question = {
      id: PLAN_REVIEW_QUESTION_ID,
      header: 'Plan auto-review decision',
      question: `Plan revision ${claim.revision} round ${claim.round} needs your decision: pass, revise, or reject?`,
      detail: boundPlanText(lines.join('\n'), 4000),
      options: [
        { label: PLAN_REVIEW_OPTIONS.pass, description: 'Record an explicit audited human pass override; execution unblocks for this revision and digest.' },
        { label: PLAN_REVIEW_OPTIONS.revise, description: 'Record a revise request and optional opinion; the plan remains needs-human until explicit edits are applied through mission.revisePlan.' },
        { label: PLAN_REVIEW_OPTIONS.reject, description: 'Record the rejection; the plan stays unspawned.' },
      ],
    }
    let promise
    try {
      promise = Promise.resolve(questions.ask({ agent: ownerAgent, signal: controller.signal, questions: [question] }))
    } catch (error) {
      promise = Promise.reject(error)
    }
    dialogs.set(requestId, { controller, promise })
    promise.then(async (answer) => {
      dialogs.delete(requestId)
      if (state.disposed) return
      const list = Array.isArray(answer?.answers) ? answer.answers : []
      const choice = list.find((item) => item?.id === PLAN_REVIEW_QUESTION_ID) ?? list[0]
      const selected = Array.isArray(choice?.selected) ? choice.selected.filter((value) => typeof value === 'string') : []
      const opinion = typeof choice?.custom === 'string' ? choice.custom.trim().slice(0, 2000) : ''
      const label = selected.length === 1 ? selected[0] : ''
      const decision = label === PLAN_REVIEW_OPTIONS.pass ? 'pass' : label === PLAN_REVIEW_OPTIONS.revise ? 'revise' : label === PLAN_REVIEW_OPTIONS.reject ? 'reject' : null
      if (!decision) {
        await markDialog(tower, claim, { state: 'answered', decision: null, invalid: true, at: now() }).catch(() => {})
        return
      }
      const authRef = `userQuestions:${PLAN_REVIEW_QUESTION_ID}:${requestId}:${claim.ownerId}:${createHash('sha256').update(`${label}\u0000${opinion}`).digest('hex').slice(0, 12)}`
      try {
        await recordQuestionAnswer(ctx, tower, { agent: ownerAgent, turnSignal: controller.signal }, { questionId: PLAN_REVIEW_QUESTION_ID, answer: boundPlanText(`${decision}${opinion ? `: ${opinion}` : ''}`, 300), binding: `${claim.revision}\u0000${claim.round}\u0000${decision}\u0000${opinion || label}`, at: now() })
      } catch { /* observation; the decision transaction below is authoritative */ }
      await settleDetachedDialog(tower, claim, decision, opinion, authRef)
    }, async (error) => {
      dialogs.delete(requestId)
      if (state.disposed) return
      const code = String(error?.code ?? 'dialog-failed')
      // Any non-disposal refusal/cancellation is terminal for automatic
      // re-open: record it once as unavailable (never loop), while the
      // on-demand mission.revisePlan gate remains available. A runtime
      // disposal leaves the claim for a replacement runtime to replace once.
      await markDialog(tower, claim, { state: 'unavailable', reason: code, at: now() }).catch(() => {})
    }).catch(() => { /* detached answer errors are recorded durable above; never unhandled */ })
    await markDialog(tower, claim, { state: 'opened', at: now() }).catch(() => {})
    return { opened: true, requestId, revision: claim.revision, round: claim.round }
  }

  /** @param {any} tower */
  async function drain(tower) {
    if (state.disposed || state.running || state.pending || !tower) return
    state.pending = true
    // #470: an automatic drain never commits beside a mutating foreground call
    // or another automatic background writer. If a foreground call is active,
    // re-arm once it settles; the durable state write that triggered the tick
    // is already committed, so nothing is lost.
    let run
    try {
      run = await runInBackground(tower, (owner) => drainPass(tower, owner))
    } finally {
      state.pending = false
    }
    if (run.ran || run.reason !== 'foreground' || state.disposed || state.foregroundWaiting) return
    state.foregroundWaiting = true
    const resume = () => {
      state.foregroundWaiting = false
      if (!state.disposed) arm(state.tower ?? tower, 0)
    }
    if (isForegroundActive(tower)) whenForegroundIdle(tower, resume)
    else queueMicrotask(resume)
  }

  /** @param {any} tower @param {object} [owner] background-section ownership token */
  async function drainPass(tower, owner) {
    state.running = true
    state.activeOwner = owner ?? null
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
            try { await maybeOpenPlanReviewDialog(tower) } catch { /* missing channel is recorded as durable unavailable guidance */ }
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
      state.activeOwner = null
    }
  }

  /** Called by writeStateWithClosures after a durable commit (still in lock); only schedules timers. */
  function onStateCommitted(tower, _committedState) {
    if (state.disposed || !tower) return
    state.tower = tower
    arm(tower, 0)
    armFallback(tower)
  }

  /** @type {Record<string, any>} */
  const adapter = {
    spawnScheduledAgent,
    mergeScheduledAction,
    runPlanReviewer,
    onStateCommitted,
    observeAgentLiveness,
    observePlanRecovery,
  }

  return {
    adapter,
    /** Attach the runtime to one Tower instance (state writes schedule detached ticks). */
    attach(tower) {
      tower.schedulerRuntime = adapter
      tower.planReviewRunner = (params) => runPlanReviewer(tower, params)
      state.tower = tower
      armFallback(tower)
      return tower
    },
    onStateCommitted,
    observeAgentLiveness,
    observePlanRecovery,
    maybeOpenPlanReviewDialog,
    /** Explicitly run one coalesced tick now (internal/tests). */
    async tick(tower, tickOptions = {}) {
      return tickScheduler(tower, { ...tickOptions, runtime: tickOptions.runtime ?? adapter })
    },
    /** Explicitly run one drain pass (internal/tests): ticks + plan-review + detached dialog. */
    async run(tower) {
      return drain(tower)
    },
    dispose() {
      state.disposed = true
      state.pending = false
      state.foregroundWaiting = false
      state.activeOwner = null
      clearTimers()
      for (const dialog of dialogs.values()) {
        try { dialog.controller.abort(new Error('scheduler runtime disposed')) } catch { /* ignore */ }
      }
      dialogs.clear()
    },
  }
}
