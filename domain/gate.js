// Pure completion gate checks (#49). No repository I/O.
// @ts-check
import { shapeFor } from './shapes/index.js'
import { blocker as blockerRecord } from './shapes/blockers.js'
import { EVIDENCE_SOURCE, evidenceEntries, passingDiscovery, receiptSource, receiptSourceLabel } from './evidence.js'
import { dependencySatisfied } from './integration/gate.js'
import { isReviewExempt, reviewExemptionInvalid, reviewRequired } from './integration/review.js'
import { openFindingIds } from './missions/review.js'
import { RED_PROOF_WARNING, applyRedProofResolutions } from './evidence-red.js'
/** @typedef {import('../types/index.js').Blocker} Blocker */
/** @typedef {import('../types/index.js').MergeGateOptions} MergeGateOptions */
/** @typedef {import('../types/index.js').Mission} Mission */
/** @typedef {import('../types/index.js').Review} Review */
/** @typedef {import('../types/index.js').TowerConfig} TowerConfig */
/**
 * Pre-merge completion blockers. The shape owns the vocabulary: a survey is
 * terminal when completed and is never merged, so it has no
 * "closed mission owns a branch" blocker.
 * @param {Mission} mission
 * @param {TowerConfig} [config]
 * @returns {Blocker[]}
 */
export function completionBlockers(mission, config = {}) {
  return shapeFor(mission.kind).completionBlockers(mission, config)
}
/** Advisory warning code for a completion check no recorded run corroborates (#206). */
export const UNVERIFIED_CHECK_WARNING = 'checks-unverified'
/**
 * How a declared completion check resolves against the mission tip (#310).
 *
 * `passed` and `failed` are bound to the commit the run recorded: a receipt for
 * an older tip never passes the tip it is read against. `stale` means only an
 * older commit has a run (a rebase moved the tip). `missing` means no run was
 * recorded at all, and `unclaimed` is a name-only check with nothing to bind.
 */
export const CHECK_RESOLUTION = Object.freeze({
  PASSED: 'passed',
  FAILED: 'failed',
  MISSING: 'missing',
  STALE: 'stale',
  UNCLAIMED: 'unclaimed',
  /** A cited receipt exists but its source cannot corroborate this mission (#252). */
  INADMISSIBLE: 'inadmissible',
})
/** A commit is a full lowercase sha; anything else cannot bind evidence. */
const RECORDED_COMMIT = /^[0-9a-f]{40}$/
/**
 * @param {unknown} value
 * @returns {string} the normalized sha, or '' when the value is not one
 */
function commitOf(value) {
  if (typeof value !== 'string') return ''
  const sha = value.trim()
  return RECORDED_COMMIT.test(sha) ? sha : ''
}
/**
 * One completion check's resolution against a tip (#310, #252). `by`/`role` name
 * the receipt's recorded source when it has one; a legacy receipt and a
 * record_check outside run carry neither.
 * @typedef {{ name: string, command: string | null, state: string, resolution: string, commit: string | null, runId: string | null, warning: string | null, by: string | null, role: string | null }} CheckResolution
 */
/** @typedef {{ command: string, exitCode: number | null, ok: boolean, commit: string, recordedAt: number, runId: string, by: string | null, role: string | null, admissible: boolean, sourceReason: string | null }} RecordedCommand */
/** @typedef {{ ok: boolean, commit: string, recordedAt: number, runId: string, by?: string | null, role?: string | null, admissible?: boolean, sourceReason?: string | null }} CheckCandidate */
/** @param {string} name */
function verifyRemedy(name) { return `re-run it at the tip with tower_verify (owning worker or assigned reviewer) or tower_test and cite checks:[{name: ${JSON.stringify(name)}, runId}] on tower_complete` }
/**
 * @param {string} missionId
 * @param {string} name
 * @param {string} ok
 */
function recordCheckRemedy(missionId, name, ok) {
  return `tower_mission({ id: ${JSON.stringify(missionId)}, record_check: { name: ${JSON.stringify(name)}, ok: ${ok} } })`
}
/**
 * @param {string} name
 * @param {string} tip
 * @param {string} oldSha
 * @param {string} command
 * @param {string} missionId
 * @param {{ by?: string | null, role?: string | null } | null} [source]
 */
function staleMessage(name, tip, oldSha, command, missionId, source = null) {
  const where = oldSha ? `at ${oldSha}${receiptSourceLabel(source)}` : 'before commits were recorded'
  const run = command ? `command "${command}"` : 'the run'
  return `check "${name}" has no recorded run at ${tip}; the newest recorded run (${run}) is ${where}, so it no longer counts; re-run it at the new tip and record the pass with ${recordCheckRemedy(missionId, name, 'true')} or ${verifyRemedy(name)}`
}
/**
 * @param {string} name
 * @param {string} commit
 * @param {string} runId
 * @param {string} missionId
 * @param {{ by?: string | null, role?: string | null } | null} [source]
 */
