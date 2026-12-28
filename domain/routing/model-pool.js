// ADR 0027 (#359): profile-owned model pool, role defaults and direct fallback.
//
// Everything in this module is pure: configuration inspection, layering rules
// for the repository override, selection of the requested alias, direct-only
// fallback planning, and Host allowed-route membership. Reading a Host service,
// starting a child, persisting provenance and rendering tower_script runtime
// context live in host/ and app/ modules.
// @ts-check
import { TowerToolError } from '../errors.js'

/** Reserved selection value: follow the parent/tower current model. Never a pool alias. */
export const INHERIT_ALIAS = 'inherit'

/** Role/shape default slots accepted under spawn.defaults. @type {readonly ['worker','reviewer','survey']} */
export const MODEL_ROUTING_SLOTS = Object.freeze(['worker', 'reviewer', 'survey'])

/** One pool route's complete key set. Unknown keys are rejected. */
export const MODEL_ROUTE_KEYS = Object.freeze(['provider', 'model', 'description', 'reasoningEffort', 'maxTokens', 'fallback'])

/** Direct fallback candidates including the primary alias: hard upper bound (ADR 0027). */
export const MAX_MODEL_CANDIDATES = 4

/** Maximum operating-rule text length, shared by the schema and rule.set input. */
export const RULE_TEXT_MAX_CHARS = 12000

/** Profile-only spawn keys a repository config may never set for the routing surface. */
export const PROFILE_ONLY_SPAWN_KEYS = Object.freeze(['models', 'followMain', 'rule', 'agentCanEditRule'])

/** The removed 2.x single-route keys and their explicit 3.0 migration note. */
export const LEGACY_SPAWN_MODEL_KEYS = Object.freeze(['workerModel', 'reviewerModel', 'surveyModel'])

/** @param {string} key @returns {string} */
export function legacySpawnModelNote(key) {
  const slot = key === 'workerModel' ? 'worker' : key === 'reviewerModel' ? 'reviewer' : 'survey'
  return `spawn.${key} was removed in 3.0.0 (#359, ADR 0027): define named routes under spawn.models and select the ${slot} default with spawn.defaults.${slot} (an alias or "inherit") in the Tower profile; there is no silent fallback to the old key`
}

const SAFE_OBJECT_KEYS_BAN = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** @param {unknown} value @returns {string} */
function shown(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 160 ? `${value.slice(0, 157)}...` : value)
  try {
    const text = JSON.stringify(value)
    return text === undefined ? String(value) : text.length > 160 ? `${text.slice(0, 157)}...` : text
  } catch {
    return Object.prototype.toString.call(value)
  }
}

/** @param {any[]} problems @param {string} code @param {string} message @param {string} [nextAction] */
function problem(problems, code, message, nextAction) {
  problems.push({ code, message, ...(nextAction ? { nextAction } : {}) })
}

/** @param {{ code: string, message: string, nextAction?: string }} entry @returns {TowerToolError} */
function routingProblemError(entry) {
  return new TowerToolError(entry.code, entry.message, entry.nextAction ? { nextAction: entry.nextAction } : undefined)
}

/**
 * Inspect raw spawn routing configuration and collect every problem instead of
 * throwing on the first. Pure and side-effect free; used by strict config
 * validation and by the read-only doctor row.
 * @param {unknown} rawSpawn
 * @param {{ label?: string }} [options]
 * @returns {{ problems: { code: string, message: string, nextAction?: string }[], aliases: string[] }}
 */
