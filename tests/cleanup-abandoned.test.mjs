import './helpers/ptc-stub.mjs'
// #412: explicit opt-in cleanup for abandoned missions (A/B/D) with the
// existing liveness gate, switch precedence, read-only report and real
// temporary Git + fake-clock runtime coverage. Run with:
//   node --test tests/cleanup-abandoned.test.mjs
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
import { runCleanupView } from '../tools/views/cleanup.js'
import { normalizeAbandonedLiveness, normalizeSandboxLiveness } from '../app/cleanupFacts.js'
import { sandboxPath, worktreePath } from '../domain/integration/provision.js'
import {
  CLEANUP_PLAN_ACTIONS,
  CLEANUP_PLAN_ADVISORIES,
  CLEANUP_PLAN_ADVISORY_VALUES,
  CLEANUP_PLAN_CATEGORIES,
  CLEANUP_PLAN_REASONS,
  CLEANUP_PLAN_REASON_VALUES,
  buildCleanupPlan,
  cleanupReviewCheckoutRecordOwnership,
  cleanupWorktreeRecordOwnership,
} from '../domain/integration/cleanup-plan.js'
import {
  abandonedLivenessKeepReason,
  abandonedMissionRosterKeys,
  abandonedRosterRowKey,
  nonTerminalRosterRowsFor,
} from '../domain/integration/cleanup-abandoned.js'
import {
  buildCleanupActivity,
  cleanupActivityReport,
} from '../domain/integration/cleanup-activity.js'

const T0 = 1_800_000_000_000
const READ = 'a'.repeat(40)
const SHA_TIP = '1'.repeat(40)
const SHA_MERGE = '2'.repeat(40)
const SHA_BASE = '3'.repeat(40)
const SHA_OTHER = '5'.repeat(40)
const ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-abandoned-pure', 'checkouts')
const ALIAS_ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-abandoned-pure', 'alias', 'checkouts')
const OUTSIDE = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-abandoned-pure', 'outside')
const DEFAULTS = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})
const OPTIN = Object.freeze({ ...DEFAULTS, includeAbandoned: true })

/** @param {string} value */
function keyOf(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** @param {string} id */
function worktreeTarget(id = 'M1') {
  return path.join(ROOT, id)
}

/** @param {string} id */
function branchFor(id = 'M1') {
  return `tower/${id.toLowerCase()}`
}

/** @param {string} [id] @param {Record<string, any>} [overrides] */
function abandonedMission(id = 'M1', overrides = {}) {
  return {
    id,
    kind: 'build',
    title: id,
    status: 'abandoned',
    abandonedAt: T0,
    updatedAt: T0,
    worktree: { path: worktreeTarget(id), branch: branchFor(id) },
    ...overrides,
  }
}

/** @param {string} [id] @param {Record<string, any>} [overrides] */
function mergedMission(id = 'M1', overrides = {}) {
  return {
    id,
    kind: 'build',
    title: id,
    status: 'merged',
    scope: ['src/**'],
    deps: [],
    tasks: [],
    mergedCommit: SHA_MERGE,
    mergedAt: T0,
    updatedAt: T0,
    worktree: { path: worktreeTarget(id), branch: branchFor(id), baseCommit: SHA_BASE },
    ...overrides,
  }
}

/** Textbook merged A observation: full local merge proof and matching HEAD. */
function mergedObservation(id = 'M1', overrides = {}) {
  return {
    location: { state: 'directory', canonicalPath: worktreeTarget(id) },
    clean: { state: 'clean' },
    head: SHA_TIP,
    mergeParents: [SHA_BASE, SHA_TIP],
    baselineAncestor: true,
    ...overrides,
  }
}

/**
 * Abandoned A observation deliberately carries no HEAD, merge parents, base
 * commit or merged-tip evidence: only location, cleanliness and (optional)
 * liveness/advisory facts. #412 requires no merged-tip proof.
 */
function abandonedObservation(id = 'M1', overrides = {}) {
  return {
    location: { state: 'directory', canonicalPath: worktreeTarget(id) },
    clean: { state: 'clean' },
    landed: false,
    ...overrides,
  }
}

/** @param {string[]} [ids] @param {{ branch?: string | null }[]} [overrides] */
function registeredFor(ids = ['M1'], overrides = []) {
  return {
    available: true,
    reason: null,
    entries: ids.map((id, index) => {
      const extra = overrides[index] ?? {}
      return {
        path: worktreeTarget(id),
        canonicalPath: worktreeTarget(id),
        branch: Object.hasOwn(extra, 'branch') ? extra.branch : branchFor(id),
        head: null,
      }
    }),
  }
}

/** @param {any} [input] */
function planWorktree(input = {}) {
  const id = input.id ?? 'M1'
  const mission = input.mission ?? abandonedMission(id)
  const observation = input.observation === undefined ? abandonedObservation(id) : input.observation
  const root = input.root ?? ROOT
  return buildCleanupPlan({
    state: { missions: input.missions ?? [mission], roster: input.roster ?? [], ...(input.state ?? {}) },
    settings: input.settings ?? DEFAULTS,
    root,
    canonicalRoot: input.canonicalRoot === undefined ? root : input.canonicalRoot,
    reservedKeys: input.reservedKeys ?? [],
    observations: {
      registered: input.registered === undefined ? registeredFor([id]) : input.registered,
      missions: observation === null ? {} : { [id]: observation },
    },
  })
}

/** @param {any} [overrides] */
function reviewEntry(overrides = {}) {
  return {
    name: 'reviewer-1',
    role: 'reviewer',
    agentId: 'agent-reviewer-1',
    missionId: 'M1',
    parentSessionId: 'tower-agent',
    state: 'inactive',
    reviewCommit: READ,
    reviewCheckout: path.join(ROOT, 'review-M1'),
    ...overrides,
  }
}

/** @param {any} [overrides] */
function activeWorker(overrides = {}) {
  return {
    name: 'worker-1',
    role: 'worker',
    agentId: 'agent-worker-1',
    missionId: 'M1',
    parentSessionId: 'parent-worker-1',
    state: 'active',
    ...overrides,
  }
}

/** @param {any} [input] */
function planReview(input = {}) {
  const target = input.target ?? path.join(ROOT, 'review-M1')
  const entry = reviewEntry({ reviewCheckout: target, ...(input.entry ?? {}) })
  const roster = input.roster ?? [entry]
  const mission = input.mission === null
    ? null
    : { id: 'M1', kind: 'build', title: 'M1', status: 'abandoned', abandonedAt: T0, updatedAt: T0, ...(input.mission ?? {}) }
  const root = input.root ?? ROOT
  const registered = input.registered !== undefined
    ? input.registered
    : {
        available: true,
        reason: null,
        entries: [{ path: input.canonicalTarget ?? target, canonicalPath: input.canonicalTarget ?? target, branch: null, head: null }],
      }
  const observation = input.observation === undefined
    ? { location: { state: 'directory', canonicalPath: input.canonicalTarget ?? target } }
    : input.observation
  const key = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : '0'
  return buildCleanupPlan({
    state: { missions: input.missions ?? (mission === null ? [] : [mission]), roster },
    settings: input.settings ?? DEFAULTS,
    root,
    canonicalRoot: input.canonicalRoot === undefined ? root : input.canonicalRoot,
    reservedKeys: input.reservedKeys ?? [],
    observations: {
      registered,
      missions: {},
      sandboxes: {},
      reviewCheckouts: input.reviewCheckouts ?? (observation === null ? {} : { [key]: observation }),
    },
  })
}

/** @param {any} row @param {string} action @param {string} reason @param {Record<string, any>} [extra] */
function expectRow(row, action, reason, extra = {}) {
  assert.deepEqual(row, { ...row, action, reason, advisories: [], ...extra })
}

/** @param {any[]} decisions */
function planAggregates(decisions) {
  const byAction = Object.fromEntries(CLEANUP_PLAN_ACTIONS.map((action) => [action, 0]))
  const byReason = Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0]))
  const byAdvisory = Object.fromEntries(CLEANUP_PLAN_ADVISORY_VALUES.map((advisory) => [advisory, 0]))
  const byCategory = Object.fromEntries(CLEANUP_PLAN_CATEGORIES.map((category) => [category, 0]))
  for (const decision of decisions) {
    assert.equal(Object.hasOwn(decision, 'executable'), false)
    assert.equal(Object.hasOwn(decision, 'removable'), false)
    byAction[decision.action] += 1
    byReason[decision.reason] += 1
    byCategory[decision.category] += 1
    for (const advisory of decision.advisories) byAdvisory[advisory] += 1
  }
  return { total: decisions.length, byCategory, byAction, byReason, byAdvisory }
}

/** @param {any} result @param {string} [label] */
function assertConsistent(result, label = 'plan') {
  assert.equal(result.category, 'cleanup', label)
  assert.equal(result.readOnly, true, label)
  assert.deepEqual(result.aggregates, planAggregates(result.decisions), `${label}: aggregates match decisions`)
  assert.equal(result.aggregates.total, result.decisions.length, label)
}

/** @param {any} plan @param {string} category */
function categoryRows(plan, category) {
  return plan.decisions.filter((decision) => decision.category === category)
}

// ---------------------------------------------------------------------------
// Pure decision tables: abandoned A/B
// ---------------------------------------------------------------------------

