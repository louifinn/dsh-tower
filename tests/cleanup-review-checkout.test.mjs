import './helpers/ptc-stub.mjs'
// #410: category D automatic cleanup of still-recorded disposable review
// checkouts for merged missions. Pure decision/ownership/activity/mutation
// proof plus real temporary Git repository + fake-clock runtime integration.
// Run with: node --test tests/cleanup-review-checkout.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createCleanupRuntime } from '../host/cleanup-runtime.js'
import { Tower } from '../host/tower.js'
import { repoConfigPath } from '../host/config.js'
import { validateState } from '../domain/state.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import { cleanupReviewCheckout } from '../app/reviewCheckout.js'
import { runCleanupView } from '../tools/views/cleanup.js'
import {
  CLEANUP_PLAN_ACTIONS,
  CLEANUP_PLAN_ADVISORIES,
  CLEANUP_PLAN_ADVISORY_VALUES,
  CLEANUP_PLAN_CATEGORIES,
  CLEANUP_PLAN_REASONS,
  CLEANUP_PLAN_REASON_VALUES,
  buildCleanupPlan,
  cleanupReviewCheckoutRecordOwnership,
} from '../domain/integration/cleanup-plan.js'
import {
  CLEANUP_ACTIVITY_CATEGORIES,
  buildCleanupActivity,
  cleanupActivityReport,
} from '../domain/integration/cleanup-activity.js'
import { expandReviewCheckoutAliasKeys } from '../domain/integration/cleanup-review-checkout.js'

const T0 = 1_800_000_000_000
const READ = 'a'.repeat(40)
const ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-review-pure', 'checkouts')
const ALIAS_ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-review-pure', 'alias', 'checkouts')
const OUTSIDE = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-review-pure', 'outside')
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

const REVIEW_TARGET = path.join(ROOT, 'M1-review-reviewer-1')

/** @param {Record<string, any>} [overrides] */
function reviewEntry(overrides = {}) {
  return {
    name: 'reviewer-1',
    role: 'reviewer',
    agentId: 'agent-reviewer-1',
    missionId: 'M1',
    parentSessionId: 'tower-agent',
    state: 'inactive',
    reviewCommit: READ,
    reviewCheckout: REVIEW_TARGET,
    ...overrides,
  }
}

/** @param {Record<string, any>} [overrides] */
function mergedMission(overrides = {}) {
  return { id: 'M1', kind: 'build', title: 'M1', status: 'merged', updatedAt: 1, ...overrides }
}

/** @param {Record<string, any>} [overrides] */
function directoryObservation(canonicalPath = REVIEW_TARGET, overrides = {}) {
  return { location: { state: 'directory', canonicalPath }, ...overrides }
}

/** @param {Record<string, any>} [overrides] */
function missingObservation(expectedCanonicalPath = REVIEW_TARGET) {
  return { location: { state: 'missing', expectedCanonicalPath } }
}

/**
 * Build a pure D-focused plan snapshot. Missions have no worktree/sandbox
 * records unless explicitly supplied so D rows are the only mission rows in
 * the ordinary cases; explicit roster/observations support collisions.
 * @param {Record<string, any>} [input]
 */
function dPlan(input = {}) {
  const target = input.target ?? REVIEW_TARGET
  const entry = reviewEntry({ reviewCheckout: target, ...(input.entry ?? {}) })
  const roster = input.roster ?? [entry]
  const missions = input.missions ?? (input.mission === null ? [] : [mergedMission({ ...(input.mission ?? {}) })])
  const root = input.root ?? ROOT
  const canonicalRoot = input.canonicalRoot === undefined ? (input.root === ALIAS_ROOT ? ROOT : root) : input.canonicalRoot
  const observations = input.reviewObservations !== undefined
    ? input.reviewObservations
    : roster.length === 1 && typeof roster[0]?.reviewCheckout === 'string'
      ? { [roster[0].name]: directoryObservation(input.canonicalTarget ?? target) }
      : {}
  const registered = input.registered !== undefined
    ? input.registered
    : {
        available: true,
        reason: null,
        entries: [{
          path: input.canonicalTarget ?? target,
          canonicalPath: input.canonicalTarget ?? target,
          branch: null,
          head: null,
        }],
      }
  return buildCleanupPlan({
    state: { missions, roster },
    settings: input.settings ?? CODE_DEFAULTS,
    root,
    canonicalRoot,
    reservedKeys: input.reservedKeys ?? [],
    observations: {
      ...(input.cancelled ? { cancelled: true } : {}),
      registered,
      missions: input.worktreeObservations ?? {},
      sandboxes: input.sandboxObservations ?? {},
      reviewCheckouts: observations,
    },
  })
}

/** @param {any} result */
function dRows(result) {
  return result.decisions.filter((/** @type {any} */ decision) => decision.category === 'review-checkout')
}

