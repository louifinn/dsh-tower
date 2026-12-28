import './helpers/ptc-stub.mjs'
// #407: pure worktree cleanup-plan decision tables and real-Git read-only view
// tests through the production tower_script -> repo.cleanup facade. Run with:
//   node --test tests/cleanup-plan.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { assertNoDiagnosticLeaks } from './helpers/path-leak.mjs'
import { registerTowerTools } from '../host/tool-registry.js'
import { Tower } from '../host/tower.js'
import { configureRuntime, repoConfigPath } from '../host/config.js'
import { runtimeState, towerDeps } from '../host/tool-runtime.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import { worktreePath } from '../domain/integration/provision.js'
import {
  CLEANUP_PLAN_ACTIONS,
  CLEANUP_PLAN_ADVISORIES,
  CLEANUP_PLAN_ADVISORY_VALUES,
  CLEANUP_PLAN_CATEGORY,
  CLEANUP_PLAN_REVIEW_CHECKOUT_CATEGORY,
  CLEANUP_PLAN_CATEGORIES,
  CLEANUP_PLAN_REASONS,
  CLEANUP_PLAN_REASON_VALUES,
  buildWorktreeCleanupPlan,
  expectedCleanupMergeTip,
} from '../domain/integration/cleanup-plan.js'
import { validateJsonSchema } from './schema-validator.mjs'

const CODE_DEFAULTS = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})
// #421: exact documented structural path fields of the cleanup report
// (docs/reference/tools.md). Absolute paths are legitimate only here; a
// diagnostic field, or a key that merely happens to be named path/root, is not
// a structural path field.
const CLEANUP_DOCUMENTED_PATH_FIELDS = Object.freeze([
  'advisory.root',
  'advisory.items[].path',
  'plan.decisions[].path',
  'activity.events[].path',
])
const DISABLED = Object.freeze({ ...CODE_DEFAULTS, enabled: false })
const STATUSES = Object.freeze(['planned', 'active', 'completed', 'blocked', 'paused', 'merged', 'abandoned'])
const SHA_TIP = '1'.repeat(40)
const SHA_MERGE = '2'.repeat(40)
const SHA_BASE = '3'.repeat(40)
const SHA_BASE_TIP = '4'.repeat(40)
const SHA_OTHER = '5'.repeat(40)
const ROOT = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'checkouts')
const OUTSIDE = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'checkouts-evil')

/** @param {string} value */
function keyOf(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** @param {string} id */
function candidatePath(id) {
  return path.join(ROOT, id)
}

/** @param {string} id */
function branchFor(id) {
  return `tower/${id.toLowerCase()}`
}

/** @param {string} id @param {Record<string, any>} [overrides] */
function baseWorktree(id = 'M1', overrides = {}) {
  return { path: candidatePath(id), branch: branchFor(id), baseCommit: SHA_BASE, ...overrides }
}

/** @param {string} id @param {Record<string, any>} [overrides] */
function localMerged(id = 'M1', overrides = {}) {
  return {
    id,
    kind: 'build',
    title: id,
    status: 'merged',
    scope: ['src/**'],
    deps: [],
    tasks: [],
    worktree: baseWorktree(id),
    mergedCommit: SHA_MERGE,
    mergedAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

/** @param {Record<string, any>} [overrides] */
function forgeMerged(id = 'M1', origin = 'pr-tower', prOverrides = {}, overrides = {}) {
  return localMerged(id, {
    landing: 'pr',
    landingOrigin: origin,
    pr: {
      provider: 'github',
      repo: 'owner/repo',
      number: 7,
      url: 'https://github.com/owner/repo/pull/7',
      headSha: SHA_TIP,
      baseRef: 'main',
      state: 'merged',
      mergedCommit: SHA_MERGE,
      ...prOverrides,
    },
    ...overrides,
  })
}

/** @param {string} id @param {Record<string, any>} [overrides] */
function cleanObservation(id = 'M1', overrides = {}) {
  const target = candidatePath(id)
  return {
    location: { state: 'directory', canonicalPath: target },
    clean: { state: 'clean' },
    head: SHA_TIP,
    mergeParents: [SHA_BASE, SHA_TIP],
    baselineAncestor: true,
    ...overrides,
  }
}

/** @param {Array<{ id?: string, path?: string, canonicalPath?: string | null, branch?: string, head?: string | null }>} [entries] */
function registeredFor(entries = [{ id: 'M1' }]) {
  return {
    available: true,
    reason: null,
    entries: entries.map((entry) => {
      const id = entry.id ?? 'M1'
      const target = entry.path ?? candidatePath(id)
      return {
        path: target,
        canonicalPath: entry.canonicalPath === undefined ? target : entry.canonicalPath,
        branch: Object.hasOwn(entry, 'branch') ? entry.branch : branchFor(id),
        head: entry.head ?? SHA_TIP,
      }
    }),
  }
}

function planAggregates(decisions) {
  const byAction = Object.fromEntries(CLEANUP_PLAN_ACTIONS.map((action) => [action, 0]))
  const byReason = Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0]))
  const byAdvisory = Object.fromEntries(CLEANUP_PLAN_ADVISORY_VALUES.map((advisory) => [advisory, 0]))
  const byCategory = Object.fromEntries(CLEANUP_PLAN_CATEGORIES.map((category) => [category, 0]))
  for (const decision of decisions) {
    assert.deepEqual(Object.keys(decision).sort(), ['action', 'advisories', 'category', 'missionId', 'path', 'reason'])
    assert.equal(Object.hasOwn(decision, 'executable'), false)
    assert.equal(Object.hasOwn(decision, 'removable'), false)
    byAction[decision.action] += 1
    byReason[decision.reason] += 1
    byCategory[decision.category] += 1
    for (const advisory of decision.advisories) byAdvisory[advisory] += 1
  }
  return { total: decisions.length, byCategory, byAction, byReason, byAdvisory }
}

/** @param {any} [input] */
function planOf(input = {}) {
  const missions = input.missions ?? [localMerged()]
  const observations = input.observations ?? { M1: cleanObservation() }
  const result = buildWorktreeCleanupPlan({
    state: {
      missions,
      roster: input.roster ?? [],
      ...(input.state ?? {}),
    },
    settings: input.settings ?? CODE_DEFAULTS,
    root: input.root ?? ROOT,
    canonicalRoot: input.canonicalRoot === undefined ? (input.root ?? ROOT) : input.canonicalRoot,
    reservedKeys: input.reservedKeys ?? [],
    observations: {
      ...(input.cancelled ? { cancelled: true } : {}),
      registered: input.registered === undefined ? registeredFor() : input.registered,
      missions: observations,
    },
  })
  return result
}

/** @param {any} result */
function compact(result) {
  return result.decisions.map((decision) => ({
    missionId: decision.missionId,
    path: decision.path,
    action: decision.action,
    reason: decision.reason,
    advisories: decision.advisories,
  }))
}

function assertConsistent(result, label) {
  assert.equal(result.category, 'cleanup', label)
  assert.equal(result.readOnly, true, label)
  assert.deepEqual(Object.keys(result).sort(), ['aggregates', 'category', 'decisions', 'readOnly'], label)
  assert.deepEqual(result.aggregates, planAggregates(result.decisions), `${label}: aggregates count exactly the decisions`)
  assert.equal(result.aggregates.total, result.decisions.length, label)
  assert.equal(
    Object.values(result.aggregates.byAction).reduce((sum, value) => sum + value, 0),
    result.aggregates.total,
    `${label}: byAction total`,
  )
  assert.equal(
    Object.values(result.aggregates.byReason).reduce((sum, value) => sum + value, 0),
    result.aggregates.total,
    `${label}: byReason total`,
  )
  assert.equal(
    Object.values(result.aggregates.byCategory).reduce((sum, value) => sum + value, 0),
    result.aggregates.total,
    `${label}: byCategory total`,
  )
}

