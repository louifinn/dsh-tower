// App-layer state-lock transactions for fenced stops, terminal arbitration and
// quarantine (#448). Pure rules live in domain/plan/terminals.js; this module
// owns state locking, persistence, request digests and the role checks used by
// the public completion, review, interrupt/send, evidence and merge paths.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { canonicalPlanDigest } from '../domain/plan/revisions.js'
import { validateState } from '../domain/state.js'
import { isReviewerRole, isTowerRole, isWorkerRole } from '../domain/roles.js'
import {
  findPlanAttemptForActor,
  latestWorkerPlanAttempt,
  planAttemptBoundToRosterRow,
  planAttemptById,
  planAttemptLog,
} from '../domain/plan/attempts.js'
import {
  appendPlanAttemptQuarantineInState,
  fencePlanAttemptInState,
  planAttemptFenceReceipt,
  planAttemptTerminalReceipt,
  recordPlanAttemptCancellationOutcomeInState,
} from '../domain/plan/terminals.js'
import {
  CONFIRMED_STOP_AWAITED,
  planAttemptConfirmedStopReceipt,
  recordPlanAttemptConfirmedStopInState,
} from '../domain/plan/confirmed-stop.js'
import { restoreClosedPlanAuthority } from './plan-cycle.js'

const AUTO_FENCE_ACTIVITY_TYPE = 'plan.fence'

/** @param {unknown} value @returns {Record<string, any> | null} */
function objectOrNull(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : null
}
/**
 * Bounded SHA-256 request digest used only as an idempotency-conflict key; the
 * raw submission body is never persisted in the attempt ledger or quarantine.
 * Pure domain canonicalization keeps the app layer free of node:crypto.
 * @param {unknown} value
 * @returns {string}
 */
export function planRequestDigest(value) {
  return canonicalPlanDigest(value)
}

/** @param {Record<string, any>} input */
export function completionRequestDigest(input) {
  return planRequestDigest({
    missionId: input?.missionId ?? null,
    report: typeof input?.report === 'string' ? input.report : null,
    result: input?.result ?? null,
    // The tool admission path may omit `checks` while the commit wrapper
    // passes an empty array; both mean "no declared checks" for idempotency.
    checks: Array.isArray(input?.checks) && input.checks.length > 0 ? input.checks : [],
    files: Array.isArray(input?.files) ? input.files : null,
    resolves: Array.isArray(input?.resolves) ? input.resolves : null,
  })
}

/** @param {Record<string, any>} input */
export function reviewRequestDigest(input) {
  return planRequestDigest({
    missionId: input?.missionId ?? null,
    status: input?.status ?? null,
    merge: input?.merge ?? null,
    findings: Array.isArray(input?.findings) ? input.findings : null,
    checks: Array.isArray(input?.checks) ? input.checks : null,
    decision: input?.decision ?? null,
    notes: Array.isArray(input?.notes) ? input.notes : null,
    request: input?.request ?? null,
    tip: input?.tip ?? null,
  })
}

/**
 * F367-2: tip-free digest of the raw, stable reviewer submission fields. A new
 * finding has no Tower-assigned id in the raw request, so the normalized
 * request digest only exists after state-dependent finding-id assignment and
 * closure validation have succeeded. This raw key is recorded on the terminal
 * reviewer receipt so a byte-identical repeat (even from a non-clean verdict
 * whose new finding now carries an id, or after the branch tip moved) can be
 * recognized as the same accepted submission before normalization. It is an
 * idempotency key only: the raw payload is never persisted.
 * @param {Record<string, any>} input
 */
export function reviewRawRequestDigest(input) {
  return planRequestDigest({
    missionId: input?.missionId ?? null,
    status: input?.status ?? null,
    merge: input?.merge ?? null,
    findings: Array.isArray(input?.findings) ? input.findings : null,
    checks: Array.isArray(input?.checks) ? input.checks : null,
    decision: input?.decision ?? null,
    notes: Array.isArray(input?.notes) ? input.notes : null,
    request: input?.request ?? null,
  })
}

/**
 * Resolve the durable worker attempt explicitly bound to the reporting worker
 * row. Stamped rows are authoritative even when their attempt is stale; an
 * unstamped row binds only by exact runtime agent/roster identity.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} mission
 * @param {Record<string, any> | null | undefined} worker
 * @returns {Record<string, any> | null}
 */