/** @param {any} [input] */
function planAggregates(decisions = []) {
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

/** @param {Record<string, any>} [overrides] */
function ownershipCase(overrides = {}) {
  const target = overrides.target ?? REVIEW_TARGET
  const state = overrides.state ?? { missions: [mergedMission()], roster: [reviewEntry({ reviewCheckout: target })] }
  return cleanupReviewCheckoutRecordOwnership({
    state,
    missionId: 'M1',
    rosterName: 'reviewer-1',
    expectedPath: target,
    targetKey: keyOf(overrides.canonicalTarget ?? target),
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    ...overrides,
  })
}

test('category D pure decision table: merged eligibility plus #412 abandoned opt-in, inactive/reservation safety, ownership/root, registration and disabled precedence', () => {
  /** @type {Array<{ name: string, input: Record<string, any>, expected: any[] }>} */
  const cases = []
  const add = (name, input, expected) => cases.push({ name, input, expected })
  const done = {
    category: 'review-checkout',
    missionId: 'M1',
    path: path.resolve(REVIEW_TARGET),
    action: 'remove',
    reason: CLEANUP_PLAN_REASONS.eligible,
    advisories: [],
  }
  const keep = (reason, overrides = {}) => ({ ...done, action: 'keep', reason, ...overrides })
  const reconcile = (overrides = {}) => ({ ...done, action: 'reconcile', reason: CLEANUP_PLAN_REASONS.eligible, ...overrides })

  // --- eligible merged non-active disposable review checkouts ---------------
  add('merged inactive roster row with registered live directory => remove eligible', {}, [done])
  add('dirty/detached facts never block: extra dirty cleanliness fact is ignored', {
    reviewObservations: { 'reviewer-1': directoryObservation(REVIEW_TARGET, { clean: { state: 'dirty' } }) },
  }, [done])
  add('detached checkout with branch:null and dirty residue still removable', {
    registered: { available: true, reason: null, entries: [{ path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null }] },
  }, [done])
  add('proven missing checkout directory => reconcile eligible', {
    reviewObservations: { 'reviewer-1': missingObservation() },
  }, [reconcile()])
  for (const state of ['retired', 'failed', 'interrupted', 'missing', 'stale', 'inactive']) {
    add(`known inactive roster state ${state} is eligible`, { entry: { state } }, [done])
  }
  add('only includeReviewCheckouts gates D: includeSandboxes/includeLeftovers false leave D eligible', {
    settings: { ...CODE_DEFAULTS, includeSandboxes: false, includeLeftovers: false },
  }, [done])
  add('includeAbandoned true never blocks merged eligible D', {
    settings: { ...CODE_DEFAULTS, includeAbandoned: true },
  }, [done])

  // --- mission status: merged always; abandoned only with explicit opt-in ---
  for (const status of ['planned', 'active', 'completed', 'blocked', 'paused']) {
    add(`mission status ${status} is never authorized => status-not-merged`, {
      mission: { status },
    }, [keep(CLEANUP_PLAN_REASONS.statusNotMerged)])
  }
  add('abandoned mission default includeAbandoned:false => status-not-merged', {
    mission: { status: 'abandoned', abandonedAt: T0 },
  }, [keep(CLEANUP_PLAN_REASONS.statusNotMerged)])
  add('abandoned mission includeAbandoned:true with no non-terminal roster row => remove eligible (#412)', {
    mission: { status: 'abandoned', abandonedAt: T0 },
    settings: { ...CODE_DEFAULTS, includeAbandoned: true },
  }, [done])
  add('missing/unlinked mission owner => ownership-unclear', { entry: { missionId: 'M999' } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { missionId: 'M999' })])
  add('roster row with no missionId => ownership-unclear', { entry: { missionId: '' } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { missionId: '' })])
  add('duplicate mission id cannot prove unique ownership => ownership-unclear', {
    missions: [mergedMission(), mergedMission()],
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])

  // --- entry roster state: active / reserved / unknown ----------------------
  add('active review entry => review-checkout-active, never removed', { entry: { state: 'active' } }, [keep(CLEANUP_PLAN_REASONS.reviewCheckoutActive)])
  add('reserved in-flight spawn row => active-reservation, never removed', { entry: { state: 'reserved' } }, [keep(CLEANUP_PLAN_REASONS.activeReservation)])
  add('unknown roster state cannot prove reviewer finished => ownership-unclear', { entry: { state: 'running' } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])
  add('missing roster state => ownership-unclear', { entry: { state: undefined } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])

  // --- record shape, reservations, canonical root and target placement -----
  add('malformed numeric reviewCheckout => path:null ownership-unclear', { entry: { reviewCheckout: 42 } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: null })])
  add('malformed false reviewCheckout => path:null ownership-unclear', { entry: { reviewCheckout: false } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: null })])
  add('relative reviewCheckout is malformed => ownership-unclear', { entry: { reviewCheckout: 'relative-review' } }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: 'relative-review' })])
  add('empty reviewCheckout is not a recorded candidate => no D row', { entry: { reviewCheckout: '' } }, [])
  add('null reviewCheckout is not a recorded candidate => no D row', { entry: { reviewCheckout: null } }, [])
  add('recorded path reserved for an in-flight provision => active-reservation', {
    reservedKeys: [keyOf(REVIEW_TARGET)],
  }, [keep(CLEANUP_PLAN_REASONS.activeReservation)])
  add('canonical real target reserved via aliased root => active-reservation', {
    target: path.join(ALIAS_ROOT, 'M1-review-reviewer-1'),
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    canonicalTarget: REVIEW_TARGET,
    reservedKeys: [keyOf(REVIEW_TARGET)],
  }, [keep(CLEANUP_PLAN_REASONS.activeReservation, { path: path.resolve(path.join(ALIAS_ROOT, 'M1-review-reviewer-1')) })])
  add('canonical root unavailable => root-unavailable', { canonicalRoot: null }, [keep(CLEANUP_PLAN_REASONS.rootUnavailable)])
  add('canonical target outside effective root => path-outside-root', {
    reviewObservations: { 'reviewer-1': directoryObservation(path.join(OUTSIDE, 'review-M1')) },
  }, [keep(CLEANUP_PLAN_REASONS.pathOutsideRoot)])
  add('missing directory expected canonical location outside root => path-outside-root', {
    reviewObservations: { 'reviewer-1': missingObservation(path.join(OUTSIDE, 'review-M1')) },
  }, [keep(CLEANUP_PLAN_REASONS.pathOutsideRoot)])
  add('location observation absent/unreadable => directory-unavailable', { reviewObservations: {} }, [keep(CLEANUP_PLAN_REASONS.directoryUnavailable)])
  add('location explicitly unavailable => directory-unavailable', {
    reviewObservations: { 'reviewer-1': { location: { state: 'unavailable' } } },
  }, [keep(CLEANUP_PLAN_REASONS.directoryUnavailable)])
  add('symlink/junction redirect at recorded checkout => ownership-unclear', {
    reviewObservations: { 'reviewer-1': { location: { state: 'symlink' } } },
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])
  add('existing path is not a review-checkout directory => ownership-unclear', {
    reviewObservations: { 'reviewer-1': { location: { state: 'other' } } },
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])
  add('directory observation lacks canonical real path => directory-unavailable', {
    reviewObservations: { 'reviewer-1': { location: { state: 'directory' } } },
  }, [keep(CLEANUP_PLAN_REASONS.directoryUnavailable)])
  add('missing observation lacks expected canonical path => directory-unavailable', {
    reviewObservations: { 'reviewer-1': { location: { state: 'missing' } } },
  }, [keep(CLEANUP_PLAN_REASONS.directoryUnavailable)])
  add('cancelled observation keeps every D row cancelled without advisories', { cancelled: true }, [keep(CLEANUP_PLAN_REASONS.cancelled)])

  // --- ownership collisions from state claims and canonical targets --------
  add('recorded path also claimed by another roster review checkout => ownership-unclear', {
    roster: [reviewEntry(), reviewEntry({ name: 'reviewer-2', agentId: 'agent-reviewer-2' })],
    reviewObservations: {},
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear), keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { missionId: 'M1' })])
  add('recorded path also claimed by a live worktree record => ownership-unclear', {
    missions: [mergedMission(), mergedMission({ id: 'M2', worktree: { path: REVIEW_TARGET, branch: 'tower/m2' } })],
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])
  add('recorded path also claimed by a sandbox record => ownership-unclear', {
    missions: [mergedMission(), { id: 'M2', kind: 'survey', title: 'S2', status: 'completed', updatedAt: 1, sandbox: REVIEW_TARGET }],
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])
  add('canonical real target collides with another live worktree canonical target => ownership-unclear', {
    target: path.join(ALIAS_ROOT, 'M1-review-reviewer-1'),
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    canonicalTarget: REVIEW_TARGET,
    missions: [mergedMission(), mergedMission({ id: 'M2', worktree: { path: REVIEW_TARGET, branch: 'tower/m2' } })],
    worktreeObservations: { M2: { location: { state: 'directory', canonicalPath: REVIEW_TARGET } } },
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: path.resolve(path.join(ALIAS_ROOT, 'M1-review-reviewer-1')) })])
  add('canonical real target collides with a survey sandbox canonical target => ownership-unclear', {
    target: path.join(ALIAS_ROOT, 'M1-review-reviewer-1'),
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    canonicalTarget: REVIEW_TARGET,
    missions: [mergedMission(), { id: 'M2', kind: 'survey', title: 'S2', status: 'completed', updatedAt: 1, sandbox: REVIEW_TARGET }],
    sandboxObservations: { M2: { location: { state: 'directory', canonicalPath: REVIEW_TARGET }, liveness: { state: 'gone' } } },
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: path.resolve(path.join(ALIAS_ROOT, 'M1-review-reviewer-1')) })])
  const reviewAliasA = path.join(ALIAS_ROOT, 'review-a')
  const reviewAliasB = path.join(ALIAS_ROOT, 'review-b')
  add('two roster rows with alias spellings resolving to one canonical target both keep ownership-unclear', {
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    roster: [
      reviewEntry({ name: 'reviewer-a', agentId: 'agent-reviewer-a', reviewCheckout: reviewAliasA }),
      reviewEntry({ name: 'reviewer-b', agentId: 'agent-reviewer-b', reviewCheckout: reviewAliasB }),
    ],
    reviewObservations: {
      'reviewer-a': directoryObservation(REVIEW_TARGET),
      'reviewer-b': directoryObservation(REVIEW_TARGET),
    },
    registered: { available: true, reason: null, entries: [{ path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null }] },
  }, [
    keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: path.resolve(reviewAliasA) }),
    keep(CLEANUP_PLAN_REASONS.ownershipUnclear, { path: path.resolve(reviewAliasB) }),
  ])

  // --- Git registration facts ------------------------------------------------
  for (const reason of ['git-unavailable', 'git-timeout', 'cancelled', 'worktree-list-failed']) {
    add(`live directory registration unavailable (${reason}) => keep ${reason}`, {
      registered: { available: false, reason, entries: [] },
    }, [keep(reason)])
    add(`missing directory registration unavailable (${reason}) => keep ${reason}`, {
      reviewObservations: { 'reviewer-1': missingObservation() },
      registered: { available: false, reason, entries: [] },
    }, [keep(reason)])
  }
  add('existing directory is not Git-registered at its canonical target => not-registered', {
    registered: { available: true, reason: null, entries: [] },
  }, [keep(CLEANUP_PLAN_REASONS.notRegistered)])
  add('registration entry for a different target => not-registered', {
    registered: { available: true, reason: null, entries: [{ path: path.join(ROOT, 'other-review'), canonicalPath: path.join(ROOT, 'other-review'), branch: null, head: null }] },
  }, [keep(CLEANUP_PLAN_REASONS.notRegistered)])
  add('duplicate registration entries for the same canonical target => ownership-unclear', {
    registered: {
      available: true,
      reason: null,
      entries: [
        { path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null },
        { path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null },
      ],
    },
  }, [keep(CLEANUP_PLAN_REASONS.ownershipUnclear)])

  // --- switches and disabled precedence -------------------------------------
  add('effective enabled:false on otherwise eligible D directory => auto-cleanup-disabled', {
    settings: { ...CODE_DEFAULTS, enabled: false },
  }, [keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)])
  add('effective enabled:false on otherwise eligible D reconcile => auto-cleanup-disabled', {
    settings: { ...CODE_DEFAULTS, enabled: false },
    reviewObservations: { 'reviewer-1': missingObservation() },
  }, [keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)])
  add('includeReviewCheckouts:false while enabled => category-disabled keep', {
    settings: { ...CODE_DEFAULTS, includeReviewCheckouts: false },
  }, [keep(CLEANUP_PLAN_REASONS.categoryDisabled)])
  add('includeReviewCheckouts:false on D reconcile => category-disabled keep', {
    settings: { ...CODE_DEFAULTS, includeReviewCheckouts: false },
    reviewObservations: { 'reviewer-1': missingObservation() },
  }, [keep(CLEANUP_PLAN_REASONS.categoryDisabled)])
  add('enabled:false outranks includeReviewCheckouts:false => auto-cleanup-disabled only', {
    settings: { ...CODE_DEFAULTS, enabled: false, includeReviewCheckouts: false },
  }, [keep(CLEANUP_PLAN_REASONS.autoCleanupDisabled)])
  add('category switch off never masks active safety reason', {
    settings: { ...CODE_DEFAULTS, includeReviewCheckouts: false },
    entry: { state: 'active' },
  }, [keep(CLEANUP_PLAN_REASONS.reviewCheckoutActive)])
  add('master off never masks reserved safety reason', {
    settings: { ...CODE_DEFAULTS, enabled: false, includeReviewCheckouts: false },
    entry: { state: 'reserved' },
  }, [keep(CLEANUP_PLAN_REASONS.activeReservation)])
  add('master off never masks path-outside-root', {
    settings: { ...CODE_DEFAULTS, enabled: false },
    reviewObservations: { 'reviewer-1': directoryObservation(path.join(OUTSIDE, 'review-M1')) },
  }, [keep(CLEANUP_PLAN_REASONS.pathOutsideRoot)])
  add('category off never masks ownership-unclear', {
    settings: { ...CODE_DEFAULTS, includeReviewCheckouts: false },
    target: path.join(ALIAS_ROOT, 'M1-review-reviewer-1'),
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    canonicalTarget: REVIEW_TARGET,
    reservedKeys: [keyOf(REVIEW_TARGET)],
  }, [keep(CLEANUP_PLAN_REASONS.activeReservation, { path: path.resolve(path.join(ALIAS_ROOT, 'M1-review-reviewer-1')) })])
  add('master off never masks not-registered', {
    settings: { ...CODE_DEFAULTS, enabled: false },
    registered: { available: true, reason: null, entries: [] },
  }, [keep(CLEANUP_PLAN_REASONS.notRegistered)])
  add('master off never masks git-unavailable', {
    settings: { ...CODE_DEFAULTS, enabled: false },
    registered: { available: false, reason: 'git-unavailable', entries: [] },
  }, [keep(CLEANUP_PLAN_REASONS.gitUnavailable)])

  for (const entry of cases) {
    const result = dPlan(entry.input)
    assert.deepEqual(dRows(result), entry.expected, entry.name)
    assert.deepEqual(result.aggregates, planAggregates(result.decisions), `${entry.name}: aggregates`)
  }
  assert.ok(cases.length >= 70, `D decision table must stay broad (${cases.length} cases)`)
})

