// M324 (#359, ADR 0027) pure-domain, config-layering and fallback-activation tests.
import './helpers/ptc-stub.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTowerConfig } from '../domain/config/schema.js'
import { TowerToolError } from '../domain/errors.js'
import {
  INHERIT_ALIAS,
  MAX_MODEL_CANDIDATES,
  RULE_TEXT_MAX_CHARS,
  allowedRoutesSummary,
  assertSpawnConfigAllowed,
  inspectRepoRoutingLayer,
  inspectSpawnRoutingConfig,
  isAllowedModelRoute,
  planModelRouteChain,
  resolveRepoRoutingSelection,
  validateRepoRoutingLayer,
} from '../domain/routing/model-pool.js'
import {
  buildModelRoutingError,
  classifyActivationFailure,
  createModelAssignment,
} from '../domain/routing/fallback.js'
import {
  MODEL_ROUTING_CONTEXT_LIMITS,
  renderModelRoutingContext,
} from '../domain/routing/context.js'
import {
  describeModelAssignment,
  isValidModelAssignment,
  modelAssignmentView,
  readInheritedParentRoute,
  sanitizeRoutingError,
} from '../domain/routing/provenance.js'
import { startActivationWithFallback } from '../app/spawn-routing.js'
import { stateShapeError } from '../domain/state/schema.js'
import { SCHEMA_VERSION } from '../domain/mission.js'
import { missionSummary, spawnSummary } from '../domain/summary.js'
import { agentRowSummary } from '../domain/read/views.js'
import { readHostModelSelection } from '../host/model-routing.js'

const ENFORCED = (routes) => ({ mode: 'enforced', routes })
const DISABLED = { mode: 'disabled', routes: [] }
const enabledPolicy = (provider, model) => ({ allowedRoutes: () => [{ provider, model }] })

test('Host policy reader: ctx.get() is authoritative with no own-property fallback; absent stays unavailable, throw stays fail-closed, plain embedder ctx still works', () => {
  let directReads = 0
  const fresh = enabledPolicy('p', 'fresh')
  const stale = enabledPolicy('p', 'stale')
  const registryCtx = { get: (name) => name === 'subagentModelSelection' ? fresh : undefined }
  Object.defineProperty(registryCtx, 'subagentModelSelection', { get() { directReads += 1; return stale } })
  assert.deepEqual(readHostModelSelection(registryCtx), { mode: 'enforced', routes: [{ provider: 'p', model: 'fresh' }] })
  assert.equal(directReads, 0)

  // A registry that cannot find the service means genuinely absent, even when
  // an embedder left an old own property shadowing the registry name.
  registryCtx.get = () => undefined
  assert.deepEqual(readHostModelSelection(registryCtx), { mode: 'unavailable', routes: [], reason: 'Host subagent model selection service is not mounted' })
  assert.equal(directReads, 0)

  // A throwing lookup is not proof of absence and must never read the shadow.
  registryCtx.get = () => { throw new Error('registry failed') }
  const failed = readHostModelSelection(registryCtx)
  assert.equal(failed.mode, 'invalid')
  assert.equal(failed.code, 'INVALID_MODEL_SELECTION_SETTINGS')
  assert.match(failed.reason, /service lookup threw/)
  assert.match(failed.error, /registry failed/)
  assert.equal(directReads, 0)

  // Embedders with no registry keep exposing the live service directly.
  assert.deepEqual(readHostModelSelection({ subagentModelSelection: stale }), { mode: 'enforced', routes: [{ provider: 'p', model: 'stale' }] })
})

function cordisStyleProxy(getService) {
  return new Proxy({}, {
    get(_target, property) {
      if (property === 'get') return (name) => getService(name)
      throw new Error(`cannot get property "${String(property)}" without inject`)
    },
  })
}

test('Host policy reader: Cordis-style strict ctx.get proxy never touches optional direct properties; absent is unavailable and does not block routing, present valid is enforced, lookup errors fail closed', () => {
  const absent = cordisStyleProxy((name) => {
    assert.equal(name, 'subagentModelSelection')
    return undefined
  })
  assert.throws(() => absent.subagentModelSelection, /cannot get property "subagentModelSelection" without inject/)
  const unavailable = readHostModelSelection(absent)
  assert.deepEqual(unavailable, { mode: 'unavailable', routes: [], reason: 'Host subagent model selection service is not mounted' })
  assert.doesNotThrow(() => assertSpawnConfigAllowed(resolveTowerConfig(poolConfig()).spawn, unavailable))
  assert.equal(isAllowedModelRoute({ provider: 'p-cloud', model: 'large-2' }, unavailable), true)

  const present = cordisStyleProxy((name) => name === 'subagentModelSelection' ? enabledPolicy('p', 'live') : undefined)
  assert.deepEqual(readHostModelSelection(present), { mode: 'enforced', routes: [{ provider: 'p', model: 'live' }] })

  const lookupFailed = readHostModelSelection(cordisStyleProxy(() => { throw new Error('registry failed') }))
  assert.equal(lookupFailed.mode, 'invalid')
  assert.equal(lookupFailed.code, 'INVALID_MODEL_SELECTION_SETTINGS')
  assert.match(lookupFailed.reason, /service lookup threw/)
  assert.match(lookupFailed.error, /registry failed/)
  assert.doesNotMatch(lookupFailed.error, /without inject/)
})

function poolConfig(extra = {}) {
  return {
    spawn: {
      models: {
        cheap: { provider: 'p-local', model: 'small-1', description: 'Cheap routine work', reasoningEffort: 'low', fallback: ['strong', 'cheap', 'other'] },
        strong: { provider: 'p-cloud', model: 'large-2', description: 'Hard implementation', fallback: ['other'] },
        other: { provider: 'p-backup', model: 'mid-3', maxTokens: 4096 },
      },
      defaults: { worker: 'cheap', reviewer: 'strong', survey: 'other' },
      ...extra,
    },
  }
}

function failure(code, message, name = 'LlmError') {
  const error = new Error(message)
  error.name = name
  error.code = code
  return error
}

