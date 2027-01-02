// App-layer transaction seam for manual plan ownership (#446). Pure eligibility,
// capacity and durable append live in domain/plan/ownership.js; this wrapper
// owns the state lock, single write, validation and advisory activity row.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { isWorkerRole, isReviewerRole } from '../domain/roles.js'
import { DEATH_CAUSE, ROSTER_STATE } from '../domain/vocabulary.js'
import { closeTurnInState, isOpenTurn, reviewerReportCompletedTurn } from './turns.js'
import { settleOperationalPlanAttempt } from './plan-attempt-links.js'
import {
  activePlanAttemptForNode,
  appendManualPlanAttempt,
  checkManualPlanAttemptEligibility,
  isPlanBearingMission,
  terminalMission,
  transferLivePlanAttemptInState,
} from '../domain/plan/ownership.js'
import { latestWorkerPlanAttempt, planAttemptById, planAttemptForAction, settlePlanAttemptInState } from '../domain/plan/attempts.js'
import { fencedAttemptReplacementRefusal } from '../domain/plan/confirmed-stop.js'
import { hydrateClosedPlanForRead, restoreClosedPlanAuthorityForNodes } from './plan-cycle.js'

/**
 * Register the durable plan attempt for a fresh/recreated operational spawn
 * inside beginAttempt's already-held state transaction. Non-plan nodes no-op.
 * @param {Record<string, any>} state @param {Record<string, any>} record @param {any} input @param {any} config @param {number} now
 */
export function attachManualPlanOwnershipToOperational(state, record, input, config, now) {
  if (!input?.planActor) return null
  // #445/#446 compatibility: a manual reviewer on a legacy workerless completed
  // plan node keeps the historical unbound review path; no synthetic reviewer
  // subject or durable attempt is fabricated. Plan-review role/gate checks ran
  // before activation.
  if (isReviewerRole(input.planRole) && isPlanBearingMission(state, record.missionId) && !latestWorkerPlanAttempt(state.plan, record.missionId)) return null
  const planAttempt = appendManualPlanAttempt(state, {
    missionId: record.missionId,
    role: input.planRole ?? 'worker',
    actor: input.planActor,
    ref: input.planRef ?? input.requestId ?? record.attemptId,
    at: now,
    ...(input.planReason ? { reason: input.planReason } : {}),
    ...(input.planSource ? { source: input.planSource } : {}),
    rosterName: input.rosterName,
    operationalAttemptId: record.attemptId,
    requestToken: input.requestId ?? record.attemptId,
    config,
  })
  if (planAttempt) record.planAttemptId = planAttempt.attemptId
  return planAttempt
}

/**
 * Facade-boundary refusal for generic mission.update/updateMany lifecycle
 * patches on plan-bearing nodes. Ordinary metadata/task edits and non-plan
 * legacy behavior are left to the existing handlers unchanged.
 * @param {any} tower @param {string} method @param {Record<string, any>} legacy
 */
export async function assertFacadePlanLifecyclePatch(tower, method, legacy) {
  if (method !== 'mission.update' && method !== 'mission.updateMany') return
  const items = method === 'mission.update'
    ? [{ ...legacy, id: legacy.id ?? legacy.missionId }]
    : (Array.isArray(legacy.missions) ? legacy.missions : [])
  if (items.length === 0) return
  const state = await tower.load({ persist: false })
  for (const item of items) {
    const missionId = typeof item?.id === 'string' ? item.id : item?.missionId
    if (!isPlanBearingMission(state, missionId)) continue
    const fields = [
      ...(item.status !== undefined ? ['status'] : []),
      ...(item.clear_blockers === true || item.clearBlockers === true ? ['clearBlockers'] : []),
      ...(item.blocker !== undefined ? ['blocker'] : []),
      // Generic scope patches can reopen a completed plan node or rewrite plan
      // content without an accepted revision (#446/R481 F365-3). Scope is
      // plan-bearing input and must travel through mission.hotEdit retask.
      ...(item.scope !== undefined ? ['scope'] : []),
    ]
    if (fields.length === 0) continue
    throw new TowerToolError(
      'invalid-transition',
      `mission ${missionId} is a plan-bearing node; direct generic lifecycle/plan-bearing patch (${fields.join(', ')}) is refused because mission.update/updateMany cannot start, retry, reopen, pause-as-owner or transfer execution or rewrite planned scope. Use mission.hotEdit for ordinary planning edits (retask/retitle/scope), mission.pauseScheduler/resumeScheduler or mission.hotEdit pause/resume for scheduling gates, and agent.spawn/wake/warm-resume (ownership-aware) for execution; no state changed`,
      { details: { reason: 'plan-lifecycle-owned', missionId, fields } },
    )
  }
}