test('pure abandoned A/B: includeAbandoned default-off keeps status-not-merged; opt-in true allows only clean proven-owned A remove and truly-missing B reconcile; enabled:false is auto-cleanup-disabled; danger reasons are never masked', () => {
  const row = (input) => {
    const result = planWorktree(input)
    assertConsistent(result)
    assert.equal(result.decisions.length, 1)
    return result.decisions[0]
  }
  const target = worktreeTarget('M1')
  const actor = activeWorker()

  // A: default-off and opt-in tables.
  expectRow(row({}), 'keep', 'status-not-merged')
  expectRow(row({ settings: OPTIN }), 'remove', 'eligible')
  expectRow(row({ settings: { ...OPTIN, enabled: false } }), 'keep', 'auto-cleanup-disabled')
  expectRow(row({ settings: { ...DEFAULTS, enabled: false } }), 'keep', 'auto-cleanup-disabled')
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { clean: { state: 'dirty' } }) }), 'keep', 'dirty')
  expectRow(row({ observation: abandonedObservation('M1', { clean: { state: 'dirty' } }) }), 'keep', 'dirty', { missionId: 'M1', path: path.resolve(target), category: 'worktree' })
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { clean: { state: 'unavailable' } }) }), 'keep', 'cleanliness-unavailable')
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { clean: { state: 'unavailable', reason: 'git-timeout' } }) }), 'keep', 'git-timeout')
  expectRow(row({ settings: OPTIN, registered: { available: false, reason: 'git-timeout', entries: [] } }), 'keep', 'git-timeout')
  expectRow(row({ settings: OPTIN, registered: registeredFor([]) }), 'keep', 'not-registered')
  expectRow(row({ settings: OPTIN, registered: registeredFor(['M1'], [{ branch: 'tower/other' }]) }), 'keep', 'not-registered')
  expectRow(row({ settings: OPTIN, registered: registeredFor(['M1'], [{ branch: null }]) }), 'keep', 'not-registered')
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { location: { state: 'symlink' } }) }), 'keep', 'ownership-unclear')
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { location: { state: 'other' } }) }), 'keep', 'not-registered')
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { location: { state: 'unavailable' } }) }), 'keep', 'directory-unavailable')
  expectRow(row({ settings: OPTIN, observation: null }), 'keep', 'directory-unavailable')
  expectRow(row({ settings: OPTIN, reservedKeys: [keyOf(target)] }), 'keep', 'ownership-unclear')
  const claimedByReview = planWorktree({ settings: OPTIN, roster: [reviewEntry({ missionId: 'M2', reviewCheckout: target })] })
  assertConsistent(claimedByReview, 'review checkout claims worktree path')
  expectRow(claimedByReview.decisions.find((decision) => decision.category === 'worktree'), 'keep', 'ownership-unclear')
  expectRow(claimedByReview.decisions.find((decision) => decision.category === 'review-checkout'), 'keep', 'ownership-unclear', { missionId: 'M2' })
  const duplicate = planWorktree({
    settings: OPTIN,
    missions: [
      abandonedMission('M1'),
      abandonedMission('M2', { worktree: { path: target, branch: branchFor('M2') } }),
    ],
    registered: registeredFor(['M1']),
  })
  assertConsistent(duplicate, 'duplicate abandoned A paths')
  assert.deepEqual(duplicate.decisions.map((decision) => [decision.missionId, decision.action, decision.reason]), [
    ['M1', 'keep', 'ownership-unclear'],
    ['M2', 'keep', 'ownership-unclear'],
  ])
  expectRow(row({ settings: OPTIN, mission: abandonedMission('M1', { worktree: { path: 'relative/M1', branch: branchFor('M1') } }) }), 'keep', 'ownership-unclear', { path: 'relative/M1' })
  expectRow(row({ settings: OPTIN, mission: abandonedMission('M1', { worktree: { path: target, branch: '' } }) }), 'keep', 'ownership-unclear')
  // Outside root: recorded and canonical outside.
  const outsideMission = abandonedMission('M1', { worktree: { path: path.join(OUTSIDE, 'M1'), branch: branchFor('M1') } })
  expectRow(row({
    settings: OPTIN,
    mission: outsideMission,
    observation: abandonedObservation('M1', { location: { state: 'directory', canonicalPath: path.join(OUTSIDE, 'M1') } }),
    registered: { available: true, reason: null, entries: [{ path: path.join(OUTSIDE, 'M1'), canonicalPath: path.join(OUTSIDE, 'M1'), branch: branchFor('M1'), head: null }] },
  }), 'keep', 'path-outside-root', { path: path.resolve(path.join(OUTSIDE, 'M1')) })
  expectRow(row({ canonicalRoot: null }), 'keep', 'root-unavailable')

  // No HEAD equals merged tip / merge evidence requirement for abandoned A:
  // the default abandonedObservation has no head, mergeParents or baseCommit;
  // even explicitly missing/different HEAD stays removable under opt-in.
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { head: null, mergeParents: null, baselineAncestor: null }) }), 'remove', 'eligible')
  expectRow(row({ settings: OPTIN, observation: abandonedObservation('M1', { head: SHA_OTHER }) }), 'remove', 'eligible')
  expectRow(row({ settings: OPTIN, mission: abandonedMission('M1', { worktree: { path: target, branch: branchFor('M1'), baseCommit: undefined }, mergedCommit: undefined }) }), 'remove', 'eligible')

  // Merged A keeps its own stricter rules: opt-in never relaxes them, and
  // includeAbandoned:false never blocks an otherwise eligible merged row.
  expectRow(row({ mission: mergedMission('M1'), observation: mergedObservation('M1'), settings: DEFAULTS }), 'remove', 'eligible')
  expectRow(row({ mission: mergedMission('M1'), observation: mergedObservation('M1'), settings: OPTIN }), 'remove', 'eligible')
  expectRow(row({ mission: mergedMission('M1'), observation: mergedObservation('M1', { head: null }), settings: OPTIN }), 'keep', 'merge-evidence-missing')
  expectRow(row({ mission: mergedMission('M1'), observation: mergedObservation('M1', { head: SHA_OTHER }), settings: OPTIN }), 'keep', 'head-moved')

  // B: truly missing directory, valid owned in-root record.
  const missing = { location: { state: 'missing', expectedCanonicalPath: target } }
  expectRow(row({ settings: OPTIN, observation: missing }), 'reconcile', 'eligible')
  expectRow(row({ settings: DEFAULTS, observation: missing }), 'keep', 'status-not-merged')
  expectRow(row({ settings: { ...OPTIN, enabled: false }, observation: missing }), 'keep', 'auto-cleanup-disabled')
  expectRow(row({ settings: { ...DEFAULTS, enabled: false }, observation: missing }), 'keep', 'auto-cleanup-disabled')
  expectRow(row({ settings: OPTIN, observation: { location: { state: 'missing', expectedCanonicalPath: null } } }), 'keep', 'directory-unavailable')
  expectRow(row({ settings: OPTIN, observation: { location: { state: 'missing', expectedCanonicalPath: path.join(OUTSIDE, 'M1') } } }), 'keep', 'path-outside-root')
  expectRow(row({ settings: OPTIN, mission: abandonedMission('M1', { worktree: { path: target, branch: branchFor('M1'), realPath: worktreeTarget('M2') } }), observation: missing }), 'keep', 'ownership-unclear')
  expectRow(row({ settings: OPTIN, observation: missing, reservedKeys: [keyOf(target)] }), 'keep', 'ownership-unclear')
  expectRow(row({ settings: OPTIN, observation: missing, registered: { available: false, reason: 'git-unavailable', entries: [] } }), 'keep', 'git-unavailable')
  expectRow(row({ settings: DEFAULTS, observation: missing, registered: { available: false, reason: 'worktree-list-failed', entries: [] } }), 'keep', 'worktree-list-failed')
  expectRow(row({ settings: OPTIN, mission: abandonedMission('M1', { worktree: { path: target, branch: '' } }), observation: missing }), 'keep', 'ownership-unclear')
  expectRow(row({ settings: OPTIN, mission: { id: 'M1', status: 'abandoned', kind: 'build', worktree: 'not-an-object' } }), 'keep', 'ownership-unclear', { path: null })
  const noWorktree = planWorktree({ settings: OPTIN, mission: { id: 'M1', status: 'abandoned', kind: 'build', worktree: null } })
  assertConsistent(noWorktree, 'worktree-less abandoned build is not an A/B row')
  assert.deepEqual(noWorktree.decisions, [])
  // Non-abandoned non-merged statuses stay status-not-merged even with opt-in.
  for (const status of ['planned', 'active', 'completed', 'blocked', 'paused']) {
    expectRow(row({ settings: OPTIN, mission: abandonedMission('M1', { status }) }), 'keep', 'status-not-merged')
  }
  // Roster row unreadable/absent catalog on A and B: never masks as gone.
  expectRow(row({ settings: OPTIN, roster: [actor], observation: abandonedObservation('M1', { liveness: { state: 'unavailable' } }) }), 'keep', 'liveness-unavailable')
  expectRow(row({ settings: OPTIN, roster: [actor], observation: { ...missing, liveness: { state: 'unavailable' } } }), 'keep', 'liveness-unavailable')
})

test('pure abandoned liveness matrix: live/quiet/unknown keep live-owner, gone authorizes, unavailable/missing keep liveness-unavailable, terminal rows and no rows are no obstacle', () => {
  const actor = activeWorker()
  const states = [
    ['gone', 'remove', 'eligible', 'keep', 'status-not-merged'],
    ['live', 'keep', 'live-owner', 'keep', 'live-owner'],
    ['quiet', 'keep', 'live-owner', 'keep', 'live-owner'],
    ['unknown', 'keep', 'live-owner', 'keep', 'live-owner'],
    ['unavailable', 'keep', 'liveness-unavailable', 'keep', 'liveness-unavailable'],
  ]
  for (const [livenessState, optAction, optReason, offAction, offReason] of states) {
    const result = planWorktree({
      settings: OPTIN,
      roster: [actor],
      observation: abandonedObservation('M1', { liveness: { state: livenessState } }),
    })
    assertConsistent(result, `opt-in ${livenessState}`)
    assert.equal(result.decisions[0].action, optAction, `opt-in ${livenessState}`)
    assert.equal(result.decisions[0].reason, optReason, `opt-in ${livenessState}`)
    const off = planWorktree({
      settings: DEFAULTS,
      roster: [actor],
      observation: abandonedObservation('M1', { liveness: { state: livenessState } }),
    })
    assert.equal(off.decisions[0].action, offAction, `default-off ${livenessState}`)
    assert.equal(off.decisions[0].reason, offReason, `default-off ${livenessState}`)
  }
  // Missing normalized liveness with a non-terminal row is unavailable, never gone.
  for (const liveness of [undefined, null, {}, { state: 'weird' }]) {
    const result = planWorktree({
      settings: OPTIN,
      roster: [actor],
      observation: abandonedObservation('M1', liveness === undefined ? {} : { liveness }),
    })
    expectRow(result.decisions[0], 'keep', 'liveness-unavailable')
  }
  // No roster rows / only terminal rows / rows for another mission: no obstacle.
  expectRow(planWorktree({ settings: OPTIN, roster: [] }).decisions[0], 'remove', 'eligible')
  for (const terminal of ['inactive', 'retired', 'failed', 'interrupted', 'missing', 'stale']) {
    expectRow(planWorktree({ settings: OPTIN, roster: [activeWorker({ state: terminal })] }).decisions[0], 'remove', 'eligible')
  }
  expectRow(planWorktree({ settings: OPTIN, roster: [activeWorker({ missionId: 'M2' })] }).decisions[0], 'remove', 'eligible')
  // Mixed terminal + one non-terminal row still needs the proof for the latter.
  const mixed = planWorktree({
    settings: OPTIN,
    roster: [activeWorker({ agentId: 'agent-terminal', state: 'inactive' }), actor],
    observation: abandonedObservation('M1', { liveness: { state: 'live' } }),
  })
  expectRow(mixed.decisions[0], 'keep', 'live-owner')
  // B shares the same gate.
  const missing = { location: { state: 'missing', expectedCanonicalPath: worktreeTarget('M1') } }
  for (const [livenessState, action, reason] of [['gone', 'reconcile', 'eligible'], ['live', 'keep', 'live-owner'], ['quiet', 'keep', 'live-owner'], ['unknown', 'keep', 'live-owner'], ['unavailable', 'keep', 'liveness-unavailable']]) {
    const result = planWorktree({ settings: OPTIN, roster: [actor], observation: { ...missing, liveness: { state: livenessState } } })
    assert.equal(result.decisions[0].action, action, `B ${livenessState}`)
    assert.equal(result.decisions[0].reason, reason, `B ${livenessState}`)
  }
  // Pure helper checks shared vocabulary.
  assert.deepEqual(nonTerminalRosterRowsFor([actor, activeWorker({ name: 'x', agentId: 'agent-x', state: 'retired' })], 'M1').map((entry) => entry.agentId), ['agent-worker-1'])
  assert.equal(abandonedRosterRowKey(actor), 'agent:agent-worker-1')
  assert.equal(abandonedRosterRowKey({ name: 'nameless-agent' }, 3), 'name:nameless-agent')
  assert.equal(abandonedRosterRowKey({}, 4), 'row:4')
  assert.equal(abandonedLivenessKeepReason([actor], 'M1', { state: 'gone' }, CLEANUP_PLAN_REASONS), null)
  assert.equal(abandonedLivenessKeepReason([actor], 'M1', { state: 'quiet' }, CLEANUP_PLAN_REASONS), CLEANUP_PLAN_REASONS.liveOwner)
  assert.equal(abandonedLivenessKeepReason([actor], 'M1', null, CLEANUP_PLAN_REASONS), CLEANUP_PLAN_REASONS.livenessUnavailable)
})

