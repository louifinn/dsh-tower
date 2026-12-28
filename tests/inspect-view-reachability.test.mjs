// #420: table-driven production-surface contract for every declared inspect
// view. Pure and in-memory: derives production routes from the single facade
// ACL, its real camelCase -> internal handler translation and the collected
// inspect handler's real runner table; no legacy test registry is involved.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FACADE_ACL,
  FACADE_INPUTS,
  FACADE_METHOD_NAMES,
  checkFacadeAccess,
  facadeMethodAllowed,
  methodsForRole,
} from '../domain/facade/acl.js'
import { FACADE_ROLES } from '../domain/facade-contract.js'
import { inspectViewSurface, toLegacyArgs, validateFacadeInput } from '../domain/facade/input.js'
import { INSPECT_VIEWS, INTERNAL_ONLY_INSPECT_VIEWS } from '../domain/vocabulary.js'
import { INSPECT_DESCRIPTION, INSPECT_VIEW_RUNNERS } from '../tools/inspect.js'
import { INSPECT_VIEWS as CARD_INSPECT_VIEWS } from '../domain/dsh-go-card-view.js'

const ROUTED_VIEWS = Object.freeze(Object.keys(INSPECT_VIEW_RUNNERS))

/** The production route target each declared view must keep today (#420). */
const REQUIRED_PRODUCTION_ROUTES = Object.freeze({
  status: 'repo.status',
  roster: 'agent.roster',
  diff: 'mission.diff',
  preflight: 'mission.preflight',
  findings: 'mission.findings',
  doctor: 'repo.doctor',
  cleanup: 'repo.cleanup',
})

/** Build one minimal valid facade input for the route targets under audit. */
function minimalValidInput(method) {
  /** @type {Record<string, any>} */
  const input = {}
  for (const [key, spec] of Object.entries(FACADE_INPUTS[method] ?? {})) {
    if (spec.required !== true) continue
    const types = Array.isArray(spec.type) ? spec.type : [spec.type]
    if (types.includes('string')) {
      if (Array.isArray(spec.enum)) input[key] = spec.enum[0]
      else if (key === 'missionId') input[key] = 'M1'
      else if (key === 'agent') input[key] = 'worker-m1'
      else input[key] = 'x'
    } else if (types.includes('integer')) input[key] = spec.min ?? 1
    else if (types.includes('boolean')) input[key] = true
    else if (types.includes('array')) input[key] = [{}]
    else if (types.includes('object')) input[key] = {}
    else input[key] = 'x'
  }
  return input
}

function surface(overrides = {}) {
  return inspectViewSurface({
    views: INSPECT_VIEWS,
    routedViews: ROUTED_VIEWS,
    internalOnly: INTERNAL_ONLY_INSPECT_VIEWS,
    ...overrides,
  })
}

function productionView(surfaceResult, view) {
  return surfaceResult.decisions.find((decision) => decision.view === view)
}

test('declared inspect views and projection catalogs agree; no current view is internal-only', () => {
  assert.deepEqual([...INSPECT_VIEWS], ['status', 'roster', 'diff', 'preflight', 'findings', 'doctor', 'cleanup'])
  assert.equal(Object.isFrozen(INSPECT_VIEWS), true)
  assert.deepEqual(INTERNAL_ONLY_INSPECT_VIEWS, [], 'all seven declared views are production-reachable today; the escape hatch is empty')
  assert.equal(Object.isFrozen(INTERNAL_ONLY_INSPECT_VIEWS), true)
  // The collected internal handler routes exactly the declared catalog; a
  // view cannot fall through silently to another runner.
  assert.deepEqual([...ROUTED_VIEWS].sort(), [...INSPECT_VIEWS].sort())
  for (const view of INSPECT_VIEWS) assert.equal(typeof INSPECT_VIEW_RUNNERS[view], 'function', `${view} has a real inspect runner`)
  // The DSH Go read-only card projection's shared validator set is derived from
  // the canonical vocabulary; it cannot drift into a second hand list.
  assert.deepEqual([...CARD_INSPECT_VIEWS].sort(), [...INSPECT_VIEWS].sort())
  // #420 must not grow the model-facing description past its 300-char budget.
  assert.ok(INSPECT_DESCRIPTION.length <= 300, `INSPECT_DESCRIPTION is ${INSPECT_DESCRIPTION.length} chars`)
  for (const view of INSPECT_VIEWS) assert.ok(INSPECT_DESCRIPTION.includes(view), `description still names ${view}`)
})