/**
 * Read-only preflight using the same authority as the final transaction.
 * Refuses ineligible/over-budget/unauthorized manual execution before any
 * provisioning, reservation or Host side effect.
 * @param {any} tower
 * @param {{ missionId: string, role: string, actor: any, config?: any, reason?: string, source?: string, agentId?: string, rosterName?: string }} input
 */
export async function preflightManualPlanAttempt(tower, input) {
  // #453: eligibility reads the authoritative attempt ledger; hydrate a closed
  // cycle's complete archived authority in memory for this preflight.
  const state = await hydrateClosedPlanForRead(tower, await tower.load({ persist: false }))
  return checkManualPlanAttemptEligibility(state, { ...input, config: input.config ?? tower.config })
}

/**
 * Commit one manual-owned plan attempt under the state lock. On a non-plan
 * mission this is a no-op returning null (legacy behavior preserved).
 * @param {any} tower
 * @param {{ missionId: string, role: string, actor: any, ref: string, reason?: string, source?: string, rosterName?: string, agentId?: string, operationalAttemptId?: string, requestToken?: string, config?: any, linkRoster?: boolean }} input
 */
export async function registerManualPlanAttempt(tower, input) {
  const attempt = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now()
    // #453: manual acquisition appends to the authoritative ledger; reload and
    // reopen a closed cycle's archived authority under the lock before append.
    await restoreClosedPlanAuthorityForNodes(tower, state, { now }, input.missionId)
    const registered = appendManualPlanAttempt(state, {
      ...input,
      config: input.config ?? tower.config,
      at: now,
    })
    if (!registered) return null
    if (input.linkRoster === true && Array.isArray(state.roster)) {
      const row = state.roster.find((entry) => entry && entry.missionId === input.missionId && (
        (typeof input.rosterName === 'string' && entry.name === input.rosterName) ||
        (typeof input.agentId === 'string' && entry.agentId === input.agentId)
      ))
      if (row) row.planAttemptId = registered.attemptId
    }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'plan.ownership',
      missionId: registered.missionId,
      text: `manual plan attempt ${registered.attemptId} acquired for plan revision ${registered.planRevision}; owner manual (operator attribution is in the durable ownership audit only)`,
    }).catch(() => {})
    return registered
  })
  return attempt
}

/**
 * Settle a manually-owned wake attempt as failed when Host delivery rejects,
 * times out or is cancelled (#446/R481 F365-1). The wake gate was never
 * mutated before delivery, so the blocked/paused/completed node stays exactly
 * as it was and remains retryable; the failed attempt no longer consumes the
 * shared live-worker slot and its roster link is removed in the same write.
 * A cancelled Host delivery has already aborted the ambient call signal, so
 * this cleanup write disarms that inherited cancellation for its state lock
 * (the same containment pattern as spawn rollback) and releases it in finally.
 * Only an active manual attempt on the matching mission is settled; repeats
 * are idempotent and mismatched ids are ignored.
 * @param {any} tower
 * @param {{ attemptId: string, missionId: string, detail: string, code?: string }} input
 */
