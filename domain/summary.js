// Pure mission/finding summaries.
// @ts-check
import { FINDING_STATUSES } from './mission.js'
import { completionReportBytes } from './missions/completion.js'
import { shapeFor } from './shapes/index.js'
import { modelAssignmentView } from './routing/provenance.js'
import { publicPrView } from './forge/model.js'

/** @typedef {import('../types/index.js').Finding} Finding */
/** @typedef {import('../types/index.js').FindingSummary} FindingSummary */
/** @typedef {import('../types/index.js').Mission} Mission */
/** @typedef {import('../types/index.js').MissionDetail} MissionDetail */
/** @typedef {import('../types/index.js').MissionSummary} MissionSummary */
/** @typedef {import('../types/index.js').MissionTask} MissionTask */
/** @typedef {import('../types/index.js').TaskCounts} TaskCounts */

/**
 * @param {MissionTask[]} tasks
 * @returns {TaskCounts}
 */
function taskCounts(tasks) {
  /** @type {TaskCounts} */
  const counts = { total: tasks.length, done: 0, open: 0, dropped: 0 }
  for (const task of tasks) {
    if (task.status === 'done') counts.done += 1
    else if (task.status === 'dropped') counts.dropped += 1
    else counts.open += 1
  }
  return counts
}

/**
 * @param {Mission} mission
 * @returns {MissionSummary}
 */
export function missionSummary(mission) {
  const shape = shapeFor(mission.kind)
  return /** @type {MissionSummary} */ ({
    id: mission.id,
    title: mission.title,
    kind: mission.kind,
    status: mission.status,
    scope: mission.scope,
    deps: mission.deps,
    owner: mission.owner ?? null,
    ...shape.summary(mission),
    blockers: mission.blockers ?? [],
    tasks: taskCounts(mission.tasks ?? []),
    scopeGeneration: mission.scopeGeneration ?? 1,
    ownerGeneration: mission.ownerGeneration ?? 0,
    pauseCause: mission.pauseCause ?? null,
    deferred: mission.deferred === true,
    reviewPolicy: mission.reviewPolicy ?? 'required-clean',
    reportBytes: completionReportBytes(mission.completionReport),
    // ADR 0027: latest spawn assignment's actual model provenance; legacy
    // missions without the additive field read explicitly as unknown.
    latestAssignment: modelAssignmentView(mission.latestAssignment),
    // #266 (ADR 0020): landing mode, PR identity/head/checks and landing origin
    // travel with status/detail/board summaries; legacy branch missions omit them.
    ...(mission.landing !== undefined ? { landing: mission.landing } : {}),
    ...(mission.landingOrigin ? { landingOrigin: mission.landingOrigin } : {}),
    ...(mission.pr ? { pr: publicPrView(mission.pr) } : {}),
    updatedAt: mission.updatedAt,
  })
}

/**
 * @param {Mission} mission
 * @returns {MissionDetail}
 */
function fullMission(mission) {
  return {
    ...missionSummary(mission),
    tasks: (mission.tasks ?? []).map((task) => ({ ...task })),
    notes: mission.notes ?? [],
    completionReport: mission.completionReport ?? null,
    authorizationRef: mission.authorizationRef ?? null,
    references: mission.references ?? [],
    reviewPolicy: mission.reviewPolicy ?? 'required-clean',
    reviewExemptionReason: mission.reviewExemptionReason ?? '',
    testRuns: mission.testRuns ?? [],
    // #251: bounded request history so the tower can inspect every pending
    // request (and its outcome) from a mission reply or status detail.
    widenRequests: mission.widenRequests ?? [],
    // #264 Phase 1: bounded checkpoints travel with the full mission detail and
    // spawn context; the compact dashboard summary (missionSummary) stays lean.
    ...(Array.isArray(mission.checkpoints)
      ? { checkpoints: mission.checkpoints.map((entry) => ({ ...entry, tasks: Array.isArray(entry.tasks) ? entry.tasks.map((task) => ({ ...task })) : [] })) }
      : {}),
    ...(mission.checkpointSeq !== undefined ? { checkpointSeq: mission.checkpointSeq } : {}),
  }
}

/**
 * @param {Finding} finding
 * @returns {FindingSummary}
 */
function findingSummary(finding) {
  return {
    id: finding.id,
    seq: finding.seq ?? null,
    type: finding.type,
    title: finding.title,
    severity: finding.severity ?? null,
    status: finding.status ?? 'open',
    missionId: finding.missionId ?? null,
    branch: finding.branch ?? null,
    reportedBy: finding.reportedBy ?? null,
    at: finding.at ?? null,
    updatedAt: finding.updatedAt ?? null,
    closedAt: finding.closedAt ?? null,
  }
}

/**
 * @param {Finding[]} findings
 * @returns {Record<string, number>}
 */
