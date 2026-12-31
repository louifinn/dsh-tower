// Mission lifecycle update use case.
import { TowerToolError } from '../domain/errors.js'
import { applyMissionUpdate, assertMissionLandingActor, normalizeActor } from '../domain/missions/lifecycle.js'
import { restoreClosedPlanAuthority, restoreClosedPlanAuthorityForNodes } from './plan-cycle.js'
import { foldReviewNotes } from '../domain/missions/review.js'
import {
  appendCheckpointToState,
  prepareAutoCheckpoint,
  recordMissionCheckpoint,
  taskDoneCheckpointNote,
} from './checkpoints.js'
import { baseMismatchMessage, isTowerRole } from '../domain/vocabulary.js'
import { validateState } from '../domain/state.js'
import { findPlanAttemptForActor } from '../domain/plan/attempts.js'
import { fullMission } from '../domain/summary.js'
import { sweepArchive } from './archive.js'
import { cleanupSandbox } from './sandbox.js'
import { expandScopeDirectories, validateScopeEntries } from '../domain/scope.js'
import { appendStateMessage } from '../domain/collab/messages.js'
import { ROLE, isReviewerRole, isWorkerRole } from '../domain/vocabulary.js'
import {
  declinedWidenOutcome,
  describeRequestedScope,
  findWidenRequest,
  normalizeRequestedScope,
  normalizeResolveWidenInput,
  normalizeWidenRequestInput,
  planWidenApproval,
  recordWidenRequest,
  requestedValidationEntries,
  widenRequestTowerMessage,
  widenResolutionMessage,
} from '../domain/missions/widen.js'
import { plannedScopeEdit, scopeDirectories, trackedPathList } from './mission-scope.js'
import { landingEditRefusal } from '../domain/forge/state.js'
import { prPreflight, refusePrUpfront } from './forge-support.js'
export { plannedDirectorySet, plannedScopeEdit, scopeDirectories, trackedPathList } from './mission-scope.js'

/**
 * #200: the one `invalid-argument` for the first unverifiable entry. The
 * message names the entry, the nearest existing prefix, and up to five tracked
 * files in the same directory; the next action depends on the operation that
 * asked: planning and a planned edit may accept a future path through
 * `allowMissingScope: true`, and since #205 a widening may too.
 * @param {import('../domain/scope.js').ScopeEntryProblem[]} problems
 * @param {'plan' | 'widen'} operation
 * @returns {never}
 */
function failScopeEntries(problems, operation, prefix = '') {
  const first = problems[0]
  const parts = [`${prefix}no tracked file matches "${first.entry}"`]
  if (first.closestPrefix.length > 0) parts.push(`nearest existing prefix "${first.closestPrefix}"`)
  if (first.candidates.length > 0) parts.push(`tracked files there: ${first.candidates.join(', ')}`)
  if (problems.length > 1) {
    const more = problems.length - 1
    parts.push(`${more} more scope ${more === 1 ? 'entry matches' : 'entries match'} no tracked file`)
  }
  throw new TowerToolError('invalid-argument', parts.join('; '), {
    nextAction: scopeNextAction(first, operation),
    details: { operation, problems },
  })
}

/**
 * #200: the recommendation a caller can actually carry out. Both planning and
 * a widening accept a future path through `allowMissingScope: true` (#205); the
 * tracking rule is the same for a planned edit, which also reports operation
 * `plan`.
 * @param {import('../domain/scope.js').ScopeEntryProblem} first
 * @param {'plan' | 'widen'} operation
 * @returns {string}
 */
function scopeNextAction(first, operation) {
  const tracked =
    first.candidates.length > 0
      ? `a tracked path such as "${first.candidates[0]}"`
      : `a tracked path${first.closestPrefix.length > 0 ? ` under "${first.closestPrefix}"` : ''}`
  if (operation === 'widen') {
    return `use ${tracked} or an existing directory; to widen to a path that does not exist yet, pass allowMissingScope: true, or declare the future path in the original plan`
  }
  return `use ${tracked}, or pass allowMissingScope: true to accept a path a mission will create`
}

