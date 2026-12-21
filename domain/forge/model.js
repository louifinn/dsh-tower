// Provider-neutral forge vocabulary and pure classification helpers (#266, ADR 0020).
//
// No I/O, process, network or clock lives here. Adapters translate provider
// responses into these failures and observations; app use cases own state,
// Git and the provider calls.
// @ts-check
import { TowerToolError } from '../errors.js'

/** Landing modes a mission or repository default may select. */
export const LANDING_MODES = Object.freeze(['branch', 'pr'])
/** Persisted landing origins for PR landings; branch mode keeps its legacy shape. */
export const LANDING_ORIGINS = Object.freeze(['pr-tower', 'pr-external'])
/** Provider configuration values admitted by the schema. */
export const FORGE_PROVIDERS = Object.freeze(['none', 'github'])
/** Merge methods mapped through the forge port, identical to GitHub's names. */
export const FORGE_MERGE_METHODS = Object.freeze(['merge', 'squash', 'rebase'])
/** Persisted change-request states after normalization. */
export const PR_STATES = Object.freeze(['open', 'merged', 'closed'])
/** The closed failure vocabulary ADR 0020 requires every blocker to use. */
export const FORGE_FAILURE_CLASSES = Object.freeze(['unauthenticated', 'unreachable', 'stale-head', 'protected', 'method-not-allowed'])

/** Default next actions per failure class; app blockers carry both class and remedy. */
export const FORGE_FAILURE_REMEDIES = Object.freeze({
  unauthenticated: 'configure a GitHub token through the DSH credential seam (GITHUB_TOKEN) or authenticate the gh CLI with `gh auth login`, then retry; pushing a branch also needs git credentials for the configured remote (credential helper). Tower never reads ambient tokens from config, state or logs',
  unreachable: 'the provider or network could not be reached or returned an unknown outcome; check connectivity and retry landing.sync or the same call — recorded intents reconcile with the provider before any resubmission',
  'stale-head': 'the provider head moved away from the reviewed/accepted commit; inspect both SHAs, update the branch and obtain a review bound to the new head before retrying',
  protected: 'GitHub branch protection or required checks rejected the operation; satisfy the required reviews/checks or relax the protection rule, then retry',
  'method-not-allowed': 'the repository does not allow the configured merge method; set landing.mergeMethod to one of the provider-supported methods or enable it in repository settings',
})

/** Static blocker-code emission positions for the five classes (check-blockers scans literals). */
export const FORGE_FAILURE_BLOCKER_CODES = Object.freeze({
  unauthenticated: Object.freeze({ code: 'unauthenticated' }),
  unreachable: Object.freeze({ code: 'unreachable' }),
  'stale-head': Object.freeze({ code: 'stale-head' }),
  protected: Object.freeze({ code: 'protected' }),
  'method-not-allowed': Object.freeze({ code: 'method-not-allowed' }),
})

const FULL_SHA = /^[0-9a-f]{40}$/
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const BRANCH_RE = /^(?![-/.])(?!.*(?:\.\.|\/\/|@\{|\\))(?!.*\/$)(?!.*\.lock$)(?!.*\/\.)[A-Za-z0-9._/-]{1,200}$/

/** @param {unknown} value @returns {boolean} */
export function isFullSha(value) {
  return typeof value === 'string' && FULL_SHA.test(value)
}

/** @param {unknown} value @returns {boolean} */
export function isValidOwner(value) {
  return typeof value === 'string' && OWNER_RE.test(value)
}

/** @param {unknown} value @returns {boolean} */
export function isValidRepoName(value) {
  return typeof value === 'string' && REPO_RE.test(value) && value !== '.' && value !== '..'
}

/** @param {unknown} value @returns {boolean} */
export function isValidForgeRepo(value) {
  if (typeof value !== 'string') return false
  const parts = value.split('/')
  return parts.length === 2 && isValidOwner(parts[0]) && isValidRepoName(parts[1])
}

/** @param {unknown} value @returns {boolean} */
export function isValidRemoteName(value) {
  return typeof value === 'string' && REMOTE_RE.test(value)
}

/** Conservative Git branch/ref name check (no revision expressions or unsafe path parts). @param {unknown} value @returns {boolean} */
export function isValidBranchRef(value) {
  if (typeof value !== 'string' || !BRANCH_RE.test(value)) return false
  if (value === '@' || value.includes('@{') || value.includes('..') || value.includes('//')) return false
  return value.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.'))
}

/**
 * Validate a provider-reported change-request URL. Only credential-free HTTPS
 * URLs are accepted; a GitHub URL must also name the same repository/number.
 * @param {unknown} value
 * @param {{ provider?: string, repo?: string, number?: number }} [expected]
 * @returns {boolean}
 */
export function isValidPullRequestUrl(value, expected = {}) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
  if (!url.hostname || url.hostname.includes('..')) return false
  if ((expected.provider ?? 'github') === 'github') {
    if (url.hostname !== 'github.com') return false
    const number = expected.number
    if (!isValidForgeRepo(expected.repo) || !Number.isInteger(number) || /** @type {number} */ (number) <= 0) return false
    return url.pathname === `/${expected.repo}/pull/${number}`
  }
  return url.pathname.length > 1
}

