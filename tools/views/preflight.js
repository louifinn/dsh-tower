// tower_inspect view: preflight — read-only merge gate digest.
import { CHECK_RESOLUTION, UNVERIFIED_CHECK_WARNING, checkResolutions, resolutionPlan } from '../../domain/gate.js'
import { PreflightInput } from '../../domain/contracts/tool-inputs/index.js'
import { RED_PROOF_WARNING } from '../../domain/evidence-red.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'

/**
 * #301: the Host kills a tool call at 120000ms (the 60000ms state-lock budget
 * plus the declared slack). The preflight view reads the parent catalog, the
 * merge gate, the state snapshot and the resolution plan, and the catalog read
 * alone can spend 64 parents x 20000ms. Give the view its own budget below the
 * Host limit: when it expires, answer with what finished and name what did not,
 * instead of dying with no result at all.
 */
export const PREFLIGHT_BUDGET_MS = 60000

/**
 * #339: once the activity observation has spent or timed out the 60000ms
 * budget, preflight still resolves the deterministic gate (and the state/plan
 * it can afford). That work gets its own bounded grace, which together with
 * the budget stays inside tower_inspect's declared 90000ms limit. It never
 * upgrades the answer to complete: the activity phase stays unfinished.
 */
export const PREFLIGHT_VERDICT_GRACE_MS = 15000

const PHASE_ORDER = Object.freeze(['activity', 'gate', 'state', 'plan'])

/** Human names for the hint; `phase` and `unfinished` keep the machine names. */
const PHASE_LABEL = Object.freeze({
  activity: 'the activity read',
  gate: 'the merge gate',
  state: 'the state snapshot',
  plan: 'the resolution plan',
})

const TIMED_OUT = Symbol('preflight budget expired')

/**
 * @param {any} deps `now` is a test seam; production reads Date.now.
 * @returns {{ startedAt: number, elapsed: () => number, remaining: () => number, expired: () => boolean }}
 */
function preflightClock(deps, budgetMs = PREFLIGHT_BUDGET_MS) {
  const now = typeof deps?.now === 'function' ? deps.now : Date.now
  const startedAt = now()
  const deadlineAt = startedAt + budgetMs
  return {
    startedAt,
    elapsed: () => Math.max(0, now() - startedAt),
    remaining: () => deadlineAt - now(),
    expired: () => now() >= deadlineAt,
  }
}

/**
 * Race one phase against the remaining budget. A timeout resolves to the
 * sentinel and runs `onTimeout` (the catalog read is aborted so it stops too);
 * a real rejection still propagates, so a broken state file keeps its error.
 * @param {{ remaining: () => number }} clock
 * @param {() => Promise<any>} work
 * @param {() => void} [onTimeout]
 */