test('production-surface contract: every declared view is reachable exactly once through real ACL route targets', () => {
  const result = surface()
  assert.deepEqual(result.problems, [])
  // Table-driven: one decision per declared view, in declared order, accounted
  // for exactly once as production-reachable or internal-only.
  assert.equal(result.decisions.length, INSPECT_VIEWS.length)
  assert.equal(new Set(result.decisions.map((decision) => decision.view)).size, INSPECT_VIEWS.length)
  const internalDecisions = result.decisions.filter((decision) => decision.kind === 'internal')
  assert.deepEqual(internalDecisions, [], 'no declared view hides behind the internal-only escape hatch')
  const productionDecisions = result.decisions.filter((decision) => decision.kind === 'production')
  assert.equal(productionDecisions.length, INSPECT_VIEWS.length)
  assert.deepEqual(productionDecisions.map((decision) => decision.view), [...INSPECT_VIEWS])

  for (const decision of productionDecisions) {
    assert.ok(decision.routes.length > 0, `${decision.view} has at least one production route target`)
    assert.ok(
      decision.routes.some((route) => route.method === REQUIRED_PRODUCTION_ROUTES[decision.view]),
      `${decision.view} keeps its required production route ${REQUIRED_PRODUCTION_ROUTES[decision.view]}`,
    )
    for (const route of decision.routes) {
      // Every route target is a real ACL method, not an invented name.
      assert.equal(Object.hasOwn(FACADE_ACL, route.method), true, `${route.method} is a real FACADE_ACL method`)
      assert.equal(FACADE_METHOD_NAMES.includes(route.method), true)
      const row = FACADE_ACL[route.method]
      assert.equal(row.handler, route.method, `${route.method} is the ACL row's own handler`)
      assert.equal(row.resolveAs, 'tower_inspect', `${route.method} resolves to the collected internal inspect handler, never a direct tool`)
      assert.equal(row.access, 'read', `${route.method} is a read method`)
      assert.equal(route.access, row.access)
      assert.deepEqual(route.roles, [...row.roles])
      // Prove the actual production translation chain for a valid input, not
      // merely a hand table: validateFacadeInput -> toLegacyArgs -> view.
      const input = minimalValidInput(route.method)
      const validated = validateFacadeInput(route.method, input)
      const legacy = toLegacyArgs(route.method, validated)
      assert.equal(legacy.view, decision.view, `tower.${route.method}(valid input) routes to the ${decision.view} view`)
    }
  }
  // Pin the ticket's canonical mapping explicitly while allowing documented
  // aliases (repo.gate, mission.get, mission.list, agent.get) to route too.
  for (const [view, requiredMethod] of Object.entries(REQUIRED_PRODUCTION_ROUTES)) {
    const routes = productionView(result, view).routes.map((route) => route.method)
    assert.ok(routes.includes(requiredMethod), `${view}: ${routes.join(', ')} includes ${requiredMethod}`)
  }
  assert.deepEqual(productionView(result, 'status').routes.map((route) => route.method), ['repo.status', 'repo.gate', 'mission.list', 'mission.get'])
  assert.deepEqual(productionView(result, 'roster').routes.map((route) => route.method), ['agent.roster', 'agent.get'])
  assert.deepEqual(productionView(result, 'cleanup').routes.map((route) => route.method), ['repo.cleanup'])
  assert.deepEqual(productionView(result, 'doctor').routes.map((route) => route.method), ['repo.doctor'])
})

