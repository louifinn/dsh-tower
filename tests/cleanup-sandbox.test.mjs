import './helpers/ptc-stub.mjs'
// #409: category C automatic cleanup of finished survey sandboxes.
// Pure decision/liveness/ownership/activity tables, a mutation proof of key
// guards, and real temporary Git repository integration with a fake clock.
// Run with: node --test tests/cleanup-sandbox.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createCleanupRuntime } from '../host/cleanup-runtime.js'
import { removeDisposableWorktree } from '../app/disposableCleanup.js'
import { removeSandbox } from '../app/sandbox.js'
import { Tower } from '../host/tower.js'
import { repoConfigPath } from '../host/config.js'
import { validateState } from '../domain/state.js'
import { sandboxPath, worktreePath } from '../domain/integration/provision.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import { normalizeSandboxLiveness } from '../app/cleanupFacts.js'
import {
  CLEANUP_PLAN_ACTIONS,
  CLEANUP_PLAN_ADVISORIES,
  CLEANUP_PLAN_ADVISORY_VALUES,
  CLEANUP_PLAN_CATEGORIES,
  CLEANUP_PLAN_REASONS,
  CLEANUP_PLAN_REASON_VALUES,
  buildCleanupPlan,
  cleanupSandboxRecordOwnership,
  cleanupWorktreeRecordOwnership,
} from '../domain/integration/cleanup-plan.js'
import {
  CLEANUP_ACTIVITY_CATEGORIES,
  buildCleanupActivity,
  cleanupActivityReport,
  cleanupActivityUnavailable,
} from '../domain/integration/cleanup-activity.js'
import { runCleanupView } from '../tools/views/cleanup.js'

const T0 = 1_800_000_000_000
const READ = 'a'.repeat(40)
const ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-sandbox-pure', 'checkouts')
const ALIAS_ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-sandbox-pure', 'alias', 'checkouts')
const OUTSIDE = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-sandbox-pure', 'outside')
const CODE_DEFAULTS = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})

/** @param {string} value */
function keyOf(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** @param {string} [id] */
function sandboxTarget(id = 'M1') {
  return path.join(ROOT, `${id}-sandbox`)
}

/** @param {Record<string, any>} [overrides] */
function surveyMission(overrides = {}) {
  const id = overrides.id ?? 'M1'
  const base = { id, kind: 'survey', title: id, status: 'completed', scope: [], deps: [], tasks: [], readCommit: READ, updatedAt: 1 }
  if (!Object.hasOwn(overrides, 'sandbox')) base.sandbox = sandboxTarget(id)
  return { ...base, ...overrides }
}

/** @param {string} [id] @param {Record<string, any>} [overrides] */
function sandboxObs(id = 'M1', overrides = {}) {
  return { location: { state: 'directory', canonicalPath: sandboxTarget(id) }, liveness: { state: 'gone' }, ...overrides }
}

/** @param {string[]} [ids] */
function registeredSandboxes(ids = ['M1']) {
  return {
    available: true,
    reason: null,
    entries: ids.map((id) => ({ path: sandboxTarget(id), canonicalPath: sandboxTarget(id), branch: null, head: READ })),
  }
}

/** @param {Record<string, any>} [input] */
function planSandbox(input = {}) {
  const id = input.id ?? 'M1'
  const mission = surveyMission({ id, ...(input.mission ?? {}) })
  const obs = input.observations === undefined ? sandboxObs(id) : input.observations
  const sandboxes = input.sandboxes !== undefined ? input.sandboxes : obs === null ? {} : { [id]: obs }
  const root = input.root ?? ROOT
  const registered = input.registered === undefined ? registeredSandboxes([id]) : input.registered
  return buildCleanupPlan({
    state: { missions: input.missions ?? [mission], roster: input.roster ?? [], ...(input.state ?? {}) },
    settings: input.settings ?? CODE_DEFAULTS,
    root,
    canonicalRoot: input.canonicalRoot === undefined ? root : input.canonicalRoot,
    reservedKeys: input.reservedKeys ?? [],
    observations: {
      ...(input.cancelled ? { cancelled: true } : {}),
      registered,
      missions: input.worktreeObservations ?? {},
      sandboxes,
    },
  })
}

/** @param {any} result @param {number} [index] */
function row(result, index = 0) {
  const decision = result.decisions[index]
  return { ...decision }
}

/** @param {any} [input] */
function planAggregates(decisions) {
  const byAction = Object.fromEntries(CLEANUP_PLAN_ACTIONS.map((action) => [action, 0]))
  const byReason = Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0]))
  const byAdvisory = Object.fromEntries(CLEANUP_PLAN_ADVISORY_VALUES.map((advisory) => [advisory, 0]))
  const byCategory = Object.fromEntries(CLEANUP_PLAN_CATEGORIES.map((category) => [category, 0]))
  for (const decision of decisions) {
    assert.deepEqual(Object.keys(decision).sort(), ['action', 'advisories', 'category', 'missionId', 'path', 'reason'])
    byAction[decision.action] += 1
    byReason[decision.reason] += 1
    byCategory[decision.category] += 1
    for (const advisory of decision.advisories) byAdvisory[advisory] += 1
  }
  return { total: decisions.length, byCategory, byAction, byReason, byAdvisory }
}

test('category C pure decision table: eligibility, status, switches, liveness, path/ownership, registration and disabled precedence', () => {
  const done = { category: 'sandbox', missionId: 'M1', path: path.resolve(sandboxTarget()), action: 'remove', reason: CLEANUP_PLAN_REASONS.eligible, advisories: [] }
  const keep = (reason, overrides = {}) => ({ ...done, action: 'keep', reason, ...overrides })
  /** @type {Array<[string, Record<string, any>, Record<string, any> | null, any[]]>} */
  const cases = [
    ['completed survey eligible despite dirty checkout/HEAD (no clean/merged requirement)', {}, [], { ...done, advisories: [] }],
    ['abandoned survey eligible without includeAbandoned opt-in', { mission: { status: 'abandoned' }, settings: { ...CODE_DEFAULTS, includeAbandoned: false } }, [], done],
    ['dirty and moved observations are ignored for disposable C', { observations: sandboxObs('M1', { clean: { state: 'dirty' }, head: 'f'.repeat(40), mergeParents: null }) }, [], done],
    ['completed with master disabled => auto-cleanup-disabled', { settings: { ...CODE_DEFAULTS, enabled: false } }, [], keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)],
    ['completed with includeSandboxes false => category-disabled', { settings: { ...CODE_DEFAULTS, includeSandboxes: false } }, [], keep(CLEANUP_PLAN_REASONS.categoryDisabled)],
    ['master off wins over includeSandboxes false', { settings: { ...CODE_DEFAULTS, enabled: false, includeSandboxes: false } }, [], keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)],
    ['ABANDONED with master disabled => auto-cleanup-disabled (no safety hazard)', { mission: { status: 'abandoned' }, settings: { ...CODE_DEFAULTS, enabled: false } }, [], keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)],
    ['live owner keeps even with switches off', { mission: { status: 'completed' }, observations: sandboxObs('M1', { liveness: { state: 'live', verdict: 'live' } }), settings: { ...CODE_DEFAULTS, enabled: false, includeSandboxes: false } }, [], keep(CLEANUP_PLAN_REASONS.liveOwner)],
    ['quiet/disposable attempt keeps as live owner', { observations: sandboxObs('M1', { liveness: { state: 'quiet', verdict: 'quiet' } }) }, [], keep(CLEANUP_PLAN_REASONS.liveOwner)],
    ['liveness unavailable keeps honest reason even when disabled', { observations: sandboxObs('M1', { liveness: { state: 'unavailable', verdict: 'unknown' } }), settings: { ...CODE_DEFAULTS, enabled: false } }, [], keep(CLEANUP_PLAN_REASONS.livenessUnavailable)],
    ['missing liveness observation keeps liveness-unavailable', { observations: { location: sandboxObs().location } }, [], keep(CLEANUP_PLAN_REASONS.livenessUnavailable)],
    ['missing location observation keeps directory-unavailable', { observations: null }, [], keep(CLEANUP_PLAN_REASONS.directoryUnavailable)],
    ['unavailable location keeps directory-unavailable', { observations: sandboxObs('M1', { location: { state: 'unavailable' } }) }, [], keep(CLEANUP_PLAN_REASONS.directoryUnavailable)],
    ['symlink redirect keeps ownership-unclear', { observations: sandboxObs('M1', { location: { state: 'symlink' } }) }, [], keep(CLEANUP_PLAN_REASONS.ownershipUnclear)],
    ['non-directory path keeps ownership-unclear', { observations: sandboxObs('M1', { location: { state: 'other' } }) }, [], keep(CLEANUP_PLAN_REASONS.ownershipUnclear)],
    ['directory canonical target outside root keeps path-outside-root', { observations: sandboxObs('M1', { location: { state: 'directory', canonicalPath: path.join(OUTSIDE, 'M1-sandbox') } }) }, [], keep(CLEANUP_PLAN_REASONS.pathOutsideRoot)],
    ['missing expected canonical outside root keeps path-outside-root', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: path.join(OUTSIDE, 'M1-sandbox') } }) }, [], keep(CLEANUP_PLAN_REASONS.pathOutsideRoot)],
    ['missing expected canonical unknown keeps directory-unavailable', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: null } }) }, [], keep(CLEANUP_PLAN_REASONS.directoryUnavailable)],
    ['proven missing directory reconciles eligible without per-record registration', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: sandboxTarget() } }), registered: registeredSandboxes([]) }, [], { ...done, action: 'reconcile' }],
    ['missing directory with master disabled => auto-cleanup-disabled', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: sandboxTarget() } }), settings: { ...CODE_DEFAULTS, enabled: false } }, [], { ...done, action: 'keep', reason: CLEANUP_PLAN_REASONS.autoCleanupDisabled }],
    ['missing directory with includeSandboxes false => category-disabled', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: sandboxTarget() } }), settings: { ...CODE_DEFAULTS, includeSandboxes: false } }, [], { ...done, action: 'keep', reason: CLEANUP_PLAN_REASONS.categoryDisabled }],
    ['missing directory with live owner keeps live-owner', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: sandboxTarget() }, liveness: { state: 'live' } }) }, [], keep(CLEANUP_PLAN_REASONS.liveOwner)],
    ['missing directory with unavailable Git catalog keeps git-unavailable', { observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: sandboxTarget() } }), registered: { available: false, reason: 'git-unavailable', entries: [] } }, [], keep(CLEANUP_PLAN_REASONS.gitUnavailable)],
    ['unregistered live directory keeps not-registered', { registered: registeredSandboxes([]) }, [], keep(CLEANUP_PLAN_REASONS.notRegistered)],
    ['duplicate registration entries for target keep ownership-unclear', { registered: { available: true, reason: null, entries: [...registeredSandboxes().entries, ...registeredSandboxes().entries] } }, [], keep(CLEANUP_PLAN_REASONS.ownershipUnclear)],
    ['Git catalog unavailable for live directory keeps explicit probe reason', { registered: { available: false, reason: 'git-timeout', entries: [] } }, [], keep(CLEANUP_PLAN_REASONS.gitTimeout)],
    ['Git catalog cancelled for live directory keeps explicit reason', { registered: { available: false, reason: 'cancelled', entries: [] } }, [], keep(CLEANUP_PLAN_REASONS.cancelled)],
    ['canonical root unavailable keeps root-unavailable', { canonicalRoot: null }, [], keep(CLEANUP_PLAN_REASONS.rootUnavailable)],
    ['relative sandbox record keeps ownership-unclear', { mission: { sandbox: 'relative/sandbox' } }, [], keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: 'relative/sandbox' })],
    ['malformed non-string sandbox record keeps ownership-unclear with null path', { mission: { sandbox: 42 } }, [], keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: null })],
    ['reserved recorded path keeps ownership-unclear', { reservedKeys: [keyOf(sandboxTarget())] }, [], keep(CLEANUP_PLAN_REASONS.ownershipUnclear)],
    ['survey in active status keeps survey-not-finished even with switches off', { mission: { status: 'active' }, settings: { ...CODE_DEFAULTS, enabled: false } }, [], keep(CLEANUP_PLAN_REASONS.surveyNotFinished)],
    ['planned survey keeps survey-not-finished', { mission: { status: 'planned' } }, [], keep(CLEANUP_PLAN_REASONS.surveyNotFinished)],
    ['blocked survey keeps survey-not-finished', { mission: { status: 'blocked' } }, [], keep(CLEANUP_PLAN_REASONS.surveyNotFinished)],
    ['paused survey keeps survey-not-finished', { mission: { status: 'paused' } }, [], keep(CLEANUP_PLAN_REASONS.surveyNotFinished)],
  ]
  for (const [label, input, , expected] of cases) {
    const result = planSandbox(input)
    assert.equal(result.category, 'cleanup', label)
    assert.equal(result.readOnly, true, label)
    assert.equal(result.decisions.length, 1, `${label}: exactly one C row`)
    assert.equal(result.decisions[0].category, 'sandbox', label)
    assert.deepEqual(result.decisions[0], expected, label)
    assert.deepEqual(result.aggregates, planAggregates(result.decisions), `${label}: aggregates exact`)
  }
  // Only survey missions with a still-recorded sandbox are C candidates; a
  // build/artifact carrying a stray sandbox or a stamped survey never becomes a C row.
  assert.deepEqual(planSandbox({ mission: { kind: 'build', worktree: null } }).decisions, [])
  assert.deepEqual(planSandbox({ mission: { sandboxRemovedAt: 10 } }).decisions, [])
  assert.deepEqual(planSandbox({ mission: { sandbox: null } }).decisions, [])
  // A survey mission never enters merged A/B removal even if malformed state
  // gives it a merged status plus worktree/sandbox fields.
  const malformedSurvey = buildCleanupPlan({
    state: { missions: [surveyMission({ status: 'merged', worktree: { path: path.join(ROOT, 'M1'), branch: 'tower/m1' } })], roster: [] },
    settings: CODE_DEFAULTS,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredSandboxes(['M1']), missions: {}, sandboxes: {} },
  })
  assert.deepEqual(malformedSurvey.decisions.map((decision) => decision.category), ['sandbox'], 'survey sandbox row is C only; no A/B row')
  for (const surveyOverride of [{ sandboxRemovedAt: 10 }, { sandbox: null }]) {
    const noC = buildCleanupPlan({
      state: { missions: [surveyMission({ status: 'merged', worktree: { path: path.join(ROOT, 'M1'), branch: 'tower/m1' }, ...surveyOverride })], roster: [] },
      settings: CODE_DEFAULTS,
      root: ROOT,
      canonicalRoot: ROOT,
      reservedKeys: [],
      observations: { registered: registeredSandboxes(['M1']), missions: {}, sandboxes: {} },
    })
    assert.deepEqual(noC.decisions, [], 'a survey-shaped mission never gets merged A/B authorization, even with malformed worktree fields')
  }
  const mergedStatusSurvey = buildCleanupPlan({
    state: { missions: [surveyMission({ status: 'merged', worktree: { path: path.join(ROOT, 'M1'), branch: 'tower/m1' } })], roster: [] },
    settings: CODE_DEFAULTS,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredSandboxes(['M1']), missions: {}, sandboxes: {} },
  })
  assert.deepEqual(mergedStatusSurvey.decisions.map((decision) => [decision.category, decision.action, decision.reason]), [
    ['sandbox', 'keep', CLEANUP_PLAN_REASONS.surveyNotFinished],
  ], 'a survey-shaped mission only ever yields C rows, never merged A/B authorization')
})

