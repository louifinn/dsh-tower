// Merge/preflight gate evaluation.
import { ROSTER_INACTIVE_STATES } from '../domain/roster.js'
import { completionBlockers, mergeGateBlockers, unverifiedCheckWarnings } from '../domain/gate.js'
import { fullMission } from '../domain/summary.js'
import { latestReview, reviewsForBranch } from '../domain/integration/review.js'
import { reviewNoteWarnings } from '../domain/missions/review.js'
import { assertActionSupported, shapeFor } from '../domain/shapes/index.js'
import { passingDiscovery } from '../domain/evidence.js'
import {
  evaluateAcceptanceEvidence,
  evaluateReviewEvidence,
  evidenceReceiptApplies,
  evidenceReceiptBindingProblem,
} from '../domain/plan/evidence.js'
import {
  baseDirtyBlocker,
  baseWrongBranchBlocker,
  dependencyBlockers,
  gateResult,
  mergeIntentPendingBlocker,
  missingMissionGateResult,
  noWorktreeBlocker,
  outOfScopeBlocker,
  overwrittenPaths,
  staleBaseBlocker,
} from '../domain/integration/gate.js'
import { latestWorkerPlanAttempt } from '../domain/plan/attempts.js'
import { surveyStaleWarnings } from './freshness.js'
import { resolveBaseTip } from './landing.js'
import { hydrateClosedPlanForRead } from './plan-cycle.js'

/**
 * @typedef {{ status: string, path: string, origPath: string | null }} GitPathChange
 */

/**
 * All paths a change touched, both sides of a rename/copy included. Dropping
 * the source would let a branch move an out-of-scope file into scope and pass
 * the fence while still having changed the source tree.
 * @param {GitPathChange[]} changes
 * @returns {string[]}
 */
export function changePaths(changes) {
  /** @type {string[]} */
  const paths = []
  const seen = new Set()
  for (const change of changes) {
    for (const value of [change.path, change.origPath]) {
      if (typeof value !== 'string' || value.length === 0 || seen.has(value)) continue
      seen.add(value)
      paths.push(value)
    }
  }
  return paths
}

/**
 * Changed paths for a revision range. The structured reader is preferred
 * because it retains rename sources; the legacy name-only output is kept for
 * vcs ports that do not implement it (scripted/in-memory test doubles).
 * @param {import('./tower.js').Tower} tower
 * @param {string} cwd
 * @param {string} range
 * @returns {Promise<string[]>}
 */
export async function changedPaths(tower, cwd, range) {
  const reader = tower.deps?.vcs?.diffChanges
  if (typeof reader === 'function') {
    return changePaths(await reader.call(tower.deps.vcs, cwd, range))
  }
  const text = await tower.git(cwd, ['diff', '--name-only', range])
  return text.split('\n').filter(Boolean)
}

/**
 * Paths with uncommitted worktree changes, including both sides of a rename.
 * @param {import('./tower.js').Tower} tower
 * @returns {Promise<string[]>}
 */
export async function dirtyPaths(tower) {
  const reader = tower.deps?.vcs?.worktreeChanges
  if (typeof reader === 'function') {
    return changePaths(await reader.call(tower.deps.vcs, tower.root))
  }
  const text = await tower.git(tower.root, ['status', '--porcelain'])
  return text.split('\n').filter(Boolean).map((line) => line.slice(3).trim())
}

