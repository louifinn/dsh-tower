// #264 Phase 1 / ADR 0019: worker-context spawn orchestration.
//
// Host evidence (installed DSH 0.3.0-rc.4, M302; no asar/private APIs here):
//   - startActivation cannot fork under the independent worker preset and has no
//     resume/cwd parameter. It is used only for a fresh worker (the default
//     `context:"fresh"`, or the recreated worker below in its NEW checkout).
//   - A stopped worker's own checkout is continued in place only through one
//     guarded `subagents.sendMessage(exec.agent, target.agentId, [briefing], {signal})`
//     call after Tower proves the checkout is still valid and owned. That path
//     keeps the same child/session/roster row and records a new attempt, turn and
//     owner generation. If the environment is invalid the old child is NEVER
//     woken: the caller gets a classified refusal (explicit reuse) or a fresh
//     worker in a NEW branch/worktree at the newest valid checkpoint (auto/recreate).
//   - Recreate is checkpoint-guided fresh context, not transcript inheritance:
//     no transcript is copied and uncommitted work in the old checkout is lost.
//
// The in-place warm path is message-driven, exactly like tower_send(wake:true):
// sendMessage has no completion result promise, so the attempt opened here is
// closed by later authoritative writers (tower_complete/watchdog, interrupt,
// outcome/death writers). Wait=true is not claimed for an in-place resume.
import path from 'node:path'
import { TowerToolError } from '../domain/errors.js'
import { applySpawnOutcome } from '../domain/collab/spawn.js'
import { setRosterState } from '../domain/collab/roster.js'
import { resolveBlockers } from '../domain/missions/lifecycle.js'
import { deriveLiveness } from '../domain/integration/liveness.js'
import {
  ATTEMPT_STATE,
  DEATH_CAUSE,
  LIVENESS_VERDICT,
  ROSTER_INACTIVE_STATES,
  ROSTER_STATE,
  SPAWN_ENVIRONMENT,
} from '../domain/vocabulary.js'
import { isWorkerRole, roleSpawnDiscovery } from '../domain/roles.js'
import { isFullSha, recordedAttemptTip } from '../domain/missions/checkpoints.js'
import { worktreeBranch, worktreePath } from '../domain/integration/provision.js'
import {
  RESUME_BRIEFING_MAX_CHARS,
  RESUME_DIFF_STAT_MAX_CHARS,
  buildResumeSection,
} from '../domain/collab/spawn-context.js'
import { validateState } from '../domain/state.js'
import {
  beginAttemptInState,
  deathCauseForError,
  endAttemptInState,
  findAttempt,
  reconcileMissionOnDeath,
} from './attempts.js'
import { duplicateAttemptTokenError, findAttemptByRequestId } from './attempt-tokens.js'
import {
  latestAttemptForRoster,
  openAttemptsForRoster,
  selectValidCheckpoint,
} from './checkpoints.js'
import { openTurnInState } from './turns.js'
import { isNotResumable, registerSpawnReservation } from './spawn.js'
import { activateAndRecordSpawn, activationSignalFor, buildSpawnBriefing } from './spawn-support.js'
import { activePlanAttemptForNode, appendManualPlanAttempt } from '../domain/plan/ownership.js'
import { fencedAttemptReplacementRefusal } from '../domain/plan/confirmed-stop.js'
import { preflightManualPlanAttempt } from './plan-ownership.js'
import { hydrateClosedPlanForRead, restoreClosedPlanAuthority, restoreClosedPlanAuthorityForNodes } from './plan-cycle.js'
import { describeModelAssignment, modelAssignmentView } from '../domain/routing/provenance.js'
import { removeUnrecordedWorktree, resolveCheckoutRoot } from './provision.js'

import {
  assertAttemptTokenAvailable,
  cleanupUnrecordedRecreated,
  contextRefusal,
  createRecreatedWorktree,
  evaluateReuseEnvironment,
  noCheckpointDetail,
  readDiffStat,
  readDirtyCount,
  resolveRecreatedName,
  resolveWorkerContextTarget,
} from './spawn-environment.js'
/**
 * N421.1: an in-place resume wakes one already-started child and can never
 * switch its model. When the caller explicitly passed a different spawnModel,
 * keep the truthful prior assignment but return a clear receipt warning instead
 * of silently ignoring the request. Omitted/default selections are not caller
 * overrides and keep the historical quiet resume receipt.
 * @param {any} plan
 * @param {any} entry
 * @returns {string | null}
 */