test('cleanup plan vocabulary is exported, stable and frozen', () => {
  assert.equal(CLEANUP_PLAN_CATEGORY, 'worktree')
  assert.deepEqual([...CLEANUP_PLAN_ACTIONS], ['remove', 'reconcile', 'keep'])
  assert.equal(CLEANUP_PLAN_REASONS.dirty, 'dirty')
  assert.equal(CLEANUP_PLAN_REASONS.headMoved, 'head-moved')
  assert.equal(CLEANUP_PLAN_REASONS.mergeEvidenceMissing, 'merge-evidence-missing')
  assert.equal(CLEANUP_PLAN_REASONS.statusNotMerged, 'status-not-merged')
  assert.equal(CLEANUP_PLAN_REASONS.notRegistered, 'not-registered')
  assert.equal(CLEANUP_PLAN_REASONS.pathOutsideRoot, 'path-outside-root')
  assert.equal(CLEANUP_PLAN_REASONS.ownershipUnclear, 'ownership-unclear')
  assert.equal(CLEANUP_PLAN_REASONS.autoCleanupDisabled, 'auto-cleanup-disabled')
  assert.equal(CLEANUP_PLAN_ADVISORIES.landedUnrecorded, 'landed-unrecorded')
  assert.equal(CLEANUP_PLAN_REASONS.categoryDisabled, 'category-disabled')
  assert.equal(CLEANUP_PLAN_REASON_VALUES.includes('category-disabled'), true, '#409 adds the C category switch reason')
  assert.equal(CLEANUP_PLAN_REASONS.surveyNotFinished, 'survey-not-finished')
  assert.equal(CLEANUP_PLAN_REASONS.liveOwner, 'live-owner')
  assert.equal(CLEANUP_PLAN_REASONS.livenessUnavailable, 'liveness-unavailable')
  assert.equal(CLEANUP_PLAN_REVIEW_CHECKOUT_CATEGORY, 'review-checkout')
  assert.equal(CLEANUP_PLAN_REASONS.reviewCheckoutActive, 'review-checkout-active')
  assert.equal(CLEANUP_PLAN_REASONS.activeReservation, 'active-reservation')
  assert.equal(CLEANUP_PLAN_REASON_VALUES.includes('review-checkout-active'), true, '#410 adds the D active reason')
  assert.equal(CLEANUP_PLAN_REASON_VALUES.includes('active-reservation'), true, '#410 adds the D reservation reason')
  assert.equal(CLEANUP_PLAN_REASON_VALUES.includes('leftover-link-mismatch'), true, '#411 adds the F link identity reason')
  assert.equal(CLEANUP_PLAN_REASON_VALUES.includes('state-referenced'), true, '#411 adds the F reference reason')
  assert.deepEqual([...CLEANUP_PLAN_CATEGORIES], ['worktree', 'sandbox', 'review-checkout', 'leftover'])
  assert.equal(CLEANUP_PLAN_REASON_VALUES.includes('landed-unrecorded'), false, 'advisories are separate from reasons')
  assert.equal(Object.isFrozen(CLEANUP_PLAN_ACTIONS), true)
  assert.equal(Object.isFrozen(CLEANUP_PLAN_REASONS), true)
  assert.equal(Object.isFrozen(CLEANUP_PLAN_REASON_VALUES), true)
  assert.equal(Object.isFrozen(CLEANUP_PLAN_ADVISORIES), true)
  assert.equal(Object.isFrozen(CLEANUP_PLAN_ADVISORY_VALUES), true)
})