test('category C pure ownership: duplicate/reserved/other claims outside root, duplicate sandbox targets and live worktree target conflicts keep ownership-unclear', () => {
  const root = ROOT
  const target = sandboxTarget('M1')
  const base = planSandbox({ observations: sandboxObs('M1', { location: { state: 'missing', expectedCanonicalPath: target } }) })
  assert.deepEqual(base.decisions[0], { category: 'sandbox', missionId: 'M1', path: target, action: 'reconcile', reason: 'eligible', advisories: [] })

  // Another mission's live worktree or sandbox record claiming the same recorded path.
  const duplicateWorktree = planSandbox({
    missions: [surveyMission(), { id: 'M2', kind: 'build', status: 'merged', worktree: { path: target, branch: 'tower/m2' } }],
  })
  assert.equal(duplicateWorktree.decisions[0].reason, CLEANUP_PLAN_REASONS.ownershipUnclear)
  const duplicateSandbox = planSandbox({ missions: [surveyMission(), surveyMission({ id: 'M2', sandbox: target })] })
  assert.equal(duplicateSandbox.decisions[0].reason, CLEANUP_PLAN_REASONS.ownershipUnclear)

  // Canonical real-target collision with another state claim or another sandbox
  // whose recorded lexical path differs via an alias.
  const aliasTarget = path.join(ALIAS_ROOT, 'M1-sandbox')
  const realTarget = path.join(ROOT, 'real-sandbox')
  const canonicalClaim = planSandbox({
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    mission: { sandbox: aliasTarget },
    missions: [
      surveyMission({ sandbox: aliasTarget }),
      { id: 'M2', kind: 'build', status: 'completed', worktree: { path: realTarget, branch: 'tower/m2' } },
    ],
    observations: sandboxObs('M1', { location: { state: 'directory', canonicalPath: realTarget } }),
    registered: { available: true, reason: null, entries: [{ path: aliasTarget, canonicalPath: realTarget, branch: null, head: READ }] },
  })
  assert.equal(canonicalClaim.decisions[0].reason, CLEANUP_PLAN_REASONS.ownershipUnclear, 'canonical target collides with another state claim')
  const canonicalReservation = planSandbox({
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    mission: { sandbox: aliasTarget },
    reservedKeys: [keyOf(realTarget)],
    observations: sandboxObs('M1', { location: { state: 'directory', canonicalPath: realTarget } }),
    registered: { available: true, reason: null, entries: [{ path: aliasTarget, canonicalPath: realTarget, branch: null, head: READ }] },
  })
  assert.equal(canonicalReservation.decisions[0].reason, CLEANUP_PLAN_REASONS.ownershipUnclear, 'canonical target collides with a canonical reservation key')
  const canonicalOk = planSandbox({
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    mission: { sandbox: aliasTarget },
    observations: sandboxObs('M1', { location: { state: 'directory', canonicalPath: realTarget } }),
    registered: { available: true, reason: null, entries: [{ path: aliasTarget, canonicalPath: realTarget, branch: null, head: READ }] },
  })
  assert.equal(canonicalOk.decisions[0].action, 'remove', 'lexical alias is authorized by its in-root canonical target and matching registered alias')
  const twoAliases = buildCleanupPlan({
    state: { missions: [surveyMission({ id: 'M1', sandbox: path.join(ALIAS_ROOT, 'a') }), surveyMission({ id: 'M2', sandbox: path.join(ALIAS_ROOT, 'b') })], roster: [] },
    settings: CODE_DEFAULTS,
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: {
      registered: registeredSandboxes([]),
      missions: {},
      sandboxes: {
        M1: { location: { state: 'directory', canonicalPath: realTarget }, liveness: { state: 'gone' } },
        M2: { location: { state: 'directory', canonicalPath: realTarget }, liveness: { state: 'gone' } },
      },
    },
  })
  assert.deepEqual(twoAliases.decisions.map((decision) => decision.reason), [CLEANUP_PLAN_REASONS.ownershipUnclear, CLEANUP_PLAN_REASONS.ownershipUnclear], 'two sandboxes resolving to one real target both keep')

  // A live recorded worktree whose canonical real target collides with the sandbox target.
  const liveCollision = planSandbox({
    missions: [surveyMission(), { id: 'M2', kind: 'build', status: 'merged', worktree: { path: path.join(ALIAS_ROOT, 'M2'), branch: 'tower/m2' } }],
    observations: sandboxObs('M1', { location: { state: 'directory', canonicalPath: realTarget } }),
    worktreeObservations: { M2: { location: { state: 'directory', canonicalPath: realTarget } } },
    registered: { available: true, reason: null, entries: [{ path: sandboxTarget(), canonicalPath: realTarget, branch: null, head: READ }] },
  })
  assert.equal(liveCollision.decisions.find((decision) => decision.missionId === 'M1').reason, CLEANUP_PLAN_REASONS.ownershipUnclear)
  const collidedWorktree = liveCollision.decisions.find((decision) => decision.missionId === 'M2')
  assert.equal(collidedWorktree.category, 'worktree')
  assert.equal(collidedWorktree.action, 'keep')
  assert.equal(collidedWorktree.reason, CLEANUP_PLAN_REASONS.ownershipUnclear, 'N453.2: A/B row keeps ownership-unclear on a sandbox canonical target collision too')
})

