// Human decision dialog for plan auto-review (ADR 0021, #267).
//
// Like artifact acceptance and rule.set, a human plan pass/revise/reject is a
// synchronous, explicit exception collected through the Host `userQuestions`
// service. The tower model proposes edits (never a decision); the human picks
// Pass / Apply edits and re-review / Reject plus optional free-text opinion.
// Missing channel, policy refusal or cancellation records nothing and never
// auto-passes. `resolveHumanPlanDecision` performs the one atomic transaction.
// @ts-check
import { createHash } from 'node:crypto'
import { TowerToolError } from '../domain/errors.js'
import {
  PLAN_REVIEW_OPTIONS,
  PLAN_REVIEW_QUESTION_ID,
  planAutoReviewEnabled,
  planReviewLimits,
  buildPlanReviewSnapshot,
} from '../domain/plan/review.js'
import { isPlainObject, boundPlanText } from '../domain/plan/state.js'
import { resolveHumanPlanDecision } from '../app/plan-review.js'
import { recordQuestionAnswer } from './human-answer-events.js'

/**
 * Ask the human for one plan-review decision and apply it atomically.
 * @param {any} ctx Cordis context owning userQuestions
 * @param {{ exec: any, tower: any, actor: any, input: { expectedRevision?: number, edits?: any[], opinion?: string } }} options
 *   exec is the tool execution (agent + signal + turn identity)
 */