function fakeSubagents(handler) {
  const calls = []
  return {
    calls,
    list: () => ['spawn'],
    async startActivation(input) {
      calls.push(input)
      const action = handler(calls.length, input)
      if (action === 'throw') return handler(calls.length, input)
      if (action && action.__throw) throw action.error
      return {
        childId: `child-${calls.length}`,
        result: action?.result ?? Promise.resolve({ stopReason: 'completed', diagnostic: null }),
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Configuration ownership and shape
// ---------------------------------------------------------------------------

test('config: profile-owned spawn.models/defaults/followMain/rule defaults and strict route shape', () => {
  const resolved = resolveTowerConfig({
    spawn: {
      models: { cheap: { provider: 'p', model: 'm', description: 'd', reasoningEffort: 'low', maxTokens: 128, fallback: ['cheap'] } },
      defaults: { worker: 'cheap', reviewer: 'inherit' },
      followMain: true,
      rule: { enabled: true, text: 'literal rule' },
      agentCanEditRule: true,
    },
  })
  assert.deepEqual(resolved.spawn.models.cheap, { provider: 'p', model: 'm', description: 'd', reasoningEffort: 'low', maxTokens: 128, fallback: ['cheap'] })
  assert.deepEqual(resolved.spawn.defaults, { worker: 'cheap', reviewer: 'inherit' })
  assert.equal(resolved.spawn.followMain, true)
  assert.deepEqual(resolved.spawn.rule, { enabled: true, text: 'literal rule', requireApproval: true })
  assert.equal(resolved.spawn.agentCanEditRule, true)
  // Defaults when omitted.
  const empty = resolveTowerConfig({})
  assert.deepEqual(empty.spawn.models, {})
  assert.deepEqual(empty.spawn.defaults, {})
  assert.equal(empty.spawn.followMain, false)
  assert.deepEqual(empty.spawn.rule, { enabled: false, text: '', requireApproval: true })
  assert.equal(empty.spawn.agentCanEditRule, false)
  // Resolved output is a fixed point (profile + repo merge relies on it).
  assert.deepEqual(resolveTowerConfig(resolved), resolved)
  // No removed 2.x route keys survive in the schema.
  for (const key of ['workerModel', 'reviewerModel', 'surveyModel']) assert.equal(key in resolved.spawn, false)
})

test('config: unknown route keys, missing/blank provider/model, bad option values and reserved inherit alias are rejected', () => {
  assert.throws(
    () => resolveTowerConfig({ spawn: { models: { cheap: { provider: 'p', model: 'm', typo: 1 } } } }),
    (error) => error.code === 'config-unknown-key' && /spawn\.models\.cheap.*typo/.test(error.message) && /provider, model, description/.test(error.message),
  )
  for (const route of [
    { model: 'm' },
    { provider: 'p' },
    { provider: '', model: 'm' },
    { provider: '   ', model: 'm' },
    { provider: 'p', model: '' },
    { provider: 'p', model: 'm', description: 7 },
    { provider: 'p', model: 'm', reasoningEffort: '' },
    { provider: 'p', model: 'm', maxTokens: 0 },
    { provider: 'p', model: 'm', maxTokens: 1.5 },
    { provider: 'p', model: 'm', fallback: 'strong' },
    { provider: 'p', model: 'm', fallback: ['ok', ''] },
  ]) {
    assert.throws(() => resolveTowerConfig({ spawn: { models: { bad: route } } }), (error) => error.code === 'config-invalid', JSON.stringify(route))
  }
  assert.throws(
    () => resolveTowerConfig({ spawn: { models: { inherit: { provider: 'p', model: 'm' } } } }),
    (error) => error.code === 'config-invalid' && /reserved/.test(error.message) && /inherit/.test(error.message),
  )
  assert.throws(() => resolveTowerConfig({ spawn: { models: [] } }), (error) => error.code === 'config-invalid')
})

test('config: fallback direct membership, dedupe and max four candidates are enforced at load', () => {
  const four = resolveTowerConfig({
    spawn: {
      defaults: { worker: 'a' },
      models: {
        a: { provider: 'p', model: 'a', fallback: ['a', 'b', 'b', 'c', 'd'] },
        b: { provider: 'p', model: 'b', fallback: ['d'] },
        c: { provider: 'p', model: 'c' },
        d: { provider: 'p', model: 'd' },
      },
    },
  })
  assert.equal(four.spawn.models.a.fallback.length, 5, 'raw config is preserved; effective deduped candidates are bounded')
  assert.deepEqual(planModelRouteChain({ spawn: four.spawn, slot: 'worker' }).candidates.map((c) => c.alias), ['a', 'b', 'c', 'd'])
  assert.equal(MAX_MODEL_CANDIDATES, 4)
  const tooMany = () => resolveTowerConfig({
    spawn: {
      models: {
        a: { provider: 'p', model: 'a', fallback: ['b', 'c', 'd', 'e'] },
        b: { provider: 'p', model: 'b' },
        c: { provider: 'p', model: 'c' },
        d: { provider: 'p', model: 'd' },
        e: { provider: 'p', model: 'e' },
      },
    },
  })
  assert.throws(tooMany, (error) => error.code === 'config-invalid' && /at most 4 direct candidates/.test(error.message))
  assert.throws(
    () => resolveTowerConfig({ spawn: { models: { a: { provider: 'p', model: 'a', fallback: ['ghost'] } } } }),
    (error) => error.code === 'model-alias-unknown' && /fallback references unknown model alias "ghost"/.test(error.message) && error.message.includes('spawn.models.a.fallback'),
  )
  assert.throws(
    () => resolveTowerConfig({ spawn: { models: { a: { provider: 'p', model: 'a', fallback: ['inherit'] } } } }),
    (error) => error.code === 'config-invalid' && /never a fallback candidate/.test(error.message),
  )
})

test('config: defaults only accept worker/reviewer/survey and a defined alias or inherit; rule keys are strict', () => {
  assert.throws(
    () => resolveTowerConfig({ spawn: { defaults: { builder: 'x' } } }),
    (error) => error.code === 'config-unknown-key' && /spawn\.defaults.*builder/.test(error.message),
  )
  assert.throws(
    () => resolveTowerConfig({ spawn: { defaults: { worker: 'ghost' } } }),
    (error) => error.code === 'model-alias-unknown' && /spawn\.defaults\.worker.*ghost/.test(error.message) && /spawn\.models/.test(error.message),
  )
  assert.throws(() => resolveTowerConfig({ spawn: { defaults: { worker: '' } } }), (error) => error.code === 'config-invalid')
  assert.throws(() => resolveTowerConfig({ spawn: { followMain: 'yes' } }), (error) => error.code === 'config-invalid' || error.code === 'config-unknown-key')
  assert.throws(() => resolveTowerConfig({ spawn: { rule: { enabled: true, text: 'x', extra: 1 } } }), (error) => error.code === 'config-unknown-key' && /spawn\.rule.*extra/.test(error.message))
  assert.throws(() => resolveTowerConfig({ spawn: { rule: { text: 'x'.repeat(RULE_TEXT_MAX_CHARS + 1) } } }), (error) => error.code === 'config-invalid')
  assert.equal(resolveTowerConfig({ spawn: { rule: { text: 'x'.repeat(RULE_TEXT_MAX_CHARS) } } }).spawn.rule.text.length, RULE_TEXT_MAX_CHARS)
  assert.throws(() => resolveTowerConfig({ spawn: { agentCanEditRule: 'yes' } }), (error) => error.code === 'config-invalid')
})

test('migration: every removed 2.x spawn.*Model key fails loudly naming spawn.models + spawn.defaults, never silently falls back', () => {
  for (const [key, slot] of [['workerModel', 'worker'], ['reviewerModel', 'reviewer'], ['surveyModel', 'survey']]) {
    assert.throws(
      () => resolveTowerConfig({ spawn: { [key]: { provider: 'p', model: 'old' }, defaults: { worker: 'inherit' } } }),
      (error) => error.code === 'config-unknown-key'
        && error.message.includes(`spawn.${key}`)
        && error.message.includes('spawn.models')
        && error.message.includes(`spawn.defaults.${slot}`)
        && error.message.includes('no silent fallback'),
      key,
    )
    // inspectSpawnRoutingConfig is the doctor-facing collector and reports it too.
    const { problems } = inspectSpawnRoutingConfig({ [key]: { provider: 'p', model: 'old' } })
    assert.ok(problems.some((entry) => entry.code === 'config-unknown-key' && entry.message.includes(`spawn.${key}`)))
  }
})

// ---------------------------------------------------------------------------
// Resolution and repository layering
// ---------------------------------------------------------------------------

test('resolution: role defaults, omitted default inheritance, override and explicit inherit sources', () => {
  const config = resolveTowerConfig(poolConfig())
  for (const [slot, alias] of [['worker', 'cheap'], ['reviewer', 'strong'], ['survey', 'other']]) {
    const plan = planModelRouteChain({ spawn: config.spawn, slot })
    assert.equal(plan.requestedAlias, alias)
    assert.equal(plan.requestedSource, 'default')
    assert.deepEqual(plan.candidates.map((c) => c.alias), slot === 'worker' ? ['cheap', 'strong', 'other'] : slot === 'reviewer' ? ['strong', 'other'] : ['other'])
    assert.equal(plan.candidates[0].index, 0)
    assert.equal(plan.candidates[0].directFallback, false)
    if (plan.candidates.length > 1) {
      assert.equal(plan.candidates[1].index, 1)
      assert.equal(plan.candidates[1].directFallback, true)
    }
  }
  // Omitted default inherits the parent/tower model.
  const omitted = resolveTowerConfig({ spawn: { models: { cheap: { provider: 'p', model: 'm' } } } })
  const inheritPlan = planModelRouteChain({ spawn: omitted.spawn, slot: 'worker' })
  assert.equal(inheritPlan.requestedAlias, INHERIT_ALIAS)
  assert.deepEqual(inheritPlan.candidates, [{ alias: 'inherit', index: 0, inherited: true, provider: null, model: null, options: {}, directFallback: false }])
  // Explicit override alias, including options.
  const override = planModelRouteChain({ spawn: config.spawn, slot: 'worker', override: 'strong' })
  assert.equal(override.requestedAlias, 'strong')
  assert.equal(override.requestedSource, 'override')
  assert.deepEqual(override.candidates[0].options, { provider: 'p-cloud', model: 'large-2' }, 'strong route has no reasoningEffort; its own values win over cheap')
  assert.deepEqual(planModelRouteChain({ spawn: config.spawn, slot: 'survey', override: 'cheap' }).candidates[0].options, { provider: 'p-local', model: 'small-1', reasoningEffort: 'low' })
  assert.deepEqual(planModelRouteChain({ spawn: config.spawn, slot: 'worker', override: 'other' }).candidates[0].options, { provider: 'p-backup', model: 'mid-3', maxTokens: 4096 })
  // Explicit inherit is accepted even when followMain is false (it is a selection, not a pool alias).
  for (const overrideValue of ['inherit']) {
    const p = planModelRouteChain({ spawn: { ...config.spawn, followMain: false }, slot: 'reviewer', override: overrideValue })
    assert.equal(p.requestedAlias, 'inherit')
    assert.equal(p.requestedSource, 'override')
    assert.equal(p.candidates[0].inherited, true)
  }
  // inherit works as an explicit default too.
  const defaultInherit = resolveTowerConfig({ spawn: { defaults: { reviewer: 'inherit' } } })
  assert.equal(planModelRouteChain({ spawn: defaultInherit.spawn, slot: 'reviewer' }).requestedAlias, 'inherit')
})

test('resolution: direct fallback is deduped, never recursive and bounded to four; unknown/bad override fails with stable code', () => {
  const config = resolveTowerConfig(poolConfig())
  const worker = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  // cheap lists [strong, cheap, other]; strong lists [other] but that is never expanded from a fallback candidate.
  assert.deepEqual(worker.candidates.map((c) => c.alias), ['cheap', 'strong', 'other'])
  const viaOverride = planModelRouteChain({ spawn: config.spawn, slot: 'worker', override: 'strong' })
  assert.deepEqual(viaOverride.candidates.map((c) => c.alias), ['strong', 'other'], 'only primary strong + its own direct [other], no recursion to other fallback')
  // A fallback candidate's own list is not walked.
  const direct = resolveTowerConfig({ spawn: { defaults: { worker: 'a' }, models: {
    a: { provider: 'p', model: 'a', fallback: ['b'] },
    b: { provider: 'p', model: 'b', fallback: ['c'] },
    c: { provider: 'p', model: 'c' },
  } } })
  assert.deepEqual(planModelRouteChain({ spawn: direct.spawn, slot: 'worker' }).candidates.map((c) => c.alias), ['a', 'b'])
  assert.throws(
    () => planModelRouteChain({ spawn: config.spawn, slot: 'worker', override: 'ghost' }),
    (error) => error.code === 'model-alias-unknown' && /ghost/.test(error.message) && /spawn\.models/.test(error.nextAction ?? '') && error.details?.requestedSource === 'override',
  )
  // Direct planner boundary: a runtime spawn config whose default alias is absent
  // (config load normally rejects this first) still yields the stable alias code.
  assert.throws(
    () => planModelRouteChain({ spawn: { ...config.spawn, defaults: { worker: 'ghost' } }, slot: 'worker' }),
    (error) => error.code === 'model-alias-unknown' && error.details?.requestedSource === 'default' && /spawn\.defaults\.worker/.test(error.nextAction ?? ''),
  )
  for (const bad of ['', '   ', null, 7, {}]) {
    assert.throws(() => planModelRouteChain({ spawn: config.spawn, slot: 'worker', override: bad }), (error) => error.code === 'invalid-argument', JSON.stringify(bad))
  }
})

test('repository layering: only spawn.defaults.{worker,reviewer,survey} selection is accepted; models/rules/permissions/followMain are profile-owned', () => {
  const base = resolveTowerConfig(poolConfig()).spawn
  // Valid selections: defined alias or inherit.
  assert.deepEqual(resolveRepoRoutingSelection({ spawn: { defaults: { worker: 'strong', reviewer: 'inherit' } } }, base), { worker: 'strong', reviewer: 'inherit' })
  for (const [key, value, pattern] of [
    ['models', { cheap: { provider: 'evil', model: 'x' } }, /cannot set spawn\.models.*profile-owned/],
    ['followMain', true, /cannot set spawn\.followMain.*profile-owned/],
    ['rule', { enabled: true, text: 'injected' }, /cannot set spawn\.rule.*profile-owned/],
    ['rule', { text: 'only text' }, /cannot set spawn\.rule/],
    ['agentCanEditRule', true, /cannot set spawn\.agentCanEditRule.*profile-owned/],
  ]) {
    assert.ok(inspectRepoRoutingLayer({ [key]: value }).some((p) => p.code === 'config-invalid' && pattern.test(p.message)), `${key} rejected`)
    assert.throws(() => validateRepoRoutingLayer({ [key]: value }, 'repo config'), (error) => error.code === 'config-invalid' && pattern.test(error.message))
    assert.throws(() => resolveRepoRoutingSelection({ spawn: { [key]: value } }, base), (error) => error.code === 'config-invalid')
  }
  assert.throws(() => resolveRepoRoutingSelection({ spawn: { defaults: { builder: 'strong' } } }, base), (error) => error.code === 'config-unknown-key')
  assert.throws(() => resolveRepoRoutingSelection({ spawn: { defaults: { worker: 'ghost' } } }, base), (error) => error.code === 'model-alias-unknown' && /not defined under spawn\.models in the Tower profile/.test(error.message))
  assert.throws(() => resolveRepoRoutingSelection({ spawn: { defaults: { worker: 7 } } }, base), (error) => error.code === 'config-invalid')
})

test('Host allowed-route membership: enforced non-empty set covers every alias, defaults, overrides; disabled/unavailable/empty impose no restriction', () => {
  const config = resolveTowerConfig(poolConfig())
  const allowedAll = ENFORCED([{ provider: 'p-local', model: 'small-1' }, { provider: 'p-cloud', model: 'large-2' }, { provider: 'p-backup', model: 'mid-3' }])
  assert.equal(assertSpawnConfigAllowed(config.spawn, allowedAll), 3)
  assert.equal(isAllowedModelRoute({ provider: 'p-cloud', model: 'large-2' }, allowedAll), true)
  assert.equal(isAllowedModelRoute({ provider: 'p-cloud', model: 'nope' }, allowedAll), false)
  for (const permissive of [DISABLED, { mode: 'unavailable', routes: [] }, ENFORCED([]), ENFORCED([{ provider: 'evil', model: 'x' }])].slice(0, 3)) {
    assert.doesNotThrow(() => assertSpawnConfigAllowed(config.spawn, permissive))
    assert.equal(isAllowedModelRoute({ provider: 'anything', model: 'goes' }, permissive), true)
  }
  // Even an unused pool alias outside the Host allowed set is a load-time violation.
  const allowedPartial = ENFORCED([{ provider: 'p-local', model: 'small-1' }])
  assert.throws(
    () => assertSpawnConfigAllowed(config.spawn, allowedPartial, { label: 'Tower config' }),
    (error) => error.code === 'model-route-not-allowed'
      && /spawn\.models\.strong/.test(error.message)
      && /p-cloud\/large-2/.test(error.message)
      && /p-local\/small-1/.test(error.message)
      && /defaultModel/.test(error.message)
      && /change spawn\.models\.strong/.test(error.nextAction ?? '')
      && error.details.violations.length === 2,
  )
  // Repository selecting an alias whose route the Host now excludes is rejected too.
  assert.throws(
    () => resolveRepoRoutingSelection({ spawn: { defaults: { worker: 'strong' } } }, config.spawn, { policy: allowedPartial }),
    (error) => error.code === 'model-route-not-allowed' && /spawn\.defaults\.worker/.test(error.message) && /p-cloud\/large-2/.test(error.message),
  )
  // A selection the Host setting disabled accepts the alias even when an old route list exists.
  assert.deepEqual(resolveRepoRoutingSelection({ spawn: { defaults: { worker: 'strong' } } }, config.spawn, { policy: DISABLED }), { worker: 'strong' })
})

// ---------------------------------------------------------------------------
// Context rendering
// ---------------------------------------------------------------------------

test('runtime context: current aliases, descriptions, reasoning efforts and enabled literal rule are bounded and inherit only appears with followMain', () => {
  const config = resolveTowerConfig(poolConfig({ followMain: false, rule: { enabled: true, text: 'Prefer {{unresolved_variable}} and ${not_a_template}; keep `ticks`.' } }))
  const text = renderModelRoutingContext(config)
  assert.match(text, /- cheap: Cheap routine work \(reasoning effort: low\)/)
  assert.match(text, /- strong: Hard implementation/)
  assert.match(text, /- other\s*$/m)
  // F324-5: with followMain:false neither the heading nor any pool bullet mentions `inherit`.
  assert.doesNotMatch(text, /inherit/i)
  assert.match(text, /Pass a configured alias from the pool as spawnModel to agent\.spawn or agent\.takeover/)
  assert.ok(text.includes('Prefer {{unresolved_variable}} and ${not_a_template}; keep `ticks`.'), 'rule text is emitted verbatim with no template/variable interpolation')
  assert.ok(text.includes('Tower operating rule (enabled; literal text, never interpolated):'))
  // An aliases-only context (no rule) likewise never advertises the reserved choice.
  const aliasesOnly = renderModelRoutingContext({ spawn: { followMain: false, models: { cheap: { provider: 'p', model: 'm' } } } })
  assert.match(aliasesOnly, /^-?Tower model routing.*configured alias from the pool/s)
  assert.doesNotMatch(aliasesOnly, /inherit/i)
  // followMain true adds both the reserved inherit heading choice and context bullet even with an otherwise empty pool.
  const withFollow = renderModelRoutingContext({ spawn: { followMain: true, models: {}, rule: { enabled: false, text: 'hidden' } } })
  assert.match(withFollow, /Pass a configured alias or "inherit" as spawnModel/)
  assert.match(withFollow, /- inherit: follow the tower's current model/)
  assert.doesNotMatch(withFollow, /hidden/)
  // Disabled rule is never injected even when text is present; enabled empty rule injects nothing.
  const disabled = renderModelRoutingContext({ spawn: { rule: { enabled: false, text: 'DO NOT INJECT' } } })
  assert.equal(disabled, '')
  const emptyEnabled = renderModelRoutingContext({ spawn: { rule: { enabled: true, text: '   \n ' } } })
  assert.equal(emptyEnabled, '')
  // Empty default config contributes nothing at all.
  assert.equal(renderModelRoutingContext(resolveTowerConfig({})), '')
})

test('runtime context: bounded size under long/many values and unchanged literal rule semantics', () => {
  const models = {}
  for (let i = 0; i < 100; i += 1) {
    models[`alias-${String(i).padStart(3, '0')}-${'x'.repeat(100)}`] = {
      provider: 'p', model: `m-${i}`, description: `Description ${i} ${'d'.repeat(600)}`, reasoningEffort: `effort-${'e'.repeat(100)}`,
    }
  }
  const ruleText = `RULE-START {{keep}} \${literal} ${'r'.repeat(RULE_TEXT_MAX_CHARS - 80)} RULE-END`
  const config = resolveTowerConfig({ spawn: { models, followMain: true, rule: { enabled: true, text: ruleText } } })
  const text = renderModelRoutingContext(config)
  assert.ok(text.length <= MODEL_ROUTING_CONTEXT_LIMITS.maxChars, `context ${text.length} <= ${MODEL_ROUTING_CONTEXT_LIMITS.maxChars}`)
  assert.ok(text.includes('- inherit: follow the tower\'s current model'))
  assert.match(text, /more model alias(es)?|more model aliases omitted/)
  assert.ok(text.includes('{{keep}}') && text.includes('${literal}'))
  // Direct hostile overlong rule is still clipped to the declared bounds.
  const huge = renderModelRoutingContext({ spawn: { rule: { enabled: true, text: 'z'.repeat(50000) } } })
  assert.ok(huge.length <= MODEL_ROUTING_CONTEXT_LIMITS.maxChars)
})

// ---------------------------------------------------------------------------
// Fallback activation policy
// ---------------------------------------------------------------------------

test('fallback: primary route error advances to the next direct deduped candidate and records requested alias, source fallback, actual model and every attempt', async () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  const subagents = fakeSubagents((call) => {
    if (call === 1) return { __throw: true, error: failure('RATE_LIMIT', 'provider p-local returned HTTP 429 rate limit') }
    return {}
  })
  const started = await startActivationWithFallback({
    subagents, provider: 'spawn', label: 'worker-M1', name: 'worker-M1', exec: { agent: { id: 'tower-agent' } }, plan, readPolicy: () => DISABLED,
    baseRequest: { cwd: '/tmp/w', prompt: [{ type: 'text', text: 'brief' }], parent: { id: 'tower-agent' }, maxDepth: 1 },
  })
  assert.equal(subagents.calls.length, 2)
  assert.deepEqual(subagents.calls[0].request.agentOptions, { provider: 'p-local', model: 'small-1', reasoningEffort: 'low' })
  assert.deepEqual(subagents.calls[1].request.agentOptions, { provider: 'p-cloud', model: 'large-2' }, 'fallback uses the candidate route only; no raw recursive expansion')
  assert.equal(started.activation.childId, 'child-2')
  const a = started.assignment
  assert.equal(isValidModelAssignment(a), true)
  assert.equal(a.requestedAlias, 'cheap')
  assert.equal(a.source, 'fallback')
  assert.equal(a.alias, 'strong')
  assert.equal(a.provider, 'p-cloud')
  assert.equal(a.model, 'large-2')
  assert.equal(a.outcome, 'started')
  assert.equal(a.inherited, false)
  assert.equal(a.attempts.length, 2)
  assert.deepEqual(a.attempts.map((x) => [x.alias, x.outcome, x.code]), [['cheap', 'failed', 'RATE_LIMIT'], ['strong', 'started', undefined]])
  assert.match(a.attempts[0].error, /429 rate limit/)
  assert.deepEqual(started.agentOptions, { provider: 'p-cloud', model: 'large-2' })
})

test('fallback: override success source is override and inherited parent model is recorded truthfully when available', async () => {
  const config = resolveTowerConfig(poolConfig())
  const subagents = fakeSubagents(() => ({}))
  const override = planModelRouteChain({ spawn: config.spawn, slot: 'reviewer', override: 'other' })
  const a = await startActivationWithFallback({
    subagents, provider: 'spawn', label: 'reviewer-M1', exec: { agent: { id: 't' } }, signal: undefined, plan: override, readPolicy: () => DISABLED,
    baseRequest: { cwd: '/tmp/r', prompt: [], parent: { id: 't' }, maxDepth: 1 },
  })
  assert.equal(a.assignment.requestedAlias, 'other')
  assert.equal(a.assignment.source, 'override')
  assert.equal(a.assignment.alias, 'other')
  assert.equal(a.assignment.provider, 'p-backup')
  assert.equal(a.assignment.model, 'mid-3')
  assert.equal(a.assignment.maxTokens, 4096)
  assert.equal(a.assignment.outcome, 'started')
  // inherit through explicit override with a parent whose current route is readable.
  const inheritPlan = planModelRouteChain({ spawn: config.spawn, slot: 'worker', override: 'inherit' })
  const sub2 = fakeSubagents(() => ({}))
  const parentAgent = { id: 'tower-agent', model: { current: () => ({ provider: 'main-p', model: 'main-m', reasoningEffort: 'high' }) } }
  const b = await startActivationWithFallback({
    subagents: sub2, provider: 'spawn', label: 'worker-M1', exec: { agent: parentAgent }, signal: undefined, plan: inheritPlan, readPolicy: () => ENFORCED([{ provider: 'other', model: 'x' }]),
    baseRequest: { cwd: '/tmp/w', prompt: [], parent: parentAgent, maxDepth: 1 },
  })
  assert.equal(sub2.calls.length, 1, 'inherit is not subject to explicit pool allowed-route membership and has no fallback list')
  assert.equal('agentOptions' in sub2.calls[0].request, false, 'inherit sends no explicit route; the Host parent route applies')
  assert.equal(b.assignment.requestedAlias, 'inherit')
  assert.equal(b.assignment.source, 'override')
  assert.equal(b.assignment.alias, 'inherit')
  assert.equal(b.assignment.inherited, true)
  assert.equal(b.assignment.provider, 'main-p')
  assert.equal(b.assignment.model, 'main-m')
  assert.equal(b.assignment.reasoningEffort, 'high')
  // Unknown parent route stays null/truthfully inherited rather than inventing defaultModel.
  assert.deepEqual(readInheritedParentRoute({ id: 't', options: { provider: 'throws', get model() { throw new Error('opaque') } } }), { provider: null, model: null })
  assert.deepEqual(readInheritedParentRoute({ id: 't', options: { provider: 'p-opt', model: 'm-opt' } }), { provider: 'p-opt', model: 'm-opt' })
})

test('fallback: all candidates fail -> model-fallback-exhausted lists every attempt and failure code, sanitizes likely secrets and never recurses past direct list', async () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  const subagents = fakeSubagents((call) => ({
    __throw: true,
    error: failure(['UNKNOWN_MODEL', 'QUOTA', 'SERVER'][call - 1], `provider attempt ${call} failed Authorization: Bearer sk-supersecret123456 api_key=topsecretvalue url=https://user:pass@example.test/path`),
  }))
  let caught
  try {
    await startActivationWithFallback({
      subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 't' } }, plan, readPolicy: () => DISABLED,
      baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 't' }, maxDepth: 1 },
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof TowerToolError)
  assert.equal(caught.code, 'model-fallback-exhausted')
  assert.equal(subagents.calls.length, 3, 'only the three unique direct candidates are tried; no recursive call')
  const a = caught.details.modelAssignment
  assert.equal(a.outcome, 'failed')
  assert.equal(a.requestedAlias, 'cheap')
  assert.equal(a.source, 'fallback')
  assert.equal(a.alias, 'other')
  assert.equal(a.provider, 'p-backup')
  assert.equal(a.model, 'mid-3')
  assert.deepEqual(a.attempts.map((x) => [x.alias, x.code]), [['cheap', 'UNKNOWN_MODEL'], ['strong', 'QUOTA'], ['other', 'SERVER']])
  assert.equal(caught.details.attempts.length, 3)
  for (const text of [caught.message, JSON.stringify(caught.details), describeModelAssignment(a)]) {
    assert.doesNotMatch(text, /sk-supersecret|topsecretvalue|user:pass/)
  }
  assert.match(caught.message, /after 3 attempt\(s\).*\[1\] cheap.*UNKNOWN_MODEL.*\[2\] strong.*QUOTA.*\[3\] other.*SERVER/)
  assert.match(caught.message, /spawn\.models\.cheap|cheap/)
  assert.match(caught.nextAction, /spawn\.models\.cheap/)
  assert.equal(isValidModelAssignment(a), true)
})

test('fallback: argument/ACL/domain TowerToolError and cancellation never trigger fallback and keep their own code', async () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  const bad = new TowerToolError('invalid-argument', 'bad spawn argument')
  const subagents = fakeSubagents(() => ({ __throw: true, error: bad }))
  await assert.rejects(
    () => startActivationWithFallback({
      subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 't' } }, plan, readPolicy: () => DISABLED,
      baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 't' }, maxDepth: 1 },
    }),
    (error) => error === bad && error.code === 'invalid-argument',
  )
  assert.equal(subagents.calls.length, 1, 'argument/ACL/domain validation error never advances to strong fallback')
  assert.equal(bad.modelAssignment.attempts.length, 1)
  assert.equal(bad.modelAssignment.attempts[0].code, 'invalid-argument')
  assert.equal(classifyActivationFailure(bad).fallbackEligible, false)
  for (const code of ['not-authorized', 'invalid-transition', 'approval-declined', 'config-invalid', 'cancelled', 'spawn-unavailable']) {
    assert.equal(classifyActivationFailure(new TowerToolError(code, 'domain refusal')).fallbackEligible, false, code)
  }
  const abort = new Error('aborted by caller')
  abort.name = 'AbortError'
  const subAbort = fakeSubagents(() => ({ __throw: true, error: abort }))
  await assert.rejects(
    () => startActivationWithFallback({ subagents: subAbort, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 't' } }, plan, readPolicy: () => DISABLED, baseRequest: { cwd: '/w', prompt: [], parent: { id: 't' }, maxDepth: 1 } }),
    (error) => error === abort,
  )
  assert.equal(subAbort.calls.length, 1)
  assert.equal(classifyActivationFailure(abort).fallbackEligible, false)
  // F324-3: positive classification against real installed rc.4 codes. The
  // capability/validation/admission failures below keep their own code and do
  // not advance to another alias.
  for (const [name, code, message] of [
    ['SubagentError', 'UNSUPPORTED_CAPABILITY', 'subagent provider "spawn" does not support the "agentOptions" capability'],
    ['SubagentError', 'CONTINUATION_UNAVAILABLE', 'continuable subagents require the agents service'],
    ['SubagentError', 'UNAUTHORIZED', 'subagent creation requires the exact live parent agent'],
    ['SubagentError', 'PRESET_UNAVAILABLE', 'the selected agent preset service is unavailable'],
    ['SubagentError', 'INVALID_DEPTH', 'subagent child depth exceeds the safe-integer range'],
    ['SubagentError', 'DEPTH_EXCEEDED', 'subagent child depth exceeds the configured maximum'],
    ['SubagentError', 'MODEL_SELECTION_DISABLED', 'child model selection is disabled for this tool instance'],
    ['SubagentError', 'INVALID_MODEL_SELECTION_SETTINGS', 'enabled subagent model selection requires at least one allowed model'],
    ['SubagentError', 'PERSISTENCE_UNAVAILABLE', 'continuation needs Session persistence that is absent or failed'],
    ['SubagentError', 'ACTIVATION_LIMIT_REACHED', 'the subagent tree is at its activation limit'],
    ['SubagentError', 'PROVIDER_CHANGED', 'the selected subagent provider was replaced while starting'],
    ['SubagentError', 'INVALID_CWD', 'out-of-process child working directory is not enterable'],
    ['SubagentError', 'WORKING_DIRECTORY_UNAVAILABLE', 'local subagents require the working-directory service'],
    ['LlmError', 'INVALID_REQUEST', 'the model request arguments are invalid'],
    ['LlmError', 'INVALID_CONFIG', 'provider configuration is invalid'],
    ['LlmError', 'INVALID_PREPARED_CALL', 'prepared call can only be dispatched once'],
    ['LlmError', 'CONTENT_REFUSED', 'the model provider refused the content'],
    ['LlmError', 'MALFORMED_RESPONSE', 'the provider returned a malformed response'],
    ['LlmError', 'INVALID_TOOL_ARGUMENTS', 'tool arguments were invalid'],
  ]) {
    const decision = classifyActivationFailure(failure(code, message, name))
    assert.equal(decision.fallbackEligible, false, `${name} ${code}`)
    assert.equal(decision.code, code, `${name} ${code} keeps its own code`)
  }
  // Real rc.4 route/model/provider codes positively classify as eligible and preserve the Host code for the attempt ledger.
  for (const [name, code, message] of [
    ['SubagentError', 'MODEL_ROUTE_NOT_ALLOWED', 'child LLM route "p/m" is not allowed by the current subagent model selection setting'],
    ['SubagentError', 'MODEL_UNAVAILABLE', 'cannot validate the selected subagent model because the LLM service is unavailable'],
    ['SubagentError', 'LLM_PROVIDER_NOT_FOUND', 'the requested LLM provider is not registered'],
    ['SubagentError', 'MODEL_DOES_NOT_SUPPORT_IMAGES', 'the selected child model does not accept image input'],
    ['LlmError', 'RATE_LIMIT', 'provider returned HTTP 429 rate limit'],
    ['LlmError', 'QUOTA', 'provider quota exhausted'],
    ['LlmError', 'ACCOUNT_QUOTA', 'account quota exhausted'],
    ['LlmError', 'SERVER', 'provider returned HTTP 503 service unavailable'],
    ['LlmError', 'HTTP_429', 'provider returned HTTP 429'],
    ['LlmError', 'UNKNOWN_MODEL', 'unknown model id'],
    ['LlmError', 'MODEL_UNSUPPORTED', 'model is not supported by this adapter'],
    ['LlmError', 'UNSUPPORTED_REASONING_EFFORT', 'reasoning effort is not supported by this model'],
    ['LlmError', 'INVALID_MODEL_MAX_TOKENS', 'maxTokens is invalid for this model'],
    ['LlmError', 'AUTH', 'provider authentication failed'],
    ['LlmError', 'INVALID_CREDENTIAL', 'provider credential is malformed'],
    ['LlmError', 'TIMEOUT', 'provider request timed out'],
    ['LlmError', 'TRANSPORT', 'provider transport failed'],
    ['LlmError', 'NO_ADAPTER', 'no LLM adapter is registered for provider'],
  ]) {
    const decision = classifyActivationFailure(failure(code, message, name))
    assert.equal(decision.fallbackEligible, true, `${name} ${code}`)
    assert.equal(decision.code, code, `${name} ${code}`)
  }
  // Untyped errors require a positive route/provider/quota message; an opaque
  // "boom" or an argument failure is not default-allowed into fallback.
  const plainRoute = classifyActivationFailure(new Error('provider p-local returned HTTP 429 rate limit'))
  assert.equal(plainRoute.fallbackEligible, true)
  assert.equal(plainRoute.code, 'model-route-unavailable')
  const opaque = classifyActivationFailure(new Error('boom before child started'))
  assert.equal(opaque.fallbackEligible, false)
  assert.equal(opaque.code, 'spawn-pre-start-failed')
  const plainArgs = classifyActivationFailure(new Error('invalid argument for provider route'))
  assert.equal(plainArgs.fallbackEligible, false)
})

