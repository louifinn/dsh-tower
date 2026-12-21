// ADR 0027 (#359): model assignment provenance and bounded descriptions.
//
// Pure read/validation helpers only. A stored assignment is additive optional
// state on a roster row (`modelAssignment`) and on a mission
// (`latestAssignment`). Rows written before M324 carry no such field and read
// as unknown; they stay valid without migration.
// @ts-check
import { MAX_MODEL_CANDIDATES, isPlainObject } from './model-pool.js'

/** Sources of the final actual/attempted candidate. */
export const MODEL_ASSIGNMENT_SOURCES = Object.freeze(['default', 'override', 'fallback'])

/** Outcomes of one selected candidate / the whole assignment. */
export const MODEL_ASSIGNMENT_OUTCOMES = Object.freeze(['started', 'failed'])

/** Bounded stored error text; longer text is truncated before persistence. */
export const MAX_ROUTING_ERROR_CHARS = 400

/** @param {unknown} value @returns {value is string} */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * Validate one stored model assignment. Strict about optional additive fields
 * so a corrupt state value is refused rather than silently misread.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidModelAssignment(value) {
  if (!isPlainObject(value)) return false
  if (!nonEmpty(value.requestedAlias) || !MODEL_ASSIGNMENT_SOURCES.includes(value.source)) return false
  if (!nonEmpty(value.alias) || typeof value.inherited !== 'boolean') return false
  if (!MODEL_ASSIGNMENT_OUTCOMES.includes(value.outcome)) return false
  if (typeof value.at !== 'number' || !Number.isFinite(value.at)) return false
  if (typeof value.provider !== 'string' && value.provider !== null) return false
  if (typeof value.model !== 'string' && value.model !== null) return false
  if (!value.inherited && (!nonEmpty(value.provider) || !nonEmpty(value.model))) return false
  if (value.reasoningEffort !== undefined && !nonEmpty(value.reasoningEffort)) return false
  if (value.maxTokens !== undefined && !(typeof value.maxTokens === 'number' && Number.isSafeInteger(value.maxTokens) && value.maxTokens >= 1)) return false
  if (!Array.isArray(value.attempts) || value.attempts.length === 0 || value.attempts.length > MAX_MODEL_CANDIDATES) return false
  const allowedKeys = new Set(['requestedAlias', 'source', 'alias', 'provider', 'model', 'reasoningEffort', 'maxTokens', 'inherited', 'attempts', 'outcome', 'at'])
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return false
  for (const attempt of value.attempts) {
    if (!isPlainObject(attempt)) return false
    if (!nonEmpty(attempt.alias) || typeof attempt.provider !== 'string' && attempt.provider !== null) return false
    if (typeof attempt.model !== 'string' && attempt.model !== null) return false
    if (!MODEL_ASSIGNMENT_OUTCOMES.includes(attempt.outcome)) return false
    if (attempt.code !== undefined && !nonEmpty(attempt.code)) return false
    if (attempt.at !== undefined && (typeof attempt.at !== 'number' || !Number.isFinite(attempt.at))) return false
    if (attempt.error !== undefined && (typeof attempt.error !== 'string' || attempt.error.length > MAX_ROUTING_ERROR_CHARS + 16)) return false
    if (attempt.outcome === 'failed' && !nonEmpty(attempt.code)) return false
    const keys = Object.keys(attempt)
    if (keys.some((key) => !['alias', 'provider', 'model', 'outcome', 'code', 'error', 'at'].includes(key))) return false
  }
  return true
}

/**
 * Inspection view of a stored assignment. Missing/malformed/legacy rows read as
 * an explicit unknown marker; recorded rows carry known:true plus a detached
 * copy. The view never mutates state.
 * @param {unknown} stored
 * @returns {{ known: false, status: 'unknown' } | ({ known: true, status: 'recorded' } & Record<string, any>)}
 */
