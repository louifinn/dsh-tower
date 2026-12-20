// Host-side human authorization for `autoGitInit` at the session cwd (#275).
//
// The model can never authorize `git init`: only a human answer of the
// `initialize` option ("Initialize anyway") collected here through the DSH
// `userQuestions` service reaches the adapter that creates the repository.
// The dialog runs before any Tower lock or state write. A declined, cancelled
// or unanswered dialog records a process-local same-turn fail-fast entry and
// throws `approval-declined`; a missing service throws `approval-unavailable`.
// An approved dialog writes the pending marker under the new repository's
// common dir before tower_init runs, so a failed tower_init leaves the repo and
// marker in place and a retry folds the marker into state without re-prompting.
import { TowerToolError } from '../domain/errors.js'
import {
  INIT_AUTHORIZATION_OPTION_IDS,
  INIT_AUTHORIZATION_OPTION_LABELS,
  initAuthorizationPolicy,
  initAuthorizationRecord,
  isInitAuthorizationRecord,
  isInitializeSelection,
} from '../domain/authorization.js'
import { agentCwd } from './mode-state.js'
import { questionAnswerId } from './human-answer-events.js'
import {
  canonicalRepoPath,
  existingCanonicalDirectory,
  inspectRepository,
  sameRepoPath,
} from '../adapters/repoIdentity.js'
import {
  countExistingFiles,
  deleteInitAuthorizationMarker,
  initializeGitRepositoryAtCwd,
  readInitAuthorizationMarker,
  writeInitAuthorizationMarker,
} from '../adapters/git-init.js'

/** Question id of the git-init authorization dialog. */
export const GIT_INIT_QUESTION_ID = 'tower-git-init-authorization'

// Process-local same-turn fail-fast memory. A decline in one turn must not
// re-open the dialog when the model repeats tower_init; a later turn (a fresh
// caller turn signal or explicit turn id) may ask again. Without any turn
// signal the fallback is fail-closed: repeats count as the same turn.
let declines = new Map()
let signalScopes = new WeakMap()
let nextSignalScope = 0

/** Test hook: clear process-local turn memory between fixtures. */
export function __testResetGitInitAuthorization() {
  declines = new Map()
  signalScopes = new WeakMap()
  nextSignalScope = 0
}

function actorIdOf(exec) {
  const id = exec?.agent?.id
  return id === undefined || id === null ? null : String(id)
}

