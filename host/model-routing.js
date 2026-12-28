// ADR 0027 (#359): Host adapters for model routing.
//
// - readHostModelSelection(ctx) reads the installed Host 0.4.0-rc.1
//   `subagentModelSelection` service (measured identical to 0.3.0-rc.4 in
//   @deepseek-ai/dsh-tool-subagent). `allowedRoutes()` is the only policy
//   source; `defaultRoute()` / `defaultModel` is deliberately never read.
// - inspectHostModelCatalog(ctx, routes) is the best-effort advisory catalog
//   probe used by doctor. It calls `ctx.llm.listProviders()` when present and
//   `ctx.llm.listModels(provider)` per provider; unlisted models and catalog
//   errors are advisory because adapters may accept unlisted ids and the actual
//   spawn remains authoritative.
// - registerModelRoutingContext(ctx) contributes the bounded live runtime
//   context to `ctx.systemPrompt` outside the tower_script schema, with
//   interpolation disabled and a required operational context entry.
// @ts-check
import { runtimeConfig } from './config.js'
import { isPlainObject } from '../domain/routing/model-pool.js'
import { sanitizeRoutingError } from '../domain/routing/provenance.js'
import {
  MODEL_ROUTING_CONTEXT_NAME,
  MODEL_ROUTING_CONTEXT_ORDER,
  renderModelRoutingContext,
} from '../domain/routing/context.js'

/**
 * @typedef {{ mode: 'disabled' | 'enforced' | 'unavailable' | 'invalid', routes: { provider: string, model: string }[], reason?: string, code?: string, error?: string }} HostModelSelectionRead
 */

/** @param {any} error @param {string} fallback @returns {string} */
function validationCode(error, fallback) {
  return typeof error?.code === 'string' && error.code.length > 0 ? error.code : fallback
}

/** @param {string} reason @param {string} [code] @param {any} [error] @returns {HostModelSelectionRead} */
function invalidSelection(reason, code, error) {
  return {
    mode: 'invalid',
    routes: [],
    reason,
    ...(code ? { code } : {}),
    ...(error !== undefined ? { error: sanitizeRoutingError(error) } : {}),
  }
}

/**
 * Read the live Host subagent model selection policy. Never throws.
 *
 * Fail-closed boundary (F324-4): only a genuinely absent service (unavailable,
 * no installed setting to enforce) or a valid disabled setting (allowedRoutes()
 * returns undefined / enabled:false) is unrestricted. A present service whose
 * live `allowedRoutes()` throws — installed DSH 0.4.0-rc.1 still throws
 * `SubagentError` code `INVALID_MODEL_SELECTION_SETTINGS` from
 * `SubagentModelSelectionConfig.allowedRoutes()` for enabled empty, malformed
 * or repeated allowedModels, and still returns `undefined` first when the
 * setting is disabled — or that returns a malformed/empty/duplicate list is
 * `mode:"invalid"` and every consumer refuses explicit model routing. A
 * reshaped service without a callable `allowedRoutes()` and without a valid
 * enabled state is invalid, never guessed unrestricted.
 * @param {any} ctx
 * @returns {HostModelSelectionRead}
 */
export function readHostModelSelection(ctx) {
  let service
  // A registry ctx.get() is authoritative: never fall back to a stale own
  // property when the registry has no live service or lookup throws. Only
  // plain-object embedder contexts without .get expose the service directly.
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('subagentModelSelection') : ctx?.subagentModelSelection
  } catch (error) {
    return invalidSelection('Host subagent model selection service lookup threw', validationCode(error, 'INVALID_MODEL_SELECTION_SETTINGS'), error)
  }
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) {
    return { mode: 'unavailable', routes: [], reason: 'Host subagent model selection service is not mounted' }
  }
  try {
    if (typeof service.allowedRoutes === 'function') {
      let routes
      try {
        routes = service.allowedRoutes()
      } catch (error) {
        return invalidSelection(
          'the Host subagent model selection setting is enabled but its live allowedRoutes() validation failed',
          validationCode(error, 'INVALID_MODEL_SELECTION_SETTINGS'),
          error,
        )
      }
      if (routes === undefined || routes === null) return { mode: 'disabled', routes: [] }
      return normalizeRouteList(routes)
    }
    let enabled
    if (typeof service.enabled === 'boolean') enabled = service.enabled
    else if (isPlainObject(service.config)) {
      const raw = service.config.enabled
      enabled = typeof raw === 'boolean' ? raw : typeof raw?.get === 'function' ? raw.get() === true : undefined
    }
    if (enabled === false) return { mode: 'disabled', routes: [] }
    if (enabled === true) {
      let list = service.allowedRoutes !== undefined ? service.allowedRoutes : service.allowedModels
      if (typeof list?.get === 'function') list = list.get()
      if (!Array.isArray(list)) {
        return invalidSelection('enabled subagent model selection exposes no valid allowed route list', 'INVALID_MODEL_SELECTION_SETTINGS')
      }
      return normalizeRouteList(list)
    }
    return invalidSelection('the mounted Host subagent model selection service exposes neither allowedRoutes() nor an enabled state', 'INVALID_MODEL_SELECTION_SETTINGS')
  } catch (error) {
    return invalidSelection('the Host subagent model selection configuration could not be read', validationCode(error, 'INVALID_MODEL_SELECTION_SETTINGS'), error)
  }
}