function warmResumeModelWarning(plan, entry) {
  if (plan?.requestedSource !== 'override') return null
  const requestedAlias = String(plan.requestedAlias ?? '')
  const prior = entry?.modelAssignment
  const priorView = modelAssignmentView(prior)
  let sameActual = false
  if (priorView.known) {
    if (requestedAlias === 'inherit') {
      sameActual = priorView.inherited === true
    } else {
      const candidate = Array.isArray(plan.candidates) ? plan.candidates[0] : null
      sameActual = priorView.inherited !== true
        && priorView.alias === requestedAlias
        && priorView.provider === candidate?.provider
        && priorView.model === candidate?.model
        && (candidate?.reasoningEffort === undefined || priorView.reasoningEffort === candidate.reasoningEffort)
        && (candidate?.maxTokens === undefined || priorView.maxTokens === candidate.maxTokens)
    }
  }
  if (sameActual) return null
  const aliasText = requestedAlias.length > 120 ? `${requestedAlias.slice(0, 117)}...` : requestedAlias
  return `spawnModel "${aliasText}" was not applied: ${entry.name} is the same already-started child (${entry.agentId}) and a started agent is never switched between models. Kept ${describeModelAssignment(prior)}. Use a fresh spawn to choose a different model.`
}

/**
 * Execute a `tower_spawn` call with `context:"worker:<name>"`. Returns the same
 * `{report, activation, recordOutcome}` envelope as the fresh path; the in-place
 * resume additionally sets `resumed: true` and an activation without a result
 * promise (sendMessage has no completion result).
 * @param {{
 *   tower: any, ctx: any, config: any, context: any, mission: any, role: string, shape: any,
 *   args: any, request: any, view: any, observed: any, exec: any, signal: any, actor?: any,
 *   subagents: any, provider: any, preset: string, routingPlan?: any, readModelPolicy?: any,
 *   reach: (phase: string) => void, assertLive: (phase: string) => void,
 *   markStarted?: any, recordSpawnSuccess: any, recordSpawnThrottle: any,
 *   runMissionDiscovery?: any, isSpawnAdmission?: (admission: any) => boolean,
 * }} options
 */