function failedMessage(name, commit, runId, missionId, source = null) {
  const where = commit ? `at ${commit}${receiptSourceLabel(source)}` : runId ? `(run ${runId})` : 'on record'
  return `check "${name}" failed ${where}; the newest recorded run says ok:false, so re-run it and record the passing run with ${recordCheckRemedy(missionId, name, 'true')} or ${verifyRemedy(name)}`
}
/**
 * @param {string} name
 * @param {string} runId
 * @param {string} reason
 * @param {string} tipCommit
 * @param {string} missionId
 */
function inadmissibleMessage(name, runId, reason, tipCommit, missionId) {
  return `check "${name}" cites run ${runId}, which is not admissible evidence: ${reason}${tipCommit ? ` (read at ${tipCommit})` : ''}; only a passing run recorded at the mission tip by the owning worker or its assigned reviewer corroborates the check; ${verifyRemedy(name)} or record the pass with ${recordCheckRemedy(missionId, name, 'true')}`
}
/**
 * Resolve every declared completion check against one tip (#310, #252). Pure:
 * the caller supplies the tip (preflight passes the mission branch tip);
 * without a tip the check is resolved against the newest run, which is all a
 * caller holding just the mission can know. A receipt must be a passing run
 * for this mission at the tip with an acceptable source: the owning worker or
 * the assigned reviewer who recorded it. Legacy receipts without a source stay
 * admissible so #310 evidence is not weakened.
 * @param {Mission} mission
 * @param {string | null} [tip]
 * @returns {CheckResolution[]}
 */