test('pure abandoned D: opt-in plus includeReviewCheckouts dependency, active/reserved/no-live-owner/dirty/detached/disposable, liveness matrix and merged/other-status regressions', () => {
  const target = path.join(ROOT, 'review-M1')
  const row = (input) => {
    const result = planReview(input)
    assertConsistent(result)
    assert.equal(result.decisions.length, 1)
    return result.decisions[0]
  }
  const basePath = { missionId: 'M1', path: path.resolve(target), category: 'review-checkout' }
  expectRow(row({}), 'keep', 'status-not-merged', basePath)
  expectRow(row({ settings: OPTIN }), 'remove', 'eligible', basePath)
  expectRow(row({ settings: { ...OPTIN, includeReviewCheckouts: false } }), 'keep', 'category-disabled', basePath)
  expectRow(row({ settings: { ...OPTIN, enabled: false } }), 'keep', 'auto-cleanup-disabled', basePath)
  expectRow(row({ settings: { ...OPTIN, enabled: false, includeReviewCheckouts: false } }), 'keep', 'auto-cleanup-disabled', basePath)
  expectRow(row({ settings: { ...DEFAULTS, enabled: false } }), 'keep', 'auto-cleanup-disabled', basePath)

  // Dirty/detached are never consulted for D; missing reconciles under opt-in.
  expectRow(row({ settings: OPTIN, observation: { location: { state: 'directory', canonicalPath: target }, clean: { state: 'dirty' }, head: null, branch: null } }), 'remove', 'eligible', basePath)
  expectRow(row({ settings: OPTIN, registered: { available: true, reason: null, entries: [{ path: target, canonicalPath: target, branch: null, head: null }] } }), 'remove', 'eligible', basePath)
  expectRow(row({ settings: OPTIN, observation: { location: { state: 'missing', expectedCanonicalPath: target } } }), 'reconcile', 'eligible', basePath)
  expectRow(row({ settings: OPTIN, observation: { location: { state: 'missing', expectedCanonicalPath: target } }, registered: { available: false, reason: 'git-timeout', entries: [] } }), 'keep', 'git-timeout', basePath)
  expectRow(row({ settings: { ...OPTIN, includeReviewCheckouts: false }, observation: { location: { state: 'missing', expectedCanonicalPath: target } } }), 'keep', 'category-disabled', basePath)
  expectRow(row({ observation: { location: { state: 'missing', expectedCanonicalPath: target } } }), 'keep', 'status-not-merged', basePath)

  // Active/reserved entries, provision reservations and ownership hazards are
  // never masked by either the default-off opt-in or an explicit opt-in.
  for (const settings of [DEFAULTS, OPTIN]) {
    expectRow(row({ settings, entry: { state: 'active' } }), 'keep', 'review-checkout-active', basePath)
    expectRow(row({ settings, entry: { state: 'reserved' } }), 'keep', 'active-reservation', basePath)
    expectRow(row({ settings, entry: { state: 'running' } }), 'keep', 'ownership-unclear', basePath)
    expectRow(row({ settings, reservedKeys: [keyOf(target)] }), 'keep', 'active-reservation', basePath)
    const conflict = planReview({ settings, roster: [reviewEntry({ name: 'other-reviewer', missionId: 'M999', reviewCheckout: target }), reviewEntry()] })
    assert.deepEqual(conflict.decisions.map((decision) => [decision.action, decision.reason]), [['keep', 'ownership-unclear'], ['keep', 'ownership-unclear']])
    expectRow(row({ settings, registered: registeredFor([]) }), 'keep', 'not-registered', basePath)
    expectRow(row({ settings, registered: { available: false, reason: 'worktree-list-failed', entries: [] }, entry: { missionId: 'M1' }, mission: { status: 'abandoned' } }), 'keep', 'worktree-list-failed', basePath)
    expectRow(row({ settings, observation: { location: { state: 'symlink' } } }), 'keep', 'ownership-unclear', basePath)
    expectRow(row({ settings, observation: { location: { state: 'unavailable' } } }), 'keep', 'directory-unavailable', basePath)
    expectRow(row({ settings, observation: { location: { state: 'directory', canonicalPath: path.join(OUTSIDE, 'review-M1') } } }), 'keep', 'path-outside-root', basePath)
    expectRow(row({ settings, entry: { missionId: 'M999' } }), 'keep', 'ownership-unclear', { missionId: 'M999', path: path.resolve(target), category: 'review-checkout' })
  }
  // Duplicate mission ids remain ambiguous.
  expectRow(row({ settings: OPTIN, missions: [{ id: 'M1', status: 'abandoned' }, { id: 'M1', status: 'abandoned' }] }), 'keep', 'ownership-unclear', basePath)
  expectRow(row({ settings: OPTIN, mission: null }), 'keep', 'ownership-unclear', basePath)

  // Liveness matrix: the review entry itself is inactive/terminal, so an extra
  // non-terminal worker row is what requires a proven-gone catalog reading.
  for (const livenessState of ['live', 'quiet', 'unknown']) {
    expectRow(row({ settings: OPTIN, roster: [reviewEntry(), activeWorker()], observation: { location: { state: 'directory', canonicalPath: target }, liveness: { state: livenessState } } }), 'keep', 'live-owner', basePath)
  }
  for (const liveness of [{ state: 'unavailable' }, undefined, { state: 'weird' }]) {
    expectRow(row({ settings: OPTIN, roster: [reviewEntry(), activeWorker()], observation: { location: { state: 'directory', canonicalPath: target }, ...(liveness === undefined ? {} : { liveness }) } }), 'keep', 'liveness-unavailable', basePath)
  }
  expectRow(row({ settings: OPTIN, roster: [reviewEntry(), activeWorker()], observation: { location: { state: 'directory', canonicalPath: target }, liveness: { state: 'gone' } } }), 'remove', 'eligible', basePath)
  expectRow(row({ roster: [reviewEntry(), activeWorker()], observation: { location: { state: 'directory', canonicalPath: target }, liveness: { state: 'live' } } }), 'keep', 'live-owner', basePath)
  expectRow(row({ roster: [reviewEntry(), activeWorker()], observation: { location: { state: 'directory', canonicalPath: target }, liveness: { state: 'gone' } } }), 'keep', 'status-not-merged', basePath)
  expectRow(row({ settings: OPTIN, roster: [reviewEntry(), activeWorker({ state: 'retired' })] }), 'remove', 'eligible', basePath)
  expectRow(row({ settings: OPTIN, roster: [reviewEntry(), activeWorker({ missionId: 'M2' })] }), 'remove', 'eligible', basePath)
  // Liveness is reported before missing-directory evidence on abandoned D.
  expectRow(row({ settings: OPTIN, roster: [reviewEntry(), activeWorker()], observation: { location: { state: 'missing', expectedCanonicalPath: target }, liveness: { state: 'live' } } }), 'keep', 'live-owner', basePath)

  // Merged D keeps its existing rules: liveness and includeAbandoned ignored.
  expectRow(row({ mission: { status: 'merged' }, roster: [reviewEntry(), activeWorker()] }), 'remove', 'eligible', basePath)
  expectRow(row({ mission: { status: 'merged' }, settings: OPTIN }), 'remove', 'eligible', basePath)
  expectRow(row({ mission: { status: 'merged' }, settings: { ...DEFAULTS, includeReviewCheckouts: false } }), 'keep', 'category-disabled', basePath)
  for (const status of ['planned', 'active', 'completed', 'blocked', 'paused']) {
    expectRow(row({ settings: OPTIN, mission: { status } }), 'keep', 'status-not-merged', basePath)
  }
})

test('pure C symmetry: abandoned survey sandboxes keep working on includeSandboxes alone, identical to completed surveys and independent of includeAbandoned/includeReviewCheckouts/includeLeftovers', () => {
  const sandboxTarget = path.join(ROOT, 'M1-sandbox')
  const registered = { available: true, reason: null, entries: [{ path: sandboxTarget, canonicalPath: sandboxTarget, branch: null, head: READ }] }
  const run = (status, settings, liveness = { state: 'gone' }) => {
    const mission = { id: 'M1', kind: 'survey', title: 'M1', status, updatedAt: T0, ...(status === 'abandoned' ? { abandonedAt: T0 } : {}), sandbox: sandboxTarget }
    const result = buildCleanupPlan({
      state: { missions: [mission], roster: [] },
      settings,
      root: ROOT,
      canonicalRoot: ROOT,
      reservedKeys: [],
      observations: { registered, sandboxes: { M1: { location: { state: 'directory', canonicalPath: sandboxTarget }, liveness } } },
    })
    assertConsistent(result, `C ${status}`)
    assert.equal(result.decisions.length, 1)
    return result.decisions[0]
  }
  const combos = [
    [DEFAULTS, 'remove', 'eligible'],
    [{ ...DEFAULTS, includeAbandoned: true }, 'remove', 'eligible'],
    [{ ...DEFAULTS, includeAbandoned: false, includeSandboxes: true, includeReviewCheckouts: false, includeLeftovers: false }, 'remove', 'eligible'],
    [{ ...DEFAULTS, includeAbandoned: false, includeSandboxes: false }, 'keep', 'category-disabled'],
    [{ ...DEFAULTS, includeAbandoned: true, includeSandboxes: false }, 'keep', 'category-disabled'],
    [{ ...DEFAULTS, enabled: false }, 'keep', 'auto-cleanup-disabled'],
    [{ ...DEFAULTS, enabled: false, includeSandboxes: false, includeAbandoned: true }, 'keep', 'auto-cleanup-disabled'],
  ]
  for (const [settings, action, reason] of combos) {
    const completed = run('completed', settings)
    const abandoned = run('abandoned', settings)
    assert.equal(completed.action, action)
    assert.equal(completed.reason, reason)
    assert.deepEqual(abandoned, completed, 'abandoned survey sandbox decision is identical to completed')
  }
  for (const status of ['completed', 'abandoned']) {
    const live = run(status, DEFAULTS, { state: 'live' })
    assert.equal(live.action, 'keep')
    assert.equal(live.reason, 'live-owner')
    const unavailable = run(status, OPTIN, { state: 'unavailable' })
    assert.equal(unavailable.action, 'keep')
    assert.equal(unavailable.reason, 'liveness-unavailable')
  }
})

test('pure combined aggregates and activity projection: default-off keeps abandoned rows with honest reasons while C stays executable; opt-in turns only eligible abandoned A/B/D rows into remove/reconcile with exact counts', () => {
  const targetM2 = worktreeTarget('M2')
  const targetM4 = path.join(ROOT, 'missing-M4')
  const reviewM5 = path.join(ROOT, 'review-M5')
  const sandboxM6 = path.join(ROOT, 'M6-sandbox')
  const missions = [
    mergedMission('M1'),
    abandonedMission('M2'),
    abandonedMission('M3'),
    abandonedMission('M4', { kind: 'artifact', worktree: { path: targetM4, branch: branchFor('M4') } }),
    { id: 'M5', kind: 'artifact', title: 'M5', status: 'abandoned', abandonedAt: T0, updatedAt: T0 },
    { id: 'M6', kind: 'survey', title: 'M6', status: 'completed', updatedAt: T0, sandbox: sandboxM6 },
    abandonedMission('M7', { status: 'planned', worktreeRemovedAt: undefined }),
  ]
  const roster = [reviewEntry({ name: 'reviewer-M5', missionId: 'M5', reviewCheckout: reviewM5 })]
  const observations = {
    registered: {
      available: true,
      reason: null,
      entries: [
        { path: worktreeTarget('M1'), canonicalPath: worktreeTarget('M1'), branch: branchFor('M1'), head: SHA_TIP },
        { path: targetM2, canonicalPath: targetM2, branch: branchFor('M2'), head: null },
        { path: worktreeTarget('M3'), canonicalPath: worktreeTarget('M3'), branch: branchFor('M3'), head: null },
        { path: sandboxM6, canonicalPath: sandboxM6, branch: null, head: READ },
        { path: reviewM5, canonicalPath: reviewM5, branch: null, head: null },
      ],
    },
    missions: {
      M1: mergedObservation('M1'),
      M2: abandonedObservation('M2'),
      M3: abandonedObservation('M3', { clean: { state: 'dirty' } }),
      M4: { location: { state: 'missing', expectedCanonicalPath: targetM4 } },
      M7: { landed: false },
    },
    sandboxes: { M6: { location: { state: 'directory', canonicalPath: sandboxM6 }, liveness: { state: 'gone' } } },
    reviewCheckouts: { 'reviewer-M5': { location: { state: 'directory', canonicalPath: reviewM5 }, liveness: { state: 'gone' } } },
  }
  const build = (settings) => buildCleanupPlan({ state: { missions, roster }, settings, root: ROOT, canonicalRoot: ROOT, reservedKeys: [], observations })

  const optIn = build(OPTIN)
  assertConsistent(optIn, 'combined opt-in')
  assert.deepEqual(optIn.decisions.map((row) => [row.category, row.missionId, row.action, row.reason]), [
    ['worktree', 'M1', 'remove', 'eligible'],
    ['worktree', 'M2', 'remove', 'eligible'],
    ['worktree', 'M3', 'keep', 'dirty'],
    ['worktree', 'M4', 'reconcile', 'eligible'],
    ['sandbox', 'M6', 'remove', 'eligible'],
    ['worktree', 'M7', 'keep', 'status-not-merged'],
    ['review-checkout', 'M5', 'remove', 'eligible'],
  ])
  assert.deepEqual(optIn.aggregates, {
    total: 7,
    byCategory: { worktree: 5, sandbox: 1, 'review-checkout': 1, leftover: 0 },
    byAction: { remove: 4, reconcile: 1, keep: 2 },
    byReason: { ...Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0])), eligible: 5, dirty: 1, 'status-not-merged': 1 },
    byAdvisory: { 'landed-unrecorded': 0 },
  })

  const defaultOff = build(DEFAULTS)
  assertConsistent(defaultOff, 'combined default-off')
  assert.deepEqual(defaultOff.decisions.map((row) => [row.category, row.missionId, row.action, row.reason, row.advisories]), [
    ['worktree', 'M1', 'remove', 'eligible', []],
    ['worktree', 'M2', 'keep', 'status-not-merged', []],
    ['worktree', 'M3', 'keep', 'dirty', []],
    ['worktree', 'M4', 'keep', 'status-not-merged', []],
    ['sandbox', 'M6', 'remove', 'eligible', []],
    ['worktree', 'M7', 'keep', 'status-not-merged', []],
    ['review-checkout', 'M5', 'keep', 'status-not-merged', []],
  ])
  assert.deepEqual(defaultOff.aggregates, {
    total: 7,
    byCategory: { worktree: 5, sandbox: 1, 'review-checkout': 1, leftover: 0 },
    byAction: { remove: 2, reconcile: 0, keep: 5 },
    byReason: { ...Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0])), eligible: 2, dirty: 1, 'status-not-merged': 4 },
    byAdvisory: { 'landed-unrecorded': 0 },
  })

  // #411 category F is independent: an observed leftover row is unaffected by
  // includeAbandoned and joins the same aggregate table.
  const withLeftover = buildCleanupPlan({
    state: { missions: [abandonedMission('M1', { status: 'planned' })], roster: [] },
    settings: { ...DEFAULTS, includeLeftovers: false },
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredFor([]), missions: {}, leftovers: { entries: [{ name: 'empty-shell', path: path.join(ROOT, 'empty-shell'), state: 'directory', canonicalPath: path.join(ROOT, 'empty-shell'), childrenAvailable: true, children: [] }] } },
  })
  assertConsistent(withLeftover, 'F independent')
  assert.deepEqual(withLeftover.decisions.map((row) => [row.category, row.action, row.reason]), [
    ['worktree', 'keep', 'status-not-merged'],
    ['leftover', 'keep', 'category-disabled'],
  ])

  // Pure bounded activity projection shares the existing category/outcome vocabulary.
  const rows = [
    buildCleanupActivity({ at: 1, text: 'abandoned removed', category: 'worktree', missionId: 'M2', path: targetM2, outcome: 'removed', branch: { name: 'tower/m2', outcome: 'deleted' } }),
    buildCleanupActivity({ at: 2, text: 'abandoned reconciled', category: 'worktree', missionId: 'M4', path: targetM4, outcome: 'reconciled', branch: { name: 'tower/m4', outcome: 'retained', error: 'not merged' } }),
    buildCleanupActivity({ at: 3, text: 'abandoned failed', category: 'worktree', missionId: 'M2', path: targetM2, outcome: 'failed', reason: 'removal-refused', error: 'x'.repeat(600) }),
    buildCleanupActivity({ at: 4, text: 'abandoned review removed', category: 'review-checkout', missionId: 'M5', path: reviewM5, outcome: 'removed' }),
  ]
  const report = cleanupActivityReport(rows, { limit: 200 })
  assert.equal(report.events.length, 4)
  assert.equal(report.events[2].error.length, 400)
  assert.deepEqual(report.totals, { removed: 2, reconciled: 1, failed: 1 })
  assert.deepEqual(report.branches, { deleted: 1, retained: 1 })
  assert.deepEqual(report.byCategory.worktree, { removed: 1, reconciled: 1, failed: 1 })
  assert.deepEqual(report.byCategory['review-checkout'], { removed: 1, reconciled: 0, failed: 0 })
})