test('cleanup plan pure decision table: eligible A remove, missing B reconcile, hazards, forge/local proof and disabled precedence', () => {
  /** @type {Array<{ name: string, input?: any, expected: Array<{ missionId?: string, path?: string | null, action: string, reason: string, advisories?: string[] }> }>} */
  const cases = []
  const add = (name, input, expected) => cases.push({ name, input, expected })
  const decision = (action, reason, extra = {}) => ({
    missionId: 'M1',
    path: path.resolve(candidatePath('M1')),
    action,
    reason,
    advisories: [],
    ...extra,
  })

  // --- A eligible remove -----------------------------------------------------
  add('merged local A: registered, owned, clean, HEAD at parent-proven branch tip => remove', {}, [decision('remove', 'eligible')])
  add('local proof: baseline recorded earlier is an ancestor of the merge first parent', {
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE_TIP, SHA_TIP], baselineAncestor: true }) },
  }, [decision('remove', 'eligible')])
  add('forge pr-tower recorded PR: expected tip is pr.headSha even when squash landed commit differs', {
    missions: [forgeMerged()],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('remove', 'eligible')])
  add('forge pr-external recorded PR: same trustworthy pr.headSha evidence', {
    missions: [forgeMerged('M1', 'pr-external')],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('remove', 'eligible')])
  add('category switches other than enabled are independent for A', {
    settings: { ...CODE_DEFAULTS, includeAbandoned: false, includeSandboxes: false, includeReviewCheckouts: false, includeLeftovers: false },
  }, [decision('remove', 'eligible')])
  add('canonical real location inside canonical root: lexical alias differs but real target is owned', {
    root: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts'),
    canonicalRoot: ROOT,
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { path: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts', 'M1') }) })],
    observations: { M1: cleanObservation() },
    registered: registeredFor([{ id: 'M1', path: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts', 'M1'), canonicalPath: candidatePath('M1') }]),
  }, [decision('remove', 'eligible', { path: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts', 'M1') })])

  // --- B missing reconcile ---------------------------------------------------
  add('merged B: directory proven missing, valid owned in-root record => reconcile', {
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: candidatePath('M1') } } },
  }, [decision('reconcile', 'eligible')])
  add('B needs no per-record registration/clean/HEAD, but an unavailable Git catalog keeps it non-executable with the explicit reason', {
    registered: { available: false, reason: 'git-unavailable', entries: [] },
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: candidatePath('M1') } } },
  }, [decision('keep', 'git-unavailable')])
  add('B missing directory outside canonical root => path-outside-root', {
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: path.join(OUTSIDE, 'M1') } } },
  }, [decision('keep', 'path-outside-root')])
  add('B expected canonical resolution unknown/null => directory-unavailable, never reconcile', {
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: null } } },
  }, [decision('keep', 'directory-unavailable')])
  add('B recorded realPath disagrees with expected canonical location => ownership-unclear', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { realPath: candidatePath('M2') }) })],
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: candidatePath('M1') } } },
  }, [decision('keep', 'ownership-unclear')])
  add('B root itself cannot be canonicalized => root-unavailable', {
    canonicalRoot: null,
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: candidatePath('M1') } } },
  }, [decision('keep', 'root-unavailable')])
  add('B disabled => keep auto-cleanup-disabled instead of reconcile', {
    settings: DISABLED,
    observations: { M1: { location: { state: 'missing', expectedCanonicalPath: candidatePath('M1') } } },
  }, [decision('keep', 'auto-cleanup-disabled')])

  // --- ownership / placement hazards ----------------------------------------
  add('existing path is a symlink/junction => ownership-unclear (never followed as owned)', {
    observations: { M1: cleanObservation('M1', { location: { state: 'symlink' } }) },
  }, [decision('keep', 'ownership-unclear')])
  add('recorded realPath differs from canonical target => ownership-unclear', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { realPath: candidatePath('M2') }) })],
  }, [decision('keep', 'ownership-unclear')])
  add('malformed worktree record (empty object) => ownership-unclear with null path', {
    missions: [localMerged('M1', { worktree: {} })],
    observations: {},
  }, [decision('keep', 'ownership-unclear', { path: null })])
  add('malformed worktree record (missing branch) => ownership-unclear', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { branch: '' }) })],
  }, [decision('keep', 'ownership-unclear')])
  add('malformed worktree record (relative path) => ownership-unclear, not resolved against cwd', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { path: 'relative/M1' }) })],
    observations: { M1: cleanObservation() },
  }, [decision('keep', 'ownership-unclear', { path: 'relative/M1' })])
  add('malformed recorded realPath type => ownership-unclear', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { realPath: 'relative-real' }) })],
  }, [decision('keep', 'ownership-unclear')])
  add('duplicate lexical ownership with another live worktree record => both ownership-unclear', {
    missions: [localMerged('M1'), localMerged('M2', { worktree: baseWorktree('M2', { path: candidatePath('M1') }) })],
    observations: { M1: cleanObservation(), M2: cleanObservation('M2', { location: { state: 'directory', canonicalPath: candidatePath('M1') } }) },
    registered: registeredFor([{ id: 'M1' }]),
  }, [
    decision('keep', 'ownership-unclear'),
    decision('keep', 'ownership-unclear', { missionId: 'M2', path: path.resolve(candidatePath('M1')) }),
  ])
  add('duplicate canonical real ownership via different lexical aliases => both ownership-unclear', {
    missions: [localMerged('M1'), localMerged('M2', { worktree: baseWorktree('M2', { path: path.join(ROOT, 'alias-M1') }) })],
    observations: {
      M1: cleanObservation(),
      M2: cleanObservation('M2', { location: { state: 'directory', canonicalPath: candidatePath('M1') } }),
    },
  }, [
    decision('keep', 'ownership-unclear'),
    decision('keep', 'ownership-unclear', { missionId: 'M2', path: path.resolve(path.join(ROOT, 'alias-M1')) }),
  ])
  add('path also claimed by another mission sandbox => ownership-unclear', {
    missions: [localMerged('M1'), { id: 'M2', kind: 'build', status: 'completed', worktree: null, sandbox: candidatePath('M1') }],
    observations: { M1: cleanObservation() },
  }, [decision('keep', 'ownership-unclear')])
  add('path also claimed by a roster review checkout => ownership-unclear', {
    roster: [{ name: 'reviewer-1', missionId: 'M2', reviewCheckout: candidatePath('M1') }],
  }, [
    decision('keep', 'ownership-unclear'),
    decision('keep', 'ownership-unclear', { missionId: 'M2', path: path.resolve(candidatePath('M1')) }),
  ])
  add('path reserved for an in-flight provision => ownership-unclear', {
    reservedKeys: [keyOf(candidatePath('M1'))],
  }, [decision('keep', 'ownership-unclear')])
  add('canonical real target reserved via alias root => ownership-unclear', {
    root: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts'),
    canonicalRoot: ROOT,
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { path: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts', 'M1') }) })],
    registered: registeredFor([{ id: 'M1', path: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts', 'M1'), canonicalPath: candidatePath('M1') }]),
    observations: { M1: cleanObservation() },
    reservedKeys: [keyOf(candidatePath('M1'))],
  }, [decision('keep', 'ownership-unclear', { path: path.resolve(os.tmpdir(), 'dsh-tower-cleanup-plan-pure', 'alias', 'checkouts', 'M1') })])

  // --- placement/canonical root hazards -------------------------------------
  add('sibling with same basename under a prefix-sharing directory is outside root (no prefix/basename shortcut)', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { path: path.join(OUTSIDE, 'M1') }) })],
    observations: { M1: cleanObservation('M1', { location: { state: 'directory', canonicalPath: path.join(OUTSIDE, 'M1') } }) },
    registered: registeredFor([{ id: 'M1', path: path.join(OUTSIDE, 'M1') }]),
  }, [decision('keep', 'path-outside-root', { path: path.resolve(path.join(OUTSIDE, 'M1')) })])
  add('recorded path inside root but canonical real location escapes via link => path-outside-root', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { path: path.join(ROOT, 'link-M1') }) })],
    observations: { M1: cleanObservation('M1', { location: { state: 'directory', canonicalPath: path.join(OUTSIDE, 'M1') } }) },
    registered: registeredFor([{ id: 'M1', path: path.join(ROOT, 'link-M1'), canonicalPath: path.join(OUTSIDE, 'M1') }]),
  }, [decision('keep', 'path-outside-root', { path: path.resolve(path.join(ROOT, 'link-M1')) })])
  add('root canonicalization unavailable => root-unavailable', { canonicalRoot: null }, [decision('keep', 'root-unavailable')])
  add('filesystem location unavailable (permission/unknown read) => directory-unavailable', {
    observations: { M1: cleanObservation('M1', { location: { state: 'unavailable' } }) },
  }, [decision('keep', 'directory-unavailable')])
  add('existing path is not a directory => not-registered, never missing B', {
    observations: { M1: cleanObservation('M1', { location: { state: 'other' } }) },
  }, [decision('keep', 'not-registered')])

  // --- registration hazards -------------------------------------------------
  add('existing directory is not registered at all => not-registered', { registered: registeredFor([]) }, [decision('keep', 'not-registered')])
  add('registered worktree at target belongs to a different branch => not-registered', {
    registered: registeredFor([{ id: 'M1', branch: 'tower/other' }]),
  }, [decision('keep', 'not-registered')])
  add('registered worktree is detached (no branch) => not-registered', {
    registered: registeredFor([{ id: 'M1', branch: null }]),
  }, [decision('keep', 'not-registered')])
  add('registration entry path differs from candidate real target => not-registered', {
    registered: registeredFor([{ id: 'M2' }]),
  }, [decision('keep', 'not-registered')])
  add('duplicate registration entries for the same real target => ownership-unclear', {
    registered: {
      available: true,
      reason: null,
      entries: [
        { path: candidatePath('M1'), canonicalPath: candidatePath('M1'), branch: branchFor('M1') },
        { path: candidatePath('M1'), canonicalPath: candidatePath('M1'), branch: branchFor('M1') },
      ],
    },
  }, [decision('keep', 'ownership-unclear')])
  for (const reason of ['git-unavailable', 'git-timeout', 'cancelled', 'worktree-list-failed']) {
    add(`registration observation unavailable (${reason}) => keep ${reason}, never remove`, {
      registered: { available: false, reason, entries: [] },
    }, [decision('keep', reason)])
  }

  // --- cleanliness hazards --------------------------------------------------
  add('dirty live worktree => keep dirty', { observations: { M1: cleanObservation('M1', { clean: { state: 'dirty' } }) } }, [decision('keep', 'dirty')])
  add('cleanliness unavailable => keep cleanliness-unavailable', {
    observations: { M1: cleanObservation('M1', { clean: { state: 'unavailable' } }) },
  }, [decision('keep', 'cleanliness-unavailable')])
  add('cleanliness probe timed out => keep git-timeout', {
    observations: { M1: cleanObservation('M1', { clean: { state: 'unavailable', reason: 'git-timeout' } }) },
  }, [decision('keep', 'git-timeout')])
  add('cleanliness probe missing Git => keep git-unavailable', {
    observations: { M1: cleanObservation('M1', { clean: { state: 'unavailable', reason: 'git-unavailable' } }) },
  }, [decision('keep', 'git-unavailable')])

  // --- merge evidence and HEAD hazards --------------------------------------
  add('local proof: merge commit first parent not descended from recorded baseline => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE_TIP, SHA_TIP], baselineAncestor: false }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: fast-forward/linear single parent => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE_TIP], baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: squash/rebase single-parent landed commit => merge-evidence-missing (never topology guess)', {
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE_TIP], baselineAncestor: true, head: SHA_TIP }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: recorded merged commit is a root commit with no parents => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { mergeParents: [], baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: parents unreadable (null) => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: identical merge parents => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE, SHA_BASE], baselineAncestor: true }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: malformed parent sha => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE, 'abc123'], baselineAncestor: true }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: recorded worktree baseCommit missing => merge-evidence-missing', {
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { baseCommit: '' }) })],
  }, [decision('keep', 'merge-evidence-missing')])
  add('local proof: recorded mergedCommit malformed => merge-evidence-missing', {
    missions: [localMerged('M1', { mergedCommit: 'not-a-sha' })],
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: stale marker on a merged PR record is inconsistent => merge-evidence-missing', {
    missions: [forgeMerged('M1', 'pr-tower', { stale: { acceptedSha: SHA_OTHER, landedSha: SHA_TIP, at: 5 } })],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: malformed/abbreviated pr.headSha => merge-evidence-missing', {
    missions: [forgeMerged('M1', 'pr-tower', { headSha: 'abc123' })],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: PR record missing while landingOrigin says PR => merge-evidence-missing', {
    missions: [localMerged('M1', { landing: 'pr', landingOrigin: 'pr-tower' })],
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE, SHA_TIP], baselineAncestor: true }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: PR record still open/not merged => merge-evidence-missing', {
    missions: [forgeMerged('M1', 'pr-tower', { state: 'open' })],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: unknown landingOrigin value => merge-evidence-missing', {
    missions: [forgeMerged('M1', 'manual')],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: mission.mergedCommit disagrees with recorded pr.mergedCommit => merge-evidence-missing', {
    missions: [forgeMerged('M1', 'pr-tower', {}, { mergedCommit: SHA_OTHER })],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: landingOrigin absent on a PR-claimed merged record never falls through to local parent proof => merge-evidence-missing', {
    missions: [localMerged('M1', { landing: 'pr', pr: forgeMerged().pr })],
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE, SHA_TIP], baselineAncestor: true }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: legacy pr record without landing:"pr" is inconsistent => merge-evidence-missing', {
    missions: [localMerged('M1', { landingOrigin: 'pr-tower', pr: forgeMerged().pr })],
    observations: { M1: cleanObservation('M1', { mergeParents: [SHA_BASE, SHA_TIP], baselineAncestor: true }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('forge: actual HEAD readable but differs from pr.headSha => head-moved', {
    missions: [forgeMerged()],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null, head: SHA_OTHER }) },
  }, [decision('keep', 'head-moved')])
  add('actual HEAD readable but differs from expected tip => head-moved', {
    observations: { M1: cleanObservation('M1', { head: SHA_OTHER }) },
  }, [decision('keep', 'head-moved')])
  add('actual HEAD unreadable (null) => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { head: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('actual HEAD malformed/short => merge-evidence-missing', {
    observations: { M1: cleanObservation('M1', { head: '1234abcd' }) },
  }, [decision('keep', 'merge-evidence-missing')])

  // --- disabled precedence ---------------------------------------------------
  add('effective enabled=false replaces only an otherwise eligible live A remove', {
    settings: DISABLED,
  }, [decision('keep', 'auto-cleanup-disabled')])
  add('disabled never masks dirty', {
    settings: DISABLED,
    observations: { M1: cleanObservation('M1', { clean: { state: 'dirty' } }) },
  }, [decision('keep', 'dirty')])
  add('disabled never masks head-moved', {
    settings: DISABLED,
    observations: { M1: cleanObservation('M1', { head: SHA_OTHER }) },
  }, [decision('keep', 'head-moved')])
  add('disabled never masks merge-evidence-missing', {
    settings: DISABLED,
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('keep', 'merge-evidence-missing')])
  add('disabled never masks ownership-unclear', {
    settings: DISABLED,
    reservedKeys: [keyOf(candidatePath('M1'))],
  }, [decision('keep', 'ownership-unclear')])
  add('disabled never masks not-registered', { settings: DISABLED, registered: registeredFor([]) }, [decision('keep', 'not-registered')])
  add('disabled never masks path-outside-root', {
    settings: DISABLED,
    missions: [localMerged('M1', { worktree: baseWorktree('M1', { path: path.join(OUTSIDE, 'M1') }) })],
    observations: { M1: cleanObservation('M1', { location: { state: 'directory', canonicalPath: path.join(OUTSIDE, 'M1') } }) },
    registered: registeredFor([{ id: 'M1', path: path.join(OUTSIDE, 'M1') }]),
  }, [decision('keep', 'path-outside-root', { path: path.resolve(path.join(OUTSIDE, 'M1')) })])
  add('disabled never masks cleanliness-unavailable', {
    settings: DISABLED,
    observations: { M1: cleanObservation('M1', { clean: { state: 'unavailable' } }) },
  }, [decision('keep', 'cleanliness-unavailable')])
  add('enabled true with a merged forge record still removes', {
    settings: { ...CODE_DEFAULTS, enabled: true },
    missions: [forgeMerged()],
    observations: { M1: cleanObservation('M1', { mergeParents: null, baselineAncestor: null }) },
  }, [decision('remove', 'eligible')])

  let executed = 0
  for (const entry of cases) {
    const result = planOf(entry.input)
    assertConsistent(result, entry.name)
    const expected = entry.expected.map((item) => ({
      missionId: item.missionId ?? 'M1',
      path: item.path === undefined ? path.resolve(candidatePath(item.missionId ?? 'M1')) : item.path,
      action: item.action,
      reason: item.reason,
      advisories: item.advisories ?? [],
    }))
    assert.deepEqual(compact(result), expected, entry.name)
    executed += 1
  }
  assert.equal(executed, cases.length)
  assert.ok(cases.length >= 60, `table must stay exhaustive (${cases.length} cases)`)
})

