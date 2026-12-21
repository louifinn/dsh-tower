// ADR 0027 (#359): bounded direct fallback error classification and reporting.
//
// Pure policy. Only a spawn-time model resolution/route/pre-start failure may
// advance to the next direct candidate. Argument, ACL, domain, cancellation and
// post-start failures never trigger fallback. A started child is never switched:
// the caller stops calling this module once startActivation returns a child id.
// @ts-check
import { TowerToolError } from '../errors.js'
import { isPlainObject, modelRouteDeniedRemedy } from './model-pool.js'
import { MAX_ROUTING_ERROR_CHARS, resolveEffectiveChildRoute, sanitizeRoutingError } from './provenance.js'

// Positive classification against installed DSH 0.3.0-rc.4 taxonomies. Only a
// model/provider/route/capacity failure for this candidate may advance to a
// different alias. A capability/validation/admission/continuation/persistence
// SubagentError or an argument/config LlmError is never fallback-eligible: it
// keeps its original code and is rethrown unchanged.
const SUBAGENT_ROUTE_CODES = new Set([
  'MODEL_ROUTE_NOT_ALLOWED',
  'MODEL_UNAVAILABLE',
  'LLM_PROVIDER_NOT_FOUND',
  'MODEL_DOES_NOT_SUPPORT_IMAGES',
])
const LLM_ROUTE_CODES = new Set([
  // Provider route, credentials, quota and availability.
  'AUTH',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL',
  'NO_CREDENTIAL_STORE',
  'ACCOUNT_QUOTA',
  'QUOTA',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'NO_ADAPTER',
  // Exact model id / route metadata / request options that another direct alias may satisfy.
  'MODEL_UNSUPPORTED',
  'UNKNOWN_MODEL',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_REASONING',
  'INVALID_MODEL_MAX_TOKENS',
  'UNSUPPORTED_REASONING_EFFORT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_CONTENT',
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_OFFLOAD_REQUIRED',
])
// Attempt-ledger label for an untyped, non-route error with no stable code of
// its own; it is not a TowerToolError/blocker catalogue code.
const OPAQUE_PRE_START_CODE = 'spawn-pre-start-failed'
const ROUTE_MESSAGE = /model|provider|\bllm\b|\broute\b|quota|rate.?limit|too many requests|overload|capacity|unavailable|\b(?:429|5\d\d)\b|unauthori[sz]ed|credentials?|authentication|not found|unsupported|context (?:length|window)|token limit/i
const NON_ROUTE_MESSAGE = /preset|max.?depth|parent|delegat(?:ion|e)|permission|not authori[sz]ed|unauthori[sz]ed|forbidden|invalid (?:argument|parameter|option|request|input)|missing required|requires? exactly|unsupported (?:field|option|configuration|capability)|already exists|not allowed to/i

/**
 * Classify one error thrown while resolving or starting a candidate child,
 * before `startActivation` has returned a child id.
 *
 * - TowerToolError (argument, ACL, domain, cancellation, deadline, internal
 *   validation) never triggers fallback and is rethrown unchanged.
 * - Abort/cancel errors never trigger fallback.
 * - Known Host SubagentError codes are eligible only for explicit child model
 *   route/availability failures; capability, admission, validation,
 *   continuation and persistence codes are non-route and keep their own code.
 * - Known Host LlmError codes are eligible only for provider/credential/quota/
 *   availability or exact-model/option failures; request/config/argument codes
 *   are non-route.
 * - An untyped error with no recognized code is eligible only when its message
 *   positively identifies a model/provider/route/quota/availability failure and
 *   not a validation/preset/capability failure. Everything else fails closed.
 *
 * @param {any} error
 * @returns {{ fallbackEligible: boolean, code: string, message: string }}
 */
