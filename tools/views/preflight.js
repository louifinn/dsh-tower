// tower_inspect view: preflight — read-only merge gate digest.
import { CHECK_RESOLUTION, UNVERIFIED_CHECK_WARNING, checkResolutions, resolutionPlan } from '../../domain/gate.js'
import { PreflightInput } from '../../domain/contracts/tool-inputs/index.js'

/**
 * #301: the Host kills a tool call at 120000ms (the 60000ms state-lock budget
 * plus the declared slack). The preflight view reads the parent catalog, the
 * merge gate, the state snapshot and the resolution plan, and the catalog read
 * alone can spend 64 parents x 20000ms. Give the view its own budget below the
 * Host limit: when it expires, answer with what finished and name what did not,
 * instead of dying with no result at all.
 */
export const PREFLIGHT_BUDGET_MS = 60000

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
function preflightClock(deps) {
  const now = typeof deps?.now === 'function' ? deps.now : Date.now
  const startedAt = now()
  const deadlineAt = startedAt + PREFLIGHT_BUDGET_MS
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
  const warnings = (gate?.warnings ?? []).filter((warning) => warning?.code !== UNVERIFIED_CHECK_WARNING)
  for (const row of checks) {
    if (!row.warning) continue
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
 */
function partialResult(args, phase, unfinished, elapsedMs, gate, state) {
  const bound = tipBoundChecks(state, args.missionId, gate)
  const hint =
    phase === 'plan'
      ? 're-run with plan:false to skip the resolution plan and return the gate verdict'
      : `retry when ${PHASE_LABEL[phase]} answers; plan:false skips only the resolution plan`
  return {
    ok: gate ? gate.ok : false,
    status: 'partial',
    partial: true,
    phase,
    blockers: gate?.blockers ?? [],
    order: [],
    cycle: null,
    warnings: bound.warnings,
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

  const activityOutcome = await racePhase(
    clock,
    async () => {
      const tower = await deps.openTower(args.repoRoot)
      const observed = await observeActivity(ctx, tower, { signal: controller.signal })
      return { tower, ...observed }
    },
    () => controller.abort(),
  )
  if (activityOutcome.timedOut) {
    return partialResult(args, 'activity', unfinishedChecks('activity', ranPlan), PREFLIGHT_BUDGET_MS)
  }
  if (clock.expired()) {
    return partialResult(args, 'activity', checksAfter('activity', ranPlan), clock.elapsed())
  }
  const { tower, activity, parentStatus } = activityOutcome.value
  // #239: an observation that named parents it could not read is a partial
  // activity phase — the gate must not run on a catalog it knows is incomplete.
  const observedUnfinished = observationUnfinished(activityOutcome.value)
  if (observedUnfinished.length > 0) {
    const downstream = checksAfter('activity', ranPlan).map((row) => ({
      ...row,
      reason: 'not run: the activity catalog was only partially read',
    }))
    return partialResult(args, 'activity', [...observedUnfinished, ...downstream], clock.elapsed())
  }

  const gateOutcome = await racePhase(clock, () =>
    tower.evaluateGate({ missionId: args.missionId, activity, parentStatus, action: 'preflight' }),
  )
  if (gateOutcome.timedOut) {
    return partialResult(args, 'gate', unfinishedChecks('gate', ranPlan), PREFLIGHT_BUDGET_MS)
  }
  const gate = gateOutcome.value
  if (clock.expired()) {
    return partialResult(args, 'gate', checksAfter('gate', ranPlan), clock.elapsed(), gate)
  }

  const stateOutcome = await racePhase(clock, async () => {
    const state = await tower.load()
    const archive = await tower.archiveIndex()
    return { state, archive }
  })
  if (stateOutcome.timedOut) {
    return partialResult(args, 'state', unfinishedChecks('state', ranPlan), PREFLIGHT_BUDGET_MS, gate)
  }
  if (clock.expired()) {
    return partialResult(args, 'state', checksAfter('state', ranPlan), clock.elapsed(), gate)
  }
  const { state, archive } = stateOutcome.value

  if (!ranPlan) {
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
  const planOutcome = await racePhase(clock, async () => {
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
    return partialResult(args, 'plan', unfinishedChecks('plan', true), PREFLIGHT_BUDGET_MS, gate, state)
  }
  const plan = planOutcome.value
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