test('fallback: Host allowed-route denial at spawn is a route error that can advance to an allowed direct candidate; all denied is bounded', async () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  const subagents = fakeSubagents(() => ({}))
  const started = await startActivationWithFallback({
    subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 't' } }, plan,
    readPolicy: () => ENFORCED([{ provider: 'p-cloud', model: 'large-2' }]),
    baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 't' }, maxDepth: 1 },
  })
  assert.equal(subagents.calls.length, 1, 'disallowed primary is never sent to Host startActivation')
  assert.equal(subagents.calls[0].request.agentOptions.provider, 'p-cloud')
  assert.deepEqual(started.assignment.attempts.map((x) => [x.alias, x.outcome, x.code]), [['cheap', 'failed', 'model-route-not-allowed'], ['strong', 'started', undefined]])
  assert.equal(started.assignment.source, 'fallback')
  // Single-candidate denial keeps model-route-not-allowed naming alias, route, allowed set and remedy.
  const only = resolveTowerConfig({ spawn: { defaults: { worker: 'cheap' }, models: { cheap: { provider: 'p-local', model: 'small-1' } } } })
  const singlePlan = planModelRouteChain({ spawn: only.spawn, slot: 'worker' })
  const subNone = fakeSubagents(() => ({}))
  await assert.rejects(
    () => startActivationWithFallback({ subagents: subNone, provider: 'spawn', label: 'w', exec: { agent: { id: 't' } }, plan: singlePlan, readPolicy: () => ENFORCED([{ provider: 'other', model: 'x' }]), baseRequest: { cwd: '/w', prompt: [], parent: { id: 't' }, maxDepth: 1 } }),
    (error) => error.code === 'model-route-not-allowed' && error.message.includes('spawnModel') && error.message.includes('p-local/small-1') && error.message.includes('other/x') && /defaultModel/.test(error.message),
  )
  assert.equal(subNone.calls.length, 0)
})