test('category D pure aggregates mix independently with A/B/C rows and count by category/action/reason', () => {
  const result = dPlan({
    missions: [
      mergedMission({ worktree: { path: path.join(ROOT, 'M1-worktree'), branch: 'tower/m1', baseCommit: READ } }),
      { id: 'M2', kind: 'survey', title: 'Survey', status: 'completed', updatedAt: 1, sandbox: path.join(ROOT, 'M2-sandbox') },
    ],
    roster: [reviewEntry({ name: 'reviewer-1', reviewCheckout: REVIEW_TARGET })],
    reviewObservations: { 'reviewer-1': directoryObservation(REVIEW_TARGET) },
    worktreeObservations: { M1: { location: { state: 'directory', canonicalPath: path.join(ROOT, 'M1-worktree') } } },
    sandboxObservations: { M2: { location: { state: 'directory', canonicalPath: path.join(ROOT, 'M2-sandbox') }, liveness: { state: 'gone' } } },
    registered: {
      available: true,
      reason: null,
      entries: [{ path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null }],
    },
  })
  assert.deepEqual(result.decisions.map((/** @type {any} */ decision) => decision.category), ['worktree', 'sandbox', 'review-checkout'])
  assert.deepEqual(result.aggregates.byCategory, { worktree: 1, sandbox: 1, 'review-checkout': 1, leftover: 0 })
  assert.deepEqual(result.aggregates.byAction, { remove: 1, reconcile: 0, keep: 2 })
  assert.equal(result.aggregates.byReason['not-registered'], 2, 'A/B and C rows keep their existing registration reasons')
  assert.equal(result.aggregates.byReason.eligible, 1)
  assert.equal(result.aggregates.byReason['category-disabled'], 0)
  assert.equal(result.aggregates.byReason['review-checkout-active'], 0)
  assert.equal(result.aggregates.byReason['active-reservation'], 0)
  assert.equal(result.aggregates.byAdvisory['landed-unrecorded'], 0)
  assert.deepEqual(result.aggregates, planAggregates(result.decisions))

  // Three D-only rows: remove + reconcile + active keep.
  const targetA = path.join(ROOT, 'review-ok')
  const targetActive = path.join(ROOT, 'review-active')
  const targetMissing = path.join(ROOT, 'review-missing')
  const dOnly = dPlan({
    roster: [
      reviewEntry({ name: 'reviewer-ok', agentId: 'agent-ok', reviewCheckout: targetA }),
      reviewEntry({ name: 'reviewer-active', agentId: 'agent-active', state: 'active', reviewCheckout: targetActive }),
      reviewEntry({ name: 'reviewer-missing', agentId: 'agent-missing', reviewCheckout: targetMissing }),
    ],
    reviewObservations: {
      'reviewer-ok': directoryObservation(targetA),
      'reviewer-active': directoryObservation(targetActive),
      'reviewer-missing': missingObservation(targetMissing),
    },
    registered: {
      available: true,
      reason: null,
      entries: [{ path: targetA, canonicalPath: targetA, branch: null, head: READ }],
    },
  })
  assert.deepEqual(dOnly.aggregates.byCategory, { worktree: 0, sandbox: 0, 'review-checkout': 3, leftover: 0 })
  assert.deepEqual(dOnly.aggregates.byAction, { remove: 1, reconcile: 1, keep: 1 })
  assert.equal(dOnly.aggregates.total, 3)
  assert.equal(dOnly.aggregates.byReason.eligible, 2)
  assert.equal(dOnly.aggregates.byReason['review-checkout-active'], 1)
  assert.equal(dOnly.aggregates.byReason['active-reservation'], 0)
  assert.deepEqual(dOnly.aggregates, planAggregates(dOnly.decisions))
})