export function boundWorkerPlanAttempt(state, mission, worker) {
  if (!objectOrNull(state?.plan) || !Array.isArray(state?.plan?.attemptLog) || state.plan.attemptLog.length === 0) return null
  if (!worker || typeof worker !== 'object') return null
  const stamped = planAttemptBoundToRosterRow(state.plan, worker)
  if (stamped && stamped.missionId === mission.id && isWorkerRole(stamped.role)) return stamped
  if (stamped) return null
  const found = findPlanAttemptForActor(state.plan, mission.id, { agentId: worker.agentId, name: worker.name }, { role: 'worker' })
  return found ?? null
}

/**
 * A newer attempt of the same role supersedes an older one for idempotency:
 * repeating an old attempt's submission after a replacement exists is a stale
 * non-owning submission, never a duplicate receipt.
 * @param {any} plan @param {Record<string, any>} attempt
 */
export function hasNewerSameRolePlanAttempt(plan, attempt) {
  return planAttemptLog(plan).some((entry) => entry && entry.missionId === attempt.missionId && entry.role === attempt.role && entry.seq > attempt.seq)
}

/** @param {Record<string, any>} receipt @returns {number} */
export function receiptCommits(receipt) {
  for (const ref of Array.isArray(receipt?.evidenceRefs) ? receipt.evidenceRefs : []) {
    const match = /^commits:(\d+)$/.exec(String(ref))
    if (match) return Number(match[1])
  }
  return 0
}

/** @param {Record<string, any>} state @param {Record<string, any>} mission @param {Record<string, any>} receipt @param {Record<string, any>} worker */
export function duplicateCompletionResult(state, mission, receipt, worker) {
  void worker
  return {
    mission: structuredClone(mission),
    commits: receiptCommits(receipt),
    unread: 0,
    warnings: [],
    duplicate: true,
    receipt,
    planAttemptReceipt: receipt,
  }
}

/**
 * Pure guard for a worker completion submission (tower_complete). Evaluates
 * explicitly bound identity and authority against the attempt ledger; never
 * mutates the draft itself (returns the quarantine descriptor for callers to
 * append in their own transaction).
 * @param {Record<string, any>} state
 * @param {Record<string, any>} mission
 * @param {Record<string, any>} input tower_complete input
 * @param {{ allowMissing?: boolean }} [options]
 * @returns {{ action: 'proceed', bound: Record<string, any> | null } | { action: 'duplicate', receipt: Record<string, any>, worker: Record<string, any> } | { action: 'reject', error: TowerToolError, quarantine?: { attemptId: string, input: Record<string, any> } }}
 */