function checkResolutionsByRun(mission, tip = null) {
  if (!mission || typeof mission !== 'object') return []
  const record = /** @type {any} */ (mission)
  const missionId = String(record.id ?? '')
  const tipCommit = commitOf(tip)
  const entries = evidenceEntries(shapeFor(mission.kind).evidence, mission)
  /** @type {Map<string, any>} */
  const byRunId = new Map()
  /** @type {RecordedCommand[]} */
  const commands = []
  for (const entry of entries) {
    if (entry.source !== EVIDENCE_SOURCE.DISCOVERY) continue
    const stored = entry.entry ?? {}
    const runId = typeof stored.id === 'string' ? stored.id.trim() : ''
    if (runId && !byRunId.has(runId)) byRunId.set(runId, stored)
    const commit = commitOf(stored.commit) || commitOf(stored.tip) || commitOf(stored.treeTip)
    const ok = stored.ok === true
    const recordedAt = Number.isFinite(stored.recordedAt) ? Number(stored.recordedAt) : 0
    const source = receiptSource(stored, mission, missionId)
    const listed = Array.isArray(stored.commands) ? stored.commands : []
    for (const command of listed) {
      if (!command || typeof command.command !== 'string' || !command.command.trim()) continue
      commands.push({
        command: command.command.trim(),
        exitCode: Number.isInteger(command.exitCode) ? command.exitCode : null,
        ok,
        commit,
        recordedAt,
        runId,
        by: source.by,
        role: source.role,
        admissible: source.admissible,
        sourceReason: source.reason,
      })
    }
  }
  // Runs recorded outside tower_test (a hand gate, a CI job) live on the
  // mission and are matched by the declared check name.
  const outside = Array.isArray(record.checkRuns) ? record.checkRuns : []
  /** @type {Map<string, CheckCandidate[]>} */
  const outsideByName = new Map()
  for (const run of outside) {
    if (!run || typeof run !== 'object') continue
    const runName = typeof run.name === 'string' ? run.name.trim() : ''
    const commit = commitOf(run.commit)
    if (!runName || !commit) continue
    const list = outsideByName.get(runName) ?? []
    list.push({
      ok: run.ok === true,
      commit,
      recordedAt: Number.isFinite(run.recordedAt) ? Number(run.recordedAt) : 0,
      runId: '',
      by: null,
      role: null,
      admissible: true,
      sourceReason: null,
    })
    outsideByName.set(runName, list)
  }
  // evidenceEntries lists completion checks newest first; resolutions follow the
  // report order an operator reads.
  const claims = entries.filter((entry) => entry.source === EVIDENCE_SOURCE.COMPLETION).reverse()
  /** @type {CheckResolution[]} */
  const rows = []
  for (const claim of claims) {
    const check = claim.entry ?? {}
    const name = String(check.name ?? '')
    const command = typeof check.command === 'string' ? check.command.trim() : ''
    const exitCode = Number.isInteger(check.exitCode) ? check.exitCode : null
    const citedRunId = typeof check.runId === 'string' ? check.runId.trim() : ''
    /** @type {CheckResolution} */
    const row = {
      name,
      command: command || null,
      state: CHECK_RESOLUTION.UNCLAIMED,
      resolution: 'no command claimed',
      commit: null,
      runId: citedRunId || null,
      warning: null,
      by: null,
      role: null,
    }
    /** @type {CheckCandidate[]} */
    const candidates = []
    if (citedRunId) {
      const stored = byRunId.get(citedRunId)
      if (!stored) {
        // A citation the state no longer carries is not evidence.
        row.state = CHECK_RESOLUTION.MISSING
        row.resolution = 'no recorded run'
        row.warning = `check "${name}" cites run ${citedRunId} but the mission records no such run${tipCommit ? ` at ${tipCommit}` : ''}; ${verifyRemedy(name)} or record the pass with ${recordCheckRemedy(missionId, name, 'true')}`
        rows.push(row)
        continue
      }
      const commit = commitOf(stored.commit) || commitOf(stored.tip) || commitOf(stored.treeTip)
      const source = receiptSource(stored, mission, missionId)
      row.by = source.by
      row.role = source.role
      if (!source.admissible) {
        row.state = CHECK_RESOLUTION.INADMISSIBLE
        row.commit = commit || null
        row.resolution = `not admissible (${source.reason})`
        row.warning = inadmissibleMessage(name, citedRunId, source.reason ?? 'the receipt source is not admissible', tipCommit, missionId)
        rows.push(row)
        continue
      }
      candidates.push({
        ok: stored.ok === true,
        commit,
        recordedAt: Number.isFinite(stored.recordedAt) ? Number(stored.recordedAt) : 0,
        runId: citedRunId,
        by: source.by,
        role: source.role,
        admissible: true,
        sourceReason: null,
      })
    } else if (command || exitCode !== null) {
      for (const entry of commands) {
        if (command && entry.command !== command) continue
        if (exitCode !== null && entry.exitCode !== exitCode) continue
        candidates.push({ ok: entry.ok, commit: entry.commit, recordedAt: entry.recordedAt, runId: entry.runId, by: entry.by, role: entry.role, admissible: entry.admissible, sourceReason: entry.sourceReason })
      }
      // Outside runs are named, not command-bound; match them by the declared
      // check name, which is the only key both sides share.
      candidates.push(...(outsideByName.get(name) ?? []))
    } else {
      // A name-only check can still be corroborated by an outside run, which is
      // exactly what record_check exists for.
      candidates.push(...(outsideByName.get(name) ?? []))
    }
    if (candidates.length === 0) {
      if (!command && exitCode === null) {
        rows.push(row)
        continue
      }
      const claimText = command ? `command "${command}"` : `exit code ${exitCode}`
      row.state = CHECK_RESOLUTION.MISSING
      row.resolution = 'no recorded run'
      row.warning = `check "${name}" claims ${claimText} but has no recorded run${tipCommit ? ` at ${tipCommit}` : ''}; run it and record the pass with ${recordCheckRemedy(missionId, name, 'true')} or ${verifyRemedy(name)}`
      rows.push(row)
      continue
    }
    const admissible = candidates.filter((candidate) => candidate.admissible !== false)
    if (admissible.length === 0) {
      const rejected = [...candidates].sort((left, right) => right.recordedAt - left.recordedAt)[0]
      row.state = CHECK_RESOLUTION.INADMISSIBLE
      row.commit = rejected.commit || null
      row.runId = rejected.runId || row.runId
      row.by = rejected.by ?? null
      row.role = rejected.role ?? null
      row.resolution = `not admissible (${rejected.sourceReason})`
      row.warning = `check "${name}" has a recorded run at ${rejected.commit || '(unknown tip)'} but it is not admissible: ${rejected.sourceReason}; only a passing run recorded at the mission tip by the owning worker or its assigned reviewer corroborates the check; ${verifyRemedy(name)} or record the pass with ${recordCheckRemedy(missionId, name, 'true')}`
      rows.push(row)
      continue
    }
    admissible.sort((left, right) => right.recordedAt - left.recordedAt)
    const atTip = tipCommit ? admissible.filter((candidate) => candidate.commit === tipCommit) : admissible
    const newest = atTip[0] ?? null
    const fallback = admissible[0]
    if (newest) {
      row.commit = newest.commit || null
      row.runId = newest.runId || row.runId
      row.by = newest.by ?? null
      row.role = newest.role ?? null
      if (newest.ok) {
        row.state = CHECK_RESOLUTION.PASSED
        row.resolution = newest.commit ? `passed at ${newest.commit}${receiptSourceLabel(newest)}` : `passed${newest.runId ? ` (run ${newest.runId})` : ''}${receiptSourceLabel(newest)}`
      } else {
        row.state = CHECK_RESOLUTION.FAILED
        row.resolution = newest.commit ? `failed at ${newest.commit}${receiptSourceLabel(newest)}` : `failed${newest.runId ? ` (run ${newest.runId})` : ''}${receiptSourceLabel(newest)}`
        row.warning = failedMessage(name, newest.commit, newest.runId, missionId, newest)
      }
      rows.push(row)
      continue
    }
    // Only an older commit has a run: a rebase moved the tip past the evidence,
    // so it warns again instead of passing.
    row.state = CHECK_RESOLUTION.STALE
    row.commit = fallback.commit || null
    row.runId = fallback.runId || row.runId
    row.by = fallback.by ?? null
    row.role = fallback.role ?? null
    row.resolution = `no recorded run at ${tipCommit || 'the mission tip'}`
    row.warning = staleMessage(name, tipCommit || 'the mission tip', fallback.commit, command, missionId, fallback)
    rows.push(row)
  }
  return rows
}
/**
 * Every declared completion check resolved against \`tip\`, including the
 * red-proof dimension (#342): a verified receipt can corroborate a check that
 * cites only \`redProofId\`, a bare red claim and an inadmissible citation carry
 * their own advisory warnings. Pure; checkResolutionsByRun owns run evidence.
 * @param {Mission} mission
 * @param {string | null} [tip]
 * @returns {CheckResolution[]}
 */