/**
 * @param {string[]} scope
 * @param {string[]} trackedPaths
 * @param {ReadonlySet<string>} directories
 * @param {'plan' | 'widen'} operation
 */
export function assertScopeEntries(scope, trackedPaths, directories, operation, prefix = '') {
  const problems = validateScopeEntries(scope, { trackedPaths, directories })
  if (problems.length > 0) failScopeEntries(problems, operation, prefix)
}

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

// #221: fields that are not a lifecycle update; `id` and `actor` always ride
// along, and `fold_notes` is handled as its own audit action below.
const NON_UPDATE_KEYS = new Set(['id', 'actor', 'fold_notes'])

/**
 * #221: folding review notes is an audit action on the mission, not a lifecycle
 * update. It is tower-only, folds only this mission's own open notes, and can
 * never reopen the mission, add a blocker or touch a verdict.
 * @param {{ mission: any, state: any, actor: any, now: number }} params
 */
function planNoteFold({ mission, state, actor, now }) {
  const callingActor = actor ?? { name: 'tower', role: 'tower' }
  if (!isTowerRole(callingActor.role)) fail('only the tower can fold review notes', 'not-authorized')
  const plan = foldReviewNotes({ mission, reviews: state.reviews })
  for (const { note } of plan.folded) {
    note.state = 'folded'
    note.foldedAt = now
  }
  return plan
}

/**
 * #251: normalize one request payload and run the same directory expansion and
 * tracked-file presence check a widen uses. A path that matches no tracked file
 * is refused here for the requester, and again with the request id at approval
 * (the checkout or the request may have gone stale between the two calls).
 * @param {any} tower
 * @param {unknown} raw
 * @param {string} [where]
 */
export async function prepareWidenRequest(tower, raw, where = 'widen request') {
  const normalized = normalizeWidenRequestInput(raw, where)
  if (Array.isArray(normalized.scope)) {
    const directories = await scopeDirectories(tower, normalized.scope)
    if (normalized.allowMissingScope !== true) {
      const trackedPaths = await trackedPathList(tower)
      if (trackedPaths !== null) assertScopeEntries(normalized.scope, trackedPaths, directories, 'widen')
    }
    const expanded = normalizeRequestedScope(expandScopeDirectories(normalized.scope, { directories }), {
      where: where + '.scope',
    })
    return { ...normalized, scope: expanded }
  }
  const add = Array.isArray(normalized.scope.add) ? normalized.scope.add : []
  if (add.length === 0) return normalized
  const directories = await scopeDirectories(tower, add)
  if (normalized.allowMissingScope !== true) {
    const trackedPaths = await trackedPathList(tower)
    if (trackedPaths !== null) assertScopeEntries(add, trackedPaths, directories, 'widen')
  }
  const expandedAdd = /** @type {string[]} */ (
    normalizeRequestedScope(expandScopeDirectories(add, { directories }), { where: where + '.scope.add' })
  )
  return { ...normalized, scope: { ...normalized.scope, add: expandedAdd } }
}

/**
 * #251: record one pending widen request for a worker. The request writes the
 * mission's request ledger only: no scope, scopeGeneration, status, deferred
 * flag or owner moves, and no activity transition starts. The tower is
 * notified in the same revision through its inbox; tower_inspect status counts
 * the pending queue.
 * @param {any} tower
 * @param {any} input
 */
