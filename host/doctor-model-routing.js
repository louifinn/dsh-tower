// ADR 0027 (#359): read-only doctor row for the profile model pool and routing.
//
// Fails for invalid pool/default/fallback/rule configuration, removed 2.x
// spawn.*Model keys, a pool alias outside the live Host allowed-route set, or
// a present-but-invalid Host subagentModelSelection configuration (fail closed).
// Catalog membership is advisory (warn only) because adapters may accept
// unlisted models and the actual spawn remains authoritative. Never writes,
// never reads the Host defaultModel, never throws into doctor.
// @ts-check
import { inspectSpawnRoutingConfig, assertSpawnConfigAllowed, isPlainObject, allowedRoutesSummary } from '../domain/routing/model-pool.js'
import { sanitizeRoutingError } from '../domain/routing/provenance.js'
import { inspectHostModelCatalog, readHostModelSelection } from './model-routing.js'

const CHECK_ID = 'model-routing'

/** @param {'pass'|'warn'|'fail'} status @param {string} detail @param {string} [action] */
function row(status, detail, action) {
  return { id: CHECK_ID, status, detail, ...(action ? { action } : {}) }
}

/** @param {string} text @param {number} max */
function bound(text, max) {
  const value = String(text ?? '')
  return value.length > max ? `${value.slice(0, max - 3)}...` : value
}

/**
 * @param {{ ctx: any, config?: any, profile?: any }} input
 * @returns {Promise<{ id: string, status: 'pass'|'warn'|'fail', detail: string, action?: string }>}
 */
export async function modelRoutingCheck({ ctx, config, profile }) {
  try {
    const effectiveSpawn = isPlainObject(config?.spawn) ? config.spawn : {}
    const rawProfile = isPlainObject(profile) ? profile : {}
    const rawProfileSpawn = isPlainObject(rawProfile.spawn) ? rawProfile.spawn : undefined
    /** @type {Map<string, { code: string, message: string, nextAction?: string }>} */
    const problems = new Map()
    for (const problem of inspectSpawnRoutingConfig(effectiveSpawn, { label: 'effective config' }).problems) {
      problems.set(`${problem.code}:${problem.message}`, problem)
    }
    if (rawProfileSpawn !== undefined) {
      for (const problem of inspectSpawnRoutingConfig(rawProfileSpawn, { label: 'profile config' }).problems) {
        problems.set(`${problem.code}:${problem.message}`, problem)
      }
    }
    const configProblems = [...problems.values()]
    let policy
    try {
      policy = readHostModelSelection(ctx)
    } catch (error) {
      policy = { mode: 'invalid', routes: [], reason: 'Host subagent model selection policy lookup failed', error: sanitizeRoutingError(error) }
    }
    let policyError = null
    if (configProblems.length === 0) {
      try {
        assertSpawnConfigAllowed(effectiveSpawn, policy, { label: 'config' })
      } catch (error) {
        policyError = error
      }
    }
    const models = isPlainObject(effectiveSpawn.models) ? effectiveSpawn.models : {}
    const aliases = Object.keys(models)
    const defaults = isPlainObject(effectiveSpawn.defaults) ? effectiveSpawn.defaults : {}
    const rule = isPlainObject(effectiveSpawn.rule) ? effectiveSpawn.rule : {}
    const ruleEnabled = rule.enabled === true
    const ruleChars = typeof rule.text === 'string' ? rule.text.length : 0
    const policyText = policy.mode === 'enforced'
      ? `Host allowed routes enforced (${allowedRoutesSummary(policy)})`
      : policy.mode === 'disabled'
        ? 'Host model selection disabled'
        : policy.mode === 'invalid'
          ? `Host model selection invalid (fail closed: ${bound(policy.reason ?? 'validation failed', 120)})`
          : `Host allowed-route policy unavailable (${bound(policy.reason ?? 'service not mounted', 140)}); spawn remains authoritative`
    const facts = [
      `model pool: ${aliases.length} alias${aliases.length === 1 ? '' : 'es'}${aliases.length > 0 ? ` (${bound(aliases.slice(0, 12).join(', '), 220)}${aliases.length > 12 ? ', ...' : ''})` : ''}`,
      `defaults: worker=${defaults.worker ?? 'inherit(omitted)'}, reviewer=${defaults.reviewer ?? 'inherit(omitted)'}, survey=${defaults.survey ?? 'inherit(omitted)'}`,
      `followMain=${effectiveSpawn.followMain === true}`,
      `rule=${ruleEnabled ? `enabled(${ruleChars} chars)` : 'disabled'}`,
      `agentCanEditRule=${effectiveSpawn.agentCanEditRule === true}`,
      policyText,
    ].join('; ')
    if (configProblems.length > 0) {
      const first = configProblems[0]
      const listed = configProblems.slice(0, 4).map((problem) => `[${problem.code}] ${problem.message}`).join(' | ')
      return row('fail', bound(`invalid model routing config: ${listed}${configProblems.length > 4 ? ` (+${configProblems.length - 4} more)` : ''}`, 1400), first.nextAction ?? 'fix spawn.models/defaults/followMain/rule in the Tower profile (removed spawn.workerModel/reviewerModel/surveyModel keys migrate to spawn.models + spawn.defaults)')
    }
    if (policyError) {
      return row('fail', bound(`invalid model routing config: ${policyError.message}`, 1400), policyError.nextAction ?? 'change the disallowed spawn.models route or the Host allowed models, then retry')
    }
    // Defensive: an invalid policy must never reach the advisory/pass branches.
    if (policy.mode === 'invalid') {
      return row('fail', bound(`invalid model routing config: [tower:model-selection-invalid] Host subagent model selection configuration is invalid (fail closed): ${policy.reason ?? 'validation failed'}${policy.error ? `; ${policy.error}` : ''}`, 1400), 'fix the Host subagentModelSelection setting: provide a non-empty list of valid unique provider/model entries in allowedModels or disable enabled model selection; Tower accepts no explicit model route while it is invalid')
    }
    // Best-effort advisory catalog check. Only valid provider/model pairs are probed.
    const routes = []
    for (const alias of aliases) {
      const route = models[alias]
      if (isPlainObject(route) && typeof route.provider === 'string' && typeof route.model === 'string') {
        routes.push({ provider: route.provider, model: route.model })
      }
    }
    const catalog = await inspectHostModelCatalog(ctx, routes)
    if (catalog.status === 'unavailable') {
      return row('warn', bound(`${facts}; Host model catalog unavailable (${catalog.reason}); spawn remains authoritative`, 1400), 'ensure the Host llm catalog service is mounted if you want advisory model listing; spawn checks the actual route')
    }
    if (catalog.status === 'advisory') {
      const unlisted = catalog.unlisted.slice(0, 6).map((entry) => `${bound(entry.provider, 60)}/${bound(entry.model, 80)}: ${entry.reason}`).join('; ')
      const more = catalog.unlisted.length > 6 ? ` (+${catalog.unlisted.length - 6} more)` : ''
      return row('warn', bound(`${facts}; Host catalog advisory: ${unlisted}${more}; catalog membership is advisory and spawn remains authoritative`, 1400), 'verify the provider/model ids and provider availability; adapters may accept unlisted models, so this warning does not block spawn')
    }
    return row('pass', bound(`${facts}; Host catalog: ${routes.length} route(s) listed`, 1400))
  } catch (error) {
    return row('warn', `model routing check could not complete: ${bound(sanitizeRoutingError(error), 500)}`, 'inspect the Tower profile spawn.models/defaults and retry doctor')
  }
}