/**
 * Parse the configured remote URL into a provider repository identity. The raw
 * URL is never returned or logged: it may embed credentials. Returns null for
 * anything that is not a credential-free GitHub repository URL.
 * @param {unknown} raw
 * @returns {{ provider: 'github', owner: string, repo: string, slug: string } | null}
 */
export function parseForgeRemoteUrl(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (text.length === 0 || text.length > 400 || /[\r\n\0]/.test(text)) return null
  let owner = ''
  let repo = ''
  const scp = /^git@github\.com:([^/]+)\/([^/]+)$/.exec(text)
  if (scp) {
    owner = scp[1]
    repo = scp[2]
  } else {
    let url
    try {
      url = new URL(text)
    } catch {
      return null
    }
    if (url.password !== '' || url.search !== '' || url.hash !== '') return null
    if (url.hostname !== 'github.com') return null
    if (url.protocol !== 'https:' && url.protocol !== 'ssh:') return null
    if (url.protocol === 'ssh:') {
      if (url.username !== 'git') return null
    } else if (url.username !== '') return null
    const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
    if (parts.length !== 2) return null
    owner = parts[0]
    repo = parts[1]
  }
  if (repo.endsWith('.git')) repo = repo.slice(0, -4)
  if (!isValidOwner(owner) || !isValidRepoName(repo)) return null
  return { provider: 'github', owner, repo, slug: `${owner}/${repo}` }
}

/**
 * Effective forge/landing configuration with schema-default fallbacks for
 * direct embedders that pass a partial config object. Invalid values fail
 * closed as invalid configuration rather than silently changing the mode.
 * @param {any} config
 */
export function forgeConfigOf(config) {
  const provider = config?.forge?.provider ?? 'none'
  const remote = config?.forge?.remote ?? 'origin'
  const defaultLanding = config?.landing?.default ?? 'branch'
  const mergeMethod = config?.landing?.mergeMethod ?? 'merge'
  if (!FORGE_PROVIDERS.includes(provider)) {
    throw new TowerToolError('config-invalid', `forge.provider must be one of ${FORGE_PROVIDERS.join(', ')}`)
  }
  if (!isValidRemoteName(remote)) {
    throw new TowerToolError('config-invalid', `forge.remote must be a valid git remote name (got ${JSON.stringify(remote)})`)
  }
  if (!LANDING_MODES.includes(defaultLanding)) {
    throw new TowerToolError('config-invalid', `landing.default must be one of ${LANDING_MODES.join(', ')}`)
  }
  if (!FORGE_MERGE_METHODS.includes(mergeMethod)) {
    throw new TowerToolError('config-invalid', `landing.mergeMethod must be one of ${FORGE_MERGE_METHODS.join(', ')}`)
  }
  return { provider, remote, defaultLanding, mergeMethod }
}

/** Effective landing mode of one persisted mission; legacy missions without the field are branch. @param {any} mission */
export function missionLandingMode(mission) {
  return mission?.landing === 'pr' ? 'pr' : 'branch'
}