export async function requestWidenUpdate(tower, input) {
  const actor = normalizeActor(input.actor) ?? { name: ROLE.tower, role: ROLE.tower }
  if (!isWorkerRole(actor.role)) {
    if (isReviewerRole(actor.role)) {
      fail(
        'tower_mission request is worker-only; a reviewer attaches request to tower_review, and only the tower resolves requests with resolveWiden',
        'not-authorized',
      )
    }
    fail(
      'only a worker may request a widen; the tower approves or declines with resolveWiden (' + String(actor.name) + ' is ' + String(actor.role) + ')',
      'not-authorized',
    )
  }
  const allowed = new Set(['id', 'actor', 'request'])
  const extra = Object.keys(input).filter((key) => !allowed.has(key) && input[key] !== undefined)
  if (extra.length > 0) {
    fail(
      'tower_mission request is only available on the single-mission form and cannot be combined with other updates (' + extra.join(', ') + ')',
    )
  }
  const missionId = typeof input.id === 'string' ? input.id.trim() : input.id
  if (typeof missionId !== 'string' || missionId.length === 0) fail('tower_mission requires id')
  const prepared = await prepareWidenRequest(tower, input.request, 'tower_mission request')
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) fail('unknown mission "' + missionId + '"', 'mission-not-found')
    if (mission.owner && mission.owner !== actor.name) {
      fail('worker ' + actor.name + ' does not own mission ' + mission.id + ' (owner: ' + mission.owner + ')', 'not-authorized')
    }
    const now = Date.now()
    const requester = { name: typeof actor.name === 'string' ? actor.name : '', role: String(actor.role) }
    const request = recordWidenRequest({ mission, state, input: prepared, actor: requester, now })
    const notice = appendStateMessage(state, widenRequestTowerMessage(mission.id, request), now)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'mission',
      missionId: mission.id,
      text: 'widen request ' + request.id + ' pending by ' + request.requestedBy + ' (' + request.requestedRole + '): ' +
        describeRequestedScope(request.scope) + '; reason: ' + request.reason,
    })
    return {
      ok: true,
      revision: state.revision,
      mission: fullMission(mission),
      request,
      requestId: request.id,
      status: 'pending',
      changed: ['request'],
      messageId: notice.id,
    }
  })
}

/**
 * #251: one tower call resolves one pending widen request atomically.
 * Approval applies the requested paths and neighbour choreography in one state
 * revision and leaves no deferral behind; decline records the outcome without
 * changing scope. Repeating the same decision is idempotent and writes nothing.
 * dryRun returns the computed change without a write or revision bump.
 * @param {any} tower
 * @param {any} input
 */