export async function evaluateGate(tower, input) {
    // #453: gate evaluation is authoritative over the archived plan history of
    // a closed cycle (fenced attempts, bound review/acceptance/evidence and
    // plan-review passes). Rehydrate it in memory for this read so a closed
    // cycle never downgrades to legacy gate rules.
    const state = await hydrateClosedPlanForRead(tower, await tower.load())
    let mission = state.missions.find((entry) => entry.id === input.missionId)
    let archivedEntry = null
    if (!mission) {
      // A completed mission may have been archived by policy; preflight and
      // merge must behave the same for it as before the move (#73).
      const archived = await tower.archivedMission(input.missionId)
      if (archived.ok && archived.entry) {
        archivedEntry = archived.entry
        mission = archived.entry.mission
      }
    }
    if (!mission) return missingMissionGateResult(input.missionId)
    // A shape without a branch has no merge gate at all; refuse before doing
    // any git work so the caller gets one actionable code (#148 D4).
    assertActionSupported(mission, input.action === 'merge' ? 'merge' : 'preflight')
    const archiveIndex = await tower.archiveIndex()
    const archivedMissions = new Map(
      (archiveIndex.ok ? archiveIndex.missions : []).map((entry) => [entry.id, entry]),
    )
    const reviews = archivedEntry ? [...(state.reviews ?? []), ...(archivedEntry.reviews ?? [])] : state.reviews
    const activity = input.activity ?? {}
    const blockers = []
    // A blocker's `detail` is prose for a human; `details` is the same fact in
    // machine-readable form for the caller (#222). Extras are copied only when
    // the producing rule supplies them, so the shape of every other blocker is
    // exactly what it was.
    const push = (code, detail, details) => {
      const blocker = { code, detail }
      if (details !== undefined) blocker.details = details
      blockers.push(blocker)
    }

    for (const blocker of completionBlockers(mission, tower.config)) push(blocker.code, blocker.detail)
    // #448: a fenced worker attempt revokes mutation rights and can never
    // authorize merge, landing (PR) or preflight acceptance; late output is
    // quarantined and does not repair the gate.
    const fencedWorker = latestWorkerPlanAttempt(state.plan, mission.id)
    if (fencedWorker && fencedWorker.state === 'fenced') {
      push('plan-attempt-fenced', `worker attempt ${fencedWorker.attemptId} on ${mission.id} is fenced since ${fencedWorker.fence?.at ?? 'unknown'}; late output cannot authorize review, acceptance or merge`, { reason: 'plan-attempt-fenced', attemptId: fencedWorker.attemptId })
    }
    if (state.mergeIntent && state.mergeIntent.missionId === mission.id) {
      const blocker = mergeIntentPendingBlocker(state.mergeIntent)
      push(blocker.code, blocker.detail)
    }

    // #266 (ADR 0020): PR landing reuses the same Tower gate for completion,
    // tasks, blockers, scope, dependencies, tests and review/acceptance bound to
    // the head SHA. Local-target checks (base branch checked out, pre-merge
    // cleanliness, base tip ancestry) belong to the local --no-ff path only;
    // the provider's readiness/head-SHA guard decides remote mergeability.
    const prLanding = mission.landing === 'pr' || input.remote === true
    const worktree = mission.worktree ?? null
    let branchTip = null
    let baseTip = null
    let changedFiles = []
    /** @type {{ commit: string, source: 'base' | 'baseCommit' | 'baseTag' | 'origin', ref: string, base: string } | null} */
    let baseResolution = null
    if (!worktree) {
      const blocker = noWorktreeBlocker(mission.id)
      push(blocker.code, blocker.detail)
    } else {
      try {
        // #349: the branch tip and base tip are filesystem facts (app/read.js,
        // app/landing.js), leaving Git to compute only the range facts. Those
        // range reads are independent of each other once both tips are known,
        // so overlap them instead of paying one round trip per probe while
        // preserving the blocker order and error handling below.
        await tower.assertWorktree(worktree)
        branchTip = await tower.branchTip(mission)
        // #249: one resolver for every base read; the result says which step
        // answered when the recorded name no longer resolves.
        baseResolution = await resolveBaseTip(tower, state)
        baseTip = baseResolution.commit
        const mergeBaseOutcome = tower.git(worktree.path, ['merge-base', baseTip, branchTip]).then(
          (output) => ({ ok: true, value: output.trim() }),
          (error) => ({ ok: false, error }),
        )
        const dirtyOutcome = dirtyPaths(tower).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        )
        // #349: speculative overlap. In the common case the branch was cut
        // from the current base tip, so merge-base == baseTip and the range
        // diff can run at the same time as the merge-base and dirty probes.
        // If the base has moved the speculative answer is discarded and the
        // exact mergeBase..branchTip range is read, preserving semantics.
        const speculativeChanged = changedPaths(tower, worktree.path, `${baseTip}..${branchTip}`).then(
          (value) => ({ ok: true, value }),
          (error) => ({ ok: false, error }),
        )
        const mergeBaseResult = await mergeBaseOutcome
        if (!mergeBaseResult.ok) throw mergeBaseResult.error
        const mergeBase = mergeBaseResult.value
        // #349: `baseTip` is an ancestor of `branchTip` exactly when their
        // merge base is `baseTip`. The common case (branch cut from the base)
        // therefore needs no second `merge-base --is-ancestor` process; only
        // a diverged base pays the explicit ancestry probe.
        const ancestryOutcome = mergeBase === baseTip
          ? Promise.resolve({ ok: true, value: true })
          : tower.isAncestor(tower.root, baseTip, branchTip).then(
              (value) => ({ ok: true, value }),
              (error) => ({ ok: false, error }),
            )
        const changedOutcome = mergeBase === baseTip
          ? await speculativeChanged
          : await changedPaths(tower, worktree.path, `${mergeBase}..${branchTip}`).then(
              (value) => ({ ok: true, value }),
              (error) => ({ ok: false, error }),
            )
        if (!/** @type {any} */ (changedOutcome).ok) throw /** @type {any} */ (changedOutcome).error
        changedFiles = /** @type {any} */ (changedOutcome).value
        const ancestryResult = await ancestryOutcome
        if (!ancestryResult.ok) throw ancestryResult.error
        if (!ancestryResult.value && !prLanding) {
          // #291/F162: the same refusal has two remedies. When the base already
          // contains the branch tip the work landed and only the record is
          // missing; one ancestry read on this refusal path tells the two
          // apart, so preflight names the same next call every other surface
          // uses instead of sending a landed merge to tower_rebase.
          const landedOutcome = await tower.isAncestor(tower.root, branchTip, baseTip).then(
            (value) => ({ ok: true, value }),
            (error) => ({ ok: false, error }),
          )
          if (!landedOutcome.ok) throw landedOutcome.error
          const blocker = staleBaseBlocker({ branch: worktree.branch, base: state.base, baseTip, landed: landedOutcome.value })
          push(blocker.code, blocker.detail, /** @type {any} */ (blocker).details)
        }
        const scopeBlocker = outOfScopeBlocker({ mission, changedFiles, caseInsensitive: state.caseInsensitive === true })
        if (scopeBlocker) push(scopeBlocker.code, scopeBlocker.detail, /** @type {any} */ (scopeBlocker).details)
        const dirtyResult = await dirtyOutcome
        if (!/** @type {any} */ (dirtyResult).ok) throw /** @type {any} */ (dirtyResult).error
        const dirtyBlocker = prLanding ? null : baseDirtyBlocker(overwrittenPaths(changedFiles, /** @type {any} */ (dirtyResult).value))
        if (dirtyBlocker) push(dirtyBlocker.code, dirtyBlocker.detail)
      } catch (error) {
        push('branch-missing', String(error?.message ?? error))
      }
    }

    for (const blocker of dependencyBlockers({ deps: mission.deps ?? [], state, archived: archivedMissions })) {
      push(blocker.code, blocker.detail)
    }

    // #148 W2: survey evidence freshness is advisory by default. The stable
    // warning shape is what plan/preflight report; `gates.requireFreshSurvey`
    // promotes the same code to a blocker for repositories that need the read
    // to describe the exact base they start from.
    const sandboxWarnings = await surveyStaleWarnings(tower, {
      mission,
      state,
      missions: state.missions,
      archived: archivedMissions,
      baseCommit: mission.baseCommit ?? null,
    })
    if (tower.config.gates?.requireFreshSurvey === true) {
      for (const warning of sandboxWarnings) blockers.push({ ...warning, detail: warning.message })
    }

    const branch = worktree ? worktree.branch : null
    // #445: once a node has a durable scheduler worker attempt, review
    // evidence applies only when bound to that exact attempt/revision/digest
    // and the node input is unchanged since it. Legacy/manual nodes without a
    // scheduler attempt keep the historical latest-review semantics.
    const reviewEvidence = evaluateReviewEvidence(state, mission, branch)
    const latest = reviewEvidence.mode === 'legacy'
      ? reviewEvidence.review
      : reviewEvidence.applicable && reviewEvidence.coversCurrentInput ? reviewEvidence.review : null
    let reviewEvidenceProblem = null
    if (reviewEvidence.mode === 'bound' && reviewEvidence.rawLatest) {
      if (!reviewEvidence.applicable) reviewEvidenceProblem = reviewEvidence.problem
      else if (!reviewEvidence.coversCurrentInput) {
        const frozen = reviewEvidence.worker
        reviewEvidenceProblem = `plan input for ${mission.id} changed since worker attempt ${frozen?.attemptId ?? 'unknown'} (plan revision ${frozen?.planRevision ?? 'unknown'}, digest ${String(frozen?.inputDigest ?? '').slice(0, 12)}); the earlier review ${reviewEvidence.review?.id ?? ''} covers only the frozen attempt and the changed node must earn its own evidence`.replace('  ', ' ')
      }
    }
    const acceptanceEvidence = evaluateAcceptanceEvidence(state, mission)
    const acceptanceBindingProblem = shapeFor(mission.kind).fields.acceptance && mission.acceptance && acceptanceEvidence.mode === 'bound' && !acceptanceEvidence.applicable
      ? acceptanceEvidence.problem
      : null
    const shape = shapeFor(mission.kind)
    let evidenceBindingProblem = null
    const rawPassing = passingDiscovery(shape.evidence, mission, branchTip)
    if (rawPassing && reviewEvidence.mode === 'bound') {
      evidenceBindingProblem = evidenceReceiptBindingProblem(state, mission, rawPassing.entry)
    }
    // #140: `mergeGateBlockers` is pure and may not read the component registry, so
    // the composition root publishes `deps.components` and this layer snapshots the
    // one fact the gate needs. Absent (unit tests, custom port bags) means unknown,
    // and the blocker keeps its generic wording.
    const components = /** @type {{ enabled?: (id: string) => boolean, reason?: (id: string) => string } | undefined} */ (
      tower.deps?.components
    )
    const testsComponent = components
      ? {
          enabled: typeof components.enabled === 'function' ? components.enabled('tower-tests') === true : false,
          reason: typeof components.reason === 'function' ? components.reason('tower-tests') : 'disabled by component tower-tests',
        }
      : null
    for (const blocker of mergeGateBlockers({
      mission,
      roster: state.roster ?? [],
      branch,
      branchTip,
      review: latest,
      config: tower.config,
      activity,
      parentStatus: input.parentStatus,
      inactiveStates: ROSTER_INACTIVE_STATES,
      rebaseWaived: latest ? tower.rebaseWaived(mission, latest) : false,
      testsComponent,
      reviewEvidenceProblem,
      acceptanceBindingProblem,
      evidenceBindingProblem,
      ...(reviewEvidence.mode === 'bound'
        ? { evidenceAccepts: (entry) => evidenceReceiptApplies(state, mission, entry) }
        : {}),
    })) push(blocker.code, blocker.detail)

    // #349: the shipped vcs adapter reads HEAD fresh from the git dir without a
    // Git process (falling back to the probe for detached/unusual checkouts);
    // non-default/scripted ports keep their own currentBranch contract.
    const checkoutBranch = prLanding ? null : await tower.deps.vcs.currentBranch(tower.root)
    const wrongBranch = prLanding ? null : baseWrongBranchBlocker({ checkoutBranch, base: state.base })
    if (wrongBranch) push(wrongBranch.code, wrongBranch.detail)

    return {
      ...gateResult({
        mission: fullMission(mission),
        worktree,
        branchTip,
        baseTip,
        changedFiles,
        review: latest,
        blockers,
      }),
      // #249: name the fallback step that answered, so a caller can tell a
      // branch-resolved base from an anchor/origin-resolved one without
      // re-deriving it. Absent when the recorded name itself resolved.
      ...(baseResolution && baseResolution.source !== 'base' ? { baseSource: baseResolution } : {}),
      warnings: [
        ...sandboxWarnings,
        ...unverifiedCheckWarnings(mission),
        // #221: open review notes are a release-prep reminder, not a gate. The
        // code is not a blocker code, so it never appears in `blockers[]`.
        ...reviewNoteWarnings({ missionId: mission.id, reviews }),
      ],
      ...(archivedEntry ? { archived: true } : {}),
    }
  }

  /** Read-only mission diff for reviewers: branch changes against the merge base. */