/** @param {any} mission @returns {boolean} */
export function isPrLanding(mission) {
  return missionLandingMode(mission) === 'pr'
}

/**
 * A provider/transport failure carrying the classified blocker vocabulary.
 * Messages must already be sanitized by the adapter before construction.
 */
export class ForgeError extends Error {
  /**
   * @param {string} failureClass
   * @param {string} detail
   * @param {{ remedy?: string, retryable?: boolean, details?: Record<string, any>, status?: number | null, marker?: string }} [options]
   */
  constructor(failureClass, detail, options = {}) {
    const klass = FORGE_FAILURE_CLASSES.includes(failureClass) ? failureClass : 'unreachable'
    super(String(detail ?? '').slice(0, 800) || `forge ${klass}`)
    this.name = 'ForgeError'
    this.klass = klass
    this.failureClass = klass
    this.remedy = options.remedy ?? FORGE_FAILURE_REMEDIES[/** @type {keyof typeof FORGE_FAILURE_REMEDIES} */ (klass)]
    this.retryable = options.retryable === true
    this.details = options.details ?? {}
    this.status = options.status ?? null
    this.marker = options.marker ?? null
  }
}

/**
 * Redact secrets from any operator-facing text. Token-shaped strings, bearer
 * headers and URL userinfo are removed even when the concrete secret was not
 * supplied; explicit secrets are always replaced first.
 * @param {unknown} input
 * @param {string[]} [secrets]
 * @returns {string}
 */
export function redactForgeSecrets(input, secrets = []) {
  let text = String(input ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('[REDACTED]')
  }
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '[REDACTED]')
  text = text.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, (match) => `${match.split(/\s+/)[0]} [REDACTED]`)
  text = text.replace(/\b(?:token|authorization)\s*[:=]\s*[^\s,;]+/gi, '[REDACTED]')
  text = text.replace(/https?:\/\/[^/\s:@]+:[^/\s@]+@/gi, (match) => (match.startsWith('https:') ? 'https://[REDACTED]@' : 'http://[REDACTED]@'))
  return text
}

/** @param {string} message @returns {boolean} */
function looksNetwork(message) {
  return /(econnrefused|econnreset|etimedout|enotfound|eai_again|network|fetch failed|socket|tls|ssl|timeout|timed out|could not resolve host|unable to access|connection reset|temporary failure|rate limit|secondary rate|abuse detection)/i.test(message)
}

/** @param {string} message @returns {boolean} */
function looksAuth(message) {
  return /(bad credentials|requires authentication|authentication (failed|required)|not authenticated|gh auth login|no oauth token|http 401|incorrect username or password|permission denied|access denied|resource not accessible|not accessible by|insufficient scopes|could not read username|terminal prompts disabled|support for password authentication|invalid token|expired token)/i.test(message)
}

/** @param {string} message @returns {boolean} */
function looksProtected(message) {
  return /(protected branch|branch protection|repository rule|required status check|required check|required review|review is required|reviews? required|not mergeable|merge conflict|mergeable state|blocked from merging|changes requested|required signatures|required conversation|required deployments|required workflow)/i.test(message)
}

/** @param {string} message @returns {boolean} */
function looksMethod(message) {
  return /(merge method|merging is not allowed|rebase merging is not allowed|squash merging is not allowed|merge commits are not allowed|method not allowed|not allowed to merge using|merge_method)/i.test(message)
}

/** @param {string} message @returns {boolean} */
function looksStale(message) {
  return /(head branch was modified|head branch has changed|head sha|head commit|head ref was modified|stale head|sha does not match|expected .* but got|no commits between|head branch was updated|non-fast-forward|fetch first)/i.test(message)
}

/**
 * Classify one sanitized failure message (Git push output, provider prose)
 * into the five-class vocabulary.
 * @param {unknown} rawMessage
 * @param {{ status?: number | null, secrets?: string[], op?: string }} [options]
 */