test('category C pure aggregates with mixed A/B/C rows preserve state mission order and per-category/action/reason counts', () => {
  const worktreeTarget = path.join(ROOT, 'M1')
  const missions = [
    { id: 'M1', kind: 'build', status: 'merged', worktree: { path: worktreeTarget, branch: 'tower/m1', baseCommit: READ }, mergedCommit: 'b'.repeat(40) },
    surveyMission({ id: 'M2', status: 'completed' }),
    surveyMission({ id: 'M3', status: 'active' }),
    surveyMission({ id: 'M4', status: 'abandoned' }),
    surveyMission({ id: 'M5', status: 'completed' }),
  ]
  const result = buildCleanupPlan({
    state: { missions, roster: [] },
    settings: CODE_DEFAULTS,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: {
      registered: {
        available: true,
        reason: null,
        entries: [
          { path: worktreeTarget, canonicalPath: worktreeTarget, branch: 'tower/m1', head: 'c'.repeat(40) },
          { path: sandboxTarget('M2'), canonicalPath: sandboxTarget('M2'), branch: null, head: READ },
        ],
      },
      missions: { M1: { location: { state: 'directory', canonicalPath: worktreeTarget }, clean: { state: 'clean' }, head: 'c'.repeat(40), mergeParents: [READ, 'c'.repeat(40)], baselineAncestor: true } },
      sandboxes: {
        M2: sandboxObs('M2'),
        M3: sandboxObs('M3'),
        M4: sandboxObs('M4', { liveness: { state: 'live', verdict: 'live' } }),
        M5: sandboxObs('M5', { location: { state: 'missing', expectedCanonicalPath: sandboxTarget('M5') } }),
      },
    },
  })
  assert.deepEqual(result.decisions.map((decision) => [decision.missionId, decision.category, decision.action, decision.reason]), [
    ['M1', 'worktree', 'remove', 'eligible'],
    ['M2', 'sandbox', 'remove', 'eligible'],
    ['M3', 'sandbox', 'keep', 'survey-not-finished'],
    ['M4', 'sandbox', 'keep', 'live-owner'],
    ['M5', 'sandbox', 'reconcile', 'eligible'],
  ])
  assert.deepEqual(result.aggregates, planAggregates(result.decisions))
  assert.equal(result.aggregates.total, 5)
  assert.deepEqual(result.aggregates.byCategory, { worktree: 1, sandbox: 4, 'review-checkout': 0, leftover: 0 }, '#410 adds the zero-initialized D category; #411 adds the zero-initialized F category')
  assert.deepEqual(result.aggregates.byAction, { remove: 2, reconcile: 1, keep: 2 })
  assert.equal(result.aggregates.byReason.eligible, 3)
  assert.equal(result.aggregates.byReason['survey-not-finished'], 1)
  assert.equal(result.aggregates.byReason['live-owner'], 1)
  assert.equal(result.aggregates.byReason['category-disabled'], 0)
  assert.deepEqual(result.aggregates.byAdvisory, Object.fromEntries(CLEANUP_PLAN_ADVISORY_VALUES.map((value) => [value, 0])))

  const cancelled = planSandbox({
    missions: [surveyMission({ id: 'M1', status: 'completed' }), surveyMission({ id: 'M2', status: 'active' })],
    cancelled: true,
    registered: registeredSandboxes(['M1']),
    sandboxes: { M1: sandboxObs('M1'), M2: sandboxObs('M2') },
  })
  assert.deepEqual(cancelled.decisions.map((decision) => [decision.missionId, decision.action, decision.reason]), [
    ['M1', 'keep', CLEANUP_PLAN_REASONS.cancelled],
    ['M2', 'keep', CLEANUP_PLAN_REASONS.cancelled],
  ])
})

test('category C pure state-lock ownership recheck: owned terminal records pass; reservations, duplicates, changed/stamped records and non-terminal surveys refuse', () => {
  const target = sandboxTarget('M1')
  const mission = surveyMission()
  const base = { missionId: 'M1', expectedPath: target, targetKey: keyOf(target), root: ROOT, canonicalRoot: ROOT }
  const ok = cleanupSandboxRecordOwnership({ ...base, state: { missions: [mission] } })
  assert.equal(ok.ok, true)
  assert.equal(ok.index, 0)
  assert.equal(ok.mission, mission)
  assert.equal(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission({ status: 'abandoned' })] } }).ok, true)
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [mission] }, reservedKeys: [keyOf(target)] }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission(), surveyMission({ id: 'M2', sandbox: target })] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission(), { id: 'M2', kind: 'build', worktree: { path: target, branch: 'tower/m2' } }] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission({ status: 'active' })] } }), { ok: false, reason: 'survey-not-finished' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission({ sandboxRemovedAt: 10 })] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission({ sandbox: undefined })] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [{ ...mission, id: 'M9' }] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission({ kind: 'build', worktree: null })] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, state: { missions: [surveyMission({ sandbox: path.join(ROOT, 'elsewhere') })] } }), { ok: false, reason: 'ownership-unclear' })
  assert.deepEqual(cleanupSandboxRecordOwnership({ ...base, canonicalRoot: null, state: { missions: [mission] } }), { ok: false, reason: 'root-unavailable' })
  // Existing #407 worktree ownership check remains exported and independent.
  const wt = { id: 'M1', status: 'merged', worktree: { path: path.join(ROOT, 'wt'), branch: 'tower/m1' } }
  assert.equal(cleanupWorktreeRecordOwnership({ missionId: 'M1', expectedPath: wt.worktree.path, expectedBranch: wt.worktree.branch, root: ROOT, canonicalRoot: ROOT, state: { missions: [wt] } }).ok, true)
})

test('category C liveness normalization applies the existing rules: gone authorizes, live/quiet keep as live-owner, unreadable keeps liveness-unavailable', () => {
  const row = { name: 'worker-m1', role: 'worker', agentId: 'agent-m1', missionId: 'M1', parentSessionId: 'parent-m1', state: 'active', lastObservedAt: T0 }
  const options = { now: () => T0 + 250, quietAfterMs: 30_000 }
  const state = { roster: [row] }
  assert.deepEqual(normalizeSandboxLiveness({ roster: [] }, 'M1', { available: false, observation: null }, options), { state: 'gone' }, 'no non-inactive roster row needs no catalog')
  assert.deepEqual(normalizeSandboxLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'running' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options).state, 'live')
  const quiet = normalizeSandboxLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'unknown' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options)
  assert.equal(quiet.state, 'live', 'quiet/disposable attempt keeps')
  assert.equal(quiet.verdict, 'quiet')
  const unavailable = normalizeSandboxLiveness(state, 'M1', { available: false, observation: null }, options)
  assert.equal(unavailable.state, 'unavailable', 'missing/unreadable catalog is never gone')
  const unreadableParent = normalizeSandboxLiveness(state, 'M1', { available: true, observation: { activity: {}, parentStatus: { 'parent-m1': 'unavailable: boom' }, parentAuthoritative: { 'parent-m1': false } } }, options)
  assert.equal(unreadableParent.state, 'unavailable')
  assert.equal(normalizeSandboxLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'inactive' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options).state, 'gone')
})

test('cleanup activity report adds per-category/outcome aggregates for sandbox rows over the bounded window only', () => {
  const removed = buildCleanupActivity({ at: 1, text: 'removed survey sandbox', category: 'sandbox', missionId: 'M1', path: sandboxTarget(), outcome: 'removed' })
  assert.equal(removed.category, 'sandbox')
  assert.equal(removed.outcome, 'removed')
  assert.equal(removed.reason, undefined)
  assert.equal(removed.branch, undefined)
  const failed = buildCleanupActivity({ at: 2, text: 'failed survey sandbox', category: 'sandbox', missionId: 'M2', path: sandboxTarget('M2'), outcome: 'failed', reason: 'removal-refused', error: 'x'.repeat(600), branch: { name: 'ignored', outcome: 'deleted' } })
  assert.equal(failed.reason, 'removal-refused')
  assert.equal(failed.error.length, 400)
  assert.equal(Object.hasOwn(failed, 'branch'), false, 'failed row never carries a branch note')
  const reconciled = buildCleanupActivity({ at: 3, text: 'reconciled survey sandbox', category: 'sandbox', missionId: 'M3', path: sandboxTarget('M3'), outcome: 'reconciled' })
  assert.equal(reconciled.outcome, 'reconciled')
  const worktreeRemoved = buildCleanupActivity({ at: 4, text: 'removed worktree', category: 'worktree', missionId: 'M4', path: path.join(ROOT, 'M4'), outcome: 'removed', branch: { name: 'tower/m4', outcome: 'deleted' } })
  const oldSandbox = buildCleanupActivity({ at: 0, text: 'old sandbox', category: 'sandbox', missionId: 'MOLD', path: sandboxTarget('MOLD'), outcome: 'removed' })
  const filler = Array.from({ length: 250 }, (_, index) => ({ at: 10 + index, type: 'lock-holds', text: 'filler' }))
  const rows = [oldSandbox, ...filler, removed, failed, reconciled, worktreeRemoved]
  const bounded = cleanupActivityReport(rows, { limit: 200 })
  assert.equal(bounded.truncated, true)
  assert.equal(bounded.events.length, 4, 'old sandbox before the window is not reported')
  assert.deepEqual(bounded.events.map((event) => event.missionId), ['M1', 'M2', 'M3', 'M4'])
  assert.deepEqual(bounded.totals, { removed: 2, reconciled: 1, failed: 1 })
  assert.deepEqual(bounded.branches, { deleted: 1, retained: 0 })
  assert.deepEqual(Object.keys(bounded.byCategory).sort(), [...CLEANUP_ACTIVITY_CATEGORIES].sort())
  assert.deepEqual(bounded.byCategory.sandbox, { removed: 1, reconciled: 1, failed: 1 })
  assert.deepEqual(bounded.byCategory.worktree, { removed: 1, reconciled: 0, failed: 0 })
  assert.deepEqual(bounded.byCategory['review-checkout'], { removed: 0, reconciled: 0, failed: 0 })
  assert.deepEqual(bounded.byCategory.leftover, { removed: 0, reconciled: 0, failed: 0 })
  const unavailable = cleanupActivityUnavailable(200)
  assert.equal(unavailable.available, false)
  assert.deepEqual(unavailable.byCategory.sandbox, { removed: 0, reconciled: 0, failed: 0 })
  assert.equal(unavailable.truncated, null)
})