test('pure state-lock ownership rechecks for abandoned A/B/D: opt-in gate, proven-gone roster snapshot, alias-spelled new claims/reservations and canonical extra claim keys', () => {
  const target = worktreeTarget('M1')
  const base = {
    missionId: 'M1',
    expectedPath: target,
    expectedBranch: branchFor('M1'),
    targetKey: keyOf(target),
    root: ROOT,
    canonicalRoot: ROOT,
  }
  const mission = { id: 'M1', status: 'abandoned', worktree: { path: target, branch: branchFor('M1') } }
  const worker = activeWorker({ agentId: 'agent-one' })
  const state = { missions: [mission], roster: [worker] }
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state }), { ok: false, reason: 'status-not-merged' }, 'abandoned requires explicit opt-in')
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state, allowAbandoned: false }), { ok: false, reason: 'status-not-merged' })
  assert.equal(cleanupWorktreeRecordOwnership({ ...base, state, allowAbandoned: true, allowedRosterKeys: abandonedMissionRosterKeys(state, 'M1') }).ok, true)
  assert.deepEqual(abandonedMissionRosterKeys(state, 'M1'), ['agent:agent-one'])
  // A new non-terminal roster row not in the proven-gone snapshot denies the stamp.
  const newOwner = { ...state, roster: [worker, activeWorker({ name: 'worker-two', agentId: 'agent-two' })] }
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state: newOwner, allowAbandoned: true, allowedRosterKeys: ['agent:agent-one'] }), { ok: false, reason: 'live-owner' })
  assert.equal(cleanupWorktreeRecordOwnership({ ...base, state: newOwner, allowAbandoned: true, allowedRosterKeys: ['agent:agent-one', 'agent:agent-two'] }).ok, true)
  // Terminal rows are irrelevant and disappearing rows never deny the stamp.
  const terminal = { ...state, roster: [worker, activeWorker({ name: 'worker-retired', agentId: 'agent-retired', state: 'retired' })] }
  assert.deepEqual(abandonedMissionRosterKeys(terminal, 'M1'), ['agent:agent-one'])
  assert.equal(cleanupWorktreeRecordOwnership({ ...base, state: terminal, allowAbandoned: true, allowedRosterKeys: ['agent:agent-one'] }).ok, true)
  assert.equal(cleanupWorktreeRecordOwnership({ ...base, state: { missions: [mission], roster: [] }, allowAbandoned: true, allowedRosterKeys: ['agent:agent-one'] }).ok, true)
  // New reservation or other claim on the target denies the write.
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state, reservedKeys: [keyOf(target)], allowAbandoned: true }), { ok: false, reason: 'ownership-unclear' })
  const otherClaim = { missions: [mission, { id: 'M2', status: 'completed', sandbox: target }], roster: [] }
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state: otherClaim, allowAbandoned: true }), { ok: false, reason: 'ownership-unclear' })
  // Merged missions keep working without the opt-in flag.
  const merged = { id: 'M1', status: 'merged', worktree: { path: target, branch: branchFor('M1') } }
  assert.equal(cleanupWorktreeRecordOwnership({ ...base, state: { missions: [merged] } }).ok, true)
  // A merged mission whose fresh status became abandoned is not stamped by the merged path.
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state: { missions: [{ ...merged, status: 'abandoned' }] } }), { ok: false, reason: 'status-not-merged' })

  // F342-1 alias expansion in the worktree ownership recheck: configured root
  // ALIAS_ROOT -> canonical ROOT. A new claim/reservation spelled through the
  // configured alias cannot bypass ownership of the canonical target.
  const aliasedBase = {
    missionId: 'M1',
    expectedPath: target,
    expectedBranch: branchFor('M1'),
    targetKey: keyOf(target),
    root: ALIAS_ROOT,
    canonicalRoot: ROOT,
    state: { missions: [mission] },
  }
  const aliasSpelling = path.join(ALIAS_ROOT, 'M1')
  assert.equal(cleanupWorktreeRecordOwnership({ ...aliasedBase, allowAbandoned: true }).ok, true, 'baseline canonical record inside canonical root')
  assert.deepEqual(
    cleanupWorktreeRecordOwnership({ ...aliasedBase, allowAbandoned: true, reservedKeys: [keyOf(aliasSpelling)] }),
    { ok: false, reason: 'ownership-unclear' },
    'alias-spelled reservation blocks the canonical target',
  )
  const aliasClaim = {
    missions: [mission, { id: 'M2', status: 'active', worktree: { path: aliasSpelling, branch: 'tower/m2' } }],
    roster: [],
  }
  assert.deepEqual(
    cleanupWorktreeRecordOwnership({ ...aliasedBase, state: aliasClaim, allowAbandoned: true }),
    { ok: false, reason: 'ownership-unclear' },
    'alias-spelled worktree claim blocks the canonical record',
  )
  // Unsupported third alias spelling: runtime passes its canonical claim key
  // through extraClaimKeys (M342 pattern) and it denies ownership too.
  assert.equal(cleanupWorktreeRecordOwnership({ ...base, state, allowAbandoned: true, extraClaimKeys: [{ owner: 'worktree:1', key: keyOf(target) }] }).ok, false)
  assert.deepEqual(cleanupWorktreeRecordOwnership({ ...base, state, allowAbandoned: true, extraClaimKeys: [{ owner: 'worktree:1', key: keyOf(target) }] }), { ok: false, reason: 'ownership-unclear' })

  // D ownership recheck accepts abandoned only with allowAbandoned and refuses
  // a fresh non-terminal roster row beyond the proven-gone snapshot.
  const reviewTarget = path.join(ROOT, 'review-M1')
  const reviewMission = { id: 'M1', status: 'abandoned' }
  const reviewWorker = activeWorker({ agentId: 'agent-reviewer-watch', missionId: 'M1' })
  const dBase = {
    missionId: 'M1',
    rosterName: 'reviewer-1',
    expectedPath: reviewTarget,
    targetKey: keyOf(reviewTarget),
    root: ROOT,
    canonicalRoot: ROOT,
  }
  const dState = { missions: [reviewMission], roster: [reviewEntry({ reviewCheckout: reviewTarget }), reviewWorker] }
  assert.deepEqual(cleanupReviewCheckoutRecordOwnership({ ...dBase, state: dState }), { ok: false, reason: 'status-not-merged' })
  assert.equal(cleanupReviewCheckoutRecordOwnership({ ...dBase, state: dState, allowAbandoned: true, allowedRosterKeys: ['agent:agent-reviewer-watch'] }).ok, true)
  const dNew = { ...dState, roster: [...dState.roster, activeWorker({ name: 'worker-new', agentId: 'agent-new', missionId: 'M1' })] }
  assert.deepEqual(cleanupReviewCheckoutRecordOwnership({ ...dBase, state: dNew, allowAbandoned: true, allowedRosterKeys: ['agent:agent-reviewer-watch'] }), { ok: false, reason: 'live-owner' })
  const dMerged = { missions: [{ id: 'M1', status: 'merged' }], roster: [reviewEntry({ reviewCheckout: reviewTarget }), reviewWorker] }
  assert.equal(cleanupReviewCheckoutRecordOwnership({ ...dBase, state: dMerged }).ok, true, 'merged D still ignores liveness roster rows')
  assert.deepEqual(
    cleanupReviewCheckoutRecordOwnership({ ...dBase, state: dState, allowAbandoned: true, reservedKeys: [keyOf(path.join(ALIAS_ROOT, 'review-M1'))], root: ALIAS_ROOT, canonicalRoot: ROOT }),
    { ok: false, reason: 'active-reservation' },
    'alias-spelled reservation on an abandoned review checkout is never cleared',
  )
})

test('pure liveness normalization reuses existing rules for abandoned A/B/D: gone authorizes, live/quiet/unknown keep live-owner, unreadable catalog keeps liveness-unavailable, terminal/no rows are gone', () => {
  const row = activeWorker({ agentId: 'agent-m1', parentSessionId: 'parent-m1', missionId: 'M1', lastObservedAt: T0 })
  const options = { now: () => T0 + 250, quietAfterMs: 30_000 }
  const state = { roster: [row], attempts: [{ attemptId: 'attempt-1', missionId: 'M1', rosterName: 'worker-1', agentId: 'agent-m1', startedAt: T0 - 1000, state: 'started' }] }
  assert.deepEqual(normalizeAbandonedLiveness({ roster: [] }, 'M1', { available: false, observation: null }, options), { state: 'gone' })
  assert.deepEqual(normalizeAbandonedLiveness({ roster: [activeWorker({ state: 'inactive' })] }, 'M1', { available: false, observation: null }, options), { state: 'gone' })
  assert.equal(normalizeAbandonedLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'running' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options).state, 'live')
  const quiet = normalizeAbandonedLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'unknown' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options)
  assert.equal(quiet.state, 'live')
  assert.equal(quiet.verdict, 'quiet')
  const unknown = normalizeAbandonedLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'idle' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options)
  assert.equal(unknown.state, 'live', 'unknown verdict with an authoritative catalog stays a conservative live-owner keep')
  assert.equal(normalizeAbandonedLiveness(state, 'M1', { available: false, observation: null }, options).state, 'unavailable')
  assert.equal(normalizeAbandonedLiveness(state, 'M1', { available: true, observation: { activity: {}, parentStatus: { 'parent-m1': 'unavailable: boom' }, parentAuthoritative: { 'parent-m1': false } } }, options).state, 'unavailable')
  assert.equal(normalizeAbandonedLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'inactive' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options).state, 'gone')
  assert.equal(normalizeAbandonedLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'missing' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options).state, 'gone')
  // C normalization is unchanged by #412.
  assert.equal(normalizeSandboxLiveness(state, 'M1', { available: true, observation: { activity: { 'agent-m1': 'unknown' }, parentStatus: { 'parent-m1': 'ok' }, parentAuthoritative: { 'parent-m1': true } } }, options).state, 'live')
  assert.equal(normalizeSandboxLiveness(state, 'M1', { available: false, observation: null }, options).state, 'unavailable')
})