async function racePhase(clock, work, onTimeout) {
  const pending = Promise.resolve().then(work)
  // The loser of the race is not awaited: keep a late rejection from becoming
  // an unhandled rejection once the budget already decided the answer.
  pending.catch(() => {})
  /** @type {any} */
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(1, clock.remaining()))
    if (typeof timer?.unref === 'function') timer.unref()
  })
  try {
    const outcome = await Promise.race([pending, timeout])
    if (outcome === TIMED_OUT) {
      onTimeout?.()
      return { timedOut: true, value: undefined }
    }
    return { timedOut: false, value: outcome }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The checks that never started because `phase` spent the budget.
 * @param {string} phase
 * @param {boolean} ranPlan
 */
function checksAfter(phase, ranPlan) {
  return PHASE_ORDER.slice(PHASE_ORDER.indexOf(phase) + 1)
    .filter((check) => check !== 'plan' || ranPlan)
    .map((check) => ({
      check,
      reason: `not started: the ${PREFLIGHT_BUDGET_MS}ms budget was spent by ${PHASE_LABEL[phase]}`,
    }))
}

/**
 * The checks that did not finish, including the phase that ran out of budget.
 * @param {string} phase
 * @param {boolean} ranPlan
 */
function unfinishedChecks(phase, ranPlan) {
  return [
    { check: phase, reason: `did not finish inside the ${PREFLIGHT_BUDGET_MS}ms preflight budget` },
    ...checksAfter(phase, ranPlan),
  ]
}

/**
 * #339: checks that never started after the activity phase was left unfinished.
 * @param {string} phase
 * @param {boolean} ranPlan
 * @param {string} why
 */
function checksNotStarted(phase, ranPlan, why) {
  return checksAfter(phase, ranPlan).map((row) => ({ ...row, reason: `not started: ${why}` }))
}

/**
 * #339: liveness is a claim about the live catalog, so an incomplete activity
 * observation cannot make it. The warning keeps a partial result from looking
 * clean even when no live roster row produced a worker-status-unknown blocker.
 * @param {string} missionId
 * @param {Array<{ parent?: string }>} activityUnfinished
 */
function livenessWarning(missionId, activityUnfinished) {
  const parents = [
    ...new Set(
      (Array.isArray(activityUnfinished) ? activityUnfinished : [])
        .map((row) => row?.parent)
        .filter((parent) => typeof parent === 'string' && parent.length > 0),
    ),
  ]
  return {
    code: 'liveness-unproven',
    missionId,
    message: `liveness is unproven for ${missionId}: the activity catalog read did not finish, so no live worker row can be confirmed stopped`,
    ...(parents.length > 0 ? { parents } : {}),
  }
}

/**
 * #239: the parents a bounded catalog observation did not cover, as preflight
 * `unfinished` rows. A partially-read catalog must not be judged as if it were
 * complete, so the activity phase answers `partial` and names the parents.
 * @param {any} observed
 */
function observationUnfinished(observed) {
  return (Array.isArray(observed?.unfinished) ? observed.unfinished : []).map((item) => ({
    check: 'activity',
    parent: item.parent,
    reason: `the activity catalog for ${item.parent} was not read (${item.reason})`,
  }))
}

/** @param {any} gate */
function reviewOf(gate) {
  if (!gate?.review) return null
  return {
    round: gate.review.round,
    status: gate.review.status,
    mergeVerdict: gate.review.mergeVerdict,
    reviewer: gate.review.reviewer,
    reviewedCommit: gate.review.reviewedCommit,
  }
}

/**
 * #310: the merge gate is assembled in app/gate.js, which sees the mission but
 * not the tip it is read against, so its `checks-unverified` warning cannot bind
 * a recorded run to a commit. Preflight already holds both the state snapshot
 * and the branch tip, so it re-resolves every declared check against the tip and
 * replaces that warning. Only a loaded raw mission carries `checkRuns`; without
 * one (a timed-out state phase) the gate's own warnings stand.
 * @param {any} state
 * @param {string} missionId
 * @param {any} [gate]
 * @returns {{ checks: any[], warnings: any[] }}
 */
function tipBoundChecks(state, missionId, gate) {
  const missions = Array.isArray(state?.missions) ? state.missions : []
  const mission = missions.find((entry) => entry && entry.id === missionId)
  if (!mission) return { checks: [], warnings: gate?.warnings ?? [] }
  const checks = checkResolutions(mission, gate?.branchTip ?? null)
  // Drop the gate's unbound advisory rows and re-add them tip-bound below,
  // including the red-proof dimension (#342).
  const replaced = new Set([UNVERIFIED_CHECK_WARNING, RED_PROOF_WARNING.CLAIM, RED_PROOF_WARNING.INADMISSIBLE])
  const warnings = (gate?.warnings ?? []).filter((warning) => !replaced.has(warning?.code))
  for (const row of checks) {
    if (row.warning) {
      warnings.push({
        code: UNVERIFIED_CHECK_WARNING,
        missionId,
        check: row.name,
        message: row.warning,
        state: row.state,
        resolution: row.resolution,
        commit: row.commit,
      })
    }
    const red = /** @type {any} */ (row).redProof
    if (!red || !red.warning) continue
    warnings.push({
      code: red.code ?? RED_PROOF_WARNING.INADMISSIBLE,
      missionId,
      check: row.name,
      message: red.warning,
      state: red.state,
      resolution: `red proof ${red.state}`,
      ...(red.receiptId ? { redProofId: red.receiptId } : {}),
      ...(red.test ? { test: red.test } : {}),
      ...(red.reason ? { reason: red.reason } : {}),
    })
  }
  return { checks, warnings }
}

/**
 * #294: the aggregate gate reports what it saw. A complete preflight appends one
 * `gate.aggregate` activity row naming the tip it judged, the base it compared
 * against, and how many declared checks the tip corroborates. The row is
 * observability only: it gates nothing, and a store without a writer or a
 * refused append must leave the verdict exactly as it was.
 * @param {any} tower
 * @param {string} missionId
 * @param {any} [gate]
 * @param {{ checks?: any[] }} [bound]
 */
async function recordAggregateGate(tower, missionId, gate, bound) {
  if (!tower || typeof tower.appendActivity !== 'function') return
  const checks = Array.isArray(bound?.checks) ? bound.checks : []
  const corroborated = checks.filter((row) => row.state === CHECK_RESOLUTION.PASSED).length
  const tip = typeof gate?.branchTip === 'string' && gate.branchTip.length > 0 ? gate.branchTip : null
  const base = typeof gate?.baseTip === 'string' && gate.baseTip.length > 0 ? gate.baseTip : null
  try {
    await tower.appendActivity({
      at: Date.now(),
      type: 'gate.aggregate',
      missionId,
      ...(tip ? { tip } : {}),
      ...(base ? { base } : {}),
      ...(typeof gate?.ok === 'boolean' ? { ok: gate.ok } : {}),
      text: `${missionId} full gate at tip ${tip ?? '(none)'} against base ${base ?? '(none)'}: corroborated ${corroborated}/${checks.length} declared checks`,
    })
  } catch {
    // #294: the row is a report, not a gate; a failed log write never refuses.
  }
}

/**
 * A partial answer: the finished checks keep their real verdicts, the skipped
 * ones are named, and the status makes clear this is not a clean result.
 * @param {any} args
 * @param {string} phase
 * @param {{ check: string, reason: string }[]} unfinished
 * @param {number} elapsedMs
 * @param {any} [gate]
 * @param {any} [state]
 * @param {{ livenessUnproven?: boolean, warnings?: any[], plan?: any }} [options]
 */
function partialResult(args, phase, unfinished, elapsedMs, gate, state, options = {}) {
  const bound = tipBoundChecks(state, args.missionId, gate)
  const plan = options.plan ?? null
  const warnings = [...bound.warnings, ...(Array.isArray(options.warnings) ? options.warnings : [])]
  const hint =
    phase === 'plan'
      ? 're-run with plan:false to skip the resolution plan and return the gate verdict'
      : `retry when ${PHASE_LABEL[phase]} answers; plan:false skips only the resolution plan`
  return {
    ok: gate ? gate.ok : false,
    status: 'partial',
    partial: true,
    phase,
    ...(options.livenessUnproven ? { liveness: 'unproven' } : {}),
    blockers: plan ? plan.blockers : (gate?.blockers ?? []),
    order: plan?.order ?? [],
    cycle: plan?.cycle ?? null,
    warnings,
    checks: bound.checks,
    missionId: args.missionId,
    branchTip: gate?.branchTip ?? null,
    baseTip: gate?.baseTip ?? null,
    changedFiles: gate?.changedFiles ?? [],
    review: reviewOf(gate),
    ...(gate?.archived ? { archived: true } : {}),
    unfinished,
    hint: `${hint}; a partial result is not a clean verdict`,
    elapsedMs,
    deadlineMs: PREFLIGHT_BUDGET_MS,
  }
}

/**
 * @param {any} ctx
 * @param {any} args
 * @param {any} exec
 * @param {{ define: import('../../types/index.js').DefineTool, openTower: any, observeActivity: any, now?: () => number }} deps
 */
export async function runPreflightView(ctx, args, exec, deps) {
  const { observeActivity } = deps
  const ranPlan = args.plan !== false
  const clock = preflightClock(deps)
  const controller = new AbortController()
  /** @type {any} */
  let openedTower = null

  const activityOutcome = await racePhase(
    clock,
    async () => {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      openedTower = tower
      // #339: a preflight judges one mission. Read only the parent catalogs of
      // that mission's live roster rows (none when no row is live) instead of
      // every historical parent in the roster.
      const observed = await observeActivity(ctx, tower, { signal: controller.signal, missions: [args.missionId] })
      return { tower, ...observed }
    },
    () => controller.abort(),
  )

  const observedValue = activityOutcome.timedOut ? null : activityOutcome.value
  /** @type {any} */
  let tower = observedValue?.tower ?? openedTower
  const observedUnfinished = observationUnfinished(observedValue)
  const activityIncomplete = activityOutcome.timedOut || observedUnfinished.length > 0
  let activityUnfinished = activityOutcome.timedOut
    ? [{ check: 'activity', reason: `did not finish inside the ${PREFLIGHT_BUDGET_MS}ms preflight budget` }]
    : observedUnfinished
  // A complete observation that resolved only after the budget still spent the
  // activity phase's window; its evidence stays usable, but the answer is partial.
  if (!activityIncomplete && clock.expired()) {
    activityUnfinished = [{ check: 'activity', reason: `finished after the ${PREFLIGHT_BUDGET_MS}ms preflight budget` }]
  }
  const livenessUnproven = activityIncomplete
  const livenessWarnings = livenessUnproven ? [livenessWarning(args.missionId, activityUnfinished)] : []
  const degradedPhase = activityIncomplete || clock.expired() ? 'activity' : null
  const elapsedMs = () =>
    activityOutcome.timedOut ? Math.max(PREFLIGHT_BUDGET_MS, clock.elapsed()) : clock.elapsed()

  // #339: the activity observation is the only phase allowed to spend the whole
  // budget. When it is incomplete (timed out, or returned with parents it could
  // not read) or it consumed the budget, the deterministic gate and the
  // state/plan it can afford still run in a bounded grace inside tower_inspect's
  // declared 90000ms limit. The answer stays partial, never complete.
  let workClock = clock
  if (
    activityOutcome.timedOut ||
    clock.expired() ||
    (activityIncomplete && clock.remaining() < PREFLIGHT_VERDICT_GRACE_MS)
  ) {
    workClock = preflightClock(deps, PREFLIGHT_VERDICT_GRACE_MS)
  }

  // #339: a timed-out observation has no catalog evidence. An empty
  // parentStatus is not "clean": the merge gate treats every live roster row
  // whose parent is not proven ok as worker-status-unknown, so liveness stays
  // unproven instead of silently disappearing.
  const observation = observedValue ?? { activity: {}, parentStatus: {} }
  if (!tower) {
    const opened = await racePhase(workClock, () => deps.openTower(resolvedRepoRoot(args)))
    if (!opened.timedOut) tower = opened.value
  }

  let gate = null
  let gateFailed = false
  if (tower && typeof tower.evaluateGate === 'function') {
    const gateOutcome = await racePhase(workClock, () =>
      tower.evaluateGate({
        missionId: args.missionId,
        activity: observation.activity ?? {},
        parentStatus: observation.parentStatus ?? {},
        action: 'preflight',
      }),
    )
    if (gateOutcome.timedOut) gateFailed = true
    else gate = gateOutcome.value
  } else {
    gateFailed = true
  }

  if (gateFailed) {
    if (degradedPhase) {
      const unfinished = [
        ...activityUnfinished,
        { check: 'gate', reason: `did not finish inside the remaining preflight verdict window (${PREFLIGHT_VERDICT_GRACE_MS}ms grace at most)` },
        ...checksNotStarted('gate', ranPlan, 'the merge gate did not finish'),
      ]
      return partialResult(args, 'activity', unfinished, elapsedMs(), undefined, undefined, {
        livenessUnproven,
        warnings: livenessWarnings,
      })
    }
    return partialResult(args, 'gate', unfinishedChecks('gate', ranPlan), PREFLIGHT_BUDGET_MS)
  }

  if (!degradedPhase && clock.expired()) {
    return partialResult(args, 'gate', checksAfter('gate', ranPlan), clock.elapsed(), gate)
  }

  const stateOutcome =
    tower && typeof tower.load === 'function' && typeof tower.archiveIndex === 'function'
      ? await racePhase(workClock, async () => {
          const state = await tower.load()
          const archive = await tower.archiveIndex()
          return { state, archive }
        })
      : { timedOut: true, value: undefined }
  if (stateOutcome.timedOut) {
    if (degradedPhase) {
      const unfinished = [
        ...activityUnfinished,
        { check: 'state', reason: 'did not finish inside the remaining preflight verdict window' },
        ...checksNotStarted('state', ranPlan, 'the state snapshot did not finish'),
      ]
      return partialResult(args, 'activity', unfinished, elapsedMs(), gate, undefined, {
        livenessUnproven,
        warnings: livenessWarnings,
      })
    }
    return partialResult(args, 'state', unfinishedChecks('state', ranPlan), PREFLIGHT_BUDGET_MS, gate)
  }
  if (!degradedPhase && clock.expired()) {
    return partialResult(args, 'state', checksAfter('state', ranPlan), clock.elapsed(), gate)
  }
  const { state, archive } = stateOutcome.value

  if (!ranPlan) {
    if (degradedPhase) {
      return partialResult(args, 'activity', activityUnfinished, elapsedMs(), gate, state, {
        livenessUnproven,
        warnings: livenessWarnings,
      })
    }
    const bound = tipBoundChecks(state, args.missionId, gate)
    await recordAggregateGate(tower, args.missionId, gate, bound)
    return {
      ok: gate.ok,
      status: 'complete',
      blockers: gate.blockers,
      order: [],
      cycle: null,
      warnings: bound.warnings,
      checks: bound.checks,
      missionId: args.missionId,
      branchTip: gate.branchTip ?? null,
      baseTip: gate.baseTip ?? null,
      changedFiles: gate.changedFiles ?? [],
      review: reviewOf(gate),
      ...(gate.archived ? { archived: true } : {}),
      ...(gate.blockers.length > 0
        ? { hint: 'resolution omitted by plan:false; re-run without plan:false to get the ordered steps' }
        : {}),
    }
  }

  // #208: the gate assembles blockers in code order, which is not the order a
  // human can act on: a dependency merge comes before the rebase that must
  // follow it, and a dependency chain is resolved ancestor-first. Resolve the
  // ordering from the same state snapshot, without executing anything.
  const planOutcome = await racePhase(workClock, async () => {
    const mission =
      gate.mission ??
      state.missions.find((entry) => entry.id === args.missionId) ??
      { id: args.missionId, deps: [] }
    return resolutionPlan({
      blockers: gate.blockers,
      mission,
      missions: state.missions,
      archived: archive.ok ? archive.missions : [],
    })
  })
  if (planOutcome.timedOut) {
    if (degradedPhase) {
      const unfinished = [
        ...activityUnfinished,
        { check: 'plan', reason: 'did not finish inside the remaining preflight verdict window' },
      ]
      return partialResult(args, 'activity', unfinished, elapsedMs(), gate, state, {
        livenessUnproven,
        warnings: livenessWarnings,
      })
    }
    return partialResult(args, 'plan', unfinishedChecks('plan', true), PREFLIGHT_BUDGET_MS, gate, state)
  }
  const plan = planOutcome.value
  if (degradedPhase) {
    // #339: even a partial result carries the deterministic blockers together
    // with the ordered plan/cycle the state snapshot can compute.
    return partialResult(args, 'activity', activityUnfinished, elapsedMs(), gate, state, {
      livenessUnproven,
      warnings: livenessWarnings,
      plan,
    })
  }
  const bound = tipBoundChecks(state, args.missionId, gate)
  await recordAggregateGate(tower, args.missionId, gate, bound)

  return {
    ok: gate.ok,
    status: 'complete',
    blockers: plan.blockers,
    order: plan.order,
    cycle: plan.cycle,
    warnings: bound.warnings,
    checks: bound.checks,
    missionId: args.missionId,
    branchTip: gate.branchTip ?? null,
    baseTip: gate.baseTip ?? null,
    changedFiles: gate.changedFiles ?? [],
    review: reviewOf(gate),
    ...(gate.archived ? { archived: true } : {}),
  }
}
