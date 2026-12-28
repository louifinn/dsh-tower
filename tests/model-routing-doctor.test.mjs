// M324 (#359, ADR 0027): Host model-selection/catalog adapters and doctor rows.
import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveTowerConfig } from '../domain/config/schema.js'
import { readHostModelSelection, inspectHostModelCatalog } from '../host/model-routing.js'
import { modelRoutingCheck } from '../host/doctor-model-routing.js'

function ctxWith(services = {}) {
  return { get: (name) => services[name] }
}

const PROFILE = {
  spawn: {
    models: {
      cheap: { provider: 'p', model: 'm1', description: 'cheap', fallback: ['strong'] },
      strong: { provider: 'p', model: 'm2', reasoningEffort: 'high' },
    },
    defaults: { worker: 'cheap', reviewer: 'inherit', survey: 'strong' },
    followMain: false,
    rule: { enabled: true, text: 'literal rule' },
    agentCanEditRule: false,
  },
}

test('Host subagentModelSelection adapter: allowedRoutes() is the only source; never reads defaultModel/defaultRoute; only valid disabled or genuinely absent service is unrestricted, present invalid selection is fail-closed mode invalid', () => {
  let enabled = true
  let routes = [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }]
  let defaultRouteReads = 0
  const service = {
    allowedRoutes() { return enabled ? routes.map((route) => ({ ...route })) : undefined },
    defaultRoute() { defaultRouteReads += 1; throw new Error('Tower must never read defaultRoute') },
    get defaultModel() { defaultRouteReads += 1; throw new Error('Tower must never read defaultModel') },
  }
  const ctx = ctxWith({ subagentModelSelection: service })
  const enforced = readHostModelSelection(ctx)
  assert.equal(enforced.mode, 'enforced')
  assert.deepEqual(enforced.routes, [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }])
  assert.equal(defaultRouteReads, 0)
  enabled = false
  assert.deepEqual(readHostModelSelection(ctx), { mode: 'disabled', routes: [] })
  enabled = true
  // A valid enabled setting never returns an empty/duplicate/malformed list:
  // installed 0.4.0-rc.1 (like rc.4) throws INVALID_MODEL_SELECTION_SETTINGS before returning.
  routes = []
  let invalid = readHostModelSelection(ctx)
  assert.equal(invalid.mode, 'invalid')
  assert.equal(invalid.code, 'INVALID_MODEL_SELECTION_SETTINGS')
  assert.match(invalid.reason, /enabled but the allowed route list is empty/)
  assert.equal(defaultRouteReads, 0)
  routes = [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm1' }]
  invalid = readHostModelSelection(ctx)
  assert.equal(invalid.mode, 'invalid')
  assert.match(invalid.reason, /repeats route "p\/m1"/)
  routes = [{ provider: 'p', model: 'm1' }, { provider: 'p', model: '' }]
  invalid = readHostModelSelection(ctx)
  assert.equal(invalid.mode, 'invalid')
  assert.match(invalid.reason, /malformed provider\/model entry/)
  routes = [{ provider: 'p', model: 'm1' }]
  // Real 0.4.0-rc.1 / rc.4 shape: enabled allowedRoutes() throws SubagentError INVALID_MODEL_SELECTION_SETTINGS (message from model-selection-settings.ts).
  service.allowedRoutes = () => {
    const error = new Error('enabled subagent model selection requires at least one allowed model')
    error.name = 'SubagentError'
    error.code = 'INVALID_MODEL_SELECTION_SETTINGS'
    throw error
  }
  invalid = readHostModelSelection(ctx)
  assert.equal(invalid.mode, 'invalid')
  assert.equal(invalid.code, 'INVALID_MODEL_SELECTION_SETTINGS')
  assert.match(invalid.reason, /live allowedRoutes\(\) validation failed/)
  assert.match(invalid.error, /requires at least one allowed model/)
  assert.equal(defaultRouteReads, 0)
  // Any error from a present service's policy reader is fail-closed, not an unrestricted guess.
  service.allowedRoutes = () => { throw new Error('policy storage unavailable') }
  invalid = readHostModelSelection(ctx)
  assert.equal(invalid.mode, 'invalid')
  assert.match(invalid.error, /policy storage unavailable/)
  assert.equal(defaultRouteReads, 0)
  // Missing service is genuinely absent: unavailable (no installed setting to enforce).
  assert.equal(readHostModelSelection(ctxWith({})).mode, 'unavailable')
  // A lookup that itself throws is not proof of absence: fail closed.
  assert.equal(readHostModelSelection({ get() { throw new Error('registry failed') } }).mode, 'invalid')
  // Plain enabled test-double shape is supported without touching default fields; invalid lists still fail closed.
  assert.deepEqual(readHostModelSelection(ctxWith({ subagentModelSelection: { enabled: true, allowedModels: [{ provider: 'q', model: 'z' }] } })), { mode: 'enforced', routes: [{ provider: 'q', model: 'z' }] })
  assert.equal(readHostModelSelection(ctxWith({ subagentModelSelection: { enabled: false, allowedModels: [] } })).mode, 'disabled')
  assert.equal(readHostModelSelection(ctxWith({ subagentModelSelection: { enabled: true, allowedModels: [] } })).mode, 'invalid')
  assert.equal(readHostModelSelection(ctxWith({ subagentModelSelection: { enabled: true, allowedModels: [{ provider: 'q', model: 'z' }, { provider: 'q', model: 'z' }] } })).mode, 'invalid')
  assert.equal(readHostModelSelection(ctxWith({ subagentModelSelection: { enabled: true } })).mode, 'invalid')
  assert.equal(readHostModelSelection(ctxWith({ subagentModelSelection: { someOtherApi: true } })).mode, 'invalid')
})