export async function settleFailedManualWakeAttempt(tower, input) {
  if (typeof input?.attemptId !== 'string' || input.attemptId.length === 0) return null
  const paths = tower?.paths
  const suppressCancellation = Boolean(paths && typeof paths === 'object' && paths.cancellationSuppressed !== true)
  if (suppressCancellation) paths.cancellationSuppressed = true
  try {
    return await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      const now = Date.now()
      // #453: settling a failed manual wake appends a terminal record to the
      // archived attempt; reload a closed cycle's authority under the lock.
      await restoreClosedPlanAuthorityForNodes(tower, state, { now }, input.missionId)
      const attempt = planAttemptById(state?.plan, input.attemptId)
      if (!attempt || attempt.owner !== 'manual' || attempt.missionId !== input.missionId) return null
      let changed = false
      if (attempt.state === 'active') {
        const detail = typeof input.detail === 'string' && input.detail.trim().length > 0
          ? input.detail.trim()
          : `wake delivery on ${attempt.missionId} failed before the Host confirmed the turn`
        const settled = settlePlanAttemptInState(state, {
          attemptId: attempt.attemptId,
          outcome: 'failed',
          at: now,
          detail,
          ...(typeof input.code === 'string' && input.code.length > 0 ? { code: input.code } : {}),
          dispatchOutcome: 'failed',
        })
        changed = settled.changed
      }
      if (attempt.state === 'terminal') {
        for (const row of Array.isArray(state.roster) ? state.roster : []) {
          if (row && row.planAttemptId === attempt.attemptId) {
            delete row.planAttemptId
            changed = true
          }
        }
      }
      if (!changed) return attempt
      state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'plan.ownership',
        missionId: attempt.missionId,
        text: `manual plan attempt ${attempt.attemptId} settled ${String(attempt.terminalOutcome)} after failed wake delivery (${String(input.code ?? 'delivery-failed')})`,
      }).catch(() => {})
      return attempt
    })
  } finally {
    if (suppressCancellation) delete paths.cancellationSuppressed
  }
}

/** Register a stopped/ended worker wake and return its additive public receipt. */
export async function registerManualWakeAttempt(tower, input) {
  const registered = await registerManualPlanAttempt(tower, {
    ...input,
    source: 'wake',
    linkRoster: true,
  })
  return registered
    ? { planAttemptId: registered.attemptId, planOwner: registered.owner, planRevision: registered.planRevision, inputDigest: registered.inputDigest }
    : null
}

/**
 * Verify that an internal scheduler dispatch (identified by the Host runtime's
 * private exec marker, never a public argument) is launching its own claimed
 * durable plan attempt. The claim created the attempt before the Host call, so
 * this dispatch must link to that SAME attempt instead of being refused as a
 * duplicate manual acquisition or minting a second one. Non-plan missions and
 * ordinary public calls are not scheduler dispatches. A marker that does not
 * match the request token or an active durable attempt fails closed.
 * @param {any} tower
 * @param {{ schedulerActionId?: string, requestId?: string | null, missionId: string, role: string }} input
 * @returns {Promise<boolean>}
 */
export async function assertSchedulerPlanDispatch(tower, input) {
  const schedulerActionId = typeof input?.schedulerActionId === 'string' ? input.schedulerActionId : ''
  if (schedulerActionId.length === 0) return false
  if (schedulerActionId !== input.requestId) {
    throw new TowerToolError(
      'invalid-transition',
      `scheduler dispatch reference ${schedulerActionId} does not match the request token for plan node ${input.missionId}; refusing to launch an unowned or duplicate worker`,
      { details: { reason: 'scheduler-dispatch-mismatch', missionId: input.missionId, actionId: schedulerActionId } },
    )
  }
  // #453: dispatch verification is a read of the authoritative attempt ledger;
  // rehydrate a closed cycle's archived authority in memory.
  const state = await hydrateClosedPlanForRead(tower, await tower.load())
  if (!isPlanBearingMission(state, input.missionId)) return false
  const attempt = planAttemptForAction(state.plan, { actionId: schedulerActionId, missionId: input.missionId, role: input.role })
  if (!attempt || attempt.state !== 'active') {
    // #445/#447 compatibility: a legacy/unbound reviewer launch on a plan node
    // with no durable worker attempt mints no attempt and keeps the historical
    // reviewer path (never a worker duplicate, never a fabricated subject). It
    // is still the scheduler's own claimed dispatch, so it skips the manual
    // registration preflight and registers no fabricated manual attempt.
    if (isReviewerRole(input.role) && !latestWorkerPlanAttempt(state.plan, input.missionId)) return true
    throw new TowerToolError(
      'invalid-transition',
      `scheduler dispatch ${schedulerActionId} for plan node ${input.missionId} has no active durable ${input.role} attempt to own it; refusing to start an unowned or duplicate worker`,
      { details: { reason: 'scheduler-plan-attempt-missing', missionId: input.missionId, actionId: schedulerActionId } },
    )
  }
  return true
}

