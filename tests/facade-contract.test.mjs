// M323 facade contract matrices: one ACL row per method, strict schemas, result
// helpers, limits and the staged scheduler/forge boundary. Pure domain tests
// plus the dispatched tower_script surface for reserved slots.
import test from 'node:test'
import assert from 'node:assert/strict'
import { FACADE_ACL, FACADE_METHOD_NAMES, FACADE_NAMESPACES, FACADE_ACCESS_CLASSES, FACADE_DEFAULT_ASYNC_METHODS, FACADE_HUMAN_GATE_METHODS, REMOVED_FACADE_METHODS, methodsForRole, checkFacadeAccess, facadeMethodAllowed } from '../domain/facade/acl.js'
import { FACADE_ROLES } from '../domain/facade-contract.js'
import { FACADE_INPUTS } from '../domain/facade/acl.js'
import { validateFacadeInput, toLegacyArgs, isPlainObject } from '../domain/facade/input.js'
import { actionOutcome, refusalOutcome, facadeDetachedHandle, detachedHandle } from '../domain/facade/results.js'
import { validateTowerScriptInput, facadeRuntimeLimits, countLines, FACADE_MAX_CALLS, FACADE_MAX_CODE_CHARS, FACADE_MAX_CODE_LINES, FACADE_MAX_OUTPUT_CHARS, FACADE_MAX_OUTPUT_LINES, FACADE_MAX_TIMEOUT_MS, FACADE_DEFAULT_TIMEOUT_MS, FACADE_MIN_TIMEOUT_MS, FACADE_RUNTIME_ERROR_KINDS } from '../domain/facade/limits.js'
import { INTERNAL_FACADE_SERVICES, FACADE_EXTENSION_SLOTS, MODEL_ROUTING_SURFACE, RESERVED_MODEL_ALIAS, REMOVED_WAIT_SURFACE, isExtensionDescriptor } from '../domain/facade/boundary.js'
import { TowerToolError } from '../domain/errors.js'
import { runVmProgram } from '../adapters/ptc-vm.js'

test('ACL metadata: every ADR method exists once with closed access/roles/ownership and every declared input is validated', () => {
  assert.deepEqual(Object.keys(FACADE_ACL), FACADE_METHOD_NAMES)
  assert.equal(new Set(FACADE_METHOD_NAMES).size, 71)
  assert.deepEqual(FACADE_ACCESS_CLASSES, ['read', 'write', 'action', 'admin'])
  const namespaceSet = new Set(FACADE_NAMESPACES)
  for (const method of FACADE_METHOD_NAMES) {
    const row = FACADE_ACL[method]
    const [ns, verb] = method.split('.')
    assert.ok(namespaceSet.has(ns), `${method} uses a declared namespace`)
    assert.equal(row.namespace, ns)
    assert.equal(row.verb, verb)
    assert.ok(FACADE_ACCESS_CLASSES.includes(row.access), `${method} access`)
    assert.ok(row.roles.length > 0 && row.roles.every((role) => FACADE_ROLES.includes(role)), `${method} roles`)
    assert.equal(new Set(row.roles).size, row.roles.length, `${method} roles unique`)
    assert.ok(row.ownership.length > 0)
    assert.equal(Object.isFrozen(row), true)
    assert.equal(Object.isFrozen(row.roles), true)
    assert.equal(Object.isFrozen(row.fields), true)
    assert.equal(Object.hasOwn(FACADE_INPUTS, method), true)
    // Unknown keys are always refused; snake_case carries the camelCase hint.
    assert.throws(() => validateFacadeInput(method, { definitelyNotAnInput: true }), (e) => e.code === 'invalid-argument' && /does not declare input key/.test(e.message))
    assert.throws(() => validateFacadeInput(method, { snake_case_key: true }), (e) => e.code === 'invalid-argument')
    // Every declared field rejects an impossible value type (or null where not any).
    for (const [key, spec] of Object.entries(row.fields)) {
      if (spec.type !== 'any') {
        const wrong = Array.isArray(spec.type) ? 42 : spec.type === 'string' ? 42 : spec.type === 'boolean' ? 'yes' : spec.type === 'array' ? 'not-array' : spec.type === 'object' ? 'not-object' : spec.type === 'integer' ? 1.25 : 'not-number'
        assert.throws(() => validateFacadeInput(method, { [key]: wrong }), (e) => e.code === 'invalid-argument', `${method}.${key} rejects wrong type`)
      }
      if (spec.required === true) assert.throws(() => validateFacadeInput(method, {}), (e) => e.code === 'invalid-argument', `${method} requires ${key}`)
    }
  }
  assert.deepEqual([...FACADE_DEFAULT_ASYNC_METHODS].sort(), ['mission.complete', 'mission.merge', 'test.run', 'verify.run'])
  assert.deepEqual([...FACADE_HUMAN_GATE_METHODS].sort(), ['mission.accept', 'mission.revisePlan', 'repo.init', 'rule.set'])
  assert.deepEqual([...REMOVED_FACADE_METHODS].sort(), ['poll', 'sleep', 'subscribe', 'wait', 'watch'])
})