test('post-start: a started child is never switched even when its later result rejects with a quota error; fallback never runs after activation returned', async () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  let rejectResult
  const later = new Promise((_, reject) => { rejectResult = reject })
  const subagents = fakeSubagents((call) => (call === 1 ? { result: later } : {}))
  const started = await startActivationWithFallback({
    subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 't' } }, plan, readPolicy: () => DISABLED,
    baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 't' }, maxDepth: 1 },
  })
  assert.equal(subagents.calls.length, 1)
  assert.equal(started.assignment.alias, 'cheap')
  assert.equal(started.assignment.outcome, 'started')
  assert.equal(started.assignment.source, 'default')
  rejectResult(failure('QUOTA', 'provider quota exhausted during first step'))
  await assert.rejects(() => later, /quota exhausted/)
  // Give any detached thenable a chance; no second activation may occur.
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(subagents.calls.length, 1, 'started child is never switched and fallback never advances post-start')
  assert.equal(started.assignment.alias, 'cheap')
  assert.equal(started.assignment.outcome, 'started')
})

// ---------------------------------------------------------------------------
// R421 rework: failed inherit persistence, effective options, positive
// classification and fail-closed invalid Host selection
// ---------------------------------------------------------------------------

test('F324-1: a failed inherit candidate persists valid inherited:true failed provenance (null route, attempt code) instead of being dropped as malformed', async () => {
  const spawn = resolveTowerConfig({ spawn: { defaults: { worker: 'inherit' } } }).spawn
  const plan = planModelRouteChain({ spawn, slot: 'worker' })
  const unavailable = failure('MODEL_UNAVAILABLE', 'cannot validate the selected subagent model because the LLM service is unavailable', 'SubagentError')
  const subagents = fakeSubagents(() => ({ __throw: true, error: unavailable }))
  let caught
  try {
    await startActivationWithFallback({
      subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 'tower-agent' } }, plan, readPolicy: () => DISABLED,
      baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 'tower-agent' }, maxDepth: 1 },
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught instanceof TowerToolError)
  assert.equal(caught.code, 'model-route-unavailable')
  assert.equal(subagents.calls.length, 1)
  assert.equal('agentOptions' in subagents.calls[0].request, false)
  const assignment = caught.details.modelAssignment
  assert.equal(isValidModelAssignment(assignment), true, 'failed inherit provenance must pass the state validator so recordSpawnOutcome persists it')
  assert.equal(assignment.requestedAlias, 'inherit')
  assert.equal(assignment.source, 'default')
  assert.equal(assignment.alias, 'inherit')
  assert.equal(assignment.inherited, true)
  assert.equal(assignment.provider, null)
  assert.equal(assignment.model, null)
  assert.equal(assignment.outcome, 'failed')
  assert.deepEqual(assignment.attempts.map((a) => [a.alias, a.provider, a.model, a.outcome, a.code]), [['inherit', null, null, 'failed', 'MODEL_UNAVAILABLE']])
  assert.match(assignment.attempts[0].error, /cannot validate the selected subagent model/)
  assert.match(caught.message, /requested alias "inherit".*\[1\] inherit: failed \[MODEL_UNAVAILABLE\]/)
  const view = modelAssignmentView(assignment)
  assert.equal(view.known, true)
  assert.equal(view.inherited, true)
  // Explicit override failed-inherit shape (with error text) is also valid and reads as recorded, not unknown.
  const failedInherit = {
    requestedAlias: 'inherit', source: 'override', alias: 'inherit', provider: null, model: null, inherited: true,
    attempts: [{ alias: 'inherit', provider: null, model: null, outcome: 'failed', code: 'MODEL_UNAVAILABLE', error: 'LLM service unavailable', at: 1 }],
    outcome: 'failed', at: 2,
  }
  assert.equal(isValidModelAssignment(failedInherit), true)
  assert.equal(modelAssignmentView(failedInherit).status, 'recorded')
  assert.match(describeModelAssignment(failedInherit), /failed alias "inherit" \(parent session model\); attempts: \[1\] inherit: failed \[MODEL_UNAVAILABLE\]: LLM service unavailable/)
})