test('Host catalog check is best-effort and advisory: listed, unlisted, unregistered provider, catalog errors and unavailable service never reject a model', async () => {
  const calls = []
  const llm = {
    listProviders: () => [{ id: 'p' }, { id: 'p2' }],
    async listModels(provider) {
      calls.push(provider)
      if (provider === 'p') return [{ id: 'm1', provider: 'p', name: 'M1' }, { id: 'm2', provider: 'p', name: 'M2' }]
      if (provider === 'p2') return [{ id: 'listed', provider: 'p2', name: 'Listed' }]
      throw new Error('catalog fetch failed api_key=supersecretvalue')
    },
  }
  const ctx = ctxWith({ llm })
  assert.equal((await inspectHostModelCatalog(ctx, [])).status, 'ok', 'no pool routes: no catalog work')
  const allListed = await inspectHostModelCatalog(ctx, [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }])
  assert.equal(allListed.status, 'ok')
  assert.equal(allListed.listed.length, 2)
  assert.deepEqual(calls, ['p'], 'models for one provider share one cached listModels call')
  const unlisted = await inspectHostModelCatalog(ctx, [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'not-in-catalog' }, { provider: 'p-unregistered', model: 'x' }])
  assert.equal(unlisted.status, 'advisory')
  assert.equal(unlisted.available, true)
  assert.deepEqual(unlisted.listed, [{ provider: 'p', model: 'm1' }])
  assert.equal(unlisted.unlisted.length, 2)
  assert.match(unlisted.unlisted[0].reason, /not listed.*advisory; spawn remains authoritative/)
  assert.match(unlisted.unlisted[1].reason, /provider is not registered/)
  assert.equal(calls.includes('p-unregistered'), false, 'an unregistered provider is reported without calling listModels')
  // A provider that is registered but whose catalog throws is advisory with sanitized error, never a hard failure.
  const throwingLlm = {
    listProviders: () => [{ id: 'p3' }],
    async listModels() { throw new Error('HTTP 500 catalog unavailable Authorization: Bearer sk-catalog-secret12345') },
  }
  const errored = await inspectHostModelCatalog(ctxWith({ llm: throwingLlm }), [{ provider: 'p3', model: 'model-x' }])
  assert.equal(errored.status, 'advisory')
  assert.equal(errored.errors.length, 1)
  assert.equal(errored.unlisted[0].reason, 'catalog unavailable for provider "p3"')
  assert.doesNotMatch(JSON.stringify(errored), /sk-catalog-secret12345/)
  // Missing ctx.llm returns unavailable (warn-worthy), never throws or rejects.
  assert.equal((await inspectHostModelCatalog(ctxWith({}), [{ provider: 'p', model: 'm1' }])).status, 'unavailable')
  assert.equal((await inspectHostModelCatalog(ctxWith({ llm: {} }), [{ provider: 'p', model: 'm1' }])).status, 'unavailable')
})