/**
 * Explicit plan-node takeover through the single ownership authority (#447).
 * Under the state lock this either transfers an active scheduler-owned attempt
 * in place (atomic revision + audit append + scheduler detachment for that node
 * only) or reports that the node is unstarted/legacy so the caller continues
 * the normal new-attempt registration path. Terminal plan nodes refuse before
 * any write. Non-plan missions return `{ kind: 'not-plan' }` and keep legacy
 * replacement behavior.
 * @param {any} tower
 * @param {{ missionId: string, role: string, actor: any, callRef?: string, reason?: string, config?: any, at?: number }} input
 * @returns {Promise<{ kind: 'not-plan' } | { kind: 'unstarted' } | { kind: 'transferred', attempt: Record<string, any>, action: Record<string, any> }>}
 */
export async function takeoverPlanOwnership(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Number.isFinite(input.at) ? Number(input.at) : Date.now()
    // #453: takeover eligibility and transfer read/mutate the authoritative
    // attempt ledger; a closed cycle reloads its archived authority under the
    // lock first (it persists only if a transfer actually writes).
    await restoreClosedPlanAuthorityForNodes(tower, state, { now }, input.missionId)
    if (!isPlanBearingMission(state, input.missionId)) return { kind: 'not-plan' }
    const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === input.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${input.missionId}"`)
    if (terminalMission(mission)) {
      throw new TowerToolError(
        'invalid-transition',
        `mission ${input.missionId} is ${mission.status} (terminal); terminal plan nodes can never be taken over. Use mission.hotEdit to add future work as a new node, or the existing review/merge operations; no ownership or attempt changed`,
        { details: { reason: 'plan-node-terminal', missionId: input.missionId, status: mission.status } },
      )
    }
    const existingAttempt = activePlanAttemptForNode(state.plan, input.missionId)
    if (!existingAttempt || existingAttempt.state === 'fenced') {
      // Reuse the same new-manual-attempt eligibility authority before any
      // provisioning/Host work so terminal/completed/legacy-active-unowned,
      // out-of-role, plan-review and shared-budget refusals are consistent and
      // fail closed with their guidance. A fenced attempt reaches this check
      // too: it refuses while unconfirmed and permits a fresh replacement (new
      // attempt id, current snapshot, new runtime identity) only once confirmed.
      checkManualPlanAttemptEligibility(state, {
        missionId: input.missionId,
        role: input.role,
        actor: input.actor,
        config: input.config ?? tower.config,
      })
      return { kind: 'unstarted' }
    }
    const actorId = typeof input.actor?.agentId === 'string' && input.actor.agentId.length > 0 ? input.actor.agentId : ''
    const fallbackRef = actorId.length > 0 ? actorId : `takeover-${input.missionId}`
    const rawRef = typeof input.callRef === 'string' && input.callRef.trim().length > 0 ? input.callRef.trim() : fallbackRef
    const ref = rawRef.length <= 200 ? rawRef : rawRef.slice(0, 200)
    const transferred = transferLivePlanAttemptInState(state, {
      missionId: input.missionId,
      role: input.role,
      actor: input.actor,
      ref,
      ...(typeof input.reason === 'string' && input.reason.trim().length > 0 ? { reason: input.reason.trim() } : {}),
      at: now,
      config: input.config ?? tower.config,
    })
    if (!transferred) return { kind: 'unstarted' }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    const { attempt, action } = transferred
    await tower.appendActivity({
      at: now,
      type: 'plan.ownership',
      missionId: attempt.missionId,
      text: `plan attempt ${attempt.attemptId} transferred in place from scheduler to manual owner; same attempt id and running execution (operator attribution is in the durable ownership audit only)`,
    }).catch(() => {})
    return { kind: 'transferred', attempt, action }
  })
}