test('category D pure state-lock ownership recheck: owning inactive merged row passes; active/reserved/reassigned/claim conflicts refuse', () => {
  const ok = ownershipCase()
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.index, 0)
    assert.equal(ok.entry.name, 'reviewer-1')
    assert.equal(ok.mission.id, 'M1')
  }
  for (const state of ['retired', 'failed', 'interrupted', 'missing', 'stale', 'inactive']) {
    assert.equal(ownershipCase({ state: { missions: [mergedMission()], roster: [reviewEntry({ state })] } }).ok, true, state)
  }
  const baseEntry = reviewEntry()
  const expectReason = (overrides, reason, label) => {
    const result = ownershipCase(overrides)
    assert.equal(result.ok, false, label)
    if (!result.ok) assert.equal(result.reason, reason, label)
  }
  expectReason({ state: { missions: [mergedMission()], roster: [reviewEntry({ state: 'active' })] } }, CLEANUP_PLAN_REASONS.reviewCheckoutActive, 'active row refuses')
  expectReason({ state: { missions: [mergedMission()], roster: [reviewEntry({ state: 'reserved' })] } }, CLEANUP_PLAN_REASONS.activeReservation, 'reserved row refuses')
  expectReason({ state: { missions: [mergedMission()], roster: [reviewEntry({ state: 'unknown' })] } }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'unknown row state refuses')
  expectReason({ state: { missions: [mergedMission({ status: 'abandoned', abandonedAt: T0 })], roster: [baseEntry] } }, CLEANUP_PLAN_REASONS.statusNotMerged, 'mission no longer merged refuses')
  expectReason({ state: { missions: [], roster: [baseEntry] } }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'mission vanished refuses')
  expectReason({ state: { missions: [mergedMission()], roster: [reviewEntry({ reviewCheckout: path.join(ROOT, 'new-review') })] } }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'changed recorded path refuses')
  expectReason({ state: { missions: [mergedMission()], roster: [reviewEntry({ missionId: 'M2' })] } }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'row moved to another mission refuses')
  expectReason({ state: { missions: [mergedMission()], roster: [reviewEntry({ name: 'other-reviewer' })] } }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'different owning row refuses')
  expectReason({ state: { missions: [mergedMission()], roster: [] } }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'already-cleared row refuses')
  expectReason({ reservedKeys: [keyOf(REVIEW_TARGET)] }, CLEANUP_PLAN_REASONS.activeReservation, 'recorded path reservation refuses')
  expectReason({ reservedKeys: [keyOf(path.join(ROOT, 'canonical-other'))], canonicalTarget: path.join(ROOT, 'canonical-other') }, CLEANUP_PLAN_REASONS.activeReservation, 'canonical target reservation refuses')
  expectReason({ canonicalRoot: null }, CLEANUP_PLAN_REASONS.rootUnavailable, 'missing canonical root refuses')
  expectReason({ missionId: '' }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'missing mission id refuses')
  expectReason({ rosterName: '' }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'missing roster name refuses')
  expectReason({ expectedPath: '' }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'missing expected path refuses')
  expectReason({
    state: {
      missions: [mergedMission()],
      roster: [baseEntry, reviewEntry({ name: 'reviewer-2', agentId: 'agent-reviewer-2', state: 'active' })],
    },
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'other roster claim on recorded path refuses')
  expectReason({
    state: {
      missions: [mergedMission(), mergedMission({ id: 'M2', worktree: { path: path.join(ROOT, 'canonical-other'), branch: 'tower/m2' } })],
      roster: [baseEntry],
    },
    canonicalTarget: path.join(ROOT, 'canonical-other'),
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'other worktree claim on canonical target refuses')
  expectReason({
    state: {
      missions: [mergedMission(), mergedMission({ id: 'M2', sandbox: undefined, worktree: undefined })],
      roster: [baseEntry, reviewEntry({ name: 'reviewer-2', agentId: 'agent-reviewer-2', missionId: 'M2', reviewCheckout: path.join(ROOT, 'canonical-other') })],
    },
    canonicalTarget: path.join(ROOT, 'canonical-other'),
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'other review row claim on canonical target refuses')
  // The canonical target can differ from the recorded alias spelling while the
  // same row still owns both: no other claim exists on either key.
  const aliasRecorded = path.join(ALIAS_ROOT, 'M1-review-reviewer-1')
  const aliasOk = ownershipCase({
    target: aliasRecorded,
    canonicalTarget: REVIEW_TARGET,
    state: { missions: [mergedMission()], roster: [reviewEntry({ reviewCheckout: aliasRecorded })] },
  })
  assert.equal(aliasOk.ok, true, 'recorded alias with own canonical target still owned by the same row')
})

test('R456 F342-1 pure alias claims: canonical recorded row vs alias reserved claimant/provision reservation refuses; root pair expansion covers worktree, sandbox and review claims plus extra normalized third-alias keys', () => {
  const aliasTarget = path.join(ALIAS_ROOT, 'M1-review-reviewer-1')
  const aliasKeys = expandReviewCheckoutAliasKeys(keyOf(aliasTarget), ALIAS_ROOT, ROOT)
  assert.equal(aliasKeys.has(keyOf(aliasTarget)), true, 'alias spelling itself is retained')
  assert.equal(aliasKeys.has(keyOf(REVIEW_TARGET)), true, 'alias spelling expands to the canonical real spelling')
  const outsideKeys = expandReviewCheckoutAliasKeys(keyOf(path.join(OUTSIDE, 'M1-review-reviewer-1')), ALIAS_ROOT, ROOT)
  assert.equal(outsideKeys.has(keyOf(REVIEW_TARGET)), false, 'an outside-root path is never rewritten into the canonical root')
  const configuredKeys = expandReviewCheckoutAliasKeys(keyOf(REVIEW_TARGET), ALIAS_ROOT, ROOT)
  assert.equal(configuredKeys.has(keyOf(aliasTarget)), true, 'configured-root spelling expands from the canonical spelling too')

  const expectConflict = (overrides, reason, label) => {
    const result = ownershipCase(overrides)
    assert.equal(result.ok, false, label)
    if (!result.ok) assert.equal(result.reason, reason, label)
  }
  // Original row recorded canonical R/M1; new reserved claimant recorded
  // configured alias A/M1 after physical deletion and before the state lock.
  expectConflict({
    state: {
      missions: [mergedMission()],
      roster: [
        reviewEntry({ reviewCheckout: REVIEW_TARGET }),
        reviewEntry({ name: 'late-alias-claimant', agentId: 'agent-late-alias', state: 'reserved', reviewCheckout: aliasTarget }),
      ],
    },
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'canonical recorded row vs reserved alias claimant refuses ownership')
  // Provision reservation key recorded under the alias spelling while the
  // original row is canonical: must keep as active-reservation, never clear.
  const reservedAlias = ownershipCase({
    state: { missions: [mergedMission()], roster: [reviewEntry({ reviewCheckout: REVIEW_TARGET })] },
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [keyOf(aliasTarget)],
  })
  assert.equal(reservedAlias.ok, false)
  if (!reservedAlias.ok) assert.equal(reservedAlias.reason, CLEANUP_PLAN_REASONS.activeReservation, 'alias provision reservation refuses as active-reservation')
  // Reverse spelling: original row recorded alias A/M1, new reserved claimant canonical R/M1.
  expectConflict({
    target: aliasTarget,
    canonicalTarget: REVIEW_TARGET,
    state: {
      missions: [mergedMission()],
      roster: [
        reviewEntry({ reviewCheckout: aliasTarget }),
        reviewEntry({ name: 'late-canonical-claimant', agentId: 'agent-late-canonical', state: 'reserved', reviewCheckout: REVIEW_TARGET }),
      ],
    },
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'alias recorded row vs canonical reserved claimant refuses ownership')
  // Any other kind of state claim recorded with the alias spelling is caught.
  expectConflict({
    state: {
      missions: [mergedMission(), mergedMission({ id: 'M2', worktree: { path: aliasTarget, branch: 'tower/m2' } })],
      roster: [reviewEntry({ reviewCheckout: REVIEW_TARGET })],
    },
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'alias worktree claim conflicts with canonical recorded review checkout')
  expectConflict({
    state: {
      missions: [mergedMission(), { id: 'M2', kind: 'survey', title: 'S2', status: 'completed', updatedAt: 1, sandbox: aliasTarget }],
      roster: [reviewEntry({ reviewCheckout: REVIEW_TARGET })],
    },
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'alias sandbox claim conflicts with canonical recorded review checkout')
  // Third alias B/M1 does not lie under either configured root A or canonical
  // root R; the runtime seam supplies its normalized canonical key R/M1.
  const thirdAliasTarget = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-review-pure', 'third-alias', 'checkouts', 'M1-review-reviewer-1')
  expectConflict({
    state: {
      missions: [mergedMission()],
      roster: [
        reviewEntry({ reviewCheckout: REVIEW_TARGET }),
        reviewEntry({ name: 'late-third-alias-claimant', agentId: 'agent-late-third', state: 'reserved', reviewCheckout: thirdAliasTarget }),
      ],
    },
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    extraClaimKeys: [{ owner: 'review:1', key: keyOf(REVIEW_TARGET) }],
  }, CLEANUP_PLAN_REASONS.ownershipUnclear, 'extra normalized canonical claim key catches an unsupported third alias spelling')
})

test('cleanup activity report supports review-checkout removed/reconciled/failed rows over the bounded window only', () => {
  const removed = buildCleanupActivity({ at: T0, text: 'removed review checkout', category: 'review-checkout', missionId: 'M1', path: REVIEW_TARGET, outcome: 'removed' })
  assert.equal(removed.category, 'review-checkout')
  assert.equal(removed.outcome, 'removed')
  assert.equal(Object.hasOwn(removed, 'reason'), false)
  assert.equal(Object.hasOwn(removed, 'branch'), false)
  const reconciled = buildCleanupActivity({ at: T0 + 1, text: 'reconciled review checkout', category: 'review-checkout', missionId: 'M2', path: path.join(ROOT, 'review-2'), outcome: 'reconciled' })
  const failed = buildCleanupActivity({ at: T0 + 2, text: 'failed review checkout', category: 'review-checkout', missionId: 'M3', path: path.join(ROOT, 'review-3'), outcome: 'failed', reason: 'removal-refused', error: 'synthetic refusal' })
  const rows = [
    buildCleanupActivity({ at: T0 - 1, text: 'worktree removed', category: 'worktree', missionId: 'M0', outcome: 'removed' }),
    removed,
    reconciled,
    failed,
  ]
  const report = cleanupActivityReport(rows, { limit: 3 })
  assert.equal(report.truncated, true)
  assert.equal(report.inspected, 4)
  assert.deepEqual(report.events.map((/** @type {any} */ event) => [event.category, event.outcome]), [
    ['review-checkout', 'removed'],
    ['review-checkout', 'reconciled'],
    ['review-checkout', 'failed'],
  ])
  assert.deepEqual(report.totals, { removed: 1, reconciled: 1, failed: 1 })
  assert.deepEqual(report.branches, { deleted: 0, retained: 0 })
  assert.deepEqual(report.byCategory['review-checkout'], { removed: 1, reconciled: 1, failed: 1 })
  assert.deepEqual(report.byCategory.worktree, { removed: 0, reconciled: 0, failed: 0 })
  assert.deepEqual(Object.keys(report.byCategory).sort(), [...CLEANUP_ACTIVITY_CATEGORIES].sort())
  assert.equal(report.events[2].reason, 'removal-refused')
  assert.equal(report.events[2].error, 'synthetic refusal')
})

/**
 * Load a mutated copy of the pure D rules module wired into a data-URL copy of
 * the combined plan, without touching the worktree.
 */
async function loadMutatedPlan(mutate) {
  const dUrl = new URL('../domain/integration/cleanup-review-checkout.js', import.meta.url)
  const dSource = fs.readFileSync(dUrl, 'utf8')
  const dMutated = mutate(dSource).replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, dUrl).href}'`)
  assert.notEqual(dMutated, dSource, 'mutation must change the pure D rules source')
  const dModuleUrl = `data:text/javascript;base64,${Buffer.from(dMutated, 'utf8').toString('base64')}`
  const planUrl = new URL('../domain/integration/cleanup-plan.js', import.meta.url)
  const planSource = fs.readFileSync(planUrl, 'utf8')
  const dSpecifier = "from './cleanup-review-checkout.js'"
  assert.equal(planSource.split(dSpecifier).length - 1, 1, 'the combined plan imports the D rules exactly once')
  const planMutated = planSource
    .replace(dSpecifier, `from '${dModuleUrl}'`)
    .replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, planUrl).href}'`)
  return import(`data:text/javascript;base64,${Buffer.from(planMutated, 'utf8').toString('base64')}`)
}

test('mutation proof: removing the D master enabled guard or the includeReviewCheckouts guard turns a protected review checkout executable and fails the named expectations', async () => {
  const disabledInput = { settings: { ...CODE_DEFAULTS, enabled: false } }
  const baselineDisabled = dPlan(disabledInput)
  assert.equal(dRows(baselineDisabled)[0].action, 'keep')
  assert.equal(dRows(baselineDisabled)[0].reason, CLEANUP_PLAN_REASONS.autoCleanupDisabled)
  const mutantDisabled = await loadMutatedPlan((source) => {
    const guard = '      if (settings.enabled === false) return keep(reasons.autoCleanupDisabled)'
    assert.equal(source.split(guard).length - 1, 1, 'the master enabled guard is a single load-bearing line')
    return source.replace(guard, '      if (false) return keep(reasons.autoCleanupDisabled)')
  })
  const mutatedDisabled = mutantDisabled.buildCleanupPlan({
    state: { missions: [mergedMission()], roster: [reviewEntry({ reviewCheckout: REVIEW_TARGET })] },
    settings: { ...CODE_DEFAULTS, enabled: false },
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: {
      registered: { available: true, reason: null, entries: [{ path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null }] },
      reviewCheckouts: { 'reviewer-1': directoryObservation(REVIEW_TARGET) },
    },
  })
  let disabledCaught = false
  try {
    assert.equal(dRows(mutatedDisabled)[0].reason, CLEANUP_PLAN_REASONS.autoCleanupDisabled, 'auto-cleanup-disabled guard expectation')
  } catch {
    disabledCaught = true
  }
  assert.equal(disabledCaught, true, 'removing the master enabled guard fails the named auto-cleanup-disabled expectation')
  assert.equal(dRows(mutatedDisabled)[0].action, 'remove', 'mutant authorizes deletion while the master automatic-cleanup switch is off')
  assert.equal(dRows(mutatedDisabled)[0].reason, 'eligible')

  const categoryInput = { settings: { ...CODE_DEFAULTS, includeReviewCheckouts: false } }
  const baselineCategory = dPlan(categoryInput)
  assert.equal(dRows(baselineCategory)[0].action, 'keep')
  assert.equal(dRows(baselineCategory)[0].reason, CLEANUP_PLAN_REASONS.categoryDisabled)
  const mutantCategory = await loadMutatedPlan((source) => {
    const guard = 'if (settings.includeReviewCheckouts === false) return keep(reasons.categoryDisabled)'
    assert.equal(source.split(guard).length - 1, 1, 'the includeReviewCheckouts guard is a single load-bearing line')
    return source.replace(guard, 'if (false) return keep(reasons.categoryDisabled)')
  })
  const mutatedCategory = mutantCategory.buildCleanupPlan({
    state: { missions: [mergedMission()], roster: [reviewEntry()] },
    settings: { ...CODE_DEFAULTS, includeReviewCheckouts: false },
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: { available: true, reason: null, entries: [{ path: REVIEW_TARGET, canonicalPath: REVIEW_TARGET, branch: null, head: null }] }, reviewCheckouts: { 'reviewer-1': directoryObservation() } },
  })
  let categoryCaught = false
  try {
    assert.equal(dRows(mutatedCategory)[0].reason, CLEANUP_PLAN_REASONS.categoryDisabled, 'category-disabled guard expectation')
  } catch {
    categoryCaught = true
  }
  assert.equal(categoryCaught, true, 'removing the includeReviewCheckouts guard fails the named category-disabled expectation')
  assert.equal(dRows(mutatedCategory)[0].action, 'remove', 'mutant authorizes deletion while includeReviewCheckouts is false')
  assert.equal(dRows(mutatedCategory)[0].reason, 'eligible')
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
 * Build a real repository with build missions and detached review checkouts
 * recorded on inactive/active/reserved reviewer roster rows.
 * spec: { key, status?, entryState?, dirty?, createCheckout?, mkdir?, path?,
 *         recordedReviewCheckout?, rosterName?, entry?, mutateMission? }
 */
async function buildReviewFixture(prefix, specs, options = {}) {
  const { tempRoot, repo, head } = seedRepo(prefix)
  const realRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(realRoot)
  const root = options.aliasedRoot ? path.join(tempRoot, 'checkouts-alias') : realRoot
  if (options.aliasedRoot) fs.symlinkSync(realRoot, root, process.platform === 'win32' ? 'junction' : 'dir')
  writeRepoConfig(repo, {
    worktrees: {
      root,
      ...(options.autoCleanup ? { autoCleanup: options.autoCleanup } : {}),
    },
  })
  const tower = await Tower.open(repo)
  await tower.init({})
  const planned = await tower.plan({
    missions: specs.map((spec) => ({ title: `Mission ${spec.key}`, kind: 'build', scope: ['src/**'] })),
  })
  const records = {}
  for (const spec of specs) {
    const mission = planned.missions.find((entry) => entry.title === `Mission ${spec.key}`)
    const target = path.resolve(typeof spec.path === 'function' ? spec.path(tempRoot, realRoot, mission) : path.join(realRoot, `${mission.id}-review-${spec.key}`))
    const insideReal = !path.relative(realRoot, target).startsWith('..')
    // #410/F342-1 fixtures may configure an aliased root while the original
    // roster row was recorded with the canonical real spelling.
    const recorded = options.aliasedRoot && insideReal && !spec.recordCanonical ? path.resolve(root, path.relative(realRoot, target)) : target
    if (spec.createCheckout !== false) git(repo, ['worktree', 'add', '--detach', target, head])
    else if (spec.mkdir) fs.mkdirSync(target, { recursive: true })
    if (spec.dirty) fs.writeFileSync(path.join(target, 'review-dirt.txt'), 'disposable review dirt\n')
    records[spec.key] = {
      key: spec.key,
      keyName: spec.key,
      mission,
      id: mission.id,
      target,
      recorded,
      reviewCommit: head,
      rosterName: spec.rosterName ?? `reviewer-${spec.key}`,
    }
  }
  editState(tower, (state) => {
    state.towerAgentId = options.ownerId ?? 'tower-agent'
    for (const spec of specs) {
      const record = records[spec.key]
      const mission = state.missions.find((entry) => entry.id === record.id)
      mission.status = spec.status ?? 'merged'
      mission.updatedAt = T0
      if (mission.status === 'merged') {
        mission.mergedCommit = head
        mission.mergedAt = T0
      }
      if (mission.status === 'abandoned') mission.abandonedAt = T0
      if (spec.mutateMission) spec.mutateMission(mission, record, state)
    }
    if (specs.some((spec) => spec.entry !== false)) {
      state.roster = Array.isArray(state.roster) ? state.roster : []
      for (const spec of specs) {
        if (spec.entry === false) continue
        const record = records[spec.key]
        state.roster.push({
          name: record.rosterName,
          role: 'reviewer',
          agentId: `agent-${record.rosterName}`,
          missionId: record.id,
          parentSessionId: options.ownerId ?? 'tower-agent',
          expectedCommonDir: tower.commonDir,
          state: spec.entryState ?? 'inactive',
          reviewCommit: head,
          ...(spec.omitCheckout ? {} : { reviewCheckout: spec.recordedReviewCheckout ?? record.recorded }),
        })
      }
    }
    if (options.mutateState) options.mutateState(state, records)
  })
  await tower.load()
  assert.equal(teardownWorktreeRoot(tower), path.resolve(root))
  return { tempRoot, repo, tower, head, root: path.resolve(root), realRoot, records }
}

test('real repo category D success: merged inactive dirty/retired review checkouts removed, owning roster field cleared once with one removed activity; active/reserved/unregistered/outside/claimed keeps survive; read-only report shows D without mutation', async () => {
  const specs = [
    { key: 'dirty', status: 'merged', dirty: true },
    { key: 'retired', status: 'merged', entryState: 'retired' },
    { key: 'active', status: 'merged', entryState: 'active' },
    { key: 'reserved', status: 'merged', entryState: 'reserved' },
    { key: 'unregistered', status: 'merged', createCheckout: false, mkdir: true },
    { key: 'outside', status: 'merged', path: (tempRoot) => path.join(tempRoot, 'outside-review') },
    { key: 'claimed', status: 'merged' },
  ]
  const fixture = await buildReviewFixture('dsh-tower-review-checkout-success-', specs, {
    mutateState: (state, records) => {
      state.roster.push({
        name: 'reviewer-foreign-claim',
        role: 'reviewer',
        agentId: 'agent-reviewer-foreign-claim',
        missionId: 'M-unlinked-foreign',
        parentSessionId: 'tower-agent',
        state: 'inactive',
        reviewCommit: READ,
        reviewCheckout: records.claimed.recorded,
      })
    },
  })
  const { tower, repo, root, tempRoot, records } = fixture
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    for (const record of Object.values(records)) {
      assert.equal(fs.existsSync(record.target), true, `${record.key}: checkout exists before cleanup`)
      if (record.key !== 'unregistered') assert.equal(registeredWorktreePaths(repo).includes(record.target), true, `${record.key}: registered`)
    }
    assert.equal(fs.readFileSync(path.join(records.dirty.target, 'review-dirt.txt'), 'utf8'), 'disposable review dirt\n')
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    assert.equal(stateBefore.roster.length, 8)
    const beforeEntries = structuredClone(stateBefore.roster)

    // Read-only preview: D rows/decisions/aggregates/inventory/activity window
    // and zero mutation of state, activity, Git registrations or files.
    const beforeView = snapshot(tower, repo, root)
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(snapshot(tower, repo, root), beforeView, 'read-only cleanup report changes no state/activity/Git/filesystem bytes')
    const again = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(again, view, 'repeated D report is identical')
    assert.deepEqual(view.settings, CODE_DEFAULTS)
    assert.equal(view.inventory.reviewCheckouts.count, 8, 'inventory keeps every recorded roster checkout independent of switches')
    assert.equal(view.inventory.reviewCheckouts.byStatus.merged, 7)
    assert.equal(view.inventory.reviewCheckouts.byStatus.unlinked, 1)
    assert.deepEqual(view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'review-checkout').map((/** @type {any} */ decision) => [decision.category, decision.missionId, decision.action, decision.reason]), [
      ['review-checkout', records.dirty.id, 'remove', 'eligible'],
      ['review-checkout', records.retired.id, 'remove', 'eligible'],
      ['review-checkout', records.active.id, 'keep', 'review-checkout-active'],
      ['review-checkout', records.reserved.id, 'keep', 'active-reservation'],
      ['review-checkout', records.unregistered.id, 'keep', 'not-registered'],
      ['review-checkout', records.outside.id, 'keep', 'path-outside-root'],
      ['review-checkout', records.claimed.id, 'keep', 'ownership-unclear'],
      ['review-checkout', 'M-unlinked-foreign', 'keep', 'ownership-unclear'],
    ])
    const dLeftover = view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'leftover')
    assert.equal(dLeftover.length, 6, '#411 adds kept F rows for the six observed direct-root review-checkout directories')
    assert.equal(dLeftover.every((/** @type {any} */ decision) => decision.action === 'keep' && decision.reason === 'state-referenced' && decision.missionId === null), true)
    assert.deepEqual(view.plan.aggregates, planAggregates(view.plan.decisions))
    assert.deepEqual(view.plan.aggregates.byCategory, { worktree: 0, sandbox: 0, 'review-checkout': 8, leftover: 6 })
    assert.deepEqual(view.plan.aggregates.byAction, { remove: 2, reconcile: 0, keep: 12 })
    assert.equal(view.plan.aggregates.byReason.eligible, 2)
    assert.equal(view.plan.aggregates.byReason['review-checkout-active'], 1)
    assert.equal(view.plan.aggregates.byReason['active-reservation'], 1)
    assert.equal(view.plan.aggregates.byReason['not-registered'], 1)
    assert.equal(view.plan.aggregates.byReason['path-outside-root'], 1)
    assert.equal(view.plan.aggregates.byReason['ownership-unclear'], 2)
    assert.equal(view.plan.aggregates.byReason['state-referenced'], 6)
    assert.equal(JSON.stringify(view).includes('"executable"'), false)
    assert.equal(JSON.stringify(view).includes('"removable"'), false)
    assert.equal(view.activity.available, true)
    assert.deepEqual(view.activity.events, [])
    assert.deepEqual(view.activity.byCategory['review-checkout'], { removed: 0, reconciled: 0, failed: 0 })

    runtime.attach(tower)
    assert.equal(runtime.running, false, 'attach only arms the fixed 250 ms window')
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(records.dirty.target), true, 'nothing removed inside the 250 ms window')
    await clock.advance(1)
    await runtime.drain(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0, 'success commits converge with no further timer')
    assert.equal(runtime.status(tower).rounds, 2, 'success state commits queue one bounded empty rerun')
    assert.equal(warnings.length, 0, warnings.join('\n'))

    const cleaned = ['dirty', 'retired']
    for (const key of cleaned) {
      const record = records[key]
      assert.equal(fs.existsSync(record.target), false, `${key}: review checkout physically removed even when dirty/detached`)
      assert.equal(registeredWorktreePaths(repo).includes(record.target), false, `${key}: review checkout unregistered`)
      const entry = readState(tower).roster.find((row) => row.name === record.rosterName)
      const before = beforeEntries.find((row) => row.name === record.rosterName)
      const expectedEntry = structuredClone(before)
      delete expectedEntry.reviewCheckout
      assert.deepEqual(entry, expectedEntry, `${key}: only owning roster reviewCheckout cleared; reviewCommit and other fields preserved`)
      assert.equal(typeof entry.reviewCommit, 'string')
      assert.equal(entry.reviewCommit, before.reviewCommit)
    }
    const after = readState(tower)
    assert.deepEqual(after.missions, stateBefore.missions, 'missions are not stamped or otherwise rewritten by D')
    assert.equal(after.revision, stateBefore.revision + 2, 'exactly one state revision per real success; keeps and empty rerun write nothing')
    assert.equal(after.updatedAt, T0 + 250)
    for (const key of ['active', 'reserved', 'unregistered', 'outside', 'claimed']) {
      const record = records[key]
      assert.equal(fs.existsSync(record.target), true, `${key}: kept checkout directory survives`)
      const entry = after.roster.find((row) => row.name === record.rosterName)
      const before = beforeEntries.find((row) => row.name === record.rosterName)
      assert.deepEqual(entry, before, `${key}: kept roster row untouched`)
      if (key !== 'unregistered') assert.equal(registeredWorktreePaths(repo).includes(record.target), true, `${key}: kept registration survives`)
    }
    const foreignAfter = after.roster.find((row) => row.name === 'reviewer-foreign-claim')
    assert.deepEqual(foreignAfter, beforeEntries.find((row) => row.name === 'reviewer-foreign-claim'), 'foreign claimant roster row unchanged')

    const newRows = readActivity(tower).slice(activityBefore.length)
    const cleanupRows = newRows.filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 2, 'exactly one removed activity per real deletion; none for keeps or the empty rerun')
    assert.deepEqual(new Set(cleanupRows.map((row) => row.missionId)), new Set(cleaned.map((key) => records[key].id)))
    for (const row of cleanupRows) {
      const key = cleaned.find((candidate) => records[candidate].id === row.missionId)
      const record = records[key]
      assert.equal(row.category, 'review-checkout')
      assert.equal(row.outcome, 'removed')
      assert.equal(row.at, T0 + 250)
      assert.equal(row.reason, undefined, 'success rows omit failure reason')
      assert.equal(row.branch, undefined, 'review-checkout rows never carry a branch note')
      assert.equal(typeof row.text, 'string')
      assert.ok(row.text.includes('review checkout'))
      assert.equal(path.resolve(row.path), path.resolve(record.recorded))
    }

    // Post-run read-only report shows remaining D rows, inventory count and
    // recent actual events, still with zero mutation.
    const beforeAfterView = snapshot(tower, repo, root)
    const afterView = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(snapshot(tower, repo, root), beforeAfterView, 'post-run report mutates nothing')
    assert.equal(afterView.inventory.reviewCheckouts.count, 6)
    assert.equal(afterView.inventory.reviewCheckouts.byStatus.merged, 5)
    assert.equal(afterView.inventory.reviewCheckouts.byStatus.unlinked, 1)
    assert.deepEqual(afterView.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'review-checkout').map((/** @type {any} */ decision) => [decision.action, decision.reason]), [
      ['keep', 'review-checkout-active'],
      ['keep', 'active-reservation'],
      ['keep', 'not-registered'],
      ['keep', 'path-outside-root'],
      ['keep', 'ownership-unclear'],
      ['keep', 'ownership-unclear'],
    ])
    const afterLeftover = afterView.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'leftover')
    assert.equal(afterLeftover.length, 4, '#411 remaining observed child dirs stay as kept F rows')
    assert.equal(afterLeftover.every((/** @type {any} */ decision) => decision.action === 'keep' && decision.reason === 'state-referenced'), true)
    assert.deepEqual(afterView.plan.aggregates.byCategory, { worktree: 0, sandbox: 0, 'review-checkout': 6, leftover: 4 })
    assert.deepEqual(afterView.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 10 })
    assert.equal(afterView.plan.aggregates.byReason['state-referenced'], 4)
    assert.equal(afterView.plan.aggregates.byReason.eligible, 0)
    assert.equal(afterView.activity.available, true)
    assert.equal(afterView.activity.truncated, false)
    assert.equal(afterView.activity.events.length, 2)
    assert.equal(afterView.activity.events.every((/** @type {any} */ event) => event.category === 'review-checkout' && event.outcome === 'removed'), true)
    assert.deepEqual(afterView.activity.totals, { removed: 2, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.branches, { deleted: 0, retained: 0 })
    assert.deepEqual(afterView.activity.byCategory['review-checkout'], { removed: 2, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory.worktree, { removed: 0, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory.sandbox, { removed: 0, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory.leftover, { removed: 0, reconciled: 0, failed: 0 })
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo category D aliased root: the validated canonical target is physically removed and logged as one removed row, never already-gone', async () => {
  const fixture = await buildReviewFixture('dsh-tower-review-checkout-alias-', [{ key: 'dirty', status: 'merged', dirty: true }], { aliasedRoot: true })
  const { tower, repo, root, tempRoot, records } = fixture
  const record = records.dirty
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    assert.notEqual(path.resolve(record.recorded), path.resolve(record.target), 'recorded alias spelling differs from the canonical Git-registered path')
    assert.equal(fs.lstatSync(root).isSymbolicLink(), true, 'configured root is reached through a junction/symlink alias')
    assert.equal(registeredWorktreePaths(repo).includes(record.target), true)
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(fs.existsSync(record.target), false, 'actual canonical checkout directory physically removed')
    assert.equal(fs.existsSync(record.recorded), false, 'checkout is absent through the alias spelling too')
    assert.equal(registeredWorktreePaths(repo).includes(record.target), false)
    const after = readState(tower)
    const entry = after.roster.find((row) => row.name === record.rosterName)
    assert.equal(entry.reviewCheckout, undefined)
    assert.equal(typeof entry.reviewCommit, 'string')
    assert.equal(entry.reviewCommit, record.reviewCommit)
    assert.equal(after.revision, stateBefore.revision + 1, 'one successful canonical removal commits exactly one revision')
    const rows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(rows.length, 1, 'exactly one cleanup result row; no already-gone failure or retry')
    assert.equal(rows[0].category, 'review-checkout')
    assert.equal(rows[0].outcome, 'removed', 'aliased path must not be misreported as already-gone')
    assert.equal(rows[0].missionId, record.id)
    assert.equal(path.resolve(rows[0].path), path.resolve(record.recorded), 'activity keeps the recorded alias path as identity')
    assert.equal(rows[0].reason, undefined)
    assert.equal(rows[0].at, T0 + 250)
    assert.equal(rows.some((row) => row.outcome === 'failed' || row.reason === 'removal-already-gone'), false)
    assert.equal(runtime.status(tower).rounds, 2)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo category D disabled precedence: includeReviewCheckouts:false is a no-op with category-disabled report; master off wins and both keep manual review cleanup working', async () => {
  const scenarios = [
    { label: 'category', autoCleanup: { includeReviewCheckouts: false }, reportReason: CLEANUP_PLAN_REASONS.categoryDisabled },
    { label: 'master', autoCleanup: { enabled: false, includeReviewCheckouts: false }, reportReason: CLEANUP_PLAN_REASONS.autoCleanupDisabled },
  ]
  for (const scenario of scenarios) {
    const fixture = await buildReviewFixture(`dsh-tower-review-checkout-disabled-${scenario.label}-`, [{ key: 'dirty', status: 'merged', dirty: true }], { autoCleanup: scenario.autoCleanup })
    const { tower, repo, root, tempRoot, records } = fixture
    const record = records.dirty
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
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
    const realWrite = tower.writeState.bind(tower)
    const realAppend = tower.appendActivity.bind(tower)
    tower.writeState = async (...args) => {
      counts.writeState += 1
      return realWrite(...args)
    }
    tower.appendActivity = async (...args) => {
      counts.appendActivity += 1
      return realAppend(...args)
    }
    try {
      const stateBefore = readState(tower)
      const activityBefore = readActivity(tower)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(runtime.status(tower).rounds, 1, `${scenario.label}: disabled D is a no-candidate round`)
      assert.equal(runtime.running, false)
      assert.equal(runtime.again, false)
      assert.equal(clock.pendingCount(), 0)
      assert.deepEqual(counts, { gitLock: 0, stateLock: 0, writeState: 0, appendActivity: 0 }, `${scenario.label}: disabled category takes no locks and writes nothing`)
      assert.deepEqual(readState(tower), stateBefore, `${scenario.label}: state bytes unchanged`)
      assert.deepEqual(readActivity(tower), activityBefore, `${scenario.label}: no activity written`)
      assert.equal(fs.existsSync(record.target), true, `${scenario.label}: checkout kept on disk`)
      assert.equal(registeredWorktreePaths(repo).includes(record.target), true)
      assert.equal(warnings.length, 0, warnings.join('\n'))

      const beforeView = snapshot(tower, repo, root)
      const view = await runCleanupView({}, {}, { openTower: async () => tower })
      assert.deepEqual(snapshot(tower, repo, root), beforeView, `${scenario.label}: report read-only`)
      assert.equal(view.settings.includeReviewCheckouts, false)
      assert.equal(view.settings.enabled, scenario.label !== 'master')
      assert.equal(view.inventory.reviewCheckouts.count, 1, 'inventory remains visible when switches are off')
      assert.equal(view.inventory.reviewCheckouts.byStatus.merged, 1)
      assert.deepEqual(view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'review-checkout'), [{
        category: 'review-checkout',
        missionId: record.id,
        path: path.resolve(record.recorded),
        action: 'keep',
        reason: scenario.reportReason,
        advisories: [],
      }])
      assert.deepEqual(view.plan.decisions.filter((/** @type {any} */ decision) => decision.category === 'leftover').map((/** @type {any} */ decision) => [decision.missionId, decision.action, decision.reason]), [
        [null, 'keep', 'state-referenced'],
      ], '#411 keeps the observed review-checkout child as a state-referenced F row independent of D switches')
      assert.deepEqual(view.plan.aggregates.byCategory, { worktree: 0, sandbox: 0, 'review-checkout': 1, leftover: 1 })
      assert.deepEqual(view.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 2 })
      assert.equal(view.plan.aggregates.byReason[scenario.reportReason], 1)
      assert.equal(view.plan.aggregates.byReason['state-referenced'], 1)
      assert.equal(view.plan.aggregates.byReason['category-disabled'], scenario.label === 'category' ? 1 : 0)
      assert.equal(view.plan.aggregates.byReason['auto-cleanup-disabled'], scenario.label === 'master' ? 1 : 0)
      assert.equal(view.plan.aggregates.byReason['review-checkout-active'], 0)
      assert.deepEqual(view.activity.events, [])

      // Explicit manual review cleanup keeps its own semantics even with the
      // automatic master/category switches off.
      runtime.dispose()
      const manual = await cleanupReviewCheckout(tower, { name: record.rosterName, missionId: record.id })
      assert.ok(manual, `${scenario.label}: manual cleanup found the roster record`)
      assert.equal(manual.removal.ok, true)
      assert.equal(manual.removal.removed, true)
      assert.equal(manual.removal.outcome, 'removed')
      assert.equal(fs.existsSync(record.target), false, `${scenario.label}: manual review cleanup still removes the checkout`)
      assert.equal(registeredWorktreePaths(repo).includes(record.target), false)
      const entry = readState(tower).roster.find((row) => row.name === record.rosterName)
      assert.equal(entry.reviewCheckout, undefined, `${scenario.label}: manual cleanup still clears the roster field`)
      assert.equal(typeof entry.reviewCommit, 'string', `${scenario.label}: manual cleanup preserves reviewCommit evidence`)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.deps.store = store
      tower.writeState = realWrite
      tower.appendActivity = realAppend
      runtime.dispose()
      removeTemp(tempRoot)
    }
  }
})

