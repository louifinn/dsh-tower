// #264 Phase 1 / ADR 0019: pure spawn-context parsing and bounded resume/recreate
// briefing formatting. All git/host I/O lives in app/spawn-context.js.
//
// Host evidence (installed DSH 0.3.0-rc.4, M302; no private host APIs):
//   - `subagents.startActivation` always creates a fresh managed child and has
//     no fork/resume/source/cwd option; a stopped independent-preset child is
//     not forkable through stock managed APIs.
//   - `subagents.sendMessage` cold-resumes the exact recorded child session with
//     its saved preset/cwd. That is the only warm path used here, and only for
//     the named stopped child after the environment predicate proves its
//     checkout is still Tower-owned by this mission.
//   - An invalid/stale/foreign/missing checkout never wakes the old child: the
//     fresh worker is started in a new checkout cut from a checkpoint, which is
//     checkpoint-guided fresh context — not a transcript copy.
// @ts-check
import { TowerToolError } from '../errors.js'
import {
  ATTEMPT_TOKEN_MAX,
  ATTEMPT_TOKEN_RE,
  SPAWN_CONTEXT,
  SPAWN_ENVIRONMENTS,
  TOWER_SUMMARY_MAX_CHARS,
  TOWER_SUMMARY_SOURCE,
} from '../vocabulary.js'
import { isReviewerRole, isWorkerRole, roleSupportsWorkerContext } from '../roles.js'
import { CHECKPOINT_NOTE_MAX } from '../missions/checkpoints.js'

/** Total cap for checkpoint/resume additions appended to a briefing (chars). */
export const RESUME_BRIEFING_MAX_CHARS = 6000
/** Cap for the git diff --stat excerpt (chars). */
export const RESUME_DIFF_STAT_MAX_CHARS = 1200
/** Cap for the last worker report/residue excerpt (chars). */
export const RESUME_REPORT_MAX_CHARS = 1200
/** Cap for open-task lines shown (count). */
export const RESUME_OPEN_TASKS_MAX = 20
/** Cap for one displayed task line (chars). */
const RESUME_TASK_TEXT_MAX = 160

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text
}

/**
 * #264 Phase 2: `context:"tower"` takes its bounded Tower-authored summary from
 * `instructions` (the one existing input field); no transcript is read or
 * forked. Refuse a missing, non-string, blank or oversized summary before any
 * repository read/write. Length is counted in Unicode code points so astral
 * characters count once; `summaryChars` reports that same count.
 * @param {unknown} rawSummary
 * @returns {number}
 */
function towerSummaryChars(rawSummary) {
  const field = { reason: 'tower-summary-missing', field: 'instructions', length: 0, max: TOWER_SUMMARY_MAX_CHARS, context: SPAWN_CONTEXT.tower }
  if (rawSummary === undefined || rawSummary === null) {
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn context:"tower" requires instructions: a non-empty bounded Tower-authored summary of at most ${TOWER_SUMMARY_MAX_CHARS} characters (got none); no transcript is read or forked`,
      {
        nextAction: `pass instructions:"<decisions and constraints the worker must know>" (non-blank, at most ${TOWER_SUMMARY_MAX_CHARS} characters) with context:"tower", or omit context for a fresh spawn; no worker was started`,
        details: field,
      },
    )
  }
  if (typeof rawSummary !== 'string') {
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn context:"tower" instructions (the Tower-authored summary) must be a string of at most ${TOWER_SUMMARY_MAX_CHARS} characters; saw ${typeof rawSummary}`,
      {
        nextAction: `pass instructions as a non-blank string of at most ${TOWER_SUMMARY_MAX_CHARS} characters with context:"tower", or omit context for a fresh spawn; no worker was started`,
        details: { ...field, reason: 'tower-summary-invalid' },
      },
    )
  }
  const length = [...rawSummary].length
  if (rawSummary.trim().length === 0) {
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn context:"tower" instructions (the Tower-authored summary) must not be blank or whitespace-only; got ${length} character(s), limit ${TOWER_SUMMARY_MAX_CHARS}; no worker was started`,
      {
        nextAction: `write the bounded summary in instructions (non-blank, at most ${TOWER_SUMMARY_MAX_CHARS} characters) or omit context for a fresh spawn; no worker was started`,
        details: { ...field, reason: 'tower-summary-blank', length },
      },
    )
  }
  if (length > TOWER_SUMMARY_MAX_CHARS) {
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn context:"tower" instructions (the Tower-authored summary) is ${length} characters; the limit is ${TOWER_SUMMARY_MAX_CHARS} characters; no worker was started`,
      {
        nextAction: `shorten instructions to at most ${TOWER_SUMMARY_MAX_CHARS} characters, or use context:"fresh" with the extra instructions; no worker was started`,
        details: { ...field, reason: 'tower-summary-too-long', length },
      },
    )
  }
  return length
}