/**
 * #449: early fresh-spawn/warm-resume gate for a node whose current attempt is
 * fenced. Runs before any derived roster reconciliation write: unconfirmed is
 * refused with the awaited confirmed-stop action; confirmed permits a fresh
 * replacement identity only (warm resume/wake of the dead identity is refused).
 * @param {any} tower @param {{ missionId: string, mode?: string }} input
 */
export async function preflightPlanReplacementGate(tower, { missionId, mode }) {
  // #453: read-side rehydration so archived fenced/active attempts still gate.
  const state = await hydrateClosedPlanForRead(tower, await tower.load({ persist: false }))
  const current = activePlanAttemptForNode(state.plan, missionId)
  if (!current || current.state !== 'fenced') return
  const refusal = fencedAttemptReplacementRefusal(current, mode === 'worker'
    ? { agentId: current.runtimeRefs?.agentId, rosterName: current.runtimeRefs?.rosterName }
    : {})
  if (refusal) throw refusal
}

/**
 * Preflight every plan-bearing recipient of a wake before the message is even
 * persisted. A currently-running owned attempt may still be steered; already
 * stopped/ineligible/unauthorized/over-budget targets refuse here with no
 * partial message, delivery, attempt or Host side effect.
 * @param {any} tower
 * @param {{ actor: any, to: string, roster: Array<Record<string, any>>, config?: any }} input
 */
export async function preflightPlanWake(tower, input) {
  // #453: read-side rehydration so archived active/fenced attempts still gate.
  const state = await hydrateClosedPlanForRead(tower, await tower.load({ persist: false }))
  if (!Array.isArray(state.missions) || !state.plan) return
  const broadcast = input.to === 'all'
  const rows = (Array.isArray(input.roster) ? input.roster : []).filter((row) => row && (broadcast || row.name === input.to) && (isWorkerRole(row.role) || isReviewerRole(row.role)))
  for (const row of rows) {
    if (!isPlanBearingMission(state, row.missionId)) continue
    const active = activePlanAttemptForNode(state.plan, row.missionId)
    if (active) {
      if (active.state === 'fenced') {
        const refusal = fencedAttemptReplacementRefusal(active, { agentId: row.agentId, rosterName: row.name })
        if (refusal) throw refusal
      }
      if (row.state === 'active' || row.state === 'reserved') continue
      throw new TowerToolError(
        'invalid-transition',
        `plan node ${row.missionId} already has active ${active.owner}-owned attempt ${active.attemptId}; its roster row is ${row.state}, so wake cannot register a duplicate. Inspect or settle the current attempt before retrying; no new manual attempt, message or Host delivery was created`,
        { details: { reason: 'plan-attempt-active', missionId: row.missionId, attemptId: active.attemptId, owner: active.owner } },
      )
    }
    if (row.state === 'active' || row.state === 'reserved') continue
    checkManualPlanAttemptEligibility(state, {
      missionId: row.missionId,
      role: row.role,
      actor: input.actor,
      config: input.config ?? tower.config,
      agentId: row.agentId,
      rosterName: row.name,
      source: 'wake',
    })
  }
}

/** @param {any} attempt @returns {'active' | 'terminal' | null} */
function idleWakeAttemptKind(attempt) {
  if (!attempt) return null
  if (attempt.state === 'active' && attempt.owner === 'manual') return 'active'
  // #423 R517 F383-1: accepted manual completion returns ownership to the
  // scheduler in the same terminal write, so a terminal manual-source wake is
  // recognised by its frozen receipt (the owner at terminal) instead of its
  // current owner. Scheduler-owned attempts never match.
  if (attempt.state === 'terminal' && attempt.source === 'manual' && attempt.terminalReceipt?.ownerAtTerminal === 'manual') return 'terminal'
  return null
}