export async function resolveWidenUpdate(tower, input) {
  const resolve = normalizeResolveWidenInput(input.resolveWiden)
  const actor = normalizeActor(input.actor) ?? { name: ROLE.tower, role: ROLE.tower }
  if (!isTowerRole(actor.role)) {
    fail('only the tower can resolve widen request ' + resolve.requestId + '; ' + String(actor.name) + ' is ' + String(actor.role), 'not-authorized')
  }
  const allowed = new Set(['id', 'actor', 'resolveWiden'])
  const extra = Object.keys(input).filter((key) => !allowed.has(key) && input[key] !== undefined)
  if (extra.length > 0) {
    fail(
      'tower_mission resolveWiden (' + resolve.requestId + ') is one atomic single-mission call and cannot be combined with other updates (' + extra.join(', ') + ')',
    )
  }
  const missionId = typeof input.id === 'string' ? input.id.trim() : input.id
  if (typeof missionId !== 'string' || missionId.length === 0) fail('tower_mission requires id')
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) fail('unknown mission "' + missionId + '" for widen request ' + resolve.requestId, 'mission-not-found')
    const request = findWidenRequest(mission, resolve.requestId)
    const decision = resolve.approve ? 'approved' : 'declined'
    if (request.status !== 'pending') {
      if (request.status === decision) {
        return {
          ok: true,
          revision: state.revision,
          mission: fullMission(mission),
          request,
          requestId: request.id,
          status: request.status,
          alreadyResolved: true,
          changed: [],
          outcome: request.outcome ?? null,
        }
      }
      fail(
        'widen request ' + request.id + ' for mission ' + missionId + ' is already ' + request.status +
          '; it cannot now be ' + decision,
      )
    }
    if (!resolve.approve) {
      const outcome = declinedWidenOutcome()
      if (resolve.dryRun) {
        return {
          ok: true,
          revision: state.revision,
          mission: fullMission(mission),
          requestId: request.id,
          status: 'declined',
          alreadyResolved: false,
          dryRun: true,
          changed: [],
          outcome,
        }
      }
      const now = Date.now()
      request.status = 'declined'
      request.resolvedAt = now
      request.resolvedBy = actor.name ?? ROLE.tower
      request.outcome = outcome
      mission.updatedAt = now
      const notice = appendStateMessage(state, widenResolutionMessage(mission.id, request, outcome), now)
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      await tower.appendActivity({
        at: now,
        type: 'mission',
        missionId: mission.id,
        text: 'widen request ' + request.id + ' declined by ' + request.resolvedBy + '; scope unchanged',
      })
      return {
        ok: true,
        revision: state.revision,
        mission: fullMission(mission),
        request,
        requestId: request.id,
        status: 'declined',
        alreadyResolved: false,
        changed: [],
        outcome,
        messageId: notice.id,
      }
    }
    const outcome = planWidenApproval({ mission, state, request, mode: resolve.mode })
    if (request.allowMissingScope !== true) {
      const entries = requestedValidationEntries(request.scope)
      if (entries.length > 0) {
        const directories = await scopeDirectories(tower, entries)
        const trackedPaths = await trackedPathList(tower)
        if (trackedPaths !== null) {
          assertScopeEntries(entries, trackedPaths, directories, 'widen', 'widen request ' + request.id + ' cannot be approved: ')
        }
      }
    }
    const widen = {
      mode: outcome.mode,
      deferred: [...outcome.deferred],
      restored: [...outcome.restored],
      statusKept: outcome.statusKept,
    }
    if (resolve.dryRun) {
      return {
        ok: true,
        revision: state.revision,
        mission: fullMission(mission),
        requestId: request.id,
        status: 'approved',
        alreadyResolved: false,
        dryRun: true,
        changed: [],
        outcome,
        widen,
        scope: [...outcome.scopeAfter],
        conflicts: outcome.conflicts.map((entry) => ({ ...entry })),
        deferred: [...outcome.deferred],
        restored: [...outcome.restored],
        statusKept: outcome.statusKept,
      }
    }
    const now = Date.now()
    mission.scope = [...outcome.scopeAfter]
    mission.scopeGeneration = outcome.scopeGenerationAfter
    mission.updatedAt = now
    request.status = 'approved'
    request.resolvedAt = now
    request.resolvedBy = actor.name ?? ROLE.tower
    request.outcome = outcome
    const notice = appendStateMessage(state, widenResolutionMessage(mission.id, request, outcome), now)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    const addedText = outcome.added.length > 0 ? '; added ' + outcome.added.join(', ') : ''
    const removedText = outcome.removed.length > 0 ? '; removed ' + outcome.removed.join(', ') : ''
    const choreography = outcome.deferred.length > 0
      ? '; temporarily deferred and restored ' + outcome.deferred.join(', ')
      : ''
    await tower.appendActivity({
      at: now,
      type: 'mission',
      missionId: mission.id,
      text: 'widen request ' + request.id + ' approved by ' + request.resolvedBy + '; scope widened' + addedText + removedText +
        '; scopeGeneration=' + mission.scopeGeneration + '; status kept ' + mission.status + choreography,
    })
    // #251: an approval that relied on allowMissingScope:true still owes the
    // unverified-scope audit row. Name only the entries the approval actually
    // added (outcome.added), so removals and paths the mission already owned
    // are not reported as newly accepted without proof.
    if (request.allowMissingScope === true && outcome.added.length > 0) {
      await tower.appendActivity({
        at: now,
        type: 'scope.unverified',
        missionId: mission.id,
        text: 'accepted unverified scope: ' + outcome.added.join(', '),
      })
    }
    return {
      ok: true,
      revision: state.revision,
      mission: fullMission(mission),
      request,
      requestId: request.id,
      status: 'approved',
      alreadyResolved: false,
      changed: ['scope'],
      outcome,
      widen,
      messageId: notice.id,
    }
  })
}

/**
 * #266 (ADR 0020): up-front landing editability + provider/credential/review
 * preflight shared by the single form and bulk items. It writes nothing; the
 * pure lifecycle transaction re-checks editability under the lock. Invalid
 * values and a missing target are left to the lifecycle handler's own errors.
 * F327-2: a worker's landing edit is refused here, before any provider,
 * credential or review preflight and before any state/activity read or write.
 * @param {any} tower @param {string} missionId @param {unknown} landing @param {{ role?: string } | undefined} actor
 */