test('cleanup plan pure table: non-merged non-abandoned statuses never authorize; landed evidence only adds the advisory', () => {
  // #412: abandoned now has its own safety/liveness/opt-in rules covered by
  // tests/cleanup-abandoned.test.mjs; every other non-merged status is unchanged.
  for (const status of ['planned', 'active', 'completed', 'blocked', 'paused']) {
    const mission = localMerged('M1', { status })
    // Even with abandoned opt-in and every other switch on, these statuses are
    // not authorized in #407; the advisory is attached only from landed evidence.
    const settings = { ...CODE_DEFAULTS, includeAbandoned: true }
    const plain = planOf({ missions: [mission], settings, observations: { M1: { landed: false } } })
    assertConsistent(plain, status)
    assert.deepEqual(compact(plain), [{
      missionId: 'M1',
      path: path.resolve(candidatePath('M1')),
      action: 'keep',
      reason: 'status-not-merged',
      advisories: [],
    }], `${status}: kept status-not-merged without landed evidence`)

    const landed = planOf({
      missions: [mission],
      settings: { ...settings, enabled: status === 'abandoned' ? false : true },
      observations: { M1: { landed: true } },
    })
    assertConsistent(landed, `${status} landed`)
    assert.deepEqual(compact(landed), [{
      missionId: 'M1',
      path: path.resolve(candidatePath('M1')),
      action: 'keep',
      reason: 'status-not-merged',
      advisories: ['landed-unrecorded'],
    }], `${status}: landed-unrecorded stays an advisory on a kept, never executable item`)
    assert.equal(landed.aggregates.byAction.remove, 0)
    assert.equal(landed.aggregates.byAction.reconcile, 0)
    assert.equal(landed.aggregates.byReason['status-not-merged'], 1)
    assert.equal(landed.aggregates.byAdvisory['landed-unrecorded'], 1)
    assert.equal(landed.aggregates.byReason['landed-unrecorded'], undefined, 'advisory never counted as a reason')
    assert.equal(landed.aggregates.byReason['auto-cleanup-disabled'], 0, 'disabled never rewrites status-not-merged')
  }
})

test('cleanup plan pure table: cancelled observation, malformed truthy records and removed/non-worktree exclusion', () => {
  const cancelled = planOf({
    missions: [localMerged('M1'), localMerged('M2', { status: 'completed' })],
    observations: { M2: { landed: true } },
    cancelled: true,
  })
  assertConsistent(cancelled, 'cancelled')
  assert.deepEqual(compact(cancelled), [
    { missionId: 'M1', path: path.resolve(candidatePath('M1')), action: 'keep', reason: 'cancelled', advisories: [] },
    { missionId: 'M2', path: path.resolve(candidatePath('M2')), action: 'keep', reason: 'cancelled', advisories: [] },
  ])
  assert.equal(cancelled.aggregates.byReason.cancelled, 2)
  assert.equal(cancelled.aggregates.byAdvisory['landed-unrecorded'], 0)

  for (const status of ['merged', 'completed']) {
    const primitive = planOf({
      missions: [localMerged('M1', { status, worktree: 'not-an-object' })],
      observations: {},
    })
    assertConsistent(primitive, `${status} primitive worktree`)
    assert.deepEqual(compact(primitive), [{
      missionId: 'M1',
      path: null,
      action: 'keep',
      reason: status === 'merged' ? 'ownership-unclear' : 'status-not-merged',
      advisories: [],
    }])
  }

  const excluded = planOf({
    missions: [
      localMerged('M1'),
      localMerged('M2', { worktreeRemovedAt: 10 }),
      localMerged('M3', { kind: 'survey', status: 'completed', worktree: undefined, sandbox: candidatePath('M3') }),
      localMerged('M4', { status: 'completed', worktree: null }),
    ],
  })
  assertConsistent(excluded, 'exclusion')
  assert.deepEqual(compact(excluded), [
    { missionId: 'M1', path: path.resolve(candidatePath('M1')), action: 'remove', reason: 'eligible', advisories: [] },
    { missionId: 'M3', path: path.resolve(candidatePath('M3')), action: 'keep', reason: 'directory-unavailable', advisories: [] },
  ], 'stamped-removed and worktree-less build records are excluded; a recorded survey sandbox is a kept C row without observations')
  assert.deepEqual(excluded.decisions.map((decision) => decision.category), ['worktree', 'sandbox'])
  assert.deepEqual(excluded.aggregates.byCategory, { worktree: 1, sandbox: 1, 'review-checkout': 0, leftover: 0 })
})

test('cleanup plan pure aggregates: exact counts by category/action/reason with advisories counted separately', () => {
  const enabled = { ...CODE_DEFAULTS, includeAbandoned: true }
  const missions = [
    localMerged('M1'),
    localMerged('M2', { worktree: baseWorktree('M2', { path: path.join(ROOT, 'missing-M2') }) }),
    localMerged('M3'),
    localMerged('M4'),
    localMerged('M5', { status: 'completed' }),
    localMerged('M6', { status: 'completed' }),
    forgeMerged('M7'),
    localMerged('M8'),
    localMerged('M9', { status: 'abandoned', abandonedAt: 5 }),
  ]
  const observations = {
    M1: cleanObservation('M1'),
    M2: { location: { state: 'missing', expectedCanonicalPath: path.join(ROOT, 'missing-M2') } },
    M3: cleanObservation('M3', { clean: { state: 'dirty' } }),
    M4: cleanObservation('M4', { head: SHA_OTHER }),
    M5: { landed: true },
    M6: { landed: false },
    M7: cleanObservation('M7', { mergeParents: null, baselineAncestor: null }),
    M8: cleanObservation('M8', { mergeParents: null, baselineAncestor: null }),
    // #412: abandoned clean registered worktree with the explicit opt-in.
    M9: cleanObservation('M9'),
  }
  const registered = registeredFor([{ id: 'M1' }, { id: 'M3' }, { id: 'M4' }, { id: 'M7' }, { id: 'M8' }, { id: 'M9' }])
  const result = planOf({ missions, observations, registered, settings: enabled })
  assertConsistent(result, 'combined-enabled')
  assert.deepEqual(result.decisions, [
    { category: 'worktree', missionId: 'M1', path: path.resolve(candidatePath('M1')), action: 'remove', reason: 'eligible', advisories: [] },
    { category: 'worktree', missionId: 'M2', path: path.resolve(path.join(ROOT, 'missing-M2')), action: 'reconcile', reason: 'eligible', advisories: [] },
    { category: 'worktree', missionId: 'M3', path: path.resolve(candidatePath('M3')), action: 'keep', reason: 'dirty', advisories: [] },
    { category: 'worktree', missionId: 'M4', path: path.resolve(candidatePath('M4')), action: 'keep', reason: 'head-moved', advisories: [] },
    { category: 'worktree', missionId: 'M5', path: path.resolve(candidatePath('M5')), action: 'keep', reason: 'status-not-merged', advisories: ['landed-unrecorded'] },
    { category: 'worktree', missionId: 'M6', path: path.resolve(candidatePath('M6')), action: 'keep', reason: 'status-not-merged', advisories: [] },
    { category: 'worktree', missionId: 'M7', path: path.resolve(candidatePath('M7')), action: 'remove', reason: 'eligible', advisories: [] },
    { category: 'worktree', missionId: 'M8', path: path.resolve(candidatePath('M8')), action: 'keep', reason: 'merge-evidence-missing', advisories: [] },
    { category: 'worktree', missionId: 'M9', path: path.resolve(candidatePath('M9')), action: 'remove', reason: 'eligible', advisories: [] },
  ])
  // #412: M9 abandoned clean A becomes executable only under includeAbandoned:true.
  const expectedReasonCounts = Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0]))
  Object.assign(expectedReasonCounts, { eligible: 4, dirty: 1, 'head-moved': 1, 'merge-evidence-missing': 1, 'status-not-merged': 2 })
  assert.deepEqual(result.aggregates, {
    total: 9,
    byCategory: { worktree: 9, sandbox: 0, 'review-checkout': 0, leftover: 0 },
    byAction: { remove: 3, reconcile: 1, keep: 5 },
    byReason: expectedReasonCounts,
    byAdvisory: { 'landed-unrecorded': 1 },
  })

  // Same safety facts with effective master switch off: only otherwise
  // eligible remove/reconcile become auto-cleanup-disabled; hazards keep their
  // honest reasons and status/advisory counts stay independent.
  const disabled = planOf({ missions, observations, registered, settings: DISABLED })
  assertConsistent(disabled, 'combined-disabled')
  assert.deepEqual(disabled.decisions.map((entry) => [entry.missionId, entry.action, entry.reason, entry.advisories]), [
    ['M1', 'keep', 'auto-cleanup-disabled', []],
    ['M2', 'keep', 'auto-cleanup-disabled', []],
    ['M3', 'keep', 'dirty', []],
    ['M4', 'keep', 'head-moved', []],
    ['M5', 'keep', 'status-not-merged', ['landed-unrecorded']],
    ['M6', 'keep', 'status-not-merged', []],
    ['M7', 'keep', 'auto-cleanup-disabled', []],
    ['M8', 'keep', 'merge-evidence-missing', []],
    ['M9', 'keep', 'auto-cleanup-disabled', []],
  ])
  const disabledReasonCounts = Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0]))
  Object.assign(disabledReasonCounts, { 'auto-cleanup-disabled': 4, dirty: 1, 'head-moved': 1, 'merge-evidence-missing': 1, 'status-not-merged': 2 })
  assert.deepEqual(disabled.aggregates, {
    total: 9,
    byCategory: { worktree: 9, sandbox: 0, 'review-checkout': 0, leftover: 0 },
    byAction: { remove: 0, reconcile: 0, keep: 9 },
    byReason: disabledReasonCounts,
    byAdvisory: { 'landed-unrecorded': 1 },
  })
})

