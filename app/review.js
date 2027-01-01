// Independent review submission use case.
import { sweepArchive } from './archive.js'
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import { reviewUnavailable } from '../domain/integration/review.js'
import { cleanupReviewCheckout } from './reviewCheckout.js'
import { prepareWidenRequest } from './mission.js'
import { appendStateMessage } from '../domain/collab/messages.js'
import { appendReviewVerdictEvidence, reviewSubmissionBinding } from '../domain/plan/evidence.js'
import { settlePlanAttemptInState } from '../domain/plan/attempts.js'
import { appendQuarantineAndPersist, evaluateReviewRawRetryInState, evaluateReviewSubmissionInState, recordPlanAttemptQuarantine, reviewRawRequestDigest, reviewRequestDigest } from './plan-terminals.js'
import { hydrateClosedPlanForRead, restoreClosedPlanAuthorityForMissionWork } from './plan-cycle.js'
import { noteAcceptedReviewInState } from './turns.js'

/** #448: identical duplicate verdict returns the recorded receipt/review only. */
function duplicateReviewResult(prepared, mission, guard) {
  const review = guard.review ?? null
  return {
    review,
    branchTip: prepared.tip,
    missionStatus: mission.status,
    round: review?.round ?? prepared.round,
    appended: false,
    reviewerRounds: prepared.reviewerRounds,
    duplicate: true,
    receipt: guard.receipt,
    planAttemptReceipt: guard.receipt,
  }
}
import { describeRequestedScope, recordWidenRequest, widenRequestTowerMessage } from '../domain/missions/widen.js'
import {
  assertReviewableMission,
  resolveReviewActor,
  normalizeReviewVerdict,
  reviewAdmission,
  reviewRound,
  reviewOutcome,
  reviewRecord,
  applyReviewOutcome,
} from '../domain/missions/review.js'

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * The commit a verdict is stamped with (#149 W3).
 *
 * A spawned reviewer is bound to the review commit recorded on its roster row
 * and reads it in a disposable detached checkout; that checkout must still be
 * at the recorded commit, so a verdict can never review a moving target. The
 * tower's break-glass review has no checkout and stamps the current branch tip.
 * @param {any} tower
 * @param {{ mission: any, caller: any, reviewerRole: string }} input
 * @returns {Promise<string>}
 */
async function reviewCommitFor(tower, { mission, caller, reviewerRole }) {
  if (reviewerRole === 'tower') return tower.branchTip(mission)
  const recorded = caller?.reviewCommit
  if (typeof recorded !== 'string' || recorded.length === 0) {
    fail(
      `reviewer ${caller?.name ?? '?'} has no recorded review commit; spawn reviewers through tower_spawn (a verdict is stamped with a commit, not a live branch tip)`,
    )
  }
  if (typeof caller.reviewCheckout === 'string' && caller.reviewCheckout.length > 0) {
    const head = await tower.revParse(caller.reviewCheckout, 'HEAD').catch(() => null)
    if (head !== recorded) {
      const where = head ? head.slice(0, 12) : 'a missing checkout'
      fail(
        `reviewer ${caller.name}'s checkout is at ${where} instead of the recorded review commit ${recorded.slice(0, 12)}; spawn a fresh reviewer`,
      )
    }
  }
  return recorded
}

/**
 * Phase 1 (#51): load state and capture everything the review needs — actor
 * checks, worktree ownership, branch tip, and round counters — without holding
 * the state lock. No git call may run inside the lock.
 */
async function prepareReview(tower, input) {
  // #453: review arbitration reads the authoritative reviewer/worker attempt
  // ledger. A closed cycle rehydrates the complete archived authority in memory
  // for this read-only preparation; nothing is written here.
  const state = await hydrateClosedPlanForRead(tower, await tower.load())
  const mission = state.missions.find((entry) => entry.id === input.missionId)
  if (!mission) fail(`unknown mission "${input.missionId}"`)
  assertReviewableMission(mission)

  const caller = (state.roster ?? []).find((entry) => entry.agentId === input.agentId)
  const { reviewerName, reviewerRole } = resolveReviewActor({
    mission,
    caller,
    actorRole: input.actor?.role,
    agentId: input.agentId,
    breakGlassReason: input.breakGlassReason,
  })

  if (!['completed', 'active'].includes(mission.status)) {
    fail(`mission ${mission.id} is ${mission.status}; only a completed mission can be reviewed`)
  }

  const branch = mission.worktree?.branch
  const countReviewerRounds = () => (Array.isArray(state.reviews) ? state.reviews : [])
    .filter((entry) => entry && entry.branch === branch && entry.reviewer === reviewerName).length

  // #448/F367-2: an exact raw repeat of the accepted verdict is arbitrated
  // from the raw-request digest recorded on the terminal reviewer receipt,
  // before state-dependent normalization (new finding-id assignment, closure
  // validation), widen-request validation, checkout/branch checks or the
  // per-reviewer round cap. Only the identical raw submission matches; every
  // other submission proceeds to normal validation and normalized arbitration.
  const rawSubmission = {
    missionId: mission.id,
    status: input.status,
    merge: input.merge,
    findings: input.findings,
    checks: input.checks,
    notes: input.notes,
    decision: input.decision,
    request: input.request,
  }
  const rawRequestDigest = reviewRawRequestDigest(rawSubmission)
  const rawRetryGuard = evaluateReviewRawRetryInState(state, mission, caller, rawRequestDigest)
  if (rawRetryGuard.action === 'duplicate') {
    return {
      stateRevision: state.revision,
      missionId: mission.id,
      tip: rawRetryGuard.review?.reviewedCommit ?? null,
      branch: branch ?? null,
      reviewerName,
      reviewerRole,
      reviewerRounds: countReviewerRounds(),
      round: rawRetryGuard.review?.round ?? 0,
      duplicatePlanReview: rawRetryGuard,
      binding: null,
    }
  }

  // #282: finding ids are Tower-assigned per mission, so the pure validator
  // needs the mission id and the rounds already recorded for the closure rule.
  const verdict = normalizeReviewVerdict(input, { missionId: mission.id, reviews: state.reviews })

  await tower.assertWorktree(mission.worktree)
  const tip = await reviewCommitFor(tower, { mission, caller, reviewerRole })
  const planSubmission = { missionId: mission.id, status: verdict.status, merge: verdict.merge, findings: verdict.findings, checks: verdict.checks, decision: verdict.decision, notes: verdict.notes, request: input.request, tip }

  // #448/F367-2: normalized arbitration also precedes widen validation,
  // admission and the round cap. An identical retry echoing Tower-assigned
  // finding ids returns its recorded receipt without writing; fenced or
  // conflicting verdicts are quarantined on the old attempt only.
  const planReviewGuard = evaluateReviewSubmissionInState(state, mission, caller, { ...planSubmission, reviewerName, reviewerRole, rawRequestDigest })
  if (planReviewGuard.action === 'duplicate') {
    return {
      stateRevision: state.revision,
      missionId: mission.id,
      tip,
      branch,
      reviewerName,
      reviewerRole,
      reviewerRounds: countReviewerRounds(),
      round: planReviewGuard.review?.round ?? 0,
      duplicatePlanReview: planReviewGuard,
      binding: null,
    }
  }
  if (planReviewGuard.action === 'reject') {
    if (planReviewGuard.quarantine) {
      try { await recordPlanAttemptQuarantine(tower, planReviewGuard.quarantine) } catch { /* refusal stands even if quarantine cannot be appended */ }
    }
    throw planReviewGuard.error
  }

  // #251: a reviewer may name a widen need alongside its verdict. The request
  // is validated here (shape, tracked paths) before the verdict write; the
  // verdict itself still lands in the same call and the request stays pending.
  let widenRequest = null
  if (input.request !== undefined) {
    if (reviewerRole === 'tower') {
      fail('tower_review request is for an assigned reviewer; the tower already owns direct scope and resolveWiden')
    }
    widenRequest = await prepareWidenRequest(tower, input.request, 'tower_review request')
  }

  // #108: a later route may append to the round that returned the mission to
  // active, but only for the tip that round reviewed.
  const admission = reviewAdmission({ mission, reviews: state.reviews, branch, tip })
  const { reviewerRounds, round } = reviewRound({
    reviews: state.reviews,
    branch,
    reviewerName,
    maxRoundsPerReviewer: tower.config.review.maxRoundsPerReviewer,
    round: admission.round,
  })
  const binding = reviewSubmissionBinding(state, mission, caller)
  return {
    stateRevision: state.revision,
    missionId: mission.id,
    binding,
    requestDigest: reviewRequestDigest(planSubmission),
    rawRequestDigest,
    branch,
    tip,
    status: verdict.status,
    merge: verdict.merge,
    findings: verdict.findings,
    checks: verdict.checks,
    decision: verdict.decision,
    notes: verdict.notes,
    reviewerName,
    reviewerRole,
    reviewerRounds,
    round,
    appended: admission.appended,
    breakGlassReason: reviewerRole === 'tower' ? input.breakGlassReason.trim() : undefined,
    request: widenRequest,
  }
}

export async function submitReview(tower, input) {
  // #M39: `review.mode:off` means review is intentionally unavailable. The tool
  // is not registered in that profile, but the repository layer can also turn it
  // off, so the app layer refuses before any state is read. #F82: the refusal is
  // operator copy — it names the visible control, never the configuration key.
  if (reviewUnavailable(tower.config)) {
    throw new TowerToolError(
      'review-disabled',
      'review before merging is turned off in this project\'s plugin configuration, so a verdict cannot be recorded',
    )
  }
  // Two-phase (#51): the lock is held only for the state reload, revision
  // revalidation, and write; every git call happens in prepareReview.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prepared = await prepareReview(tower, input)
    if (prepared.duplicatePlanReview) {
      const preparedState = await tower.load({ persist: false })
      const preparedMission = preparedState.missions.find((entry) => entry.id === prepared.missionId)
      return duplicateReviewResult(prepared, preparedMission, prepared.duplicatePlanReview)
    }
    try {
      const result = await tower.withStateLock(async (_paths, held) => {
        const state = await tower.load()
        if (state.revision !== prepared.stateRevision) {
          throw new TowerToolError('stale-base', 'tower state changed while the review was being prepared; retry')
        }
        const mission = state.missions.find((entry) => entry.id === input.missionId)
        if (!mission) fail(`unknown mission "${input.missionId}"`)

        // #448: re-arbitrate under the state lock; a fence that landed after
        // preparation refuses and quarantines only, never writing a review.
        const lockCaller = (state.roster ?? []).find((entry) => entry && entry.agentId === input.agentId)
        // #453: reload and reopen archived authority under the lock before the
        // review verdict is arbitrated or any evidence/attempt record appended,
        // but ONLY when this mission is actually plan-linked (retained plan node,
        // archived attempt, or durable roster planAttemptId). A duplicate returns
        // without writing; a fenced/conflicting verdict quarantines on the
        // archived attempt and persists the reopened cycle. A non-plan legacy
        // verdict keeps the closed cycle compact for its write.
        await restoreClosedPlanAuthorityForMissionWork(tower, state, { now: Date.now() }, {
          missionId: mission.id,
          planAttemptIds: [lockCaller?.planAttemptId],
        })
        const lockSubmission = { missionId: mission.id, status: prepared.status, merge: prepared.merge, findings: prepared.findings, checks: prepared.checks, decision: prepared.decision, notes: prepared.notes, request: input.request, tip: prepared.tip, rawRequestDigest: prepared.rawRequestDigest }
        const lockReviewGuard = evaluateReviewSubmissionInState(state, mission, lockCaller, { ...lockSubmission, reviewerName: prepared.reviewerName, reviewerRole: prepared.reviewerRole })
        if (lockReviewGuard.action === 'duplicate') return duplicateReviewResult(prepared, mission, lockReviewGuard)
        if (lockReviewGuard.action === 'reject') {
          if (lockReviewGuard.quarantine) await appendQuarantineAndPersist(tower, state, held, { ...lockReviewGuard.quarantine, at: Date.now() })
          throw lockReviewGuard.error
        }
        let reviewerSettlement = null
        const now = Date.now()
        const seq = (state.reviewSeq ?? 0) + 1
        state.reviewSeq = seq
        const review = reviewRecord({
          seq,
          missionId: mission.id,
          branch: prepared.branch,
          tip: prepared.tip,
          verdict: {
            status: prepared.status,
            merge: prepared.merge,
            findings: prepared.findings,
            checks: prepared.checks,
            decision: prepared.decision,
            // #221: notes are stamped with the review sequence inside the lock.
            notes: prepared.notes,
          },
          reviewerName: prepared.reviewerName,
          reviewerRole: prepared.reviewerRole,
          round: prepared.round,
          now,
          breakGlassReason: prepared.breakGlassReason,
          binding: prepared.binding,
        })
        if (!Array.isArray(state.reviews)) state.reviews = []
        state.reviews.push(review)
        // #461: the accepted verdict is evidence on the reviewer's still-open
        // turn, never its ending. The turn stays live and is closed at the real
        // ending by `endAttemptInState`: the ordinary report after this accepted
        // verdict becomes `completed`, while a report without one stays `died`.
        if (prepared.reviewerRole === 'reviewer') {
          noteAcceptedReviewInState(state, {
            agentId: input.agentId,
            missionId: mission.id,
            rosterName: prepared.reviewerName,
            reviewId: review.id,
            at: now,
          })
        }
        if (prepared.binding) {
          // #445: retain the immutable bound verdict evidence and settle the
          // producing scheduler reviewer attempt in the same durable write.
          appendReviewVerdictEvidence(state, review)
          if (typeof prepared.binding.reviewerAttemptId === 'string' && prepared.binding.reviewerAttemptId.length > 0) {
            reviewerSettlement = settlePlanAttemptInState(state, {
              attemptId: prepared.binding.reviewerAttemptId,
              outcome: 'completed',
              at: now,
              detail: `reviewer verdict ${prepared.status}/${prepared.merge} recorded for worker attempt ${prepared.binding.attemptId}`,
              terminalActor: prepared.reviewerName,
              terminalRole: prepared.reviewerRole,
              requestDigest: prepared.requestDigest,
              rawRequestDigest: prepared.rawRequestDigest,
              evidenceRefs: [`review:${review.id}`, `worker:${prepared.binding.attemptId}`],
              ref: `review:${review.id}`,
            })
          }
        }

        const outcome = reviewOutcome({
          status: prepared.status,
          merge: prepared.merge,
          round: prepared.round,
          reviewerName: prepared.reviewerName,
          appended: prepared.appended,
        })
        const applied = applyReviewOutcome({ mission, outcome, now })
        // #251: record the reviewer-originated request on the mission and
        // notify the tower in the same state revision as the verdict.
        let widenRequest = null
        if (prepared.request !== null) {
          widenRequest = recordWidenRequest({
            mission,
            state,
            input: prepared.request,
            actor: { name: prepared.reviewerName, role: prepared.reviewerRole },
            now,
          })
          appendStateMessage(state, widenRequestTowerMessage(mission.id, widenRequest), now)
        }
        await sweepArchive(tower, state, { now })
        state.revision += 1
        state.updatedAt = now

        validateState(state, tower.paths.state)
        await tower.writeState(state, held)
        await tower.appendActivity({
          at: now,
          type: 'review',
          missionId: mission.id,
          text: `round ${prepared.round} ${prepared.reviewerName}: ${prepared.status} / ${prepared.merge} @ ${prepared.tip.slice(0, 12)}`,
        })
        if (widenRequest !== null) {
          await tower.appendActivity({
            at: now,
            type: 'mission',
            missionId: mission.id,
            text: 'widen request ' + widenRequest.id + ' pending by ' + widenRequest.requestedBy + ' (' + widenRequest.requestedRole + '): ' +
              describeRequestedScope(widenRequest.scope) + '; reason: ' + widenRequest.reason,
          })
        }
        tower.emitEvents(applied.events, { revision: state.revision, at: now })
        return {
          review,
          branchTip: prepared.tip,
          missionStatus: mission.status,
          round: prepared.round,
          appended: prepared.appended,
          reviewerRounds: prepared.reviewerRounds + 1,
          ...(widenRequest !== null ? { request: widenRequest } : {}),
          ...(reviewerSettlement?.receipt ? { planAttemptReceipt: reviewerSettlement.receipt } : {}),
        }
      })
      // The verdict is recorded, so the reviewer's evidence checkout has served
      // its purpose. Removal is advisory: a failed cleanup is retried by teardown.
      if (prepared.reviewerRole === 'reviewer') {
        await cleanupReviewCheckout(tower, { name: prepared.reviewerName, missionId: prepared.missionId }).catch(() => {})
      }
      return result
    } catch (error) {
      if (error.code === 'stale-base' && attempt === 0) continue
      throw error
    }
  }
  throw new TowerToolError('stale-base', 'tower state kept changing while the review was being prepared; retry')
}