/**
 * #423: the pure candidate scan shared by the authoritative idle-wake resolver
 * and the roster sweep's archived-authority gate (R519 F383-3). Returns only
 * manual-wake attempts that this exact authoritative observation can act on:
 * the bound roster row is inactive in state and catalog-idle, there is no
 * operational `state.attempts` row for the wake, and either the manual attempt
 * is still active or it is a frozen terminal completed attempt with a linked
 * open wake turn whose reviewer ending is provably completed. A terminal
 * candidate only closes its turn (read-only authority); an active candidate
 * must settle the attempt (a real authority mutation). Never mutates state.
 * @param {any} state
 * @param {{ activity?: Record<string, string>, authoritative?: boolean }} input
 * @param {number} now
 * @param {any} [planAuthority] complete authority to read (may be hydrated read-only)
 * @returns {{ kind: 'active' | 'terminal', attempt: any, row: any, rosterName: string | null }[]}
 */
export function observedIdleWakeCandidatesInState(state, input, now, planAuthority = state?.plan) {
  if (input?.authoritative !== true) return []
  const log = Array.isArray(planAuthority?.attemptLog) ? planAuthority.attemptLog : []
  if (log.length === 0) return []
  const roster = Array.isArray(state?.roster) ? state.roster : []
  const turns = Array.isArray(state?.turns) ? state.turns : []
  const activity = input.activity ?? {}
  const operational = Array.isArray(state?.attempts) ? state.attempts : []
  const candidates = []
  for (const attempt of log) {
    const kind = idleWakeAttemptKind(attempt)
    if (!kind) continue
    const refs = attempt.runtimeRefs && typeof attempt.runtimeRefs === 'object' ? attempt.runtimeRefs : {}
    const agentId = typeof refs.agentId === 'string' && refs.agentId.length > 0 && refs.agentId !== 'unknown' ? refs.agentId : null
    // R517 N517.2: the runtime-ref sentinel 'unknown' is never a roster name.
    const rosterName = typeof refs.rosterName === 'string' && refs.rosterName.length > 0 && refs.rosterName !== 'unknown' ? refs.rosterName : null
    const row = roster.find((entry) => entry && entry.planAttemptId === attempt.attemptId)
      ?? (agentId ? roster.find((entry) => entry && entry.agentId === agentId && entry.missionId === attempt.missionId) : null)
      ?? (rosterName ? roster.find((entry) => entry && entry.name === rosterName && entry.missionId === attempt.missionId) : null)
      ?? null
    if (!row) continue
    // Only the authoritative catalog-idle observation closes a wake turn. A
    // stale/missing row is a weak liveness signal and keeps owner-preserved
    // unknown; an interrupted/retired/failed row already has its own writer.
    if (row.state !== ROSTER_STATE.inactive) continue
    if (activity[String(row.agentId ?? '')] !== 'inactive') continue
    const hasOperational = operational.some((entry) => entry && (
      entry.planAttemptId === attempt.attemptId ||
      (typeof refs.operationalAttemptId === 'string' && refs.operationalAttemptId !== 'unknown' && entry.attemptId === refs.operationalAttemptId)
    ))
    if (hasOperational) continue
    const subject = { agentId: row.agentId ?? null, missionId: attempt.missionId, rosterName: row.name }
    if (kind === 'terminal') {
      // Only an accepted completion can leave a terminal manual-source wake
      // attempt with its linked wake turn still open. Close that turn at the
      // real idle ending; the frozen terminal attempt is read-only here and no
      // other outcome is invented for it.
      if (attempt.terminalOutcome !== 'completed') continue
      const linkedOpenTurn = turns.find((turn) => turn && isOpenTurn(turn) && turn.reason === 'wake' && turn.planAttemptId === attempt.attemptId && turn.missionId === attempt.missionId && turn.agentId === row.agentId)
      if (!linkedOpenTurn) continue
      if (!reviewerReportCompletedTurn(state, subject, row, now)) continue
      candidates.push({ kind, attempt, row, rosterName })
      continue
    }
    candidates.push({ kind, attempt, row, rosterName })
  }
  return candidates
}