test('real repo category D physical refusal: one failed review-checkout row, no state/self-trigger, later ordinary commit retries and succeeds once', async () => {
  const fixture = await buildReviewFixture('dsh-tower-review-checkout-refusal-', [{ key: 'dirty', status: 'merged', dirty: true }])
  const { tower, root, tempRoot, records } = fixture
  const record = records.dirty
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realGit = tower.git.bind(tower)
  let refuse = true
  let removeAttempts = 0
  tower.git = async (cwd, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && cwd === tower.root && args.includes(record.target)) {
      removeAttempts += 1
      if (refuse) throw Object.assign(new Error('fatal: synthetic review-checkout removal refusal'), { name: 'GitError', code: 128 })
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
    assert.equal(fs.existsSync(record.target), true, 'refused review checkout kept')
    assert.equal(registeredWorktreePaths(fixture.repo).includes(record.target), true)
    assert.deepEqual(readState(tower), stateBefore, 'failure writes no state fields at all, including no legacy cleanup error')
    const failedRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(failedRows.length, 1)
    const failedRow = failedRows[0]
    assert.equal(failedRow.category, 'review-checkout')
    assert.equal(failedRow.outcome, 'failed')
    assert.equal(failedRow.missionId, record.id)
    assert.equal(path.resolve(failedRow.path), path.resolve(record.recorded))
    assert.equal(failedRow.reason, 'removal-refused')
    assert.match(failedRow.error, /synthetic review-checkout removal refusal/)
    assert.equal(failedRow.branch, undefined)
    assert.equal(failedRow.at, T0 + 250)
    assert.equal(failedRow.text.includes('review checkout'), true)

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
    assert.equal(registeredWorktreePaths(fixture.repo).includes(record.target), false)
    const stateAfter = readState(tower)
    const entry = stateAfter.roster.find((row) => row.name === record.rosterName)
    assert.equal(entry.reviewCheckout, undefined)
    assert.equal(typeof entry.reviewCommit, 'string')
    assert.equal(stateAfter.revision, stateBefore.revision + 2, 'ordinary trigger revision plus one real success revision')
    assert.equal(stateAfter.updatedAt, clock.now())
    const cleanupRows = readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id)
    assert.deepEqual(cleanupRows.map((row) => row.outcome), ['failed', 'removed'], 'one truthful failed row and one removed row for the later real success')
    assert.equal(cleanupRows.every((row) => row.category === 'review-checkout'), true)
    assert.equal(cleanupRows[1].at, clock.now())
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.ok(root)
  } finally {
    tower.git = realGit
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo category D already-gone race: helper reports removal-already-gone truthfully with failed activity and no state; a later ordinary trigger removes once', async () => {
  const fixture = await buildReviewFixture('dsh-tower-review-checkout-already-gone-', [{ key: 'dirty', status: 'merged', dirty: true }])
  const { tower, repo, tempRoot, records } = fixture
  const record = records.dirty
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const vcs = tower.deps.vcs
  const realList = vcs.listWorktrees.bind(vcs)
  let listCalls = 0
  let hideTargetOnHelperProbe = true
  tower.deps.vcs = Object.assign({}, vcs, {
    listWorktrees: async (root, options) => {
      listCalls += 1
      const entries = await realList(root, options)
      // Call 1 = initial read-only shortlist, call 2 = fresh plan under Git
      // authority, call 3 = the removal helper's registration probe. Only the
      // helper probe hides the still-present registered target, so the helper
      // truthfully reports already-gone without once running worktree remove.
      if (hideTargetOnHelperProbe && listCalls === 3) {
        hideTargetOnHelperProbe = false
        return entries.filter((entry) => path.resolve(entry.path) !== path.resolve(record.target))
      }
      return entries
    },
  })
  const realGit = tower.git.bind(tower)
  let removeCommands = 0
  tower.git = async (cwd, args, opts) => {
    if (args[0] === 'worktree' && args[1] === 'remove') removeCommands += 1
    return realGit(cwd, args, opts)
  }
  try {
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(listCalls, 3, 'shortlist, fresh plan and helper probe each read the worktree list once')
    assert.equal(removeCommands, 0, 'already-gone helper never runs worktree remove')
    assert.equal(fs.existsSync(record.target), true, 'checkout directory survives the already-gone race')
    assert.equal(registeredWorktreePaths(repo).includes(record.target), true)
    assert.deepEqual(readState(tower), stateBefore, 'already-gone writes no state field')
    const failedRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(failedRows.length, 1)
    assert.equal(failedRows[0].category, 'review-checkout')
    assert.equal(failedRows[0].outcome, 'failed')
    assert.equal(failedRows[0].reason, 'removal-already-gone')
    assert.equal(failedRows[0].missionId, record.id)
    assert.equal(failedRows[0].at, T0 + 250)
    assert.match(failedRows[0].error, /already gone/)
    assert.equal(runtime.status(tower).rounds, 1, 'failure does not self-trigger')
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))

    await commitOrdinaryState(tower, clock.now())
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeCommands, 1, 'later ordinary trigger really removes the checkout once')
    assert.equal(fs.existsSync(record.target), false)
    const entry = readState(tower).roster.find((row) => row.name === record.rosterName)
    assert.equal(entry.reviewCheckout, undefined)
    const rows = readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id)
    assert.deepEqual(rows.map((row) => row.outcome), ['failed', 'removed'])
    assert.equal(rows.every((row) => row.category === 'review-checkout'), true)
    assert.equal(warnings.length, 0, warnings.join('\n'))
  } finally {
    tower.deps.vcs = vcs
    tower.git = realGit
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo category D low-level failure and sibling independence: injected store.exists failure logs only failed; missing directory later reconciles; a failing sibling does not block a later D candidate', async () => {
  // Part 1: injected low-level store.exists failure after git removed the
  // checkout. No state is written; next normal trigger reconciles from the
  // missing directory without deleting again.
  let fixture = await buildReviewFixture('dsh-tower-review-checkout-lowlevel-', [{ key: 'dirty', status: 'merged', dirty: true }])
  let { tower, repo, tempRoot, records } = fixture
  try {
    const record = records.dirty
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
          throw new Error('synthetic low-level exists failure after review checkout removal')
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
      assert.equal(failedRows[0].category, 'review-checkout')
      assert.equal(failedRows[0].outcome, 'failed')
      assert.equal(failedRows[0].reason, 'removal-failed')
      assert.match(failedRows[0].error, /synthetic low-level exists failure/)
      assert.equal(failedRows[0].missionId, record.id)
      assert.equal(failedRows[0].at, T0 + 250)
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))

      await commitOrdinaryState(tower, clock.now())
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(physicalRemoveCalls, 1, 'reconciliation from missing directory never repeats worktree remove')
      const after = readState(tower)
      const entry = after.roster.find((row) => row.name === record.rosterName)
      assert.equal(entry.reviewCheckout, undefined)
      assert.equal(typeof entry.reviewCommit, 'string')
      assert.equal(after.revision, stateBefore.revision + 2)
      assert.equal(after.updatedAt, clock.now())
      const rows = readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id)
      assert.deepEqual(rows.map((row) => row.outcome), ['failed', 'reconciled'])
      assert.equal(rows.every((row) => row.category === 'review-checkout'), true)
      assert.equal(rows[1].at, clock.now())
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.git = realGit
      tower.deps.store = store
      runtime.dispose()
    }
    assert.ok(repo)
  } finally {
    removeTemp(tempRoot)
  }

  // Part 2: first D candidate fails once; the second sibling still succeeds in
  // the same round, and the success commit's ordinary queued rerun retries and
  // converges the first. No failure-started timer or concurrent round.
  fixture = await buildReviewFixture('dsh-tower-review-checkout-siblings-', [
    { key: 'first', status: 'merged' },
    { key: 'second', status: 'merged', entryState: 'retired' },
  ])
  ;({ tower, repo, tempRoot, records } = fixture)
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
        if (firstAttempts === 1) throw Object.assign(new Error('fatal: transient synthetic review refusal'), { name: 'GitError', code: 128 })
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
      assert.equal(firstRows.every((row) => row.category === 'review-checkout'), true)
      assert.equal(firstRows[0].reason, 'removal-refused')
      const secondRows = cleanupRows.filter((row) => row.missionId === second.id)
      assert.equal(secondRows.length, 1)
      assert.equal(secondRows[0].outcome, 'removed')
      assert.equal(secondRows[0].category, 'review-checkout')
      assert.equal(runtime.status(tower).rounds, 3, 'round 1 fails first + succeeds second; queued rerun succeeds first; final empty rerun closes the chain')
      assert.equal(runtime.running, false)
      assert.equal(runtime.again, false)
      assert.equal(clock.pendingCount(), 0)
      const stateAfter = readState(tower)
      for (const record of [first, second]) {
        const entry = stateAfter.roster.find((row) => row.name === record.rosterName)
        assert.equal(entry.reviewCheckout, undefined)
        assert.equal(typeof entry.reviewCommit, 'string')
      }
      assert.equal(warnings.length, 0, warnings.join('\n'))
      assert.ok(repo)
    } finally {
      tower.git = realGit
      runtime.dispose()
    }
  } finally {
    removeTemp(tempRoot)
  }
})