/** Load a mutated copy of the pure plan module from a data URL without touching the worktree. */
async function loadMutatedPlan(mutate) {
  const planUrl = new URL('../domain/integration/cleanup-plan.js', import.meta.url)
  const source = fs.readFileSync(planUrl, 'utf8')
  // Data-URL modules cannot resolve relative specifiers; rewrite every relative
  // import to the real worktree module URL (never modifying files on disk).
  const mutated = mutate(source).replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, planUrl).href}'`)
  assert.notEqual(mutated, source, 'mutation must change the source')
  return import(`data:text/javascript;base64,${Buffer.from(mutated, 'utf8').toString('base64')}`)
}

test('mutation proof: removing the includeSandboxes category guard or the liveness guard turns a kept survey sandbox executable and fails the named expectations', async () => {
  // Baseline: category switch off keeps with category-disabled.
  const categoryInput = {
    state: { missions: [surveyMission()], roster: [] },
    settings: { ...CODE_DEFAULTS, includeSandboxes: false },
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredSandboxes(), missions: {}, sandboxes: { M1: sandboxObs('M1') } },
  }
  const baselineCategory = buildCleanupPlan(categoryInput)
  assert.equal(baselineCategory.decisions[0].action, 'keep')
  assert.equal(baselineCategory.decisions[0].reason, CLEANUP_PLAN_REASONS.categoryDisabled)
  const mutantCategory = await loadMutatedPlan((source) => {
    const guard = 'if (settings.includeSandboxes === false) return keepSandbox(CLEANUP_PLAN_REASONS.categoryDisabled)'
    assert.equal(source.split(guard).length - 1, 1, 'the category guard is a single load-bearing line')
    return source.replace(guard, 'if (false) return keepSandbox(CLEANUP_PLAN_REASONS.categoryDisabled)')
  })
  const mutatedCategory = mutantCategory.buildCleanupPlan(categoryInput)
  let categoryMutationCaught = false
  try {
    assert.equal(mutatedCategory.decisions[0].reason, CLEANUP_PLAN_REASONS.categoryDisabled, 'category-disabled guard expectation')
  } catch {
    categoryMutationCaught = true
  }
  assert.equal(categoryMutationCaught, true, 'removing the category guard fails the named category-disabled expectation')
  assert.equal(mutatedCategory.decisions[0].action, 'remove', 'mutant authorizes deletion of a category-disabled survey sandbox')
  assert.equal(mutatedCategory.decisions[0].reason, 'eligible')

  // Baseline: live owner keeps as live-owner.
  const liveInput = {
    state: { missions: [surveyMission()], roster: [] },
    settings: CODE_DEFAULTS,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredSandboxes(), missions: {}, sandboxes: { M1: sandboxObs('M1', { liveness: { state: 'live', verdict: 'live' } }) } },
  }
  const baselineLive = buildCleanupPlan(liveInput)
  assert.equal(baselineLive.decisions[0].reason, CLEANUP_PLAN_REASONS.liveOwner)
  const mutantLive = await loadMutatedPlan((source) => {
    const guard = "if (sandboxLivenessState !== 'gone') {"
    assert.equal(source.split(guard).length - 1, 1, 'the liveness guard is a single load-bearing line')
    return source.replace(guard, 'if (false) {')
  })
  const mutatedLive = mutantLive.buildCleanupPlan(liveInput)
  let liveMutationCaught = false
  try {
    assert.equal(mutatedLive.decisions[0].reason, CLEANUP_PLAN_REASONS.liveOwner, 'live-owner guard expectation')
  } catch {
    liveMutationCaught = true
  }
  assert.equal(liveMutationCaught, true, 'removing the liveness guard fails the named live-owner expectation')
  assert.equal(mutatedLive.decisions[0].action, 'remove', 'mutant authorizes deletion under a live owner')
})

// ---------------------------------------------------------------------------
// Real temporary Git repository integration with fake clock
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(tempRoot, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { tempRoot, repo, head: git(repo, ['rev-parse', 'HEAD']) }
}

function writeRepoConfig(repo, value) {
  const file = repoConfigPath(path.join(repo, '.git'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
  return file
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function readActivity(tower) {
  if (!fs.existsSync(tower.paths.activity)) return []
  return fs.readFileSync(tower.paths.activity, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

function editState(tower, mutate) {
  const state = readState(tower)
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
}

function registeredWorktreePaths(repo) {
  return git(repo, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .map((value) => path.resolve(value))
}

function treeFacts(root) {
  if (!fs.existsSync(root)) return []
  const rows = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(current, entry.name)
      const rel = path.relative(root, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        rows.push(`d:${rel}`)
        walk(full)
      } else {
        rows.push(`f:${rel}:${fs.statSync(full).size}`)
      }
    }
  }
  walk(root)
  return rows
}

function snapshot(tower, repo, checkoutRoot) {
  const statePath = tower.paths.state
  const activityPath = tower.paths.activity
  return {
    state: fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : null,
    activity: fs.existsSync(activityPath) ? fs.readFileSync(activityPath, 'utf8') : null,
    worktrees: registeredWorktreePaths(repo),
    mainStatus: git(repo, ['status', '--porcelain']),
    tree: treeFacts(checkoutRoot),
  }
}

function fakeTimers(start = T0) {
  let current = start
  let nextId = 1
  const pending = new Map()
  const bag = {
    now: () => current,
    setTimeout(fn, ms) {
      const id = nextId
      nextId += 1
      pending.set(id, { fn, at: current + ms })
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
    },
  }
  const tickMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    bag,
    now: () => current,
    pendingCount: () => pending.size,
    async advance(ms) {
      const target = current + ms
      for (;;) {
        const due = [...pending.entries()].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])
        if (due.length === 0) break
        const [id, entry] = due[0]
        pending.delete(id)
        current = entry.at
        entry.fn()
        await tickMicrotasks()
      }
      current = target
      await tickMicrotasks()
    },
  }
}

function logCapture() {
  const warnings = []
  return { warnings, log: { warn: (...args) => warnings.push(args.join(' ')), debug: () => {} } }
}

async function commitOrdinaryState(tower, at) {
  await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    state.revision += 1
    state.updatedAt = at
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
  })
}

/**
 * Build a real repo with survey missions and detached sandbox checkouts.
 * spec: { key, status, recordSandbox?, createWorktree?, roster?, lastObservedAt?, sandboxCleanupError?, dirty?, sandboxPath? }
 */
async function buildSurveyFixture(prefix, specs, options = {}) {
  const { tempRoot, repo, head } = seedRepo(prefix)
  // The physical checkouts always sit in the real directory. With
  // `aliasedRoot` the configured worktree root is a directory junction/symlink
  // to it, and recorded sandbox paths use the alias spelling while Git reports
  // the canonical real checkout path.
  const realCheckoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(realCheckoutRoot)
  const checkoutRoot = options.aliasedRoot ? path.join(tempRoot, 'checkouts-alias') : realCheckoutRoot
  if (options.aliasedRoot) {
    fs.symlinkSync(realCheckoutRoot, checkoutRoot, process.platform === 'win32' ? 'junction' : 'dir')
  }
  writeRepoConfig(repo, {
    worktrees: {
      root: checkoutRoot,
      ...(options.autoCleanup ? { autoCleanup: options.autoCleanup } : {}),
    },
  })
  const tower = await Tower.open(repo)
  await tower.init({})
  const planned = await tower.plan({ missions: specs.map((spec) => ({ title: `Survey ${spec.key}`, kind: 'survey' })) })
  const plannedByKey = Object.fromEntries(specs.map((spec) => [spec.key, planned.missions.find((mission) => mission.title === `Survey ${spec.key}`)]))
  const records = {}
  for (const spec of specs) {
    const mission = plannedByKey[spec.key]
    const target = path.resolve(typeof spec.sandboxPath === 'function' ? spec.sandboxPath(realCheckoutRoot, mission, plannedByKey, records) : sandboxPath(realCheckoutRoot, mission.id))
    const recordedTarget = options.aliasedRoot ? path.resolve(sandboxPath(checkoutRoot, mission.id)) : target
    if (spec.createWorktree !== false) git(repo, ['worktree', 'add', '--detach', target, head])
    if (spec.dirty) fs.writeFileSync(path.join(target, 'dirty.txt'), 'disposable dirt\n')
    records[spec.key] = { mission, id: mission.id, target, recordedTarget }
  }
  const now = T0
  editState(tower, (state) => {
    state.towerAgentId = options.ownerId ?? 'tower-agent'
    for (const spec of specs) {
      const record = records[spec.key]
      const mission = state.missions.find((entry) => entry.id === record.id)
      mission.status = spec.status
      mission.updatedAt = now
      if (spec.status === 'abandoned') mission.abandonedAt = now
      if (spec.recordSandbox !== false) mission.sandbox = record.recordedTarget
      if (spec.sandboxCleanupError) mission.sandboxCleanupError = spec.sandboxCleanupError
      if (spec.sandboxRemovedAt) mission.sandboxRemovedAt = spec.sandboxRemovedAt
    }
    if (specs.some((spec) => spec.roster)) {
      state.roster = [...(Array.isArray(state.roster) ? state.roster : [])]
      for (const spec of specs) {
        if (!spec.roster) continue
        state.roster.push({
          name: `worker-${spec.key}`,
          role: 'worker',
          agentId: `agent-${spec.key}`,
          missionId: records[spec.key].id,
          parentSessionId: `parent-${spec.key}`,
          expectedCommonDir: tower.commonDir,
          state: 'active',
          ...(spec.lastObservedAt ? { lastObservedAt: spec.lastObservedAt } : {}),
        })
        if (spec.openAttempt) {
          state.attempts = [...(Array.isArray(state.attempts) ? state.attempts : []), {
            attemptId: `attempt-${spec.key}`,
            missionId: records[spec.key].id,
            rosterName: `worker-${spec.key}`,
            agentId: `agent-${spec.key}`,
            startedAt: now - 1000,
            state: 'started',
          }]
        }
      }
    }
    if (options.mutateState) options.mutateState(state, records)
  })
  await tower.load()
  assert.equal(teardownWorktreeRoot(tower), path.resolve(checkoutRoot))
  return { tempRoot, repo, tower, head, checkoutRoot: path.resolve(checkoutRoot), records }
}