export function classifyForgeFailure(rawMessage, options = {}) {
  const message = redactForgeSecrets(rawMessage, options.secrets ?? [])
  const status = Number.isInteger(options.status) ? Number(options.status) : null
  if (looksAuth(message) || status === 401) {
    return new ForgeError('unauthenticated', message || 'authentication is required', { status, retryable: false })
  }
  if (looksMethod(message)) return new ForgeError('method-not-allowed', message || 'merge method is not allowed', { status, retryable: false })
  if (looksStale(message) || status === 409) return new ForgeError('stale-head', message || 'the change-request head moved', { status, retryable: false })
  if (looksProtected(message)) return new ForgeError('protected', message || 'the change request is protected or not mergeable', { status, retryable: false })
  if (looksNetwork(message) || status === 429 || (status !== null && status >= 500)) {
    return new ForgeError('unreachable', message || 'the provider is unreachable', { status, retryable: true })
  }
  if (status === 403 || status === 404) {
    return new ForgeError(status === 403 ? 'unauthenticated' : 'unreachable', message || `provider returned HTTP ${status}`, { status, retryable: false })
  }
  return null
}

/**
 * Map a GitHub REST/gh HTTP failure to a ForgeError. `message` must come from
 * the provider body (already stripped of tokens by the adapter).
 * @param {number} status
 * @param {unknown} message
 * @param {{ op?: string, secrets?: string[] }} [options]
 * @returns {ForgeError}
 */
export function classifyGitHubHttp(status, message, options = {}) {
  const text = redactForgeSecrets(message, options.secrets ?? []).trim()
  const lower = text.toLowerCase()
  const explicit = status === 200 ? null : classifyForgeFailure(text, { status: null, secrets: options.secrets ?? [] })
  // Order matters: a 405 "not mergeable" is protection/conflict, while a 405
  // naming the merge method is method-not-allowed; a 403 rate limit is
  // transient; a 422 "already exists" is an idempotent create collision the
  // caller reconciles with findByHead instead of surfacing as a blocker.
  if (status === 422 && /already exists|already been created|already open a pull request/i.test(lower)) {
    return new ForgeError('protected', text || 'a pull request for this head already exists', { status, details: { alreadyExists: true }, marker: 'already-exists' })
  }
  if (looksMethod(lower)) return new ForgeError('method-not-allowed', text || `HTTP ${status}: merge method not allowed`, { status })
  if (looksStale(lower) && status !== 401) return new ForgeError('stale-head', text || `HTTP ${status}: head moved`, { status })
  if (status === 401 || ((status === 403 || status === 404) && looksAuth(lower))) return new ForgeError('unauthenticated', text || `HTTP ${status}: authentication failed`, { status })
  if (status === 429 || (status === 403 && /rate limit|abuse|secondary rate/i.test(lower)) || status >= 500) {
    return new ForgeError('unreachable', text || `HTTP ${status}: provider unavailable`, { status, retryable: status !== 403 || /rate limit|abuse|secondary rate/i.test(lower) })
  }
  if (explicit) return explicit
  if (status === 0) {
    // gh CLI exits non-zero with prose instead of an HTTP status: classify the
    // same text, defaulting an opaque failure to unreachable (retryable only
    // when it looks transient).
    return new ForgeError(lower.includes('not found') ? 'unreachable' : 'unreachable', text || 'gh CLI request failed', { retryable: /timeout|timed out|try again|econn|network/i.test(lower) })
  }
  if (status === 403 || looksProtected(lower) || status === 405 || status === 422) {
    return new ForgeError('protected', text || `HTTP ${status}: blocked by repository protection or checks`, { status })
  }
  if (status === 409) return new ForgeError('stale-head', text || 'HTTP 409: head branch was modified', { status })
  if (status === 404) return new ForgeError('unreachable', text || 'HTTP 404: repository or change request not found or not visible to this credential', { status })
  if (looksNetwork(lower)) return new ForgeError('unreachable', text || `HTTP ${status}: provider unavailable`, { status, retryable: true })
  return new ForgeError('unreachable', text || `GitHub request failed with HTTP ${status}`, { status })
}

/**
 * Normalize any thrown value into a ForgeError. Never echoes raw secrets:
 * token shapes and URL userinfo are redacted before the message is kept.
 * @param {unknown} error
 * @param {string[]} [secrets]
 * @returns {ForgeError}
 */