/**
 * Validate a live allowed-route list. Contract violations are invalid
 * (fail-closed), not an unrestricted policy: installed 0.4.0-rc.1 (like
 * 0.3.0-rc.4) rejects empty, malformed and duplicate arrays itself, and
 * `allowedRoutes()` never returns an empty array for a valid enabled setting.
 * @param {unknown} routes
 * @returns {HostModelSelectionRead}
 */
function normalizeRouteList(routes) {
  if (!Array.isArray(routes)) return invalidSelection('allowed route list is not an array', 'INVALID_MODEL_SELECTION_SETTINGS')
  if (routes.length === 0) return invalidSelection('subagent model selection is enabled but the allowed route list is empty', 'INVALID_MODEL_SELECTION_SETTINGS')
  /** @type {{ provider: string, model: string }[]} */
  const out = []
  const seen = new Set()
  for (const route of routes) {
    if (!isPlainObject(route) || typeof route.provider !== 'string' || route.provider.length === 0 || typeof route.model !== 'string' || route.model.length === 0) {
      return invalidSelection('allowed route list contains a malformed provider/model entry', 'INVALID_MODEL_SELECTION_SETTINGS')
    }
    const key = `${route.provider}\u0000${route.model}`
    if (seen.has(key)) {
      return invalidSelection(`allowed route list repeats route "${route.provider}/${route.model}"`, 'INVALID_MODEL_SELECTION_SETTINGS')
    }
    seen.add(key)
    out.push({ provider: route.provider, model: route.model })
  }
  return { mode: 'enforced', routes: out }
}

/**
 * Best-effort advisory catalog check for doctor. Never throws and never rejects
 * an unlisted model; returns what could and could not be listed.
 * @param {any} ctx
 * @param {{ provider: string, model: string }[]} wantedRoutes
 */
export async function inspectHostModelCatalog(ctx, wantedRoutes = []) {
  const seen = new Set()
  const wanted = []
  for (const route of Array.isArray(wantedRoutes) ? wantedRoutes : []) {
    if (!isPlainObject(route) || typeof route.provider !== 'string' || typeof route.model !== 'string') continue
    const key = `${route.provider}\u0000${route.model}`
    if (seen.has(key)) continue
    seen.add(key)
    wanted.push({ provider: route.provider, model: route.model })
  }
  if (wanted.length === 0) return { status: 'ok', available: true, listed: [], unlisted: [], errors: [] }
  let llm
  try {
    llm = typeof ctx?.get === 'function' ? ctx.get('llm') : undefined
    if (!llm) llm = ctx?.llm
  } catch (error) {
    return { status: 'unavailable', available: false, reason: `Host ctx.llm could not be read: ${sanitizeRoutingError(error)}`, listed: [], unlisted: [], errors: [] }
  }
  if (!llm || typeof llm.listModels !== 'function') {
    return { status: 'unavailable', available: false, reason: 'Host ctx.llm catalog (listModels) is unavailable', listed: [], unlisted: [], errors: [] }
  }
  /** @type {Set<string> | null} */
  let registered = null
  if (typeof llm.listProviders === 'function') {
    try {
      const providers = llm.listProviders()
      if (Array.isArray(providers)) {
        registered = new Set(providers.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter((id) => typeof id === 'string'))
      }
    } catch {
      // Advisory only: fall through to listModels(provider).
    }
  }
  const catalog = new Map()
  const errors = []
  const listed = []
  const unlisted = []
  for (const route of wanted) {
    if (registered !== null && !registered.has(route.provider)) {
      unlisted.push({ ...route, reason: 'provider is not registered in the Host llm catalog' })
      continue
    }
    if (!catalog.has(route.provider)) {
      try {
        const models = await llm.listModels(route.provider)
        if (!Array.isArray(models)) throw new Error('listModels returned a non-array result')
        const ids = new Set(models.map((entry) => (typeof entry === 'string' ? entry : entry?.id)).filter((id) => typeof id === 'string'))
        catalog.set(route.provider, { ok: true, ids })
      } catch (error) {
        const message = sanitizeRoutingError(error)
        catalog.set(route.provider, { ok: false, message })
        errors.push({ provider: route.provider, error: message })
      }
    }
    const entry = catalog.get(route.provider)
    if (!entry?.ok) {
      unlisted.push({ ...route, reason: `catalog unavailable for provider "${route.provider}"` })
      continue
    }
    if (entry.ids.has(route.model)) listed.push(route)
    else unlisted.push({ ...route, reason: 'not listed by the provider catalog (advisory; spawn remains authoritative)' })
  }
  return {
    status: unlisted.length === 0 && errors.length === 0 ? 'ok' : 'advisory',
    available: true,
    listed,
    unlisted,
    errors,
  }
}

/**
 * Register the live routing context with the Host system prompt service. The
 * provider runs on each assembly and re-reads runtimeConfig(), so a volatile
 * rule edit is visible on the next request while the tower_script schema stays
 * unchanged. `interpolate: false` keeps rule text literal.
 * @param {any} ctx
 * @returns {() => void}
 */
export function registerModelRoutingContext(ctx) {
  const prompt = ctx?.systemPrompt
  if (!prompt || typeof prompt.context !== 'function') return () => {}
  return prompt.context({
    name: MODEL_ROUTING_CONTEXT_NAME,
    order: MODEL_ROUTING_CONTEXT_ORDER,
    interpolate: false,
    required: true,
    text: () => renderModelRoutingContext(runtimeConfig()),
  })
}