export function inspectSpawnRoutingConfig(rawSpawn, options = {}) {
  const label = options.label ?? 'Tower config'
  /** @type {{ code: string, message: string, nextAction?: string }[]} */
  const problems = []
  if (rawSpawn === undefined) return { problems, aliases: [] }
  if (!isPlainObject(rawSpawn)) {
    problem(problems, 'config-invalid', `${label} spawn must be an object (got ${shown(rawSpawn)})`)
    return { problems, aliases: [] }
  }
  for (const key of LEGACY_SPAWN_MODEL_KEYS) {
    if (Object.hasOwn(rawSpawn, key) && rawSpawn[key] !== undefined) {
      problem(problems, 'config-unknown-key', `${label} contains removed key spawn.${key} — ${legacySpawnModelNote(key)}`)
    }
  }

  /** @type {Map<string, { provider: string, model: string }>} */
  const routes = new Map()
  /** @type {Map<string, string[]>} */
  const fallbackRefs = new Map()
  const rawModels = rawSpawn.models === undefined ? {} : rawSpawn.models
  if (!isPlainObject(rawModels)) {
    problem(problems, 'config-invalid', `${label} spawn.models must be an object mapping alias names to route objects (got ${shown(rawModels)})`)
  } else {
    for (const [alias, route] of Object.entries(rawModels)) {
      if (SAFE_OBJECT_KEYS_BAN.has(alias)) {
        problem(problems, 'config-invalid', `${label} spawn.models contains the forbidden alias "${alias}"`)
        continue
      }
      if (!isNonEmptyString(alias)) {
        problem(problems, 'config-invalid', `${label} spawn.models alias names must be non-empty strings (got ${shown(alias)})`)
        continue
      }
      if (alias === INHERIT_ALIAS) {
        problem(problems, 'config-invalid', `${label} spawn.models cannot define alias "inherit": inherit is reserved for following the parent/tower model and is never a real pool alias`)
        continue
      }
      if (!isPlainObject(route)) {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias} must be a route object { provider, model, description?, reasoningEffort?, maxTokens?, fallback? }`)
        continue
      }
      const unknown = Object.keys(route).filter((key) => !MODEL_ROUTE_KEYS.includes(key))
      if (unknown.length > 0) {
        problem(problems, 'config-unknown-key', `${label} spawn.models.${alias} has unknown key(s) ${unknown.join(', ')} — a model route accepts ${MODEL_ROUTE_KEYS.join(', ')}`)
      }
      if (!isNonEmptyString(route.provider)) {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias}.provider is required and must be a non-empty provider id`)
      }
      if (!isNonEmptyString(route.model)) {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias}.model is required and must be a non-empty model id`)
      }
      if (route.description !== undefined && typeof route.description !== 'string') {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias}.description must be a string`)
      }
      if (route.reasoningEffort !== undefined && !isNonEmptyString(route.reasoningEffort)) {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias}.reasoningEffort must be a non-empty string`)
      }
      if (route.maxTokens !== undefined && !(typeof route.maxTokens === 'number' && Number.isSafeInteger(route.maxTokens) && route.maxTokens >= 1)) {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias}.maxTokens must be a positive integer`)
      }
      if (route.fallback !== undefined) {
        if (!Array.isArray(route.fallback) || route.fallback.some((item) => !isNonEmptyString(item))) {
          problem(problems, 'config-invalid', `${label} spawn.models.${alias}.fallback must be an array of non-empty alias strings`)
        } else {
          fallbackRefs.set(alias, route.fallback)
        }
      }
      if (isNonEmptyString(route.provider) && isNonEmptyString(route.model)) {
        routes.set(alias, { provider: route.provider, model: route.model })
      }
    }
  }

  for (const [alias, targets] of fallbackRefs) {
    const seen = new Set([alias])
    for (const target of targets) {
      if (target === INHERIT_ALIAS) {
        problem(problems, 'config-invalid', `${label} spawn.models.${alias}.fallback cannot name "inherit": inherit is only a primary selection or default, never a fallback candidate; define a real pool alias or use "inherit" directly`)
        continue
      }
      if (isPlainObject(rawModels) && !Object.hasOwn(rawModels, target)) {
        problem(
          problems,
          'model-alias-unknown',
          `${label} spawn.models.${alias}.fallback references unknown model alias "${target}"`,
          `define "${target}" under spawn.models in the Tower profile or remove it from spawn.models.${alias}.fallback`,
        )
      }
      if (!seen.has(target)) seen.add(target)
    }
    if (seen.size > MAX_MODEL_CANDIDATES) {
      problem(
        problems,
        'config-invalid',
        `${label} spawn.models.${alias}.fallback allows ${seen.size} candidates including the primary (${[...seen].join(', ')}); at most ${MAX_MODEL_CANDIDATES} direct candidates including the primary alias are allowed`,
      )
    }
  }

  if (rawSpawn.defaults !== undefined) {
    if (!isPlainObject(rawSpawn.defaults)) {
      problem(problems, 'config-invalid', `${label} spawn.defaults must be an object with worker, reviewer and/or survey selections`)
    } else {
      const unknown = Object.keys(rawSpawn.defaults).filter((key) => !/** @type {readonly string[]} */ (MODEL_ROUTING_SLOTS).includes(key))
      if (unknown.length > 0) {
        problem(problems, 'config-unknown-key', `${label} spawn.defaults has unknown key(s) ${unknown.join(', ')} — allowed defaults are worker, reviewer and survey`)
      }
      for (const slot of MODEL_ROUTING_SLOTS) {
        if (!Object.hasOwn(rawSpawn.defaults, slot) || rawSpawn.defaults[slot] === undefined) continue
        const alias = rawSpawn.defaults[slot]
        if (!isNonEmptyString(alias)) {
          problem(problems, 'config-invalid', `${label} spawn.defaults.${slot} must be a model alias name or "inherit"`)
          continue
        }
        if (alias !== INHERIT_ALIAS && isPlainObject(rawModels) && !Object.hasOwn(rawModels, alias)) {
          problem(
            problems,
            'model-alias-unknown',
            `${label} spawn.defaults.${slot} selects unknown model alias "${alias}"`,
            `define "${alias}" under spawn.models in the Tower profile or set spawn.defaults.${slot} to "inherit"`,
          )
        }
      }
    }
  }

  if (rawSpawn.followMain !== undefined && typeof rawSpawn.followMain !== 'boolean') {
    problem(problems, 'config-invalid', `${label} spawn.followMain must be a boolean`)
  }
  if (rawSpawn.rule !== undefined) {
    if (!isPlainObject(rawSpawn.rule)) {
      problem(problems, 'config-invalid', `${label} spawn.rule must be an object { enabled, text, requireApproval }`)
    } else {
      const unknown = Object.keys(rawSpawn.rule).filter((key) => !['enabled', 'text', 'requireApproval'].includes(key))
      if (unknown.length > 0) {
        problem(problems, 'config-unknown-key', `${label} spawn.rule has unknown key(s) ${unknown.join(', ')} — allowed keys are enabled, text and requireApproval`)
      }
      if (rawSpawn.rule.enabled !== undefined && typeof rawSpawn.rule.enabled !== 'boolean') {
        problem(problems, 'config-invalid', `${label} spawn.rule.enabled must be a boolean`)
      }
      if (rawSpawn.rule.text !== undefined && (typeof rawSpawn.rule.text !== 'string' || rawSpawn.rule.text.length > RULE_TEXT_MAX_CHARS)) {
        problem(problems, 'config-invalid', `${label} spawn.rule.text must be a string of at most ${RULE_TEXT_MAX_CHARS} characters`)
      }
      if (rawSpawn.rule.requireApproval !== undefined && typeof rawSpawn.rule.requireApproval !== 'boolean') {
        problem(problems, 'config-invalid', `${label} spawn.rule.requireApproval must be a boolean`)
      }
    }
  }
  if (rawSpawn.agentCanEditRule !== undefined && typeof rawSpawn.agentCanEditRule !== 'boolean') {
    problem(problems, 'config-invalid', `${label} spawn.agentCanEditRule must be a boolean`)
  }
  return { problems, aliases: isPlainObject(rawModels) ? Object.keys(rawModels) : [] }
}