test('documented role reachability: every production read route is open to all five roles by real ACL predicates', () => {
  const result = surface()
  assert.deepEqual(result.problems, [])
  assert.deepEqual([...FACADE_ROLES].sort(), ['reviewer', 'survey', 'survey-sandbox', 'tower', 'worker'])
  for (const role of FACADE_ROLES) {
    const visible = methodsForRole(role, () => true)
    for (const decision of result.decisions) {
      assert.equal(decision.kind, 'production')
      const reachable = decision.routes.some(
        (route) =>
          facadeMethodAllowed(route.method, role, () => true) &&
          checkFacadeAccess(route.method, role, () => true).ok &&
          visible.includes(route.method),
      )
      assert.equal(reachable, true, `${role} can reach declared view ${decision.view} through tower_script ACL`)
    }
  }
  for (const decision of result.decisions) {
    if (decision.kind !== 'production') continue
    for (const route of decision.routes) {
      assert.deepEqual(route.roles, [...FACADE_ROLES], `${route.method} documents all roles`)
      for (const role of FACADE_ROLES) {
        assert.equal(facadeMethodAllowed(route.method, role, () => true), true, `${route.method} allowed for ${role}`)
        assert.equal(checkFacadeAccess(route.method, role, (() => true)).ok, true, `${route.method} access ok for ${role}`)
      }
    }
  }
})

test('mutation proof: removing repo.cleanup from production routing reddens the contract while cleanup stays declared', () => {
  assert.ok(INSPECT_VIEWS.includes('cleanup'), 'cleanup stays declared in INSPECT_VIEWS')
  assert.deepEqual(toLegacyArgs('repo.cleanup', {}), { view: 'cleanup' })

  // 1. Remove the real ACL row (production mapping). cleanup remains declared,
  // so the derived contract must report it unreachable.
  const aclWithoutCleanup = { ...FACADE_ACL }
  delete aclWithoutCleanup['repo.cleanup']
  const withoutAclRoute = surface({ acl: aclWithoutCleanup })
  const aclDecision = productionView(withoutAclRoute, 'cleanup')
  assert.equal(aclDecision.kind, 'unreachable')
  assert.deepEqual(aclDecision.routes, [])
  assert.ok(
    withoutAclRoute.problems.includes(
      'declared inspect view cleanup is not reachable from any model-facing tower_script method and is not declared internal-only with a rationale',
    ),
  )
  assert.equal(withoutAclRoute.problems.length, 1, 'only cleanup is broken; all other declared views stay reachable')
  for (const view of INSPECT_VIEWS.filter((entry) => entry !== 'cleanup')) {
    assert.equal(productionView(withoutAclRoute, view).kind, 'production', `${view} remains production-reachable`)
  }

  // 2. Keep the ACL row but remove its facade translation (as if the
  // `case 'repo.cleanup'` branch in toLegacyArgs were deleted): the ACL method
  // still exists but no longer routes to the cleanup view, so cleanup reddens.
  const legacyArgsWithoutCleanupTranslation = (method, input) =>
    method === 'repo.cleanup' ? { ...input } : toLegacyArgs(method, input)
  const withoutTranslation = surface({ legacyArgs: legacyArgsWithoutCleanupTranslation })
  const translationDecision = productionView(withoutTranslation, 'cleanup')
  assert.equal(translationDecision.kind, 'unreachable')
  assert.ok(
    withoutTranslation.problems.includes(
      'declared inspect view cleanup is not reachable from any model-facing tower_script method and is not declared internal-only with a rationale',
    ),
  )
  assert.equal(withoutTranslation.problems.length, 1)
  assert.equal(productionView(withoutTranslation, 'doctor').kind, 'production')

  // 3. Keep ACL + translation but remove cleanup from the actual inspect runner
  // table: the contract names the mapped facade method that no longer reaches
  // a routed inspect handler.
  const withoutCleanupRunner = surface({ routedViews: ROUTED_VIEWS.filter((view) => view !== 'cleanup') })
  const runnerDecision = productionView(withoutCleanupRunner, 'cleanup')
  assert.equal(runnerDecision.kind, 'unreachable')
  assert.ok(
    withoutCleanupRunner.problems.includes(
      'declared inspect view cleanup is mapped by tower_script method(s) repo.cleanup but the inspect handler does not route it; add an inspect handler or declare it internal-only with a rationale',
    ),
  )
  assert.equal(withoutCleanupRunner.problems.length, 1)

  // 4. A row can no longer substitute a non-cleanup route: cleanup is declared,
  // still production-routed, but the full contract remains green only with
  // the real mapping restored.
  assert.deepEqual(surface().problems, [])
})