function sessionIdOf(exec, actorId) {
  const candidates = [
    exec?.agent?.session?.id,
    exec?.agent?.session?.header?.sessionId,
    exec?.agent?.sessionId,
    exec?.sessionId,
    exec?.session?.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return actorId
}

/**
 * The caller's turn identity. DSH gives every tool call the current turn's
 * control signal, so a new signal object means a later turn; an explicit
 * `turnId` wins when a host supplies one. Without either, repeats stay in the
 * fail-closed default scope.
 * @param {any} exec
 */
function turnScopeOf(exec) {
  const explicit = exec?.turnId ?? exec?.turn?.id ?? exec?.turn
  if (typeof explicit === 'string' || typeof explicit === 'number') return `turn:${String(explicit)}`
  const signal = exec?.signal
  if (signal !== null && (typeof signal === 'object' || typeof signal === 'function')) {
    let id = signalScopes.get(signal)
    if (id === undefined) {
      nextSignalScope += 1
      id = nextSignalScope
      signalScopes.set(signal, id)
    }
    return `signal:${id}`
  }
  return 'static'
}

function declineKey(exec, actorId, cwd) {
  return `${actorId}\u0000${cwd}\u0000${turnScopeOf(exec)}`
}

function rememberDecline(exec, actorId, cwd, reason) {
  const prefix = `${actorId}\u0000${cwd}\u0000`
  for (const existing of [...declines.keys()]) {
    if (existing.startsWith(prefix)) declines.delete(existing)
  }
  declines.set(declineKey(exec, actorId, cwd), { at: Date.now(), reason })
  while (declines.size > 256) {
    const oldest = declines.keys().next().value
    if (oldest === undefined) break
    declines.delete(oldest)
  }
}

function priorDecline(exec, actorId, cwd) {
  return declines.get(declineKey(exec, actorId, cwd)) ?? null
}

function approvalDeclinedError({ cwd, reason, repeated = false }) {
  const messages = {
    cancelled: `tower_init was not authorized: the human cancelled the git-init authorization for ${cwd}; nothing was created (no .git, no Tower state, no marker)`,
    declined: `tower_init was not authorized: the human declined to initialize a Git repository in ${cwd}; nothing was created (no .git, no Tower state, no marker)`,
    unanswered: `tower_init was not authorized: the git-init authorization for ${cwd} received no answer; nothing was created (no .git, no Tower state, no marker)`,
    repeated: `tower_init was not authorized: the human already declined or cancelled initialization of ${cwd} in this turn; the repeated call fails fast without asking again and nothing was created`,
  }
  const message = repeated ? messages.repeated : messages[reason] ?? messages.declined
  return new TowerToolError('approval-declined', message, {
    details: { cwd, reason: repeated ? 'same-turn-repeat' : reason },
  })
}

function approvalUnavailableError(cwd, cause) {
  return new TowerToolError(
    'approval-unavailable',
    `git-init authorization for ${cwd} needs the DSH userQuestions service, which this profile does not expose; nothing was created and git init never runs without a human selecting "${INIT_AUTHORIZATION_OPTION_LABELS.initialize}"`,
    { ...(cause ? { cause } : {}), details: { cwd } },
  )
}

function policyRefusalError(cwd, reason) {
  const message =
    reason === 'call-disabled'
      ? `tower_init refused: this session's working directory ${cwd} is not a Git repository and auto_git_init:false explicitly disabled initialization for this call; nothing was created and no authorization dialog was shown`
      : `tower_init refused: this session's working directory ${cwd} is not a Git repository and init.autoGitInit is not enabled, so Tower will not initialize it; nothing was created and no authorization dialog was shown`
  const nextAction =
    reason === 'call-disabled'
      ? 'start the session in an existing Git repository root, or omit auto_git_init:false and let the host ask a human to approve initialization of this directory'
      : 'enable init.autoGitInit in the Tower profile or repository config and retry tower_init so the host can ask a human to approve, or start the session in an existing Git repository root'
  return new TowerToolError('repo-invalid', message, { nextAction, details: { cwd, reason } })
}

/**
 * Detail text of the authorization dialog. Names the canonical cwd, the
 * non-Git fact, the existing-file count/untracked warning and the exact steps.
 * @param {{ cwd: string, fileCount?: number, truncated?: boolean }} input
 * @returns {string}
 */
export function gitInitQuestionDetail({ cwd, fileCount = 0, truncated = false }) {
  const count = Number.isFinite(fileCount) && fileCount > 0 ? fileCount : 0
  const countLine =
    count > 0
      ? `It currently contains ${truncated ? `at least ${count}` : count} existing file(s).`
      : 'It currently contains no existing files.'
  return [
    `${cwd} is not a Git repository.`,
    countLine,
    'Existing files are never staged or committed: they stay untracked and will not appear in mission worktrees (only the empty initial commit is tracked).',
    'Approving runs exactly:',
    `  1. git init at ${cwd}`,
    '  2. one empty initial commit (git commit --allow-empty -m "tower: initial empty commit")',
    '  3. tower_init',
  ].join('\n')
}

/**
 * Build the one dialog question. Option ids are stable (`initialize`/`cancel`)
 * while labels match the human copy; either form of the initialize option is
 * accepted back from the Host.
 * @param {{ cwd: string, fileCount?: number, truncated?: boolean }} input
 */
export function gitInitQuestion(input) {
  return {
    id: GIT_INIT_QUESTION_ID,
    header: 'Tower initialization',
    question: `Initialize a Git repository in ${input.cwd} for Tower?`,
    detail: gitInitQuestionDetail(input),
    options: [
      {
        id: INIT_AUTHORIZATION_OPTION_IDS.initialize,
        label: INIT_AUTHORIZATION_OPTION_LABELS.initialize,
        description: 'Run git init at this path and one empty initial commit, then tower_init.',
      },
      {
        id: INIT_AUTHORIZATION_OPTION_IDS.cancel,
        label: INIT_AUTHORIZATION_OPTION_LABELS.cancel,
        description: 'Do not initialize: nothing is created, no .git and no Tower state.',
      },
    ],
  }
}

/**
 * Ask the human through the Host userQuestions service. Never guesses: only
 * one `initialize` selection without custom text is approval.
 * @param {any} ctx Cordis context owning userQuestions
 * @param {any} exec tool execution context
 * @param {{ cwd: string, fileCount?: number, truncated?: boolean }} input
 * @returns {Promise<{ approved: boolean, reason: 'declined' | 'cancelled' | 'unanswered' | null }>}
 */
export async function requestGitInitAuthorization(ctx, exec, input) {
  let questions
  try {
    questions = ctx?.get?.('userQuestions')
  } catch {
    questions = null
  }
  if (!questions || typeof questions.ask !== 'function') throw approvalUnavailableError(input.cwd)
  /** @type {any} */
  let answer
  try {
    answer = await questions.ask({
      agent: exec.agent,
      signal: exec.signal,
      questions: [gitInitQuestion(input)],
    })
  } catch (error) {
    const code = error?.cause?.code ?? error?.code
    if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED' || error?.name === 'AbortError' || code === 'ABORT_ERR') {
      return { approved: false, reason: 'cancelled' }
    }
    if (code === 'ASK_TIMED_OUT') return { approved: false, reason: 'unanswered' }
    if (error instanceof TowerToolError) throw error
    throw approvalUnavailableError(input.cwd, error)
  }
  if (exec?.signal?.aborted) return { approved: false, reason: 'cancelled' }
  const list = Array.isArray(answer?.answers) ? answer.answers : Array.isArray(answer) ? answer : []
  const exact = list.find((item) => item?.id === GIT_INIT_QUESTION_ID)
  const choice = exact ?? (list.length === 1 && list[0]?.id === undefined ? list[0] : undefined)
  if (choice === undefined) return { approved: false, reason: 'unanswered' }
  if (isInitializeSelection(choice)) return { approved: true, reason: null }
  const selected = Array.isArray(choice.selected) ? choice.selected : []
  const cancelled =
    selected.some(
      (entry) =>
        entry === INIT_AUTHORIZATION_OPTION_LABELS.cancel || entry === INIT_AUTHORIZATION_OPTION_IDS.cancel,
    ) || choice.custom
  return { approved: false, reason: cancelled ? 'cancelled' : 'declined' }
}