test('F324-3: real rc.4 SubagentError UNSUPPORTED_CAPABILITY/CONTINUATION_UNAVAILABLE/UNAUTHORIZED stay non-route, surface with their own code end to end and never retry fallback', async () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  for (const [code, message] of [
    ['UNSUPPORTED_CAPABILITY', 'subagent provider "spawn" does not support the "agentOptions" capability'],
    ['CONTINUATION_UNAVAILABLE', 'continuable subagents require the agents service'],
    ['UNAUTHORIZED', 'subagent creation requires the exact live parent agent'],
  ]) {
    const original = failure(code, message, 'SubagentError')
    const subagents = fakeSubagents(() => ({ __throw: true, error: original }))
    let surfaced
    try {
      await startActivationWithFallback({
        subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 'tower-agent' } }, plan, readPolicy: () => DISABLED,
        baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 'tower-agent' }, maxDepth: 1 },
      })
    } catch (error) {
      surfaced = error
    }
    assert.ok(surfaced instanceof TowerToolError)
    assert.equal(surfaced.code, code, 'Host non-route code is preserved end to end, never rewritten to model-route-unavailable/fallback-exhausted/tool-internal')
    assert.equal(surfaced.cause, original)
    assert.match(surfaced.message, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    assert.equal(surfaced.details.nonRoute, true)
    assert.equal(surfaced.details.hostErrorName, 'SubagentError')
    assert.equal(subagents.calls.length, 1, `${code} must not retry strong/other fallback candidates`)
    assert.equal(isValidModelAssignment(surfaced.details.modelAssignment), true)
    assert.equal(surfaced.details.modelAssignment.outcome, 'failed')
    assert.equal(surfaced.details.modelAssignment.alias, 'cheap')
    assert.deepEqual(surfaced.details.modelAssignment.attempts.map((a) => [a.alias, a.outcome, a.code]), [['cheap', 'failed', code]])
    assert.equal(isValidModelAssignment(original.modelAssignment), true, 'failed provenance is also attached to the original Host error')
  }
})