/**
 * Strict profile validation. Throws the first collected problem with its stable
 * code; `config-unknown-key` for unknown/removed keys, `config-invalid` for
 * structural violations, `model-alias-unknown` for dangling alias references.
 * @param {unknown} rawSpawn
 * @param {string} [label]
 */
export function validateSpawnRoutingRaw(rawSpawn, label = 'Tower config') {
  const { problems } = inspectSpawnRoutingConfig(rawSpawn, { label })
  if (problems.length > 0) throw routingProblemError(problems[0])
}

/**
 * Inspect the repository-layer routing surface. A repository may only select
 * `spawn.defaults.{worker,reviewer,survey}` (alias or inherit); models,
 * followMain, rule and permissions are profile-owned.
 * @param {unknown} rawSpawn
 * @param {string} [label]
 * @returns {{ code: string, message: string }[]}
 */
export function inspectRepoRoutingLayer(rawSpawn, label = 'repository config') {
  /** @type {{ code: string, message: string }[]} */
  const problems = []
  if (rawSpawn === undefined || !isPlainObject(rawSpawn)) return problems
  if (Object.hasOwn(rawSpawn, 'models') && rawSpawn.models !== undefined) {
    problem(problems, 'config-invalid', `${label} cannot set spawn.models: model definitions are profile-owned; a repository may only select spawn.defaults.{worker,reviewer,survey} (a profile-defined alias or "inherit")`)
  }
  if (Object.hasOwn(rawSpawn, 'followMain') && rawSpawn.followMain !== undefined) {
    problem(problems, 'config-invalid', `${label} cannot set spawn.followMain: it is profile-owned; a repository may only select spawn.defaults.{worker,reviewer,survey}`)
  }
  if (Object.hasOwn(rawSpawn, 'rule') && rawSpawn.rule !== undefined) {
    problem(problems, 'config-invalid', `${label} cannot set spawn.rule: the operating rule is profile-owned; only the tower role through rule.set (when spawn.agentCanEditRule is enabled) may change its text, and a repository may only select spawn.defaults.{worker,reviewer,survey}`)
  }
  if (Object.hasOwn(rawSpawn, 'agentCanEditRule') && rawSpawn.agentCanEditRule !== undefined) {
    problem(problems, 'config-invalid', `${label} cannot set spawn.agentCanEditRule: permissions are profile-owned; a repository may only select spawn.defaults.{worker,reviewer,survey}`)
  }
  if (Object.hasOwn(rawSpawn, 'defaults') && rawSpawn.defaults !== undefined) {
    if (!isPlainObject(rawSpawn.defaults)) {
      problem(problems, 'config-invalid', `${label} spawn.defaults must be an object selecting worker, reviewer and/or survey`)
    } else {
      const unknown = Object.keys(rawSpawn.defaults).filter((key) => !/** @type {readonly string[]} */ (MODEL_ROUTING_SLOTS).includes(key))
      if (unknown.length > 0) {
        problem(problems, 'config-unknown-key', `${label} spawn.defaults has unknown key(s) ${unknown.join(', ')} — a repository may only select worker, reviewer and survey defaults`)
      }
      for (const slot of MODEL_ROUTING_SLOTS) {
        if (!Object.hasOwn(rawSpawn.defaults, slot) || rawSpawn.defaults[slot] === undefined) continue
        if (!isNonEmptyString(rawSpawn.defaults[slot])) {
          problem(problems, 'config-invalid', `${label} spawn.defaults.${slot} must be a profile-defined model alias or "inherit"`)
        }
      }
    }
  }
  return problems
}