/**
 * Read and validate the pending marker for one canonical cwd. A marker that is
 * corrupt, malformed or recorded for another cwd is never trusted; it yields
 * null and is left untouched.
 * @param {string} cwd canonical session cwd
 * @param {string} commonDir canonical git common dir
 */
export async function pendingInitAuthorization(cwd, commonDir) {
  const marker = await readInitAuthorizationMarker(commonDir)
  if (!marker.exists || marker.value === null) return null
  if (!isInitAuthorizationRecord(marker.value)) return null
  const recordedCwd = await canonicalRepoPath(marker.value.cwd)
  if (recordedCwd === null || !sameRepoPath(recordedCwd, cwd)) return null
  return marker.value
}

/**
 * Validate the target, enforce the autoGitInit policy and (only for a non-Git
 * cwd with the policy enabled) collect human authorization before `git init`.
 * For an existing Git root with commits, adopt a matching pending marker
 * without prompting so a retry after a failed tower_init completes.
 * @param {any} ctx
 * @param {any} exec
 * @param {{ args: any, profileInit: any, cwd: unknown }} input
 * @returns {Promise<{ cwd: string, agentId: string, repoRoot: string, commonDir: string, authorization: Record<string, any> | null, markerCommonDir: string | null, humanAnswer?: { questionId: string, answer: string, answerId: string, at: number } }>}
 */