function countFindings(findings) {
  /** @type {Record<string, number>} */
  const counts = {}
  for (const status of FINDING_STATUSES) counts[status] = 0
  for (const finding of findings) {
    const status = finding.status ?? 'open'
    counts[status] = (counts[status] ?? 0) + 1
  }
  return counts
}

/** The stable order of the change tokens `tower_mission` reports by default. */
const CHANGE_ORDER = ['status', 'landing', 'note', 'tasks', 'scope', 'blockers', 'deferred', 'pause', 'authorization', 'accept', 'folded_notes', 'request', 'checkpoint']

/**
 * #290: name what one `tower_mission` call touched, without returning the
 * objects it touched. The order is stable so a caller (and a test) can pin it.
 * @param {any} fields
 * @returns {string[]}
 */
export function changedTokens(fields) {
  const input = fields && typeof fields === 'object' ? fields : {}
  const has = (key) => input[key] !== undefined
  /** @type {Set<string>} */
  const touched = new Set()
  if (has('status')) touched.add('status')
  if (has('landing')) touched.add('landing')
  if (has('note')) touched.add('note')
  if (has('task_done') || has('task_drop') || has('task_drop_reason') || has('task_add')) touched.add('tasks')
  if (has('scope') || has('widen') || has('allowMissingScope')) touched.add('scope')
  if (has('blocker') || has('clear_blockers')) touched.add('blockers')
  if (has('deferred')) touched.add('deferred')
  if (has('pause_cause')) touched.add('pause')
  if (has('authorization')) touched.add('authorization')
  if (has('accept') || has('accept_note')) touched.add('accept')
  if (has('fold_notes')) touched.add('folded_notes')
  if (has('request')) touched.add('request')
  if (has('checkpoint')) touched.add('checkpoint')
  return CHANGE_ORDER.filter((token) => touched.has(token))
}

/**
 * #290: a task/note change keeps the list it just changed inspectable — a worker
 * that ticked a task still has to know its index and status — while every other
 * change returns only the summary. The full body stays behind `full:true`.
 * @param {any} mission
 * @param {string[]} changed
 * @returns {Record<string, any>}
 */
function missionChangedDetail(mission, changed) {
  /** @type {Record<string, any>} */
  const detail = missionSummary(mission)
  if (changed.includes('tasks') || changed.includes('folded_notes')) {
    detail.tasks = (mission.tasks ?? []).map((/** @type {any} */ task) => ({ ...task }))
  }
  if (changed.includes('note')) detail.notes = [...(mission.notes ?? [])]
  // The resume authorization is the evidence for the revision this call just
  // wrote, so it stays attached to the mission, not only in `changed`.
  if (mission.authorizationRef) detail.authorizationRef = mission.authorizationRef
  return detail
}

/**
 * #290: the compact single-mission result. `changed` names what was touched and
 * extra top-level facts (widen, sandboxCleanup, accepted, cancelled) survive so
 * a caller does not lose the outcome with the body.
 * @param {any} result
 * @param {string[]} changed
 * @returns {Record<string, any>}
 */
export function missionUpdateSummary(result, changed) {
  const summary = { revision: result.revision, mission: missionChangedDetail(result.mission, changed), changed }
  for (const key of ['accepted', 'cancelled', 'widen', 'sandboxCleanup', 'ok', 'request', 'requestId', 'status', 'alreadyResolved', 'dryRun', 'outcome', 'scope', 'conflicts', 'deferred', 'restored', 'statusKept', 'checkpoint']) {
    if (result[key] !== undefined) summary[key] = result[key]
  }
  return summary
}

/**
 * #290: the compact bulk result. Each success keeps its id and change tokens;
 * a failure keeps its error and code so the caller can act on it.
 * @param {any} result
 * @param {(id: string) => string[]} changedFor
 * @returns {Record<string, any>}
 */
export function missionBatchSummary(result, changedFor) {
  return {
    revision: result.revision,
    atomic: result.atomic === true,
    missions: (result.missions ?? []).map((mission) => missionChangedDetail(mission, changedFor(mission.id))),
    results: (result.results ?? []).map((entry) => {
      if (entry.ok !== true) return entry
      /** @type {Record<string, any>} */
      const row = { id: entry.id, ok: true, changed: changedFor(entry.id) }
      if (entry.sandboxCleanup !== undefined) row.sandboxCleanup = entry.sandboxCleanup
      return row
    }),
  }
}

/**
 * #290: `tower_spawn` without the parts a caller rarely reads. The placement
 * facts, the roster row and the wait outcome stay, so the caller can still act
 * on the result; the agent options are opt-in, and the briefing size stays
 * because it is the one number that explains what the spawn cost.
 * @param {any} report
 * @param {any} activation
 * @returns {Record<string, any>}
 */