export function evaluateWorkerCompletionInState(state, mission, input, options = {}) {
  const worker = (Array.isArray(state.roster) ? state.roster : []).find((entry) => entry && String(entry.agentId) === String(input?.agentId))
  const attemptLog = planAttemptLog(state?.plan).filter((entry) => entry && entry.missionId === mission.id)
  const bound = boundWorkerPlanAttempt(state, mission, worker)
  const digest = completionRequestDigest(input)
  const applicable = worker && worker.missionId === mission.id && isWorkerRole(worker.role)
  if (!bound) {
    if (applicable && attemptLog.some((entry) => isWorkerRole(entry.role))) {
      const own = findPlanAttemptForActor(state.plan, mission.id, { agentId: worker.agentId, name: worker.name }, { role: 'worker' })
      const error = new TowerToolError('invalid-transition', `agent ${worker.name} is not bound to a durable owning attempt for plan node ${mission.id}; only the current owning attempt can report terminal completion; no node, task or evidence state changed`, { details: { reason: 'plan-attempt-not-owner', missionId: mission.id } })
      const quarantine = own && own.state !== 'active' && own.state !== undefined
        ? { attemptId: own.attemptId, input: { kind: 'stale-or-non-owning', reportedOutcome: 'completed', actor: worker.name, role: 'worker', ref: 'tower_complete', requestDigest: digest, detail: `non-owning completion rejected against ${own.state} attempt` } }
        : undefined
      return { action: 'reject', error, ...(quarantine ? { quarantine } : {}) }
    }
    return { action: 'proceed', bound: null }
  }
  if (bound.state === 'fenced') {
    const receipt = planAttemptFenceReceipt(bound)
    const error = new TowerToolError('invalid-transition', `plan attempt ${bound.attemptId} on ${mission.id} is fenced; its mutation rights were revoked before Host cancellation and late completion is refused. The late report is retained only as quarantined history; node status, tasks, evidence, review and merge eligibility are unchanged`, { details: { reason: 'plan-attempt-fenced', missionId: mission.id, attemptId: bound.attemptId, state: 'fenced', quarantined: true, fenceReceipt: receipt } })
    return { action: 'reject', error, quarantine: { attemptId: bound.attemptId, input: { kind: 'late-completion', reportedOutcome: 'completed', actor: worker?.name ?? String(input?.agentId), role: 'worker', ref: 'tower_complete', requestDigest: digest, detail: 'late completion from fenced attempt quarantined' } } }
  }
  if (bound.state === 'terminal') {
    const receipt = planAttemptTerminalReceipt(bound)
    const newer = hasNewerSameRolePlanAttempt(state.plan, bound)
    const storedDigest = bound.terminalReceipt?.requestDigest
    const identical = !newer && bound.terminalOutcome === 'completed' && (!storedDigest || storedDigest === digest)
    if (identical) {
      if (!worker) return { action: 'proceed', bound }
      return { action: 'duplicate', receipt: receipt || {}, worker }
    }
    const stale = newer
    const error = new TowerToolError('invalid-transition', stale
      ? `plan attempt ${bound.attemptId} on ${mission.id} was replaced by a newer attempt; this stale completion is refused and only quarantined on the old attempt. No live state changed`
      : `plan attempt ${bound.attemptId} on ${mission.id} already recorded terminal outcome ${String(bound.terminalOutcome)} at ${String(bound.terminalAt)}; a conflicting second terminal report is refused and only quarantined. First terminal write wins`, { details: { reason: stale ? 'plan-attempt-stale' : 'plan-attempt-terminal', missionId: mission.id, attemptId: bound.attemptId, recordedOutcome: bound.terminalOutcome, quarantined: true, receipt } })
    return { action: 'reject', error, quarantine: { attemptId: bound.attemptId, input: { kind: stale ? 'stale-or-non-owning' : 'conflicting-terminal', reportedOutcome: 'completed', actor: worker?.name ?? String(input?.agentId), role: 'worker', ref: 'tower_complete', requestDigest: digest, detail: stale ? 'completion from replaced attempt quarantined' : `completion conflicts with recorded terminal outcome ${String(bound.terminalOutcome)}; quarantined` } } }
  }
  return { action: 'proceed', bound }
}

/**
 * Persist one quarantine-only transaction for a refused late/conflicting
 * submission. No activity row, evidence, review, merge, ownership transfer or
 * scheduler action is created; identical repeats append nothing.
 * @param {any} tower
 * @param {{ attemptId: string, input: Record<string, any>, at?: number }} target
 */
export async function recordPlanAttemptQuarantine(tower, target) {
  const at = Number.isFinite(target?.at) ? Number(target.at) : Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: quarantine is appended to the attempt ledger. For a closed cycle
    // reload the complete archived authority and reopen it first; a repeat that
    // appends nothing returns without writing and leaves the closed pointer.
    await restoreClosedPlanAuthority(tower, state, { now: at })
    const appended = appendPlanAttemptQuarantineInState(state, target.attemptId, { ...target.input, at })
    if (!appended.changed) return appended
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return appended
  })
}

/**
 * Append quarantine directly to the caller's already-locked draft and persist
 * when needed. Used by review/evidence transactions that must refuse inside the
 * same lock that checked authority.
 * @param {any} tower @param {Record<string, any>} state @param {any} held
 * @param {{ attemptId: string, input: Record<string, any>, at?: number }} target
 */
export async function appendQuarantineAndPersist(tower, state, held, target) {
  const at = Number.isFinite(target?.at) ? Number(target.at) : Date.now()
  // #453: defensive reload for any caller that holds a locked draft: a closed
  // cycle restores archived authority and reopens before the append below.
  await restoreClosedPlanAuthority(tower, state, { now: at })
  const appended = appendPlanAttemptQuarantineInState(state, target.attemptId, { ...target.input, at })
  if (!appended.changed) return appended
  state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
  state.updatedAt = at
  validateState(state, tower.paths.state)
  await tower.writeState(state, held)
  return appended
}

