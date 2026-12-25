// tower_mode read/write handler bodies (W5-A, #163 Phase 4).
//
// The two tools are registered directly by the Host entry (not through
// `define()`), so their definitions and their authorize-first call stay in
// `index.js`: the authorization matrix test and the docs surface scan read the
// composition entry. This module owns only the post-authorization bodies, which
// keeps index.js as Cordis apply/effect glue. No schema, output field, or error
// shape changed.
import { runtimeConfig } from './config.js'
import { TowerToolError } from '../domain/errors.js'
import { readOwnership, performTakeover } from './ownership.js'
import { takeoverQuestionDetail } from '../app/ownership.js'
import { assertRuntimePreconditions } from './presets.js'
import { storePath } from './modeStore.js'
import { currentHmrBridge } from './capability-registry.js'
import {
  agentKey,
  deniedToolNames,
  enterMode,
  exitMode,
  modeOn,
  modeState,
  modeStoreView,
  openTowerFor,
  planModeState,
  resolveEntryWorkspace,
} from './mode-state.js'
import { ralphLoopSnapshot, ralphPolicy } from './ralph-stance.js'
import { recordRalphRelease } from './ralph-release.js'
import { assertModeEntryIdentity } from './mode-identity.js'
import { recordQuestionAnswer } from './human-answer-events.js'
import { runtimeState } from './tool-runtime.js'

const OWNERSHIP_QUESTION_ID = 'tower-ownership'
const TRANSFER_OPTION = 'Transfer ownership'

/** Body of `tower_mode`; the caller has already authorized the call. */
export async function runTowerMode(ctx, exec, { config, allowAgentControl, workspace, pluginVersion }) {
  const key = agentKey(exec.agent)
  const entry = key ? modeState.get(key) : undefined
  return {
    mode: entry && entry.on === true ? 'on' : key ? 'off' : 'unknown',
    agentId: key,
    allowAgentControl,
    lastChange: entry?.lastChange ?? null,
    lastDisclosure: entry?.lastDisclosure ?? null,
    pausedGoal: entry?.pausedGoal ?? null,
    releasedTeam: entry?.releasedTeam ?? null,
    deniedWhileActive: deniedToolNames(),
    persistedAt: storePath(config.mode.storePath || undefined),
    modeStore: modeStoreView(),
    pluginVersion,
    hotReload: (() => {
      // #121/#122: the tower-hmr component row owns the bridge. When the
      // row is off the capability is reported, never silently absent.
      const bridge = currentHmrBridge()
      return bridge ? bridge.status() : { available: false, disabled: true, component: 'tower-hmr' }
    })(),
    planMode: (() => {
      const state = planModeState(ctx, exec.agent)
      return { available: state.available, active: state.active, pending: state.pending }
    })(),
    ralph: (() => {
      // #162: the live-loop facts the entry policy acted on, scoped to this
      // session's workspace when it is known.
      const snapshot = ralphLoopSnapshot(entry?.workspace ?? null)
      return {
        policy: ralphPolicy(),
        runs: snapshot.runs,
        rounds: snapshot.rounds.length,
        liveRounds: snapshot.liveRounds,
        detail: snapshot.detail,
      }
    })(),
    baseBranch: entry?.baseBranch ?? null,
    ...(entry?.on === true && typeof entry.identityNotice === 'string' ? { notice: entry.identityNotice } : {}),
    workspaceLock: entry
      ? await workspace.status(entry, key)
      : { enabled: config.mode.workspaceLock === true, held: false },
  }
}

