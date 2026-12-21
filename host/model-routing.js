// ADR 0027 (#359): Host adapters for model routing.
//
// - readHostModelSelection(ctx) reads the installed Host 0.3.0-rc.4
//   `subagentModelSelection` service. `allowedRoutes()` is the only policy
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
 * Read the live Host subagent model selection policy. Never throws.
 * @param {any} ctx
 * @returns {{ mode: 'disabled' | 'enforced' | 'unavailable', routes: { provider: string, model: string }[], reason?: string, error?: string }}
 */
export function readHostModelSelection(ctx) {
  let service
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('subagentModelSelection') : ctx?.subagentModelSelection
  } catch (error) {
    return { mode: 'unavailable', routes: [], reason: 'service lookup threw', error: sanitizeRoutingError(error) }
  }
  if (!service) {
    // Cordis also exposes services as own properties on some embedder shapes.
    try {
      service = ctx?.subagentModelSelection
    } catch {
      service = undefined
    }
  }
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) {
    return { mode: 'unavailable', routes: [], reason: 'Host subagent model selection service is not mounted' }
  }
  try {
    if (typeof service.allowedRoutes === 'function') {
      const routes = service.allowedRoutes()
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
    let list = service.allowedRoutes !== undefined ? service.allowedRoutes : service.allowedModels
    if (typeof list?.get === 'function') list = list.get()
    if (enabled === true) {
      if (!Array.isArray(list)) return { mode: 'unavailable', routes: [], reason: 'enabled selection exposes no allowed route list' }
      return normalizeRouteList(list)
    }
    return { mode: 'unavailable', routes: [], reason: 'service exposes neither allowedRoutes() nor enabled routes' }
  } catch (error) {
    return { mode: 'unavailable', routes: [], reason: 'Host subagent model selection could not be read', error: sanitizeRoutingError(error) }
  }
}

/**
 * @param {unknown} routes
 * @returns {{ mode: 'disabled' | 'enforced' | 'unavailable', routes: { provider: string, model: string }[], reason?: string }}
 */
function normalizeRouteList(routes) {
  if (!Array.isArray(routes)) return { mode: 'unavailable', routes: [], reason: 'allowed route list is not an array' }
  /** @type {{ provider: string, model: string }[]} */
  const out = []
  const seen = new Set()
  for (const route of routes) {
    if (!isPlainObject(route) || typeof route.provider !== 'string' || route.provider.length === 0 || typeof route.model !== 'string' || route.model.length === 0) {
      return { mode: 'unavailable', routes: [], reason: 'allowed route list contains a malformed provider/model entry' }
    }
    const key = `${route.provider}\u0000${route.model}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ provider: route.provider, model: route.model })
  }
  // The Host's own allowedRoutes() already throws for enabled+empty; a plain
  // test double returning [] means no non-empty allowed set, hence no Tower side
  // restriction. Any non-empty list is enforced exactly.
  return out.length === 0 ? { mode: 'disabled', routes: [] } : { mode: 'enforced', routes: out }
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