async function preflightLandingEdit(tower, missionId, landing, actor) {
  if (landing === undefined) return
  assertMissionLandingActor(actor, { landing })
  if (typeof landing !== 'string' || !['branch', 'pr'].includes(landing)) fail('landing must be "branch" or "pr"')
  if (landing !== 'pr') return
  const preview = await tower.load({ persist: false })
  const target = (preview.missions ?? []).find((entry) => entry?.id === missionId)
  if (!target) return
  const refusal = landingEditRefusal(target, 'pr', preview)
  if (refusal) throw new TowerToolError(refusal.code, refusal.message)
  const readiness = await prPreflight(tower, { ...target, landing: 'pr' })
  if (!readiness.ok) refusePrUpfront(readiness.blocker)
}

export async function updateMission(tower, input = {}) {
  /** @type {Record<string, any>} */
  const rawInput = /** @type {any} */ (input)
  if (rawInput && typeof rawInput === 'object') {
    if (rawInput.request !== undefined && rawInput.resolveWiden !== undefined) {
      fail('tower_mission accepts request or resolveWiden, not both')
    }
    if (rawInput.request !== undefined) return requestWidenUpdate(tower, rawInput)
    if (rawInput.resolveWiden !== undefined) return resolveWidenUpdate(tower, rawInput)
    // #264 Phase 1: an explicit checkpoint is its own tower-only single-mission action.
    if (rawInput.checkpoint !== undefined) return recordMissionCheckpoint(tower, rawInput)
  }
  const missionId = typeof input.id === 'string' ? input.id.trim() : input.id
  if (typeof missionId !== 'string' || missionId.length === 0) fail('tower_mission requires id')
  // #221: `fold_notes` is a single-mission action: the fold records who folded
  // what, so it cannot be batched into a bulk item or the ids shorthand.
  const foldRequested = input.fold_notes !== undefined
  if (foldRequested && input.fold_notes !== true) fail('tower_mission fold_notes must be true when present')
  if (foldRequested && (input.missions !== undefined || input.ids !== undefined)) {
    fail('tower_mission fold_notes is only available on the single-mission form')
  }
  // #292: normalise once, before the fold and the lifecycle patch read it, so
  // both see the same object shape. An omitted actor keeps today's default.
  const actor = normalizeActor(input.actor)
  await preflightLandingEdit(tower, missionId, input.landing, actor)
  // #264 Phase 1: task_done auto-capture reads the mission branch tip before the
  // state lock; a missing tip degrades to a recorded skip, never a failed task_done.
  const autoCheckpoint = input.task_done !== undefined ? await prepareAutoCheckpoint(tower, missionId) : null
  const result = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: generic mission updates read authoritative plan attempts (fenced/
    // terminal caller checks) and acceptance appends plan evidence. A closed
    // cycle reloads/reopens its archived authority under this lock before the
    // reads or any evidence append; non-plan missions leave it closed.
    await restoreClosedPlanAuthorityForNodes(tower, state, { now: Date.now() }, missionId)
    const mission = state.missions.find((entry) => entry.id === missionId)
    if (!mission) fail(`unknown mission "${missionId}"`, 'mission-not-found')
    // #448: a fenced (or already terminal) plan attempt is late/non-owning
    // output and can never mutate node/task state, even through generic task
    // patches. Operators are not bound attempts and keep ordinary controls.
    const actingAttempt = findPlanAttemptForActor(state.plan, missionId, actor ?? input.actor)
    if (actingAttempt && actingAttempt.state !== 'active') {
      throw new TowerToolError('invalid-transition', `plan attempt ${actingAttempt.attemptId} on ${missionId} is ${actingAttempt.state === 'fenced' ? 'fenced' : `terminal (${String(actingAttempt.terminalOutcome)})`}; late or non-owning output from it cannot mutate node or task state. No task, node or evidence state changed`, { details: { reason: actingAttempt.state === 'fenced' ? 'plan-attempt-fenced' : 'plan-attempt-terminal', missionId, attemptId: actingAttempt.attemptId } })
    }
    const now = Date.now()
    const fold = foldRequested ? planNoteFold({ mission, state, actor, now }) : null
    const update = /** @type {any} */ ({ ...input })
    delete update.fold_notes
    if (actor !== undefined) update.actor = actor
    // A fold-only call is a complete tower_mission action; it must not be
    // refused as "requires at least one change".
    const hasUpdate = Object.keys(update).some((key) => !NON_UPDATE_KEYS.has(key) && update[key] !== undefined)
    const applied = hasUpdate
      ? applyMissionUpdate({ mission, state, input: update, config: tower.config })
      : { changes: /** @type {string[]} */ ([]), events: /** @type {any[]} */ ([]), widen: null }
    if (fold) {
      for (const task of fold.tasks) mission.tasks.push(task)
      applied.changes.push(fold.change)
    }
    const { changes, events, widen } = applied
    const auto = autoCheckpoint
      ? appendCheckpointToState(state, mission, autoCheckpoint, { note: taskDoneCheckpointNote(changes), source: 'task_done', at: now })
      : null
    mission.updatedAt = now
    await sweepArchive(tower, state, { now })
    state.revision += 1
    state.updatedAt = now

    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'mission',
      missionId: mission.id,
      text: changes.join('; '),
    })
    if (autoCheckpoint) {
      await tower.appendActivity({
        at: now,
        type: 'mission',
        missionId: mission.id,
        text: auto?.entry
          ? `checkpoint ${auto.entry.id} recorded at ${auto.entry.tip.slice(0, 12)} (task_done)`
          : `checkpoint skipped after task_done: ${auto?.skippedReason ?? 'no valid branch/commit tip'}`,
      })
    }
    // #219: a widen that deferred or restored a neighbour touched that mission
    // too, so it gets its own activity entry even though the whole call is one
    // revision bump.
    if (widen) {
      for (const id of widen.deferred) {
        await tower.appendActivity({
          at: now,
          type: 'mission',
          missionId: id,
          text: `deferred by widen of ${mission.id}`,
        })
      }
      for (const id of widen.restored) {
        await tower.appendActivity({
          at: now,
          type: 'mission',
          missionId: id,
          text: `deferral restored by ${mission.id}`,
        })
      }
    }
    tower.emitEvents(events, { revision: state.revision, at: now })
    return {
      revision: state.revision,
      mission: fullMission(mission),
      ...(widen ? { widen } : {}),
      ...(auto?.entry ? { checkpoint: auto.entry } : {}),
    }
  })
  // Abandoning a detached survey disposes its sandbox. The state transition is
  // already durable; cleanup is advisory and reports rather than throws.
  let sandboxCleanup = null
  if (result.mission.status === 'abandoned' && result.mission.sandbox) {
    const sandbox = result.mission.sandbox
    try {
      sandboxCleanup = await cleanupSandbox(tower, missionId)
    } catch (error) {
      sandboxCleanup = {
        ok: false,
        removed: false,
        attempts: 0,
        path: sandbox,
        error: String(error?.message ?? error).slice(0, 400),
      }
    }
    if (sandboxCleanup?.ok) {
      delete result.mission.sandbox
      delete result.mission.sandboxCleanupError
    }
  }
  return { ...result, ...(sandboxCleanup ? { sandboxCleanup } : {}) }
}