export function toForgeError(error, secrets = []) {
  const candidate = /** @type {any} */ (error)
  const code = String(candidate?.code ?? '')
  const raw = String(candidate?.message ?? error)
  const message = redactForgeSecrets(raw, secrets)
  if (candidate && typeof candidate === 'object' && candidate.name === 'ForgeError' && FORGE_FAILURE_CLASSES.includes(candidate.failureClass)) {
    return new ForgeError(candidate.failureClass, message, {
      remedy: redactForgeSecrets(candidate.remedy, secrets),
      retryable: candidate.retryable === true,
      details: candidate.details,
      status: candidate.status,
      marker: candidate.marker,
    })
  }
  if (code === 'ENOENT') {
    return new ForgeError('unauthenticated', 'no GitHub credential is configured and the gh CLI is unavailable', { details: { code } })
  }
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'ABORT_ERR'].includes(code) || /fetch failed|network|socket|timeout/i.test(message)) {
    return new ForgeError('unreachable', message || 'network request failed', { retryable: true, details: { code } })
  }
  const classified = classifyForgeFailure(message, { secrets })
  if (classified) return classified
  return new ForgeError('unreachable', message || 'unknown forge failure', { details: { code } })
}

/**
 * Strip credential-shaped keys and secret text from structured details before
 * they can reach a blocker, error payload, activity row or persisted state.
 * @param {unknown} value
 * @param {string[]} [secrets]
 * @param {number} [depth]
 * @returns {any}
 */
export function sanitizeForgeDetails(value, secrets = [], depth = 0) {
  if (depth > 6) return undefined
  if (typeof value === 'string') return redactForgeSecrets(value, secrets)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map((entry) => sanitizeForgeDetails(entry, secrets, depth + 1)).filter((entry) => entry !== undefined)
  if (typeof value === 'object') {
    /** @type {Record<string, any>} */
    const out = {}
    for (const [key, entry] of Object.entries(/** @type {Record<string, any>} */ (value))) {
      if (/token|secret|password|passwd|credential|authorization|cookie/i.test(key)) continue
      const sanitized = sanitizeForgeDetails(entry, secrets, depth + 1)
      if (sanitized !== undefined) out[key] = sanitized
    }
    return out
  }
  return undefined
}

/**
 * Build the explicit blocker record every PR refusal returns. `code` equals
 * the failure class so callers can branch without parsing prose; `remedy`
 * is separate structured guidance and also appended to the detail text.
 * @param {unknown} error
 * @param {{ details?: Record<string, any>, secrets?: string[] }} [extra]
 */
export function forgeBlocker(error, extra = {}) {
  const failure = toForgeError(error, extra.secrets ?? [])
  const remedy = redactForgeSecrets(failure.remedy || FORGE_FAILURE_REMEDIES[/** @type {keyof typeof FORGE_FAILURE_REMEDIES} */ (failure.failureClass)], extra.secrets ?? [])
  const detail = `${redactForgeSecrets(failure.message, extra.secrets ?? [])}; remedy: ${remedy}`
  const mergedDetails = sanitizeForgeDetails({ ...(failure.details ?? {}), ...(extra.details ?? {}) }, extra.secrets ?? [])
  const hasDetails = mergedDetails && typeof mergedDetails === 'object' && Object.keys(mergedDetails).length > 0
  return {
    ...(FORGE_FAILURE_BLOCKER_CODES[/** @type {keyof typeof FORGE_FAILURE_BLOCKER_CODES} */ (failure.failureClass)] ?? { code: failure.failureClass }),
    class: failure.failureClass,
    detail,
    remedy,
    retryable: failure.retryable === true,
    ...(hasDetails ? { details: mergedDetails } : {}),
  }
}

/**
 * Validate one normalized provider change-request observation and fill the
 * identity subset persisted on missions. Returns null when invalid.
 * @param {any} observed
 * @param {{ provider?: string, repo?: string, number?: number }} [expected]
 * @returns {Record<string, any> | null}
 */