/**
 * Durable fence before any Host cancellation request for the plan attempt
 * bound to one roster row. Non-plan rows return { applicable:false } unchanged.
 * A repeat stop on an already fenced attempt returns the existing receipt with
 * no second audit, write or Host call.
 * @param {any} tower
 * @param {{ agentId?: string | null, name?: string | null, actor: any, reason?: string, ref?: string, at?: number }} input
 */
export async function fencePlanAttemptForStop(tower, input) {
  const at = Number.isFinite(input?.at) ? Number(input.at) : Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: binding and fencing read/mutate the authoritative attempt ledger;
    // reload a closed cycle's archive under this lock before resolving the row.
    await restoreClosedPlanAuthority(tower, state, { now: at })
    const row = (Array.isArray(state.roster) ? state.roster : []).find((entry) => entry && (
      input?.agentId !== undefined && input.agentId !== null && String(entry.agentId) === String(input.agentId)
        ? true
        : input?.name !== undefined && entry.name === input.name
    ))
    if (!row) return { applicable: false, changed: false, duplicate: false }
    const bound = planAttemptBoundToRosterRow(state.plan, row)
    if (!bound) return { applicable: false, changed: false, duplicate: false, row }
    if (bound.state === 'terminal') {
      return { applicable: false, changed: false, duplicate: false, terminal: true, attemptId: bound.attemptId, receipt: planAttemptTerminalReceipt(bound), row }
    }
    const actor = objectOrNull(input?.actor)
    const refRaw = typeof input?.ref === 'string' && input.ref.trim().length > 0
      ? input.ref.trim()
      : `interrupt:${actor?.agentId ?? actor?.name ?? 'tower'}`
    const ref = refRaw.length <= 200 ? refRaw : refRaw.slice(0, 200)
    const fenced = fencePlanAttemptInState(state, {
      attemptId: bound.attemptId,
      actor,
      ref,
      at,
      ...(typeof input?.reason === 'string' && input.reason.trim().length > 0 ? { reason: input.reason } : {}),
    })
    if (!fenced.changed) return { applicable: true, changed: false, duplicate: true, attemptId: bound.attemptId, receipt: fenced.receipt, row, attempt: fenced.attempt }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at,
      type: AUTO_FENCE_ACTIVITY_TYPE,
      missionId: bound.missionId,
      text: `plan attempt ${bound.attemptId} fenced before Host cancellation; mutation rights revoked until confirmed stop (operator attribution is in the durable ownership audit only)`,
    }).catch(() => {})
    return { applicable: true, changed: true, duplicate: false, attemptId: bound.attemptId, receipt: fenced.receipt, row, attempt: fenced.attempt }
  })
}

/**
 * Record the observed Host cancellation outcome on a fenced attempt without
 * ever changing state/owner/snapshot or restoring mutation rights.
 * @param {any} tower
 * @param {{ attemptId: string, hostOutcome: 'requested'|'error'|'timeout'|'unknown', hostRef?: string, hostCode?: string, at?: number }} input
 */
export async function recordPlanAttemptCancellationOutcome(tower, input) {
  if (typeof input?.attemptId !== 'string' || input.attemptId.length === 0) return { changed: false }
  const at = Number.isFinite(input.at) ? Number(input.at) : Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    // #453: cancellation outcomes annotate the fenced attempt record; a closed
    // cycle reloads its archived authority before the annotation.
    await restoreClosedPlanAuthority(tower, state, { now: at })
    const updated = recordPlanAttemptCancellationOutcomeInState(state, {
      attemptId: input.attemptId,
      hostOutcome: input.hostOutcome,
      at,
      ...(input.hostRef ? { hostRef: input.hostRef } : {}),
      ...(input.hostCode ? { hostCode: input.hostCode } : {}),
    })
    if (updated.changed) {
      state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
      state.updatedAt = at
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
    }
    return updated
  })
}

/**
 * F367-2: early raw-request idempotency guard for a reviewer verdict. Called
 * before state-dependent normalization (finding-id assignment, closure
 * validation), widen-request validation, round cap, checkout checks and
 * admission. Only an exact match of the raw-request digest recorded on the
 * current reviewer attempt's accepted terminal receipt returns `duplicate`;
 * every other submission (including a semantically conflicting or malformed
 * one) proceeds into the normal validation and normalized arbitration.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} mission
 * @param {Record<string, any> | undefined} caller roster row
 * @param {string} rawRequestDigest digest from reviewRawRequestDigest(raw input)
 * @returns {{ action: 'proceed' } | { action: 'duplicate', receipt: Record<string, any>, review: Record<string, any> | null }}
 */