test('ACL enforcement: role visibility, component gating and stable pre-handler errors', () => {
  const allOn = () => true
  assert.equal(methodsForRole('tower', allOn).length, 71)
  assert.equal(methodsForRole('unknown', allOn).length, 0)
  assert.equal(methodsForRole(null, allOn).length, 0)
  assert.deepEqual(methodsForRole('survey', allOn), methodsForRole('survey-sandbox', allOn))
  for (const role of FACADE_ROLES) {
    const visible = methodsForRole(role, allOn)
    assert.equal(new Set(visible).size, visible.length)
    for (const method of visible) assert.equal(facadeMethodAllowed(method, role, allOn), true)
    for (const method of FACADE_METHOD_NAMES) if (!visible.includes(method)) assert.equal(facadeMethodAllowed(method, role, allOn), false)
  }
  // M326 implements the #263/#267 plan and scheduler methods inside this one
  // matrix; M327 (#266, ADR 0020) adds the four landing.* forge methods.
  assert.equal(checkFacadeAccess('landing.status', 'worker').ok, true)
  for (const verb of ['open', 'sync', 'land']) {
    assert.equal(checkFacadeAccess(`landing.${verb}`, 'tower').ok, true)
    assert.equal(checkFacadeAccess(`landing.${verb}`, 'worker').code, 'not-authorized')
    assert.equal(checkFacadeAccess(`landing.${verb}`, 'reviewer').code, 'not-authorized')
  }
  assert.equal(checkFacadeAccess('mission.planDag', 'tower').ok, true)
  assert.equal(checkFacadeAccess('mission.planDag', 'worker').ok, true, 'planDag is a permitted read for workers')
  assert.equal(checkFacadeAccess('mission.schedulerStatus', 'reviewer').ok, true)
  assert.equal(checkFacadeAccess('mission.hotEdit', 'tower').ok, true)
  assert.equal(checkFacadeAccess('mission.hotEdit', 'worker').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.hotEdit', 'reviewer').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.hotEdit', 'survey').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.hotEdit', 'survey-sandbox').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.revisePlan', 'worker').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.requestPlanReview', 'worker').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.pauseScheduler', 'reviewer').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.plan', 'worker').code, 'not-authorized')
  assert.equal(checkFacadeAccess('mission.plan', 'worker').ok, false)
  assert.equal(checkFacadeAccess('mission.plan', null).code, 'not-authorized')
  assert.equal(checkFacadeAccess('test.run', 'tower', () => false).code, 'unknown-method')
  assert.equal(checkFacadeAccess('batch.create', 'tower', (id) => id === 'tower-batch').ok, true)
  assert.equal(checkFacadeAccess('lease.acquire', 'tower', (id) => id !== 'tower-leases').code, 'unknown-method')
  assert.equal(checkFacadeAccess('import.map', 'tower', (id) => id !== 'tower-import').code, 'unknown-method')
  // Component gating removes methods from every role, tower included.
  const noTests = (id) => id !== 'tower-tests'
  assert.equal(methodsForRole('tower', noTests).includes('test.run'), false)
  assert.equal(methodsForRole('worker', noTests).includes('test.run'), false)
  assert.equal(methodsForRole('tower', noTests).length, 70)
  // #449: confirmed stop is a tower-only operator action on the existing agent.* namespace.
  assert.equal(checkFacadeAccess('agent.confirmStop', 'tower').ok, true)
  for (const role of ['worker', 'reviewer', 'survey', 'survey-sandbox']) {
    assert.equal(checkFacadeAccess('agent.confirmStop', role).code, 'not-authorized')
  }
  // #450: explicit failure choices / release controls are tower-only agent.* actions (no new tool/config key).
  for (const method of ['agent.returnForRetry', 'agent.releaseWithoutRetry', 'agent.releaseOwnership']) {
    assert.equal(checkFacadeAccess(method, 'tower').ok, true, method)
    assert.equal(FACADE_ACL[method].access, 'admin', method)
    assert.equal(FACADE_ACL[method].asyncDefault, false, method)
    assert.equal(FACADE_ACL[method].humanGate, false, method)
    for (const role of ['worker', 'reviewer', 'survey', 'survey-sandbox', null]) {
      assert.equal(checkFacadeAccess(method, role).code, 'not-authorized', `${method}/${String(role)}`)
    }
    assert.equal(Object.hasOwn(FACADE_INPUTS[method], 'attemptId'), true, `${method} requires bound attempt identity`)
    assert.equal(FACADE_INPUTS[method].attemptId.required, true, method)
    assert.equal(Object.hasOwn(FACADE_INPUTS[method], 'reason'), true, `${method} requires operator reason`)
    assert.equal(FACADE_INPUTS[method].reason.required, true, method)
    assert.throws(() => validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker' }), (e) => e.code === 'invalid-argument' && /requires reason/.test(e.message), `${method} refuses missing reason`)
    assert.throws(() => validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker', reason: '' }), (e) => e.code === 'invalid-argument', `${method} refuses empty reason`)
    assert.throws(() => validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker', reason: 'x'.repeat(401) }), (e) => e.code === 'invalid-argument', `${method} refuses overlong reason`)
    assert.equal(validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker', reason: 'operator reason', callRef: 'call-1' }).reason, 'operator reason')
  }
  // #451 F370-1: recovery of a proven never-launched scheduler claim is a
  // tower-only operator action on the existing agent.* namespace (no new tool).
  {
    const method = 'agent.cancelUnlaunchedAttempt'
    assert.equal(checkFacadeAccess(method, 'tower').ok, true)
    assert.equal(FACADE_ACL[method].access, 'admin')
    assert.equal(FACADE_ACL[method].asyncDefault, false)
    assert.equal(FACADE_ACL[method].humanGate, false)
    assert.equal(FACADE_ACL[method].roles.length, 1)
    assert.equal(FACADE_ACL[method].roles[0], 'tower')
    for (const role of ['worker', 'reviewer', 'survey', 'survey-sandbox', null]) {
      assert.equal(checkFacadeAccess(method, role).code, 'not-authorized', `cancelUnlaunchedAttempt/${String(role)}`)
    }
    assert.equal(Object.hasOwn(FACADE_INPUTS[method], 'attemptId'), true)
    assert.equal(FACADE_INPUTS[method].attemptId.required, true)
    assert.equal(Object.hasOwn(FACADE_INPUTS[method], 'reason'), true)
    assert.equal(FACADE_INPUTS[method].reason.required, true)
    assert.throws(() => validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker' }), (e) => e.code === 'invalid-argument' && /requires reason/.test(e.message))
    assert.throws(() => validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker', reason: '' }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker', reason: 'x'.repeat(401) }), (e) => e.code === 'invalid-argument')
    assert.equal(validateFacadeInput(method, { attemptId: 'plan-attempt-1-M1-worker', reason: 'operator reason', callRef: 'call-1' }).reason, 'operator reason')
  }
  // #452: explicit legacy resolution is a tower-only admin action on the existing
  // agent.* namespace (no new tool, config key or feature flag).
  {
    const method = 'agent.resolveLegacy'
    assert.equal(checkFacadeAccess(method, 'tower').ok, true)
    assert.equal(FACADE_ACL[method].access, 'admin')
    assert.equal(FACADE_ACL[method].asyncDefault, false)
    assert.equal(FACADE_ACL[method].humanGate, false)
    assert.equal(FACADE_ACL[method].roles.length, 1)
    assert.equal(FACADE_ACL[method].roles[0], 'tower')
    assert.match(FACADE_ACL[method].ownership, /tower only/)
    for (const role of ['worker', 'reviewer', 'survey', 'survey-sandbox', null]) {
      assert.equal(checkFacadeAccess(method, role).code, 'not-authorized', `resolveLegacy/${String(role)}`)
    }
    assert.deepEqual(Object.keys(FACADE_INPUTS[method]), ['missionId', 'outcome', 'reason', 'callRef'])
    assert.equal(FACADE_INPUTS[method].missionId.required, true)
    assert.equal(FACADE_INPUTS[method].outcome.required, true)
    assert.deepEqual(FACADE_INPUTS[method].outcome.enum, ['stopped', 'abandoned'])
    assert.equal(FACADE_INPUTS[method].reason.required, true)
    assert.equal(FACADE_INPUTS[method].reason.minLength, 1)
    assert.equal(FACADE_INPUTS[method].reason.maxLength, 400)
    assert.equal(FACADE_INPUTS[method].callRef.optional, true)
    assert.equal(FACADE_INPUTS[method].callRef.maxLength, 200)
    const valid = { missionId: 'M1', outcome: 'stopped', reason: 'operator resolved legacy record', callRef: 'call-1' }
    assert.deepEqual(validateFacadeInput(method, valid), valid)
    assert.deepEqual(validateFacadeInput(method, { missionId: 'M1', outcome: 'abandoned', reason: 'operator resolved legacy record' }), { missionId: 'M1', outcome: 'abandoned', reason: 'operator resolved legacy record' })
    assert.throws(() => validateFacadeInput(method, { outcome: 'stopped', reason: 'x' }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', reason: 'x' }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', outcome: 'paused', reason: 'x' }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', outcome: 'stopped' }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', outcome: 'stopped', reason: 'x'.repeat(401) }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', outcome: 'stopped', reason: 'x', callRef: 'r'.repeat(201) }), (e) => e.code === 'invalid-argument')
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', outcome: 'stopped', reason: 'x', confirmedStop: true }), (e) => e.code === 'invalid-argument' && /does not declare input key/.test(e.message))
    assert.throws(() => validateFacadeInput(method, { missionId: 'M1', outcome: 'stopped', reason: 'x', call_ref: 'c' }), (e) => e.code === 'invalid-argument')
  }
  // #406: repo.cleanup is a pure read for every role through the single ACL matrix.
  const cleanupRow = FACADE_ACL['repo.cleanup']
  assert.equal(cleanupRow.access, 'read')
  assert.equal(cleanupRow.asyncDefault, false)
  assert.equal(cleanupRow.humanGate, false)
  assert.equal(cleanupRow.handler, 'repo.cleanup')
  assert.equal(cleanupRow.resolveAs, 'tower_inspect')
  assert.deepEqual(cleanupRow.fields, {})
  assert.deepEqual(FACADE_INPUTS['repo.cleanup'], {})
  assert.deepEqual(Object.keys(cleanupRow.fields), [])
  for (const role of FACADE_ROLES) assert.equal(facadeMethodAllowed('repo.cleanup', role, allOn), true, `repo.cleanup is visible to ${role}`)
  assert.equal(checkFacadeAccess('repo.cleanup', 'worker').ok, true)
})

test('strict schemas: enums, patterns, array bounds and camelCase translation for high-risk methods', () => {
  assert.equal(validateFacadeInput('mission.update', { missionId: 'M1' }).missionId, 'M1')
  assert.throws(() => validateFacadeInput('mission.update', { missionId: 'M1', status: 'bogus' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('mission.update', { missionId: 'M1', pauseCause: 'because' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('mission.update', { missionId: 7 }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('repo.status', { limit: 0 }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('repo.status', { limit: 101 }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('repo.status', { limit: '10' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('verify.run', { missionId: 'M1', checks: [] }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('verify.run', { missionId: 'M1', checks: Array.from({ length: 11 }, () => ({})) }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('verify.run', { missionId: 'M1', checks: ['not-an-object'] }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('verify.run', { missionId: 'M1', checks: [{}], timeoutMs: 4999 }), (e) => e.code === 'invalid-argument')
  assert.equal(validateFacadeInput('verify.run', { missionId: 'M1', checks: [{ kind: 'tsc' }], timeoutMs: 5000 }).timeoutMs, 5000)
  assert.throws(() => validateFacadeInput('finding.report', { type: 'question', title: 't', summary: 's', details: 'd', suggestedFix: 'f' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('finding.report', { type: 'bug', title: 't', severity: 'urgent', summary: 's', details: 'd', suggestedFix: 'f' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('finding.list', { status: 'closed' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('finding.update', { id: 'F1', fixCommit: 'xyz' }), (e) => e.code === 'invalid-argument')
  assert.equal(validateFacadeInput('finding.update', { id: 'F1', fixCommit: 'abc1234' }).fixCommit, 'abc1234')
  assert.throws(() => validateFacadeInput('review.submit', { missionId: 'M1', status: 'clean', merge: 'land-it', findings: [], decision: 'd' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('review.submit', { missionId: 'M1', status: 'bad', merge: 'merge', findings: [], decision: 'd' }), (e) => e.code === 'invalid-argument')
  assert.equal(validateFacadeInput('review.submit', { missionId: 'M1', status: 'p1-2items', merge: 'fix-then-merge', findings: [{}], decision: 'd' }).status, 'p1-2items')
  assert.throws(() => validateFacadeInput('agent.spawn', { missionId: 'M1', role: 'survey' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('agent.spawn', { missionId: 'M1', environment: 'clone' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('inbox.list', { ack: true }), (e) => e.code === 'invalid-argument', 'inbox.list has no ack input; use inbox.ack')
  assert.throws(() => validateFacadeInput('mission.updateMany', { missions: 'M1' }), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('tower.mission.list', {}), (e) => e.code === 'invalid-argument')
  assert.throws(() => validateFacadeInput('mission.list', []), (e) => e.code === 'invalid-argument')
  // camelCase -> internal handler fields, including nested updateMany items.
  assert.deepEqual(toLegacyArgs('repo.cleanup', {}), { view: 'cleanup' })
  assert.deepEqual(validateFacadeInput('repo.cleanup', undefined), {})
  assert.deepEqual(validateFacadeInput('repo.cleanup', {}), {})
  assert.throws(() => validateFacadeInput('repo.cleanup', { view: 'cleanup' }), (e) => e.code === 'invalid-argument' && /does not declare input key "view"/.test(e.message))
  assert.throws(() => validateFacadeInput('repo.cleanup', { repoRoot: '/x' }), (e) => e.code === 'invalid-argument' && /removed the explicit repository selector/.test(e.message))
  assert.deepEqual(toLegacyArgs('mission.update', { missionId: 'M1', taskDone: 'a', taskAdd: ['b'], taskDrop: 'c', taskDropReason: 'no', pauseCause: 'resource', clearBlockers: true }), { id: 'M1', task_done: 'a', task_add: ['b'], task_drop: 'c', task_drop_reason: 'no', pause_cause: 'resource', clear_blockers: true })
  assert.deepEqual(toLegacyArgs('mission.updateMany', { missions: [{ missionId: 'M1', taskDone: 'a' }, { missionId: 'M2', note: 'n' }], atomic: false }), { atomic: false, missions: [{ task_done: 'a', id: 'M1' }, { note: 'n', id: 'M2' }] })
  assert.deepEqual(toLegacyArgs('agent.send', { to: 'worker', subject: 's', body: 'b', preempt: true, wake: true }), { to: 'worker', subject: 's', body: 'b', wake: true, interrupt: true })
  assert.equal(toLegacyArgs('agent.send', { to: 'worker', subject: 's', body: 'b' }).interrupt, undefined)
  assert.deepEqual(toLegacyArgs('finding.report', { type: 'bug', title: 't', summary: 's', details: 'd', suggestedFix: 'f' }), { type: 'bug', title: 't', summary: 's', details: 'd', suggested_fix: 'f', op: 'report' })
  assert.deepEqual(toLegacyArgs('inbox.ack', { limit: 3, includeRead: true }), { limit: 3, include_read: true, ack: true })
  assert.deepEqual(toLegacyArgs('mission.accept', { missionId: 'M1', acceptNote: 'ok' }), { id: 'M1', accept_note: 'ok', accept: true })
  assert.deepEqual(toLegacyArgs('mission.requestWiden', { missionId: 'M1', scope: ['src/**'], reason: 'needed' }), { id: 'M1', request: { scope: ['src/**'], reason: 'needed' } })
  assert.deepEqual(toLegacyArgs('lock.clearStale', { confirm: 'CLEAR_STALE_LOCK' }), { confirm: 'CLEAR_STALE_LOCK', action: 'clear-stale-lock' })
  assert.deepEqual(toLegacyArgs('import.map', { sourceHash: 'abc', oldId: 'old' }), { sourceHash: 'abc', oldId: 'old', op: 'map', action: 'map' })
  assert.equal(isPlainObject({}), true)
  assert.equal(isPlainObject([]), false)
  assert.equal(isPlainObject(null), false)
})

test('result contract helpers: only four job-backed methods detach; refusals are values; errors map to stable fields', () => {
  for (const method of FACADE_DEFAULT_ASYNC_METHODS) {
    assert.deepEqual(facadeDetachedHandle(method, { accepted: true, job: { id: 'job-5' }, nextAction: 'wait' }), { ok: true, detached: true, fields: { jobId: 'job-5' } })
    assert.deepEqual(actionOutcome(method, { accepted: true, job: { id: 'job-5' } }), { ok: true, detached: true, fields: { jobId: 'job-5' } })
    assert.equal(facadeDetachedHandle(method, { accepted: false }), null)
  }
  for (const method of FACADE_METHOD_NAMES.filter((name) => !FACADE_DEFAULT_ASYNC_METHODS.includes(name))) {
    assert.equal(facadeDetachedHandle(method, { accepted: true, job: { id: 'job-5' } }), null, `${method} never detaches`)
    const out = actionOutcome(method, { accepted: true, job: { id: 'job-5' } })
    assert.equal(out.detached, undefined)
    assert.equal(out.ok, true)
    assert.equal(out.fields.job.id, 'job-5')
  }
  assert.deepEqual(detachedHandle('job-9'), { ok: true, detached: true, fields: { jobId: 'job-9' } })
  assert.deepEqual(actionOutcome('repo.teardown', null), { ok: true, output: '{}', fields: {} })
  assert.deepEqual(actionOutcome('repo.teardown', { ok: true, summary: 'removed 2' }), { ok: true, output: 'removed 2', fields: { ok: true, summary: 'removed 2' } })
  assert.deepEqual(actionOutcome('repo.teardown', { ok: true, message: 'done' }).output, 'done')
  assert.deepEqual(actionOutcome('inbox.ack', { ok: false, reason: 'nothing unread' }), { ok: false, output: 'nothing unread', fields: { ok: false, reason: 'nothing unread' } })
  assert.deepEqual(actionOutcome('mission.merge', { ok: false, blockers: [{ code: 'review' }] }).output, '{"code":"review"}')
  assert.deepEqual(actionOutcome('mission.complete', { ok: false, diagnostics: ['missing tests'] }).output, 'missing tests')
  assert.deepEqual(actionOutcome('finding.update', 'plain').fields, { value: 'plain' })
  const refusal = refusalOutcome(new TowerToolError('approval-unavailable', 'no channel', { details: { gate: 'rule.set' } }))
  assert.equal(refusal.ok, false)
  assert.equal(refusal.fields.code, 'approval-unavailable')
  assert.deepEqual(refusal.fields.details, { gate: 'rule.set' })
  assert.match(refusal.output, /no channel/)
  assert.equal(refusalOutcome(new Error('raw')).fields.code, 'tool-internal')
})

test('limits: input validation and runtime budget constants cover every boundary', () => {
  assert.equal(FACADE_MAX_CALLS, 64)
  assert.equal(FACADE_DEFAULT_TIMEOUT_MS, 60000)
  assert.equal(FACADE_MIN_TIMEOUT_MS, 1)
  assert.equal(FACADE_MAX_TIMEOUT_MS, 120000)
  assert.equal(FACADE_MAX_OUTPUT_CHARS, 12000)
  assert.equal(FACADE_MAX_OUTPUT_LINES, 500)
  assert.equal(FACADE_MAX_CODE_CHARS, 12000)
  assert.equal(FACADE_MAX_CODE_LINES, 500)
  assert.deepEqual(facadeRuntimeLimits(), { maxCalls: 64, maxOutputChars: 12000, maxOutputLines: 500, maxCodeChars: 12000, maxCodeLines: 500 })
  assert.equal(FACADE_RUNTIME_ERROR_KINDS.includes('call-limit'), true)
  assert.equal(FACADE_RUNTIME_ERROR_KINDS.includes('output-limit'), true)
  assert.equal(countLines(''), 0)
  assert.equal(countLines('one'), 1)
  assert.equal(countLines('a\nb\n'), 3)
  assert.equal(countLines('a\r\nb\rc'), 3)
  assert.equal(countLines('x'.repeat(100)), 1)
  for (const bad of [null, undefined, 'code', 7, [], {}, { code: 7 }, { code: '   ' }, { code: 'x', timeoutMs: '10' }, { code: 'x', timeoutMs: 1.5 }, { code: 'x', timeoutMs: -1 }, { code: 'x', timeoutMs: 120001 }, { code: 'x', timeoutMs: null }, { code: 'x', extra: 1 }, { code: 'x', repoRoot: 'C:/repo' }, { code: 'x', timeout_ms: 10 }]) {
    assert.throws(() => validateTowerScriptInput(bad), (e) => e.code === 'invalid-argument', JSON.stringify(bad)?.slice(0, 80))
  }
  assert.deepEqual(validateTowerScriptInput({ code: 'return 1', timeoutMs: 1 }), { code: 'return 1', timeoutMs: 1 })
  assert.deepEqual(validateTowerScriptInput({ code: 'return 1', timeoutMs: 120000 }), { code: 'return 1', timeoutMs: 120000 })
  const maxCode = Array.from({ length: 500 }, (_, index) => `// line ${index}`).join('\n')
  assert.equal(validateTowerScriptInput({ code: maxCode }).timeoutMs, 60000)
  assert.throws(() => validateTowerScriptInput({ code: maxCode + '\n// 501' }), (e) => e.code === 'invalid-argument')
})

test('M326/M327 boundary: scheduler, plan-review and forge methods live only in the one matrix; reserved/wait surfaces stay absent', async () => {
  assert.deepEqual(Object.keys(INTERNAL_FACADE_SERVICES).sort(), ['authorization', 'events', 'gates', 'jobs', 'state'])
  assert.deepEqual(Object.keys(FACADE_EXTENSION_SLOTS).sort(), ['forge', 'planReview', 'scheduler'])
  assert.equal(RESERVED_MODEL_ALIAS, 'inherit')
  assert.equal(MODEL_ROUTING_SURFACE.input, 'spawnModel')
  assert.deepEqual([...MODEL_ROUTING_SURFACE.methods], ['agent.spawn', 'agent.takeover'])
  assert.equal(MODEL_ROUTING_SURFACE.ruleMethod, 'rule.set')
  assert.ok(REMOVED_WAIT_SURFACE.includes('wait') && REMOVED_WAIT_SURFACE.includes('watches'))
  // Scheduler and plan-review slots are now implemented resource.verb methods.
  assert.deepEqual([...FACADE_EXTENSION_SLOTS.scheduler.methods].sort(), ['hotEdit', 'pauseScheduler', 'planDag', 'resumeScheduler', 'schedulerStatus'])
  assert.deepEqual([...FACADE_EXTENSION_SLOTS.planReview.methods].sort(), ['requestPlanReview', 'revisePlan'])
  for (const slot of [FACADE_EXTENSION_SLOTS.scheduler, FACADE_EXTENSION_SLOTS.planReview]) {
    assert.equal(slot.namespace, 'mission')
    assert.ok(slot.owner.length > 0)
    for (const name of slot.methods) {
      const full = `${slot.namespace}.${name}`
      assert.equal(FACADE_METHOD_NAMES.includes(full), true, `${full} is implemented in the matrix`)
      assert.equal(checkFacadeAccess(full, 'tower').ok, true)
    }
  }
  // Forge (#266, M327) is implemented as landing.* methods inside the one
  // matrix; the M323 placeholder names mission.land / mission.forgeStatus were
  // never model-facing and remain unknown.
  const forge = FACADE_EXTENSION_SLOTS.forge
  assert.equal(forge.namespace, 'landing')
  assert.deepEqual([...forge.methods].sort(), ['land', 'open', 'status', 'sync'])
  assert.equal(forge.reserved, undefined)
  for (const name of forge.methods) {
    const full = `${forge.namespace}.${name}`
    assert.equal(FACADE_METHOD_NAMES.includes(full), true, `${full} is implemented in the matrix`)
    assert.equal(checkFacadeAccess(full, 'tower').ok, true)
  }
  for (const legacy of ['mission.land', 'mission.forgeStatus']) {
    assert.equal(FACADE_METHOD_NAMES.includes(legacy), false, `${legacy} stays absent from the matrix`)
    assert.equal(checkFacadeAccess(legacy, 'tower').code, 'unknown-method')
  }
  assert.equal(FACADE_METHOD_NAMES.includes('mission.planDag'), true)
  assert.equal(FACADE_METHOD_NAMES.includes('mission.hotEdit'), true)
  assert.equal(FACADE_METHOD_NAMES.includes('mission.land'), false)
  assert.equal(FACADE_METHOD_NAMES.includes('mission.requestPlanReview'), true)
  // Through the real isolated binding surface, reserved forge names reach no handler.
  const reached = []
  for (const reserved of ['mission.land', 'mission.forgeStatus']) {
    const result = await runVmProgram({
      code: `try { await tower.mission.${reserved.split('.')[1]}({}); return 'called' } catch (error) { return error.code }`,
      timeoutMs: 1000,
      allowedMethods: methodsForRole('tower'),
      knownMethods: FACADE_METHOD_NAMES,
      namespaces: FACADE_NAMESPACES,
      dispatch: async (method) => {
        const access = checkFacadeAccess(method, 'tower')
        if (!access.ok) { const error = new Error(access.message); error.code = access.code; throw error }
        reached.push(method)
        return { ok: true }
      },
    })
    assert.equal(result.error?.code, 'unknown-method', reserved)
    assert.doesNotMatch(result.output?.[0]?.text ?? '', /called/)
  }
  assert.deepEqual(reached, [])
  for (const name of ['wait', 'poll', 'sleep', 'subscribe', 'watch', 'watches', 'watchSeq']) {
    assert.equal(FACADE_METHOD_NAMES.some((method) => method.includes(name)), false, `${name} is not a tower_script method`)
  }
})
