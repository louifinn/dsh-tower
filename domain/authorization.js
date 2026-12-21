// Human-authorized git initialization for tower_init (#275).
//
// Pure contract for the one approval that may authorize `git init` in the
// session cwd: the structured state record (`state.authorization`), the pending
// marker payload (`<git-common-dir>/dsh-tower/init-authorization.json`), the
// policy decision table and the dialog's stable option ids. No filesystem,
// process or clock access lives here; the host asks the human and the adapters
// own the write.
// @ts-check
import path from 'node:path'

/** Approval channel that collects the authorization (host-side userQuestions). */
export const INIT_AUTHORIZATION_METHOD = 'userQuestions'
export const INIT_AUTHORIZATION_CHANNEL = 'userQuestions'
/** The only accepted answer value; it is never taken from model input. */
export const INIT_AUTHORIZATION_ANSWER = 'initialize'
/** Stable option ids of the authorization dialog. */
export const INIT_AUTHORIZATION_OPTION_IDS = Object.freeze({ initialize: 'initialize', cancel: 'cancel' })
/** Human-facing button labels matching the existing approval copy. */
export const INIT_AUTHORIZATION_OPTION_LABELS = Object.freeze({ initialize: 'Initialize anyway', cancel: 'Cancel' })
/** File name of the pending authorization marker under the Tower state dir. */
export const INIT_AUTHORIZATION_MARKER_FILE = 'init-authorization.json'

/** The exact fields a structured authorization record may carry. */
export const INIT_AUTHORIZATION_FIELDS = Object.freeze([
  'at',
  'method',
  'channel',
  'cwd',
  'gitInit',
  'answer',
  'sessionId',
  'actorId',
  'headCommit',
])

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate one authorization record (state or pending marker). Returns the
 * first problem, or null when the record is trustworthy structured metadata.
 * @param {unknown} value
 * @returns {string | null}
 */
export function initAuthorizationProblem(value) {
  if (!isPlainObject(value)) return 'authorization is not an object'
  for (const key of Object.keys(value)) {
    if (!INIT_AUTHORIZATION_FIELDS.includes(key)) return `authorization has unknown field ${key}`
  }
  if (typeof value.at !== 'number' || !Number.isFinite(value.at) || value.at < 0) {
    return 'authorization.at is not a non-negative epoch timestamp'
  }
  if (value.method !== INIT_AUTHORIZATION_METHOD) return `authorization.method must be "${INIT_AUTHORIZATION_METHOD}"`
  if (value.channel !== INIT_AUTHORIZATION_CHANNEL) return `authorization.channel must be "${INIT_AUTHORIZATION_CHANNEL}"`
  if (typeof value.cwd !== 'string' || value.cwd.length === 0 || !path.isAbsolute(value.cwd)) {
    return 'authorization.cwd is not a canonical absolute path'
  }
  if (value.gitInit !== true) return 'authorization.gitInit must be true'
  if (value.answer !== INIT_AUTHORIZATION_ANSWER) return `authorization.answer must be "${INIT_AUTHORIZATION_ANSWER}"`
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) return 'authorization.sessionId is not a non-empty string'
  if (typeof value.actorId !== 'string' || value.actorId.length === 0) return 'authorization.actorId is not a non-empty string'
  if (typeof value.headCommit !== 'string' || !/^[0-9a-f]{40}$/.test(value.headCommit)) {
    return 'authorization.headCommit is not a 40-hex commit'
  }
  return null
}

/**
 * @typedef {object} InitAuthorizationRecord
 * @property {number} at
 * @property {'userQuestions'} method
 * @property {'userQuestions'} channel
 * @property {string} cwd
 * @property {true} gitInit
 * @property {'initialize'} answer
 * @property {string} sessionId
 * @property {string} actorId
 * @property {string} headCommit
 */

/** @param {unknown} value @returns {value is InitAuthorizationRecord} */
export function isInitAuthorizationRecord(value) {
  return initAuthorizationProblem(value) === null
}

/**
 * Build the structured record from a human `initialize` approval. The caller
 * has already validated the answer; this only shapes metadata.
 * @param {{ at: number, cwd: string, sessionId: string, actorId: string, headCommit: string }} input
 * @returns {InitAuthorizationRecord}
 */
export function initAuthorizationRecord({ at, cwd, sessionId, actorId, headCommit }) {
  return {
    at,
    method: INIT_AUTHORIZATION_METHOD,
    channel: INIT_AUTHORIZATION_CHANNEL,
    cwd,
    gitInit: true,
    answer: INIT_AUTHORIZATION_ANSWER,
    sessionId,
    actorId,
    headCommit,
  }
}

/**
 * True when two recorded authorizations carry identical structured metadata.
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
export function sameInitAuthorization(left, right) {
  if (!isInitAuthorizationRecord(left) || !isInitAuthorizationRecord(right)) return false
  return INIT_AUTHORIZATION_FIELDS.every((field) => left[field] === right[field])
}

/**
 * The #275 decision table for the policy half: `init.autoGitInit` is the master
 * switch and the call-level flag may only narrow it. `auto_git_init:true` can
 * confirm an enabled policy and never overrides a disabled one.
 * @param {{ configEnabled: unknown, callFlag: unknown }} input
 * @returns {{ allowed: boolean, reason: 'config-disabled' | 'call-disabled' | null }}
 */
export function initAuthorizationPolicy({ configEnabled, callFlag }) {
  if (configEnabled !== true) return { allowed: false, reason: 'config-disabled' }
  if (callFlag === false) return { allowed: false, reason: 'call-disabled' }
  return { allowed: true, reason: null }
}

/**
 * The only accepted answer is one selection of the initialize option without a
 * free-text "Other" value. Label and stable id are both accepted because DSH
 * returns selected option labels while fakes and future hosts may echo ids.
 * @param {unknown} choice
 * @returns {boolean}
 */
export function isInitializeSelection(choice) {
  if (!isPlainObject(choice)) return false
  if (choice.custom) return false
  if (!Array.isArray(choice.selected) || choice.selected.length !== 1) return false
  const selected = choice.selected[0]
  return selected === INIT_AUTHORIZATION_OPTION_LABELS.initialize || selected === INIT_AUTHORIZATION_OPTION_IDS.initialize
}