export function checkResolutions(mission, tip = null) {
  return /** @type {CheckResolution[]} */ (applyRedProofResolutions(checkResolutionsByRun(mission, tip), mission, tip))
}
/**
 * Advisory warnings for completion checks whose recorded evidence does not bind
 * to the mission tip (#206, #310, #252). Warnings never block a merge: they
 * point the operator at `tower_mission record_check` (an outside run),
 * `tower_verify`/`tower_test` plus `checks: [{ name, runId }]` at the tip, or
 * at dropping the claim. A cited receipt whose recorded source is not the
 * mission's owning worker or assigned reviewer is inadmissible (#252).
 *
 * Evidence goes through domain/evidence.js (the single reader), and the code is
 * deliberately not a blocker code, so it stays out of the blocker registry.
 * @param {Mission} mission
 * @param {string | null} [tip] the mission branch tip; omitting it keeps the
 *   pre-#310 behavior of resolving against the newest recorded run
 * @returns {Array<{ code: string, missionId: string, check: string, message: string, state?: string, resolution?: string, commit?: string | null, by?: string | null, role?: string | null }>}
 */
export function unverifiedCheckWarnings(mission, tip = null) {
  if (!mission || typeof mission !== 'object') return []
  /** @type {Array<{ code: string, missionId: string, check: string, message: string, state?: string, resolution?: string, commit?: string | null }>} */
  const warnings = []
  for (const row of checkResolutions(mission, tip)) {
    if (row.warning) {
      warnings.push({
        code: UNVERIFIED_CHECK_WARNING,
        missionId: mission.id,
        check: row.name,
        message: row.warning,
        state: row.state,
        resolution: row.resolution,
        commit: row.commit,
        ...(row.by ? { by: row.by } : {}),
        ...(row.role ? { role: row.role } : {}),
      })
    }
    const red = /** @type {any} */ (row).redProof
    if (!red || !red.warning) continue
    warnings.push({
      code: red.code ?? RED_PROOF_WARNING.INADMISSIBLE,
      missionId: mission.id,
      check: row.name,
      message: red.warning,
      state: red.state,
      resolution: `red proof ${red.state}`,
      ...(red.receiptId ? { redProofId: red.receiptId } : {}),
      ...(red.test ? { test: red.test } : {}),
      ...(red.reason ? { reason: red.reason } : {}),
    })
  }
  return warnings
}
/**
 * Review, roster, and test-evidence blockers; all inputs are snapshots.
 * `testsComponent` is the optional `tower-tests` row state (#140). It is passed
 * through the options bag rather than declared on `MergeGateOptions` because the
 * domain may not read the component registry itself: the composition root
 * publishes the probe on the port bag and `app/gate.js` forwards the snapshot.
 * @param {MergeGateOptions & { testsComponent?: ({ enabled?: boolean, reason?: string } | null) }} options
 * @returns {Blocker[]}
 */