export function normalizeForgeObservation(observed, expected = {}) {
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return null
  const provider = observed.provider ?? expected.provider ?? 'github'
  if (!FORGE_PROVIDERS.includes(provider) || provider === 'none') return null
  const repo = observed.repo ?? expected.repo
  const number = observed.number ?? expected.number
  if (!isValidForgeRepo(repo) || !Number.isInteger(number) || number <= 0) return null
  if (!isValidPullRequestUrl(observed.url, { provider, repo, number })) return null
  if (!isFullSha(observed.headSha)) return null
  if (!isValidBranchRef(observed.baseRef)) return null
  const state = observed.state === 'merged' || observed.merged === true ? 'merged' : observed.state === 'closed' || observed.closed === true ? 'closed' : 'open'
  const merged = state === 'merged'
  let mergedCommit = null
  if (merged) {
    const commit = observed.mergedCommit ?? observed.mergeCommit ?? observed.headSha
    if (!isFullSha(commit)) return null
    mergedCommit = commit
  }
  const checks = normalizeChecks(observed.checks)
  const mergeable = typeof observed.mergeable === 'boolean' ? observed.mergeable : null
  const mergeableState = typeof observed.mergeableState === 'string' && observed.mergeableState.length <= 64 ? observed.mergeableState : null
  const observedMethods = /** @type {any} */ (observed).mergeMethods
  const mergeMethods = Array.isArray(observedMethods)
    ? observedMethods.filter((method) => FORGE_MERGE_METHODS.includes(method))
    : undefined
  return {
    provider,
    repo,
    number,
    url: observed.url,
    headSha: observed.headSha,
    baseRef: observed.baseRef,
    ...(typeof observed.headRef === 'string' && isValidBranchRef(observed.headRef) ? { headRef: observed.headRef } : {}),
    state,
    merged,
    ...(merged
      ? {
          mergedCommit,
          mergedAt: normalizeTime(observed.mergedAt),
          mergedBy: typeof observed.mergedBy === 'string' && observed.mergedBy.length <= 100 ? observed.mergedBy : null,
        }
      : {}),
    draft: observed.draft === true,
    mergeable,
    mergeableState,
    mergeReady: observed.mergeReady === true,
    protectedReason: typeof observed.protectedReason === 'string' && observed.protectedReason.length > 0 ? redactForgeSecrets(observed.protectedReason).slice(0, 500) : null,
    checks,
    ...(mergeMethods ? { mergeMethods: [...new Set(mergeMethods)] } : {}),
  }
}

/** @param {unknown} value */
function normalizeTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** @param {unknown} raw */
export function normalizeChecks(raw) {
  const empty = { total: 0, passing: 0, failing: 0, pending: 0, state: 'none' }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty
  /** @param {string} key */
  const pick = (key) => (Number.isInteger(/** @type {any} */ (raw)[key]) && /** @type {any} */ (raw)[key] >= 0 ? /** @type {any} */ (raw)[key] : 0)
  const total = pick('total')
  const passing = pick('passing')
  const failing = pick('failing')
  const pending = pick('pending')
  const computed = failing > 0 ? 'failing' : pending > 0 ? 'pending' : total > 0 && passing >= total ? 'passing' : total > 0 ? 'unknown' : 'none'
  const state = ['none', 'passing', 'failing', 'pending', 'unknown'].includes(/** @type {any} */ (raw).state) ? /** @type {any} */ (raw).state : computed
  return { total, passing, failing, pending, state }
}

/** Bounded public projection of a persisted PR record (never secrets; state holds none). @param {any} pr */
export function publicPrView(pr) {
  if (!pr || typeof pr !== 'object') return null
  return {
    provider: pr.provider,
    repo: pr.repo,
    number: pr.number,
    url: pr.url,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    ...(pr.headRef ? { headRef: pr.headRef } : {}),
    state: pr.state,
    ...(pr.checks ? { checks: pr.checks } : {}),
    ...(typeof pr.mergeable === 'boolean' ? { mergeable: pr.mergeable } : {}),
    ...(pr.mergeableState ? { mergeableState: pr.mergeableState } : {}),
    ...(pr.mergedCommit ? { mergedCommit: pr.mergedCommit } : {}),
    ...(pr.mergedBy ? { mergedBy: pr.mergedBy } : {}),
    ...(pr.stale ? { stale: pr.stale } : {}),
  }
}