test('real repo category D stale preview and concurrent owner: a new reservation before mutation keeps the checkout; a new reserved claimant at commit time is never cleared or overwritten', async () => {
  // Part 1: initial shortlist saw an inactive eligible row; before the fresh
  // Git-authority plan the same roster row became a reserved in-flight spawn.
  let fixture = await buildReviewFixture('dsh-tower-review-checkout-stale-reserve-', [{ key: 'dirty', status: 'merged', dirty: true }])
  let { tower, root, tempRoot, records } = fixture
  try {
    const record = records.dirty
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const store = tower.deps.store
    let injected = 0
    let gitLocks = 0
    tower.deps.store = Object.assign({}, store, {
      withGitLock: async (paths, fn, options) => {
        if (options?.tool === 'auto-cleanup' && options?.phase === 'auto-cleanup') {
          gitLocks += 1
          if (injected === 0) {
            injected += 1
            const state = readState(tower)
            const entry = state.roster.find((row) => row.name === record.rosterName)
            entry.state = 'reserved'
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
      assert.equal(gitLocks, 1, 'shortlist saw eligible D and revalidated under Git authority once')
      assert.equal(injected, 1)
      assert.equal(fs.existsSync(record.target), true, 'new reservation before mutation prevents review-checkout deletion')
      assert.equal(registeredWorktreePaths(fixture.repo).includes(record.target), true)
      const state = readState(tower)
      const entry = state.roster.find((row) => row.name === record.rosterName)
      assert.equal(entry.reviewCheckout, record.recorded)
      assert.equal(entry.state, 'reserved')
      assert.equal(readActivity(tower).some((row) => row.type === 'cleanup'), false, 'stale preview kept by reservation appends no activity')
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.deps.store = store
      runtime.dispose()
    }
    assert.ok(root)
  } finally {
    removeTemp(tempRoot)
  }

  // Part 2: physical removal for the old owner already ran, then a competing
  // reserved owner claims the same checkout path before the state lock. The
  // state-lock recheck refuses to clear either row or emit success activity.
  fixture = await buildReviewFixture('dsh-tower-review-checkout-reassign-', [{ key: 'dirty', status: 'merged', dirty: true }])
  ;({ tower, root, tempRoot, records } = fixture)
  try {
    const record = records.dirty
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const realWithStateLock = tower.withStateLock.bind(tower)
    let claimants = 0
    let revisionBefore
    tower.withStateLock = async (fn, options) => {
      if (claimants === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'state-lock') {
        claimants += 1
        const disk = readState(tower)
        revisionBefore = disk.revision
        disk.roster.push({
          name: 'reviewer-late-owner',
          role: 'reviewer',
          agentId: 'agent-reviewer-late-owner',
          missionId: record.id,
          parentSessionId: 'tower-agent',
          state: 'reserved',
          reviewCommit: record.target,
          reviewCheckout: record.recorded,
        })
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
      assert.equal(claimants, 1)
      assert.equal(fs.existsSync(record.target), false, 'physical deletion authorized for the old owner already ran')
      const after = readState(tower)
      const original = after.roster.find((row) => row.name === record.rosterName)
      assert.equal(original.reviewCheckout, record.recorded, 'old row not cleared when a new claimant appeared before commit')
      const late = after.roster.find((row) => row.name === 'reviewer-late-owner')
      assert.ok(late, 'competing reserved owner record exists')
      assert.equal(late.reviewCheckout, record.recorded, 'new owner reservation is never overwritten')
      assert.equal(late.state, 'reserved')
      assert.equal(after.revision, revisionBefore + 1, 'only the competing reservation revision is on disk')
      assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id).length, 0, 'no success event when ownership did not hold at commit time')
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.withStateLock = realWithStateLock
      runtime.dispose()
    }
    assert.ok(root)
  } finally {
    removeTemp(tempRoot)
  }
})

test('R456 F342-1 real aliased-root commit-time claimant: canonical recorded row + alias-spelled new reserved claimant after physical deletion is never cleared or logged as removed success (configured alias and third alias)', async () => {
  for (const mode of ['configured-alias', 'third-alias']) {
    const fixture = await buildReviewFixture(`dsh-tower-review-checkout-f342-1-${mode}-`, [{ key: 'dirty', status: 'merged', dirty: true, recordCanonical: true }], { aliasedRoot: true })
    const { tower, repo, root, realRoot, tempRoot, records, head } = fixture
    const record = records.dirty
    let claimantRoot = root
    if (mode === 'third-alias') {
      claimantRoot = path.join(tempRoot, 'checkouts-third-alias')
      fs.symlinkSync(realRoot, claimantRoot, process.platform === 'win32' ? 'junction' : 'dir')
    }
    const claimantCheckout = path.resolve(claimantRoot, path.relative(realRoot, record.target))
    assert.equal(path.resolve(record.recorded), path.resolve(record.target), 'original roster row records the canonical real spelling while the configured root is an alias')
    assert.notEqual(path.resolve(claimantCheckout), path.resolve(record.target), 'new reserved claimant uses an alias spelling of the same checkout')
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const realWithStateLock = tower.withStateLock.bind(tower)
    let claimants = 0
    let revisionBefore
    tower.withStateLock = async (fn, options) => {
      if (claimants === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'state-lock') {
        claimants += 1
        const disk = readState(tower)
        revisionBefore = disk.revision
        disk.roster.push({
          name: `reviewer-late-${mode}`,
          role: 'reviewer',
          agentId: `agent-reviewer-late-${mode}`,
          missionId: record.id,
          parentSessionId: 'tower-agent',
          state: 'reserved',
          reviewCommit: head,
          reviewCheckout: claimantCheckout,
        })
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
      assert.equal(claimants, 1, `${mode}: claimant appeared after physical deletion before state-lock accounting`)
      assert.equal(fs.existsSync(record.target), false, `${mode}: physical deletion authorized for the old owner already ran`)
      assert.equal(registeredWorktreePaths(repo).includes(record.target), false)
      const after = readState(tower)
      const original = after.roster.find((row) => row.name === record.rosterName)
      assert.equal(original.reviewCheckout, record.recorded, `${mode}: original roster reviewCheckout must stay when an alias-spelled reserved claimant appears before commit`)
      const late = after.roster.find((row) => row.name === `reviewer-late-${mode}`)
      assert.ok(late, `${mode}: competing reserved owner record exists`)
      assert.equal(late.reviewCheckout, claimantCheckout, `${mode}: new owner reservation is preserved with its alias spelling`)
      assert.equal(late.state, 'reserved')
      assert.equal(after.revision, revisionBefore + 1, `${mode}: only the competing reservation revision is on disk; no success state write`)
      assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id).length, 0, `${mode}: no removed success activity when ownership did not hold at commit time`)
      assert.equal(runtime.status(tower).rounds, 1, `${mode}: refused commit schedules no retry round`)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
      assert.ok(claimantCheckout)
    } finally {
      tower.withStateLock = realWithStateLock
      runtime.dispose()
      removeTemp(tempRoot)
    }
  }
})

test('real repo category D crash-after-delete: state commit failure leaves no cleared field or success; a fresh runtime reconciles the missing directory without double deletion', async () => {
  const fixture = await buildReviewFixture('dsh-tower-review-checkout-crash-', [{ key: 'dirty', status: 'merged', dirty: true }])
  const { tower, repo, root, tempRoot, records } = fixture
  const record = records.dirty
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime1 = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realWrite = tower.writeState.bind(tower)
  let failCommit = true
  let failedCommitAttempts = 0
  tower.writeState = async (state, held) => {
    if (failCommit && Array.isArray(state?.roster) && state.roster.some((entry) => entry.name === record.rosterName && entry.reviewCheckout === undefined)) {
      failedCommitAttempts += 1
      failCommit = false
      throw Object.assign(new Error('simulated state-io failure after review checkout deletion'), { code: 'state-io-failed' })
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
    assert.equal(fs.existsSync(record.target), false, 'the physical review-checkout deletion really happened')
    assert.equal(registeredWorktreePaths(repo).includes(record.target), false)
    assert.deepEqual(readState(tower), stateBefore, 'state remains the committed pre-deletion authority with reviewCheckout intact')
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 0, 'no success event before a successful state commit')
    assert.equal(runtime1.running, false)
    assert.equal(runtime1.again, false)
    assert.equal(runtime1.status(tower).rounds, 1, 'failed state commit schedules nothing')
    assert.equal(clock.pendingCount(), 0)
    assert.ok(warnings.some((line) => line.includes('state commit failed')), warnings.join('\n'))
    runtime1.dispose()

    // Simulated process restart: a fresh runtime has no in-memory outbox and
    // reconciles the now-missing directory without calling worktree remove.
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
      assert.equal(removeCallsAfterRestart, 0, 'missing-directory reconciliation never calls worktree remove again')
      const after = readState(tower)
      const entry = after.roster.find((row) => row.name === record.rosterName)
      assert.equal(entry.reviewCheckout, undefined)
      assert.equal(typeof entry.reviewCommit, 'string', 'reviewCommit evidence preserved on reconcile')
      assert.equal(after.revision, stateBefore.revision + 1)
      assert.equal(after.updatedAt, T0 + 500, 'reconcile uses the fresh runtime clock')
      const cleanupRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
      assert.equal(cleanupRows.length, 1, 'exactly one reconciled review-checkout event; no duplicate removed row and no double delete')
      assert.equal(cleanupRows[0].category, 'review-checkout')
      assert.equal(cleanupRows[0].outcome, 'reconciled')
      assert.equal(cleanupRows[0].missionId, record.id)
      assert.equal(path.resolve(cleanupRows[0].path), path.resolve(record.recorded))
      assert.equal(cleanupRows[0].at, T0 + 500)
      assert.equal(cleanupRows[0].reason, undefined)
      assert.equal(cleanupRows[0].branch, undefined)
      assert.equal(runtime2.running, false)
      assert.equal(runtime2.again, false)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 1, 'only the first runtime state commit warning')
    } finally {
      tower.git = realGit
      runtime2.dispose()
    }
    assert.ok(root)
  } finally {
    tower.writeState = realWrite
    runtime1.dispose()
    removeTemp(tempRoot)
  }
})