/** Body of `tower_mode` writes; the caller has already authorized the call. */
export async function runTowerControl(ctx, args, exec, { config }) {
  const key = agentKey(exec.agent)
  if (!key) return { ok: false, mode: 'unknown', error: 'tower_mode requires a live calling agent' }
  if (typeof args.reason !== 'string' || args.reason.trim().length === 0) {
    throw new TowerToolError('invalid-argument', 'tower_mode requires a non-empty reason for a mode change')
  }
  const reason = args.reason.trim()
  const action = args.active === true ? 'enter' : args.active === false ? 'exit' : 'takeover'
  if (action === 'takeover') {
    const identity = await assertModeEntryIdentity(exec.agent, {
      boundCommonDir: modeState.get(key)?.lock?.commonDir ?? null,
    })
    const authorization = typeof args.authorization === 'string' ? args.authorization.trim() : ''
    if (!authorization) {
      throw new TowerToolError(
        'invalid-argument',
        'tower_mode active "takeover" requires authorization: the audit reference for the transfer (ticket, approval id, or decision link)',
      )
    }
    if (!modeOn(key)) {
      throw new TowerToolError('invalid-transition', 'takeover requires this session to be in Tower mode; run /tower on first')
    }
    const tower = await openTowerFor(exec.agent)
    // R451/F340-3 (#408): openTowerFor uses a direct Tower.open; attach the
    // cleanup runtime passively so performTakeover's durable state commit reaches
    // the commit hook. Nothing is armed for reads, blockers, declined/cancelled
    // approval or an already-owner result.
    try { runtimeState.cleanupRuntime?.attachPassive?.(tower) } catch { /* scheduling is advisory */ }
    const facts = await readOwnership(tower, { caller: key })
    if (facts.snapshot.sameOwner) {
      return {
        ok: true,
        action: 'takeover',
        approved: true,
        transferred: false,
        alreadyOwner: true,
        owner: key,
        previousOwner: null,
        unreadMessages: facts.snapshot.unreadMessages,
        reason,
        ...(typeof identity.notice === 'string' ? { notice: identity.notice } : {}),
        mode: 'on',
      }
    }
    const blocker = facts.snapshot.blockers[0]
    if (blocker) throw new TowerToolError(blocker.code, blocker.detail)
    const questions = ctx.get('userQuestions')
    if (!questions || typeof questions.ask !== 'function') {
      throw new TowerToolError(
        'approval-unavailable',
        'ownership transfer needs the DSH userQuestions service, which this profile does not expose',
      )
    }
    let answer
    try {
      answer = await questions.ask({
        agent: exec.agent,
        signal: exec.signal,
        questions: [
          {
            id: OWNERSHIP_QUESTION_ID,
            header: 'Tower ownership',
            question: 'Transfer Tower ownership to this session?',
            detail: takeoverQuestionDetail(facts.snapshot, reason),
            options: [
              { label: TRANSFER_OPTION, description: 'Make this session the Tower owner; history and unread messages are kept.' },
              { label: 'Keep current owner', description: 'Leave ownership unchanged.' },
            ],
          },
        ],
      })
    } catch (error) {
      const code = error?.cause?.code ?? error?.code
      if (code === 'ASK_CANCELLED') {
        exec.concludeTurn?.()
        return { ok: true, action: 'takeover', approved: false, cancelled: true, reason, mode: 'on' }
      }
      throw error
    }
    const list = Array.isArray(answer?.answers) ? answer.answers : Array.isArray(answer) ? answer : []
    const choice = list.find((item) => item?.id === OWNERSHIP_QUESTION_ID)
    const selected = Array.isArray(choice?.selected) ? choice.selected : []
    const approved = selected.length === 1 && selected[0] === TRANSFER_OPTION && !choice?.custom
    if (!approved) {
      return { ok: true, action: 'takeover', approved: false, transferred: false, reason, mode: 'on', selected }
    }
    const result = await performTakeover(tower, { caller: key, reason, authorization })
    // A real successful transfer may arm at most the one initial cleanup round
    // (the durable commit hook already scheduled it; armInitial coalesces and
    // is idempotent). Declined/cancelled/already-owner paths never reach here.
    if (result.transferred === true) {
      try { runtimeState.cleanupRuntime?.armInitial?.(tower) } catch { /* scheduling is advisory */ }
    }
    // ADR 0025 human.answer: after the transfer records this asking session as
    // towerAgentId, record the approval addressed to it. A declined transfer
    // leaves the asking non-owner session unrecorded in Tower state, so there
    // is no valid questioner recipient to address; declines and cancellations
    // therefore create no durable human.answer. This never changes the result.
    await recordQuestionAnswer(ctx, tower, exec, {
      questionId: OWNERSHIP_QUESTION_ID,
      answer: TRANSFER_OPTION,
      binding: `${key}\u0000${String(result.previousOwner ?? '')}`,
      at: Date.now(),
    })
    return {
      ...result,
      ok: true,
      action: 'takeover',
      approved: true,
      changedBy: 'agent',
      reason,
      authorization,
      ...(typeof identity.notice === 'string' ? { notice: identity.notice } : {}),
      mode: modeOn(key) ? 'on' : 'off',
    }
  }
  if (action === 'enter' && !modeOn(key)) {
    await assertRuntimePreconditions(ctx, config)
  }
  const entryWorkspace = action === 'enter' && !modeOn(key) ? await resolveEntryWorkspace(exec.agent) : undefined
  const outcome =
    action === 'enter'
      ? await (async () => {
          if (!modeOn(key) && runtimeConfig().mode.requireHumanAckOnFirstEntry === true && !modeState.get(key)?.humanAckAt) {
            throw new TowerToolError('not-authorized', 'this profile requires a human acknowledgement; run /tower ack first')
          }
          return await enterMode(ctx, key, exec.agent, 'agent', reason, { workspace: entryWorkspace })
        })()
      : await exitMode(key, 'agent', reason)
  // D2: what Tower released is recorded in the repository's activity log; the
  // record is best-effort and never fails the mode change.
  if (action === 'enter' && outcome.ralphReleased) await recordRalphRelease(exec.agent, outcome.ralphReleased)
  const persisted = outcome.persisted !== false
  return {
    ok: persisted,
    action,
    mode: modeOn(key) ? 'on' : 'off',
    changed: outcome.changed ?? (action === 'enter' ? !outcome.wasOn : outcome.wasOn),
    changedBy: 'agent',
    reason,
    ...(typeof outcome.notice === 'string' ? { notice: outcome.notice } : {}),
    pausedGoal: outcome.pausedGoal ?? null,
    releasedTeam: outcome.releasedTeam ?? null,
    goalNote: outcome.goalNote ?? null,
    teamNote: outcome.teamNote ?? null,
    ralphReleased: outcome.ralphReleased ?? null,
    persisted,
    ...(persisted
      ? {}
      : {
          error: outcome.error?.message ?? outcome.persistError ?? 'the mode store could not be saved',
          ...(outcome.error?.code ? { errorCode: outcome.error.code } : {}),
        }),
  }
}