export function mergeGateBlockers({
  mission,
  roster = [],
  branch = null,
  branchTip = null,
  review = null,
  config = {},
  activity = {},
  parentStatus = null,
  inactiveStates = [],
  rebaseWaived = false,
  testsComponent = null, reviewEvidenceProblem = null, acceptanceBindingProblem = null, evidenceBindingProblem = null, evidenceAccepts = null,
}) {
  /** @type {Blocker[]} */
  const blockers = []
  /** @type {(code: string, detail: string) => void} */
  const push = (code, detail) => {
    blockers.push(blockerRecord(code, detail))
  }
  const inactive = new Set(inactiveStates)
  const shape = shapeFor(mission.kind)
  // #M39: only `review.mode:required` produces review blockers. `optional`
  // records reviews without gating, and `off` disables review entirely (no
  // tower_review, no reviewer spawn), so both skip this whole block.
  // #266 PR mode always enforces Tower's review gate for build missions (review.mode optional/off and reviewPolicy none cannot bypass); artifacts keep the acceptance gate bound to the head SHA.
  const prGate = mission?.landing === 'pr'
  const requireReview = reviewRequired(config) || (prGate && !shape.fields.acceptance)
  const exempt = prGate ? false : isReviewExempt(mission, config)
  // #159 D4: the review contract does not apply to a shape whose gate is a
  // human acceptance. The exemption is structural — the shape owns the
  // acceptance dimension — so `review.mode:required` cannot force an artifact
  // mission through a reviewer that cannot judge its deliverables. No review
  // blocker is produced for it; the tip-bound acceptance record takes the
  // review's place and any new commit makes it stale.
  if (shape.fields.acceptance) {
    const acceptance = /** @type {{ acceptance?: { tip?: string } | null }} */ (/** @type {any} */ (mission)).acceptance
    if (!acceptance) {
      push('acceptance-missing', `mission ${mission.id} has no human acceptance; only a human can accept the whole committed tip (tower_mission accept)`)
    } else if (branchTip && acceptance.tip !== branchTip) {
      push(
        'acceptance-stale',
        `accepted ${String(acceptance.tip ?? '').slice(0, 7)} but tip is ${branchTip.slice(0, 7)}; the acceptance binds one tip — new commits or a rebase need a fresh human acceptance`,
      )
    } else if (acceptanceBindingProblem) {
      push('acceptance-stale', acceptanceBindingProblem)
    }
  } else {
    if (reviewExemptionInvalid(mission, config)) {
      push('review-exemption-invalid', `mission ${mission.id} requests no review but gates.allowReviewExemption is disabled`)
    }
    if (requireReview && !exempt && !review) {
      push('no-review', reviewEvidenceProblem ?? `branch ${branch ?? '(none)'} has no review; assign a reviewer first (or set review.mode:optional)`)
    } else if (requireReview && !exempt) {
      const latest = /** @type {Review} */ (review)
      if (latest.missionId !== mission.id) push('review-mission-mismatch', `latest review belongs to mission ${latest.missionId}`)
      // #282: a p1 finding open at the reviewed tip blocks by name, not only
      // through the non-clean status. p2/p3 keep the #108 not-clean path.
      const openP1 = openFindingIds(latest, 'p1')
      if (openP1.length > 0) {
        push(
          'findings-open',
          `latest review round ${latest.round} leaves p1 finding(s) open at ${String(latest.reviewedCommit).slice(0, 7)}: ${openP1.join(', ')}; fix them and record a review that closes each id`,
        )
      } else if (latest.status !== 'clean') {
        push('not-clean', `latest review round ${latest.round} is "${latest.status}"`)
      }
      if (latest.mergeVerdict === 'hold') {
        push('review-hold', 'latest review recommends hold — a later clean review must supersede it')
      } else if (latest.status === 'clean' && latest.mergeVerdict !== 'merge') {
        push('review-not-approved', `latest clean review recommends "${latest.mergeVerdict}" — only "merge" approves`)
      }
      if (branchTip && latest.reviewedCommit !== branchTip && !rebaseWaived) {
        push('tip-moved', `reviewed ${latest.reviewedCommit.slice(0, 7)} but tip is ${branchTip.slice(0, 7)}; re-review required`)
      }
    }
  }
  for (const entry of (roster ?? []).filter((row) => row.missionId === mission.id && !inactive.has(row.state))) {
    // Reserved rows can lack an agent id; indexing with undefined is a miss.
    const agentId = /** @type {string} */ (entry.agentId)
    if (activity[agentId] === 'running') push('worker-busy', `agent ${entry.name} is still running`)
    else if (parentStatus && entry.parentSessionId && parentStatus[entry.parentSessionId] !== 'ok') {
      push('worker-status-unknown', `cannot prove agent ${entry.name} is stopped: its parent catalog is unavailable`)
    }
  }
  const staleWorkers = (roster ?? []).filter(
    (row) => row.missionId === mission.id && (row.state === 'stale' || (row.stale === true && !inactive.has(row.state))),
  )
  if (staleWorkers.length > 0) {
    push('worker-stale', `stale worker(s) for ${mission.id}: ${staleWorkers.map((row) => row.name).join(', ')}; adopt or interrupt before merge`)
  }
  if (config.gates?.requireTests === true) {
    // #149 W4: the receipt question is answered by the one evidence reader, not
    // by a second filter here. The shape decides whether a receipt appertains;
    // a receipt is evidence only for the tip it ran on.
    const receipt = passingDiscovery(shapeFor(mission.kind).evidence, mission, branchTip, typeof evidenceAccepts === 'function' ? { acceptEntry: evidenceAccepts } : undefined)
    if (!receipt) {
      // #140: name the component cause when the row is off. Without this the
      // blocker reads as a repository mistake ("no passing discovery") when the
      // real cause is a disabled row and no tower_test tool exists to produce a
      // receipt. The component state is a snapshot on the options bag.
      const tip = branchTip ? branchTip.slice(0, 7) : '(none)'
      const cause =
        testsComponent && testsComponent.enabled !== true
          ? `; ${testsComponent.reason ?? 'disabled by component tower-tests'} so no receipt can exist: ` +
            're-enable the tower-tests component (or set gates.requireTests:false) and re-record discovery'
          : ''
      push('tests-missing', evidenceBindingProblem ?? `mission ${mission.id} has no passing test discovery for tip ${tip}${cause}`)
    }
  }
  return blockers
}
/**
 * A conflict-free rebase after the reviewed tip waives the stale-tip blocker.
 * #311: a replay that stopped on a conflict and was finished by hand changed
 * code after the review, so it never waives it.
 * @param {Mission} mission
 * @param {Review} review
 * @returns {boolean}
 */