export async function prepareAuthorizedInit(ctx, exec, { args, profileInit, cwd }) {
  const agentId = actorIdOf(exec)
  if (!agentId) {
    throw new TowerToolError('not-authorized', 'tower_init requires a caller agent id; refusing to treat an unidentified caller as the tower')
  }
  const canonical = await existingCanonicalDirectory(cwd ?? agentCwd(exec?.agent))
  if (canonical === null) {
    throw new TowerToolError(
      'repo-invalid',
      `tower_init refused: it requires an existing session working directory; tower_init initializes only the session cwd`,
    )
  }
  const identity = await inspectRepository(canonical, { probeUnborn: true })
  if (identity.kind === 'invalid-cwd') {
    throw new TowerToolError('repo-invalid', `tower_init refused: ${identity.diagnostic}; start the session in the directory to initialize`)
  }
  if (identity.kind === 'broken') {
    throw new TowerToolError(
      'repo-invalid',
      `tower_init refused: ${identity.diagnostic}; the .git metadata at ${identity.cwd} is broken, not a plain non-Git directory — repair or remove it, then retry (tower_init never runs git init over a broken .git)`,
      { nextAction: `repair or remove the broken .git metadata at ${identity.cwd}, then retry` },
    )
  }
  if (identity.kind === 'git') {
    if (!identity.atRoot || identity.linkedWorktree) {
      throw new TowerToolError(
        'repo-invalid',
        `tower_init refused: this session's working directory ${identity.cwd} is not the main repository root; start a session whose cwd is the Tower repository root ${identity.mainRoot}`,
        { nextAction: `start a session whose cwd is the Tower repository root ${identity.mainRoot}` },
      )
    }
    if (identity.unbornHead) {
      throw new TowerToolError(
        'repo-invalid',
        `tower_init refused: the Git repository at ${identity.cwd} has an unborn HEAD (no commits yet); make an initial commit first, then retry tower_init — Tower will not prompt or create an automatic commit here`,
        { nextAction: `make an initial commit in ${identity.cwd} first, then retry tower_init` },
      )
    }
    const authorization = await pendingInitAuthorization(identity.cwd, identity.commonDir)
    return {
      cwd: identity.cwd,
      agentId,
      repoRoot: identity.root,
      commonDir: identity.commonDir,
      authorization,
      markerCommonDir: authorization ? identity.commonDir : null,
    }
  }

  // Not a Git repository: policy first, then a single human authorization.
  const policy = initAuthorizationPolicy({
    configEnabled: profileInit?.autoGitInit === true,
    callFlag: args?.auto_git_init,
  })
  if (!policy.allowed) throw policyRefusalError(canonical, policy.reason)
  if (priorDecline(exec, agentId, canonical) !== null) {
    throw approvalDeclinedError({ cwd: canonical, reason: 'declined', repeated: true })
  }
  const counts = await countExistingFiles(canonical)
  const decision = await requestGitInitAuthorization(ctx, exec, {
    cwd: canonical,
    fileCount: counts.count,
    truncated: counts.truncated,
  })
  if (!decision.approved) {
    rememberDecline(exec, agentId, canonical, decision.reason ?? 'declined')
    throw approvalDeclinedError({ cwd: canonical, reason: decision.reason ?? 'declined' })
  }
  // The human saw the facts at dialog time; if the directory became a broken or
  // existing repository while the dialog was open, refuse instead of running
  // git init over it.
  const recheck = await inspectRepository(canonical, { probeUnborn: true })
  if (recheck.kind !== 'non-git') {
    throw new TowerToolError(
      'repo-invalid',
      `tower_init refused: ${canonical} changed while the initialization authorization dialog was open (now ${recheck.kind}); nothing was initialized — retry tower_init to follow the current state`,
      { nextAction: `retry tower_init`, details: { cwd: canonical, state: recheck.kind } },
    )
  }
  const at = Date.now()
  // ADR 0025 human.answer: the approval becomes durable only when the new
  // Tower state commits below. The stable id is derived once from this
  // answered interaction; the bootstrap commit pairs it with the notice and
  // queues the tower's one best-effort wake.
  const humanAnswer = {
    questionId: GIT_INIT_QUESTION_ID,
    answer: INIT_AUTHORIZATION_OPTION_LABELS.initialize,
    answerId: questionAnswerId(exec, { questionId: GIT_INIT_QUESTION_ID, answer: INIT_AUTHORIZATION_OPTION_LABELS.initialize, binding: canonical }),
    at,
  }
  const initialized = await initializeGitRepositoryAtCwd(canonical)
  const authorization = initAuthorizationRecord({
    at,
    cwd: canonical,
    sessionId: sessionIdOf(exec, agentId),
    actorId: agentId,
    headCommit: initialized.headCommit,
  })
  await writeInitAuthorizationMarker(initialized.commonDir, authorization)
  return {
    cwd: canonical,
    agentId,
    repoRoot: initialized.root,
    commonDir: initialized.commonDir,
    authorization,
    markerCommonDir: initialized.commonDir,
    humanAnswer,
  }
}

/**
 * Called only after tower.init succeeded: remove the pending marker that was
 * folded into state. A failed tower_init never reaches this and keeps the repo,
 * the marker and no state.
 * @param {{ markerCommonDir: string | null }} prepared
 */
export async function finalizeInitAuthorization(prepared) {
  if (typeof prepared?.markerCommonDir === 'string' && prepared.markerCommonDir.length > 0) {
    await deleteInitAuthorizationMarker(prepared.markerCommonDir)
  }
}