test('doctor model-routing: pass for valid pool; fail for invalid pool, removed legacy keys, Host allowed-route violations and invalid enabled Host selection; warn only for advisory catalog', async () => {
  const config = resolveTowerConfig(PROFILE)
  const policy = { allowedRoutes: () => [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm2' }] }
  const llm = {
    listProviders: () => [{ id: 'p' }],
    async listModels() { return [{ id: 'm1' }, { id: 'm2' }] },
  }
  const okCtx = ctxWith({ subagentModelSelection: policy, llm })
  const pass = await modelRoutingCheck({ ctx: okCtx, config, profile: { spawn: { ...PROFILE.spawn, rule: { enabled: true, text: 'literal rule' } } } })
  assert.equal(pass.id, 'model-routing')
  assert.equal(pass.status, 'pass', pass.detail)
  assert.match(pass.detail, /model pool: 2 aliases \(cheap, strong\)/)
  assert.match(pass.detail, /defaults: worker=cheap, reviewer=inherit, survey=strong/)
  assert.match(pass.detail, /followMain=false/)
  assert.match(pass.detail, /rule=enabled\(12 chars\)/)
  assert.match(pass.detail, /agentCanEditRule=false/)
  assert.match(pass.detail, /Host allowed routes enforced \(p\/m1, p\/m2\)/)
  assert.match(pass.detail, /Host catalog: 2 route\(s\) listed/)

  // Invalid pool in effective config or raw profile: fail naming the defect.
  const invalidRaw = { spawn: { models: { cheap: { provider: 'p' } } } }
  const failInvalid = await modelRoutingCheck({ ctx: okCtx, config, profile: invalidRaw })
  assert.equal(failInvalid.status, 'fail')
  assert.match(failInvalid.detail, /spawn\.models\.cheap\.model is required/)
  assert.ok(failInvalid.action)
  // Tampered resolved config (bypassing resolveTowerConfig) is still diagnosed as invalid.
  const tampered = structuredClone(config)
  tampered.spawn.models.cheap.provider = ''
  const failTampered = await modelRoutingCheck({ ctx: okCtx, config: tampered, profile: {} })
  assert.equal(failTampered.status, 'fail')
  assert.match(failTampered.detail, /spawn\.models\.cheap\.provider is required/)

  // Legacy removed keys in the raw profile: explicit migration failure naming new keys.
  for (const [key, slot] of [['workerModel', 'worker'], ['reviewerModel', 'reviewer'], ['surveyModel', 'survey']]) {
    const legacy = await modelRoutingCheck({ ctx: okCtx, config: resolveTowerConfig({}), profile: { spawn: { [key]: { provider: 'p', model: 'old' } } } })
    assert.equal(legacy.status, 'fail', key)
    assert.match(legacy.detail, new RegExp(`spawn\\.${key}`))
    assert.match(legacy.detail, /removed in 3\.0\.0/)
    assert.match(legacy.detail, /spawn\.models/)
    assert.match(legacy.detail, new RegExp(`spawn\\.defaults\\.${slot}`))
    assert.match(legacy.action, /spawn\.models|spawn\.defaults|removed/)
  }

  // Host policy excludes a pool alias -> fail naming alias, route, allowed set and remedy.
  const narrow = ctxWith({ subagentModelSelection: { allowedRoutes: () => [{ provider: 'p', model: 'm1' }] }, llm })
  const failPolicy = await modelRoutingCheck({ ctx: narrow, config, profile: {} })
  assert.equal(failPolicy.status, 'fail')
  assert.match(failPolicy.detail, /model-route-not-allowed/)
  assert.match(failPolicy.detail, /spawn\.models\.strong/)
  assert.match(failPolicy.detail, /p\/m2/)
  assert.match(failPolicy.detail, /p\/m1/)
  assert.match(failPolicy.action, /spawn\.models\.strong/)

  // F324-4: installed 0.4.0-rc.1 (like rc.4) enabled-but-invalid allowedRoutes() throw is a doctor FAIL naming invalid selection config; it never passes as unrestricted.
  const invalidSelectionPolicy = {
    allowedRoutes() {
      const error = new Error('enabled subagent model selection requires at least one allowed model')
      error.name = 'SubagentError'
      error.code = 'INVALID_MODEL_SELECTION_SETTINGS'
      throw error
    },
  }
  const invalidSelectionCtx = ctxWith({ subagentModelSelection: invalidSelectionPolicy, llm })
  const failInvalidSelection = await modelRoutingCheck({ ctx: invalidSelectionCtx, config, profile: {} })
  assert.equal(failInvalidSelection.status, 'fail')
  assert.match(failInvalidSelection.detail, /model-selection-invalid/)
  assert.match(failInvalidSelection.detail, /Host subagent model selection configuration is invalid \(fail closed\)/)
  assert.match(failInvalidSelection.detail, /INVALID_MODEL_SELECTION_SETTINGS/)
  assert.match(failInvalidSelection.detail, /requires at least one allowed model/)
  assert.match(failInvalidSelection.action, /subagentModelSelection setting/)
  assert.match(failInvalidSelection.action, /allowedModels/)
  assert.match(failInvalidSelection.action, /disable enabled model selection/)
  // Duplicate enabled list and a service present without a readable policy API also fail closed in doctor.
  const dupSelection = await modelRoutingCheck({ ctx: ctxWith({ subagentModelSelection: { enabled: true, allowedModels: [{ provider: 'p', model: 'm1' }, { provider: 'p', model: 'm1' }] }, llm }), config, profile: {} })
  assert.equal(dupSelection.status, 'fail')
  assert.match(dupSelection.detail, /repeats route "p\/m1"/)
  const opaqueService = await modelRoutingCheck({ ctx: ctxWith({ subagentModelSelection: { opaque: true }, llm }), config, profile: {} })
  assert.equal(opaqueService.status, 'fail')
  assert.match(opaqueService.detail, /exposes neither allowedRoutes\(\) nor an enabled state/)

  // Advisory catalog: unlisted model warns, never fails, and explicitly keeps spawn authoritative.
  const unlistedCtx = ctxWith({ subagentModelSelection: policy, llm: { listProviders: () => [{ id: 'p' }], async listModels() { return [{ id: 'm1' }] } } })
  const advisory = await modelRoutingCheck({ ctx: unlistedCtx, config, profile: {} })
  assert.equal(advisory.status, 'warn')
  assert.match(advisory.detail, /Host catalog advisory: p\/m2: not listed by the provider catalog \(advisory; spawn remains authoritative\)/)
  assert.ok(advisory.action)
  // Catalog service unavailable is also only a warning.
  const noCatalog = await modelRoutingCheck({ ctx: ctxWith({ subagentModelSelection: policy }), config, profile: {} })
  assert.equal(noCatalog.status, 'warn')
  assert.match(noCatalog.detail, /Host model catalog unavailable.*spawn remains authoritative/)

  // Disabled Host selection with no catalog routes / no pool still passes cleanly.
  const emptyConfig = resolveTowerConfig({})
  const empty = await modelRoutingCheck({ ctx: ctxWith({}), config: emptyConfig, profile: {} })
  assert.equal(empty.status, 'pass')
  assert.match(empty.detail, /model pool: 0 aliases/)
  assert.match(empty.detail, /Host catalog: 0 route\(s\) listed/)
})