test('real repo category C success: completed/abandoned/observed-gone sandboxes removed and stamped once; active/live/quiet/unavailable keeps are honest; read-only report shows C decisions/aggregates/events without mutation', async () => {
  const specs = [
    { key: 'completed', status: 'completed', dirty: true, sandboxCleanupError: 'legacy failure to clear' },
    { key: 'abandoned', status: 'abandoned' },
    { key: 'active', status: 'active' },
    { key: 'gone', status: 'completed', roster: true },
    { key: 'live', status: 'completed', roster: true },
    { key: 'quiet', status: 'completed', roster: true, lastObservedAt: T0, openAttempt: true },
    { key: 'unavailable', status: 'completed', roster: true },
  ]
  const fixture = await buildSurveyFixture('dsh-tower-sandbox-auto-success-', specs)
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const observer = async () => ({
    activity: { 'agent-gone': 'inactive', 'agent-live': 'running', 'agent-quiet': 'unknown', 'agent-unavailable': 'unknown' },
    parentStatus: { 'parent-gone': 'ok', 'parent-live': 'ok', 'parent-quiet': 'ok', 'parent-unavailable': 'unavailable: catalog unreadable' },
    parentAuthoritative: { 'parent-gone': true, 'parent-live': true, 'parent-quiet': true, 'parent-unavailable': false },
  })
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, observeLiveness: observer, removal: { attempts: 1, delayMs: 0 } })
  try {
    const beforeState = readState(tower)
    const beforeActivity = readActivity(tower)
    runtime.attach(tower)
    assert.equal(runtime.running, false, 'attach only arms the fixed window')
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(records.completed.target), true, 'nothing removed inside the 250 ms window')
    await clock.advance(1)
    await runtime.drain(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0, 'success commits converge with no further timer')
    assert.equal(runtime.status(tower).rounds, 2, 'real success state commits queue one bounded rerun that finds no candidates')
    assert.equal(warnings.length, 0, warnings.join('\n'))

    const cleaned = ['completed', 'abandoned', 'gone']
    for (const key of cleaned) {
      const record = records[key]
      assert.equal(fs.existsSync(record.target), false, `${key}: sandbox directory physically removed`)
      assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), false, `${key}: checkout unregistered`)
      const mission = readState(tower).missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandboxRemovedAt, T0 + 250, `${key}: stamped with injected clock`)
      assert.equal(mission.updatedAt, T0 + 250, `${key}: updatedAt stamped`)
      assert.equal(mission.sandbox, undefined, `${key}: sandbox field cleared`)
      assert.equal(mission.sandboxCleanupError, undefined, `${key}: stale sandboxCleanupError cleared`)
      assert.equal(typeof mission.result, 'undefined', `${key}: no invented result fields`)
    }
    const kept = {
      active: { reason: 'status-not-finished', present: true },
      live: { reason: 'live-owner', present: true },
      quiet: { reason: 'live-owner', present: true },
      unavailable: { reason: 'liveness-unavailable', present: true },
    }
    for (const [key] of Object.entries(kept)) {
      const record = records[key]
      assert.equal(fs.existsSync(record.target), true, `${key}: sandbox kept on disk`)
      assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), true, `${key}: checkout still registered`)
      const mission = readState(tower).missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandbox, path.resolve(record.target), `${key}: sandbox record untouched`)
      assert.equal(mission.sandboxRemovedAt, undefined, `${key}: no removal stamp`)
    }
    const after = readState(tower)
    assert.equal(after.revision, beforeState.revision + 3, 'exactly three real successes wrote state; keeps and empty rerun wrote nothing')
    assert.equal(after.missions.find((entry) => entry.id === records.completed.id).sandboxCleanupError, undefined, 'old cleanup error cleared only on success')

    const newRows = readActivity(tower).slice(beforeActivity.length)
    const cleanupRows = newRows.filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 3, 'exactly one success activity per actual sandbox removal; none for keeps or disabled')
    assert.deepEqual(new Set(cleanupRows.map((row) => row.missionId)), new Set(cleaned.map((key) => records[key].id)))
    for (const row of cleanupRows) {
      assert.equal(row.category, 'sandbox')
      assert.equal(row.outcome, 'removed')
      assert.equal(row.at, T0 + 250)
      assert.equal(typeof row.text, 'string')
      assert.ok(row.text.includes('survey sandbox'))
      assert.equal(row.reason, undefined, 'success rows omit failure reason')
      assert.equal(row.branch, undefined, 'sandbox rows carry no branch note')
      assert.equal(path.resolve(row.path), path.resolve(records[cleaned.find((key) => records[key].id === row.missionId)].target))
    }

    // Read-only report: C decisions for remaining sandboxes, aggregates,
    // bounded actual sandbox events, residual inventory, and zero mutation.
    const beforeView = snapshot(tower, repo, checkoutRoot)
    const view = await runCleanupView({}, {}, { openTower: async () => tower, observeLiveness: observer })
    assert.deepEqual(snapshot(tower, repo, checkoutRoot), beforeView, 'cleanup report changes no state/activity/Git/filesystem bytes')
    const again = await runCleanupView({}, {}, { openTower: async () => tower, observeLiveness: observer })
    assert.deepEqual(again, view, 'repeated cleanup report is identical')
    assert.deepEqual(view.settings, CODE_DEFAULTS)
    assert.equal(view.inventory.sandboxes.count, 4, 'inventory reflects remaining recorded sandboxes')
    assert.equal(view.inventory.sandboxes.byStatus.active, 1)
    assert.equal(view.inventory.sandboxes.byStatus.completed, 3)
    assert.equal(view.inventory.sandboxes.byStatus.abandoned, 0)
    assert.equal(view.advisory.available, true)
    assert.equal(view.advisory.count, 0)
    assert.equal(view.plan.category, 'cleanup')
    assert.equal(view.plan.readOnly, true)
    assert.deepEqual(view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'sandbox'), [
      { category: 'sandbox', missionId: records.active.id, path: path.resolve(records.active.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.surveyNotFinished, advisories: [] },
      { category: 'sandbox', missionId: records.live.id, path: path.resolve(records.live.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.liveOwner, advisories: [] },
      { category: 'sandbox', missionId: records.quiet.id, path: path.resolve(records.quiet.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.liveOwner, advisories: [] },
      { category: 'sandbox', missionId: records.unavailable.id, path: path.resolve(records.unavailable.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.livenessUnavailable, advisories: [] },
    ])
    const cLeftover = view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'leftover')
    assert.equal(cLeftover.length, 4, '#411 adds kept F rows for the four remaining root-resident sandbox directories')
    assert.equal(cLeftover.every((/** @type {any} */ decision) => decision.action === 'keep' && decision.reason === 'state-referenced' && decision.missionId === null), true)
    assert.deepEqual(view.plan.aggregates, planAggregates(view.plan.decisions))
    assert.deepEqual(view.plan.aggregates.byCategory, { worktree: 0, sandbox: 4, 'review-checkout': 0, leftover: 4 })
    assert.deepEqual(view.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 8 })
    assert.equal(view.plan.aggregates.byReason['survey-not-finished'], 1)
    assert.equal(view.plan.aggregates.byReason['live-owner'], 2)
    assert.equal(view.plan.aggregates.byReason['liveness-unavailable'], 1)
    assert.equal(view.plan.aggregates.byReason['state-referenced'], 4)
    assert.equal(view.activity.available, true)
    assert.equal(view.activity.truncated, false)
    assert.equal(view.activity.events.length, 3)
    assert.equal(view.activity.events.every((event) => event.category === 'sandbox' && event.outcome === 'removed'), true)
    assert.deepEqual(view.activity.totals, { removed: 3, reconciled: 0, failed: 0 })
    assert.deepEqual(view.activity.branches, { deleted: 0, retained: 0 })
    assert.deepEqual(view.activity.byCategory.sandbox, { removed: 3, reconciled: 0, failed: 0 })
    assert.deepEqual(view.activity.byCategory.worktree, { removed: 0, reconciled: 0, failed: 0 })
    assert.equal(JSON.stringify(view).includes('"executable"'), false)
    assert.equal(JSON.stringify(view).includes('"removable"'), false)
    assert.deepEqual(snapshot(tower, repo, checkoutRoot), beforeView, 'reporting after assertions still mutated nothing')
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo category C aliased root: the validated canonical target is physically removed and stamped, logging one removed row rather than already-gone', async () => {
  const fixture = await buildSurveyFixture('dsh-tower-sandbox-alias-', [{ key: 'completed', status: 'completed', sandboxCleanupError: 'old alias error to clear' }], { aliasedRoot: true })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const record = records.completed
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    assert.notEqual(path.resolve(record.recordedTarget), path.resolve(record.target), 'recorded alias spelling differs from the canonical Git-registered checkout path')
    assert.equal(fs.lstatSync(checkoutRoot).isSymbolicLink(), true, 'configured root is reached through a junction/symlink alias')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), true, 'Git registers the canonical real checkout path')
    assert.equal(fs.existsSync(record.target), true)
    const beforeState = readState(tower)
    const beforeActivity = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(fs.existsSync(record.target), false, 'actual canonical checkout directory is physically removed')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), false, 'canonical checkout is unregistered')
    const after = readState(tower)
    const mission = after.missions.find((entry) => entry.id === record.id)
    assert.equal(mission.sandbox, undefined)
    assert.equal(mission.sandboxCleanupError, undefined)
    assert.equal(mission.sandboxRemovedAt, T0 + 250)
    assert.equal(mission.updatedAt, T0 + 250)
    assert.equal(after.revision, beforeState.revision + 1, 'one successful canonical removal commits exactly one revision')
    const rows = readActivity(tower).slice(beforeActivity.length).filter((row) => row.type === 'cleanup')
    assert.equal(rows.length, 1, 'exactly one cleanup result row; no already-gone failure retries')
    assert.equal(rows[0].category, 'sandbox')
    assert.equal(rows[0].outcome, 'removed', 'aliased path must not be misreported as already-gone')
    assert.equal(rows[0].missionId, record.id)
    assert.equal(path.resolve(rows[0].path), path.resolve(record.recordedTarget), 'activity keeps the recorded alias path as identity')
    assert.equal(rows[0].reason, undefined)
    assert.equal(rows[0].at, T0 + 250)
    assert.equal(rows.some((row) => row.outcome === 'failed' || row.reason === 'removal-already-gone'), false)
    assert.equal(runtime.status(tower).rounds, 2, 'success commit queues one bounded empty rerun and no retry loop')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo A/B aliased root: the validated canonical worktree target is removed, stamped, branch -d, and logs one removed row not already-gone (F341-1 same defect path)', async () => {
  const { tempRoot, repo, head } = seedRepo('dsh-tower-worktree-alias-')
  try {
    const realCheckoutRoot = path.join(tempRoot, 'checkouts')
    fs.mkdirSync(realCheckoutRoot)
    const aliasRoot = path.join(tempRoot, 'checkouts-alias')
    fs.symlinkSync(realCheckoutRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')
    writeRepoConfig(repo, { worktrees: { root: aliasRoot } })
    const tower = await Tower.open(repo)
    await tower.init({})
    const planned = await tower.plan({ missions: [{ title: 'Aliased build', kind: 'build', scope: ['src/**'] }] })
    const mission = planned.missions[0]
    const branch = `tower/${mission.id.toLowerCase()}-alias`
    const realTarget = path.resolve(worktreePath(realCheckoutRoot, mission.id))
    const recordedTarget = path.resolve(worktreePath(aliasRoot, mission.id))
    assert.notEqual(recordedTarget, realTarget, 'recorded lexical alias differs from canonical Git checkout')
    git(repo, ['worktree', 'add', '-b', branch, realTarget, head])
    fs.writeFileSync(path.join(realTarget, 'alias.txt'), 'alias work\n')
    git(realTarget, ['add', '-A'])
    git(realTarget, ['commit', '-m', `commit ${branch}`])
    const tip = git(realTarget, ['rev-parse', 'HEAD'])
    git(repo, ['merge', '--no-ff', branch, '-m', `merge ${branch}`])
    const mergeSha = git(repo, ['rev-parse', 'HEAD'])
    editState(tower, (state) => {
      state.towerAgentId = 'tower-agent'
      const record = state.missions.find((entry) => entry.id === mission.id)
      Object.assign(record, {
        status: 'merged',
        mergedCommit: mergeSha,
        mergedAt: T0,
        updatedAt: T0,
        worktree: { path: recordedTarget, branch, baseCommit: head, createdAt: T0 },
      })
    })
    await tower.load()
    assert.equal(registeredWorktreePaths(repo).includes(realTarget), true, 'Git registers canonical real checkout')
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    try {
      const beforeState = readState(tower)
      const beforeActivity = readActivity(tower)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(fs.existsSync(realTarget), false, 'actual canonical worktree physically removed')
      assert.equal(registeredWorktreePaths(repo).includes(realTarget), false)
      const after = readState(tower)
      const record = after.missions.find((entry) => entry.id === mission.id)
      assert.equal(record.worktreeRemovedAt, T0 + 250)
      assert.equal(record.updatedAt, T0 + 250)
      assert.equal(record.branchDeleteError, undefined)
      assert.equal(after.revision, beforeState.revision + 1)
      const rows = readActivity(tower).slice(beforeActivity.length).filter((row) => row.type === 'cleanup')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].category, 'worktree')
      assert.equal(rows[0].outcome, 'removed')
      assert.equal(path.resolve(rows[0].path), recordedTarget, 'activity keeps recorded alias path as identity')
      assert.deepEqual(rows[0].branch, { name: branch, outcome: 'deleted' })
      assert.equal(rows.some((row) => row.outcome === 'failed' || row.reason === 'removal-already-gone'), false)
      assert.equal(runtime.status(tower).rounds, 2)
      assert.equal(runtime.running, false)
      assert.equal(runtime.again, false)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      runtime.dispose()
    }
  } finally {
    removeTemp(tempRoot)
  }
})