export async function spawnWithWorkerContext(options) {
  const {
    tower, config, context, mission, role, shape, args, request, view, observed, exec, signal, actor = null,
    subagents, provider, preset, routingPlan, readModelPolicy, reach, assertLive, markStarted, recordSpawnSuccess, recordSpawnThrottle,
    runMissionDiscovery, isSpawnAdmission,
  } = options
  const missionId = mission.id
  const maxDepth = config.spawn.maxDepth ?? 1
  const maxLiveWorkers = config.spawn.maxLiveWorkers
  const now = Date.now()
  // #453: early refusals read the authoritative attempt ledger; a closed cycle
  // rehydrates its complete archived authority in memory for these checks.
  const state = await hydrateClosedPlanForRead(tower, await tower.load())
  // #264 one-token guarantee: read-only early refusal before any environment/git work.
  if (request.requestId) {
    const existing = findAttemptByRequestId(state, request.requestId)
    if (existing) throw duplicateAttemptTokenError(existing, { requestId: request.requestId, missionId, environment: request.environment, context: request.contextLabel })
  }
  // #449: a fenced plan attempt gates warm resume/wake before target-row
  // heuristics or any operational open-attempt check. Unconfirmed is refused
  // with the awaited confirmed-stop action; confirmed never warm-resumes the
  // dead runtime identity (late old output must stay distinguishable), so only
  // a fresh replacement identity through agent.spawn/agent.takeover is legal.
  const fencedCurrent = activePlanAttemptForNode(state.plan, missionId)
  if (fencedCurrent && fencedCurrent.state === 'fenced') {
    const refusal = fencedAttemptReplacementRefusal(fencedCurrent, {
      agentId: fencedCurrent.runtimeRefs?.agentId,
      rosterName: fencedCurrent.runtimeRefs?.rosterName,
    })
    if (refusal) throw refusal
  }
  const target = resolveWorkerContextTarget({ roster: state.roster ?? [], missionId, request })
  const openAttempts = openAttemptsForRoster(state, missionId, target.name)
  if (openAttempts.length > 0) {
    const open = openAttempts[0]
    throw contextRefusal(
      `roster row "${target.name}" is ${target.state} but attempt ${open.attemptId} is still open; refusing to start a second open attempt for the same worker`,
      {
        reason: 'previous-attempt-open',
        resumable: true,
        remedy: `wait for attempt ${open.attemptId} to settle or inspect tower_inspect view:"status" missionId:"${missionId}"; then retry, or use context:"fresh"; no worker was started`,
        details: { attemptId: open.attemptId, target: target.name },
      },
    )
  }
  const liveness = deriveLiveness({
    row: target,
    observation: observed ?? null,
    attempts: state.attempts,
    now,
    quietAfterMs: Number(config?.spawn?.staleMs) || 0,
  })
  if (liveness.verdict === LIVENESS_VERDICT.live) {
    throw contextRefusal(
      `roster row "${target.name}" is still running (${liveness.reason}); worker context never attaches to or wakes a running row`,
      {
        reason: 'target-running',
        resumable: true,
        remedy: `interrupt ${target.name} with tower_interrupt or wait for it to stop, then retry context:"worker:${target.name}"; no worker was started`,
        details: { target: target.name, liveness },
      },
    )
  }
  if (Number(observed?.timedOut) > 0 || liveness.verdict !== LIVENESS_VERDICT.gone) {
    throw contextRefusal(
      `cannot prove "${target.name}" is stopped: ${liveness.verdict} (${liveness.reason}); refusing to wake or replace on unverified stop state`,
      {
        reason: 'stop-unverified',
        resumable: true,
        remedy: `retry once the subagent catalog proves the row stopped (tower_inspect view:"status" agent:"${target.name}"), or start a replacement with context:"fresh"; no worker was started`,
        details: { target: target.name, liveness, timedOut: Number(observed?.timedOut) || 0 },
      },
    )
  }
  // #446: eligibility and shared capacity are revalidated through the ownership
  // authority before any git/provisioning work or Host sendMessage.
  await preflightManualPlanAttempt(tower, {
    missionId,
    role,
    actor: actor ?? { name: 'tower', role: 'tower' },
    config,
    source: 'warm-resume',
    rosterName: target.name,
    agentId: target.agentId,
    ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
  })
  const priorAttempt = latestAttemptForRoster(state, missionId, target.name, target.agentId)
  const recordedTip = recordedAttemptTip(priorAttempt)
  const reuse = await evaluateReuseEnvironment(tower, { mission, target, priorAttempt, recordedTip, exec })
  const pickFor = async (tip) => selectValidCheckpoint(tower, { mission, recordedTip: tip })
  /** @type {any} */
  let environment = SPAWN_ENVIRONMENT.recreated
  /** @type {any} */
  let decisionCheckpoint = null
  /** @type {any} */
  let reuseAnchor = null
  if (request.environment === 'reuse') {
    if (!reuse.valid) {
      const candidate = await pickFor(recordedTip)
      decisionCheckpoint = candidate.checkpoint
      const resumable = Boolean(decisionCheckpoint)
      const remedy = resumable
        ? `fix the recorded checkout or retry with tower_spawn({missionId:"${missionId}",context:"worker:${target.name}",environment:"recreate"}) to start from checkpoint ${decisionCheckpoint.id}, or use context:"fresh"; environment:"reuse" never falls back silently; no worker was started`
        : `repair the recorded checkout for ${target.name}, or record a checkpoint in the surviving checkout with tower_mission({id:"${missionId}",checkpoint:{}}) and retry environment:"recreate", or use context:"fresh"; environment:"reuse" never falls back silently; no worker was started`
      throw contextRefusal(
        `environment:"reuse" refused for ${target.name}: the recorded environment is not valid for in-place resume (${reuse.reasons.join('; ')})`,
        {
          reason: 'reuse-environment-invalid',
          resumable,
          remedy,
          details: { target: target.name, reasons: reuse.reasons, checkpointId: decisionCheckpoint?.id ?? null, reuseOf: priorAttempt?.attemptId ?? null },
        },
      )
    }
    environment = SPAWN_ENVIRONMENT.reused
    reuseAnchor = await pickFor(reuse.headTip)
  } else if (request.environment === 'recreate') {
    const candidate = await pickFor(recordedTip)
    if (!candidate.checkpoint) {
      throw contextRefusal(
        `environment:"recreate" refused for ${target.name}: no valid checkpoint is available (${noCheckpointDetail(candidate, recordedTip, priorAttempt)})`,
        {
          reason: 'no-valid-checkpoint',
          resumable: false,
          remedy: `record a checkpoint at the mission branch tip with tower_mission({id:"${missionId}",checkpoint:{note:"..."}}) while the committed work is retrievable, or start a replacement with context:"fresh"; the old child was never woken and no worker was started`,
          details: { target: target.name, recordedTip, skipped: candidate.skipped, reuseReasons: reuse.reasons, attempts: candidate.recordedTip ? 1 : 0 },
        },
      )
    }
    decisionCheckpoint = candidate.checkpoint
    environment = SPAWN_ENVIRONMENT.recreated
  } else if (reuse.valid) {
    environment = SPAWN_ENVIRONMENT.reused
    reuseAnchor = await pickFor(reuse.headTip)
  } else {
    const candidate = await pickFor(recordedTip)
    if (!candidate.checkpoint) {
      throw contextRefusal(
        `context:"worker:${target.name}" cannot reuse the environment (${reuse.reasons.join('; ')}) and cannot recreate it: no valid checkpoint is available (${noCheckpointDetail(candidate, recordedTip, priorAttempt)})`,
        {
          reason: 'no-valid-checkpoint',
          resumable: false,
          remedy: `record a checkpoint at the mission branch tip with tower_mission({id:"${missionId}",checkpoint:{note:"..."}}) while committed work is retrievable, or start a replacement with context:"fresh"; the old child was never woken and no worker was started`,
          details: { target: target.name, recordedTip, skipped: candidate.skipped, reuseReasons: reuse.reasons },
        },
      )
    }
    decisionCheckpoint = candidate.checkpoint
    environment = SPAWN_ENVIRONMENT.recreated
  }

  if (environment === SPAWN_ENVIRONMENT.reused) {
    const requestedName = typeof args.name === 'string' ? args.name.trim() : ''
    if (requestedName.length > 0 && requestedName !== target.name) {
      throw contextRefusal(
        `in-place reuse keeps the target roster name "${target.name}", but name:"${requestedName}" was requested; use environment:"recreate" with a free name for a new worker row`,
        {
          code: 'invalid-argument',
          reason: 'reuse-name-mismatch',
          resumable: true,
          remedy: `omit name or pass name:"${target.name}" for in-place reuse, or use environment:"recreate" with a free name; no message was sent and no worker was started`,
          details: { target: target.name, requestedName },
        },
      )
    }
    const worktree = mission.worktree
    const headTip = reuse.headTip
    const anchor = reuseAnchor?.checkpoint ?? null
    const rangeFrom = anchor?.tip ?? priorAttempt?.startTip ?? priorAttempt?.lastTip ?? recordedTip
    const diffStat = rangeFrom && headTip ? await readDiffStat(tower, rangeFrom, headTip) : ''
    const dirtyCount = await readDirtyCount(tower, worktree.path)
    const resumeSection = buildResumeSection({
      mode: 'reuse',
      mission,
      targetName: target.name,
      contextLabel: request.contextLabel,
      priorAttempt,
      priorRow: target,
      checkpoint: anchor,
      recordedTip,
      headTip,
      branch: worktree.branch,
      worktreePath: worktree.path,
      diffStat,
      diffRange: rangeFrom && headTip && isFullSha(rangeFrom) ? { from: rangeFrom, to: headTip } : null,
      dirtyCount,
      completionReport: typeof mission.completionReport?.report === 'string' ? mission.completionReport.report : null,
    })
    // Keep the message itself bounded; the section builder already caps the addition.
    const briefing = resumeSection.length > RESUME_BRIEFING_MAX_CHARS ? resumeSection.slice(0, RESUME_BRIEFING_MAX_CHARS) : resumeSection
    assertLive('activate')
    // Claim: write the new attempt and short-lived resumeClaim BEFORE one send.
    // Concurrent calls see the open attempt or the used token and cannot send twice.
    const claimed = await tower.withStateLock(async (_paths, held) => {
      const current = await tower.load()
      // #453: warm resume registers a new manual-owned plan attempt; reload
      // and reopen a closed cycle's archived authority under this lock first.
      await restoreClosedPlanAuthorityForNodes(tower, current, { now: Date.now() }, missionId)
      if (request.requestId) {
        const existing = findAttemptByRequestId(current, request.requestId)
        if (existing) {
          throw duplicateAttemptTokenError(existing, { requestId: request.requestId, missionId, rosterName: target.name, environment, context: request.contextLabel })
        }
      }
      const row = (current.roster ?? []).find((entry) => entry?.name === target.name && entry?.missionId === missionId)
      if (!row || row.agentId !== target.agentId || !ROSTER_INACTIVE_STATES.includes(row.state)) {
        throw contextRefusal(`roster row "${target.name}" changed before the resume could be claimed; inspect tower_inspect view:"roster" and retry`, {
          reason: 'resume-claim-stale',
          resumable: true,
          remedy: `inspect tower_inspect view:"roster" for ${target.name}; no message was sent and no worker was started`,
          details: { target: target.name },
        })
      }
      if (openAttemptsForRoster(current, missionId, row.name).length > 0) {
        throw contextRefusal(`roster row "${target.name}" already has an open attempt; refusing a second resume claim`, {
          reason: 'previous-attempt-open',
          resumable: true,
          remedy: `wait for the open attempt to settle, then retry; no message was sent and no worker was started`,
          details: { target: target.name },
        })
      }
      const otherLive = (current.roster ?? []).some(
        (entry) =>
          entry.missionId === missionId &&
          entry.name !== row.name &&
          isWorkerRole(entry.role) &&
          !ROSTER_INACTIVE_STATES.includes(entry.state),
      )
      if (otherLive) {
        throw contextRefusal(`mission ${missionId} has another live worker; one live worker per mission still holds`, {
          reason: 'mission-has-live-worker',
          resumable: true,
          remedy: `stop or wait for the other worker, then retry; no message was sent and no worker was started`,
          details: { target: target.name },
        })
      }
      const claimNow = Date.now()
      const prior = latestAttemptForRoster(current, missionId, row.name, row.agentId) ?? priorAttempt
      const attempt = beginAttemptInState(
        current,
        {
          missionId,
          rosterName: row.name,
          agentId: String(row.agentId),
          lastEvent: 'in-place resume requested',
          environment,
          context: request.contextLabel,
          requestId: request.requestId,
          checkpointId: anchor?.id ?? null,
          resumeOf: prior?.attemptId ?? null,
          priorCause: prior?.cause ?? row.failureReason ?? row.outcome ?? null,
          priorResumable: typeof prior?.resumable === 'boolean' ? prior.resumable : null,
          startTip: headTip,
          lastTip: headTip,
        },
        claimNow,
      )
      // #446: the warm new turn is registered as a fresh manual-owned plan
      // attempt in this same state transaction, before sendMessage.
      const planAttempt = appendManualPlanAttempt(current, {
        missionId,
        role,
        actor: actor ?? { name: 'tower', role: 'tower' },
        ref: request.requestId ?? attempt.attemptId,
        at: claimNow,
        source: 'warm-resume',
        rosterName: row.name,
        agentId: String(row.agentId),
        operationalAttemptId: attempt.attemptId,
        requestToken: request.requestId ?? attempt.attemptId,
        config,
        ...(typeof args.reason === 'string' ? { reason: args.reason } : {}),
      })
      if (planAttempt) {
        attempt.planAttemptId = planAttempt.attemptId
        row.planAttemptId = planAttempt.attemptId
      }
      row.resumeClaim = { attemptId: attempt.attemptId, at: claimNow }
      // #274: persist the expected parent common dir on legacy/resumed rows
      // too, so every live child has the child-side identity assertion.
      if (!(typeof row.expectedCommonDir === 'string' && row.expectedCommonDir.length > 0)) {
        row.expectedCommonDir = tower.commonDir
      }
      current.revision += 1
      current.updatedAt = claimNow
      validateState(current, tower.paths.state)
      await tower.writeState(current, held)
      await tower.appendActivity({
        at: claimNow,
        type: 'spawn',
        missionId,
        text: `attempt ${attempt.attemptId} started: ${row.name} (environment reused, in-place resume requested)`,
      })
      return { attempt, priorAttempt: prior }
    })
    const attempt = claimed.attempt
    const sendSignal = activationSignalFor(exec, signal)
    let messageId = null
    try {
      const sent = await subagents.sendMessage(exec.agent, String(target.agentId), [{ type: 'text', text: briefing }], { signal: sendSignal })
      messageId = sent === undefined || sent === null ? null : String(sent)
    } catch (error) {
      const cause = deathCauseForError(error)
      const retryCheckpoint = anchor ?? reuseAnchor?.checkpoint ?? null
      const resumable = Boolean(retryCheckpoint)
      const remedy = resumable
        ? `the message was not delivered; ${target.name} is recorded failed and attempt ${attempt.attemptId} closed. Retry with tower_spawn({missionId:"${missionId}",context:"worker:${target.name}",environment:"recreate"}) to start from checkpoint ${retryCheckpoint.id}, or use context:"fresh" while the provider recovers`
        : `the message was not delivered; ${target.name} is recorded failed and attempt ${attempt.attemptId} closed. Inspect the row/checkout, record a checkpoint if the surviving work is committed, then retry with environment:"recreate" or use context:"fresh"`
      await failReuseClaim(tower, {
        missionId,
        name: target.name,
        attemptId: attempt.attemptId,
        cause,
        detail: `in-place resume message was not delivered: ${String(error?.message ?? error).slice(0, 400)}`,
        resumable,
        remedy,
      }).catch(() => {})
      throw contextRefusal(
        `tower_spawn could not resume ${target.name} in place: the resume message was not delivered (${String(error?.message ?? error).slice(0, 240)})`,
        {
          code: isNotResumable(error) ? 'agent-not-resumable' : 'invalid-transition',
          reason: isNotResumable(error) ? 'not-resumable' : 'resume-delivery-failed',
          resumable,
          remedy,
          details: { target: target.name, agentId: String(target.agentId), attemptId: attempt.attemptId, cause },
        },
      )
    }
    const confirmed = await tower.withStateLock(async (_paths, held) => {
      const current = await tower.load()
      // #453: opening the resumed turn may link the active plan attempt's
      // runtime refs; reload/reopen closed archived authority before that write.
      await restoreClosedPlanAuthorityForNodes(tower, current, { now: Date.now() }, missionId)
      const missionNow = current.missions.find((entry) => entry.id === missionId)
      const row = (current.roster ?? []).find((entry) => entry?.name === target.name && entry?.missionId === missionId)
      const attemptNow = findAttempt(current, { attemptId: attempt.attemptId })
      if (!missionNow || !row || !attemptNow || row.resumeClaim?.attemptId !== attempt.attemptId || row.agentId !== target.agentId || attemptNow.state !== ATTEMPT_STATE.started) {
        throw new TowerToolError(
          'invalid-transition',
          `the resume message was delivered${messageId ? ` (${messageId})` : ''}, but the roster row or attempt changed before it could be recorded as active; inspect tower_inspect view:"roster" agent:"${target.name}" before retrying`,
          {
            nextAction: `inspect ${target.name} with tower_inspect; do not retry the same attemptId`,
            details: { delivered: true, target: target.name, agentId: String(target.agentId), attemptId: attempt.attemptId, messageId },
          },
        )
      }
      const doneAt = Date.now()
      const previousOutcome = row.outcome ?? row.failureReason ?? null
      const previousState = row.state
      row.previousOutcome = previousOutcome
      row.previousState = previousState
      if (row.outcomeAt !== undefined) row.previousOutcomeAt = row.outcomeAt
      if (row.failureReason !== undefined) row.previousFailureReason = row.failureReason
      row.previousAttemptId = attemptNow.resumeOf ?? null
      if (typeof attemptNow.priorResumable === 'boolean') row.previousResumable = attemptNow.priorResumable
      if (typeof attemptNow.priorCause === 'string') row.priorCause = attemptNow.priorCause
      row.previousRosterState = previousState
      delete row.outcome
      delete row.outcomeAt
      delete row.failureReason
      delete row.resumeClaim
      delete row.retiredAt
      delete row.missingSince
      delete row.absentObservations
      delete row.absentSince
      delete row.stale
      delete row.staleAt
      delete row.residue
      delete row.reservationId
      delete row.edits
      delete row.commits
      delete row.lastWriteAt
      delete row.lastEventAt
      delete row.stalled
      delete row.stalledAt
      delete row.progressUnknown
      row.progressBase = null
      setRosterState(row, ROSTER_STATE.active, 'spawnWithWorkerContext (resume in place)')
      row.spawnedAt = doneAt
      row.wokeAt = doneAt
      row.wokeFrom = previousState
      row.resumedAt = doneAt
      row.environment = environment
      row.context = request.contextLabel
      // #264 Phase 2: an in-place worker:<name> resume is the latest activation
      // of this row and carries no Tower-authored summary; its provenance stays
      // on the earlier tower attempt (and token index), not on the live row.
      delete row.summarySource
      delete row.summaryChars
      row.checkpointId = anchor?.id ?? null
      row.resumeOf = attemptNow.resumeOf ?? null
      row.lastAttemptId = attemptNow.attemptId
      const reservationId = globalThis.crypto.randomUUID()
      row.reservationId = reservationId
      const generation = (missionNow.ownerGeneration ?? 0) + 1
      missionNow.ownerGeneration = generation
      row.generation = generation
      missionNow.owner = row.name
      if (missionNow.status === 'planned') missionNow.status = 'active'
      openTurnInState(
        current,
        {
          missionId,
          agentId: row.agentId,
          rosterName: row.name,
          reason: 'wake',
          tip: headTip,
          promptedBy: messageId,
        },
        doneAt,
      )
      const cleared = resolveBlockers(missionNow, (blocker) => blocker.startsWith('worker-died:'), doneAt)
      attemptNow.lastEvent = 'child resumed in place'
      if (!isFullSha(attemptNow.startTip)) attemptNow.startTip = headTip
      current.revision += 1
      row.revision = current.revision
      missionNow.revision = current.revision
      current.updatedAt = doneAt
      validateState(current, tower.paths.state)
      await tower.writeState(current, held)
      registerSpawnReservation(tower, { missionId, name: row.name }, reservationId)
      await tower.appendActivity({
        at: doneAt,
        type: 'spawn',
        missionId,
        text: `resumed ${row.name} in place (${row.agentId}) on attempt ${attemptNow.attemptId} (environment reused, checkpoint ${anchor?.id ?? 'none'}, previous outcome: ${previousOutcome ?? 'none'})`,
      })
      if (cleared) {
        await tower.appendActivity({
          at: doneAt,
          type: 'mission',
          missionId,
          text: `worker-died cleared: ${row.name} resumed (${row.agentId}) recorded`,
        })
      }
      return { entry: row, attempt: attemptNow }
    })
    const entry = confirmed.entry
    const modelWarning = warmResumeModelWarning(routingPlan, entry)
    const report = {
      name: entry.name,
      agentId: String(entry.agentId),
      role,
      missionId,
      preset,
      provider,
      maxDepth,
      // ADR 0027: an in-place resume wakes the same child in the same session;
      // it never switches models, so it reports the prior recorded assignment
      // truthfully (unknown for legacy rows) and sends no new agentOptions.
      modelAssignment: modelAssignmentView(entry.modelAssignment),
      ...(modelWarning ? { modelWarning } : {}),
      worktree: worktree ? { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit } : null,
      nodeModulesLink: worktree?.nodeModulesLink ?? null,
      sandbox: null,
      review: null,
      provisioning: 'branch-worktree',
      created: false,
      briefingChars: briefing.length,
      takeover: false,
      rosterEntry: entry,
      planAttemptId: confirmed.attempt.planAttemptId ?? null,
      attemptId: confirmed.attempt.attemptId,
      environment,
      context: request.contextLabel,
      checkpointId: anchor?.id ?? null,
      requestId: request.requestId ?? null,
      resumeOf: confirmed.attempt.resumeOf ?? null,
      priorCause: confirmed.attempt.priorCause ?? null,
      priorResumable: confirmed.attempt.priorResumable ?? null,
      previousOutcome: entry.previousOutcome ?? null,
      resumed: true,
      messageId,
    }
    return {
      report,
      activation: { childId: report.agentId, messageId, result: null },
      recordOutcome: null,
      resumed: true,
    }
  }

  // ---- Recreated environment: fresh worker in a NEW checkout at the checkpoint tip.
  const checkpoint = decisionCheckpoint
  const before = await tower.load()
  const rosterNow = before.roster ?? []
  const name = resolveRecreatedName({ target: target.name, requested: args.name, roster: rosterNow })
  assertLive('provision')
  reach('provision')
  const newWorktree = await createRecreatedWorktree(tower, { mission, baseTip: checkpoint.tip, args })
  const missionWithNew = { ...mission, worktree: newWorktree, baseCommit: checkpoint.tip }
  const previousOutcome = target.outcome ?? target.failureReason ?? null
  const priorCause = priorAttempt?.cause ?? target.failureReason ?? null
  const diffStat = typeof recordedTip === 'string' && isFullSha(recordedTip) ? await readDiffStat(tower, checkpoint.tip, recordedTip) : ''
  let briefing = ''
  try {
    const baseBriefing = buildSpawnBriefing({
      role,
      towerRoot: tower.root,
      context: /** @type {any} */ ({ ...context, mission: missionWithNew }),
      worktree: newWorktree,
      review: null,
      instructions: args.instructions,
    })
    const resumeSection = buildResumeSection({
      mode: 'recreate',
      mission: missionWithNew,
      targetName: target.name,
      contextLabel: request.contextLabel,
      priorAttempt,
      priorRow: target,
      checkpoint,
      recordedTip,
      headTip: checkpoint.tip,
      branch: newWorktree.branch,
      worktreePath: newWorktree.path,
      diffStat,
      diffRange: recordedTip ? { from: checkpoint.tip, to: recordedTip } : null,
      dirtyCount: null,
      completionReport: typeof mission.completionReport?.report === 'string' ? mission.completionReport.report : null,
    })
    briefing = `${baseBriefing}\n\n${resumeSection}`
    if (runMissionDiscovery && isSpawnAdmission && roleSpawnDiscovery(role, shape) && isSpawnAdmission(config.tests?.admission)) {
      reach('discovery')
      const discovery = await runMissionDiscovery(tower, missionWithNew, { signal, tool: 'tower_spawn' })
      if (discovery.configured && discovery.receipt.ok !== true) {
        throw new TowerToolError('tests-failed', `test admission failed for ${missionWithNew.id}: ${discovery.receipt.error}; no child was started`)
      }
    }
    const result = await activateAndRecordSpawn({
      tower,
      subagents,
      provider,
      preset,
      name,
      exec,
      briefing,
      cwd: newWorktree.path,
      branch: newWorktree.branch,
      review: null,
      mission: missionWithNew,
      role,
      config,
      routingPlan,
      readModelPolicy,
      takeover: false,
      worktree: newWorktree,
      sandbox: null,
      provisioning: 'branch-worktree',
      created: true,
      actor: actor ?? { name: 'tower', role: 'tower' },
      ownershipReason: typeof args.reason === 'string' ? args.reason : null,
      placement: {
        created: true,
        worktree: newWorktree,
        worktreeCreated: true,
        worktreeCreatedAt: newWorktree.createdAt,
        provisioning: 'branch-worktree',
        sandbox: null,
      },
      signal,
      reach,
      assertLive,
      markStarted,
      recordSpawnSuccess,
      recordSpawnThrottle,
      attemptFields: {
        requestId: request.requestId,
        context: request.contextLabel,
        environment,
        checkpointId: checkpoint.id,
        resumeOf: priorAttempt?.attemptId ?? null,
        priorCause,
        priorResumable: typeof priorAttempt?.resumable === 'boolean' ? priorAttempt.resumable : null,
      },
      worktreeOverride: newWorktree,
      onAbort: async () => {
        await cleanupUnrecordedRecreated(tower, { missionId, worktree: newWorktree })
      },
    })
    const createdReport = /** @type {any} */ (result.report)
    createdReport.environment = environment
    createdReport.context = request.contextLabel
    createdReport.checkpointId = checkpoint.id
    createdReport.resumeOf = priorAttempt?.attemptId ?? null
    createdReport.priorCause = priorCause
    createdReport.priorResumable = typeof priorAttempt?.resumable === 'boolean' ? priorAttempt.resumable : null
    createdReport.previousOutcome = previousOutcome
    createdReport.recreated = true
    createdReport.resumed = false
    createdReport.replacedRosterName = target.name
    return result
  } catch (error) {
    // If failure happened before activateAndRecordSpawn could own rollback
    // (briefing/discovery), or onAbort could not run, remove the unrecorded checkout.
    await cleanupUnrecordedRecreated(tower, { missionId, worktree: newWorktree })
    throw error
  }
}