export function rebaseWaived(mission, review) {
  const rebase = mission.rebase
  if (!rebase) return false
  if (rebase.conflictResolved === true) return false
  return review.at <= rebase.at && review.reviewedCommit === rebase.oldTip
}
// #208: the ordered diagnosis a preflight result carries. These are action
// names, not blocker codes: one blocker can need more than one step (a
// dependency blocker names the whole unsatisfied chain before itself), and the
// order across blockers is the answer. Nothing here executes a step.
export const RESOLUTION_ACTION = Object.freeze({
  mergeDependency: 'merge-dependency',
  rebase: 'rebase',
  breakDependencyCycle: 'break-dependency-cycle',
  assignReviewer: 'assign-reviewer',
  requestCleanReview: 'request-clean-review',
  reReview: 're-review',
  waitForWorker: 'wait-for-worker',
  verifyWorkerStopped: 'verify-worker-stopped',
  adoptOrInterruptWorker: 'adopt-or-interrupt-worker',
  recordTests: 'record-tests',
  recordChecks: 'record-checks',
  humanAcceptance: 'human-acceptance',
  completeMission: 'complete-mission',
  finishTasks: 'finish-tasks',
  clearMissionBlockers: 'clear-mission-blockers',
  provisionWorktree: 'provision-worktree',
  fixScope: 'fix-scope',
  cleanBase: 'clean-base',
  refreshSurvey: 'refresh-survey',
  checkoutBase: 'checkout-base',
  replanMission: 'replan-mission',
  fixTests: 'fix-tests',
  enableReviewExemption: 'enable-review-exemption',
  reconcileMerge: 'reconcile-merge',
  recordLandedMerge: 'record-landed-merge',
  resolveConflict: 'resolve-conflict',
  retryMerge: 'retry-merge',
  inspectMerge: 'inspect-merge',
  fixBatch: 'fix-batch',
  cleanWorktree: 'clean-worktree',
  checkMissionId: 'check-mission-id',
  resolveBlocker: 'resolve-blocker',
})
/** @typedef {{ step: number, action: string, missionId?: string, missionIds?: string[] }} ResolutionStep */
/** @typedef {{ code: string, missionIds: string[], detail: string }} DependencyCycle */
/** @typedef {Blocker & { resolution: ResolutionStep[] }} ResolvedBlocker */
// Keep the cycle classification out of a `code: '…'` literal so the static
// blocker-emission scan does not mistake a conclusion label for a new blocker
// code (blocker codes are a closed registry owned by domain/shapes/blockers.js).
const DEPENDENCY_CYCLE_CODE = 'dependency-cycle'
/** @type {Readonly<Record<string, string>>} */
const BLOCKER_ACTION = Object.freeze({
  'mission-missing': RESOLUTION_ACTION.checkMissionId,
  'mission-not-completed': RESOLUTION_ACTION.completeMission,
  'tasks-open': RESOLUTION_ACTION.finishTasks,
  'blockers-present': RESOLUTION_ACTION.clearMissionBlockers,
  'no-check-evidence': RESOLUTION_ACTION.recordChecks,
  'branch-missing': RESOLUTION_ACTION.provisionWorktree,
  'stale-base': RESOLUTION_ACTION.rebase,
  'out-of-scope': RESOLUTION_ACTION.fixScope,
  'base-dirty': RESOLUTION_ACTION.cleanBase,
  'broad-scope': RESOLUTION_ACTION.fixScope,
  'survey-stale': RESOLUTION_ACTION.refreshSurvey,
  'no-review': RESOLUTION_ACTION.assignReviewer,
  'review-mission-mismatch': RESOLUTION_ACTION.requestCleanReview,
  'not-clean': RESOLUTION_ACTION.requestCleanReview,
  'findings-open': RESOLUTION_ACTION.requestCleanReview,
  'review-hold': RESOLUTION_ACTION.requestCleanReview,
  'review-not-approved': RESOLUTION_ACTION.requestCleanReview,
  'tip-moved': RESOLUTION_ACTION.reReview,
  'acceptance-missing': RESOLUTION_ACTION.humanAcceptance,
  'acceptance-stale': RESOLUTION_ACTION.humanAcceptance,
  'worker-busy': RESOLUTION_ACTION.waitForWorker,
  'worker-status-unknown': RESOLUTION_ACTION.verifyWorkerStopped,
  'worker-stale': RESOLUTION_ACTION.adoptOrInterruptWorker,
  'base-wrong-branch': RESOLUTION_ACTION.checkoutBase,
  'branch-owned-by-closed-missions': RESOLUTION_ACTION.replanMission,
  'tests-missing': RESOLUTION_ACTION.recordTests,
  'tests-failed': RESOLUTION_ACTION.fixTests,
  'review-exemption-invalid': RESOLUTION_ACTION.enableReviewExemption,
  'merge-intent-pending': RESOLUTION_ACTION.reconcileMerge,
  'merge-conflict': RESOLUTION_ACTION.resolveConflict,
  'merge-hook-failed': RESOLUTION_ACTION.retryMerge,
  'merge-shape': RESOLUTION_ACTION.inspectMerge,
  'batch-invalid': RESOLUTION_ACTION.fixBatch,
  'review-stale': RESOLUTION_ACTION.reReview,
  'landed-unrecorded': RESOLUTION_ACTION.recordLandedMerge,
  'worktree-dirty': RESOLUTION_ACTION.cleanWorktree,
  'rebase-conflict': RESOLUTION_ACTION.resolveConflict,
})
/**
 * The dependency id a `deps-unmerged` blocker names. The integration gate owns
 * the message shape (`"M2 is completed"`); a blocker whose detail does not parse
 * still gets the generic fallback step instead of losing its resolution.
 * @param {Blocker} blocker
 * @returns {string | null}
 */