export function evaluateReviewRawRetryInState(state, mission, caller, rawRequestDigest) {
  if (!objectOrNull(caller) || !isReviewerRole(caller?.role)) return { action: 'proceed' }
  if (typeof rawRequestDigest !== 'string' || rawRequestDigest.length === 0) return { action: 'proceed' }
  const plan = state?.plan
  const attempts = planAttemptLog(plan).filter((entry) => entry && entry.missionId === mission.id)
  if (attempts.length === 0) return { action: 'proceed' }
  const reviewerAttempt = findPlanAttemptForActor(plan, mission.id, caller, { role: 'reviewer' })
  if (!reviewerAttempt || reviewerAttempt.state !== 'terminal') return { action: 'proceed' }
  if (hasNewerSameRolePlanAttempt(plan, reviewerAttempt) || reviewerAttempt.terminalOutcome !== 'completed') return { action: 'proceed' }
  const latestWorker = latestWorkerPlanAttempt(plan, mission.id)
  const subject = reviewerAttempt.inputSnapshot?.review?.subject
  // Stale-subject errors keep their established refusal; only a current
  // subject can be an accepted verdict of this reviewer attempt.
  if (!latestWorker || !subject || subject.attemptId !== latestWorker.attemptId) return { action: 'proceed' }
  const receipt = planAttemptTerminalReceipt(reviewerAttempt)
  if (typeof receipt?.rawRequestDigest !== 'string' || receipt.rawRequestDigest !== rawRequestDigest) return { action: 'proceed' }
  const review = (Array.isArray(state.reviews) ? state.reviews : []).find((row) => row && row.reviewerAttemptId === reviewerAttempt.attemptId) ?? null
  return { action: 'duplicate', receipt, review }
}

/**
 * Pure guard for one reviewer verdict submission (tower_review). Returns
 * `duplicate` only for an identical repeat of the already-recorded verdict of
 * the same current reviewer attempt; conflicting second verdicts and late
 * verdicts from fenced attempts are refused with quarantine-only history.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} mission
 * @param {Record<string, any> | undefined} caller roster row
 * @param {Record<string, any>} submission normalized verdict/digest fields, optionally `rawRequestDigest`
 * @returns {{ action: 'proceed' } | { action: 'duplicate', receipt: Record<string, any>, review: Record<string, any> | null } | { action: 'reject', error: TowerToolError, quarantine?: { attemptId: string, input: Record<string, any> } }}
 */