/**
 * #215: the live HEAD label, read from git on every call. `tower.branch` is
 * captured when the Tower opens and is stale after an in-session checkout.
 * @param {any} tower
 * @returns {Promise<{ head: string | null, headDetached: boolean }>}
 */
export async function readHeadView(tower) {
  const branch = await tower.tryGit(tower.root, ['symbolic-ref', '--short', '-q', 'HEAD'])
  const name = typeof branch === 'string' ? branch.trim() : ''
  if (name.length > 0) return { head: name, headDetached: false }
  try {
    return { head: await tower.revParse(tower.root, 'HEAD'), headDetached: true }
  } catch {
    return { head: null, headDetached: false }
  }
}

/**
 * #215: fail closed when the checkout is not on `state.base`. Planning or
 * spawning from another branch would cut worktrees from one tip while the
 * recorded base points at another, so the refusal names both sides and the two
 * ways out instead of letting the inconsistency surface later at merge time.
 * @param {any} tower
 * @param {string} [action]
 */
export async function assertBaseCheckout(tower, action = 'this operation') {
  const state = await tower.load()
  const { head, headDetached } = await readHeadView(tower)
  // A store without a git worktree (the in-memory adapter used by scope
  // planning) cannot report HEAD, so the recorded base stays authoritative:
  // there is no checkout to compare against.
  if (head === null || head === state.base) return
  throw new TowerToolError(
    'base-mismatch',
    baseMismatchMessage({ base: state.base, head, detached: headDetached, action }),
  )
}

