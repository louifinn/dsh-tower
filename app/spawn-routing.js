// ADR 0027 (#359): spawn-time activation with bounded direct model fallback.
//
// Boundary of the fallback: this helper is called ONLY for a new child start,
// after the roster reservation and before a child id is returned. It calls
// `startActivation` for at most the plan's four deduplicated direct candidates.
// Once `startActivation` returns, the helper returns and nobody switches that
// child again; later result rejections or deaths are ordinary child outcomes.
// Argument/ACL/domain validation happens earlier and TowerToolError is never
// fallback-eligible, so those refusals cannot advance the chain.
import { TowerToolError } from '../domain/errors.js'
import { isAllowedModelRoute, modelRouteDeniedRemedy, modelSelectionInvalidError } from '../domain/routing/model-pool.js'
import {
  buildModelRoutingError,
  classifyActivationFailure,
  createModelAssignment,
  recordFailedAttempt,
  recordStartedAttempt,
} from '../domain/routing/fallback.js'
import { readInheritedParentRoute, sanitizeRoutingError } from '../domain/routing/provenance.js'
import { buildActivationSpec } from './host-contract.js'

/** @param {any} error @param {any} assignment */
function attachAssignment(error, assignment) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function')) return
  try {
    Object.defineProperty(error, 'modelAssignment', { value: assignment, enumerable: false, configurable: true, writable: true })
  } catch {
    try {
      error.modelAssignment = assignment
    } catch {
      // A frozen Host error keeps its original shape; only provenance attach is skipped.
    }
  }
}

/**
 * F324-3: a non-route typed Host failure keeps its own code end to end. Tower
 * errors and cancellation/abort signals are rethrown untouched. A typed Host
 * SubagentError/LlmError code (for example rc.4 UNSUPPORTED_CAPABILITY or
 * CONTINUATION_UNAVAILABLE) is wrapped once in a TowerToolError with that same
 * code and cause, so the facade reports the real refusal instead of rewriting
 * it to model-route-unavailable, model-fallback-exhausted or tool-internal.
 * @param {any} error
 * @param {any} assignment
 * @param {{ code: string }} decision
 */
function preserveNonRouteFailure(error, assignment, decision) {
  if (error instanceof TowerToolError || error?.name === 'AbortError') return error
  // Only the installed Host's typed model/subagent errors are translated to a
  // same-code Tower refusal. Unrelated Node/system errors keep their original
  // class and code exactly as before routing existed.
  if (error?.name !== 'SubagentError' && error?.name !== 'LlmError') return error
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : ''
  if (code === '' || decision.code === 'cancelled' || /^(?:cancel|abort)/i.test(code)) return error
  return new TowerToolError(code, sanitizeRoutingError(error, 800), {
    cause: error,
    details: { modelAssignment: assignment, nonRoute: true, hostErrorName: error.name },
  })
}

/**
 * Start one child using the ordered candidates of a pure routing plan.
 * @param {{
 *   subagents: any,
 *   provider: string,
 *   label: string,
 *   name?: string,
 *   baseRequest: Record<string, any>,
 *   exec: any,
 *   signal?: any,
 *   plan: { requestedAlias: string, requestedSource: 'override' | 'default', slot: string, candidates: any[] },
 *   readPolicy?: (() => any) | null,
 * }} input
 * @returns {Promise<{ activation: any, assignment: any, agentOptions: Record<string, any> }>}
 */
export async function startActivationWithFallback(input) {
  const { subagents, provider, label, name, baseRequest, exec, signal, plan } = input
  const readPolicy = typeof input.readPolicy === 'function' ? input.readPolicy : () => ({ mode: 'unavailable', routes: [] })
  const inheritedParent = readInheritedParentRoute(exec?.agent)
  const assignment = createModelAssignment({ plan })
  for (const candidate of plan.candidates) {
    let policy = { mode: 'unavailable', routes: [] }
    try {
      policy = readPolicy() ?? policy
    } catch (error) {
      policy = { mode: 'invalid', routes: [], reason: 'Host subagent model selection policy lookup threw during spawn', error: sanitizeRoutingError(error) }
    }
    // F324-4: present-but-invalid Host selection fails closed before any model
    // candidate is sent to startActivation; it is not an unrestricted policy.
    if (policy?.mode === 'invalid') throw modelSelectionInvalidError(policy, { label: 'Tower spawn' })
    if (!candidate.inherited && !isAllowedModelRoute(candidate, policy)) {
      const message = sanitizeRoutingError(
        `route ${String(candidate.provider)}/${String(candidate.model)} is outside the Host subagent model selection allowed routes; remedy: ${modelRouteDeniedRemedy({ alias: candidate.alias, provider: candidate.provider, model: candidate.model, policy })}`,
      )
      recordFailedAttempt(assignment, candidate, { code: 'model-route-not-allowed', message })
      continue
    }
    const request = { ...baseRequest }
    const agentOptions = candidate.inherited ? {} : { ...(candidate.options ?? {}) }
    if (Object.keys(agentOptions).length > 0) request.agentOptions = agentOptions
    let activation
    try {
      activation = await subagents.startActivation(
        buildActivationSpec(subagents, { provider, label, ...(name ? { name } : {}), request, signal }),
      )
    } catch (error) {
      const decision = classifyActivationFailure(error)
      recordFailedAttempt(assignment, candidate, { code: decision.code, message: decision.message })
      if (!decision.fallbackEligible) {
        attachAssignment(error, assignment)
        throw preserveNonRouteFailure(error, assignment, decision)
      }
      continue
    }
    // The child is registered/started now. Never switch it, even if its later
    // result rejects or the provider reports quota errors on a subsequent turn.
    recordStartedAttempt(assignment, candidate, inheritedParent)
    return { activation, assignment, agentOptions }
  }
  let finalPolicy = { mode: 'unavailable', routes: [] }
  try {
    finalPolicy = readPolicy() ?? finalPolicy
  } catch (error) {
    finalPolicy = { mode: 'invalid', routes: [], reason: 'Host subagent model selection policy lookup threw during spawn', error: sanitizeRoutingError(error) }
  }
  if (finalPolicy?.mode === 'invalid') throw modelSelectionInvalidError(finalPolicy, { label: 'Tower spawn' })
  throw buildModelRoutingError({ assignment, policy: finalPolicy })
}