test('cleanup plan pure: empty state zeros, input immutability, pure imports and merge-tip helper table', () => {
  const empty = buildWorktreeCleanupPlan({ state: {}, settings: CODE_DEFAULTS, root: ROOT, canonicalRoot: null, reservedKeys: [], observations: {} })
  assertConsistent(empty, 'empty')
  assert.deepEqual(empty, {
    category: 'cleanup',
    readOnly: true,
    decisions: [],
    aggregates: {
      total: 0,
      byCategory: { worktree: 0, sandbox: 0, 'review-checkout': 0, leftover: 0 },
      byAction: { remove: 0, reconcile: 0, keep: 0 },
      byReason: Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0])),
      byAdvisory: { 'landed-unrecorded': 0 },
    },
  })

  // Frozen input snapshot: the pure builder never mutates state, settings or
  // observations, and returns fresh arrays/objects.
  const input = {
    state: { missions: [localMerged('M1')], roster: [] },
    settings: { ...CODE_DEFAULTS },
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: { registered: registeredFor(), missions: { M1: cleanObservation() } },
  }
  const beforeJson = JSON.stringify(input)
  const first = buildWorktreeCleanupPlan(input)
  const second = buildWorktreeCleanupPlan(input)
  assert.equal(JSON.stringify(input), beforeJson, 'pure decision layer does not mutate its inputs')
  assert.deepEqual(first, second, 'same snapshot gives identical plan')
  assert.notEqual(first.decisions, second.decisions, 'each build returns fresh decision arrays')
  first.decisions[0].advisories.push('mutated-by-caller')
  assert.deepEqual(buildWorktreeCleanupPlan(input).decisions[0].advisories, [], 'no shared mutable decision state')

  // The pure plan imports only node:path, the pure forge model, the pure shape
  // registry plus the #412 abandoned, #410 D and #411 F pure rules modules, and
  // has no filesystem/process/timer/deletion/write surface in executable code.
  const source = fs.readFileSync(new URL('../domain/integration/cleanup-plan.js', import.meta.url), 'utf8')
  const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
  assert.deepEqual(imports.sort(), ['../forge/model.js', '../shapes/index.js', './cleanup-abandoned.js', './cleanup-leftovers.js', './cleanup-review-checkout.js', 'node:path'])
  const dSource = fs.readFileSync(new URL('../domain/integration/cleanup-review-checkout.js', import.meta.url), 'utf8')
  const dImports = [...dSource.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
  assert.deepEqual(dImports.sort(), ['../vocabulary.js', './cleanup-abandoned.js', 'node:path'])
  const fSource = fs.readFileSync(new URL('../domain/integration/cleanup-leftovers.js', import.meta.url), 'utf8')
  const fImports = [...fSource.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
  assert.deepEqual(fImports.sort(), ['./cleanup-review-checkout.js', 'node:path'])
  const aSource = fs.readFileSync(new URL('../domain/integration/cleanup-abandoned.js', import.meta.url), 'utf8')
  const aImports = [...aSource.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1])
  assert.deepEqual(aImports.sort(), ['../roster.js'])
  for (const pureSource of [source, dSource, fSource, aSource]) {
    for (const forbidden of ['node:fs', 'node:child_process', 'node:worker_threads', 'setTimeout', 'setInterval', 'writeState', 'appendActivity', 'rmSync', 'unlinkSync', 'worktree remove']) {
      assert.equal(pureSource.includes(forbidden), false, `pure module must not contain ${forbidden}`)
    }
  }

  // Direct table for the exported expected-tip helper (same rules the plan uses).
  const local = localMerged('M1')
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: [SHA_BASE, SHA_TIP], baselineAncestor: true }), SHA_TIP)
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: [SHA_BASE_TIP, SHA_TIP], baselineAncestor: true }), SHA_TIP)
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: [SHA_BASE_TIP, SHA_TIP], baselineAncestor: false }), null)
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: [SHA_BASE_TIP], baselineAncestor: true }), null)
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: [], baselineAncestor: true }), null)
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: [SHA_BASE, SHA_BASE], baselineAncestor: true }), null)
  assert.equal(expectedCleanupMergeTip(local, { mergeParents: null, baselineAncestor: true }), null)
  const forge = forgeMerged()
  assert.equal(expectedCleanupMergeTip(forge, { mergeParents: null, baselineAncestor: null }), SHA_TIP)
  assert.equal(expectedCleanupMergeTip({ ...forge, landingOrigin: undefined }, { mergeParents: [SHA_BASE, SHA_TIP], baselineAncestor: true }), null)
  assert.equal(expectedCleanupMergeTip({ ...forge, mergedCommit: SHA_OTHER }, {}), null)
  assert.equal(expectedCleanupMergeTip({ ...forge, pr: { ...forge.pr, stale: { acceptedSha: SHA_OTHER, landedSha: SHA_TIP, at: 1 } } }, {}), null)
  assert.equal(expectedCleanupMergeTip({ ...forge, pr: { ...forge.pr, headSha: 'A'.repeat(40) } }, {}), null)
  assert.equal(expectedCleanupMergeTip(null, {}), null)
})

// ---------------------------------------------------------------------------
// Real Git view tests through the production tower_script -> repo.cleanup path
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** @param {string} cwd @param {string} ancestor @param {string} descendant */
function isAncestorGit(cwd, ancestor, descendant) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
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

/** @param {any} tower @param {(state: any) => void} mutate */
function editState(tower, mutate) {
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
}

function makeCtx() {
  const tools = new Map()
  const disposers = []
  const services = {
    subagents: { list: () => ['spawn'], listDescendants: async () => [], sendMessage: async () => {} },
    agentPresets: { list: async () => [] },
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose !== 'function') return () => {}
      disposers.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'ptcRuntime') return { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} }
      return services[name]
    },
    provide() {},
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
      restrict() {},
    },
    systemPrompt: { section() {} },
    emit() {},
    on() {
      return () => {}
    },
    logger: { warn() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  // R450/F340-1: real default production registration, no never-firing timer
  // masking. Pure reads (repo.cleanup/repo.status) must never arm cleanup on
  // their own; the zero-mutation assertions below are the proof. A separate
  // committed-state/mutating-call trigger is covered in cleanup-runtime.test.mjs.
  registerTowerTools(ctx)
  return { ctx, tools, disposers }
}

/** @param {Map<string, any>} tools @param {string} repo @param {string} code @param {string} [agentId] */
async function runFacade(tools, repo, code, agentId = 'tower-agent') {
  const tool = tools.get('tower_script')
  assert.ok(tool, 'the real production tower_script tool is registered')
  return tool.execute({ code }, { agent: { id: agentId, session: { header: { cwd: repo } } }, signal: new AbortController().signal })
}

/** @param {string} file */
function fileFacts(file) {
  if (!fs.existsSync(file)) return { exists: false }
  const stat = fs.statSync(file)
  return { exists: true, size: stat.size, mtimeMs: stat.mtimeMs, sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
}

/** @param {string} dir */
function treeFacts(dir) {
  if (!fs.existsSync(dir)) return []
  const rows = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(current, entry.name)
      const rel = path.relative(dir, full).replace(/\\/g, '/')
      if (entry.isDirectory()) {
        rows.push(`d:${rel}`)
        walk(full)
      } else {
        rows.push(`f:${rel}:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`)
      }
    }
  }
  walk(dir)
  return rows
}