/**
 * Advisory sandbox disposal after an abandoning update. The state transition is
 * already durable; cleanup reports rather than throws and the returned mission
 * loses `sandbox` only when removal succeeded (same contract as the single form).
 * @param {any} tower
 * @param {any} mission
 * @returns {Promise<any | null>}
 */
async function cleanupAbandonedSandbox(tower, mission) {
  if (mission?.status !== 'abandoned' || !mission.sandbox) return null
  const sandbox = mission.sandbox
  let sandboxCleanup
  try {
    sandboxCleanup = await cleanupSandbox(tower, mission.id)
  } catch (error) {
    sandboxCleanup = {
      ok: false,
      removed: false,
      attempts: 0,
      path: sandbox,
      error: String(error?.message ?? error).slice(0, 400),
    }
  }
  if (sandboxCleanup?.ok) {
    delete mission.sandbox
    delete mission.sandboxCleanupError
  }
  return sandboxCleanup
}

/**
 * #216: apply the bulk `tower_mission` form. `atomic:true` (the default) runs
 * every item against one cloned draft under one state lock and writes once, so
 * any failure leaves `state.json` byte-identical; `atomic:false` applies items
 * in order through the single form, keeps going after a failure, and reports
 * each item. Either way one `mission.bulk` activity record is appended.
 * @param {any} tower
 * @param {{ atomic: boolean, items: Array<{ id: string, fields: Record<string, any>, unverified?: any }>, actor?: any }} batch
 */
export async function updateMissionBatch(tower, batch) {
  // #292: the bulk form carries one actor for every item; normalise it before
  // either strategy spreads it into the per-item input.
  const normalized = { ...batch, actor: normalizeActor(batch.actor) }
  // #266: bulk items that switch landing to pr get the same up-front
  // editability/provider/credential/review refusal as the single form before
  // any lock, state write or partial sequential update.
  for (const item of normalized.items) {
    if (item?.fields?.landing !== undefined) await preflightLandingEdit(tower, item.id, item.fields.landing, normalized.actor)
  }
  // #264 Phase 1: one lock-free tip read per mission that marks a task done in
  // this batch; the atomic writer uses it for the coherent checkpoint snapshot.
  /** @type {Map<string, any>} */
  const checkpointTips = new Map()
  for (const item of normalized.items) {
    if (item.fields?.task_done === undefined || checkpointTips.has(item.id)) continue
    checkpointTips.set(item.id, await prepareAutoCheckpoint(tower, item.id))
  }
  if (normalized.atomic) return atomicMissionBatch(tower, { ...normalized, checkpointTips })
  return sequentialMissionBatch(tower, normalized)
}

/**
 * @param {any} tower
 * @param {{ items: Array<{ id: string, fields: Record<string, any> }>, actor?: any, checkpointTips?: Map<string, any> }} batch
 */