export function classifyActivationFailure(error) {
  const rawCode = typeof error?.code === 'string' && error.code.length > 0
    ? error.code
    : typeof error?.cause?.code === 'string' && error.cause.code.length > 0
      ? error.cause.code
      : ''
  const message = sanitizeRoutingError(error)
  const name = typeof error?.name === 'string' ? error.name : ''
  if (error instanceof TowerToolError || name === 'TowerToolError') {
    return { fallbackEligible: false, code: rawCode || 'tool-internal', message }
  }
  if (name === 'AbortError' || rawCode === 'ABORT_ERR' || rawCode === 'ASK_CANCELLED' || rawCode === 'ASK_ABORTED' || rawCode === 'ABORTED' || rawCode === 'CANCELLED' || /^(?:cancel|abort)/i.test(rawCode) || /^\s*(?:tower_spawn was cancelled|cancelled\b)/i.test(message)) {
    return { fallbackEligible: false, code: rawCode || 'cancelled', message }
  }
  if (rawCode !== '') {
    const routeCode = SUBAGENT_ROUTE_CODES.has(rawCode) || LLM_ROUTE_CODES.has(rawCode) || /^HTTP_\d+$/.test(rawCode)
    if (routeCode) return { fallbackEligible: true, code: rawCode, message }
    // Every other typed Host error (UNSUPPORTED_CAPABILITY,
    // CONTINUATION_UNAVAILABLE, UNAUTHORIZED, PRESET_*, MODEL_SELECTION_DISABLED,
    // INVALID_MODEL_SELECTION_SETTINGS, INVALID_REQUEST, INVALID_DEPTH, ...) is
    // a validation/capability/admission failure that retrying another alias
    // cannot fix. Keep its own code and original error.
    return { fallbackEligible: false, code: rawCode, message }
  }
  if (name === 'SubagentError' || name === 'LlmError') {
    return { fallbackEligible: false, code: OPAQUE_PRE_START_CODE, message }
  }
  if (NON_ROUTE_MESSAGE.test(message) || !ROUTE_MESSAGE.test(message)) {
    return { fallbackEligible: false, code: OPAQUE_PRE_START_CODE, message }
  }
  return { fallbackEligible: true, code: 'model-route-unavailable', message }
}

/**
 * Create a fresh mutable assignment accumulator for one spawn. Stored shape is
 * exactly what isValidModelAssignment accepts.
 * @param {{ plan: any, now?: number }} input
 */
export function createModelAssignment({ plan, now = Date.now() }) {
  return {
    requestedAlias: plan.requestedAlias,
    source: plan.requestedSource,
    alias: plan.requestedAlias,
    provider: null,
    model: null,
    inherited: false,
    attempts: [],
    outcome: 'failed',
    at: now,
  }
}

/**
 * Record one failed activation attempt on a mutable assignment accumulator.
 * The assignment's actual/attempted fields follow the final candidate tried;
 * `source` becomes `fallback` once any later direct candidate is used.
 * @param {any} assignment
 * @param {any} candidate
 * @param {{ code: string, message: string, error?: unknown }} failure
 */
export function recordFailedAttempt(assignment, candidate, failure) {
  const code = typeof failure.code === 'string' && failure.code.length > 0 ? failure.code.slice(0, 80) : 'model-route-unavailable'
  const error = sanitizeRoutingError(failure.message ?? failure.error ?? 'model route failed', MAX_ROUTING_ERROR_CHARS)
  assignment.alias = candidate.alias
  assignment.source = candidate.index > 0 ? 'fallback' : assignment.source
  // F324-1: an inherit candidate legitimately has no provider/model of its own
  // and no resolved parent route when it fails. Keep inherited:true so the
  // failed provenance is a valid recorded assignment instead of being dropped.
  assignment.inherited = candidate.inherited === true
  assignment.provider = candidate.provider ?? null
  assignment.model = candidate.model ?? null
  delete assignment.reasoningEffort
  delete assignment.maxTokens
  if (candidate.reasoningEffort !== undefined) assignment.reasoningEffort = candidate.reasoningEffort
  if (candidate.maxTokens !== undefined) assignment.maxTokens = candidate.maxTokens
  assignment.attempts.push({
    alias: candidate.alias,
    provider: candidate.provider ?? null,
    model: candidate.model ?? null,
    outcome: 'failed',
    code,
    error,
    at: Date.now(),
  })
}