function snapshotNoMutation(tower, repo, checkoutRoot, tempRoot) {
  return {
    state: fileFacts(tower.paths.state),
    activity: fileFacts(tower.paths.activity),
    gitDirTree: treeFacts(path.join(repo, '.git')),
    worktreeList: git(repo, ['worktree', 'list', '--porcelain']),
    mainStatus: git(repo, ['--no-optional-locks', 'status', '--porcelain']),
    checkoutRoot: treeFacts(checkoutRoot),
    tempRootEntries: fs.readdirSync(tempRoot).sort(),
  }
}

/**
 * Build a real temporary repository whose recorded worktrees have authentic
 * merge evidence: a clean local merge (remove), dirty tree, moved HEAD, truly
 * missing directory (reconcile), squash-landed forge PR observation, completed
 * landed branch (advisory), completed unlanded branch, abandoned branch,
 * legacy merged record without parent proof, and one unrecorded orphan
 * registration for the independent E advisory.
 */
async function buildRealFixture() {
  const { tempRoot, repo, head: seedHead } = seedRepo('dsh-tower-cleanup-plan-')
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
  const tower = await Tower.open(repo)
  await tower.init({})
  const titles = [
    'Remove local A',
    'Dirty A',
    'Moved HEAD A',
    'Missing B',
    'Forge squash A',
    'Completed landed',
    'Completed pending',
    'Abandoned',
    'Legacy no proof',
  ]
  const planned = await tower.plan({
    missions: titles.map((title) => ({ title, kind: 'build', scope: ['src/**'] })),
  })
  const byTitle = Object.fromEntries(planned.missions.map((mission) => [mission.title, mission]))
  const m = Object.fromEntries(titles.map((title) => {
    const key = {
      'Remove local A': 'remove',
      'Dirty A': 'dirty',
      'Moved HEAD A': 'moved',
      'Missing B': 'missing',
      'Forge squash A': 'forge',
      'Completed landed': 'completedLanded',
      'Completed pending': 'completedPending',
      Abandoned: 'abandoned',
      'Legacy no proof': 'noProof',
    }[title]
    return [key, byTitle[title]]
  }))
  const stateBase = (await tower.load()).base
  const branchForMission = (key) => `tower/${m[key].id.toLowerCase()}-${key}`
  const targetFor = (key) => worktreePath(checkoutRoot, m[key].id)
  const now = Date.now()
  const records = {}
  const mainHead = () => git(repo, ['rev-parse', 'HEAD'])
  const addBranchWorktree = (key) => {
    const branch = branchForMission(key)
    const target = targetFor(key)
    const start = mainHead()
    git(repo, ['worktree', 'add', '-b', branch, target, start])
    fs.writeFileSync(path.join(target, `${key}.txt`), `${key} work\n`)
    git(target, ['add', '-A'])
    git(target, ['commit', '-m', `commit ${branch}`])
    const tip = git(target, ['rev-parse', 'HEAD'])
    records[key] = { branch, target, start, tip }
    return records[key]
  }
  const mergeNoFf = (key) => {
    const record = records[key]
    git(repo, ['merge', '--no-ff', record.branch, '-m', `merge ${record.branch}`])
    record.mergeSha = git(repo, ['rev-parse', 'HEAD'])
    return record
  }
  const worktreeRecord = (record) => ({ path: record.target, branch: record.branch, baseCommit: record.start, createdAt: now })

  // 1. Clean local merge: parents are [record.start, branch tip].
  addBranchWorktree('remove')
  mergeNoFf('remove')

  // 2. Local merge, then leave an untracked file in the worktree -> dirty.
  addBranchWorktree('dirty')
  mergeNoFf('dirty')
  const dirtyFile = path.join(records.dirty.target, 'untracked-dirty.txt')
  fs.writeFileSync(dirtyFile, 'uncommitted change\n')

  // 3. Local merge, then commit again in the worktree -> HEAD moved past the
  //    parent-proven branch tip recorded at merge time.
  addBranchWorktree('moved')
  mergeNoFf('moved')
  fs.writeFileSync(path.join(records.moved.target, 'after-merge.txt'), 'new work after merge\n')
  git(records.moved.target, ['add', '-A'])
  git(records.moved.target, ['commit', '-m', 'commit after merge'])
  records.moved.movedHead = git(records.moved.target, ['rev-parse', 'HEAD'])
  assert.notEqual(records.moved.movedHead, records.moved.tip)

  // 4. Missing B: record a valid merged worktree path that never exists on disk.
  const missingTarget = worktreePath(checkoutRoot, m.missing.id)
  records.missing = { branch: `tower/${m.missing.id.toLowerCase()}-missing`, target: missingTarget, start: seedHead }
  assert.equal(fs.existsSync(missingTarget), false)

  // 5. Forge squash landing: branch tip is not the squashed landed commit; the
  //    recorded PR observation's full headSha is the expected worktree tip.
  addBranchWorktree('forge')
  records.forge.mergeSha = null
  git(repo, ['merge', '--squash', records.forge.branch])
  git(repo, ['commit', '-m', `squash ${records.forge.branch}`])
  records.forge.squashed = mainHead()
  assert.notEqual(records.forge.tip, records.forge.squashed)
  assert.equal(isAncestorGit(repo, records.forge.tip, records.forge.squashed), false, 'a squash landing does not make the branch tip an ancestor of the landed commit')

  // 6. Completed mission whose branch really is already in the base: Git looks
  //    landed while state stays completed (never patched to merged).
  addBranchWorktree('completedLanded')
  mergeNoFf('completedLanded')

  // 7. Completed mission on an unmerged branch: no landed advisory.
  addBranchWorktree('completedPending')

  // 8. Abandoned mission on an unmerged branch: never authorized here.
  addBranchWorktree('abandoned')

  // 9. Legacy merged record: points at a real clean registered worktree but
  //    records the seed root commit (no parents) as mergedCommit -> no proof.
  addBranchWorktree('noProof')

  // 10. One unrecorded, unreserved in-root registration for the E advisory.
  const orphanPath = path.join(checkoutRoot, 'orphan-registered')
  git(repo, ['worktree', 'add', '--detach', orphanPath, seedHead])
  assert.equal(git(orphanPath, ['rev-parse', 'HEAD']), seedHead)

  editState(tower, (state) => {
    state.towerAgentId = 'tower-agent'
    const mission = (key) => state.missions.find((entry) => entry.id === m[key].id)
    const setMerged = (key, extra = {}) => {
      const record = records[key]
      Object.assign(mission(key), {
        status: 'merged',
        mergedCommit: record.mergeSha,
        mergedAt: now,
        updatedAt: now,
        worktree: worktreeRecord(record),
        ...extra,
      })
    }
    setMerged('remove')
    setMerged('dirty')
    setMerged('moved')
    Object.assign(mission('missing'), {
      status: 'merged',
      mergedCommit: seedHead,
      mergedAt: now,
      updatedAt: now,
      worktree: { path: missingTarget, branch: records.missing.branch, baseCommit: seedHead, createdAt: now },
    })
    Object.assign(mission('forge'), {
      status: 'merged',
      mergedCommit: records.forge.squashed,
      mergedAt: now,
      updatedAt: now,
      landing: 'pr',
      landingOrigin: 'pr-external',
      pr: {
        provider: 'github',
        repo: 'owner/repo',
        number: 41,
        url: 'https://github.com/owner/repo/pull/41',
        headSha: records.forge.tip,
        baseRef: stateBase,
        state: 'merged',
        mergedCommit: records.forge.squashed,
        mergedAt: now,
      },
      worktree: worktreeRecord(records.forge),
    })
    Object.assign(mission('completedLanded'), {
      status: 'completed',
      updatedAt: now,
      worktree: worktreeRecord(records.completedLanded),
    })
    Object.assign(mission('completedPending'), {
      status: 'completed',
      updatedAt: now,
      worktree: worktreeRecord(records.completedPending),
    })
    Object.assign(mission('abandoned'), {
      status: 'abandoned',
      abandonedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(records.abandoned),
    })
    Object.assign(mission('noProof'), {
      status: 'merged',
      mergedCommit: seedHead,
      mergedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(records.noProof),
    })
  })
  // The edited document must remain valid Tower state; load validates it here.
  const loaded = await tower.load()
  assert.equal(loaded.missions.length, titles.length)
  assert.equal(teardownWorktreeRoot(tower), path.resolve(checkoutRoot))
  return {
    tempRoot,
    repo,
    tower,
    seedHead,
    stateBase,
    checkoutRoot: path.resolve(checkoutRoot),
    orphanPath: path.resolve(orphanPath),
    records,
    missions: m,
    titles,
  }
}