export function evaluateReviewSubmissionInState(state, mission, caller, submission) {
  if (!objectOrNull(caller) || !isReviewerRole(caller?.role)) return { action: 'proceed' }
  const plan = state?.plan
  const attempts = planAttemptLog(plan).filter((entry) => entry && entry.missionId === mission.id)
  if (attempts.length === 0) return { action: 'proceed' }
  const reviewerAttempt = findPlanAttemptForActor(plan, mission.id, caller, { role: 'reviewer' })
  const digest = reviewRequestDigest(submission)
  const reportedOutcome = `${String(submission?.status ?? 'unknown')}/${String(submission?.merge ?? 'unknown')}`
  if (!reviewerAttempt) {
    if (!attempts.some((entry) => isReviewerRole(entry.role))) return { action: 'proceed' }
    const error = new TowerToolError('invalid-transition', `reviewer ${String(caller.name ?? 'unknown')} is not bound to the current durable reviewer attempt for plan node ${mission.id}; a stale or non-owning verdict is refused and cannot change reviews or evidence`, { details: { reason: 'plan-attempt-not-owner', missionId: mission.id, role: 'reviewer' } })
    return { action: 'reject', error }
  }
  const actor = String(submission?.reviewerName ?? caller.name ?? 'reviewer')
  if (reviewerAttempt.state === 'fenced') {
    const receipt = planAttemptFenceReceipt(reviewerAttempt)
    const error = new TowerToolError('invalid-transition', `reviewer attempt ${reviewerAttempt.attemptId} on ${mission.id} is fenced; its late verdict is refused and quarantined only. No review, evidence, node or merge state changed`, { details: { reason: 'plan-attempt-fenced', missionId: mission.id, attemptId: reviewerAttempt.attemptId, submission: 'review-verdict', quarantined: true, fenceReceipt: receipt } })
    return { action: 'reject', error, quarantine: { attemptId: reviewerAttempt.attemptId, input: { kind: 'late-review-verdict', reportedOutcome, actor, role: 'reviewer', ref: 'tower_review', requestDigest: digest, detail: 'late reviewer verdict from fenced attempt quarantined' } } }
  }
  if (reviewerAttempt.state === 'terminal') {
    const latestWorker = latestWorkerPlanAttempt(plan, mission.id)
    const subject = reviewerAttempt.inputSnapshot?.review?.subject
    // Stale-subject errors keep their established refusal (and write nothing);
    // only a current subject enters duplicate/conflict arbitration.
    if (!latestWorker || !subject || subject.attemptId !== latestWorker.attemptId) return { action: 'proceed' }
    const receipt = planAttemptTerminalReceipt(reviewerAttempt)
    // F367-2: the normalized digest matches a semantically identical retry
    // (for example one echoing the assigned finding id); the raw digest matches
    // the exact accepted raw request, including before normalization could run.
    const rawDigest = typeof submission?.rawRequestDigest === 'string' ? submission.rawRequestDigest : null
    const digestMatches = receipt?.requestDigest === digest || (rawDigest !== null && receipt?.rawRequestDigest === rawDigest)
    if (!hasNewerSameRolePlanAttempt(plan, reviewerAttempt) && reviewerAttempt.terminalOutcome === 'completed' && digestMatches) {
      const review = (Array.isArray(state.reviews) ? state.reviews : []).find((row) => row && row.reviewerAttemptId === reviewerAttempt.attemptId) ?? null
      return { action: 'duplicate', receipt, review }
    }
    const error = new TowerToolError('invalid-transition', `reviewer attempt ${reviewerAttempt.attemptId} on ${mission.id} already recorded terminal outcome ${String(reviewerAttempt.terminalOutcome)}; a conflicting second verdict is refused and quarantined only. First terminal write wins`, { details: { reason: 'plan-attempt-terminal', missionId: mission.id, attemptId: reviewerAttempt.attemptId, submission: 'review-verdict', recordedOutcome: reviewerAttempt.terminalOutcome, quarantined: true, receipt } })
    return { action: 'reject', error, quarantine: { attemptId: reviewerAttempt.attemptId, input: { kind: 'conflicting-terminal', reportedOutcome, actor, role: 'reviewer', ref: 'tower_review', requestDigest: digest, detail: 'conflicting second reviewer verdict quarantined' } } }
  }
  const worker = latestWorkerPlanAttempt(plan, mission.id)
  if (worker && worker.state === 'fenced') {
    const error = new TowerToolError('invalid-transition', `worker attempt ${worker.attemptId} on ${mission.id} is fenced; a review verdict about fenced work is refused and quarantined only. No review, evidence, node or merge state changed`, { details: { reason: 'plan-attempt-fenced', missionId: mission.id, attemptId: worker.attemptId, submission: 'review-verdict', quarantined: true } })
    return { action: 'reject', error, quarantine: { attemptId: worker.attemptId, input: { kind: 'late-review-verdict', reportedOutcome, actor, role: 'reviewer', ref: 'tower_review', requestDigest: digest, detail: 'late reviewer verdict about fenced attempt quarantined' } } }
  }
  return { action: 'proceed' }
}

/**
 * Best-effort post-fence Host outcome annotation used by stop tools. Never
 * throws and never changes the durable fence/state.
 * @param {any} tower @param {any} planFence @param {'requested'|'error'|'timeout'|'unknown'} outcome @param {unknown} [code]
 */
export async function noteFencedCancellation(tower, planFence, outcome, code) {
  if (!planFence?.applicable) return
  try {
    await recordPlanAttemptCancellationOutcome(tower, { attemptId: planFence.attemptId, hostOutcome: outcome, ...(code ? { hostCode: String(code).slice(0, 120) } : {}) })
  } catch { /* the fence is already durable; annotation is advisory */ }
}

/**
 * The one clock used to stamp and freshness-check Host confirmed-stop
 * observations. Uses Tower's existing injected clock port, never a caller time.
 * @param {any} tower
 * @returns {number}
 */