test('real repo F341-2: a junction redirect at the removal target never canonicalizes into authorization to force-remove a foreign registered worktree', async () => {
  const { tempRoot, repo, head } = seedRepo('dsh-tower-sandbox-redirect-')
  try {
    const checkoutRoot = path.join(tempRoot, 'checkouts')
    fs.mkdirSync(checkoutRoot)
    writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
    const tower = await Tower.open(repo)
    await tower.init({})
    const foreign = path.join(checkoutRoot, 'foreign-registered')
    const normal = path.join(checkoutRoot, 'normal-registered')
    git(repo, ['worktree', 'add', '--detach', foreign, head])
    git(repo, ['worktree', 'add', '--detach', normal, head])
    fs.writeFileSync(path.join(foreign, 'foreign-sentinel.txt'), 'must survive\n')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(foreign)), true)
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(normal)), true)
    const realGit = tower.git.bind(tower)
    const removeCommands = []
    tower.git = async (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') removeCommands.push([cwd, ...args])
      return realGit(cwd, args, opts)
    }
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    // Recorded/raw target P is a junction/symlink to the foreign registered checkout.
    const recordedLink = path.join(checkoutRoot, 'recorded-sandbox-link')
    fs.symlinkSync(foreign, recordedLink, linkType)
    const direct = await removeDisposableWorktree(tower, recordedLink, { attempts: 1, delayMs: 0 })
    assert.equal(direct.removed, false, 'redirect target must never be reported as physically removed')
    assert.equal(direct.outcome, 'already-gone', 'raw target link differs from the foreign canonical registration entry')
    assert.equal(fs.existsSync(foreign), true, 'foreign registered worktree directory survives')
    assert.equal(fs.readFileSync(path.join(foreign, 'foreign-sentinel.txt'), 'utf8'), 'must survive\n')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(foreign)), true, 'foreign worktree remains registered')
    assert.equal(removeCommands.length, 0, 'no force remove command ran for the redirect target')

    // Manual lock-owning wrapper path follows the same safe already-gone answer.
    const manual = await removeSandbox(tower, recordedLink, { attempts: 1, delayMs: 0 })
    assert.equal(manual.removed, false)
    assert.equal(manual.outcome, 'already-gone')
    assert.equal(fs.existsSync(foreign), true, 'manual wrapper also leaves foreign worktree intact')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(foreign)), true)
    assert.equal(removeCommands.length, 0, 'manual wrapper never forces removal through the redirect')

    // Post-validation redirect: the target path a caller would pass (here the
    // normal registered checkout) is swapped to a junction to the foreign
    // checkout before the probe/removal step. The raw target still differs from
    // the foreign canonical registration entry, so nothing is force-removed.
    fs.rmSync(normal, { recursive: true, force: true })
    fs.symlinkSync(foreign, normal, linkType)
    const swapped = await removeDisposableWorktree(tower, normal, { attempts: 1, delayMs: 0 })
    assert.equal(swapped.removed, false, 'swapped-in redirect target must not authorize removal of foreign R')
    assert.equal(swapped.outcome, 'already-gone')
    assert.equal(fs.existsSync(foreign), true, 'foreign registered worktree survives target swap')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(foreign)), true)
    assert.equal(removeCommands.length, 0, 'no force remove ran after the target was swapped to a redirect')
  } finally {
    removeTemp(tempRoot)
  }
})

test('real repo category C disabled: includeSandboxes false is a runtime no-op with category-disabled report; master off does nothing even with category off and keeps manual teardown semantics', async () => {
  const specs = [
    { key: 'completed', status: 'completed' },
    { key: 'active', status: 'active' },
  ]
  let fixture = await buildSurveyFixture('dsh-tower-sandbox-disabled-category-', specs, { autoCleanup: { includeSandboxes: false } })
  let { tower, repo, checkoutRoot, tempRoot, records } = fixture
  try {
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const store = tower.deps.store
    const counts = { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }
    const countedStore = Object.assign({}, store, {
      withGitLock: async (...args) => {
        counts.gitLock += 1
        return store.withGitLock(...args)
      },
      withLock: async (...args) => {
        counts.stateLock += 1
        return store.withLock(...args)
      },
    })
    tower.deps.store = countedStore
    const realWrite = tower.writeState.bind(tower)
    const realActivity = tower.appendActivity.bind(tower)
    tower.writeState = async (...args) => {
      counts.writeState += 1
      return realWrite(...args)
    }
    tower.appendActivity = async (...args) => {
      counts.appendActivity += 1
      return realActivity(...args)
    }
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
    try {
      assert.equal(tower.config.worktrees.autoCleanup.enabled, true)
      assert.equal(tower.config.worktrees.autoCleanup.includeSandboxes, false)
      const before = snapshot(tower, repo, checkoutRoot)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(runtime.status(tower).rounds, 1)
      assert.deepEqual(counts, { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }, 'includeSandboxes false takes no lock and performs no write/activity')
      assert.equal(clock.pendingCount(), 0)
      assert.deepEqual(snapshot(tower, repo, checkoutRoot), before, 'category-disabled round leaves state/activity/Git/files untouched')
      assert.equal(fs.existsSync(records.completed.target), true)
      assert.equal(fs.existsSync(records.active.target), true)
      runtime.dispose()
      tower.deps.store = store
      tower.writeState = realWrite
      tower.appendActivity = realActivity

      const view = await runCleanupView({}, {}, { openTower: async () => tower })
      assert.deepEqual(snapshot(tower, repo, checkoutRoot), before, 'category-disabled report is read-only')
      assert.equal(view.settings.includeSandboxes, false)
      assert.equal(view.inventory.sandboxes.count, 2, 'inventory remains visible independent of category switch')
      assert.deepEqual(view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'sandbox'), [
        { category: 'sandbox', missionId: records.completed.id, path: path.resolve(records.completed.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.categoryDisabled, advisories: [] },
        { category: 'sandbox', missionId: records.active.id, path: path.resolve(records.active.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.surveyNotFinished, advisories: [] },
      ], 'category-disabled replaces only otherwise eligible C; an unfinished survey keeps its honest reason')
      const cDisabledLeftover = view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'leftover')
      assert.equal(cDisabledLeftover.length, 2)
      assert.equal(cDisabledLeftover.every((/** @type {any} */ decision) => decision.action === 'keep' && decision.reason === 'state-referenced'), true, 'C category switch never masks F state-reference danger reasons')
      assert.equal(view.plan.aggregates.byReason['category-disabled'], 1)
      assert.equal(view.plan.aggregates.byReason['survey-not-finished'], 1)
      assert.equal(view.plan.aggregates.byReason['state-referenced'], 2)
      assert.equal(view.activity.events.length, 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      runtime.dispose()
      tower.deps.store = store
      tower.writeState = realWrite
      tower.appendActivity = realActivity
    }
  } finally {
    removeTemp(tempRoot)
  }

  fixture = await buildSurveyFixture('dsh-tower-sandbox-disabled-master-', specs, { autoCleanup: { enabled: false, includeSandboxes: false } })
  ;({ tower, repo, checkoutRoot, tempRoot, records } = fixture)
  try {
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const store = tower.deps.store
    const counts = { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }
    tower.deps.store = Object.assign({}, store, {
      withGitLock: async (...args) => {
        counts.gitLock += 1
        return store.withGitLock(...args)
      },
      withLock: async (...args) => {
        counts.stateLock += 1
        return store.withLock(...args)
      },
    })
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
    const realAppend = tower.appendActivity.bind(tower)
    tower.appendActivity = async (...args) => {
      counts.appendActivity += 1
      return realAppend(...args)
    }
    try {
      assert.equal(tower.config.worktrees.autoCleanup.enabled, false)
      const before = snapshot(tower, repo, checkoutRoot)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(runtime.status(tower).rounds, 1)
      assert.deepEqual(counts, { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }, 'master disabled returns before locks/writes/activity')
      assert.equal(clock.pendingCount(), 0)
      assert.deepEqual(snapshot(tower, repo, checkoutRoot), before, 'master-disabled round leaves state/activity/Git/files untouched')
      runtime.dispose()
      tower.deps.store = store
      tower.appendActivity = realAppend

      const view = await runCleanupView({}, {}, { openTower: async () => tower })
      assert.equal(view.settings.enabled, false)
      assert.equal(view.settings.includeSandboxes, false)
      assert.equal(view.inventory.sandboxes.count, 2)
      assert.deepEqual(view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'sandbox'), [
        { category: 'sandbox', missionId: records.completed.id, path: path.resolve(records.completed.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.autoCleanupDisabled, advisories: [] },
        { category: 'sandbox', missionId: records.active.id, path: path.resolve(records.active.target), action: 'keep', reason: CLEANUP_PLAN_REASONS.surveyNotFinished, advisories: [] },
      ], 'master-disabled precedence outranks category-disabled; safety status reason stays honest')
      const cMasterLeftover = view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'leftover')
      assert.equal(cMasterLeftover.length, 2)
      assert.equal(cMasterLeftover.every((/** @type {any} */ decision) => decision.action === 'keep' && decision.reason === 'state-referenced'), true, 'master off never masks F state-reference danger reasons')
      assert.equal(view.plan.aggregates.byReason['auto-cleanup-disabled'], 1)
      assert.equal(view.plan.aggregates.byReason['category-disabled'], 0)
      assert.equal(view.plan.aggregates.byReason['state-referenced'], 2)
      assert.equal(view.activity.events.length, 0)

      // Explicit manual teardown keeps its own semantics when auto cleanup is off.
      tower.deps.store = store
      tower.appendActivity = realAppend
      const manual = await tower.teardown({ activity: {} })
      assert.equal(manual.ok, true, JSON.stringify(manual))
      assert.ok(manual.sandboxesRemoved.includes(records.completed.id), 'manual teardown still removes terminal survey sandbox')
      assert.equal(fs.existsSync(records.completed.target), false)
      assert.equal(fs.existsSync(records.active.target), true, 'manual teardown keeps an active survey sandbox')
      assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false, 'manual teardown never emits automatic cleanup activity')
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      runtime.dispose()
      tower.deps.store = store
      tower.appendActivity = realAppend
    }
  } finally {
    removeTemp(tempRoot)
  }
})