// ---------------------------------------------------------------------------
// Mutation proofs for decisive guards
// ---------------------------------------------------------------------------

async function loadMutatedPlan(mutate) {
  const planUrl = new URL('../domain/integration/cleanup-plan.js', import.meta.url)
  const source = fs.readFileSync(planUrl, 'utf8')
  const mutated = mutate(source).replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, planUrl).href}'`)
  assert.notEqual(mutated, source, 'mutation must change the pure plan source')
  return import(`data:text/javascript;base64,${Buffer.from(mutated, 'utf8').toString('base64')}`)
}

async function loadMutatedReviewPlan(mutate) {
  const dUrl = new URL('../domain/integration/cleanup-review-checkout.js', import.meta.url)
  const dSource = fs.readFileSync(dUrl, 'utf8')
  const dMutated = mutate(dSource).replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, dUrl).href}'`)
  assert.notEqual(dMutated, dSource, 'mutation must change the pure D rules source')
  const dModuleUrl = `data:text/javascript;base64,${Buffer.from(dMutated, 'utf8').toString('base64')}`
  const planUrl = new URL('../domain/integration/cleanup-plan.js', import.meta.url)
  const planSource = fs.readFileSync(planUrl, 'utf8')
  const dSpecifier = "from './cleanup-review-checkout.js'"
  assert.equal(planSource.split(dSpecifier).length - 1, 1)
  const planMutated = planSource
    .replace(dSpecifier, `from '${dModuleUrl}'`)
    .replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, planUrl).href}'`)
  return import(`data:text/javascript;base64,${Buffer.from(planMutated, 'utf8').toString('base64')}`)
}

test('mutation proof: removing the abandoned includeAbandoned opt-in guard, the liveness gate or the dirty/clean guards turns a protected abandoned row executable', async () => {
  // 1. A/B includeAbandoned guard: default false must keep status-not-merged.
  const guard = '      if (abandonedMission && settings.includeAbandoned !== true) return keepNotMerged(CLEANUP_PLAN_REASONS.statusNotMerged)'
  assert.equal(fs.readFileSync(new URL('../domain/integration/cleanup-plan.js', import.meta.url), 'utf8').split(guard).length - 1, 1, 'the A/B includeAbandoned guard is a single load-bearing line')
  const input = {
    state: { missions: [abandonedMission('M1')], roster: [] },
    settings: { ...DEFAULTS },
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredFor(['M1']), missions: { M1: abandonedObservation('M1') } },
  }
  assert.equal(buildCleanupPlan(input).decisions[0].reason, CLEANUP_PLAN_REASONS.statusNotMerged)
  const mutantOptIn = await loadMutatedPlan((source) => source.replace(guard, '      if (false && abandonedMission) return keepNotMerged(CLEANUP_PLAN_REASONS.statusNotMerged)'))
  const mutatedOptIn = mutantOptIn.buildCleanupPlan(input)
  assert.equal(mutatedOptIn.decisions[0].action, 'remove')
  assert.equal(mutatedOptIn.decisions[0].reason, 'eligible')
  // 2. liveness guard: live owner must keep live-owner.
  const livenessGuard = '      if (livenessReason) { decisions.push(keep(livenessReason)); continue }'
  const liveInput = {
    ...input,
    settings: { ...OPTIN },
    state: { missions: [abandonedMission('M1')], roster: [activeWorker()] },
    observations: { registered: registeredFor(['M1']), missions: { M1: abandonedObservation('M1', { liveness: { state: 'live' } }) } },
  }
  assert.equal(buildCleanupPlan(liveInput).decisions[0].reason, CLEANUP_PLAN_REASONS.liveOwner)
  const mutantLive = await loadMutatedPlan((source) => {
    assert.equal(source.split(livenessGuard).length - 1, 1, 'the A/B abandoned liveness guard is a single load-bearing line')
    return source.replace(livenessGuard, '      if (false) { decisions.push(keep(livenessReason)); continue }')
  })
  const mutatedLive = mutantLive.buildCleanupPlan(liveInput)
  assert.equal(mutatedLive.decisions[0].action, 'remove')
  assert.equal(mutatedLive.decisions[0].reason, 'eligible')
  // 3. Dirty/clean guards: dirty abandoned A must never become removable.
  const dirtyInput = {
    ...liveInput,
    state: { missions: [abandonedMission('M1')], roster: [] },
    observations: { registered: registeredFor(['M1']), missions: { M1: abandonedObservation('M1', { clean: { state: 'dirty' } }) } },
  }
  assert.equal(buildCleanupPlan(dirtyInput).decisions[0].reason, CLEANUP_PLAN_REASONS.dirty)
  const mutantDirty = await loadMutatedPlan((source) => {
    const dirtyGuard = "      if (clean.state === 'dirty') {"
    const cleanOnlyGuard = "      if (clean.state !== 'clean') {"
    assert.equal(source.split(dirtyGuard).length - 1, 1)
    assert.equal(source.split(cleanOnlyGuard).length - 1, 1)
    return source.replace(dirtyGuard, '      if (false && clean.state === \'dirty\') {').replace(cleanOnlyGuard, "      if (false && clean.state !== 'clean') {")
  })
  const mutatedDirty = mutantDirty.buildCleanupPlan(dirtyInput)
  assert.equal(mutatedDirty.decisions[0].action, 'remove')
  assert.equal(mutatedDirty.decisions[0].reason, 'eligible')
})

test('mutation proof: removing the abandoned D includeAbandoned or liveness guard turns protected abandoned review checkouts executable', async () => {
  const target = path.join(ROOT, 'review-M1')
  const dInput = (settings, roster, liveness) => ({
    state: { missions: [{ id: 'M1', kind: 'build', status: 'abandoned', abandonedAt: T0 }], roster },
    settings,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: {
      registered: { available: true, reason: null, entries: [{ path: target, canonicalPath: target, branch: null, head: null }] },
      reviewCheckouts: { 'reviewer-1': { location: { state: 'directory', canonicalPath: target }, liveness } },
    },
  })
  const guard = '      if (abandonedMission && settings.includeAbandoned !== true) return keep(reasons.statusNotMerged)'
  const dSource = fs.readFileSync(new URL('../domain/integration/cleanup-review-checkout.js', import.meta.url), 'utf8')
  assert.equal(dSource.split(guard).length - 1, 1, 'the D abandoned includeAbandoned guard is a single load-bearing line')
  const baselineOptIn = buildCleanupPlan(dInput(DEFAULTS, [reviewEntry({ reviewCheckout: target })], undefined))
  assert.equal(baselineOptIn.decisions[0].reason, CLEANUP_PLAN_REASONS.statusNotMerged)
  const mutantOptIn = await loadMutatedReviewPlan((source) => source.replace(guard, '      if (false && abandonedMission) return keep(reasons.statusNotMerged)'))
  const mutatedOptIn = mutantOptIn.buildCleanupPlan(dInput(DEFAULTS, [reviewEntry({ reviewCheckout: target })], undefined))
  assert.equal(mutatedOptIn.decisions[0].action, 'remove')
  assert.equal(mutatedOptIn.decisions[0].reason, 'eligible')

  const liveRoster = [reviewEntry({ reviewCheckout: target }), activeWorker()]
  const baselineLive = buildCleanupPlan(dInput(OPTIN, liveRoster, { state: 'live' }))
  assert.equal(baselineLive.decisions[0].reason, CLEANUP_PLAN_REASONS.liveOwner)
  const dGuard = '      if (livenessReason) {'
  assert.equal(dSource.split(dGuard).length - 1, 1, 'the D abandoned liveness guard is a single load-bearing branch')
  const mutantLive = await loadMutatedReviewPlan((source) => source.replace(dGuard, '      if (false) {'))
  const mutatedLive = mutantLive.buildCleanupPlan(dInput(OPTIN, liveRoster, { state: 'live' }))
  assert.equal(mutatedLive.decisions[0].action, 'remove')
  assert.equal(mutatedLive.decisions[0].reason, 'eligible')
})

// ---------------------------------------------------------------------------
// Real temporary Git repository + fake-clock runtime integration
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
    .map((line) => path.resolve(line.slice('worktree '.length)))
}

function branchExists(repo, branch) {
  try {
    git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
    return true
  } catch {
    return false
  }
}