/**
 * Record the successful start of one candidate. The registered child is never
 * switched afterwards; later outcome events leave this assignment untouched.
 * @param {any} assignment
 * @param {any} candidate
 * @param {{ provider: string | null, model: string | null, reasoningEffort?: string, maxTokens?: number }} [inheritedParent]
 */
export function recordStartedAttempt(assignment, candidate, inheritedParent = { provider: null, model: null }) {
  const inherited = candidate.inherited === true
  // F324-2: record the effective child route after the same Host merge
  // resolveChildAgentOptions performs, including inherited maxTokens and
  // same-route reasoningEffort, not only the fields named by the alias.
  const effective = resolveEffectiveChildRoute(candidate, inheritedParent)
  assignment.alias = candidate.alias
  assignment.source = candidate.index > 0 ? 'fallback' : assignment.source
  assignment.inherited = inherited
  assignment.provider = effective.provider
  assignment.model = effective.model
  delete assignment.reasoningEffort
  delete assignment.maxTokens
  if (effective.reasoningEffort !== undefined) assignment.reasoningEffort = effective.reasoningEffort
  if (effective.maxTokens !== undefined) assignment.maxTokens = effective.maxTokens
  assignment.attempts.push({
    alias: candidate.alias,
    provider: effective.provider,
    model: effective.model,
    outcome: 'started',
    at: Date.now(),
  })
  assignment.outcome = 'started'
  return assignment
}

/** @param {any} assignment */
function boundedAttempts(assignment) {
  return assignment.attempts.map((attempt) => ({ ...attempt }))
}

/**
 * Final cross-attempt error after no direct candidate started. Includes every
 * attempt and failure code, the requested alias/source, the final candidate's
 * route and an alias-named remedy; never includes unsanitized error text.
 * @param {{ assignment: any, policy?: any }} input
 * @returns {TowerToolError}
 */
export function buildModelRoutingError({ assignment, policy }) {
  const attempts = Array.isArray(assignment?.attempts) ? assignment.attempts : []
  const count = attempts.length
  const last = attempts[count - 1] ?? null
  const code = count > 1
    ? 'model-fallback-exhausted'
    : last?.code === 'model-route-not-allowed'
      ? 'model-route-not-allowed'
      : 'model-route-unavailable'
  const requested = String(assignment?.requestedAlias ?? 'unknown')
  const summary = attempts.map((attempt, index) => {
    const route = attempt.provider && attempt.model ? ` (${attempt.provider}/${attempt.model})` : ''
    return `[${index + 1}] ${attempt.alias}${route}: failed [${attempt.code}] ${attempt.error ?? 'model route failed'}`
  }).join('; ')
  const message = `model routing for requested alias "${requested}" via ${String(assignment?.source ?? 'default')} failed after ${count} attempt(s): ${summary || 'no candidate was attempted'}`
  let nextAction
  if (code === 'model-route-not-allowed') {
    nextAction = modelRouteDeniedRemedy({
      alias: requested,
      provider: last?.provider,
      model: last?.model,
      policy,
    })
  } else if (code === 'model-route-unavailable') {
    nextAction = `retry the spawn when provider "${String(last?.provider ?? 'unknown')}" is available, or define a direct fallback list under spawn.models.${requested}.fallback naming other configured aliases (at most 4 candidates including the primary), then retry`
  } else {
    nextAction = `check every recorded attempt for alias "${requested}", retry when a provider is available, or adjust spawn.models.${requested}.fallback to direct aliases that can serve this route (at most 4 candidates including the primary)`
  }
  const details = {
    requestedAlias: requested,
    source: assignment?.source ?? null,
    finalCode: code,
    attempts: boundedAttempts(assignment),
    modelAssignment: assignment,
  }
  return new TowerToolError(code, message, { nextAction, details })
}

/**
 * Extract the assignment attached to a routing error, if any. Used by the app
 * catch path to persist failed-provenance on the roster/mission rows.
 * @param {any} error
 */
export function assignmentFromRoutingError(error) {
  const fromDetails = error?.details?.modelAssignment
  if (isPlainObject(fromDetails)) return fromDetails
  const attached = error?.modelAssignment
  return isPlainObject(attached) ? attached : null
}