async function atomicMissionBatch(tower, batch) {
  const applied = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = Date.now()
    // #453: an atomic batch touching any plan-bearing node may append bound
    // acceptance evidence or read attempt authority; reload/reopen a closed
    // cycle's archived authority before cloning the draft.
    const batchPlanBearing = batch.items.some((item) => item && typeof item.id === 'string' && (state.plan?.graph?.nodes ?? []).some((node) => node && node.id === item.id))
    if (batchPlanBearing) await restoreClosedPlanAuthority(tower, state, { now })
    const draft = structuredClone(state)
    /** @type {Array<{ mission: any, changes: string[], events: any[], auto: any }>} */
    const entries = []
    for (const item of batch.items) {
      const mission = draft.missions.find((entry) => entry.id === item.id)
      if (!mission) fail(`unknown mission "${item.id}"`, 'mission-not-found')
      const { changes, events } = applyMissionUpdate({
        mission,
        state: draft,
        input: { ...item.fields, id: item.id, actor: batch.actor },
        config: tower.config,
      })
      const auto = item.fields?.task_done !== undefined && batch.checkpointTips?.has(item.id)
        ? appendCheckpointToState(draft, mission, batch.checkpointTips.get(item.id), {
            note: taskDoneCheckpointNote(changes),
            source: 'task_done',
            at: now,
          })
        : null
      mission.updatedAt = now
      entries.push({ mission, changes, events, auto })
    }
    await sweepArchive(tower, draft, { now })
    draft.revision += 1
    draft.updatedAt = now

    validateState(draft, tower.paths.state)
    await tower.writeState(draft, held)
    for (const entry of entries) {
      await tower.appendActivity({
        at: now,
        type: 'mission',
        missionId: entry.mission.id,
        text: entry.changes.join('; '),
      })
      if (entry.auto) {
        await tower.appendActivity({
          at: now,
          type: 'mission',
          missionId: entry.mission.id,
          text: entry.auto.entry
            ? `checkpoint ${entry.auto.entry.id} recorded at ${entry.auto.entry.tip.slice(0, 12)} (task_done)`
            : `checkpoint skipped after task_done: ${entry.auto.skippedReason ?? 'no valid branch/commit tip'}`,
        })
      }
    }
    await tower.appendActivity({
      at: now,
      type: 'mission.bulk',
      text: `bulk mission update (atomic): ${entries.map((entry) => entry.mission.id).join(', ')}`,
    })
    tower.emitEvents(entries.flatMap((entry) => entry.events), { revision: draft.revision, at: now })
    return {
      revision: draft.revision,
      atomic: true,
      missions: entries.map((entry) => fullMission(entry.mission)),
      results: entries.map((entry) => ({ id: entry.mission.id, ok: true, changes: entry.changes })),
    }
  })
  for (const result of applied.results) {
    const mission = applied.missions.find((entry) => entry.id === result.id)
    const sandboxCleanup = await cleanupAbandonedSandbox(tower, mission)
    if (sandboxCleanup) result.sandboxCleanup = sandboxCleanup
  }
  return applied
}

/**
 * @param {any} tower
 * @param {{ items: Array<{ id: string, fields: Record<string, any> }>, actor?: any }} batch
 */
async function sequentialMissionBatch(tower, batch) {
  /** @type {Array<Record<string, any>>} */
  const results = []
  /** @type {any[]} */
  const missions = []
  let revision = null
  for (const item of batch.items) {
    try {
      const updated = await updateMission(tower, { ...item.fields, id: item.id, actor: batch.actor })
      revision = updated.revision
      missions.push(updated.mission)
      results.push({ id: item.id, ok: true, mission: updated.mission })
    } catch (error) {
      results.push({
        id: item.id,
        ok: false,
        error: String(error?.message ?? error).slice(0, 400),
        code: typeof error?.code === 'string' ? error.code : 'tool-internal',
      })
    }
  }
  if (revision === null) revision = (await tower.load()).revision
  const succeeded = results.filter((entry) => entry.ok).map((entry) => entry.id)
  const failed = results.filter((entry) => !entry.ok).map((entry) => entry.id)
  await tower.appendActivity({
    at: Date.now(),
    type: 'mission.bulk',
    text: `bulk mission update (partial): ${succeeded.length > 0 ? succeeded.join(', ') : 'none'}; failed: ${failed.length > 0 ? failed.join(', ') : 'none'}`,
  })
  return { revision, atomic: false, missions, results }
}