/**
 * Parse and validate the #264 spawn-context inputs before any read or write.
 * `context` defaults to `fresh`; `"tower"` (Phase 2) requires `instructions` as
 * the bounded Tower-authored summary and returns its source/length so the
 * caller can record provenance without storing the summary text. `environment`
 * is only valid with `context:"worker:<name>"`. `attemptId` is a caller-supplied
 * idempotency token (1-120 safe chars); omitted or invalid tokens are refused
 * before any repository write.
 * @param {any} args
 * @returns {{ mode: 'fresh' | 'worker' | 'tower', target: string | null, contextLabel: string, environment: 'auto' | 'reuse' | 'recreate', explicitEnvironment: boolean, requestId: string | null, summarySource: 'tower' | null, summaryChars: number | null }}
 */
export function parseSpawnContext(args) {
  const rawContext = args?.context
  /** @type {'fresh' | 'worker' | 'tower'} */
  let mode = 'fresh'
  let target = null
  /** @type {string} */
  let contextLabel = SPAWN_CONTEXT.fresh
  /** @type {'tower' | null} */
  let summarySource = null
  /** @type {number | null} */
  let summaryChars = null
  if (rawContext === undefined || rawContext === SPAWN_CONTEXT.fresh) {
    mode = 'fresh'
  } else if (rawContext === SPAWN_CONTEXT.tower) {
    mode = 'tower'
    contextLabel = SPAWN_CONTEXT.tower
    summaryChars = towerSummaryChars(args?.instructions)
    summarySource = TOWER_SUMMARY_SOURCE
  } else if (typeof rawContext === 'string' && rawContext.startsWith(SPAWN_CONTEXT.workerPrefix)) {
    target = rawContext.slice(SPAWN_CONTEXT.workerPrefix.length)
    if (target.length === 0 || target !== target.trim() || target.length > 200) {
      throw new TowerToolError(
        'invalid-argument',
        'tower_spawn context:"worker:<name>" requires a non-empty, untrimmed-free roster name of at most 200 characters after "worker:"',
        {
          nextAction: 'pass context:"worker:<exact roster name>" or omit context for a fresh spawn; no worker was started',
          details: { reason: 'invalid-worker-context', field: 'context' },
        },
      )
    }
    mode = 'worker'
    contextLabel = `${SPAWN_CONTEXT.workerPrefix}${target}`
  } else {
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn context must be "fresh" (default), "worker:<roster-name>", or "tower" (bounded Tower-authored summary via instructions); saw ${JSON.stringify(rawContext)}`,
      {
        nextAction: 'omit context or pass "fresh", pass "worker:<stopped roster name>" for a build worker, or pass "tower" with a non-empty bounded instructions summary; no worker was started',
        details: { reason: 'invalid-context', field: 'context' },
      },
    )
  }
  const rawEnvironment = args?.environment
  let environment = 'auto'
  /** @type {'auto' | 'reuse' | 'recreate'} */
  let selectedEnvironment = 'auto'
  let explicitEnvironment = false
  if (rawEnvironment !== undefined) {
    if (typeof rawEnvironment !== 'string' || !SPAWN_ENVIRONMENTS.includes(rawEnvironment)) {
      throw new TowerToolError(
        'invalid-argument',
        `tower_spawn environment must be one of ${SPAWN_ENVIRONMENTS.join('|')}; saw ${JSON.stringify(rawEnvironment)}`,
        {
          nextAction: 'pass environment:"auto" (default), "reuse", or "recreate" with context:"worker:<name>"; no worker was started',
          details: { reason: 'invalid-environment', field: 'environment' },
        },
      )
    }
    explicitEnvironment = true
    selectedEnvironment = /** @type {'auto' | 'reuse' | 'recreate'} */ (rawEnvironment)
    if (mode !== 'worker') {
      const why = mode === 'tower'
        ? 'context:"tower" always starts a new worker and never reuses a child environment'
        : 'a fresh spawn always creates a new environment'
      const nextAction = mode === 'tower'
        ? 'omit environment for context:"tower", or pass context:"worker:<name>" with environment:"auto"|"reuse"|"recreate"; no worker was started'
        : 'omit environment for a fresh spawn, or pass context:"worker:<name>" with environment:"auto"|"reuse"|"recreate"; no worker was started'
      throw new TowerToolError(
        'invalid-argument',
        `tower_spawn environment applies only with context:"worker:<name>" (${why}); omit environment or name a stopped worker`,
        {
          nextAction,
          details: { reason: 'environment-without-worker-context', field: 'environment', context: contextLabel },
        },
      )
    }
  }
  let requestId = null
  if (args?.attemptId !== undefined) {
    const token = args.attemptId
    if (typeof token !== 'string' || token.length === 0 || token.length > ATTEMPT_TOKEN_MAX || !ATTEMPT_TOKEN_RE.test(token)) {
      throw new TowerToolError(
        'invalid-argument',
        `tower_spawn attemptId must be 1-${ATTEMPT_TOKEN_MAX} safe characters ([A-Za-z0-9._:-], starting alphanumeric); saw ${JSON.stringify(token).slice(0, 80)}`,
        {
          nextAction: 'pass a bounded ASCII token such as "recover-1", or omit attemptId; no worker was started',
          details: { reason: 'invalid-attempt-token', field: 'attemptId' },
        },
      )
    }
    requestId = token
  }
  return { mode, target, contextLabel, environment: selectedEnvironment, explicitEnvironment, requestId, summarySource, summaryChars }
}

/**
 * Validate that the requested context mode is allowed for this role/shape before
 * any write. Only a worker on a branch-worktree build-shaped mission may use
 * `context:"worker:<name>"` (the worker owns the checkout) or `context:"tower"`
 * (a bounded Tower-authored summary for a new worker; reviewer/survey shapes can
 * never receive it). Reviewer, survey and other combinations are rejected
 * without writes.
 * @param {{ mode: 'fresh' | 'worker' | 'tower', contextLabel: string }} request
 * @param {{ role: string, shape: any, op?: string }} input
 */
export function assertSpawnContextForRole(request, { role, shape, op }) {
  if (request.mode === 'fresh') return
  const tower = request.mode === 'tower'
  if (!roleSupportsWorkerContext(role, shape)) {
    const who = isReviewerRole(role)
      ? 'a reviewer (audits the mission branch; it owns no reusable worker checkout)'
      : isWorkerRole(role)
        ? tower
          ? `a worker on a ${shape?.kind ?? 'this'} mission (context:"tower" is only available to a worker on a branch-worktree, build-shaped mission)`
          : `a worker on a ${shape?.kind ?? 'this'} mission (only a build-shaped mission with an owned branch worktree can resume a worker environment)`
        : `role ${String(role)}`
    throw new TowerToolError(
      'invalid-argument',
      `tower_spawn context:"${request.contextLabel}" is not available for ${who}`,
      {
        nextAction: tower
          ? 'use context:"fresh" for this role/shape; context:"tower" is only available to a worker on a branch-worktree, build-shaped mission; no worker was started'
          : 'use context:"fresh" for this role/shape, or resume a stopped worker with role:"worker" on a build-shaped mission; no worker was started',
        details: { reason: 'context-not-allowed-for-role-shape', context: request.contextLabel, role: String(role), kind: shape?.kind ?? null },
      },
    )
  }
  if (op === 'takeover') {
    throw new TowerToolError(
      'invalid-argument',
      tower
        ? 'tower_spawn op:"takeover" cannot be combined with context:"tower"; takeover replaces a stale live entry, while context:"tower" starts a new worker with a bounded summary'
        : `tower_spawn op:"takeover" cannot be combined with context:"${request.contextLabel}"; takeover replaces a stale live entry, while worker context resumes a stopped worker`,
      {
        nextAction: tower
          ? 'use op:"spawn" (default) with context:"tower" and instructions:"<summary>", or use context:"fresh" with op:"takeover"; no worker was started'
          : 'use op:"spawn" (default) with context:"worker:<name>", or use context:"fresh" with op:"takeover"; no worker was started',
        details: { reason: tower ? 'takeover-with-tower-context' : 'takeover-with-worker-context', context: request.contextLabel },
      },
    )
  }
}

/**
 * Format the bounded checkpoint/resume addition to a worker briefing. The caller
 * caps and trims the final string; this function only emits deterministic text.
 * @param {{
 *   mode: 'reuse' | 'recreate',
 *   mission: any,
 *   targetName: string,
 *   contextLabel: string,
 *   priorAttempt: any,
 *   priorRow: any,
 *   checkpoint: any | null,
 *   recordedTip: string | null,
 *   headTip: string | null,
 *   branch?: string | null,
 *   worktreePath?: string | null,
 *   diffStat?: string | null,
 *   diffRange?: { from: string, to: string } | null,
 *   dirtyCount?: number | null,
 *   completionReport?: string | null,
 * }} facts
 * @returns {string}
 */
export function buildResumeSection(facts) {
  const reused = facts.mode === 'reuse'
  const mission = facts.mission ?? {}
  const priorAttempt = facts.priorAttempt ?? {}
  const priorRow = facts.priorRow ?? {}
  const checkpoint = facts.checkpoint ?? null
  const lines = []
  lines.push('## Tower checkpoint briefing')
  lines.push(
    reused
      ? `- This is a RESUMED attempt (environment: reused, context: "${facts.contextLabel}") for worker ${facts.targetName}. The same child session and checkout are continued in place: your prior transcript is preserved and new commits/checkpoints reference it.`
      : `- This is a RECREATED worker environment (environment: recreated, context: "${facts.contextLabel}") for stopped worker ${facts.targetName}. This is a fresh child session in a NEW checkout cut from the checkpoint below. NO transcript was copied: only this bounded checkpoint briefing carries the prior context. Uncommitted or untracked work from the old checkout is not present here.`,
  )
  lines.push(
    `- Previous state: roster row ${facts.targetName} is ${String(priorRow.state ?? 'unknown')}` +
      `${priorRow.outcome ? `, outcome "${clip(priorRow.outcome, 240)}"` : ''}; prior attempt ${String(priorAttempt.attemptId ?? 'unknown')} ended with cause ${String(priorAttempt.cause ?? 'unknown')}` +
      `${priorAttempt.endedAt ? ` at ${new Date(Number(priorAttempt.endedAt)).toISOString()}` : ''}.`,
  )
  if (priorAttempt.resumable !== undefined && priorAttempt.resumable !== null) {
    lines.push(`- Prior attempt classified resumable: ${priorAttempt.resumable === true ? 'yes' : 'no'}${priorAttempt.remedy ? `; remedy: ${clip(priorAttempt.remedy, 300)}` : ''}`)
  }
  if (typeof priorAttempt.message === 'string' && priorAttempt.message.trim().length > 0) {
    lines.push(`- Prior failure detail: ${clip(priorAttempt.message, RESUME_REPORT_MAX_CHARS)}`)
  }
  if (facts.recordedTip) lines.push(`- Recorded attempt tip at stop: ${facts.recordedTip}`)
  if (reused) {
    lines.push(`- Checkout: ${facts.worktreePath ?? '(recorded worktree)'} on branch ${facts.branch ?? '(unknown)'} at HEAD ${facts.headTip ?? '(unknown)'}.`)
    if (typeof facts.dirtyCount === 'number') {
      lines.push(`- Working tree: ${facts.dirtyCount} uncommitted/untracked path(s) are preserved in this checkout; commit or clean them deliberately.`)
    }
  } else {
    lines.push(`- New checkout: ${facts.worktreePath ?? '(new worktree)'} on new branch ${facts.branch ?? '(unknown)'} at ${facts.headTip ?? checkpoint?.tip ?? '(checkpoint tip)'}; the old checkout was left untouched and is never adopted.`)
  }
  if (checkpoint) {
    lines.push(
      `- Checkpoint: ${String(checkpoint.id)} (seq ${String(checkpoint.seq)}, recorded ${checkpoint.at ? new Date(Number(checkpoint.at)).toISOString() : 'unknown'}) at commit ${String(checkpoint.tip)}` +
        `${checkpoint.note ? `; note: "${clip(checkpoint.note, CHECKPOINT_NOTE_MAX)}"` : ''}.`,
    )
    const snapshot = Array.isArray(checkpoint.tasks) ? checkpoint.tasks : []
    const counts = { done: 0, open: 0, in_progress: 0, dropped: 0 }
    for (const task of snapshot) if (task && Object.hasOwn(counts, task.status)) counts[task.status] += 1
    lines.push(`- Checkpoint task snapshot: ${snapshot.length} task(s) — done ${counts.done}, in_progress ${counts.in_progress}, open ${counts.open}, dropped ${counts.dropped}.`)
  } else {
    lines.push('- Checkpoint: none recorded for this resume (environment reuse does not require one; the diff below is measured from the recorded attempt start).')
  }
  if (facts.diffRange) {
    const stat = typeof facts.diffStat === 'string' && facts.diffStat.trim().length > 0
      ? clip(facts.diffStat.trim(), RESUME_DIFF_STAT_MAX_CHARS)
      : 'no committed diff in that range'
    lines.push(`- Committed diff stat (${facts.diffRange.from.slice(0, 12)}..${facts.diffRange.to.slice(0, 12)}):`)
    for (const line of stat.split('\n')) lines.push(`  ${line}`)
  }
  const tasks = Array.isArray(mission.tasks) ? mission.tasks : checkpoint?.tasks ?? []
  const openTasks = tasks.filter((task) => task && task.status !== 'done' && task.status !== 'dropped')
  lines.push(`- Open tasks now (${openTasks.length} of ${tasks.length}):`)
  if (openTasks.length === 0) lines.push('  - none open in the mission task list')
  for (const task of openTasks.slice(0, RESUME_OPEN_TASKS_MAX)) {
    lines.push(`  - [${task.status}] ${clip(task.text, RESUME_TASK_TEXT_MAX)}`)
  }
  if (openTasks.length > RESUME_OPEN_TASKS_MAX) lines.push(`  - … ${openTasks.length - RESUME_OPEN_TASKS_MAX} more open task(s); read the mission with tower_inspect view:"status"`)
  const residue = priorRow.residue && typeof priorRow.residue === 'object' ? priorRow.residue : mission.predecessorResidue
  if (residue && (Number(residue.filesChanged) > 0 || residue.tip || residue.cause)) {
    lines.push(
      `- Last worker residue: ${Number(residue.filesChanged) || 0} changed path(s)` +
        `${residue.branch ? ` on ${residue.branch}` : ''}${residue.tip ? ` at ${String(residue.tip).slice(0, 12)}` : ''}${residue.cause ? `; cause: ${clip(residue.cause, 160)}` : ''}${residue.dirty === false ? '; worktree was clean' : ''}.`,
    )
  }
  const report = typeof facts.completionReport === 'string' && facts.completionReport.trim().length > 0
    ? facts.completionReport
    : typeof priorRow.failureReason === 'string' ? priorRow.failureReason : ''
  if (report.trim().length > 0) lines.push(`- Last worker report/excerpt: ${clip(report.trim(), RESUME_REPORT_MAX_CHARS)}`)
  lines.push('- Before changing files, confirm the branch and HEAD above with git, read the open tasks, and continue from the recorded state without redoing committed work.')
  const text = lines.join('\n')
  return text.length > RESUME_BRIEFING_MAX_CHARS ? `${text.slice(0, RESUME_BRIEFING_MAX_CHARS - 24)}\n… briefing truncated\n` : text
}