test('internal-only escape hatch: validates declared views and non-empty reasons, and rejects reachable or unknown entries', () => {
  // Valid synthetic internal-only declaration for an unreachable declared view
  // is accepted and accounted exactly once as internal.
  const probe = {
    views: [...INSPECT_VIEWS, 'diagnostic-probe'],
    routedViews: ROUTED_VIEWS,
  }
  const undeclaredRoute = surface(probe)
  assert.ok(
    undeclaredRoute.problems.includes(
      'declared inspect view diagnostic-probe is not reachable from any model-facing tower_script method and is not declared internal-only with a rationale',
    ),
  )
  const accepted = surface({
    ...probe,
    internalOnly: [{ view: 'diagnostic-probe', reason: '  pure internal diagnostics only; never exposed through tower_script  ' }],
  })
  assert.deepEqual(accepted.problems, [])
  assert.equal(accepted.decisions.length, INSPECT_VIEWS.length + 1)
  const internal = productionView(accepted, 'diagnostic-probe')
  assert.equal(internal.kind, 'internal')
  assert.equal(internal.reason, 'pure internal diagnostics only; never exposed through tower_script')
  assert.equal(productionView(accepted, 'cleanup').kind, 'production')
  assert.equal(accepted.decisions.filter((decision) => decision.kind === 'internal').length, 1)

  // Empty/whitespace/missing/non-string reasons fail closed.
  for (const bad of [{ view: 'diagnostic-probe', reason: '' }, { view: 'diagnostic-probe', reason: '   ' }, { view: 'diagnostic-probe' }, { view: 'diagnostic-probe', reason: 7 }]) {
    const invalidReason = surface({ ...probe, internalOnly: [bad] })
    assert.ok(invalidReason.problems.includes('internal-only inspect view diagnostic-probe needs a non-empty rationale'), JSON.stringify(bad))
    assert.ok(invalidReason.problems.length > 0)
  }
  // Malformed and duplicate entries fail closed.
  const malformed = surface({ ...probe, internalOnly: [null] })
  assert.ok(malformed.problems.some((problem) => /needs a declared view name and a non-empty rationale/.test(problem)))
  const duplicate = surface({
    ...probe,
    internalOnly: [
      { view: 'diagnostic-probe', reason: 'first reason' },
      { view: 'diagnostic-probe', reason: 'second reason' },
    ],
  })
  assert.ok(duplicate.problems.includes('internal-only inspect view diagnostic-probe is listed more than once'))
  // Unknown (not declared) internal-only views fail closed.
  const unknown = surface({ internalOnly: [{ view: 'ghost', reason: 'not in INSPECT_VIEWS' }] })
  assert.ok(unknown.problems.includes('internal-only inspect view ghost is not a declared inspect view'))
  // A currently production-reachable view cannot be relabeled internal-only.
  const reachable = surface({ internalOnly: [{ view: 'cleanup', reason: 'pretending cleanup is private' }] })
  assert.ok(
    reachable.problems.includes(
      'inspect view cleanup is listed internal-only but is production-reachable via repo.cleanup; remove it from the internal-only declaration',
    ),
  )
  assert.equal(productionView(reachable, 'cleanup').kind, 'internal')
  // Duplicate declared views are rejected rather than double-accounted.
  const duplicateDeclared = surface({ views: [...INSPECT_VIEWS, 'cleanup'] })
  assert.ok(duplicateDeclared.problems.includes('declared inspect view cleanup is listed more than once'))
  assert.equal(duplicateDeclared.decisions.length, INSPECT_VIEWS.length)
  // The real canonical declaration stays empty and the real surface stays green.
  assert.deepEqual(INTERNAL_ONLY_INSPECT_VIEWS, [])
  assert.deepEqual(surface().problems, [])
})