/**
 * Close the attempt and fail the row when a claimed in-place resume message
 * could not be delivered, so no state claims an active worker. Replays the
 * classified failure cause/resumability in the attempt record and activity.
 * @param {any} tower
 * @param {{ missionId: string, name: string, attemptId: string, cause: string, detail: string, resumable: boolean, remedy: string, agentId?: string }} input
 */
async function failReuseClaim(tower, input) {
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const row = (state.roster ?? []).find((entry) => entry?.name === input.name && entry?.missionId === input.missionId)
    const attempt = findAttempt(state, { attemptId: input.attemptId })
    const now = Date.now()
    // #453: ending the resume attempt may settle its linked durable plan
    // attempt; reload/reopen a closed cycle's archived authority first, but only
    // for a retained plan node or a real durable planAttemptId (R499: a generic
    // operational requestId from a non-plan resume is not a plan link).
    await restoreClosedPlanAuthorityForNodes(tower, state, { now }, input.missionId)
    if (state.plan?.cycle?.status === 'closed' && typeof attempt?.planAttemptId === 'string' && attempt.planAttemptId.length > 0) {
      await restoreClosedPlanAuthority(tower, state, { now })
    }
    if (row) {
      delete row.resumeClaim
      applySpawnOutcome(row, { state: 'failed', detail: input.detail }, now)
    }
    let ended = null
    if (attempt && attempt.state === ATTEMPT_STATE.started) {
      const cause = input.cause === DEATH_CAUSE.report || !input.cause ? DEATH_CAUSE.crash : input.cause
      ended = endAttemptInState(
        state,
        attempt,
        {
          cause,
          detail: input.detail,
          message: input.detail,
          lastEvent: 'in-place resume delivery failed',
          resumable: input.resumable,
          remedy: input.remedy,
          agentId: input.agentId ?? row?.agentId ?? undefined,
        },
        now,
      )
    }
    const reconciled = ended ? reconcileMissionOnDeath(state, ended.attempt, now) : null
    state.revision += 1
    if (row) row.revision = state.revision
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    await tower.appendActivity({
      at: now,
      type: 'spawn',
      missionId: input.missionId,
      text: `${input.name} resume delivery failed: attempt ${input.attemptId} closed (${ended?.attempt?.cause ?? input.cause}); resumable ${input.resumable ? 'yes' : 'no'}`,
    })
    if (reconciled) {
      await tower.appendActivity({ at: now, type: 'spawn', missionId: input.missionId, text: reconciled.text })
    }
    return { row: row ?? null, attempt: ended?.attempt ?? attempt ?? null }
  })
}