export function modelAssignmentView(stored) {
  // Idempotent for an already-projected roster row (the table view annotates
  // rows before the single-agent summary reads them again).
  if (isPlainObject(stored) && stored.known === true && stored.status === 'recorded') {
    const { known: _known, status: _status, ...rest } = stored
    if (isValidModelAssignment(rest)) return { known: true, status: 'recorded', ...JSON.parse(JSON.stringify(rest)) }
  }
  if (!isValidModelAssignment(stored)) return { known: false, status: 'unknown' }
  return { known: true, status: 'recorded', ...JSON.parse(JSON.stringify(stored)) }
}

/**
 * Remove likely credentials and collapse control whitespace from an error
 * message before it is persisted, rendered in activity or returned in details.
 * Host error text is never trusted to be secret-free.
 * @param {unknown} error
 * @param {number} [maxChars]
 * @returns {string}
 */
export function sanitizeRoutingError(error, maxChars = MAX_ROUTING_ERROR_CHARS) {
  let text = error instanceof Error ? String(error.message ?? error) : typeof error === 'object' && error !== null ? String(/** @type {any} */ (error).message ?? error) : String(error ?? '')
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (text.length === 0) text = 'unknown error'
  const limit = Number.isFinite(maxChars) && maxChars >= 8 ? Math.floor(maxChars) : MAX_ROUTING_ERROR_CHARS
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text
}

/**
 * Best-effort truthful parent delegation options, mirroring installed DSH
 * 0.3.0-rc.4 `parentAgentOptionsForDelegation(parent)`: the parent's live
 * `model.current()` supplies provider/model/reasoningEffort (a recorded choice
 * may omit a defaulted effort), while `maxTokens` is a created Agent option on
 * `parent.options` and is never part of the `ModelSelection` returned by
 * `current()`. If the Host exposes neither route source, provider/model stay
 * null (known to be inherited, route unknown). Never uses the Host
 * `defaultModel`.
 * @param {any} agent
 * @returns {{ provider: string | null, model: string | null, reasoningEffort?: string, maxTokens?: number }}
 */
export function readInheritedParentRoute(agent) {
  /** @type {number | undefined} */
  let maxTokens
  try {
    const options = agent?.options
    if (typeof options?.maxTokens === 'number' && Number.isSafeInteger(options.maxTokens) && options.maxTokens >= 1) maxTokens = options.maxTokens
  } catch {
    // Best effort only: an opaque options accessor leaves maxTokens unknown.
  }
  /** @type {string | null} */
  let provider = null
  /** @type {string | null} */
  let model = null
  /** @type {string | undefined} */
  let reasoningEffort
  let currentDecided = false
  try {
    if (typeof agent?.model?.current === 'function') {
      const current = agent.model.current()
      currentDecided = true
      if (current && nonEmpty(current.provider) && nonEmpty(current.model)) {
        provider = current.provider
        model = current.model
        if (nonEmpty(current.reasoningEffort)) reasoningEffort = current.reasoningEffort
      }
    }
  } catch {
    // Treat a throwing live accessor like an older/fake embedder without one:
    // fall back below to the plain created options when they carry a route.
    currentDecided = false
  }
  if (!currentDecided) {
    try {
      const options = agent?.options
      if (options && nonEmpty(options.provider) && nonEmpty(options.model)) {
        provider = options.provider
        model = options.model
        if (nonEmpty(options.reasoningEffort)) reasoningEffort = options.reasoningEffort
      }
    } catch {
      // Same best-effort boundary as above.
    }
  }
  /** @type {{ provider: string | null, model: string | null, reasoningEffort?: string, maxTokens?: number }} */
  const out = { provider, model }
  if (reasoningEffort !== undefined) out.reasoningEffort = reasoningEffort
  if (maxTokens !== undefined) out.maxTokens = maxTokens
  return out
}

/**
 * Effective child options after the Host's `resolveChildAgentOptions(parent,
 * requested, depth)` merge (DSH 0.3.0-rc.4), used to record what the child
 * actually runs with rather than only the alias's explicit fields. The parent
 * route/effort/maxTokens are inherited by `inherit`; an explicit alias always
 * wins provider/model and its named reasoningEffort/maxTokens, keeps a parent
 * maxTokens it does not override, and keeps parent reasoningEffort only when
 * the resolved provider/model route is unchanged and the alias names no effort.
 * @param {any} candidate
 * @param {{ provider?: string | null, model?: string | null, reasoningEffort?: string, maxTokens?: number }} [parentOptions]
 * @returns {{ provider: string | null, model: string | null, reasoningEffort?: string, maxTokens?: number }}
 */