export function planClockNow(tower) {
  const clock = tower?.deps?.clock
  const raw = clock && typeof clock.now === 'function' ? Number(clock.now()) : Date.now()
  return Number.isFinite(raw) && raw >= 0 ? raw : Date.now()
}

/**
 * Record confirmed stop from an already-taken fresh authoritative Host
 * observation. The caller holds no lock yet: this transaction reloads state,
 * re-binds the observation to the current fenced attempt under the state lock
 * and appends evidence only when every freshness/authority/identity condition
 * holds. Refusals write nothing; duplicates are no-ops.
 * @param {any} tower
 * @param {{ attemptId: string, actor: any, observation: Record<string, any> | null }} input
 */
export async function confirmPlanAttemptStop(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const now = planClockNow(tower)
    // #453: confirmed-stop evidence appends to the archived attempt record; a
    // closed cycle reloads its complete authority under the lock first.
    await restoreClosedPlanAuthority(tower, state, { now })
    const result = recordPlanAttemptConfirmedStopInState(state, {
      attemptId: typeof input?.attemptId === 'string' ? input.attemptId : '',
      actor: input?.actor,
      observation: input?.observation ?? null,
      now,
    })
    if (result.status === 'duplicate') {
      return {
        changed: false,
        duplicate: true,
        confirmed: true,
        attemptId: result.attempt.attemptId,
        missionId: result.attempt.missionId,
        stopStatus: 'confirmed-stopped',
        confirmedStop: result.record,
        receipt: planAttemptConfirmedStopReceipt(result.attempt),
      }
    }
    if (result.status !== 'confirmed') {
      const statusReason = result.status === 'missing'
        ? 'plan-attempt-missing'
        : result.status === 'not-fenced'
          ? 'plan-attempt-active'
          : result.status === 'terminal'
            ? 'plan-attempt-terminal'
            : String(result.reason ?? result.status ?? 'confirmed-stop-refused')
      const attemptId = result.attemptId ?? (typeof input?.attemptId === 'string' ? input.attemptId : '')
      const message = typeof result.message === 'string' && result.message.length > 0
        ? result.message
        : `plan attempt ${attemptId} stop is not confirmed; no confirmed-stop evidence was recorded`
      const fencedUnconfirmed = Boolean(result.attempt && result.attempt.state === 'fenced')
      const nextAction = statusReason === 'not-authorized'
        ? 'only an authorised Tower/human operator can confirm a plan attempt stopped'
        : fencedUnconfirmed
          ? `the attempt stays fenced and terminating/draining. Retry tower.agent.confirmStop({ attemptId: "${attemptId}" }) only after a fresh authoritative Host catalog read bound to this attempt identity explicitly reports its child inactive; timeout, callback return/error, roster/catalog absence, unreadable catalog and restart are not proof`
          : undefined
      throw new TowerToolError(
        statusReason === 'not-authorized' ? 'not-authorized' : 'invalid-transition',
        `confirmed stop was not recorded for plan attempt ${attemptId}: ${message}`,
        {
          ...(nextAction ? { nextAction } : {}),
          details: {
            reason: statusReason,
            attemptId,
            ...(result.attempt ? { missionId: result.attempt.missionId, state: result.attempt.state } : {}),
            ...(fencedUnconfirmed ? {
              stopStatus: 'terminating-unconfirmed',
              awaited: CONFIRMED_STOP_AWAITED,
              action: { method: 'agent.confirmStop', args: { attemptId } },
              replacement: { allowed: false, blockedBy: 'confirmed-stop-required' },
            } : {}),
          },
        },
      )
    }
    state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    const record = result.record
    await tower.appendActivity({
      at: now,
      type: 'plan.confirmed-stop',
      missionId: result.attempt.missionId,
      text: `plan attempt ${result.attempt.attemptId} confirmed stopped from ${record.source} evidence observed at ${record.observedAt}; the attempt remains fenced history and replacement is now eligible (operator attribution is in the durable ownership audit only)`,
    }).catch(() => {})
    return {
      changed: true,
      duplicate: false,
      confirmed: true,
      attemptId: result.attempt.attemptId,
      missionId: result.attempt.missionId,
      stopStatus: 'confirmed-stopped',
      confirmedStop: record,
      receipt: planAttemptConfirmedStopReceipt(result.attempt),
    }
  })
}

export { isReviewerRole, isTowerRole, planAttemptById }