function dependencyIdOf(blocker) {
  if (!blocker || blocker.code !== 'deps-unmerged') return null
  const match = /^(\S+) is /.exec(String(blocker.detail ?? ''))
  return match ? match[1] : null
}
/**
 * Merge state missions with archived summaries for the dependency walk. Live
 * missions win: the walk reads the current status, and an archived copy of the
 * same id is stale by definition.
 * @param {Mission[]} missions
 * @param {Map<string, any> | any[]} archived
 * @returns {Map<string, any>}
 */
function missionIndex(missions = [], archived = []) {
  /** @type {Map<string, any>} */
  const index = new Map()
  const archivedEntries = archived instanceof Map ? archived.values() : Array.isArray(archived) ? archived : []
  for (const mission of archivedEntries) {
    if (mission && typeof mission.id === 'string') index.set(mission.id, mission)
  }
  for (const mission of missions) {
    if (mission && typeof mission.id === 'string') index.set(mission.id, mission)
  }
  return index
}
/**
 * The action that clears one unsatisfied dependency. A shape with a branch
 * (build/artifact) is merged; a shape without one (survey) has no merge step at
 * all, so the plan asks to complete it instead. Naming `merge-dependency` for a
 * survey would be a step the shape forbids and the gate could never satisfy.
 * @param {any} dependency mission record from the state or archive index
 * @returns {string}
 */
function dependencyAction(dependency) {
  // shapeFor(undefined) is the legacy build default, which is mergeable; a
  // missing record therefore keeps the historic merge step.
  const mergeable = dependency ? shapeFor(dependency.kind).canMerge : true
  return mergeable ? RESOLUTION_ACTION.mergeDependency : RESOLUTION_ACTION.completeMission
}
/**
 * Post-order walk of the unsatisfied dependency graph: nested dependencies come
 * before the mission that depends on them (#208). A cycle is reported by the
 * first repeated id on the DFS stack; members of a cycle get no merge step
 * because merging cannot break it, while a `break-dependency-cycle` step names
 * them. The walk is bounded by `done`, so a cycle never recurses forever.
 * @param {{ roots: string[], currentId: string, index: Map<string, any> }} options
 * @returns {{ steps: Array<Omit<ResolutionStep, 'step'>>, cycleIds: string[], cyclePath: string }}
 */
function dependencyWalk({ roots, currentId, index }) {
  /** @type {Array<Omit<ResolutionStep, 'step'>>} */
  const steps = []
  /** @type {string[]} */
  const stack = [currentId]
  const onStack = new Set([currentId])
  const done = new Set()
  const emitted = new Set()
  /** @type {string[]} */
  const cycleIds = []
  let cyclePath = ''
  /** @param {string} id */
  const recordCycle = (id) => {
    if (cycleIds.length > 0) return
    const at = stack.indexOf(id)
    if (at < 0) return
    const members = stack.slice(at)
    cycleIds.push(...members)
    cyclePath = [...members, id].join(' -> ')
  }
  /** @param {string} id */
  const visit = (id) => {
    if (onStack.has(id)) {
      recordCycle(id)
      return
    }
    if (done.has(id)) return
    const dependency = index.get(id)
    if (dependency && dependencySatisfied(dependency)) {
      done.add(id)
      return
    }
    stack.push(id)
    onStack.add(id)
    const deps = Array.isArray(dependency?.deps) ? dependency.deps : []
    for (const child of deps) visit(String(child))
    stack.pop()
    onStack.delete(id)
    done.add(id)
    // The current mission is never a step to merge itself; it can only reappear
    // through a cycle, where it is named by the cycle step instead.
    if (id !== currentId && !emitted.has(id)) {
      emitted.add(id)
      steps.push({ action: dependencyAction(dependency), missionId: id })
    }
  }
  for (const root of roots) visit(String(root))
  const members = new Set(cycleIds)
  const filtered = steps.filter((step) => !members.has(String(step.missionId)))
  if (cycleIds.length > 0) {
    filtered.unshift({ action: RESOLUTION_ACTION.breakDependencyCycle, missionIds: [...cycleIds] })
  }
  return { steps: filtered, cycleIds, cyclePath }
}
/** @param {Array<Omit<ResolutionStep, 'step'>>} steps @returns {ResolutionStep[]} */
function renumber(steps) {
  return steps.map((step, index) => ({ step: index + 1, ...step }))
}
/** @param {Omit<ResolutionStep, 'step'>} step */
function stepKey(step) {
  return `${step.action}|${step.missionId ?? ''}|${(step.missionIds ?? []).join(',')}`
}
/**
 * Give every preflight blocker an ordered `resolution` and give the whole result
 * a deduplicated cross-blocker `order` (#208). Dependency merges always come
 * first, earliest ancestor first; a stale base is rebased only after those
 * merges; the remaining blockers follow in the order the gate produced them.
 * A cycle is a conclusion (`cycle`) plus a diagnostic step, never an execution
 * plan. Pure: it reads only the blocker snapshot and mission records.
 * @param {{ blockers?: Blocker[], mission?: any, missions?: Mission[], archived?: Map<string, any> | any[] }} [options]
 * @returns {{ blockers: ResolvedBlocker[], order: ResolutionStep[], cycle: DependencyCycle | null }}
 */