export async function runPlanReviseHumanGate(ctx, options) {
  const { exec, tower, actor, input } = options ?? {}
  if (!planAutoReviewEnabled(tower.config)) {
    throw new TowerToolError('plan-review-blocked', 'plan.autoReview is disabled (default off): there is no plan review to decide; enable plan.autoReview first')
  }
  const state = await tower.load({ persist: false })
  const plan = state.plan
  if (!isPlainObject(plan) || !Number.isInteger(plan.revision) || plan.revision < 1) {
    throw new TowerToolError('plan-review-blocked', 'no plan revision exists to decide')
  }
  if (input.expectedRevision !== undefined && input.expectedRevision !== plan.revision) {
    throw new TowerToolError('plan-revision-conflict', `plan revision is ${plan.revision}, but expectedRevision was ${String(input.expectedRevision)}; re-read mission.planDag before deciding`, { details: { expectedRevision: input.expectedRevision, currentRevision: plan.revision } })
  }
  const review = plan.review
  if (!isPlainObject(review) || review.revision !== plan.revision || !['needs-human', 'exhausted'].includes(review.status)) {
    throw new TowerToolError('plan-review-blocked', `plan revision ${plan.revision} is not waiting for a human decision (review status ${review?.status ?? 'missing'})`)
  }
  const limits = planReviewLimits(tower.config)
  const round = Number.isInteger(review.round) ? review.round : 1
  const edits = Array.isArray(input.edits) ? input.edits : []
  const canRevise = edits.length > 0 && round < limits.maxRounds && review.status !== 'exhausted'
  const questions = ctx?.get?.('userQuestions')
  if (!questions || typeof questions.ask !== 'function') {
    throw new TowerToolError(
      'approval-unavailable',
      'plan review human decision needs the DSH userQuestions service, which this profile does not expose; no decision was recorded and the plan review is never auto-passed, revised or rejected',
    )
  }
  const lastReview = (Array.isArray(plan.reviews) ? plan.reviews : []).filter((row) => row && row.revision === plan.revision).pop() ?? null
  const snapshot = buildPlanReviewSnapshot(state, { now: Date.now() })
  /** @type {Array<{ label: string, description: string }>} */
  const optionList = [
    { label: PLAN_REVIEW_OPTIONS.pass, description: 'Record an explicit human override passing this plan revision (audited authorizationRef); execution unblocks.' },
  ]
  if (canRevise) {
    optionList.push({ label: PLAN_REVIEW_OPTIONS.revise, description: `Apply the ${edits.length} proposed hot-edit operation(s) atomically as the next plan revision, then re-run adversarial review with the human opinion and previous findings (round ${round + 1} of ${limits.maxRounds}).` })
  }
  optionList.push({ label: PLAN_REVIEW_OPTIONS.reject, description: 'Record the rejection; the plan stays unspawned and no mission of this revision ever starts.' })
  const lines = [
    `Plan revision ${plan.revision}, review round ${round} of ${limits.maxRounds} (status ${review.status}).`,
    `Missions: ${snapshot.missions.map((mission) => `${mission.id} ${mission.title}`).slice(0, 12).join('; ')}${snapshot.missions.length > 12 ? `; +${snapshot.missions.length - 12} more` : ''}`,
    ...(lastReview ? [
      `Reviewer verdict: ${lastReview.verdict}${lastReview.error ? ` (${lastReview.error.code})` : ''}`,
      ...(lastReview.findings ?? []).slice(0, 5).map((finding) => `- Finding: ${typeof finding === 'string' ? finding : `${finding.title}: ${finding.summary} [${finding.severity}]`}`),
      ...(lastReview.suggestions ?? []).slice(0, 5).map((suggestion) => `- Suggestion: ${suggestion}`),
    ] : []),
    ...(edits.length > 0 ? [`Proposed edits: ${edits.length} hot-edit operation(s): ${edits.map((entry) => String(entry?.op ?? '?')).join(', ')}${canRevise ? '' : ' (revise is not available: maxRounds reached, only pass or reject)'}`] : []),
    'The reviewer never approves execution; only your explicit pass (or a reviewer pass) unblocks.',
  ]
  /** @type {any} */
  let answer
  try {
    answer = await questions.ask({
      agent: exec.agent,
      signal: exec.signal,
      questions: [{
        id: PLAN_REVIEW_QUESTION_ID,
        header: 'Plan auto-review decision',
        question: `Plan revision ${plan.revision} round ${round} needs your decision: pass, revise with the proposed edits, or reject?`,
        detail: boundPlanText(lines.join('\n'), 4000),
        options: optionList,
      }],
    })
  } catch (error) {
    const code = error?.cause?.code ?? error?.code
    if (code === 'ASK_CANCELLED') {
      exec.concludeTurn?.()
      return { ok: false, error: 'plan review decision dialog was cancelled; nothing changed and the plan stays needs-human', code: 'approval-declined', cancelled: true }
    }
    throw error
  }
  const list = Array.isArray(answer?.answers) ? answer.answers : Array.isArray(answer) ? answer : []
  const choice = list.find((item) => item?.id === PLAN_REVIEW_QUESTION_ID) ?? list[0]
  const selected = Array.isArray(choice?.selected) ? choice.selected.filter((value) => typeof value === 'string') : []
  const custom = typeof choice?.custom === 'string' ? choice.custom.trim() : ''
  const opinion = custom || (typeof input.opinion === 'string' ? input.opinion.trim() : '')
  if (selected.length !== 1) {
    return { ok: false, error: 'no plan review option was selected; nothing changed and the plan stays needs-human', code: 'approval-declined', selectedCount: selected.length }
  }
  const label = selected[0]
  const decision = label === PLAN_REVIEW_OPTIONS.pass ? 'pass' : label === PLAN_REVIEW_OPTIONS.revise ? 'revise' : label === PLAN_REVIEW_OPTIONS.reject ? 'reject' : null
  if (!decision) {
    return { ok: false, error: `unrecognized plan review option "${label}"; nothing changed and the plan stays needs-human`, code: 'approval-declined' }
  }
  if (decision === 'revise' && !canRevise) {
    throw new TowerToolError('plan-review-blocked', `revise is not available for plan revision ${plan.revision} round ${round}: ${edits.length === 0 ? 'no edits were proposed' : `maxRounds ${limits.maxRounds} would be exceeded`}; choose pass or reject`)
  }
  const actorId = typeof exec?.agent?.id === 'string' ? exec.agent.id : String(actor?.agentId ?? 'unknown')
  const authorizationRef = `userQuestions:${PLAN_REVIEW_QUESTION_ID}:r${plan.revision}:round${round}:${actorId}:${createHash('sha256').update(`${label}\u0000${opinion}`).digest('hex').slice(0, 12)}`
  const answerText = opinion || label
  try {
    await recordQuestionAnswer(ctx, tower, exec, {
      questionId: PLAN_REVIEW_QUESTION_ID,
      answer: boundPlanText(`${decision}${opinion ? `: ${opinion}` : ''}`, 300),
      binding: `${plan.revision}\u0000${round}\u0000${decision}\u0000${answerText}`,
      at: Date.now(),
    })
  } catch {
    // The human answer event is an observation; the decision transaction below
    // is the durable authority and is never blocked by notice projection.
  }
  const result = await resolveHumanPlanDecision(tower, {
    expectedRevision: plan.revision,
    decision: /** @type {'pass'|'revise'|'reject'} */ (decision),
    opinion,
    ...(decision === 'revise' ? { edits } : {}),
    authorizationRef,
  }, { actor })
  if (isPlainObject(result) && result.decision === 'pass') return { ...result, authorizationRef: result.authorizationRef ?? authorizationRef }
  return result
}