export function resolveEffectiveChildRoute(candidate, parentOptions = { provider: null, model: null }) {
  const parentProvider = nonEmpty(parentOptions.provider) ? parentOptions.provider : undefined
  const parentModel = nonEmpty(parentOptions.model) ? parentOptions.model : undefined
  /** @type {number | undefined} */
  let parentMaxTokens
  if (typeof parentOptions.maxTokens === 'number' && Number.isSafeInteger(parentOptions.maxTokens) && parentOptions.maxTokens >= 1) parentMaxTokens = parentOptions.maxTokens
  if (candidate?.inherited === true) {
    /** @type {{ provider: string | null, model: string | null, reasoningEffort?: string, maxTokens?: number }} */
    const inherited = { provider: parentProvider ?? null, model: parentModel ?? null }
    if (nonEmpty(parentOptions.reasoningEffort)) inherited.reasoningEffort = parentOptions.reasoningEffort
    if (parentMaxTokens !== undefined) inherited.maxTokens = parentMaxTokens
    return inherited
  }
  const requested = isPlainObject(candidate?.options) ? candidate.options : {}
  const provider = nonEmpty(requested.provider) ? requested.provider : parentProvider ?? null
  const model = nonEmpty(requested.model) ? requested.model : parentModel ?? null
  /** @type {{ provider: string | null, model: string | null, reasoningEffort?: string, maxTokens?: number }} */
  const effective = { provider, model }
  if (nonEmpty(requested.reasoningEffort)) {
    effective.reasoningEffort = requested.reasoningEffort
  } else {
    const routeChanged = provider !== (parentProvider ?? null) || model !== (parentModel ?? null)
    if (!routeChanged && nonEmpty(parentOptions.reasoningEffort)) effective.reasoningEffort = parentOptions.reasoningEffort
  }
  let maxTokens
  if (typeof requested.maxTokens === 'number' && Number.isSafeInteger(requested.maxTokens) && requested.maxTokens >= 1) maxTokens = requested.maxTokens
  else if (parentMaxTokens !== undefined) maxTokens = parentMaxTokens
  if (maxTokens !== undefined) effective.maxTokens = maxTokens
  return effective
}

/** @param {any} attempt */
function attemptText(attempt) {
  const route = attempt.provider && attempt.model ? ` ${attempt.provider}/${attempt.model}` : ''
  const failure = attempt.outcome === 'failed' ? ` failed [${attempt.code}]${attempt.error ? `: ${attempt.error}` : ''}` : ' started'
  return `${attempt.alias}${route}:${failure}`
}

/**
 * One bounded activity/audit line for a model assignment. Includes every
 * attempt and failure code when fallback happened or the assignment failed.
 * @param {unknown} assignment
 * @returns {string}
 */
export function describeModelAssignment(assignment) {
  if (!isValidModelAssignment(assignment)) return 'model assignment unknown (no recorded model provenance)'
  const actual = /** @type {Record<string, any>} */ (assignment)
  const actualRoute = actual.provider && actual.model ? `${actual.provider}/${actual.model}` : actual.inherited ? 'parent session model' : 'unknown route'
  const effort = actual.reasoningEffort !== undefined ? `, reasoningEffort ${actual.reasoningEffort}` : ''
  const maxTokens = actual.maxTokens !== undefined ? `, maxTokens ${actual.maxTokens}` : ''
  const head = `model requested "${actual.requestedAlias}" via ${actual.source}: ${actual.outcome === 'started' ? 'started' : 'failed'} alias "${actual.alias}" (${actualRoute}${effort}${maxTokens})`
  if (actual.attempts.length <= 1 && actual.outcome === 'started') return head
  const attempts = actual.attempts.map((/** @type {any} */ attempt, /** @type {number} */ index) => `[${index + 1}] ${attemptText(attempt)}`).join('; ')
  const text = `${head}; attempts: ${attempts}`
  return text.length > 1200 ? `${text.slice(0, 1197)}...` : text
}