test('real Git view: repo.cleanup returns eligible A/B, hazards, forge/local proof, advisory, disabled precedence and zero mutation', async () => {
  const { tools, disposers } = makeCtx()
  const fixture = await buildRealFixture()
  const { tower, repo, checkoutRoot, tempRoot, records, missions: m, orphanPath } = fixture
  try {
    configureRuntime({})
    const scriptTool = tools.get('tower_script')
    assert.ok(scriptTool)
    assert.equal(tools.has('tower_inspect'), false)
    assert.equal(typeof runtimeState.facadeHandlers.get('tower_inspect').execute, 'function')
    assert.ok(teardownWorktreeRoot(tower))

    const decision = (key, action, reason, advisories = []) => ({
      category: 'worktree',
      missionId: m[key].id,
      path: key === 'missing' ? path.resolve(records.missing.target) : path.resolve(records[key].target),
      action,
      reason,
      advisories,
    })
    const expectedEnabledDecisions = [
      decision('remove', 'remove', 'eligible'),
      decision('dirty', 'keep', 'dirty'),
      decision('moved', 'keep', 'head-moved'),
      decision('missing', 'reconcile', 'eligible'),
      decision('forge', 'remove', 'eligible'),
      decision('completedLanded', 'keep', 'status-not-merged', ['landed-unrecorded']),
      decision('completedPending', 'keep', 'status-not-merged'),
      decision('abandoned', 'keep', 'status-not-merged'),
      decision('noProof', 'keep', 'merge-evidence-missing'),
    ]
    const nonLeftover = (plan) => plan.decisions.filter((item) => item.category !== 'leftover')
    const leftoverRows = (plan) => plan.decisions.filter((item) => item.category === 'leftover')
    const expectedEnabledPlan = {
      category: 'cleanup',
      readOnly: true,
      decisions: expectedEnabledDecisions,
      aggregates: planAggregates(expectedEnabledDecisions),
    }
    assert.deepEqual(expectedEnabledPlan.aggregates.byAction, { remove: 2, reconcile: 1, keep: 6 })
    assert.equal(expectedEnabledPlan.aggregates.byReason.eligible, 3)
    assert.equal(expectedEnabledPlan.aggregates.byReason.dirty, 1)
    assert.equal(expectedEnabledPlan.aggregates.byReason['head-moved'], 1)
    assert.equal(expectedEnabledPlan.aggregates.byReason['merge-evidence-missing'], 1)
    assert.equal(expectedEnabledPlan.aggregates.byReason['status-not-merged'], 3)
    assert.equal(expectedEnabledPlan.aggregates.byAdvisory['landed-unrecorded'], 1)
    assert.equal(expectedEnabledPlan.aggregates.total, 9)

    const expectedInventory = {
      worktrees: { count: 9, byStatus: { ...Object.fromEntries(STATUSES.map((status) => [status, 0])), merged: 6, completed: 2, abandoned: 1 } },
      sandboxes: { count: 0, byStatus: Object.fromEntries(STATUSES.map((status) => [status, 0])) },
      reviewCheckouts: { count: 0, byStatus: { ...Object.fromEntries(STATUSES.map((status) => [status, 0])), unlinked: 0 } },
    }

    // Snapshot BEFORE any inspection: state, activity, entire .git tree hashes,
    // worktree registry, main status and checkout tree content hashes.
    const before = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    const firstResult = await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))')
    assert.equal(firstResult.ok, true, JSON.stringify(firstResult.error ?? ''))
    assert.equal(firstResult.error, undefined)
    assert.deepEqual(validateJsonSchema(scriptTool.output.schema, firstResult), [])
    const first = JSON.parse(firstResult.output)
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, 'first repo.cleanup call changes no state/activity/Git/filesystem bytes')
    assert.equal(first.view, 'cleanup')
    // #408 adds the bounded actual-cleanup activity window; the preview is
    // still read-only and reports no actual cleanup event for this fixture.
    assert.deepEqual(Object.keys(first).sort(), ['activity', 'advisory', 'inventory', 'plan', 'settings', 'view'])
    assert.equal(first.activity.available, true)
    assert.equal(first.activity.truncated, false)
    assert.deepEqual(first.activity.events, [])
    assert.deepEqual(first.activity.totals, { removed: 0, reconciled: 0, failed: 0 })
    assert.deepEqual(first.activity.branches, { deleted: 0, retained: 0 })
    assert.equal(first.activity.tailLimit, 200)
    assert.deepEqual(first.settings, CODE_DEFAULTS)
    assert.deepEqual(first.inventory, expectedInventory)
    assert.deepEqual(first.advisory, {
      category: 'E',
      available: true,
      reason: null,
      root: checkoutRoot,
      count: 1,
      items: [{ name: 'orphan-registered', path: orphanPath, branch: null, head: fixture.seedHead, reason: 'unrecorded-worktree' }],
    })
    // #411 adds F rows after A/B for every observed direct-root child; the A/B
    // slice remains exactly as #407 specified, and aggregate consistency covers
    // all categories including zero/keep leftover rows.
    assert.deepEqual(nonLeftover(first.plan), expectedEnabledDecisions, 'real Git decisions: clean local merge remove, missing reconcile, dirty/head-moved/no-proof kept, squash PR observed tip remove, completed landed advisory only')
    const firstLeftover = leftoverRows(first.plan)
    assert.equal(firstLeftover.length, 9, '#411 reports F rows for direct-root child directories observed under the root')
    assert.equal(firstLeftover.every((item) => item.missionId === null && item.action === 'keep' && item.advisories.length === 0), true, 'live state-claimed worktrees and E orphan are kept F rows only')
    assert.equal(firstLeftover.filter((item) => item.reason === 'state-referenced').length, 8, 'every live A/B worktree child is kept state-referenced by F')
    assert.deepEqual(firstLeftover.filter((item) => item.reason === 'registered-worktree').map((item) => item.path), [orphanPath], 'E registered orphan is advisory and kept registered-worktree, never executable')
    assert.deepEqual(first.plan.aggregates, planAggregates(first.plan.decisions))
    assert.deepEqual(first.plan.aggregates.byCategory, { worktree: 9, sandbox: 0, 'review-checkout': 0, leftover: 9 })
    assert.deepEqual(first.plan.aggregates.byAction, { remove: 2, reconcile: 1, keep: 15 })
    assert.equal(first.plan.aggregates.byReason.eligible, 3)
    assert.equal(first.plan.aggregates.byReason['registered-worktree'], 1)
    assert.equal(first.plan.aggregates.byReason['state-referenced'], 8)
    assert.equal(first.plan.aggregates.total, 18)
    for (const item of first.plan.decisions) {
      assert.equal(Object.hasOwn(item, 'executable'), false)
      assert.equal(Object.hasOwn(item, 'removable'), false)
    }
    assert.equal(first.plan.decisions.some((item) => Object.hasOwn(item, 'executable')), false)

    // Second call: identical preview and still byte-identical external state.
    const secondResult = await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))')
    assert.equal(secondResult.ok, true)
    assert.deepEqual(JSON.parse(secondResult.output), first)
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, 'repeated repo.cleanup reads change nothing')

    // Effective disabled precedence through profile config: only otherwise
    // eligible decisions become auto-cleanup-disabled; hazards keep honest
    // reasons, non-merged keeps/advisory and E advisory/inventory stay exact.
    configureRuntime({ worktrees: { autoCleanup: { enabled: false, includeAbandoned: true } } })
    const disabledResult = await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))')
    assert.equal(disabledResult.ok, true, JSON.stringify(disabledResult.error ?? ''))
    const disabled = JSON.parse(disabledResult.output)
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, 'disabled repo.cleanup read changes nothing either')
    assert.deepEqual(disabled.settings, { ...CODE_DEFAULTS, enabled: false, includeAbandoned: true })
    assert.deepEqual(disabled.inventory, first.inventory, 'inventory ignores switches')
    assert.deepEqual(disabled.advisory, first.advisory, 'E advisory independent of switches')
    const expectedDisabledDecisions = [
      decision('remove', 'keep', 'auto-cleanup-disabled'),
      decision('dirty', 'keep', 'dirty'),
      decision('moved', 'keep', 'head-moved'),
      decision('missing', 'keep', 'auto-cleanup-disabled'),
      decision('forge', 'keep', 'auto-cleanup-disabled'),
      decision('completedLanded', 'keep', 'status-not-merged', ['landed-unrecorded']),
      decision('completedPending', 'keep', 'status-not-merged'),
      // #412: master enabled:false downgrades the otherwise-eligible abandoned A.
      decision('abandoned', 'keep', 'auto-cleanup-disabled'),
      decision('noProof', 'keep', 'merge-evidence-missing'),
    ]
    assert.deepEqual(nonLeftover(disabled.plan), expectedDisabledDecisions)
    assert.deepEqual(leftoverRows(disabled.plan), firstLeftover, 'master disabled never masks F state-reference/registration danger reasons')
    assert.deepEqual(disabled.plan.aggregates, planAggregates(disabled.plan.decisions))
    assert.deepEqual(disabled.plan.aggregates.byAction, { remove: 0, reconcile: 0, keep: 18 })
    assert.equal(disabled.plan.aggregates.byReason['auto-cleanup-disabled'], 4)
    assert.equal(disabled.plan.aggregates.byReason['status-not-merged'], 2)
    assert.equal(disabled.plan.aggregates.byReason['state-referenced'], 8)
    assert.equal(disabled.plan.aggregates.byAdvisory['landed-unrecorded'], 1)
    assert.equal(disabled.plan.aggregates.byReason['category-disabled'], 0)
    assert.equal(disabled.plan.decisions.some((decision) => decision.reason === 'category-disabled'), false)

    // No cleanup activity row and no state stamp were produced by any read.
    const stateDoc = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
    for (const mission of stateDoc.missions) assert.equal(mission.worktreeRemovedAt, undefined)
    assert.equal(stateDoc.forge, undefined)
    if (fs.existsSync(tower.paths.activity)) {
      const rows = fs.readFileSync(tower.paths.activity, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
      assert.equal(rows.some((row) => row.type === 'cleanup'), false, 'read-only preview appends no cleanup activity')
    }
    // Worktrees still exist exactly as fixtures created them: dirty and moved
    // edits, branch tips and stale missing registration unchanged.
    assert.equal(git(records.dirty.target, ['status', '--porcelain']), '?? untracked-dirty.txt')
    assert.equal(git(records.moved.target, ['rev-parse', 'HEAD']), records.moved.movedHead)
    assert.equal(git(records.remove.target, ['rev-parse', 'HEAD']), records.remove.tip)
    assert.equal(fs.existsSync(records.missing.target), false)
    assert.equal(fs.existsSync(records.completedPending.target), true)
    assert.equal(fs.existsSync(records.abandoned.target), true)
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // best effort
      }
    }
    removeTemp(tempRoot)
  }
})