function treeFacts(root) {
  if (!fs.existsSync(root)) return []
  const rows = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(current, entry.name)
      const rel = path.relative(root, full).replace(/\\/g, '/')
      if (entry.isDirectory() && entry.name !== '.git') {
        rows.push(`d:${rel}`)
        walk(full)
      } else if (!entry.isDirectory()) {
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
    branches: git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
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

function livenessObserver() {
  const calls = []
  const observer = async (_tower, request) => {
    calls.push([...(request.missions ?? [])])
    return {
      activity: {
        'agent-live': 'running',
        'agent-liveD-worker': 'running',
        'agent-gone': 'inactive',
        'agent-quiet': 'unknown',
        'agent-unavail': 'unknown',
      },
      parentStatus: {
        'parent-live': 'ok',
        'parent-liveD-worker': 'ok',
        'parent-gone': 'ok',
        'parent-quiet': 'ok',
        'parent-unavail': 'unavailable: catalog unreadable',
      },
      parentAuthoritative: {
        'parent-live': true,
        'parent-liveD-worker': true,
        'parent-gone': true,
        'parent-quiet': true,
        'parent-unavail': false,
      },
    }
  }
  observer.calls = calls
  return observer
}

/**
 * Build a real repo with abandoned build/artifact missions (and optional survey
 * sandboxes). Specs:
 * { key, kind?, status?, missing?, extraCommit?, dirty?, review?, roster?: [{...}] }
 * roster entry fields default to worker; `review:true` marks it as the reviewer row.
 */
async function buildAbandonedFixture(prefix, specs, options = {}) {
  const { tempRoot, repo, head } = seedRepo(prefix)
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, {
    worktrees: {
      root: checkoutRoot,
      ...(options.autoCleanup ? { autoCleanup: options.autoCleanup } : {}),
    },
  })
  const tower = await Tower.open(repo)
  await tower.init({})
  const planned = await tower.plan({
    missions: specs.map((spec) => {
      const kind = spec.kind ?? 'build'
      if (kind === 'survey') return { title: `Mission ${spec.key}`, kind }
      if (kind === 'artifact') return { title: `Mission ${spec.key}`, kind, scope: ['src/**'], artifacts: ['src/out.txt'] }
      return { title: `Mission ${spec.key}`, kind, scope: ['src/**'] }
    }),
  })
  const plannedByKey = Object.fromEntries(specs.map((spec) => [spec.key, planned.missions.find((mission) => mission.title === `Mission ${spec.key}`)]))
  const records = {}
  for (const spec of specs) {
    const mission = plannedByKey[spec.key]
    const kind = spec.kind ?? 'build'
    if (kind === 'survey') {
      const target = path.resolve(sandboxPath(checkoutRoot, mission.id))
      if (spec.createWorktree !== false) git(repo, ['worktree', 'add', '--detach', target, head])
      if (spec.dirty) fs.writeFileSync(path.join(target, 'dirty.txt'), 'disposable sandbox dirt\n')
      records[spec.key] = { mission, id: mission.id, target, branch: null, kind }
      continue
    }
    if (spec.review) {
      const target = path.resolve(path.join(checkoutRoot, `review-${mission.id}`))
      git(repo, ['worktree', 'add', '--detach', target, head])
      if (spec.dirty) fs.writeFileSync(path.join(target, 'dirty.txt'), 'disposable review dirt\n')
      records[spec.key] = { mission, id: mission.id, target, branch: null, kind }
      continue
    }
    const target = path.resolve(worktreePath(checkoutRoot, mission.id))
    const branch = spec.branch ?? `tower/${mission.id.toLowerCase()}-${spec.key}`
    if (spec.missing) {
      if (spec.createBranch !== false) {
        if (spec.extraCommit) {
          const scratch = path.resolve(path.join(tempRoot, `branch-src-${mission.id}`))
          git(repo, ['worktree', 'add', '-b', branch, scratch, head])
          fs.writeFileSync(path.join(scratch, `unmerged-${spec.key}.txt`), 'unmerged work\n')
          git(scratch, ['add', '-A'])
          git(scratch, ['commit', '-m', `unmerged work ${spec.key}`])
          git(repo, ['worktree', 'remove', '--force', scratch])
        } else {
          git(repo, ['branch', branch, head])
        }
      }
      records[spec.key] = { mission, id: mission.id, target, branch, kind }
      continue
    }
    git(repo, ['worktree', 'add', '-b', branch, target, head])
    if (spec.extraCommit) {
      fs.writeFileSync(path.join(target, `unmerged-${spec.key}.txt`), 'unmerged work\n')
      git(target, ['add', '-A'])
      git(target, ['commit', '-m', `unmerged work ${spec.key}`])
    }
    if (spec.dirty) fs.writeFileSync(path.join(target, 'dirty.txt'), 'uncommitted dirt\n')
    records[spec.key] = { mission, id: mission.id, target, branch, kind }
  }
  const now = T0
  editState(tower, (state) => {
    state.towerAgentId = 'tower-agent'
    for (const spec of specs) {
      const record = records[spec.key]
      const mission = state.missions.find((entry) => entry.id === record.id)
      mission.status = spec.status ?? 'abandoned'
      mission.updatedAt = now
      if (mission.status === 'abandoned') mission.abandonedAt = now
      if (record.kind === 'survey') {
        mission.sandbox = record.target
      } else if (!spec.review) {
        mission.worktree = { path: record.target, branch: record.branch, baseCommit: head, createdAt: now }
      }
    }
    state.roster = [...(Array.isArray(state.roster) ? state.roster : [])]
    for (const spec of specs) {
      const record = records[spec.key]
      for (let index = 0; index < (spec.roster ? spec.roster.length : 0); index += 1) {
        const definition = spec.roster[index]
        const isReview = definition.review === true
        const stateName = definition.state ?? (isReview ? 'inactive' : 'active')
        const row = {
          name: definition.name ?? (isReview ? `reviewer-${spec.key}` : `worker-${spec.key}-${index}`),
          role: definition.role ?? (isReview ? 'reviewer' : 'worker'),
          agentId: definition.agentId ?? `agent-${spec.key}-${index}`,
          missionId: record.id,
          parentSessionId: definition.parentSessionId ?? `parent-${definition.agentId ?? spec.key}`,
          expectedCommonDir: tower.commonDir,
          state: stateName,
        }
        if (isReview) {
          row.reviewCommit = definition.reviewCommit ?? head
          row.reviewCheckout = record.target
        }
        if (definition.lastObservedAt !== undefined) row.lastObservedAt = definition.lastObservedAt
        state.roster.push(row)
        if (definition.openAttempt) {
          state.attempts = [...(Array.isArray(state.attempts) ? state.attempts : []), {
            attemptId: `attempt-${spec.key}-${index}`,
            missionId: record.id,
            rosterName: row.name,
            agentId: row.agentId,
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
  return { tempRoot, repo, tower, head, checkoutRoot: path.resolve(checkoutRoot), records, missions: plannedByKey }
}

test('real repo opt-in matrix: clean abandoned A removes/stamps/one removed activity, unmerged branch only safe -d retains, dirty/live/quiet/unreadable keep honestly, missing B reconciles, dirty D clears only the owning reviewCheckout, and the read-only report shows decisions/aggregates/recent events without mutation', async () => {
  const specs = [
    { key: 'cleanA', kind: 'build' },
    { key: 'unmergedA', kind: 'artifact', extraCommit: true },
    { key: 'dirtyA', dirty: true },
    { key: 'missingB', missing: true },
    { key: 'liveA', roster: [{ agentId: 'agent-live', parentSessionId: 'parent-live', state: 'active' }] },
    { key: 'quietA', roster: [{ agentId: 'agent-quiet', parentSessionId: 'parent-quiet', state: 'active', lastObservedAt: T0, openAttempt: true }] },
    { key: 'unavailA', roster: [{ agentId: 'agent-unavail', parentSessionId: 'parent-unavail', state: 'active' }] },
    { key: 'reviewD', kind: 'artifact', review: true, dirty: true, roster: [{ role: 'reviewer', review: true, state: 'inactive' }] },
    { key: 'liveD', review: true, roster: [{ role: 'reviewer', review: true, state: 'inactive' }, { agentId: 'agent-liveD-worker', parentSessionId: 'parent-liveD-worker', state: 'active' }] },
    { key: 'activeD', review: true, roster: [{ role: 'reviewer', review: true, state: 'active' }] },
    { key: 'reservedD', review: true, roster: [{ role: 'reviewer', review: true, state: 'reserved' }] },
  ]
  const fixture = await buildAbandonedFixture('dsh-tower-abandoned-optin-', specs, { autoCleanup: { includeAbandoned: true, includeReviewCheckouts: true } })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const observer = livenessObserver()
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, observeLiveness: observer, removal: { attempts: 1, delayMs: 0 } })
  try {
    assert.equal(tower.config.worktrees.autoCleanup.includeAbandoned, true)
    assert.equal(tower.config.worktrees.autoCleanup.includeReviewCheckouts, true)
    const beforeState = readState(tower)
    const beforeActivity = readActivity(tower)
    // All pure abandoned missions are observed via the one shared read-only liveness capability.
    runtime.attach(tower)
    assert.equal(runtime.running, false)
    assert.equal(clock.pendingCount(), 1)
    await clock.advance(249)
    assert.equal(fs.existsSync(records.cleanA.target), true, 'debounce window delays all work')
    await clock.advance(1)
    await runtime.drain(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0, 'success commits converge without another armed timer')
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.ok(observer.calls.length >= 2, 'fresh liveness observation ran for the shortlist and under Git authority')
    assert.ok(observer.calls[0].includes(records.cleanA.id))
    assert.ok(observer.calls[0].includes(records.missingB.id))
    assert.ok(observer.calls[0].includes(records.reviewD.id))
    assert.ok(observer.calls[0].includes(records.liveD.id))
    assert.equal(runtime.status(tower).rounds, 2, 'only the bounded queued rerun follows real success writes')
    const at = T0 + 250
    const state = readState(tower)
    const mission = (key) => state.missions.find((entry) => entry.id === records[key].id)
    const roster = (key, role = 'reviewer') => state.roster.find((entry) => entry.missionId === records[key].id && entry.role === role)

    // Clean abandoned A: physically deleted, stamped, branch -d succeeded, one removed event.
    assert.equal(fs.existsSync(records.cleanA.target), false)
    assert.equal(registeredWorktreePaths(repo).includes(records.cleanA.target), false)
    assert.equal(branchExists(repo, records.cleanA.branch), false, 'safe branch -d removed the merged branch')
    assert.equal(mission('cleanA').worktreeRemovedAt, at)
    assert.equal(mission('cleanA').updatedAt, at)
    assert.equal(mission('cleanA').branchDeleteError, undefined)
    assert.equal(mission('cleanA').worktree.path, records.cleanA.target)
    assert.equal(mission('cleanA').worktree.branch, records.cleanA.branch)
    assert.equal(mission('cleanA').mergedCommit, undefined)

    // Artifact abandoned A with unmerged branch: removed worktree still reported removed,
    // branch retained with error, and -D was never used so the branch and its commit survive.
    assert.equal(fs.existsSync(records.unmergedA.target), false)
    assert.equal(branchExists(repo, records.unmergedA.branch), true, 'unmerged abandoned branch survives because only git branch -d is attempted')
    assert.equal(mission('unmergedA').worktreeRemovedAt, at)
    assert.equal(typeof mission('unmergedA').branchDeleteError, 'string')
    assert.ok(mission('unmergedA').branchDeleteError.length > 0)

    // Missing B: reconciled without reconstructing any directory, branch -d deleted.
    assert.equal(fs.existsSync(records.missingB.target), false)
    assert.equal(mission('missingB').worktreeRemovedAt, at)
    assert.equal(mission('missingB').branchDeleteError, undefined)
    assert.equal(branchExists(repo, records.missingB.branch), false)
    assert.equal(mission('missingB').updatedAt, at)

    // Dirty abandoned A is never forced; its state is untouched.
    assert.equal(fs.existsSync(records.dirtyA.target), true)
    assert.equal(git(records.dirtyA.target, ['status', '--porcelain']), '?? dirty.txt')
    assert.equal(mission('dirtyA').worktreeRemovedAt, undefined)
    assert.equal(mission('dirtyA').updatedAt, T0)
    const dirtyStateBefore = JSON.stringify(beforeState.missions.find((entry) => entry.id === records.dirtyA.id))
    assert.equal(JSON.stringify(mission('dirtyA')), dirtyStateBefore)

    // Live, quiet (recent/resumable attempt) and unreadable-parent liveness keep without any write.
    for (const key of ['liveA', 'quietA', 'unavailA']) {
      assert.equal(fs.existsSync(records[key].target), true, `${key}: directory kept`)
      assert.equal(mission(key).worktreeRemovedAt, undefined, `${key}: no stamp`)
      assert.equal(mission(key).updatedAt, T0, `${key}: record unchanged`)
    }

    // Dirty detached abandoned review checkout D: removed despite dirty/detached;
    // only owning reviewCheckout field cleared, reviewCommit and every other field preserved.
    assert.equal(fs.existsSync(records.reviewD.target), false)
    assert.equal(registeredWorktreePaths(repo).includes(records.reviewD.target), false)
    const cleared = roster('reviewD')
    assert.equal(cleared.reviewCheckout, undefined, 'owning roster reviewCheckout cleared')
    assert.equal(cleared.reviewCommit, fixture.head, 'reviewCommit stays intact')
    assert.equal(cleared.state, 'inactive')
    assert.equal(cleared.name, 'reviewer-reviewD')
    assert.equal(cleared.missionId, records.reviewD.id)
    assert.equal(mission('reviewD').reviewCheckout, undefined)
    assert.equal(mission('reviewD').worktreeRemovedAt, undefined, 'D never writes a mission removal stamp')
    // No live owner / active / reserved keeps.
    assert.equal(fs.existsSync(records.liveD.target), true)
    assert.equal(roster('liveD').reviewCheckout, records.liveD.target)
    assert.equal(fs.existsSync(records.activeD.target), true)
    assert.equal(roster('activeD').reviewCheckout, records.activeD.target)
    assert.equal(fs.existsSync(records.reservedD.target), true)
    assert.equal(roster('reservedD').reviewCheckout, records.reservedD.target)

    // Exactly four successes wrote state once each; keeps wrote nothing.
    assert.equal(state.revision, beforeState.revision + 4)
    const cleanupRows = readActivity(tower).slice(beforeActivity.length).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 4, 'one truthful activity per real success; none for keeps')
    assert.deepEqual(cleanupRows.map((row) => [row.missionId, row.category, row.outcome]), [
      [records.cleanA.id, 'worktree', 'removed'],
      [records.unmergedA.id, 'worktree', 'removed'],
      [records.missingB.id, 'worktree', 'reconciled'],
      [records.reviewD.id, 'review-checkout', 'removed'],
    ])
    for (const row of cleanupRows) {
      assert.equal(row.at, at)
      assert.match(row.text, /abandoned/, 'activity text truthfully names the abandoned mission path')
      assert.equal(row.reason, undefined, 'success rows never carry a failure reason')
    }
    assert.deepEqual(cleanupRows[0].branch, { name: records.cleanA.branch, outcome: 'deleted' })
    assert.equal(cleanupRows[1].branch.name, records.unmergedA.branch)
    assert.equal(cleanupRows[1].branch.outcome, 'retained')
    assert.equal(typeof cleanupRows[1].branch.error, 'string')
    assert.deepEqual(cleanupRows[2].branch, { name: records.missingB.branch, outcome: 'deleted' })
    assert.equal(cleanupRows[3].branch, undefined)
    // Exactly one failed/removed activity per success, no kept activity, no extra success for branch note.
    assert.equal(cleanupRows.some((row) => row.outcome === 'failed'), false)

    // Read-only report after the run: effective settings, inventory by status,
    // abandoned decisions/reasons/aggregates and bounded recent actual events.
    const beforeView = snapshot(tower, repo, checkoutRoot)
    const view = await runCleanupView({}, {}, { openTower: async () => tower, observeLiveness: observer })
    assert.deepEqual(snapshot(tower, repo, checkoutRoot), beforeView, 'cleanup report is read-only: no state/activity/Git/filesystem bytes change')
    const again = await runCleanupView({}, {}, { openTower: async () => tower, observeLiveness: observer })
    assert.deepEqual(again, view, 'repeated cleanup report is identical')
    assert.deepEqual(view.settings, OPTIN)
    assert.equal(view.inventory.worktrees.count, 4)
    assert.equal(view.inventory.worktrees.byStatus.abandoned, 4)
    assert.equal(view.inventory.worktrees.byStatus.merged, 0)
    assert.equal(view.inventory.reviewCheckouts.count, 3)
    assert.equal(view.inventory.reviewCheckouts.byStatus.abandoned, 3)
    assert.equal(view.advisory.available, true)
    const nonLeftover = view.plan.decisions.filter((row) => row.category !== 'leftover')
    assert.deepEqual(nonLeftover.map((row) => [row.category, row.missionId, row.action, row.reason]), [
      ['worktree', records.dirtyA.id, 'keep', CLEANUP_PLAN_REASONS.dirty],
      ['worktree', records.liveA.id, 'keep', CLEANUP_PLAN_REASONS.liveOwner],
      ['worktree', records.quietA.id, 'keep', CLEANUP_PLAN_REASONS.liveOwner],
      ['worktree', records.unavailA.id, 'keep', CLEANUP_PLAN_REASONS.livenessUnavailable],
      ['review-checkout', records.liveD.id, 'keep', CLEANUP_PLAN_REASONS.liveOwner],
      ['review-checkout', records.activeD.id, 'keep', CLEANUP_PLAN_REASONS.reviewCheckoutActive],
      ['review-checkout', records.reservedD.id, 'keep', CLEANUP_PLAN_REASONS.activeReservation],
    ])
    assert.deepEqual(view.plan.aggregates, planAggregates(view.plan.decisions))
    assert.deepEqual(view.plan.aggregates.byCategory, { worktree: 4, sandbox: 0, 'review-checkout': 3, leftover: 7 })
    assert.deepEqual(view.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 14 })
    assert.equal(view.plan.aggregates.byReason.dirty, 1)
    assert.equal(view.plan.aggregates.byReason['live-owner'], 3)
    assert.equal(view.plan.aggregates.byReason['liveness-unavailable'], 1)
    assert.equal(view.plan.aggregates.byReason['review-checkout-active'], 1)
    assert.equal(view.plan.aggregates.byReason['active-reservation'], 1)
    assert.equal(view.plan.aggregates.byReason['state-referenced'], 7)
    assert.equal(view.activity.available, true)
    assert.equal(view.activity.truncated, false)
    assert.deepEqual(view.activity.totals, { removed: 3, reconciled: 1, failed: 0 })
    assert.deepEqual(view.activity.branches, { deleted: 2, retained: 1 })
    assert.deepEqual(view.activity.byCategory.worktree, { removed: 2, reconciled: 1, failed: 0 })
    assert.deepEqual(view.activity.byCategory['review-checkout'], { removed: 1, reconciled: 0, failed: 0 })
    assert.deepEqual(view.activity.events.map((event) => [event.missionId, event.category, event.outcome]), cleanupRows.map((row) => [row.missionId, row.category, row.outcome]))
    assert.equal(JSON.stringify(view).includes('"executable"'), false)
    assert.equal(JSON.stringify(view).includes('"removable"'), false)
    assert.deepEqual(snapshot(tower, repo, checkoutRoot), beforeView, 'reporting after assertions still mutated nothing')
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo default includeAbandoned:false is a pure keep for abandoned A/B/D with status-not-merged while survey sandbox C still cleans independently; unreadable liveness keeps liveness-unavailable and no state/activity is written for any abandoned build row', async () => {
  const specs = [
    { key: 'abandonedA', kind: 'build' },
    { key: 'missingB', missing: true },
    { key: 'reviewD', review: true, roster: [{ role: 'reviewer', review: true, state: 'inactive' }] },
    { key: 'surveyC', kind: 'survey', dirty: true },
    { key: 'unreadableA', roster: [{ agentId: 'agent-roster', state: 'active' }] },
  ]
  const fixture = await buildAbandonedFixture('dsh-tower-abandoned-default-off-', specs, { autoCleanup: { includeAbandoned: false } })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  // No observeLiveness capability: a non-terminal roster row is never proven gone.
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    assert.equal(tower.config.worktrees.autoCleanup.includeAbandoned, false)
    const beforeView = snapshot(tower, repo, checkoutRoot)
    const preview = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(snapshot(tower, repo, checkoutRoot), beforeView, 'default-off preview is read-only')
    assert.equal(preview.settings.includeAbandoned, false)
    const previewNonLeftover = preview.plan.decisions.filter((row) => row.category !== 'leftover')
    assert.deepEqual(previewNonLeftover.map((row) => [row.category, row.missionId, row.action, row.reason]), [
      ['worktree', records.abandonedA.id, 'keep', CLEANUP_PLAN_REASONS.statusNotMerged],
      ['worktree', records.missingB.id, 'keep', CLEANUP_PLAN_REASONS.statusNotMerged],
      ['sandbox', records.surveyC.id, 'remove', CLEANUP_PLAN_REASONS.eligible],
      ['worktree', records.unreadableA.id, 'keep', CLEANUP_PLAN_REASONS.livenessUnavailable],
      ['review-checkout', records.reviewD.id, 'keep', CLEANUP_PLAN_REASONS.statusNotMerged],
    ])
    assert.equal(preview.inventory.worktrees.byStatus.abandoned, 3)
    assert.equal(preview.inventory.sandboxes.byStatus.abandoned, 1)
    assert.equal(preview.inventory.reviewCheckouts.byStatus.abandoned, 1)

    const beforeState = readState(tower)
    const beforeActivity = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 2)
    const after = readState(tower)
    const mission = (key) => after.missions.find((entry) => entry.id === records[key].id)
    // C (abandoned survey) was removed even though includeAbandoned is false.
    assert.equal(fs.existsSync(records.surveyC.target), false)
    assert.equal(mission('surveyC').sandboxRemovedAt, T0 + 250)
    assert.equal(mission('surveyC').sandbox, undefined)
    assert.equal(after.revision, beforeState.revision + 1, 'only the C success wrote state; abandoned A/B/D wrote nothing')
    // Abandoned A/B/D and unreadable liveness rows are byte-identical untouched state.
    for (const key of ['abandonedA', 'missingB', 'reviewD', 'unreadableA']) {
      assert.equal(JSON.stringify(mission(key)), JSON.stringify(beforeState.missions.find((entry) => entry.id === records[key].id)), `${key}: state record untouched`)
    }
    assert.equal(fs.existsSync(records.abandonedA.target), true)
    assert.equal(fs.existsSync(records.unreadableA.target), true)
    assert.equal(branchExists(repo, records.abandonedA.branch), true)
    assert.equal(branchExists(repo, records.missingB.branch), true, 'default-off never touched the missing B branch')
    assert.equal(fs.existsSync(records.missingB.target), false, 'no directory reconstruction for B')
    assert.equal(fs.existsSync(records.reviewD.target), true)
    const reviewRow = after.roster.find((entry) => entry.missionId === records.reviewD.id && entry.role === 'reviewer')
    assert.equal(reviewRow.reviewCheckout, records.reviewD.target)
    const cleanupRows = readActivity(tower).slice(beforeActivity.length).filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 1, 'only one truthful C sandbox activity; zero abandoned A/B/D activity')
    assert.equal(cleanupRows[0].category, 'sandbox')
    assert.equal(cleanupRows[0].missionId, records.surveyC.id)
    assert.equal(cleanupRows[0].outcome, 'removed')

    const afterView = await runCleanupView({}, {}, { openTower: async () => tower })
    const nonLeftover = afterView.plan.decisions.filter((row) => row.category !== 'leftover')
    assert.deepEqual(nonLeftover.map((row) => [row.category, row.missionId, row.action, row.reason]), [
      ['worktree', records.abandonedA.id, 'keep', CLEANUP_PLAN_REASONS.statusNotMerged],
      ['worktree', records.missingB.id, 'keep', CLEANUP_PLAN_REASONS.statusNotMerged],
      ['worktree', records.unreadableA.id, 'keep', CLEANUP_PLAN_REASONS.livenessUnavailable],
      ['review-checkout', records.reviewD.id, 'keep', CLEANUP_PLAN_REASONS.statusNotMerged],
    ])
    assert.deepEqual(afterView.plan.aggregates, planAggregates(afterView.plan.decisions))
    assert.deepEqual(afterView.plan.aggregates.byCategory, { worktree: 3, sandbox: 0, 'review-checkout': 1, leftover: 3 })
    assert.deepEqual(afterView.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 7 })
    assert.equal(afterView.plan.aggregates.byReason['status-not-merged'], 3)
    assert.equal(afterView.plan.aggregates.byReason['liveness-unavailable'], 1)
    assert.equal(afterView.plan.aggregates.byReason['state-referenced'], 3)
    assert.equal(afterView.inventory.worktrees.count, 3)
    assert.equal(afterView.inventory.worktrees.byStatus.abandoned, 3)
    assert.equal(afterView.inventory.sandboxes.count, 0)
    assert.equal(afterView.inventory.reviewCheckouts.count, 1)
    assert.equal(afterView.inventory.reviewCheckouts.byStatus.abandoned, 1)
    assert.deepEqual(afterView.activity.totals, { removed: 1, reconciled: 0, failed: 0 })
    assert.equal(afterView.activity.events[0].category, 'sandbox')
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo dependency: includeAbandoned:true alone cleans abandoned A but never abandoned D while includeReviewCheckouts:false reports category-disabled and leaves the roster field intact', async () => {
  const specs = [
    { key: 'cleanA' },
    { key: 'reviewD', kind: 'artifact', review: true, roster: [{ role: 'reviewer', review: true, state: 'inactive' }] },
  ]
  const fixture = await buildAbandonedFixture('dsh-tower-abandoned-review-off-', specs, { autoCleanup: { includeAbandoned: true, includeReviewCheckouts: false } })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    const beforeState = readState(tower)
    const beforeActivity = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 2)
    const after = readState(tower)
    assert.equal(fs.existsSync(records.cleanA.target), false)
    assert.equal(after.missions.find((entry) => entry.id === records.cleanA.id).worktreeRemovedAt, T0 + 250)
    assert.equal(after.revision, beforeState.revision + 1, 'only A wrote state')
    assert.equal(fs.existsSync(records.reviewD.target), true, 'D is untouched when includeReviewCheckouts is false')
    const keptReviewRow = after.roster.find((entry) => entry.missionId === records.reviewD.id && entry.role === 'reviewer')
    assert.equal(keptReviewRow.reviewCheckout, records.reviewD.target)
    assert.equal(keptReviewRow.reviewCommit, fixture.head)
    assert.equal(JSON.stringify(after.missions.find((entry) => entry.id === records.reviewD.id)), JSON.stringify(beforeState.missions.find((entry) => entry.id === records.reviewD.id)))
    const rows = readActivity(tower).slice(beforeActivity.length).filter((row) => row.type === 'cleanup')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].category, 'worktree')
    assert.equal(rows[0].outcome, 'removed')
    assert.equal(rows[0].missionId, records.cleanA.id)

    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(view.settings, { ...OPTIN, includeReviewCheckouts: false })
    const nonLeftover = view.plan.decisions.filter((row) => row.category !== 'leftover')
    assert.deepEqual(nonLeftover.map((row) => [row.category, row.missionId, row.action, row.reason]), [
      ['review-checkout', records.reviewD.id, 'keep', CLEANUP_PLAN_REASONS.categoryDisabled],
    ])
    assert.deepEqual(view.plan.aggregates.byCategory, { worktree: 0, sandbox: 0, 'review-checkout': 1, leftover: 1 })
    assert.deepEqual(view.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 2 })
    assert.equal(view.plan.aggregates.byReason['category-disabled'], 1)
    assert.equal(view.plan.aggregates.byReason['state-referenced'], 1)
    assert.equal(view.inventory.reviewCheckouts.count, 1)
    assert.equal(view.inventory.reviewCheckouts.byStatus.abandoned, 1)
    assert.equal(view.inventory.worktrees.count, 0)
    assert.deepEqual(view.activity.totals, { removed: 1, reconciled: 0, failed: 0 })
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo enabled:false with includeAbandoned:true is a complete no-op for abandoned A/D; read-only report shows auto-cleanup-disabled and independent inventory, manual teardown semantics stay untouched', async () => {
  const specs = [
    { key: 'disabledA' },
    { key: 'disabledD', review: true, roster: [{ role: 'reviewer', review: true, state: 'inactive' }] },
  ]
  const fixture = await buildAbandonedFixture('dsh-tower-abandoned-master-off-', specs, { autoCleanup: { enabled: false, includeAbandoned: true, includeReviewCheckouts: true } })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  try {
    assert.equal(tower.config.worktrees.autoCleanup.enabled, false)
    assert.equal(tower.config.worktrees.autoCleanup.includeAbandoned, true)
    const before = snapshot(tower, repo, checkoutRoot)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 1)
    assert.deepEqual(snapshot(tower, repo, checkoutRoot), before, 'master disabled performs zero locks/writes/deletions/activity')
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(view.settings, { ...OPTIN, enabled: false, includeReviewCheckouts: true })
    const nonLeftover = view.plan.decisions.filter((row) => row.category !== 'leftover')
    assert.deepEqual(nonLeftover.map((row) => [row.category, row.missionId, row.action, row.reason]), [
      ['worktree', records.disabledA.id, 'keep', CLEANUP_PLAN_REASONS.autoCleanupDisabled],
      ['review-checkout', records.disabledD.id, 'keep', CLEANUP_PLAN_REASONS.autoCleanupDisabled],
    ])
    assert.equal(view.inventory.worktrees.count, 1)
    assert.equal(view.inventory.worktrees.byStatus.abandoned, 1)
    assert.equal(view.inventory.reviewCheckouts.count, 1)
    assert.deepEqual(view.plan.aggregates.byCategory, { worktree: 1, sandbox: 0, 'review-checkout': 1, leftover: 2 })
    assert.equal(view.plan.aggregates.byReason['auto-cleanup-disabled'], 2)
    assert.equal(view.plan.aggregates.byReason['state-referenced'], 2)
    assert.equal(view.plan.aggregates.byAction.remove, 0)
    assert.equal(view.plan.aggregates.byAction.reconcile, 0)
    assert.deepEqual(view.activity.totals, { removed: 0, reconciled: 0, failed: 0 })
    // Manual teardown remains an explicit operation independent of the automatic switch.
    assert.equal(tower.config.worktrees.autoCleanup.enabled, false)
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo state-lock fresh owner protection: a new non-terminal roster row or an alias-spelled fresh state claim appearing after deletion before commit refuses abandoned A/D stamping/clearing with no success activity or overwrite', async () => {
  for (const mode of ['worktree-new-owner', 'worktree-alias-claim', 'review-new-owner']) {
    const isReview = mode === 'review-new-owner'
    const spec = isReview
      ? { key: 'target', review: true, roster: [{ role: 'reviewer', review: true, state: 'inactive' }] }
      : { key: 'target' }
    const fixture = await buildAbandonedFixture(`dsh-tower-abandoned-late-${mode}-`, [spec], { autoCleanup: { includeAbandoned: true } })
    const { tower, repo, checkoutRoot, records, tempRoot } = fixture
    const record = records.target
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
    const realWithStateLock = tower.withStateLock.bind(tower)
    let injected = 0
    let revisionBefore
    let claimCheckout = null
    tower.withStateLock = async (fn, options) => {
      if (injected === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'state-lock') {
        injected += 1
        const disk = readState(tower)
        revisionBefore = disk.revision
        if (mode === 'worktree-alias-claim') {
          const aliasRoot = path.join(tempRoot, 'claim-alias')
          fs.symlinkSync(checkoutRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir')
          claimCheckout = path.resolve(aliasRoot, path.relative(checkoutRoot, record.target))
          assert.notEqual(path.resolve(claimCheckout), path.resolve(record.target), 'late claim uses a third alias spelling of the same checkout')
          disk.roster.push({
            name: 'reviewer-late-alias',
            role: 'reviewer',
            agentId: 'agent-late-alias',
            missionId: 'M-alias-other',
            parentSessionId: 'tower-agent',
            state: 'reserved',
            reviewCommit: fixture.head,
            reviewCheckout: claimCheckout,
          })
        } else {
          disk.roster.push({
            name: 'worker-late-owner',
            role: 'worker',
            agentId: 'agent-late-owner',
            missionId: record.id,
            parentSessionId: 'parent-late-owner',
            state: 'active',
          })
        }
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
      assert.equal(injected, 1, `${mode}: injected exactly at the state-lock accounting checkpoint`)
      assert.equal(fs.existsSync(record.target), false, `${mode}: physical deletion authorized for the old plan already ran`)
      assert.equal(registeredWorktreePaths(repo).includes(record.target), false)
      const after = readState(tower)
      if (isReview) {
        const kept = after.roster.find((entry) => entry.missionId === record.id && entry.role === 'reviewer')
        assert.equal(kept.reviewCheckout, record.target, `${mode}: original roster reviewCheckout stays when a new owner row appears before commit`)
      } else {
        const mission = after.missions.find((entry) => entry.id === record.id)
        assert.equal(mission.worktreeRemovedAt, undefined, `${mode}: no stamp when ownership did not hold at commit time`)
        assert.equal(mission.updatedAt, T0, `${mode}: original mission record stays untouched`)
      }
      if (mode === 'worktree-alias-claim') {
        const late = after.roster.find((entry) => entry.name === 'reviewer-late-alias')
        assert.ok(late)
        assert.equal(late.reviewCheckout, claimCheckout, `${mode}: alias-spelled fresh claim is preserved, never overwritten`)
        assert.equal(late.state, 'reserved')
      } else {
        const late = after.roster.find((entry) => entry.name === 'worker-late-owner')
        assert.ok(late)
        assert.equal(late.state, 'active')
        assert.equal(late.missionId, record.id)
      }
      assert.equal(after.revision, revisionBefore + 1, `${mode}: only the competing owner revision is on disk; cleanup wrote nothing`)
      assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup' && row.missionId === record.id).length, 0, `${mode}: no success or failed activity for a commit-time ownership refusal`)
      assert.equal(runtime.running, false)
      assert.equal(runtime.again, false)
      assert.equal(runtime.status(tower).rounds, 1, `${mode}: refused commit schedules no retry round`)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
    } finally {
      tower.withStateLock = realWithStateLock
      runtime.dispose()
      removeTemp(tempRoot)
    }
  }
})