test('real repo category C physical refusal: one failed sandbox row, no state/self-trigger, later ordinary commit retries and succeeds once', async () => {
  const fixture = await buildSurveyFixture('dsh-tower-sandbox-refusal-', [{ key: 'completed', status: 'completed' }])
  const { tower, checkoutRoot, tempRoot, records } = fixture
  const record = records.completed
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realGit = tower.git.bind(tower)
  let refuse = true
  let removeAttempts = 0
  tower.git = async (cwd, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && cwd === tower.root && args.includes(record.target)) {
      removeAttempts += 1
      if (refuse) throw Object.assign(new Error('fatal: synthetic sandbox removal refusal'), { name: 'GitError', code: 128 })
    }
    return realGit(cwd, args, opts)
  }
  try {
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeAttempts, 1)
    assert.equal(runtime.status(tower).rounds, 1, 'failure writes no state so its hook never queues a rerun')
    assert.equal(clock.pendingCount(), 0, 'failure arms no retry timer')
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(fs.existsSync(record.target), true, 'refused sandbox kept')
    assert.deepEqual(readState(tower), stateBefore, 'failure writes no state fields at all, including no sandboxCleanupError')
    const failedRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(failedRows.length, 1)
    const failedRow = failedRows[0]
    assert.equal(failedRow.category, 'sandbox')
    assert.equal(failedRow.outcome, 'failed')
    assert.equal(failedRow.missionId, record.id)
    assert.equal(path.resolve(failedRow.path), path.resolve(record.target))
    assert.equal(failedRow.reason, 'removal-refused')
    assert.match(failedRow.error, /synthetic sandbox removal refusal/)
    assert.equal(failedRow.branch, undefined)
    assert.equal(failedRow.at, T0 + 250)
    assert.equal(failedRow.text.includes('survey sandbox'), true)

    await clock.advance(10_000)
    assert.equal(removeAttempts, 1, 'no active retry after virtual time passes')
    assert.equal(runtime.status(tower).rounds, 1)

    refuse = false
    await commitOrdinaryState(tower, clock.now())
    assert.equal(runtime.status(tower).pending, true, 'a later ordinary state commit is the normal trigger')
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeAttempts, 2)
    assert.equal(fs.existsSync(record.target), false)
    const stateAfter = readState(tower)
    const mission = stateAfter.missions.find((entry) => entry.id === record.id)
    assert.equal(mission.sandbox, undefined)
    assert.equal(mission.sandboxCleanupError, undefined)
    assert.equal(mission.sandboxRemovedAt, clock.now())
    assert.equal(mission.updatedAt, clock.now())
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id)
    assert.deepEqual(cleanupRows.map((row) => row.outcome), ['failed', 'removed'], 'one truthful failed row for the real failure and one removed row for the later real success')
    assert.equal(cleanupRows[1].category, 'sandbox')
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(registeredWorktreePaths(fixture.repo).includes(path.resolve(record.target)), false)
    assert.ok(checkoutRoot)
  } finally {
    tower.git = realGit
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo category C low-level failure and sibling independence: injected store.exists failure logs only failed sandbox row and reconciles later; a failing sibling does not block a later sandbox', async () => {
  // Part 1: injected low-level store.exists failure after git removed the
  // checkout. No state is written; the next normal trigger reconciles from
  // the missing directory without deleting again.
  let fixture = await buildSurveyFixture('dsh-tower-sandbox-lowlevel-', [{ key: 'completed', status: 'completed', sandboxCleanupError: 'old error kept on failure' }])
  let { tower, repo, checkoutRoot, tempRoot, records } = fixture
  try {
    const record = records.completed
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const store = tower.deps.store
    let injectExistsFailure = true
    const realExists = store.exists.bind(store)
    tower.deps.store = Object.assign({}, store, {
      exists: async (target) => {
        if (injectExistsFailure && path.resolve(target) === path.resolve(record.target)) {
          injectExistsFailure = false
          throw new Error('synthetic low-level exists failure after removal')
        }
        return realExists(target)
      },
    })
    const realGit = tower.git.bind(tower)
    let physicalRemoveCalls = 0
    tower.git = async (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove' && args.includes(record.target)) physicalRemoveCalls += 1
      return realGit(cwd, args, opts)
    }
    try {
      const stateBefore = readState(tower)
      const activityBefore = readActivity(tower)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(physicalRemoveCalls, 1)
      assert.equal(fs.existsSync(record.target), false, 'git worktree remove physically deleted the checkout')
      assert.deepEqual(readState(tower), stateBefore, 'low-level failure after physical deletion writes no state')
      const failedRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
      assert.equal(failedRows.length, 1)
      assert.equal(failedRows[0].category, 'sandbox')
      assert.equal(failedRows[0].outcome, 'failed')
      assert.equal(failedRows[0].reason, 'removal-failed')
      assert.match(failedRows[0].error, /synthetic low-level exists failure/)
      assert.equal(failedRows[0].missionId, record.id)
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))

      await commitOrdinaryState(tower, clock.now())
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(physicalRemoveCalls, 1, 'reconciliation from missing directory never repeats worktree remove')
      const after = readState(tower)
      const mission = after.missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandbox, undefined)
      assert.equal(mission.sandboxCleanupError, undefined)
      assert.equal(mission.sandboxRemovedAt, clock.now())
      const rows = readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id)
      assert.deepEqual(rows.map((row) => row.outcome), ['failed', 'reconciled'])
      assert.equal(rows[1].category, 'sandbox')
      assert.equal(rows[1].at, clock.now())
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.git = realGit
      tower.deps.store = store
      runtime.dispose()
    }
    assert.ok(checkoutRoot)
  } finally {
    removeTemp(tempRoot)
  }

  // Part 2: first sandbox fails once; the second sibling still succeeds in the
  // same round, and the success commit's ordinary queued rerun retries and
  // converges the first. No failure-started timer or concurrent round.
  fixture = await buildSurveyFixture('dsh-tower-sandbox-siblings-', [
    { key: 'first', status: 'completed' },
    { key: 'second', status: 'abandoned' },
  ])
  ;({ tower, repo, checkoutRoot, tempRoot, records } = fixture)
  try {
    const first = records.first
    const second = records.second
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const realGit = tower.git.bind(tower)
    let firstAttempts = 0
    tower.git = async (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove' && cwd === tower.root && args.includes(first.target)) {
        firstAttempts += 1
        if (firstAttempts === 1) throw Object.assign(new Error('fatal: transient synthetic sandbox refusal'), { name: 'GitError', code: 128 })
      }
      return realGit(cwd, args, opts)
    }
    try {
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(firstAttempts, 2, 'failed candidate retried only in the rerun caused by the sibling real state commit')
      assert.equal(fs.existsSync(first.target), false)
      assert.equal(fs.existsSync(second.target), false)
      const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup')
      const firstRows = cleanupRows.filter((row) => row.missionId === first.id)
      assert.deepEqual(firstRows.map((row) => row.outcome), ['failed', 'removed'])
      assert.equal(firstRows.every((row) => row.category === 'sandbox'), true)
      assert.equal(firstRows[0].reason, 'removal-refused')
      const secondRows = cleanupRows.filter((row) => row.missionId === second.id)
      assert.equal(secondRows.length, 1)
      assert.equal(secondRows[0].outcome, 'removed')
      assert.equal(secondRows[0].category, 'sandbox')
      assert.equal(runtime.status(tower).rounds, 3, 'round 1 fails first + succeeds second; queued rerun succeeds first; final empty rerun closes the chain')
      assert.equal(runtime.running, false)
      assert.equal(runtime.again, false)
      assert.equal(clock.pendingCount(), 0)
      const stateAfter = readState(tower)
      for (const record of [first, second]) {
        const mission = stateAfter.missions.find((entry) => entry.id === record.id)
        assert.equal(mission.sandbox, undefined)
        assert.equal(mission.sandboxRemovedAt, T0 + 250)
        assert.equal(mission.sandboxCleanupError, undefined)
      }
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.git = realGit
      runtime.dispose()
    }
    assert.ok(checkoutRoot)
  } finally {
    removeTemp(tempRoot)
  }
})