test('F324-2: started provenance records the effective child options after Host merge: inherited maxTokens, same-route parent effort, route-change effort drop and explicit alias overrides', async () => {
  const config = resolveTowerConfig({ spawn: {
    models: {
      same: { provider: 'p', model: 'm' },
      other: { provider: 'q', model: 'n' },
      tunedSame: { provider: 'p', model: 'm', reasoningEffort: 'low', maxTokens: 2048 },
      tunedOther: { provider: 'q', model: 'n', reasoningEffort: 'medium', maxTokens: 1024 },
    },
    defaults: { worker: 'same' },
  } })
  const parent = {
    id: 'tower-agent',
    options: { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 },
    model: { current: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) },
  }
  assert.deepEqual(readInheritedParentRoute(parent), { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 })
  const actualFor = async (override, agent = parent) => {
    const subagents = fakeSubagents(() => ({}))
    const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker', override })
    const started = await startActivationWithFallback({
      subagents, provider: 'spawn', label: 'worker-M1', exec: { agent }, plan, readPolicy: () => DISABLED,
      baseRequest: { cwd: '/tmp/w', prompt: [], parent: agent, maxDepth: 1 },
    })
    assert.equal(started.activation.childId, 'child-1')
    return { assignment: started.assignment, request: subagents.calls[0].request }
  }
  // Same-route alias naming neither effort nor maxTokens: Host keeps parent effort and parent maxTokens.
  const same = await actualFor(undefined)
  assert.deepEqual(same.request.agentOptions, { provider: 'p', model: 'm' })
  assert.equal(same.assignment.alias, 'same')
  assert.equal(same.assignment.provider, 'p')
  assert.equal(same.assignment.model, 'm')
  assert.equal(same.assignment.reasoningEffort, 'high')
  assert.equal(same.assignment.maxTokens, 4096)
  assert.equal(same.assignment.inherited, false)
  assert.equal(same.assignment.source, 'default')
  // Inherit records the full effective parent route including maxTokens from parent.options (current() has no maxTokens).
  const inherited = await actualFor('inherit')
  assert.equal('agentOptions' in inherited.request, false)
  assert.equal(inherited.assignment.alias, 'inherit')
  assert.equal(inherited.assignment.inherited, true)
  assert.equal(inherited.assignment.provider, 'p')
  assert.equal(inherited.assignment.model, 'm')
  assert.equal(inherited.assignment.reasoningEffort, 'high')
  assert.equal(inherited.assignment.maxTokens, 4096)
  assert.equal(inherited.assignment.source, 'override')
  assert.equal(inherited.assignment.attempts[0].provider, 'p')
  assert.equal(inherited.assignment.attempts[0].model, 'm')
  assert.equal(isValidModelAssignment(inherited.assignment), true)
  // Explicit alias fields override both parent controls on the same route.
  const tunedSame = await actualFor('tunedSame')
  assert.deepEqual(tunedSame.request.agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'low', maxTokens: 2048 })
  assert.equal(tunedSame.assignment.reasoningEffort, 'low')
  assert.equal(tunedSame.assignment.maxTokens, 2048)
  // Route change without an alias effort drops parent effort, but the Host still keeps parent maxTokens.
  const other = await actualFor('other')
  assert.deepEqual(other.request.agentOptions, { provider: 'q', model: 'n' })
  assert.equal(other.assignment.provider, 'q')
  assert.equal(other.assignment.model, 'n')
  assert.equal(Object.hasOwn(other.assignment, 'reasoningEffort'), false, 'route-owned parent effort is cleared when provider/model changes')
  assert.equal(other.assignment.maxTokens, 4096, 'parent maxTokens survives a route change unless the alias overrides it')
  // Route change with explicit alias controls records those instead.
  const tunedOther = await actualFor('tunedOther')
  assert.deepEqual(tunedOther.request.agentOptions, { provider: 'q', model: 'n', reasoningEffort: 'medium', maxTokens: 1024 })
  assert.equal(tunedOther.assignment.reasoningEffort, 'medium')
  assert.equal(tunedOther.assignment.maxTokens, 1024)
  // A recorded parent selection with no effort overrides the created options' effort: Host uses model.current() only.
  const recordedNoEffort = {
    id: 'tower-agent',
    options: { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 },
    model: { current: () => ({ provider: 'p', model: 'm' }) },
  }
  assert.deepEqual(readInheritedParentRoute(recordedNoEffort), { provider: 'p', model: 'm', maxTokens: 4096 })
  const sameNoEffort = await actualFor(undefined, recordedNoEffort)
  assert.equal(Object.hasOwn(sameNoEffort.assignment, 'reasoningEffort'), false, 'parent effort from created options is not resurrected when current() omits it')
  assert.equal(sameNoEffort.assignment.maxTokens, 4096)
  // current() returning undefined decides the route as absent; created maxTokens remains for an explicit alias to inherit.
  const noCurrentRoute = { id: 'tower-agent', options: { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 }, model: { current: () => undefined } }
  assert.deepEqual(readInheritedParentRoute(noCurrentRoute), { provider: null, model: null, maxTokens: 4096 })
  const otherNoParent = await actualFor('other', noCurrentRoute)
  assert.equal(otherNoParent.assignment.provider, 'q')
  assert.equal(Object.hasOwn(otherNoParent.assignment, 'reasoningEffort'), false)
  assert.equal(otherNoParent.assignment.maxTokens, 4096)
  // Fake/older agents without model.current() fall back best-effort to plain created options, including both controls.
  const optionsOnly = { id: 'tower-agent', options: { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 } }
  assert.deepEqual(readInheritedParentRoute(optionsOnly), { provider: 'p', model: 'm', reasoningEffort: 'high', maxTokens: 4096 })
  const optionsStarted = await actualFor(undefined, optionsOnly)
  assert.equal(optionsStarted.assignment.reasoningEffort, 'high')
  assert.equal(optionsStarted.assignment.maxTokens, 4096)
})