test('real repo failure/recovery: abandoned A physical refusal writes only one truthful failed activity, no state and no self-trigger; a later normal commit retries and then removes/stamps once', async () => {
  const fixture = await buildAbandonedFixture('dsh-tower-abandoned-failure-', [{ key: 'retryA' }], { autoCleanup: { includeAbandoned: true } })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const record = records.retryA
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  let removeCalls = 0
  const runtime = createCleanupRuntime(null, {
    now: clock.now,
    timers: clock.bag,
    log,
    removal: {
      attempts: 1,
      delayMs: 0,
      removeStep: async () => {
        removeCalls += 1
        if (removeCalls === 1) throw Object.assign(new Error('synthetic refusal'), { name: 'GitError', code: 1 })
        await tower.git(tower.root, ['worktree', 'remove', '--force', record.target])
      },
    },
  })
  try {
    const stateBefore = readState(tower)
    const activityBefore = readActivity(tower)
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeCalls, 1)
    assert.equal(fs.existsSync(record.target), true, 'refused removal keeps the directory')
    assert.equal(branchExists(repo, record.branch), true, 'failed removal never deletes the branch')
    assert.deepEqual(readState(tower), stateBefore, 'no state stamp or revision on failure')
    const failedRows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(failedRows.length, 1, 'exactly one truthful failed activity for the real attempt')
    assert.equal(failedRows[0].outcome, 'failed')
    assert.equal(failedRows[0].reason, 'removal-refused')
    assert.equal(failedRows[0].category, 'worktree')
    assert.equal(failedRows[0].missionId, record.mission.id)
    assert.ok(failedRows[0].text.includes('abandoned'))
    assert.ok(String(failedRows[0].error).includes('synthetic refusal'))
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 1, 'failure schedules no self-triggered retry')
    assert.equal(clock.pendingCount(), 0, 'no retry timer is armed by failure')
    assert.equal(warnings.length, 0, warnings.join('\n'))

    // Later normal trigger: an ordinary committed state change arms one round;
    // the failed candidate is retried by that normal round and succeeds once.
    await commitOrdinaryState(tower, T0 + 300)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(removeCalls, 2, 'the retry happened only after a normal state commit')
    assert.equal(fs.existsSync(record.target), false)
    assert.equal(branchExists(repo, record.branch), false)
    const after = readState(tower)
    const mission = after.missions.find((entry) => entry.id === record.mission.id)
    assert.equal(mission.worktreeRemovedAt, T0 + 500)
    assert.equal(mission.updatedAt, T0 + 500)
    assert.equal(mission.branchDeleteError, undefined)
    assert.equal(after.revision, stateBefore.revision + 2, 'one ordinary commit + one real success stamp')
    const rows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
    assert.equal(rows.length, 2, 'failed row plus one removed success; no duplicate success')
    assert.deepEqual(rows.map((row) => row.outcome), ['failed', 'removed'])
    assert.equal(rows[1].missionId, record.mission.id)
    assert.equal(rows[1].at, T0 + 500)
    assert.deepEqual(rows[1].branch, { name: record.branch, outcome: 'deleted' })
    assert.equal(rows[1].reason, undefined)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(runtime.status(tower).rounds, 3, 'initial failure round + retry success round + bounded empty rerun')
    assert.equal(fs.existsSync(checkoutRoot), true)
  } finally {
    runtime.dispose()
    removeTemp(tempRoot)
  }
})