/**
 * @param {unknown} rawSpawn
 * @param {string} [label]
 */
export function validateRepoRoutingLayer(rawSpawn, label = 'repository config') {
  const problems = inspectRepoRoutingLayer(rawSpawn, label)
  if (problems.length > 0) throw routingProblemError(problems[0])
}

/**
 * @param {any} policy
 * @returns {{ provider: string, model: string }[] | null}
 */
function enforcedRoutes(policy) {
  if (!policy || policy.mode !== 'enforced' || !Array.isArray(policy.routes)) return null
  const raw = /** @type {any[]} */ (policy.routes)
  return raw.filter((route) => route && typeof route.provider === 'string' && typeof route.model === 'string')
    .map((route) => ({ provider: String(route.provider), model: String(route.model) }))
}

/**
 * Exact Host allowed-route membership. Disabled/unavailable policies and an
 * empty route list impose no Tower-side restriction; spawn stays authoritative.
 * @param {{ provider?: unknown, model?: unknown } | null | undefined} route
 * @param {any} policy
 * @returns {boolean}
 */
export function isAllowedModelRoute(route, policy) {
  // F324-4: a present-but-invalid Host selection policy fails closed. Callers
  // that need a stable diagnostic throw modelSelectionInvalidError first.
  if (policy?.mode === 'invalid') return false
  const routes = enforcedRoutes(policy)
  if (routes === null || routes.length === 0) return true
  if (!route) return false
  return routes.some((allowed) => allowed.provider === route.provider && allowed.model === route.model)
}