export function resolutionPlan({ blockers = [], mission = null, missions = [], archived = [] } = {}) {
  const list = Array.isArray(blockers) ? blockers : []
  // #291/F162: `details` is the optional machine-readable half of a blocker
  // (#222); only the gate's landed stale-base supplies it today.
  /** @param {Blocker} blocker */
  const landedStaleBase = (blocker) => /** @type {any} */ (blocker).details?.landed === true
  const current = mission && typeof mission === 'object' ? mission : { id: '', deps: [] }
  const currentId = typeof current.id === 'string' ? current.id : ''
  const index = missionIndex(missions, archived)
  // Roots are the mission's declared deps plus any dependency a blocker names
  // (a stale blocker snapshot must still diagnose, not crash).
  /** @type {string[]} */
  const roots = []
  for (const dep of Array.isArray(current.deps) ? current.deps : []) {
    const id = String(dep)
    if (!roots.includes(id)) roots.push(id)
  }
  for (const blocker of list) {
    const id = dependencyIdOf(blocker)
    if (id && !roots.includes(id)) roots.push(id)
  }
  const closure = dependencyWalk({ roots, currentId, index })
  const cycle =
    closure.cycleIds.length > 0
      ? {
          code: DEPENDENCY_CYCLE_CODE,
          missionIds: [...closure.cycleIds],
          detail: `dependency cycle: ${closure.cyclePath}; break one dependency edge before resolving`,
        }
      : null
  /** @type {Array<Omit<ResolutionStep, 'step'>>} */
  const order = [...closure.steps]
  const seen = new Set(order.map(stepKey))
  /** @param {Omit<ResolutionStep, 'step'>} step */
  const pushOrder = (step) => {
    const key = stepKey(step)
    if (seen.has(key)) return
    seen.add(key)
    order.push(step)
  }
  const resolved = list.map((blocker) => {
    const depId = dependencyIdOf(blocker)
    let steps
    if (depId) {
      const walk = dependencyWalk({ roots: [depId], currentId, index })
      steps = walk.steps
      // A stale blocker can name an already satisfied dependency; it still gets
      // the one action its shape allows rather than an impossible merge.
      if (steps.length === 0) steps = [{ action: dependencyAction(index.get(depId)), missionId: depId }]
    } else if (blocker.code === 'stale-base') {
      // #291: a branch the base already contains is landed, not behind. The
      // gate reports that as `details.landed:true`; rebasing it answers
      // `alreadyMerged` and sends the caller straight back, so the only step is
      // the record channel.
      steps = [
        {
          action: landedStaleBase(blocker)
            ? RESOLUTION_ACTION.recordLandedMerge
            : RESOLUTION_ACTION.rebase,
        },
      ]
    } else {
      steps = [{ action: BLOCKER_ACTION[blocker.code] ?? RESOLUTION_ACTION.resolveBlocker }]
    }
    return { ...blocker, resolution: renumber(steps) }
  })
  // Rebase (or, for a landed branch, the recording call) is a consequence of
  // the dependency order, never a competing first step: every dependency merge
  // is ordered before it even when the integration gate pushed stale-base
  // first.
  const staleSteps = new Set(
    list
      .filter((blocker) => blocker.code === 'stale-base')
      .map((blocker) =>
        landedStaleBase(blocker) ? RESOLUTION_ACTION.recordLandedMerge : RESOLUTION_ACTION.rebase,
      ),
  )
  for (const action of staleSteps) pushOrder({ action })
  for (const blocker of list) {
    if (blocker.code === 'deps-unmerged' || blocker.code === 'stale-base') continue
    pushOrder({ action: BLOCKER_ACTION[blocker.code] ?? RESOLUTION_ACTION.resolveBlocker })
  }
  return { blockers: resolved, order: renumber(order), cycle }
}