test('real repo crash recovery: abandoned A physical delete happens but accounting commit fails -> no stamp/activity; a fresh runtime on persisted state reconciles the vanished directory as B once, never double-removes or duplicates activity', async () => {
  const fixture = await buildAbandonedFixture('dsh-tower-abandoned-crash-', [{ key: 'crashA' }], { autoCleanup: { includeAbandoned: true } })
  const { tower, repo, checkoutRoot, records, tempRoot } = fixture
  const record = records.crashA
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime1 = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log, removal: { attempts: 1, delayMs: 0 } })
  const realWrite = tower.writeState.bind(tower)
  let failCommit = true
  let failedCommitAttempts = 0
  tower.writeState = async (state, held) => {
    if (failCommit && Array.isArray(state?.missions) && state.missions.some((entry) => entry.id === record.mission.id && entry.worktreeRemovedAt !== undefined)) {
      failedCommitAttempts += 1
      failCommit = false
      throw Object.assign(new Error('simulated state-io failure after deletion'), { code: 'state-io-failed' })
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
    assert.equal(fs.existsSync(record.target), false, 'the abandoned A directory was really deleted')
    assert.equal(branchExists(repo, record.branch), false, 'safe branch -d deleted the merged branch in the Git phase')
    assert.deepEqual(readState(tower), stateBefore, 'no stamp, no revision before a successful state commit')
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 0, 'no success event before state commit')
    assert.equal(runtime1.running, false)
    assert.equal(runtime1.again, false)
    assert.equal(runtime1.status(tower).rounds, 1, 'failed state commit schedules nothing')
    assert.equal(clock.pendingCount(), 0)
    assert.ok(warnings.some((line) => line.includes('state commit failed')), warnings.join('\n'))
    runtime1.dispose()

    // Simulated process restart: fresh runtime, no in-memory outbox; attach
    // derives B from persisted abandoned state plus proven missing directory.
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
      assert.equal(removeCallsAfterRestart, 0, 'B reconciliation never calls worktree removal again')
      const after = readState(tower)
      const mission = after.missions.find((entry) => entry.id === record.mission.id)
      assert.equal(mission.worktreeRemovedAt, T0 + 500, 'reconcile uses the fresh runtime clock')
      assert.equal(mission.updatedAt, T0 + 500)
      assert.equal(mission.branchDeleteError, undefined, 'already-absent branch reports deleted without stale error')
      assert.equal(after.revision, stateBefore.revision + 1)
      const rows = readActivity(tower).slice(activityBefore.length).filter((row) => row.type === 'cleanup')
      assert.equal(rows.length, 1, 'exactly one reconciled event; no double delete or duplicate success')
      assert.equal(rows[0].outcome, 'reconciled')
      assert.equal(rows[0].category, 'worktree')
      assert.equal(rows[0].missionId, record.mission.id)
      assert.equal(rows[0].at, T0 + 500)
      assert.ok(rows[0].text.includes('abandoned'))
      assert.deepEqual(rows[0].branch, { name: record.branch, outcome: 'deleted' })
      assert.equal(runtime2.running, false)
      assert.equal(runtime2.again, false)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(runtime2.status(tower).rounds, 2, 'reconcile success + bounded empty rerun')
      assert.equal(fs.existsSync(checkoutRoot), true)
    } finally {
      tower.git = realGit
      runtime2.dispose()
    }
  } finally {
    tower.writeState = realWrite
    runtime1.dispose()
    removeTemp(tempRoot)
  }
})