/** @param {unknown} value @param {number} [max] @returns {string} */
function short(value, max = 120) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max - 3)}...` : text
}

/**
 * Bounded human-readable Host allowed-route list for errors and doctor rows.
 * @param {any} policy
 * @param {number} [limit]
 */
export function allowedRoutesSummary(policy, limit = 8) {
  if (policy?.mode === 'invalid') return 'invalid Host subagent model selection configuration (fail closed)'
  const routes = enforcedRoutes(policy) ?? []
  if (routes.length === 0) return 'none'
  const shownRoutes = routes.slice(0, limit).map((route) => `${short(route.provider, 80)}/${short(route.model, 100)}`)
  return shownRoutes.join(', ') + (routes.length > limit ? `, ... (${routes.length - limit} more)` : '')
}

/**
 * Stable fail-closed refusal for a present Host subagent model selection
 * service whose live configuration is enabled-but-invalid (installed DSH
 * 0.4.0-rc.1 and 0.3.0-rc.4 `allowedRoutes()` throw
 * `INVALID_MODEL_SELECTION_SETTINGS` for empty, malformed or duplicate
 * `allowedModels`) or cannot be read reliably.
 * Only a genuinely absent service or a valid disabled setting is unrestricted.
 * @param {any} policy
 * @param {{ label?: string }} [options]
 * @returns {TowerToolError}
 */
export function modelSelectionInvalidError(policy, options = {}) {
  const where = options.label ? `${options.label}: ` : ''
  const reason = typeof policy?.reason === 'string' && policy.reason.trim().length > 0
    ? short(policy.reason.trim(), 300)
    : 'the Host subagent model selection setting could not be validated'
  const validationCode = typeof policy?.code === 'string' && policy.code.length > 0 ? short(policy.code, 100) : null
  const hostError = typeof policy?.error === 'string' && policy.error.length > 0 ? `; ${short(policy.error, 300)}` : ''
  return new TowerToolError(
    'model-selection-invalid',
    `${where}Host subagent model selection configuration is invalid (fail closed)${validationCode ? ` [${validationCode}]` : ''}: ${reason}${hostError}; Tower refuses explicit model routes until the Host setting is corrected`,
    {
      nextAction: 'fix the Host subagentModelSelection setting: provide a non-empty list of valid unique provider/model entries in allowedModels so allowedRoutes() returns them, or disable enabled model selection; Tower accepts no explicit model route while the selection configuration is invalid',
      details: { mode: 'invalid', reason: policy?.reason ?? null, validationCode, hostError: policy?.error ?? null },
    },
  )
}

/**
 * Stable refusal for a route outside the Host allowed set. The message names the
 * alias, the provider/model route and the allowed routes; never secrets.
 * @param {{ alias: string, provider: unknown, model: unknown, policy?: any, usage?: string, nextAction?: string }} input
 * @returns {TowerToolError}
 */
export function modelRouteNotAllowedError({ alias, provider, model, policy, usage = 'model alias', nextAction }) {
  const route = `${short(provider, 100)}/${short(model, 120)}`
  const allowed = allowedRoutesSummary(policy)
  const where = usage ? `${usage} "${short(alias, 120)}"` : `alias "${short(alias, 120)}"`
  return new TowerToolError(
    'model-route-not-allowed',
    `${where} resolves to route "${route}", which is outside the Host subagent model selection allowed routes (${allowed}); Tower never uses the Host defaultModel as a fallback`,
    {
      nextAction: nextAction
        ?? `add "${route}" to the Host subagent model selection allowed models, or change the Tower profile route for alias "${short(alias, 120)}" to an allowed provider/model`,
      details: {
        alias,
        provider,
        model,
        allowedRoutes: (enforcedRoutes(policy) ?? []).map((entry) => ({ ...entry })),
      },
    },
  )
}

/**
 * Per-spawn override of an allowed-set denial (used by the activation loop).
 * @param {{ alias: string, provider: unknown, model: unknown, policy: any }} input
 */
export function modelRouteDeniedRemedy({ alias, provider, model, policy }) {
  return `add "${short(provider, 100)}/${short(model, 120)}" to the Host subagent model selection allowed models, or pass an allowed alias (or "inherit") as spawnModel instead of "${short(alias, 120)}"; allowed routes: ${allowedRoutesSummary(policy)}; Tower never substitutes the Host defaultModel`
}

/**
 * Validate every pool alias (and therefore every configured default alias)
 * against the current Host allowed-route policy. Throws `model-route-not-allowed`
 * naming the alias, route and remedy; returns the number of checked aliases.
 * @param {any} spawnConfig
 * @param {any} policy
 * @param {{ label?: string }} [options]
 * @returns {number}
 */
export function assertSpawnConfigAllowed(spawnConfig, policy, options = {}) {
  const label = options.label ?? 'Tower config'
  // F324-4: present-but-invalid Host policy is never treated as unrestricted.
  if (policy?.mode === 'invalid') throw modelSelectionInvalidError(policy, { label })
  const routes = enforcedRoutes(policy)
  if (routes === null || routes.length === 0) return 0
  const models = isPlainObject(spawnConfig?.models) ? spawnConfig.models : {}
  /** @type {{ alias: string, provider: string, model: string }[]} */
  const violations = []
  for (const [alias, route] of Object.entries(models)) {
    if (!isPlainObject(route)) continue
    if (!isAllowedModelRoute(route, policy)) {
      violations.push({ alias, provider: route.provider, model: route.model })
    }
  }
  if (violations.length === 0) return Object.keys(models).length
  const first = violations[0]
  const listed = violations
    .slice(0, 8)
    .map((entry) => `spawn.models.${short(entry.alias, 80)} -> ${short(entry.provider, 80)}/${short(entry.model, 100)}`)
    .join('; ') + (violations.length > 8 ? `; ... (${violations.length - 8} more)` : '')
  throw new TowerToolError(
    'model-route-not-allowed',
    `${label}: ${listed} ${violations.length === 1 ? 'lies' : 'lie'} outside the Host subagent model selection allowed routes (${allowedRoutesSummary(policy)}); Tower never uses the Host defaultModel`,
    {
      nextAction: `in the Tower profile, change spawn.models.${short(first.alias, 80)} (or remove it and any default selecting it) to an allowed provider/model, or add "${short(first.provider, 100)}/${short(first.model, 120)}" to the Host subagent model selection allowed models`,
      details: { violations, allowedRoutes: routes.map((entry) => ({ ...entry })) },
    },
  )
}

/**
 * Merge the repository layer's defaults selection over the profile defaults,
 * enforcing that a repository can only select a profile-defined alias or
 * inherit and that the selected route is inside the Host allowed set.
 * @param {unknown} rawRepoConfig
 * @param {any} baseProfileSpawn
 * @param {{ label?: string, policy?: any }} [options]
 * @returns {{ worker?: string, reviewer?: string, survey?: string }}
 */
export function resolveRepoRoutingSelection(rawRepoConfig, baseProfileSpawn, options = {}) {
  const label = options.label ?? 'repository config'
  if (options.policy?.mode === 'invalid') throw modelSelectionInvalidError(options.policy, { label })
  const rawSpawn = isPlainObject(rawRepoConfig) ? rawRepoConfig.spawn : undefined
  validateRepoRoutingLayer(rawSpawn, label)
  const selection = isPlainObject(rawSpawn?.defaults) ? rawSpawn.defaults : {}
  const pool = isPlainObject(baseProfileSpawn?.models) ? baseProfileSpawn.models : {}
  /** @type {{ worker?: string, reviewer?: string, survey?: string }} */
  const out = {}
  for (const slot of MODEL_ROUTING_SLOTS) {
    const alias = selection[slot]
    if (alias === undefined) continue
    if (alias === INHERIT_ALIAS) {
      out[slot] = alias
      continue
    }
    if (!Object.hasOwn(pool, alias)) {
      throw new TowerToolError(
        'model-alias-unknown',
        `${label} selects spawn.defaults.${slot} = "${short(alias, 120)}", but that alias is not defined under spawn.models in the Tower profile; a repository may only select a profile-defined alias or "inherit"`,
        {
          nextAction: `define "${short(alias, 120)}" under spawn.models in the Tower profile, or change spawn.defaults.${slot} in ${label} to an existing alias or "inherit"`,
          details: { slot, alias, source: 'repository' },
        },
      )
    }
    const route = pool[alias]
    if (!isAllowedModelRoute(route, options.policy)) {
      throw modelRouteNotAllowedError({
        alias,
        provider: route?.provider,
        model: route?.model,
        policy: options.policy,
        usage: `${label} spawn.defaults.${slot}`,
        nextAction: `change spawn.defaults.${slot} in ${label} to an allowed alias or "inherit", or add "${short(route?.provider, 100)}/${short(route?.model, 120)}" to the Host subagent model selection allowed models`,
      })
    }
    out[slot] = alias
  }
  return out
}

/**
 * @param {string} alias
 * @param {unknown} route
 * @returns {{ alias: string, index: 0, inherited: false, provider: string, model: string, reasoningEffort?: string, maxTokens?: number, options: Record<string, unknown>, directFallback: boolean }}
 */
function primaryCandidate(alias, route) {
  if (!isPlainObject(route) || !isNonEmptyString(route.provider) || !isNonEmptyString(route.model)) {
    throw new TowerToolError('config-invalid', `spawn.models.${short(alias, 120)} must define non-empty provider and model ids`)
  }
  /** @type {string | undefined} */
  let reasoningEffort
  if (typeof route.reasoningEffort === 'string' && route.reasoningEffort.trim().length > 0) reasoningEffort = route.reasoningEffort
  /** @type {number | undefined} */
  let maxTokens
  if (typeof route.maxTokens === 'number' && Number.isSafeInteger(route.maxTokens) && route.maxTokens >= 1) maxTokens = route.maxTokens
  /** @type {Record<string, unknown>} */
  const options = { provider: route.provider, model: route.model }
  if (reasoningEffort !== undefined) options.reasoningEffort = reasoningEffort
  if (maxTokens !== undefined) options.maxTokens = maxTokens
  return {
    alias,
    index: 0,
    inherited: false,
    provider: route.provider,
    model: route.model,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    options,
    directFallback: false,
  }
}

/**
 * Resolve the requested alias and its bounded direct-only candidate chain.
 * Sources: explicit per-spawn override, then spawn.defaults.<slot>, then the
 * reserved `inherit` selection. Fallback lists are read only from the primary
 * alias and deduplicated against the primary and earlier entries; candidate
 * fallback lists are never expanded recursively.
 * @param {{ spawn?: any, slot: string, override?: unknown }} input
 * @returns {{ requestedAlias: string, requestedSource: 'override' | 'default', slot: string, candidates: any[] }}
 */
export function planModelRouteChain({ spawn, slot, override }) {
  if (!/** @type {readonly string[]} */ (MODEL_ROUTING_SLOTS).includes(slot)) throw new TowerToolError('invalid-argument', `unknown model routing slot "${String(slot)}"`)
  /** @type {string} */
  let requestedAlias
  /** @type {'override' | 'default'} */
  let requestedSource
  if (override !== undefined) {
    if (typeof override !== 'string' || override.trim().length === 0) {
      throw new TowerToolError('invalid-argument', 'spawnModel must be a non-empty model pool alias or "inherit"')
    }
    requestedAlias = override
    requestedSource = 'override'
  } else {
    const configured = isPlainObject(spawn?.defaults) ? spawn.defaults[slot] : undefined
    requestedAlias = typeof configured === 'string' && configured.length > 0 ? configured : INHERIT_ALIAS
    requestedSource = 'default'
  }
  if (requestedAlias === INHERIT_ALIAS) {
    return {
      requestedAlias,
      requestedSource,
      slot,
      candidates: [{ alias: INHERIT_ALIAS, index: 0, inherited: true, provider: null, model: null, options: {}, directFallback: false }],
    }
  }
  const pool = isPlainObject(spawn?.models) ? spawn.models : {}
  if (!Object.hasOwn(pool, requestedAlias)) {
    const nextAction = requestedSource === 'override'
      ? `pass an alias defined under spawn.models in the Tower profile (or "inherit") as spawnModel; "${short(requestedAlias, 120)}" is not defined`
      : `set spawn.defaults.${slot} in the Tower profile to an alias defined under spawn.models or "inherit"; "${short(requestedAlias, 120)}" is not defined`
    throw new TowerToolError(
      'model-alias-unknown',
      `unknown model alias "${short(requestedAlias, 120)}" requested via ${requestedSource} for slot ${slot}; it is not defined under spawn.models`,
      { nextAction, details: { requestedAlias, requestedSource, slot } },
    )
  }
  const primary = { ...primaryCandidate(requestedAlias, pool[requestedAlias]), index: 0, directFallback: false }
  const rawFallback = pool[requestedAlias].fallback
  if (rawFallback !== undefined && !Array.isArray(rawFallback)) {
    throw new TowerToolError('config-invalid', `spawn.models.${short(requestedAlias, 120)}.fallback must be an array of alias names`)
  }
  const candidates = [primary]
  const seen = new Set([requestedAlias])
  for (const target of rawFallback ?? []) {
    if (!isNonEmptyString(target)) {
      throw new TowerToolError('config-invalid', `spawn.models.${short(requestedAlias, 120)}.fallback entries must be non-empty alias names`)
    }
    if (target === INHERIT_ALIAS) {
      throw new TowerToolError('config-invalid', `spawn.models.${short(requestedAlias, 120)}.fallback cannot name "inherit": inherit is only a primary selection or default, never a fallback candidate`)
    }
    if (!Object.hasOwn(pool, target)) {
      throw new TowerToolError(
        'model-alias-unknown',
        `spawn.models.${short(requestedAlias, 120)}.fallback references unknown model alias "${short(target, 120)}"`,
        { nextAction: `define "${short(target, 120)}" under spawn.models in the Tower profile or remove it from spawn.models.${short(requestedAlias, 120)}.fallback` },
      )
    }
    if (seen.has(target)) continue
    seen.add(target)
    if (seen.size > MAX_MODEL_CANDIDATES) {
      throw new TowerToolError(
        'config-invalid',
        `spawn.models.${short(requestedAlias, 120)}.fallback expands to more than ${MAX_MODEL_CANDIDATES} direct candidates including the primary (${[...seen].join(', ')}); at most ${MAX_MODEL_CANDIDATES} direct candidates including the primary alias are allowed`,
      )
    }
    const candidate = primaryCandidate(target, pool[target])
    candidates.push({ ...candidate, index: candidates.length, directFallback: true })
  }
  return { requestedAlias, requestedSource, slot, candidates }
}