export function spawnSummary(report, activation) {
  /** @type {Record<string, any>} */
  const summary = {
    name: report.name,
    agentId: report.agentId,
    role: report.role,
    missionId: report.missionId,
    preset: report.preset,
    provider: report.provider,
    worktree: report.worktree ?? null,
    nodeModulesLink: report.nodeModulesLink ?? null,
    sandbox: report.sandbox ?? null,
    review: report.review ?? null,
    provisioning: report.provisioning,
    created: report.created,
    briefingChars: report.briefingChars,
    takeover: report.takeover,
    ...(report.modelAssignment !== undefined ? { modelAssignment: report.modelAssignment } : {}),
    ...(typeof report.modelWarning === 'string' && report.modelWarning.length > 0 ? { modelWarning: report.modelWarning } : {}),
  }
  // ADR 0025: spawn never blocks, so timedOut/timeoutMs/waitUnsupported are gone.
  // #264 Phase 1: name the environment branch and provenance for context calls;
  // plain fresh spawns keep the historical summary fields unchanged.
  const contextSpawn = (report.environment && report.environment !== 'fresh') || (report.context && report.context !== 'fresh')
  if (contextSpawn) {
    for (const key of ['environment', 'context', 'summarySource', 'summaryChars', 'checkpointId', 'resumeOf', 'requestId', 'attemptId', 'resumed', 'recreated', 'messageId', 'previousOutcome', 'priorCause', 'priorResumable', 'replacedRosterName']) {
      if (report[key] !== undefined && report[key] !== null) summary[key] = report[key]
    }
  } else if (report.requestId) {
    summary.requestId = report.requestId
    if (report.attemptId !== undefined && report.attemptId !== null) summary.attemptId = report.attemptId
  }
  if (report.planAttemptId !== undefined && report.planAttemptId !== null) summary.planAttemptId = report.planAttemptId
  for (const key of ['planOwner', 'planRevision', 'inputDigest', 'planOwnershipAction', 'transferred', 'previousOwner', 'ownershipAction']) {
    if (report[key] !== undefined && report[key] !== null) summary[key] = report[key]
  }
  summary.rosterEntry = report.rosterEntry
  summary.activation = { childId: activation?.childId ?? report.agentId }
  if (activation?.messageId !== undefined) summary.activation.messageId = activation.messageId
  return summary
}

/**
 * #290: the default `tower_teardown` decision is a one-liner: what happened and
 * why, never the checkout path or a nested object.
 * @param {any} decision
 * @returns {Record<string, any>}
 */
export function teardownDecisionLine(decision) {
  /** @type {Record<string, any>} */
  const line = {
    // #F161: only a mission-shaped decision has a mission id; the orphan sweep
    // names a branch or a path basename, so it keeps `name` instead of a lie.
    ...(decision?.missionId ? { missionId: decision.missionId } : { name: decision?.name ?? null }),
    action: decision?.action ?? null,
    reason: decision?.reason ?? '',
  }
  if (decision?.branch) line.branch = decision.branch
  if (decision?.repaired !== undefined) line.repaired = decision.repaired
  return line
}

/**
 * #290: counts plus one-liners. The top-level scalars the caller acts on stay;
 * `full:true` returns the decision objects verbatim instead.
 * @param {any} result
 * @returns {Record<string, any>}
 */
export function teardownSummary(result) {
  const decisions = (result.decisions ?? []).map(teardownDecisionLine)
  /** @type {Record<string, any>} */
  const summary = {
    ok: result.ok,
    dryRun: result.dryRun,
    removed: result.removed ?? [],
    counts: {
      removed: (result.removed ?? []).length,
      decisions: decisions.length,
      archived: (result.archived ?? []).length,
      reviewCheckouts: (result.reviewCheckoutsRemoved ?? []).length,
      sandboxes: (result.sandboxesRemoved ?? []).length,
      warnings: (result.warnings ?? []).length,
    },
    decisions,
  }
  for (const key of ['reviewCheckoutsRemoved', 'sandboxesRemoved', 'unmatchedExclude', 'archived', 'archiveError', 'archivePreview', 'warnings']) {
    if (result[key] !== undefined) summary[key] = result[key]
  }
  if (result.orphanWorktrees) {
    const orphans = result.orphanWorktrees
    summary.orphanWorktrees = {
      decisions: (orphans.decisions ?? []).map(teardownDecisionLine),
      counts: {
        decisions: (orphans.decisions ?? []).length,
        removed: (orphans.removed ?? []).length,
        pruned: (orphans.pruned ?? []).length,
        leftovers: (orphans.leftovers ?? []).length,
      },
    }
  }
  return summary
}

/**
 * #290: `full:true` for `tower_merge` adds the mission record without changing
 * the commit facts the default already returns.
 * @param {any} result
 * @param {Mission} mission
 * @returns {Record<string, any>}
 */
export function mergeMissionFacts(result, mission) {
  return {
    ...result,
    mission: missionSummary(mission),
    merged: {
      mergedCommit: mission.mergedCommit ?? result.mergedCommit ?? null,
      mergedAt: mission.mergedAt ?? null,
    },
  }
}

export { taskCounts, fullMission, findingSummary, countFindings }