test('real Git view: unavailable Git/catalog evidence keeps merged candidates and never reports remove or reconcile as fact', async () => {
  const { tools, disposers } = makeCtx()
  const fixture = await buildRealFixture()
  const { tower, repo, checkoutRoot, tempRoot, records, missions: m } = fixture
  try {
    configureRuntime({})
    const before = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    // Baseline: the eligible rows exist when evidence is available.
    const baseline = JSON.parse((await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))')).output)
    assert.deepEqual(baseline.plan.decisions.filter((d) => d.action !== 'keep').map((d) => d.missionId).sort(), [m.remove.id, m.missing.id, m.forge.id].sort())
    // #421: the parsed-leaf oracle runs on available evidence too. The
    // documented root/item/decision path fields really hold absolute paths;
    // they are legitimate there and nowhere else.
    assert.equal(path.isAbsolute(baseline.advisory.root), true)
    assert.equal(baseline.advisory.items.length > 0, true, 'baseline carries the unrecorded-worktree advisory with a documented path')
    assert.equal(baseline.advisory.items.every((item) => path.isAbsolute(item.path)), true)
    assert.equal(baseline.plan.decisions.every((decision) => typeof decision.path !== 'string' || path.isAbsolute(decision.path)), true)
    assertNoDiagnosticLeaks(baseline, {
      label: 'baseline available cleanup evidence',
      allowedPathFields: CLEANUP_DOCUMENTED_PATH_FIELDS,
    })

    // Make the catalog read fail via the real host runtime dependency seam,
    // exactly like the #406 unavailable-evidence tests, then call through the
    // production tower_script facade.
    const hostDeps = towerDeps()
    const originalVcs = hostDeps.vcs
    /** @type {Array<{ label: string, reason: string, install: () => void }>} */
    const timeoutRaw = `timed out reading ${tempRoot}`
    const catalogRaw = `fatal: corrupt ${tempRoot}`
    const cancelledRaw = 'cancelled: raw child-process failure'
    const scenarios = [
      { label: 'Git missing', reason: 'git-unavailable', advisory: [], rawErrors: ['spawn git ENOENT', 'spawn git'], install: () => {
        const missing = async () => { throw Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) }
        hostDeps.vcs = { ...originalVcs, listWorktrees: missing, git: missing, revParse: missing, tryGit: async () => null, isAncestor: async () => false }
      } },
      { label: 'Git timeout', reason: 'git-timeout', advisory: ['landed-unrecorded'], rawErrors: [timeoutRaw, 'timed out reading'], install: () => { hostDeps.vcs = { ...originalVcs, listWorktrees: async () => { throw Object.assign(new Error(timeoutRaw), { timedOut: true }) } } } },
      { label: 'cancelled read', reason: 'cancelled', advisory: [], rawErrors: [cancelledRaw, 'raw child-process failure'], install: () => { hostDeps.vcs = { ...originalVcs, listWorktrees: async () => { throw Object.assign(new Error(cancelledRaw), { cancelled: true }) } } } },
      { label: 'catalog failure', reason: 'worktree-list-failed', advisory: ['landed-unrecorded'], rawErrors: [catalogRaw, 'fatal:', 'corrupt'], install: () => { hostDeps.vcs = { ...originalVcs, listWorktrees: async () => { throw new Error(catalogRaw) } } } },
      { label: 'malformed catalog', reason: 'worktree-list-failed', advisory: ['landed-unrecorded'], rawErrors: [], install: () => { hostDeps.vcs = { ...originalVcs, listWorktrees: async () => [{ branch: 'no-path' }] } } },
    ]
    for (const scenario of scenarios) {
      scenario.install()
      let parsed
      try {
        const result = await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))')
        assert.equal(result.ok, true, `${scenario.label}: read still resolves`)
        parsed = JSON.parse(result.output)
      } finally {
        hostDeps.vcs = originalVcs
      }
      assert.equal(parsed.advisory.available, false, scenario.label)
      assert.equal(parsed.advisory.reason, scenario.reason, scenario.label)
      assert.equal(parsed.advisory.count, null, scenario.label)
      assert.deepEqual(parsed.inventory, baseline.inventory, `${scenario.label}: inventory stays exact`)
      assert.equal(parsed.plan.aggregates.byAction.remove, 0, `${scenario.label}: no remove is reported as fact when Git evidence is unavailable`)
      const removed = parsed.plan.decisions.filter((d) => d.action === 'remove')
      assert.deepEqual(removed, [], scenario.label)
      if (scenario.reason === 'cancelled') {
        assert.equal(parsed.plan.decisions.every((d) => d.action === 'keep' && d.reason === 'cancelled' && d.advisories.length === 0), true, 'cancelled read keeps every row as cancelled')
      } else {
        for (const key of ['remove', 'dirty', 'moved', 'forge', 'noProof', 'missing']) {
          const row = parsed.plan.decisions.find((d) => d.missionId === m[key].id)
          assert.equal(row.action, 'keep', `${scenario.label}: ${key} kept`)
          assert.equal(row.reason, scenario.reason, `${scenario.label}: ${key} reports the explicit unavailable catalog reason`)
        }
        for (const key of ['completedPending']) {
          const row = parsed.plan.decisions.find((d) => d.missionId === m[key].id)
          assert.equal(row.action, 'keep')
          assert.equal(row.reason, 'status-not-merged')
          assert.deepEqual(row.advisories, [], `${scenario.label}: no landed advisory for unlanded records`)
        }
        // #412: disabled opt-in never masks unavailable evidence on an abandoned
        // A row; it reports the honest probe/catalog failure instead.
        const abandonedRow = parsed.plan.decisions.find((d) => d.missionId === m.abandoned.id)
        assert.equal(abandonedRow.action, 'keep', `${scenario.label}: abandoned kept`)
        assert.equal(abandonedRow.reason, scenario.reason, `${scenario.label}: abandoned reports unavailable evidence honestly`)
        assert.deepEqual(abandonedRow.advisories, [], `${scenario.label}: unavailable evidence never gains a landed advisory`)
        // The landed advisory needs its own Git reads; when only the catalog
        // read fails those reads still succeed, while a fully missing Git
        // binary cannot establish it and the advisory is omitted.
        const landedRow = parsed.plan.decisions.find((d) => d.missionId === m.completedLanded.id)
        assert.equal(landedRow.action, 'keep')
        assert.equal(landedRow.reason, 'status-not-merged')
        assert.deepEqual(landedRow.advisories, scenario.advisory, `${scenario.label}: landed advisory reflects only what Git reads proved`)
      }
      // #421 R465 F359-2: run the no-diagnostic/raw-error oracle on EVERY
      // unavailable branch, including cancelled evidence. The cancelled rows
      // are kept with reason "cancelled" and no advisories, but they still must
      // not leak raw child-process error text or absolute paths outside the
      // documented structural path fields (`advisory.root`,
      // `advisory.items[].path`, `plan.decisions[].path`). Every diagnostic
      // string leaf is scanned on its parsed value, identically on Windows and
      // POSIX. The oracle never serializes JSON or strips keys by name.
      assert.equal(path.isAbsolute(parsed.advisory.root), true, `${scenario.label}: documented advisory root stays an absolute path`)
      assert.equal(parsed.plan.decisions.every((decision) => path.isAbsolute(decision.path)), true, `${scenario.label}: documented decision paths stay absolute`)
      assertNoDiagnosticLeaks(parsed, {
        label: `${scenario.label}: unavailable Git/catalog evidence`,
        allowedPathFields: CLEANUP_DOCUMENTED_PATH_FIELDS,
        rawErrors: scenario.rawErrors,
      })
      assert.equal(JSON.stringify(parsed).includes('"executable":true'), false)
    }
    hostDeps.vcs = originalVcs
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, 'failed/cancelled read probes change nothing')
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // best effort
      }
    }
    removeTemp(tempRoot)
  }
})