test('F324-4: present-but-invalid Host allowed-route policy fails closed in pure policy checks and before startActivation with stable model-selection-invalid code', async () => {
  const config = resolveTowerConfig(poolConfig())
  const invalidPolicy = { mode: 'invalid', routes: [], reason: 'the Host subagent model selection setting is enabled but its live allowedRoutes() validation failed', code: 'INVALID_MODEL_SELECTION_SETTINGS', error: 'enabled subagent model selection requires at least one allowed model' }
  assert.equal(isAllowedModelRoute({ provider: 'p-local', model: 'small-1' }, invalidPolicy), false, 'invalid policy is never unrestricted')
  assert.match(allowedRoutesSummary(invalidPolicy), /invalid Host subagent model selection configuration \(fail closed\)/)
  for (const [run, label] of [
    [() => assertSpawnConfigAllowed(config.spawn, invalidPolicy, { label: 'Tower config' }), /Tower config: Host subagent model selection configuration is invalid/],
    [() => resolveRepoRoutingSelection({ spawn: { defaults: { worker: 'inherit' } } }, config.spawn, { label: 'repo config at X', policy: invalidPolicy }), /repo config at X: Host subagent model selection configuration is invalid/],
  ]) {
    assert.throws(run, (error) => error.code === 'model-selection-invalid'
      && label.test(error.message)
      && /fail closed/.test(error.message)
      && /INVALID_MODEL_SELECTION_SETTINGS/.test(error.message)
      && /requires at least one allowed model/.test(error.message)
      && /allowedModels/.test(error.nextAction ?? '')
      && /disable/.test(error.nextAction ?? '')
      && error.details.mode === 'invalid')
  }
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  const subagents = fakeSubagents(() => ({}))
  await assert.rejects(
    () => startActivationWithFallback({
      subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 'tower-agent' } }, plan, readPolicy: () => invalidPolicy,
      baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 'tower-agent' }, maxDepth: 1 },
    }),
    (error) => error.code === 'model-selection-invalid' && /Tower spawn: Host subagent model selection configuration is invalid/.test(error.message) && /allowedModels/.test(error.nextAction ?? ''),
  )
  assert.equal(subagents.calls.length, 0, 'invalid policy refuses before any candidate is sent to the Host')
  // A throwing policy reader during spawn is also fail-closed, not an unrestricted fallback.
  await assert.rejects(
    () => startActivationWithFallback({
      subagents, provider: 'spawn', label: 'worker-M1', exec: { agent: { id: 'tower-agent' } }, plan, readPolicy: () => { throw new Error('policy getter failed') },
      baseRequest: { cwd: '/tmp/w', prompt: [], parent: { id: 'tower-agent' }, maxDepth: 1 },
    }),
    (error) => error.code === 'model-selection-invalid' && /policy lookup threw/.test(error.message),
  )
  assert.equal(subagents.calls.length, 0)
})

// ---------------------------------------------------------------------------
// Provenance validation, unknown old rows, sanitization
// ---------------------------------------------------------------------------