test('real repo category C stale preview and new reservation: liveness change or reservation before the Git phase keeps without deletion/state/activity; post-removal ownership recheck refuses a reassigned record', async () => {
  // Stale preview: initial shortlist saw no roster row; before the Git phase a
  // new active owner appears in committed state and the observer proves it live.
  let fixture = await buildSurveyFixture('dsh-tower-sandbox-stale-live-', [{ key: 'completed', status: 'completed' }])
  let { tower, repo, checkoutRoot, tempRoot, records } = fixture
  try {
    const record = records.completed
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    let liveNow = false
    let observeCalls = 0
    const observer = async () => {
      observeCalls += 1
      if (!liveNow) return { activity: {}, parentStatus: {}, parentAuthoritative: {} }
      return { activity: { 'agent-late': 'running' }, parentStatus: { 'parent-late': 'ok' }, parentAuthoritative: { 'parent-late': true } }
    }
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, observeLiveness: observer, removal: { attempts: 1, delayMs: 0 } })
    const store = tower.deps.store
    let injected = 0
    let gitLocks = 0
    tower.deps.store = Object.assign({}, store, {
      withGitLock: async (paths, fn, options) => {
        if (options?.tool === 'auto-cleanup' && options?.phase === 'auto-cleanup') {
          gitLocks += 1
          if (injected === 0) {
            injected += 1
            liveNow = true
            const state = readState(tower)
            state.roster = [...(Array.isArray(state.roster) ? state.roster : []), {
              name: 'worker-late', role: 'worker', agentId: 'agent-late', missionId: record.id,
              parentSessionId: 'parent-late', expectedCommonDir: tower.commonDir, state: 'active', lastObservedAt: clock.now(),
            }]
            state.revision += 1
            state.updatedAt = clock.now()
            validateState(state, tower.paths.state)
            fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
          }
        }
        return store.withGitLock(paths, fn, options)
      },
    })
    try {
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(gitLocks, 1, 'shortlist saw an eligible sandbox and revalidated under Git authority once')
      assert.equal(injected, 1)
      assert.ok(observeCalls >= 2, 'liveness was observed again fresh inside the Git phase')
      assert.equal(fs.existsSync(record.target), true, 'a new live owner before mutation prevents deletion')
      assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), true)
      const state = readState(tower)
      const mission = state.missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandbox, record.target)
      assert.equal(mission.sandboxRemovedAt, undefined)
      assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false, 'a stale preview kept by liveness appends no activity')
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.deps.store = store
      runtime.dispose()
    }
    assert.ok(checkoutRoot)
  } finally {
    removeTemp(tempRoot)
  }

  // New reservation before mutation: candidate's recorded sandbox path is the
  // expected path of a closed survey; flipping that mission to planned after
  // the shortlist reserves the path, so fresh revalidation keeps it.
  fixture = await buildSurveyFixture('dsh-tower-sandbox-stale-reserve-', [
    { key: 'reserve', status: 'completed', recordSandbox: false, createWorktree: false },
    { key: 'main', status: 'completed', sandboxPath: (root, _mission, planned) => sandboxPath(root, planned.reserve.id) },
  ])
  ;({ tower, repo, checkoutRoot, tempRoot, records } = fixture)
  try {
    const reserveRecord = records.reserve
    const record = records.main
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const store = tower.deps.store
    let reserved = 0
    tower.deps.store = Object.assign({}, store, {
      withGitLock: async (paths, fn, options) => {
        if (options?.tool === 'auto-cleanup' && options?.phase === 'auto-cleanup' && reserved === 0) {
          reserved += 1
          const state = readState(tower)
          const reserve = state.missions.find((entry) => entry.id === reserveRecord.id)
          reserve.status = 'planned'
          reserve.updatedAt = clock.now()
          state.revision += 1
          state.updatedAt = clock.now()
          validateState(state, tower.paths.state)
          fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
        }
        return store.withGitLock(paths, fn, options)
      },
    })
    try {
      // Resting state: reserve mission is completed, so its expected path is not reserved and C is eligible.
      assert.equal(fs.existsSync(record.target), true)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(reserved, 1)
      assert.equal(fs.existsSync(record.target), true, 'new reservation before mutation prevents sandbox deletion')
      assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), true)
      const mission = readState(tower).missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandbox, record.target)
      assert.equal(mission.sandboxRemovedAt, undefined)
      assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false)
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.deps.store = store
      runtime.dispose()
    }
    assert.ok(checkoutRoot)
  } finally {
    removeTemp(tempRoot)
  }

  // Post-removal state-lock ownership recheck: a competing reassignment while
  // the Git right was held is never overwritten with the old result.
  fixture = await buildSurveyFixture('dsh-tower-sandbox-reassign-', [{ key: 'completed', status: 'completed' }])
  ;({ tower, repo, checkoutRoot, tempRoot, records } = fixture)
  try {
    const record = records.completed
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const realWithStateLock = tower.withStateLock.bind(tower)
    let reassigned = 0
    let revisionBefore
    tower.withStateLock = async (fn, options) => {
      if (reassigned === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'state-lock') {
        reassigned += 1
        const disk = readState(tower)
        revisionBefore = disk.revision
        const mission = disk.missions.find((entry) => entry.id === record.id)
        mission.sandbox = path.join(checkoutRoot, `reassigned-${mission.id}`)
        mission.updatedAt = clock.now()
        disk.revision += 1
        disk.updatedAt = clock.now()
        validateState(disk, tower.paths.state)
        fs.writeFileSync(tower.paths.state, `${JSON.stringify(disk, null, 2)}\n`)
      }
      return realWithStateLock(fn, options)
    }
    try {
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(reassigned, 1)
      assert.equal(fs.existsSync(record.target), false, 'physical deletion authorized for the old owner already ran')
      const after = readState(tower)
      const mission = after.missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandbox, path.join(checkoutRoot, `reassigned-${record.id}`), 'reassigned record kept')
      assert.equal(mission.sandboxRemovedAt, undefined, 'reassigned record not stamped with old result')
      assert.equal(after.revision, revisionBefore + 1, 'only the competing reassignment revision is on disk')
      assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id).length, 0, 'no success event when ownership did not hold at commit time')
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.withStateLock = realWithStateLock
      runtime.dispose()
    }
    assert.ok(checkoutRoot)
  } finally {
    removeTemp(tempRoot)
  }
})

test('real repo category C crash-after-delete: state commit failure leaves no stamp/success; a fresh runtime reconciles missing directory without deleting again', async () => {
  const fixture = await buildSurveyFixture('dsh-tower-sandbox-crash-', [{ key: 'completed', status: 'completed', sandboxCleanupError: 'old stale error' }])
  const { tower, repo, checkoutRoot, tempRoot, records } = fixture
  const record = records.completed
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime1 = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realWrite = tower.writeState.bind(tower)
  let failCommit = true
  let failedCommitAttempts = 0
  tower.writeState = async (state, held) => {
    if (failCommit && Array.isArray(state?.missions) && state.missions.some((entry) => entry.id === record.id && entry.sandboxRemovedAt !== undefined)) {
      failedCommitAttempts += 1
      failCommit = false
      throw Object.assign(new Error('simulated state-io failure after sandbox deletion'), { code: 'state-io-failed' })
    }
    return realWrite(state, held)
  }
  try {
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime1.attach(tower)
    await clock.advance(250)
    await runtime1.drain(tower)
    assert.equal(failedCommitAttempts, 1)
    assert.equal(fs.existsSync(record.target), false, 'the physical sandbox deletion really happened')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(record.target)), false)
    assert.deepEqual(readState(tower), stateBefore, 'state remains the committed pre-deletion authority with old field/error intact')
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 0, 'no success event before a successful state commit')
    assert.equal(runtime1.running, false)
    assert.equal(runtime1.again, false)
    assert.equal(runtime1.status(tower).rounds, 1, 'failed state commit schedules nothing')
    assert.equal(clock.pendingCount(), 0)
    assert.ok(warnings.some((line) => line.includes('state commit failed')), warnings.join('\n'))
    runtime1.dispose()

    // Simulated process restart: a fresh runtime has no in-memory outbox and
    // reconciles the now-missing directory as already removed without calling
    // worktree remove again.
    tower.writeState = realWrite
    const realGit = tower.git.bind(tower)
    let removeCallsAfterRestart = 0
    tower.git = async (cwd, args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'remove') removeCallsAfterRestart += 1
      return realGit(cwd, args, opts)
    }
    const runtime2 = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    try {
      runtime2.attach(tower)
      await clock.advance(250)
      await runtime2.drain(tower)
      assert.equal(removeCallsAfterRestart, 0, 'missing-directory reconciliation never calls worktree removal again')
      const after = readState(tower)
      const mission = after.missions.find((entry) => entry.id === record.id)
      assert.equal(mission.sandbox, undefined)
      assert.equal(mission.sandboxCleanupError, undefined)
      assert.equal(mission.sandboxRemovedAt, T0 + 500, 'reconcile uses the fresh runtime clock')
      assert.equal(mission.updatedAt, T0 + 500)
      assert.equal(after.revision, stateBefore.revision + 1)
      const cleanupRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
      assert.equal(cleanupRows.length, 1, 'exactly one reconciled sandbox event; no duplicate removed row and no double delete')
      assert.equal(cleanupRows[0].category, 'sandbox')
      assert.equal(cleanupRows[0].outcome, 'reconciled')
      assert.equal(cleanupRows[0].missionId, record.id)
      assert.equal(cleanupRows[0].at, T0 + 500)
      assert.equal(cleanupRows[0].branch, undefined)
      assert.equal(runtime2.running, false)
      assert.equal(runtime2.again, false)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 1, 'only the first runtime state commit warning')
    } finally {
      tower.git = realGit
      runtime2.dispose()
    }
    assert.ok(checkoutRoot)
  } finally {
    tower.writeState = realWrite
    runtime1.dispose()
    removeTemp(tempRoot)
  }
})