/**
 * #423: close a manually woken worker's or reviewer's turn at the authoritative
 * idle observation. `agent.send({wake:true})` registers a durable manual-owned
 * plan attempt and opens a wake turn but creates no operational
 * `state.attempts` row, so the operational attempt resolver never sees it. When
 * an authoritative roster sweep observes the bound row `inactive` (catalog
 * idle), record the same ordinary report ending the operational ledger would:
 * settle the active manual plan attempt (completed only when the mission
 * already completed, otherwise failed and operator-held) and close the open
 * turn in the same sweep write. A terminal manual-source wake attempt is
 * already settled and frozen: when its linked wake turn is still open (a
 * manually woken reviewer recorded an accepted verdict, which #461 leaves open
 * for the real ending, and the verdict settlement terminalised the attempt),
 * the same authoritative idle observation closes only that turn `completed` and
 * never mutates or reopens the attempt. Live/reserved rows, non-manual owners
 * and attempts that already have their own operational row are never touched,
 * and a weak stale/absent observation keeps the owner-preserved unknown path
 * (#451). `planAuthority` may carry verified archived authority hydrated
 * read-only for terminal-only turn closure; only the active settlement branch
 * mutates `state.plan` and therefore requires hot/reopened authority.
 * @param {any} state
 * @param {{ activity?: Record<string, string>, authoritative?: boolean }} input
 * @param {number} now
 * @param {any} [planAuthority]
 * @returns {{ attempt: any, message: any | null, roster: any | null }[]}
 */
export function resolveObservedIdleWakeAttemptsInState(state, input, now, planAuthority = state?.plan) {
  const candidates = observedIdleWakeCandidatesInState(state, input, now, planAuthority)
  const resolved = []
  for (const { kind, attempt, row, rosterName } of candidates) {
    const subject = { agentId: row.agentId ?? null, missionId: attempt.missionId, rosterName: row.name }
    if (kind === 'terminal') {
      const closed = closeTurnInState(state, {
        ...(row.agentId ? { agentId: row.agentId } : {}),
        missionId: attempt.missionId,
        rosterName: row.name,
        outcome: 'completed',
        at: now,
      })
      if (!closed) continue
      resolved.push({
        attempt: { ...attempt, cause: DEATH_CAUSE.report, rosterName: row.name },
        message: null,
        roster: row,
      })
      continue
    }
    const mission = (Array.isArray(state.missions) ? state.missions : []).find((entry) => entry && entry.id === attempt.missionId)
    const completed = Boolean(mission && ['completed', 'merged', 'abandoned'].includes(String(mission.status)))
    const detail = completed
      ? `manually woken ${String(attempt.role)} attempt ${attempt.attemptId} reported after mission ${attempt.missionId} completed (roster observation idle)`
      : `manually woken ${String(attempt.role)} attempt ${attempt.attemptId} ended its turn without completing mission ${attempt.missionId} (roster observation idle)`
    const settled = settleOperationalPlanAttempt(state, {
      planAttemptId: attempt.attemptId,
      missionId: attempt.missionId,
      rosterName: rosterName ?? row.name,
      agentId: row.agentId ?? null,
    }, { cause: DEATH_CAUSE.report, detail }, now)
    if (!settled || settled.changed !== true) continue
    const outcome = reviewerReportCompletedTurn(state, subject, row, now) ? 'completed' : 'died'
    closeTurnInState(state, {
      ...(row.agentId ? { agentId: row.agentId } : {}),
      missionId: attempt.missionId,
      rosterName: row.name,
      outcome,
      at: now,
    })
    resolved.push({
      attempt: { ...attempt, cause: DEATH_CAUSE.report, rosterName: row.name },
      message: null,
      roster: row,
    })
  }
  return resolved
}