test('provenance: validator accepts only bounded truthful shapes; unknown/old rows read as explicit unknown and new rows stay detached', () => {
  const good = {
    requestedAlias: 'cheap', source: 'fallback', alias: 'strong', provider: 'p-cloud', model: 'large-2', inherited: false,
    attempts: [
      { alias: 'cheap', provider: 'p-local', model: 'small-1', outcome: 'failed', code: 'RATE_LIMIT', error: 'rate limit', at: 1 },
      { alias: 'strong', provider: 'p-cloud', model: 'large-2', outcome: 'started', at: 2 },
    ],
    outcome: 'started', at: 123,
  }
  assert.equal(isValidModelAssignment(good), true)
  const view = modelAssignmentView(good)
  assert.deepEqual(view, { known: true, status: 'recorded', ...good })
  // Copy is detached from stored state and re-viewing an already projected row is idempotent.
  view.attempts[0].alias = 'mutated'
  assert.equal(good.attempts[0].alias, 'cheap')
  view.attempts[0].alias = 'cheap'
  assert.deepEqual(modelAssignmentView(view), view)
  assert.deepEqual(modelAssignmentView(undefined), { known: false, status: 'unknown' })
  assert.deepEqual(modelAssignmentView(null), { known: false, status: 'unknown' })
  assert.deepEqual(modelAssignmentView({ alias: 'old-shape' }), { known: false, status: 'unknown' })
  for (const bad of [
    { ...good, source: 'inherit' },
    { ...good, outcome: 'unknown' },
    { ...good, attempts: [] },
    { ...good, attempts: Array.from({ length: 5 }, () => good.attempts[1]) },
    { ...good, attempts: [{ alias: 'cheap', provider: 'p', model: 'm', outcome: 'failed' }] },
    { ...good, extra: true },
    { ...good, provider: null },
    { ...good, maxTokens: 0 },
    { ...good, attempts: [{ ...good.attempts[1], extra: 1 }] },
  ]) {
    assert.equal(isValidModelAssignment(bad), false, JSON.stringify(bad))
  }
  const inheritGood = { ...good, requestedAlias: 'inherit', source: 'override', alias: 'inherit', inherited: true, provider: null, model: null, attempts: [{ alias: 'inherit', provider: null, model: null, outcome: 'started', at: 1 }] }
  assert.equal(isValidModelAssignment(inheritGood), true)
  assert.match(describeModelAssignment(good), /requested "cheap" via fallback: started alias "strong" \(p-cloud\/large-2\); attempts: \[1\] cheap p-local\/small-1: failed \[RATE_LIMIT\]: rate limit; \[2\] strong p-cloud\/large-2: started/)
  assert.match(describeModelAssignment(good), /requested "cheap" via fallback/)
  assert.equal(describeModelAssignment(undefined), 'model assignment unknown (no recorded model provenance)')
  const text = sanitizeRoutingError('Authorization: Bearer abc.def.ghi api_key=sk-live-1234567890 password: hunter2 https://user:pw@host.test/x sk-1234567890abcdef ' + 'x'.repeat(1000), 120)
  assert.doesNotMatch(text, /abc\.def\.ghi|sk-live|hunter2|user:pw|sk-1234567890|Bearer/)
  assert.match(text, /Authorization: (?:Bearer )?\[redacted\]/)
  assert.match(text, /api_key=\[redacted\]/)
  assert.ok(text.length <= 120)
  assert.match(sanitizeRoutingError('token Bearer abc.def failed'), /Bearer \[redacted\] failed/)
})

test('read projections: legacy roster/mission rows without provenance read as explicit unknown; new rows expose recorded actuals and spawn summary carries provenance', () => {
  const legacyAgent = agentRowSummary({ name: 'old-worker', role: 'worker', missionId: 'M1', state: 'inactive' })
  assert.deepEqual(legacyAgent.modelAssignment, { known: false, status: 'unknown' })
  const legacyMission = missionSummary({ id: 'M1', title: 'Old mission', kind: 'build', status: 'completed', scope: [], deps: [], tasks: [], owner: 'old-worker' })
  assert.deepEqual(legacyMission.latestAssignment, { known: false, status: 'unknown' })
  const assignment = {
    requestedAlias: 'cheap', source: 'fallback', alias: 'strong', provider: 'p-cloud', model: 'large-2', inherited: false,
    attempts: [{ alias: 'cheap', provider: 'p-local', model: 'small-1', outcome: 'failed', code: 'RATE_LIMIT', error: 'rate limit' }, { alias: 'strong', provider: 'p-cloud', model: 'large-2', outcome: 'started' }],
    outcome: 'started', at: 5,
  }
  const newAgent = agentRowSummary({ name: 'worker-m2', role: 'worker', missionId: 'M2', state: 'active', modelAssignment: assignment })
  assert.equal(newAgent.modelAssignment.known, true)
  assert.equal(newAgent.modelAssignment.provider, 'p-cloud')
  assert.equal(newAgent.modelAssignment.attempts.length, 2)
  // agentRowSummary is idempotent on an already-projected roster view row.
  assert.deepEqual(agentRowSummary({ ...newAgent }).modelAssignment, newAgent.modelAssignment)
  const newMission = missionSummary({ id: 'M2', title: 'New mission', kind: 'build', status: 'active', scope: [], deps: [], tasks: [], owner: 'worker-m2', latestAssignment: assignment })
  assert.equal(newMission.latestAssignment.known, true)
  assert.equal(newMission.latestAssignment.model, 'large-2')
  const summary = spawnSummary({ name: 'worker-m2', agentId: 'child-2', role: 'worker', missionId: 'M2', preset: 'tower-worker', provider: 'spawn', provisioning: 'branch-worktree', created: true, briefingChars: 10, takeover: false, modelAssignment: newAgent.modelAssignment }, { childId: 'child-2' })
  assert.equal(summary.modelAssignment.alias, 'strong')
  assert.equal(summary.modelAssignment.source, 'fallback')
  // A legacy spawn summary without report provenance stays unchanged (no fabricated field).
  assert.equal('modelAssignment' in spawnSummary({ name: 'w', agentId: 'c', role: 'worker', missionId: 'M1', preset: 'p', provider: 'spawn', provisioning: 'none', created: false, briefingChars: 1, takeover: false }, { childId: 'c' }), false)
})

test('state schema: legacy rows without provenance stay valid; malformed additive provenance is rejected as state-corrupt shape', () => {
  const legacy = { schemaVersion: SCHEMA_VERSION, missions: [{ id: 'M1', kind: 'build', tasks: [], deps: [] }], roster: [{ name: 'worker-m1' }] }
  assert.equal(stateShapeError(legacy), null, 'old rows without optional fields remain valid and read as unknown')
  const valid = {
    schemaVersion: SCHEMA_VERSION,
    missions: [{ id: 'M1', kind: 'build', tasks: [], deps: [], latestAssignment: { requestedAlias: 'inherit', source: 'default', alias: 'inherit', provider: null, model: null, inherited: true, attempts: [{ alias: 'inherit', provider: null, model: null, outcome: 'started' }], outcome: 'started', at: 1 } }],
    roster: [{ name: 'worker-m1', modelAssignment: { requestedAlias: 'cheap', source: 'default', alias: 'cheap', provider: 'p', model: 'm', inherited: false, attempts: [{ alias: 'cheap', provider: 'p', model: 'm', outcome: 'started' }], outcome: 'started', at: 1 } }],
  }
  assert.equal(stateShapeError(valid), null)
  const badRoster = structuredClone(valid); badRoster.roster[0].modelAssignment.extra = true
  assert.match(stateShapeError(badRoster) ?? '', /invalid roster entry modelAssignment/)
  const badMission = structuredClone(valid); badMission.missions[0].latestAssignment.source = 'fabricated'
  assert.match(stateShapeError(badMission) ?? '', /invalid latestAssignment/)
  const oldOnlyShape = structuredClone(legacy); oldOnlyShape.roster[0].modelAssignment = 'not-an-object'
  assert.match(stateShapeError(oldOnlyShape) ?? '', /modelAssignment/)
})

test('error catalogue: routing codes are stable, documented and builder keeps final attempts + bounded details', () => {
  const config = resolveTowerConfig(poolConfig())
  const plan = planModelRouteChain({ spawn: config.spawn, slot: 'worker' })
  const assignment = createModelAssignment({ plan, now: 10 })
  assignment.outcome = 'failed'
  assignment.alias = 'cheap'
  assignment.provider = 'p-local'
  assignment.model = 'small-1'
  assignment.attempts.push({ alias: 'cheap', provider: 'p-local', model: 'small-1', outcome: 'failed', code: 'X', error: 'x', at: 1 })
  const error = buildModelRoutingError({ assignment, policy: DISABLED })
  assert.equal(error.code, 'model-route-unavailable')
  assert.match(error.message, /requested alias "cheap" via default failed after 1 attempt/)
  assert.match(error.nextAction, /spawn\.models\.cheap\.fallback/)
  assert.equal(error.details.finalCode, 'model-route-unavailable')
})
